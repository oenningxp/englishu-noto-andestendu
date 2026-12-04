// IA: um pedido de JSON passa por uma fila de provedores grátis até um deles responder algo que dê pra ler.
//   Groq (principal com PREFER_GROQ=1) → Gemini (reserva) → Cloudflare Workers AI (última reserva).
// Sem PREFER_GROQ, a Cloudflare vem primeiro e os outros só entram quando a cota dela acaba (erro 4006).
import { aiText } from "./tutor.js";
import { parts, quizSystem, REPLY_SCHEMA, CHECK_SCHEMA, SUG_SCHEMA, checkPrompt, sugPrompt, parseReplyOnly, parseCheck, parseSug } from "./pipeline.js";
import { HttpError, errText } from "./http.js";
import { utcDay, meterNeurons, meterExternal } from "./db.js";

export const QUOTA = "A cota grátis de IA de hoje acabou. Ela volta às 21h (horário de Brasília).";
// só o erro de cota da Cloudflare (4006); outros erros não podem virar "a cota acabou"
export const quotaErr = e => /\b4006\b|daily free allocation/i.test(String(e && (e.message || e)));
// erro de IA vira resposta: cota acabou (429) ou falha comum (502); o dono vê o erro bruto entre colchetes
export const aiFailure = (e, msg, owner = false) => new HttpError(quotaErr(e) ? 429 : 502, (quotaErr(e) ? QUOTA : msg) + (owner && e ? " [" + errText(e) + "]" : ""));

// ---------- estado compartilhado dentro da instância do Worker
let cfBlockedDay = ""; // dia (UTC) em que a Cloudflare disse "cota acabou": pula ela até virar o dia
export const cfBlocked = () => cfBlockedDay === utcDay();
export const blockCf = () => { cfBlockedDay = utcDay(); };
let geminiOffUntil = 0; // chave recusada (401/403): pula o Gemini por 10 minutos
export const geminiOn = env => !!env.GEMINI_API_KEY && Date.now() > geminiOffUntil;
export const stats = []; // últimos tempos (para /api/admin/speed)
const log = x => { stats.push(x); if (stats.length > 40) stats.shift(); };

