import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import {
  appendRecord,
  continuationSignals,
  evalConfig,
  isCorrection,
  newTurn,
  outcomeRecord,
  parseUsage,
  pruneEvalLog,
  readEvalLog,
} from "../src/evallog.mjs";
import { escalateInLoop, loopEscalationTriggers, decide } from "../src/policy.mjs";
import { decisionRecord, startProxy } from "../src/proxy.mjs";
import { replay, formatReport, successSignal, turnCost } from "../src/replay.mjs";
import { retentionMs } from "../src/status.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = join(HERE, "fixtures", "eval-sample.jsonl");
const ALL = ["haiku", "sonnet", "opus"];

// ---------------------------------------------------------------- log format

test("evaluation log is off unless JEV_EVAL_LOG is set", () => {
  assert.equal(evalConfig({}), null);
  assert.equal(evalConfig({ JEV_EVAL_LOG: "0" }), null);
  assert.match(evalConfig({ JEV_EVAL_LOG: "1" }).file, /eval\.jsonl$/);
  assert.deepEqual(evalConfig({ JEV_EVAL_LOG: "/x/y.jsonl", JEV_EVAL_RETENTION_DAYS: "5" }), { file: "/x/y.jsonl", retentionDays: 5 });
  assert.equal(evalConfig({ JEV_EVAL_LOG: "1", JEV_EVAL_RETENTION_DAYS: "bad" }).retentionDays, 30);
});

test("a decision record carries metadata and factors, never the prompt", () => {
  const rec = decisionRecord({
    conv: "k1",
    session: "11111111-2222-4333-8444-555555555555",
    turnId: "k1-1",
    from: "opus",
    jev: { choice: "claude-haiku-4-5-20251001", confidence: 0.9, metrics: { taskComplexity: 0.1 }, ms: 300, request: { state: { request: "SECRET PROMPT" } } },
    chosen: { id: "claude-haiku-4-5-20251001", tier: "haiku" },
    decision: { tier: "haiku", reason: "jev" },
    model: "claude-haiku-4-5-20251001",
    contextTokens: 1200,
    available: ALL,
    override: null,
    at: Date.parse("2026-12-09T12:00:00Z"),
  });
  assert.equal(rec.type, "decision");
  assert.equal(rec.change, "down");
  assert.equal(rec.jevTier, "haiku");
  assert.equal(rec.ts, "2026-12-09T12:00:00.000Z");
  assert.notEqual(rec.session, "11111111-2222-4333-8444-555555555555", "session id is hashed");
  assert.equal(JSON.stringify(rec).includes("SECRET PROMPT"), false, "no prompt text in the log");
  for (const key of ["turnId", "conv", "from", "jevChoice", "confidence", "metrics", "reason", "tier", "model", "contextTokens", "override"]) {
    assert.ok(key in rec, key);
  }
});

test("records append as versioned JSONL and old lines are pruned", () => {
  const dir = mkdtempSync(join(tmpdir(), "jev-eval-"));
  const cfg = { file: join(dir, "sub", "eval.jsonl"), retentionDays: 30 };
  appendRecord(cfg, { type: "decision", ts: "2020-01-01T00:00:00.000Z", turnId: "old" });
  appendRecord(cfg, { type: "decision", ts: new Date().toISOString(), turnId: "new" });
  const lines = readFileSync(cfg.file, "utf8").trim().split("\n");
  assert.equal(lines.length, 2);
  assert.equal(JSON.parse(lines[0]).v, 1);
  assert.equal(pruneEvalLog(cfg), 1);
  assert.deepEqual(readEvalLog(cfg.file).map((r) => r.turnId), ["new"]);
  assert.equal(pruneEvalLog({ ...cfg, retentionDays: 0 }), 0, "0 keeps everything");
});

test("an outcome record summarises the turn without the internal hash", () => {
  const turn = newTurn("t-1", 1000);
  turn.lastHash = "abc";
  const rec = outcomeRecord("k", turn, { userCorrected: true, at: 4000 });
  assert.equal(rec.durationMs, 3000);
  assert.equal(rec.userCorrected, true);
  assert.equal("lastHash" in rec, false);
  assert.equal(rec.turnId, "t-1");
});

test("continuation signals read tool errors and side-effect tools only", () => {
  const body = {
    messages: [
      { role: "user", content: "fix the build" },
      { role: "assistant", content: [{ type: "tool_use", name: "Bash", input: { command: "npm test" } }, { type: "tool_use", name: "Read" }] },
      { role: "user", content: [{ type: "tool_result", is_error: true, content: "boom" }, { type: "tool_result", content: "ok" }] },
    ],
  };
  assert.deepEqual(continuationSignals(body), { toolResults: 2, toolErrors: 1, tools: ["Bash", "Read"], sideEffects: 1 });
  assert.deepEqual(continuationSignals({ messages: [{ role: "user", content: "hi" }] }), { toolResults: 0, toolErrors: 0, tools: [], sideEffects: 0 });
});

