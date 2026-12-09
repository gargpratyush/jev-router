import { TIER_NAMES, THRESHOLDS as DEFAULT_THRESHOLDS, OVERRIDE_PATTERNS, rankOf } from "./config.mjs";

/** The tier the user named explicitly in the prompt, or null. */
export function detectOverride(prompt) {
  const hit = OVERRIDE_PATTERNS.find((p) => p.re.test(prompt ?? ""));
  return hit ? hit.tier : null;
}

/**
 * Nearest tier the account can actually run. Prefers stepping up rather than down so we
 * never silently hand a hard task to a weaker model, but never steps up into `fable`
 * (which bills extra usage credits) unless that is what was asked for.
 */
function clampToAvailable(tier, available) {
  if (available.includes(tier)) return tier;
  const rank = rankOf(tier);
  const up = TIER_NAMES.filter(
    (t, i) => i > rank && available.includes(t) && (t !== "fable" || tier === "fable"),
  );
  if (up.length) return up[0];
  const down = TIER_NAMES.filter((t, i) => i < rank && available.includes(t));
  return down.length ? down[down.length - 1] : null;
}

/**
 * Turns a Jev answer into the model we will actually run. Pure and total: any missing,
 * malformed, or unavailable input falls back to the model already in use.
 *
 * @param {object} input
 * @param {string} input.prompt        raw user prompt, for explicit-override detection
 * @param {?{choice: string, confidence: number}} input.jev  null when Jev failed
 * @param {string} input.current       tier currently active in the session
 * @param {string[]} input.available   tier names the account can run
 * @param {number} input.contextTokens approximate size of the conversation so far
 * @param {?string} [input.override]   explicit tier already detected (replay has no prompt text);
 *                                     when omitted it is detected from `prompt`
 * @param {object} [input.thresholds]  overrides for THRESHOLDS (replay of an alternative policy)
 * @returns {{tier: string, reason: string, changed: boolean}}
 */
export function decide({ prompt, jev, current, available, contextTokens = 0, override: given, thresholds }) {
  const THRESHOLDS = { ...DEFAULT_THRESHOLDS, ...thresholds };
  const settle = (tier, reason) => {
    const final = clampToAvailable(tier, available) ?? current;
    const why = final === tier ? reason : `${reason}+unavailable`;
    return { tier: final, reason: final === current ? `${why}/no-change` : why, changed: final !== current };
  };

  const override = given !== undefined ? given : detectOverride(prompt);
  if (override) return settle(override, "override");

  if (!jev || !TIER_NAMES.includes(jev.choice)) return settle(current, "jev-unavailable");

  let target = jev.choice;

  if (jev.confidence < THRESHOLDS.minConfidence) {
    if (rankOf(target) < rankOf(current)) return settle(current, "low-confidence-no-downgrade");
    const ceiling = Math.max(rankOf(current), rankOf(THRESHOLDS.uncertainCeiling));
    if (rankOf(target) > ceiling) return settle(TIER_NAMES[ceiling], "low-confidence-capped");
  }

  if (rankOf(target) < rankOf(current) && contextTokens > THRESHOLDS.downgradeMaxContextTokens) {
    return settle(current, "downgrade-not-worth-cache-rebuild");
  }

  return settle(target, "jev");
}

/**
 * Loop escalation (opt-in, JEV_LOOP_ESCALATE). A turn that started on a cheap tier keeps it for
 * every tool-loop continuation; this lets observed trouble lift it once, mid-turn. Triggers are
 * a tool error (`error`) and a call to a tool with side effects (`side-effect`). It only ever
 * moves up, one step, never into `fable`, at most once per turn, and never under manual control.
 * The move rebuilds the prompt cache for the rest of the turn, which is why it is off by default.
 *
 * @param {object} input
 * @param {string} input.tier          tier the turn is running on
 * @param {boolean} input.escalated    whether this turn already escalated
 * @param {{toolErrors: number, sideEffects: number}} input.signals  from the continuation
 * @param {string[]} input.triggers    enabled triggers: "error", "side-effect"
 * @param {string[]} input.available   tier names the account can run
 * @param {string} [input.ceiling]     highest tier escalation may reach (default "opus")
 * @returns {?{tier: string, reason: string}} the new tier, or null to stay
 */
export function escalateInLoop({ tier, escalated, signals, triggers, available, ceiling = "opus" }) {
  if (escalated || !signals) return null;
  const why =
    triggers.includes("error") && signals.toolErrors > 0
      ? "loop-tool-error"
      : triggers.includes("side-effect") && signals.sideEffects > 0
        ? "loop-side-effect"
        : null;
  if (!why) return null;
  const next = TIER_NAMES[rankOf(tier) + 1];
  if (!next || next === "fable" || rankOf(next) > rankOf(ceiling) || !available.includes(next)) return null;
  return { tier: next, reason: why };
}

/**
 * Reads JEV_LOOP_ESCALATE: unset/"0" off, "1" tool errors only, or a comma list of triggers.
 * `side-effect` must be named: it counts every Bash call, read-only ones included, so it would
 * lift almost every coding loop.
 */
export function loopEscalationTriggers(env = process.env) {
  const raw = env.JEV_LOOP_ESCALATE;
  if (!raw || raw === "0") return [];
  if (raw === "1") return ["error"];
  return raw.split(",").map((s) => s.trim()).filter((s) => s === "error" || s === "side-effect");
}
