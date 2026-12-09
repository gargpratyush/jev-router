// Offline replay: re-applies a routing policy to a saved evaluation log, without asking Jev
// again, and reports how many turns would move, the estimated cost against the logged run,
// and how risky the downgrades look. Every input comes from the log's recorded factors.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { decide as defaultDecide, escalateInLoop } from "./policy.mjs";
import { rankOf, TIER_NAMES } from "./config.mjs";

/**
 * Base prices per million tokens [input, output] and the cache-read multiplier, by tier.
 * Defaults are the Claude 5.5 / Fable 5.2 list prices from platform.claude.com model pages
 * (read 2026-12-09); override them with `prices` in the policy file. Cache writes are priced at
 * 2x input (1-hour cache, which Claude Code uses). Estimates only: a subscription is not billed per token.
 */
export const DEFAULT_PRICES = {
  haiku: { in: 0.1, out: 0.5, cacheRead: 0.1 },
  sonnet: { in: 2, out: 10, cacheRead: 0.05 },
  opus: { in: 4, out: 20, cacheRead: 0.05 },
  fable: { in: 8, out: 40, cacheRead: 0.025 },
};
const CACHE_WRITE = 2;

/** Estimated USD of a turn's usage on a tier. Missing usage falls back to the context size. */
export function turnCost(tier, usage, contextTokens, prices = DEFAULT_PRICES) {
  const p = prices[tier];
  if (!p) return 0;
  const u = usage && Object.keys(usage).length ? usage : { input_tokens: contextTokens ?? 0 };
  return (
    ((u.input_tokens ?? 0) * p.in +
      (u.cache_read_input_tokens ?? 0) * p.in * p.cacheRead +
      (u.cache_creation_input_tokens ?? 0) * p.in * CACHE_WRITE +
      (u.output_tokens ?? 0) * p.out) /
    1e6
  );
}

/** Pairs each decision with its outcome (or null), in log order. */
export function joinTurns(records) {
  const outcomes = new Map(records.filter((r) => r.type === "outcome").map((r) => [r.turnId, r]));
  return records.filter((r) => r.type === "decision").map((d) => ({ decision: d, outcome: outcomes.get(d.turnId) ?? null }));
}

/** No tool error, retry, API error, or user correction after the turn; null when unknown. */
export function successSignal(outcome) {
  if (!outcome) return null;
  return outcome.toolErrors === 0 && outcome.retries === 0 && outcome.apiErrors === 0 && outcome.userCorrected !== true;
}

/** A tool error, retry, or user correction after the turn. */
export const negativeSignal = (outcome) =>
  !!outcome && (outcome.toolErrors > 0 || outcome.retries > 0 || outcome.userCorrected === true);

/**
 * Replays `policy` over the log.
 * policy: { decide?: fn, thresholds?: object, prices?: object, loopEscalation?: string[] }
 */