test("user corrections and usage are recognised", () => {
  assert.equal(isCorrection("não, está errado"), true);
  assert.equal(isCorrection("that's wrong, revert it"), true);
  assert.equal(isCorrection("now add a test"), false);
  assert.deepEqual(parseUsage('{"usage":{"input_tokens":12,"output_tokens":3,"cache_read_input_tokens":400}}'), {
    input_tokens: 12,
    output_tokens: 3,
    cache_read_input_tokens: 400,
  });
});

test("status retention is configurable and defaults to 7 days", () => {
  assert.equal(retentionMs({}), 7 * 86400000);
  assert.equal(retentionMs({ JEV_STATUS_RETENTION_DAYS: "30" }), 30 * 86400000);
  assert.equal(retentionMs({ JEV_STATUS_RETENTION_DAYS: "-1" }), 7 * 86400000);
});

// ---------------------------------------------------------------- loop escalation

test("loop escalation is off by default and parses its triggers", () => {
  assert.deepEqual(loopEscalationTriggers({}), []);
  assert.deepEqual(loopEscalationTriggers({ JEV_LOOP_ESCALATE: "1" }), ["error"], "side-effect must be named");
  assert.deepEqual(loopEscalationTriggers({ JEV_LOOP_ESCALATE: "error,side-effect" }), ["error", "side-effect"]);
  assert.deepEqual(loopEscalationTriggers({ JEV_LOOP_ESCALATE: "error, bogus" }), ["error"]);
});

test("a tool error lifts a fast turn one step", () => {
  const up = escalateInLoop({ tier: "haiku", escalated: false, signals: { toolErrors: 1, sideEffects: 0 }, triggers: ["error"], available: ALL });
  assert.deepEqual(up, { tier: "sonnet", reason: "loop-tool-error" });
});

test("a side-effect tool lifts only when that trigger is on", () => {
  const s = { toolErrors: 0, sideEffects: 1 };
  assert.equal(escalateInLoop({ tier: "haiku", escalated: false, signals: s, triggers: ["error"], available: ALL }), null);
  assert.deepEqual(escalateInLoop({ tier: "haiku", escalated: false, signals: s, triggers: ["side-effect"], available: ALL }), {
    tier: "sonnet",
    reason: "loop-side-effect",
  });
});

test("escalation happens once, never past opus, never into fable, never down", () => {
  const s = { toolErrors: 2, sideEffects: 2 };
  const t = ["error", "side-effect"];
  assert.equal(escalateInLoop({ tier: "haiku", escalated: true, signals: s, triggers: t, available: ALL }), null);
  assert.equal(escalateInLoop({ tier: "opus", escalated: false, signals: s, triggers: t, available: [...ALL, "fable"] }), null);
  assert.deepEqual(escalateInLoop({ tier: "sonnet", escalated: false, signals: s, triggers: t, available: ALL }).tier, "opus");
  assert.equal(escalateInLoop({ tier: "haiku", escalated: false, signals: s, triggers: t, available: ["haiku", "opus"] }), null);
  assert.equal(escalateInLoop({ tier: "haiku", escalated: false, signals: { toolErrors: 0, sideEffects: 0 }, triggers: t, available: ALL }), null);
});

test("decide accepts a known override and threshold overrides without changing defaults", () => {
  const base = { prompt: "", current: "opus", available: ALL, contextTokens: 50000, jev: { choice: "haiku", confidence: 0.95 } };
  assert.equal(decide(base).tier, "opus", "default cache guard unchanged");
  assert.equal(decide({ ...base, thresholds: { downgradeMaxContextTokens: 100000 } }).tier, "haiku");
  assert.equal(decide({ ...base, override: "sonnet" }).reason, "override");
  assert.equal(decide({ ...base, prompt: "use haiku", override: null }).tier, "opus", "a given null override skips detection");
});

function upstreamStub(seen) {
  return http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      if (req.url.startsWith("/v1/models")) return res.end('{"data":[]}');
      seen.push(JSON.parse(Buffer.concat(chunks)));
      res.setHeader("content-type", "application/json");
      res.end('{"id":"m","type":"message","usage":{"input_tokens":7,"output_tokens":2}}');
    });
  });
}

