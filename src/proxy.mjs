import http from "node:http";
import https from "node:https";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import {
  TIERS,
  tierOf,
  idOf,
  availableTiers,
  tierSpec,
  isAuto,
  shouldUseExactModel,
} from "./config.mjs";
import { askJev } from "./router.mjs";
import { decide, detectOverride, escalateInLoop, loopEscalationTriggers } from "./policy.mjs";
import { log } from "./log.mjs";
import { writeDecision, writeStatus } from "./status.mjs";
import {
  addSignals,
  addUsage,
  appendRecord,
  continuationSignals,
  evalConfig,
  isCorrection,
  newTurn,
  outcomeRecord,
  parseUsage,
  pruneEvalLog,
} from "./evallog.mjs";
import { rankOf } from "./config.mjs";

const ANTHROPIC_BASE_URL = "https://api.anthropic.com";
const debug = (line) => process.env.JEV_DEBUG && log(line);

/**
 * Claude Code converts draft-04 relics in MCP tool schemas before sending them first-party,
 * but skips that when ANTHROPIC_BASE_URL is set, so the API rejects the request. In draft
 * 2020-12 `exclusiveMinimum`/`exclusiveMaximum` are numbers, not booleans.
 */
export function sanitizeSchema(node) {
  if (Array.isArray(node)) return node.forEach(sanitizeSchema);
  if (!node || typeof node !== "object") return;
  for (const [key, bound] of [
    ["exclusiveMinimum", "minimum"],
    ["exclusiveMaximum", "maximum"],
  ]) {
    if (typeof node[key] === "boolean") {
      if (node[key] && typeof node[bound] === "number") {
        node[key] = node[bound];
        delete node[bound];
      } else {
        delete node[key];
      }
    }
  }
  for (const v of Object.values(node)) sanitizeSchema(v);
}

/**
 * The text of a genuinely new user turn, or null.
 *
 * A turn can continue for many requests while Claude works through tool calls, and those
 * continuations end in a `tool_result` rather than typed text. Routing them would re-ask
 * Jev on every tool call and let the model flip mid-task, so only the opening request of a
 * turn counts. Claude Code also injects `<system-reminder>` blocks into the user message,
 * which are noise to a router and measurably blunt Jev's confidence, so they are removed.
 */
export function newTurnPrompt(body) {
  if (!Array.isArray(body?.tools) || body.tools.length === 0) return null; // auxiliary call
  const last = body?.messages?.[body.messages.length - 1];
  if (!last || last.role !== "user") return null;
  let text;
  if (typeof last.content === "string") {
    text = last.content;
  } else if (Array.isArray(last.content)) {
    if (last.content.some((b) => b.type === "tool_result")) return null;
    text = last.content
      .filter((b) => b.type === "text")
      .map((b) => b.text)
      .join("\n");
  } else {
    return null;
  }
  return text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").trim() || null;
}

/**
 * Points a request at a tier, removing request fields that tier cannot accept. Claude Code
 * composes the body for whatever model it thinks it is talking to, so downgrading to Haiku
 * while leaving `thinking: {type:"adaptive"}` in place is a hard 400.
 */
export function applyTier(body, tierName, model = idOf(tierName)) {
  const tier = tierSpec(tierName);
  if (!tier) return body;
  body.model = model;
  if (!tier.thinking) {
    delete body.thinking;
    // A context-management strategy that prunes thinking blocks is itself rejected once
    // thinking is gone, so it has to go with it.
    const edits = body.context_management?.edits;
    if (Array.isArray(edits)) {
      body.context_management.edits = edits.filter((e) => !/thinking/i.test(e?.type ?? ""));
      if (body.context_management.edits.length === 0) delete body.context_management;
    }
  }
  if (!tier.effort && body.output_config) {
    delete body.output_config.effort;
    if (Object.keys(body.output_config).length === 0) delete body.output_config;
  }
  return body;
}

/** Exact Claude models reported by the account, newest first; static ids are the cold-start fallback. */
export function claudeModels(catalog = []) {
  const models = catalog
    .filter((model) => tierOf(model?.id))
    .map((model) => ({
      id: model.id,
      tier: tierOf(model.id),
      description: [
        model.display_name,
        model.created_at && `released ${model.created_at.slice(0, 10)}`,
        model.max_input_tokens && `${model.max_input_tokens} input tokens`,
      ].filter(Boolean).join("; "),
    }));
  return models.length
    ? models
    : TIERS.map((tier) => ({ id: tier.id, tier: tier.name, description: tier.id }));
}

