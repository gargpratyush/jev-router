# Evaluation log, loop escalation and replay

All three are off by default. The default routing behaviour is unchanged.

## Why

The router saves money by picking a cheaper model, and a saving is easy to measure. Whether the
cheaper model was enough is not. Optimising the saving alone would reward downgrades that
quietly fail. So the log keeps the saving and the after-effects apart, and the replay reports
them as separate numbers instead of one score.

## Evaluation log (`JEV_EVAL_LOG`)

`JEV_EVAL_LOG=1` writes to `~/.jev-router/eval.jsonl`; any other value is used as the path.
`JEV_EVAL_RETENTION_DAYS` (default 30, `0` keeps all) drops older lines when the proxy starts.
Each line is one JSON object with `v` (format version, currently 1) and `type`.

### `decision` (written when a turn is routed)

| Field | Meaning |
| --- | --- |
| `ts` | ISO timestamp |
| `turnId`, `conv` | turn id; conversation key (hash) |
| `session` | hash of Claude Code's session id |
| `from` | tier the conversation was on before this turn |
| `jevChoice`, `jevTier` | model id and tier Jev picked (null if Jev failed) |
| `confidence`, `probabilities` | Jev's confidence and distribution over model ids |
| `metrics` | factor scores 0..1: `taskComplexity`, `reasoningRequired`, `toolComplexity`, `contextSize` |
| `jevMs` | Jev latency |
| `reason` | policy reason (`jev`, `override`, `low-confidence-no-downgrade`, ...) |
| `tier`, `model` | what the turn ran on |
| `change` | `up`, `down` or `same` versus `from` |
| `contextTokens` | the proxy's estimate of conversation size |
| `available` | tiers the account could use |
| `override` | tier named explicitly in the prompt, or null (the text itself is not kept) |

### `outcome` (written when the next turn starts, the conversation is evicted, or the process exits)

| Field | Meaning |
| --- | --- |
| `turnId`, `conv`, `ts`, `durationMs` | identity and wall time of the turn |
| `requests` | API requests in the turn (opening + tool-loop continuations) |
| `toolResults`, `toolErrors` | tool results returned, and how many had `is_error` |
| `sideEffects`, `tools` | side-effect tool calls; call counts by tool name |
| `retries` | the same request sent again (Claude Code retrying) |
| `apiErrors` | upstream responses with status ≥ 400 |
| `ttfbMs` | time to the first response byte of the opening request |
| `usage` | summed `input_tokens`, `output_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens` |
| `escalations` | mid-loop escalations: `from`, `to`, `reason`, `atRequest` |
| `userCorrected` | whether the next prompt reads as a correction (a heuristic; only the boolean is kept) |

Example:

```json
{"v":1,"type":"decision","ts":"2026-12-09T12:00:00.000Z","turnId":"a-1","conv":"aaaaaaaaaaaa","session":"111111111111","from":"opus","jevChoice":"claude-haiku-4-5-20251001","jevTier":"haiku","confidence":0.9,"probabilities":null,"metrics":{"taskComplexity":0.1,"reasoningRequired":0.1,"toolComplexity":0.2,"contextSize":0.02},"jevMs":310,"reason":"jev","tier":"haiku","model":"claude-haiku-4-5-20251001","change":"down","contextTokens":5000,"available":["haiku","sonnet","opus"],"override":null}
```

Privacy: no prompt or response text, no tool inputs or outputs. To read token usage, the proxy
asks the API for an uncompressed response while the log is on (more bandwidth).

Limits: `userCorrected` is a keyword heuristic. `retries` only catches an identical request
body. A session killed without a clean exit can leave its last turn without an outcome.

## Loop escalation (`JEV_LOOP_ESCALATE`)

`error`: a tool result with `is_error`. `side-effect`: the assistant called Bash, Write, Edit,
MultiEdit or NotebookEdit; it counts read-only Bash calls too, so it is never on unless named. `1`: `error` only. The turn moves up one tier, once per turn, never past Opus,
never into Fable, never down, and never when the user chose a model. The rest of the turn then
runs on the new tier, which rebuilds the prompt cache once; replay first to see what it would cost.

## Replay

```bash
jev-router replay [--policy policy.json|policy.mjs] [--log eval.jsonl] [--json]
```

A JSON policy may contain:

```json
{
  "thresholds": { "minConfidence": 0.3, "uncertainCeiling": "sonnet", "downgradeMaxContextTokens": 20000 },
  "loopEscalation": ["error"],
  "prices": { "sonnet": { "in": 2, "out": 10, "cacheRead": 0.05 } }
}
```

A `.mjs` policy may export `decide` (same signature as `src/policy.mjs`) and/or `thresholds`.
Without `--policy` the built-in policy is replayed, which should reproduce the logged tiers.

The report gives: turns and how many have an outcome; tier changes against the logged run;
estimated cost of both (list prices per million tokens, cache writes at 2× input, cache reads at
the model's discount; a switch the logged run did not make turns cached tokens into cache
writes); downgrades under the policy and how many lack a success signal (success = an outcome
with no tool error, retry, API error or correction); and, as a separate metric, logged
downgrades and upgrades followed by a negative signal.

The replay reuses recorded factors; it cannot know how a different model would have done on the
same turn. A downgrade "without a success signal" is a risk count, not a measured failure.
Escalation in replay prices the whole turn at the higher tier, an upper bound.

Example with `test/fixtures/eval-sample.jsonl` and a looser cache guard plus error escalation:

```
Turns replayed: 6 (5 with an outcome record)
Tier changes vs logged run: 2 (1 up, 1 down)
Estimated cost (USD, list prices): logged 0.2351 -> policy 0.2349 (-0.0002)
Downgrades under the policy: 3; without a success signal in the log: 1
Loop escalations the policy would trigger: 1
Logged downgrades followed by a negative signal: 1/2 (50.0%)
Logged upgrades followed by a negative signal: 0/1 (0.0%)
Decision reasons under the policy: jev=4, low-confidence-no-downgrade/no-change=1, override=1
```
