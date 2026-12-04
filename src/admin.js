// Rotas só do dono: exportação das conversas, painel de uso da cota, teste de velocidade e diagnóstico da voz.
import { json, fail, errText } from "./http.js";
import { isOwner, spDay, utcDay, dailyLimit, namesOf } from "./db.js";
import { aiJson, tutorParts, externalList, geminiModels, cfBlocked, stats, FREE_NEURONS } from "./ai.js";
import { REPLY_SCHEMA, parseReplyOnly } from "./pipeline.js";
import { serverVoice } from "./voice.js";

const ownerOnly = c => { if (!isOwner(c.env, c.s)) fail(403, "Só o dono."); };
const groqMode = env => env.GROQ_API_KEY ? (env.PREFER_GROQ === "1" ? "principal" : "reserva") : "sem chave";

// GET admin/export: conversas salvas, sem nomes (cada pessoa vira "aluno-N"). Base das melhorias contínuas.
export async function exportChats(c) {
  ownerOnly(c);
  const { env, s } = c;
  const rows = (await env.DB.prepare("SELECT user_id,title,data,lang,created_at,updated_at FROM papo_chats ORDER BY user_id, updated_at").all()).results || [];
  const alias = new Map();
  const who = id => id === s.id ? "dono" : (alias.get(id) || (alias.set(id, "aluno-" + (alias.size + 1)), alias.get(id)));
  const keep = ({ showPt, ...rest }) => rest;
  const conversas = rows.map(r => {
    let d = {}; try { d = JSON.parse(r.data); } catch {}
    return { pessoa: who(r.user_id), idioma: r.lang || "en", titulo: r.title, criada: new Date(r.created_at).toISOString(), atualizada: new Date(r.updated_at).toISOString(), assunto: d.topic || "", mensagens: (d.msgs || []).map(keep) };
  });
  const body = { gerado_em: new Date().toISOString(), modelo: env.MODEL, total_conversas: conversas.length, pessoas: alias.size + (rows.some(r => r.user_id === s.id) ? 1 : 0), conversas };
  return new Response(JSON.stringify(body, null, 1), {
    headers: { "Content-Type": "application/json; charset=utf-8", "Content-Disposition": `attachment; filename="englishu-conversas-${spDay()}.json"`, "Cache-Control": "no-store" }
  });
}

// GET admin/usage?days=7: uso da cota por pessoa (o /painel.html lê isto)
export async function usage(c) {
  ownerOnly(c);
  const { env, s, url } = c;
  const days = Math.min(14, Math.max(1, parseInt(url.searchParams.get("days") || "7", 10) || 7));
  const since = new Date(Date.now() - (days - 1) * 864e5).toISOString().slice(0, 10);
  const [rows, groq] = await Promise.all([
    env.DB.prepare("SELECT user_id, day, task, neurons, calls FROM papo_neurons WHERE day>=? ORDER BY day").bind(since).all(),
    env.DB.prepare("SELECT user_id, day, model, amount, calls FROM papo_groq WHERE day>=? ORDER BY day").bind(since).all()
  ]).then(r => r.map(x => x.results || []));
  const ids = [...new Set([...rows, ...groq].map(r => r.user_id))], found = await namesOf(env, ids), names = {};
  for (const id of ids) names[id] = found[id] ? { username: found[id].username, nick: found[id].nick, owner: id === s.id } : { username: "?", nick: "(conta removida)" };
  // limites do plano grátis (por modelo, por dia); os números exatos ficam no console de cada provedor
  const tok = { amount: 200000, calls: 1000, unit: "tokens" };
  const groqLimits = { "openai/gpt-oss-120b": tok, "qwen/qwen3.8-27b": tok, "openai/gpt-oss-20b": tok, "whisper-large-v3-turbo": { amount: 28800, calls: 2000, unit: "segundos de áudio" } };
  for (const m of geminiModels(env)) groqLimits["gemini:" + m] = { amount: 500, calls: 500, unit: "pedidos" };
  return json({ today: utcDay(), free: FREE_NEURONS, since, rows, groq, groqLimits, groqMode: groqMode(env), names, limit: dailyLimit(env) });
}

// GET admin/speed?lang=en: mede cada modelo candidato com a mesma conversa de teste
const SPEED_TEST = {
  en: ["Hi! I'm Sam. How's your day going?", "Its going good, i working a lot today"],
  ja: ["こんにちは！ニイです。げんきですか？", "genki desu, arigatou"],
  es: ["¡Hola! Soy Juan. ¿Cómo estás hoy?", "Yo estoy bien, obrigado"]
};
export async function speed(c) {
  ownerOnly(c);
  const { env, s, T, lang } = c;
  const [ai, me] = SPEED_TEST[lang];
  const test = { msgs: [{ role: "ai", text: ai }, { role: "me", text: me, spoken: false }], topic: "", level: "" };
  const ext = externalList(env, "resposta").map(([p, m]) => p + ":" + m);
  const cand = [...new Set([env.REPLY_MODEL, env.MODEL, "@cf/openai/gpt-oss-20b", "@cf/meta/llama-4-scout-17b-16e-instruct"].filter(Boolean)), ...ext];
  const results = [];
  for (const model of cand) {
    const t0 = Date.now(); let ok = false, sample = "", error = "";
    try { const r = await aiJson(env, tutorParts(T, s.nick).reply, T.buildPrompt(test, {}), REPLY_SCHEMA, parseReplyOnly(T.parseReply), 700, { only: model, task: "teste de velocidade", uid: s.id }); ok = !!r; sample = r ? r.reply : ""; }
    catch (e) { error = errText(e).slice(0, 160); }
    if (!ok && !error) { const l = [...stats].reverse().find(x => x.model === model && x.error); if (l) error = l.error; }
    results.push({ model, ms: Date.now() - t0, ok, sample, error });
  }
  return json({ lang, reply_model: env.REPLY_MODEL || env.MODEL, check_model: env.MODEL, groq: groqMode(env), gemini: env.GEMINI_API_KEY ? "ligado (depois da Groq)" : "sem chave", ordem_deste_idioma: [...ext, "cloudflare"], cloudflare_bloqueada_hoje: cfBlocked(), results, recent: stats.slice(-20) });
}

// GET tts-check?lang=es: o que a voz do servidor conseguiu gerar
export async function ttsCheck(c) {
  ownerOnly(c);
  try { const { bytes, tried } = await serverVoice(c.env, c.lang === "es" ? "¡Hola! Soy Juan." : "Hello! This is Sam.", c.lang); return json({ ok: !!bytes, tried }); }
  catch (e) { return json({ ok: false, error: errText(e) }); }
}