async function runLoop(env, t) {
  const seen = [];
  const up = upstreamStub(seen);
  await new Promise((r) => up.listen(0, "127.0.0.1", r));
  t.after(() => up.close());
  const { port, close } = await startProxy({
    upstreamURL: `http://127.0.0.1:${up.address().port}`,
    route: async () => ({ choice: "claude-haiku-4-5-20251001", confidence: 0.95, ms: 1, metrics: { taskComplexity: 0.1 } }),
    env,
  });
  t.after(close);
  const send = (messages) =>
    fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "jev-router", tools: [{ name: "Bash" }], messages }),
    }).then((r) => r.text());
  const opening = [{ role: "user", content: `rename a variable ${Math.random()}` }];
  await send(opening);
  await send([
    ...opening,
    { role: "assistant", content: [{ type: "tool_use", name: "Bash", input: {} }] },
    { role: "user", content: [{ type: "tool_result", is_error: true, content: "x" }] },
  ]);
  await send([...opening, { role: "assistant", content: "done" }, { role: "user", content: "não, está errado" }]);
  return seen;
}

test("proxy: without the variable a failing loop stays on the turn's tier", async (t) => {
  const seen = await runLoop({}, t);
  assert.deepEqual(seen.slice(0, 2).map((b) => b.model), ["claude-haiku-4-5-20251001", "claude-haiku-4-5-20251001"]);
});

test("proxy: JEV_LOOP_ESCALATE lifts the loop after a tool error and the eval log records it", async (t) => {
  const file = join(mkdtempSync(join(tmpdir(), "jev-eval-")), "eval.jsonl");
  const seen = await runLoop({ JEV_LOOP_ESCALATE: "error", JEV_EVAL_LOG: file }, t);
  assert.equal(seen[0].model, "claude-haiku-4-5-20251001");
  assert.equal(seen[1].model, "claude-sonnet-5", "escalated after the tool error");
  const recs = readEvalLog(file);
  const [d1] = recs.filter((r) => r.type === "decision");
  const [o1] = recs.filter((r) => r.type === "outcome");
  assert.equal(d1.tier, "haiku");
  assert.equal(o1.turnId, d1.turnId);
  assert.equal(o1.toolErrors, 1);
  assert.equal(o1.userCorrected, true, "the next prompt reads as a correction");
  assert.equal(o1.escalations[0].to, "sonnet");
  assert.ok(o1.usage.input_tokens >= 7);
  assert.equal(readFileSync(file, "utf8").includes("rename a variable"), false, "no prompt text");
});

// ---------------------------------------------------------------- replay

test("replaying the logged policy reproduces the logged tiers", () => {
  const r = replay(readEvalLog(FIXTURE));
  assert.equal(r.turns, 6);
  assert.equal(r.withOutcome, 5);
  assert.equal(r.changed, 0);
  assert.equal(r.costNew, r.costCurrent);
  assert.equal(r.newDowngrades, 2);
  assert.equal(r.newDowngradesWithoutSuccess, 2, "a-1 had an error, b-3 has no outcome");
  assert.deepEqual(r.logged, { downgrades: 2, downgradesWithNegative: 1, upgrades: 1, upgradesWithNegative: 0, negativeTurns: 2 });
});

test("replaying a looser cache guard moves a turn down and lowers the estimate", () => {
  const r = replay(readEvalLog(FIXTURE), { thresholds: { downgradeMaxContextTokens: 100000 } });
  assert.equal(r.changed, 1);
  assert.equal(r.movedDown, 1);
  assert.ok(r.costNew < r.costCurrent);
  assert.equal(r.newDowngradesWithoutSuccess, 1, "b-2 had a success signal");
});

test("replaying loop escalation counts the turns it would lift", () => {
  const r = replay(readEvalLog(FIXTURE), { loopEscalation: ["error"] });
  assert.equal(r.loopEscalations, 1);
  assert.equal(r.movedUp, 1);
});

test("success needs an outcome with no error, retry or correction", () => {
  assert.equal(successSignal(null), null);
  assert.equal(successSignal({ toolErrors: 0, retries: 0, apiErrors: 0, userCorrected: false }), true);
  assert.equal(successSignal({ toolErrors: 0, retries: 1, apiErrors: 0, userCorrected: false }), false);
});

test("cost uses list prices and falls back to the context size", () => {
  assert.equal(turnCost("opus", { input_tokens: 1e6 }, 0), 4);
  assert.equal(turnCost("haiku", {}, 1e6), 0.1);
});

test("the replay CLI prints a report for the fixture", () => {
  const bin = join(HERE, "..", "bin", "jev-router.mjs");
  const dir = mkdtempSync(join(tmpdir(), "jev-pol-"));
  const pol = join(dir, "p.json");
  writeFileSync(pol, JSON.stringify({ thresholds: { downgradeMaxContextTokens: 100000 } }));
  const out = execFileSync(process.execPath, [bin, "replay", "--log", FIXTURE, "--policy", pol], { encoding: "utf8" });
  assert.match(out, /Turns replayed: 6/);
  assert.match(out, /Tier changes vs logged run: 1 \(0 up, 1 down\)/);
  assert.match(formatReport(replay(readEvalLog(FIXTURE))), /Logged downgrades followed by a negative signal: 1\/2/);
  assert.ok(existsSync(FIXTURE));
});
