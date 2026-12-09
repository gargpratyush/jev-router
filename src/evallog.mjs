// Evaluation log: one JSONL line per routing decision and one per turn outcome, so a policy can
// be judged later against what actually happened. Off unless JEV_EVAL_LOG is set. Holds
// metadata and Jev's factors only, never prompt or response text.
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const EVAL_VERSION = 1;
export const DEFAULT_EVAL_FILE = join(homedir(), ".jev-router", "eval.jsonl");
const DAY_MS = 24 * 60 * 60 * 1000;

/** Tools whose calls change something outside the conversation. */
export const SIDE_EFFECT_TOOLS = ["Bash", "Write", "Edit", "MultiEdit", "NotebookEdit"];

/**
 * Reads the evaluation settings from the environment.
 * JEV_EVAL_LOG: "1" for the default file, or a path. Unset or "0": off.
 * JEV_EVAL_RETENTION_DAYS: lines older than this are dropped when the proxy starts (default 30; 0 keeps all).
 */
export function evalConfig(env = process.env) {
  const raw = env.JEV_EVAL_LOG;
  if (!raw || raw === "0") return null;
  const days = Number(env.JEV_EVAL_RETENTION_DAYS ?? 30);
  return {
    file: raw === "1" ? DEFAULT_EVAL_FILE : raw,
    retentionDays: Number.isFinite(days) && days >= 0 ? days : 30,
  };
}

/** Appends one record. A broken log must never affect a request. */
export function appendRecord(cfg, record) {
  if (!cfg) return;
  try {
    mkdirSync(dirname(cfg.file), { recursive: true });
    appendFileSync(cfg.file, `${JSON.stringify({ v: EVAL_VERSION, ...record })}\n`, { mode: 0o600 });
  } catch {
    // Evaluation is best-effort.
  }
}

/** Drops lines older than the retention window. Returns how many were removed. */
export function pruneEvalLog(cfg, now = Date.now()) {
  if (!cfg || !cfg.retentionDays || !existsSync(cfg.file)) return 0;
  try {
    const lines = readFileSync(cfg.file, "utf8").split("\n").filter(Boolean);
    const keep = lines.filter((line) => {
      try {
        return now - Date.parse(JSON.parse(line).ts) <= cfg.retentionDays * DAY_MS;
      } catch {
        return false;
      }
    });
    if (keep.length === lines.length) return 0;
    const tmp = `${cfg.file}.tmp`;
    writeFileSync(tmp, keep.map((l) => `${l}\n`).join(""), { mode: 0o600 });
    renameSync(tmp, cfg.file);
    return lines.length - keep.length;
  } catch {
    return 0;
  }
}

/** Reads a log back as parsed records, skipping malformed lines. */
export function readEvalLog(file) {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });
}

/**
 * What a tool-loop continuation request reveals about the step that just ran: how many tool
 * results came back, how many were errors, and which tools the assistant had called.
 * Only block types and tool names are read; no content is kept.
 */
export function continuationSignals(body) {
  const messages = body?.messages ?? [];
  const last = messages[messages.length - 1];
  const prev = messages[messages.length - 2];
  const results = Array.isArray(last?.content) ? last.content.filter((b) => b?.type === "tool_result") : [];
  const calls =
    prev?.role === "assistant" && Array.isArray(prev.content)
      ? prev.content.filter((b) => b?.type === "tool_use").map((b) => String(b.name ?? ""))
      : [];
  return {
    toolResults: results.length,
    toolErrors: results.filter((b) => b.is_error === true).length,
    tools: calls,
    sideEffects: calls.filter((name) => SIDE_EFFECT_TOOLS.includes(name)).length,
  };
}

/**
 * Whether a new prompt reads as the user correcting the previous turn. A heuristic, and only
 * its boolean result is logged.
 */
const CORRECTION = /^\s*(?:n[ãa]o[\s,.!]|nope\b|no[\s,.!]|wrong\b|errad|est[áa] errad|that'?s (?:wrong|not)|isn'?t (?:right|what)|undo\b|revert\b|desfa[çc]a|volte|reverta|corrija|fix (?:that|it|this)\b|try again\b|tente de novo|de novo\b|still (?:broken|failing|wrong)|ainda (?:est[áa]|n[ãa]o))/i;
export const isCorrection = (prompt) => CORRECTION.test(prompt ?? "");

/** Token usage reported inside a streamed or plain Messages API response chunk, if any. */
export function parseUsage(text) {
  const out = {};
  for (const m of text.matchAll(/"(input_tokens|output_tokens|cache_read_input_tokens|cache_creation_input_tokens)"\s*:\s*(\d+)/g)) {
    out[m[1]] = Math.max(out[m[1]] ?? 0, Number(m[2]));
  }
  return out;
}

/** A fresh per-turn accumulator. */
export function newTurn(id, at = Date.now()) {
  return {
    id,
    startedAt: at,
    requests: 1,
    toolResults: 0,
    toolErrors: 0,
    sideEffects: 0,
    tools: {},
    retries: 0,
    apiErrors: 0,
    ttfbMs: null,
    escalations: [],
    usage: {},
    lastHash: null,
  };
}

/** Folds a continuation's signals into the turn. */
export function addSignals(turn, signals) {
  turn.requests += 1;
  turn.toolResults += signals.toolResults;
  turn.toolErrors += signals.toolErrors;
  turn.sideEffects += signals.sideEffects;
  for (const name of signals.tools) turn.tools[name] = (turn.tools[name] ?? 0) + 1;
}

/** Folds a response's usage into the turn (summed over the turn's requests). */
export function addUsage(turn, usage) {
  for (const [k, v] of Object.entries(usage)) turn.usage[k] = (turn.usage[k] ?? 0) + v;
}

/** The outcome record for a finished turn. */
export function outcomeRecord(conv, turn, { userCorrected = null, at = Date.now() } = {}) {
  const { lastHash, startedAt, id, ...rest } = turn;
  return {
    type: "outcome",
    ts: new Date(at).toISOString(),
    turnId: id,
    conv,
    durationMs: at - startedAt,
    userCorrected,
    ...rest,
  };
}