// ---------- provedores externos (API no formato da OpenAI)
export const GROQ_URL = "https://api.groq.com/openai/v1";
export const GEMINI_URL = "https://generativelanguage.googleapis.com/v1beta/openai";
// cada modelo da Groq tem a sua cota diária; sugestões começam pelo menor
const groqModels = task => task === "sugestões" ? ["openai/gpt-oss-20b", "openai/gpt-oss-120b", "qwen/qwen3.8-27b"] : ["openai/gpt-oss-120b", "qwen/qwen3.8-27b", "openai/gpt-oss-20b"];
// Flash-Lite: a maior cota grátis do Gemini (por modelo, por dia)
export const geminiModels = env => String(env.GEMINI_MODELS || "gemini-3.5-flash-lite,gemini-3.1-flash-lite").split(",").map(x => x.trim()).filter(Boolean);
export function externalList(env, task) {
  return [...(env.GROQ_API_KEY ? groqModels(task).map(m => ["groq", m]) : []), ...(geminiOn(env) ? geminiModels(env).map(m => ["gemini", m]) : [])];
}
const firstText = d => (d && d.choices && d.choices[0] && d.choices[0].message && d.choices[0].message.content) || "";
const stripThink = t => String(t || "").replace(/<think>[\s\S]*?<\/think>/g, ""); // modelos que "pensam em voz alta" (Qwen)
// um pedido de chat no formato da OpenAI; devolve o JSON da resposta ou lança "<provedor> <status>: <mensagem>"
export async function chatCompletion(prov, env, body) {
  const [url, key] = prov === "groq" ? [GROQ_URL, env.GROQ_API_KEY] : [GEMINI_URL, env.GEMINI_API_KEY];
  const r = await fetch(url + "/chat/completions", { method: "POST", headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const d = await r.json().catch(() => ({}));
  if (prov === "gemini" && (r.status === 401 || r.status === 403)) geminiOffUntil = Date.now() + 10 * 60000;
  if (!r.ok) {
    const e = Array.isArray(d) ? d[0] && d[0].error : d.error;
    throw Object.assign(new Error(`${prov} ${r.status}: ${String((e && e.message) || "").slice(0, 160)}`), { status: r.status });
  }
  return d;
}
async function externalJson(prov, env, model, system, user, maxTokens, effort, uid, strict = true) {
  const messages = [{ role: "system", content: system }, { role: "user", content: user }];
  if (prov === "gemini") {
    const d = await chatCompletion("gemini", env, { model, messages, max_tokens: maxTokens + 300, temperature: 0.5, response_format: { type: "json_object" } });
    await meterExternal(env, uid, "gemini:" + model, 1); // o limite grátis do Gemini é contado em pedidos por dia
    return firstText(d);
  }
  let d;
  try {
    d = await chatCompletion("groq", env, { model, messages, max_completion_tokens: maxTokens + 1000, temperature: 0.5, ...(strict ? { response_format: { type: "json_object" } } : {}), ...(/gpt-oss/.test(model) ? { reasoning_effort: effort } : {}) });
  } catch (e) {
    // alguns modelos (Qwen) às vezes escapam do formato exigido: tenta de novo sem a exigência e lê o JSON do texto
    if (strict && e.status === 400 && /json/i.test(e.message)) return externalJson(prov, env, model, system, user, maxTokens, effort, uid, false);
    throw e;
  }
  const content = stripThink(firstText(d));
  await meterExternal(env, uid, model, (d.usage && d.usage.total_tokens) || Math.ceil((system.length + user.length + content.length) / 3.5));
  return content;
}

// ---------- Cloudflare Workers AI
// neurons por milhão de tokens [entrada, saída] (tabela de preços da Cloudflare), para estimar o uso
const RATES = {
  "@cf/openai/gpt-oss-120b": [31818, 68182], "@cf/openai/gpt-oss-20b": [18182, 27273],
  "@cf/meta/llama-3.3-70b-instruct-fp8-fast": [26668, 204805], "@cf/meta/llama-4-scout-17b-16e-instruct": [24545, 77273]
};
export const FREE_NEURONS = 10000;
function llmNeurons(model, r, inChars, outText) {
  const u = (r && r.usage) || {};
  const tin = u.prompt_tokens ?? u.input_tokens ?? Math.ceil(inChars / 3.5);
  const tout = u.completion_tokens ?? u.output_tokens ?? Math.ceil(String(outText || "").length / 3.5) + (/gpt-oss/.test(model) ? 150 : 0);
  const [a, b] = RATES[model] || [30000, 70000];
  return (tin * a + tout * b) / 1e6;
}
// cada modelo aceita um jeito de pedir JSON; o que funcionou fica lembrado e é tentado primeiro
const modeOk = new Map();
function modesFor(model, effort) {
  const m = [...(/gpt-oss/.test(model) ? ["responses"] : []), "schema", "plain"], ok = modeOk.get(model + "|" + effort);
  return ok ? [ok, ...m.filter(x => x !== ok)] : m;
}
function cfInput(mode, system, user, schema, maxTokens, effort) {
  if (mode === "responses") return { instructions: system, input: user, reasoning: { effort } }; // gpt-oss "pensa": pedimos pouco raciocínio
  const base = { messages: [{ role: "system", content: system }, { role: "user", content: user }], max_tokens: maxTokens, temperature: 0.5 };
  return mode === "schema" ? { ...base, response_format: { type: "json_schema", json_schema: schema } } : base;
}
async function cfJson(env, model, system, user, schema, parse, maxTokens, effort, task, uid) {
  let lastErr = null;
  for (const mode of modesFor(model, effort)) {
    const t0 = Date.now();
    try {
      const r = await env.AI.run(model, cfInput(mode, system, user, schema, maxTokens, effort));
      const txt = aiText(r), out = parse(txt);
      await meterNeurons(env, uid, task, llmNeurons(model, r, system.length + user.length, typeof txt === "string" ? txt : JSON.stringify(txt)));
      log({ task, effort, model, mode, ms: Date.now() - t0, ok: !!out });
      if (out) { modeOk.set(model + "|" + effort, mode); return { out }; }
    } catch (e) {
      log({ task, effort, model, mode, ms: Date.now() - t0, ok: false, error: errText(e).slice(0, 160) });
      console.error(model, mode, e); lastErr = e;
      if (quotaErr(e)) { blockCf(); break; } // cota acabou: não adianta tentar outro jeito
    }
  }
  return { err: lastErr };
}

// ---------- a fila
// opt: { models (Cloudflare preferidos), only ("groq:<m>", "gemini:<m>" ou um modelo da Cloudflare), effort, task, uid }
export async function aiJson(env, system, user, schema, parse, maxTokens = 1400, opt = {}) {
  const effort = opt.effort || "low", task = opt.task || "?", uid = opt.uid;
  let steps;
  const only = opt.only && opt.only.match(/^(groq|gemini):(.+)$/);
  if (only) steps = [{ prov: only[1], model: only[2] }];
  else if (opt.only) steps = [{ prov: "cf", model: opt.only }];
  else {
    const ext = externalList(env, task).map(([prov, model]) => ({ prov, model }));
    const cf = [...new Set([...(opt.models || []), env.MODEL, env.FALLBACK_MODEL].filter(Boolean))].map(model => ({ prov: "cf", model }));
    // externos primeiro (PREFER_GROQ ou Cloudflare sem cota hoje); senão eles só entram se a cota da Cloudflare acabar
    steps = ext.length && (env.PREFER_GROQ === "1" || cfBlocked()) ? [...ext, ...cf] : [...cf, ...ext.map(s => ({ ...s, ifCfBlocked: true }))];
  }
  let lastErr = null;
  for (const st of steps) {
    if (st.prov === "cf") {
      if (cfBlocked() && !opt.only) { lastErr = lastErr || new Error("4006: daily free allocation (Cloudflare)"); continue; }
      const r = await cfJson(env, st.model, system, user, schema, parse, maxTokens, effort, task, uid);
      if (r.out) return r.out;
      if (r.err) lastErr = r.err;
      continue;
    }
    if (st.ifCfBlocked && !cfBlocked()) continue;
    const t0 = Date.now(), name = st.prov + ":" + st.model;
    try {
      const out = parse(await externalJson(st.prov, env, st.model, system, user, maxTokens, effort, uid));
      log({ task, effort, model: name, ms: Date.now() - t0, ok: !!out });
      if (out) return out;
    } catch (e) {
      log({ task, effort, model: name, ms: Date.now() - t0, ok: false, error: errText(e).slice(0, 160) });
      console.error(name, e);
      if (opt.only) lastErr = e;
    }
  }
  if (lastErr) throw lastErr;
  return null;
}

// ---------- os pedidos do professor (ver pipeline.js): resposta, correção e sugestões
const partsCache = new Map();
export function tutorParts(T, nick) {
  const full = T.system(nick), key = T.lang + "|" + full.length + "|" + nick;
  if (!partsCache.has(key)) partsCache.set(key, parts(full, T.lang));
  return partsCache.get(key);
}
const replyModels = env => (env.REPLY_MODEL ? [env.REPLY_MODEL] : []);
const sugModels = env => (env.SUG_MODEL ? [env.SUG_MODEL] : replyModels(env));
export const isAngry = st => !!(st.settings && st.settings.angry);
// no modo bravo a fala do professor vem do quiz (ver pipeline.js)
export const askReply = (env, T, nick, st, opts, uid) => aiJson(env, isAngry(st) ? quizSystem(T.lang, T.name) : tutorParts(T, nick).reply, T.buildPrompt(st, opts), REPLY_SCHEMA, parseReplyOnly(T.parseReply), 700, { models: replyModels(env), task: "resposta", uid });
export const askCheck = (env, T, nick, st, unsure, uid) => aiJson(env, tutorParts(T, nick).check, checkPrompt(st, T.name, unsure, T.plain), CHECK_SCHEMA, parseCheck(T.parseReply), 1200, { effort: env.CHECK_EFFORT || "low", task: "correção", uid });
export const askSug = (env, T, nick, st, aiMsg, uid) => aiJson(env, tutorParts(T, nick).sug, sugPrompt(st, aiMsg, T.plain), SUG_SCHEMA, parseSug, 900, { models: sugModels(env), task: "sugestões", uid });
export const askMoreSug = (env, T, st, aiMsg, uid) => aiJson(env, T.MORE_SUG_SYSTEM, T.moreSugPrompt(st, aiMsg), T.MORE_SUG_SCHEMA, T.parseMoreSug, 1200, { models: env.SUG_MODEL ? [env.SUG_MODEL] : [], task: "sugestões", uid });
export const askExplain = (env, T, line, c, level, uid) => aiJson(env, T.EXPLAIN_SYSTEM, T.explainPrompt(line, c, level), T.EXPLAIN_SCHEMA, T.parseExplain, 900, { task: "explicações", uid });
export const askSimplify = (env, T, text, uid) => aiJson(env, T.SIMPLIFY_SYSTEM, T.simplifyPrompt(text), T.SIMPLIFY_SCHEMA, T.parseSimplify, 700, { task: "explicações", uid });