const modelForTier = (models, tier) => models.find((model) => model.tier === tier)?.id ?? idOf(tier);

/**
 * Identifies the conversation a request belongs to. Claude Code runs sub-agents through the
 * same endpoint, so a single pinned model would let a sub-agent's choice leak into the main
 * conversation.
 *
 * Only stable fields may be used. Claude Code moves its `cache_control` breakpoint between
 * requests and rewrites message metadata, so the key is built from the session id plus the
 * text of the first message, which is fixed once a conversation starts and differs between
 * the main agent and each sub-agent.
 */
/**
 * Session id Claude Code embeds in request metadata, or "" when it isn't present.
 * `metadata.user_id` is a JSON string, not a plain id.
 */
export function sessionOf(body) {
  try {
    return JSON.parse(body?.metadata?.user_id ?? "{}").session_id ?? "";
  } catch {
    return "";
  }
}

export function conversationKey(body) {
  const session = sessionOf(body);
  const content = body?.messages?.[0]?.content;
  const text =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content
            .filter((b) => b.type === "text")
            .map((b) => b.text)
            .join("")
        : "";
  return createHash("sha1").update(`${session}|${text}`).digest("hex").slice(0, 12);
}

/**
 * Records the tier Claude Code is asking for and reports whether the user has taken manual
 * control. The first tier seen in a conversation is the baseline; any later change means the
 * user picked a model with /model, and an explicit choice must beat the router. Compared by
 * tier rather than exact model id, because Claude Code varies the id within a tier.
 */
export function observeModel(state, current) {
  state.baseline ??= current;
  if (current !== state.baseline) state.manual = true;
  return state.manual;
}


/** Short stable hash, so identifiers in the evaluation log are not raw session ids. */
const shortHash = (text) => createHash("sha1").update(String(text)).digest("hex").slice(0, 12);

/** The decision record for the evaluation log: metadata and Jev's factors, no prompt text. */
export function decisionRecord({ conv, session, turnId, from, jev, chosen, decision, model, contextTokens, available, override, at = Date.now() }) {
  const step = rankOf(decision.tier) - rankOf(from);
  return {
    type: "decision",
    ts: new Date(at).toISOString(),
    turnId,
    conv,
    session: session ? shortHash(session) : null,
    from,
    jevChoice: chosen?.id ?? null,
    jevTier: chosen?.tier ?? null,
    confidence: jev?.confidence ?? null,
    probabilities: jev?.probabilities ?? null,
    metrics: jev?.metrics ?? null,
    jevMs: jev?.ms ?? null,
    reason: decision.reason,
    tier: decision.tier,
    model,
    change: step > 0 ? "up" : step < 0 ? "down" : "same",
    contextTokens,
    available,
    override,
  };
}

