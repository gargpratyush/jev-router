#!/usr/bin/env node
// jev-router replay --policy <file> [--log <file>] [--json]
// Re-applies a routing policy to a saved evaluation log (JEV_EVAL_LOG) without calling Jev.
import { existsSync } from "node:fs";
import { readEvalLog, DEFAULT_EVAL_FILE } from "../src/evallog.mjs";
import { formatReport, loadPolicy, replay } from "../src/replay.mjs";

const USAGE = `usage: jev-router replay [--policy <file.json|file.mjs>] [--log <eval.jsonl>] [--json]

  --policy  thresholds/prices/loopEscalation (JSON) or a module exporting decide/thresholds.
            Omitted: the current built-in policy (a baseline replay).
  --log     evaluation log; defaults to $JEV_EVAL_LOG or ${DEFAULT_EVAL_FILE}
  --json    print the summary as JSON`;

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

if (args[0] !== "replay" || args.includes("--help") || args.includes("-h")) {
  console.log(USAGE);
  process.exit(args[0] === "replay" ? 0 : 1);
}

const envLog = process.env.JEV_EVAL_LOG && process.env.JEV_EVAL_LOG !== "1" ? process.env.JEV_EVAL_LOG : null;
const logFile = flag("--log") ?? envLog ?? DEFAULT_EVAL_FILE;
if (!existsSync(logFile)) {
  console.error(`no evaluation log at ${logFile} (set JEV_EVAL_LOG=1 while running jev-claude to record one)`);
  process.exit(1);
}
const policy = await loadPolicy(flag("--policy"));
const result = replay(readEvalLog(logFile), policy);
console.log(args.includes("--json") ? JSON.stringify(result, null, 2) : formatReport(result));