export function replay(records, policy = {}) {
  const decide = policy.decide ?? defaultDecide;
  const prices = { ...DEFAULT_PRICES, ...policy.prices };
  const triggers = policy.loopEscalation ?? [];
  const turns = joinTurns(records);
  const lastTier = new Map(); // conversation -> tier the new policy ran its previous turn on
  const r = {
    turns: turns.length,
    withOutcome: 0,
    changed: 0,
    movedUp: 0,
    movedDown: 0,
    costCurrent: 0,
    costNew: 0,
    newDowngrades: 0,
    newDowngradesWithoutSuccess: 0,
    loopEscalations: 0,
    logged: { downgrades: 0, downgradesWithNegative: 0, upgrades: 0, upgradesWithNegative: 0, negativeTurns: 0 },
    byReason: {},
  };
  for (const { decision: d, outcome: o } of turns) {
    if (o) r.withOutcome += 1;
    const jev = d.jevTier ? { choice: d.jevTier, confidence: d.confidence } : null;
    const prev = lastTier.get(d.conv) ?? d.from;
    let out = decide({
      prompt: "",
      jev,
      current: prev,
      available: d.available ?? TIER_NAMES,
      contextTokens: d.contextTokens ?? 0,
      override: d.override ?? null,
      thresholds: policy.thresholds,
    });
    let tier = out.tier;
    if (triggers.length && o) {
      const up = escalateInLoop({ tier, escalated: false, signals: o, triggers, available: d.available ?? TIER_NAMES });
      if (up) {
        r.loopEscalations += 1;
        tier = up.tier; // upper bound: the whole turn priced at the escalated tier
      }
    }
    r.byReason[out.reason] = (r.byReason[out.reason] ?? 0) + 1;
    if (tier !== d.tier) {
      r.changed += 1;
      if (rankOf(tier) > rankOf(d.tier)) r.movedUp += 1;
      else r.movedDown += 1;
    }
    if (rankOf(tier) < rankOf(prev)) {
      r.newDowngrades += 1;
      if (successSignal(o) !== true) r.newDowngradesWithoutSuccess += 1;
    }
    // Cost: the logged usage repriced. A switch the logged run did not make turns the cached
    // prefix into a fresh cache write on the new tier.
    const usage = o?.usage ?? {};
    r.costCurrent += turnCost(d.tier, usage, d.contextTokens, prices);
    const switched = tier !== prev && d.tier === d.from;
    const newUsage = switched && usage.cache_read_input_tokens
      ? { ...usage, cache_creation_input_tokens: (usage.cache_creation_input_tokens ?? 0) + usage.cache_read_input_tokens, cache_read_input_tokens: 0 }
      : usage;
    r.costNew += turnCost(tier, newUsage, d.contextTokens, prices);
    lastTier.set(d.conv, tier);
    // Logged run: downgrades followed by trouble, kept apart from the savings.
    if (negativeSignal(o)) r.logged.negativeTurns += 1;
    if (d.change === "down") {
      r.logged.downgrades += 1;
      if (negativeSignal(o)) r.logged.downgradesWithNegative += 1;
    } else if (d.change === "up") {
      r.logged.upgrades += 1;
      if (negativeSignal(o)) r.logged.upgradesWithNegative += 1;
    }
  }
  r.costCurrent = Number(r.costCurrent.toFixed(4));
  r.costNew = Number(r.costNew.toFixed(4));
  return r;
}

/** Loads a policy file: JSON ({thresholds, prices, loopEscalation}) or a module exporting the same and/or `decide`. */
export async function loadPolicy(file) {
  if (!file) return {};
  if (/\.json$/i.test(file)) return JSON.parse(readFileSync(file, "utf8"));
  const mod = await import(pathToFileURL(resolve(file)).href);
  return { ...(mod.default ?? {}), ...(mod.decide ? { decide: mod.decide } : {}), ...(mod.thresholds ? { thresholds: mod.thresholds } : {}) };
}

const pct = (a, b) => (b ? `${((100 * a) / b).toFixed(1)}%` : "n/a");

/** Human-readable report. */
export function formatReport(r) {
  const delta = r.costNew - r.costCurrent;
  return [
    `Turns replayed: ${r.turns} (${r.withOutcome} with an outcome record)`,
    `Tier changes vs logged run: ${r.changed} (${r.movedUp} up, ${r.movedDown} down)`,
    `Estimated cost (USD, list prices): logged ${r.costCurrent.toFixed(4)} -> policy ${r.costNew.toFixed(4)} (${delta >= 0 ? "+" : ""}${delta.toFixed(4)})`,
    `Downgrades under the policy: ${r.newDowngrades}; without a success signal in the log: ${r.newDowngradesWithoutSuccess}`,
    r.loopEscalations ? `Loop escalations the policy would trigger: ${r.loopEscalations}` : null,
    `Logged downgrades followed by a negative signal: ${r.logged.downgradesWithNegative}/${r.logged.downgrades} (${pct(r.logged.downgradesWithNegative, r.logged.downgrades)})`,
    `Logged upgrades followed by a negative signal: ${r.logged.upgradesWithNegative}/${r.logged.upgrades} (${pct(r.logged.upgradesWithNegative, r.logged.upgrades)})`,
    `Decision reasons under the policy: ${Object.entries(r.byReason).map(([k, v]) => `${k}=${v}`).join(", ")}`,
  ]
    .filter(Boolean)
    .join("\n");
}