export async function startProxy({ upstreamURL = ANTHROPIC_BASE_URL, route = askJev, env = process.env } = {}) {
  // Optional evaluation log and loop escalation; both off unless their variables are set.
  const evalCfg = evalConfig(env);
  const triggers = loopEscalationTriggers(env);
  if (evalCfg) pruneEvalLog(evalCfg);
  let turnSeq = 0;
  // Tier routed for each conversation's turn in flight, reused by its follow-up requests and
  // by the cache-rebuild guard, which needs to know what the prompt cache was built on.
  const convos = new Map();
  const finishTurn = (key, state, userCorrected = null) => {
    if (evalCfg && state.turn) appendRecord(evalCfg, outcomeRecord(key, state.turn, { userCorrected }));
    state.turn = null;
  };
  const finishAll = () => {
    for (const [key, state] of convos) finishTurn(key, state);
  };
  if (evalCfg) process.once("exit", finishAll);
  const catalog = new Map();
  const stateFor = (key) => {
    let s = convos.get(key);
    if (!s) {
      if (convos.size > 50) {
        const oldest = convos.keys().next().value;
        finishTurn(oldest, convos.get(oldest));
        convos.delete(oldest);
      }
      convos.set(key, (s = { tier: null }));
    }
    return s;
  };

  const server = http.createServer((req, res) => {
    // Claude Code probes the base URL before its first request.
    if (req.method === "HEAD") return res.writeHead(200).end();

    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      let out = Buffer.concat(chunks);
      // Turn this request belongs to, when the evaluation log is on; read by the response side.
      let turnRef = null;
      let openingRequest = false;

      if (/^\/v1\/messages/.test(req.url ?? "")) {
        try {
          const body = JSON.parse(out.toString());
          // Claude Code's request shape is undocumented and moves; JEV_DUMP captures it.
          if (process.env.JEV_DUMP) {
            writeFileSync(`${process.env.JEV_DUMP}.${Date.now()}.json`, JSON.stringify(body, null, 2));
          }
          body.tools?.forEach((t) => sanitizeSchema(t.input_schema));

          // Anything that is not the sentinel is a model the user chose, and an explicit
          // choice beats the router. That also covers Claude Code's own cheap Haiku calls
          // for titles and summaries, which must never be pinned up to the session's tier.
          if (!isAuto(body.model)) {
            debug(`passthrough, user selected ${body.model}`);
            // Only a real agent turn reflects the user's choice. Claude Code's own auxiliary
            // calls carry no tools and must not flip the status line to manual mid-session.
            if (Array.isArray(body.tools)) {
              writeStatus(sessionOf(body), { manual: true, at: Date.now() });
            }
          } else {
            const key = conversationKey(body);
            const state = stateFor(key);
            // What the prompt cache was built on, which is what a downgrade would discard.
            const current = state.tier ?? "opus";
            const prompt = newTurnPrompt(body);
            const explaining = prompt?.includes("<jev-explain>");
            let fresh = null;
            if (prompt && !explaining) {
              const models = claudeModels([...catalog.values()]).filter((model) =>
                availableTiers().includes(model.tier),
              );
              const available = [...new Set(models.map((model) => model.tier))];
              const currentModel = state.model ?? modelForTier(models, current);
              const contextTokens = Math.round(JSON.stringify(body.messages).length / 4);
              const jev = await route({ prompt, current: currentModel, contextTokens, models });
              const chosen = models.find((model) => model.id === jev?.choice);
              const tierAnswer = jev && { ...jev, choice: chosen?.tier };
              const { tier, reason } = decide({
                prompt,
                jev: tierAnswer,
                current,
                available,
                contextTokens,
              });
              const model =
                shouldUseExactModel(reason, chosen?.tier, tier)
                  ? chosen.id
                  : tier === current
                    ? currentModel
                    : modelForTier(models, tier);
              state.tier = tier;
              state.model = model;
              state.escalated = false;
              const bodyHash = evalCfg ? shortHash(JSON.stringify(body.messages)) : null;
              if (evalCfg && state.turn && state.turn.lastHash === bodyHash) {
                // The same opening request again: Claude Code retrying after an API error.
                state.turn.retries += 1;
              } else if (evalCfg) {
                finishTurn(key, state, isCorrection(prompt));
                const turnId = `${key}-${Date.now().toString(36)}-${++turnSeq}`;
                state.turn = newTurn(turnId);
                state.turn.lastHash = bodyHash;
                openingRequest = true;
                appendRecord(
                  evalCfg,
                  decisionRecord({
                    conv: key,
                    session: sessionOf(body),
                    turnId,
                    from: current,
                    jev,
                    chosen,
                    decision: { tier, reason },
                    model,
                    contextTokens,
                    available,
                    override: detectOverride(prompt),
                  }),
                );
              }
              fresh = {
                prompt,
                model,
                confidence: jev?.confidence ?? null,
                metrics: jev?.metrics ?? null,
                reason,
                jev: jev ? { request: jev.request, response: jev.response } : null,
              };
              debug(
                `${key} ${jev ? `${jev.ms}ms p=${jev.confidence.toFixed(2)}` : "no-jev"} ` +
                  `${current} -> ${tier} (${reason}) ctx~${contextTokens} | ${prompt.slice(0, 60)}`,
              );
            }
            // A tool-loop continuation: read what the last step did (block types and tool
            // names only), for the evaluation log and the opt-in loop escalation.
            if (!prompt && state.tier && Array.isArray(body.tools) && body.tools.length > 0) {
              const signals = continuationSignals(body);
              if (signals.toolResults > 0) {
                if (state.turn) {
                  const hash = shortHash(JSON.stringify(body.messages));
                  if (hash === state.turn.lastHash) state.turn.retries += 1;
                  else addSignals(state.turn, signals);
                  state.turn.lastHash = hash;
                }
                if (triggers.length) {
                  const models = claudeModels([...catalog.values()]).filter((model) =>
                    availableTiers().includes(model.tier),
                  );
                  const up = escalateInLoop({
                    tier: state.tier,
                    escalated: state.escalated,
                    signals,
                    triggers,
                    available: [...new Set(models.map((model) => model.tier))],
                  });
                  if (up) {
                    debug(`${key} loop escalation ${state.tier} -> ${up.tier} (${up.reason})`);
                    state.turn?.escalations.push({ from: state.tier, to: up.tier, reason: up.reason, atRequest: state.turn.requests });
                    state.tier = up.tier;
                    state.model = modelForTier(models, up.tier);
                    state.escalated = true;
                  }
                }
              }
            }
            turnRef = state.turn;
            // The sentinel is not a real model, so every routed request must be rewritten,
            // including follow-ups that reuse the tier chosen for the turn.
            const tier = state.tier ?? current;
            const model = state.model ?? idOf(tier);
            debug(`${key} rewrite ${body.model} -> ${model}`);
            applyTier(body, tier, model);
            // Publish what went out. Claude Code's UI shows the row you picked, not the tier
            // it resolved to, so the status line is the only place this is visible.
            // `claude -p` omits metadata on the first request of a session, so there is no
            // session id to file the decision under and it would be dropped. The conversation
            // key is stable for the same conversation and is already what `debug` prints, so
            // it is the identifier a user can pass to `jev-explain` for a print-mode run.
            if (fresh && !explaining) {
              writeDecision(sessionOf(body) || key, { tier, ...fresh, at: Date.now() });
            }
          }
          out = Buffer.from(JSON.stringify(body));
        } catch (err) {
          debug(`passthrough, could not process body: ${err.message}`);
        }
      }

      const target = new URL(upstreamURL);
      const transport = target.protocol === "http:" ? http : https;
      const headers = { ...req.headers, host: target.host };
      delete headers["content-length"];
      if (req.method === "GET" && /^\/v1\/models(?:\?|$)/.test(req.url ?? "")) {
        delete headers["accept-encoding"];
      }
      // Under JEV_DEBUG, ask for an uncompressed stream so the model the API reports can be
      // read back out of it. Not worth the bandwidth cost in normal operation.
      if (process.env.JEV_DEBUG) delete headers["accept-encoding"];
      // The evaluation log reads token usage out of the response, which needs it uncompressed.
      if (turnRef) delete headers["accept-encoding"];
      const sentAt = Date.now();
      const upstream = transport.request(
        {
          hostname: target.hostname,
          port: target.port || undefined,
          path: `${target.pathname.replace(/\/$/, "")}${req.url}`,
          method: req.method,
          headers,
        },
        (up) => {
          const isModels = req.method === "GET" && /^\/v1\/models(?:\?|$)/.test(req.url ?? "");
          if (isModels) {
            const chunks = [];
            up.on("data", (chunk) => chunks.push(chunk));
            up.on("end", () => {
              const data = Buffer.concat(chunks);
              try {
                for (const model of JSON.parse(data.toString()).data ?? []) {
                  if (tierOf(model?.id)) catalog.set(model.id, model);
                }
              } catch (err) {
                debug(`could not read Claude model catalog: ${err.message}`);
              }
              const headers = { ...up.headers };
              delete headers["content-length"];
              res.writeHead(up.statusCode, headers);
              res.end(data);
            });
            return;
          }
          res.writeHead(up.statusCode, up.headers);
          if (turnRef) {
            const turn = turnRef;
            if (up.statusCode >= 400) turn.apiErrors += 1;
            let first = true;
            // A stream repeats usage fields (message_start, then cumulative message_delta), so
            // keep the largest value of each per response and add it to the turn once.
            const seen = {};
            up.on("data", (c) => {
              if (first && openingRequest) turn.ttfbMs = Date.now() - sentAt;
              first = false;
              for (const [k, v] of Object.entries(parseUsage(c.toString("utf8")))) seen[k] = Math.max(seen[k] ?? 0, v);
            });
            up.on("end", () => addUsage(turn, seen));
          }
          // Report the model the API itself says it used, so the routing can be confirmed
          // from the wire rather than trusted from our own decision log. Claude Code's UI
          // always shows the model it asked for, never the one we rewrote to.
          if (process.env.JEV_DEBUG) {
            let seen = false;
            up.on("data", (c) => {
              if (seen) return;
              const m = /"model"\s*:\s*"([^"]+)"/.exec(c.toString("utf8"));
              if (!m) return;
              seen = true;
              debug(`${up.statusCode} served by ${m[1]}`);
            });
          }
          up.pipe(res);
        },
      );
      upstream.on("error", (e) => {
        debug(`upstream error: ${e.message}`);
        if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
        res.end(JSON.stringify({ type: "error", error: { message: e.message } }));
      });
      if (out.length) upstream.write(out);
      upstream.end();
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { port: server.address().port, close: () => server.close() };
}
