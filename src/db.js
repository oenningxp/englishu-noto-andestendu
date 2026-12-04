// Banco (D1 compartilhado com o Gothic): tabelas do Englishu, estado das conversas, limite diário e medidores de cota.
import { LOCAL_SEED, LOCAL_REMOVED } from "./contas-locais.js";
import { HttpError } from "./http.js";

// ---------- datas
export const utcDay = () => new Date().toISOString().slice(0, 10); // as cotas da Cloudflare/Groq viram às 00:00 UTC (21h em Brasília)
export const spDay = () => new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10); // dia em Brasília (limite de falas)

// ---------- tabelas (uma vez por instância do Worker)
let ready = false;
export async function ensureTables(env) {
  if (ready) return;
  const q = sql => env.DB.prepare(sql);
  await env.DB.batch([
    q("CREATE TABLE IF NOT EXISTS papo_sessions (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, stage TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL)"),
    q("CREATE TABLE IF NOT EXISTS papo_state (user_id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at INTEGER NOT NULL)"),
    q("CREATE TABLE IF NOT EXISTS papo_chats (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, title TEXT NOT NULL, data TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)"),
    q("CREATE TABLE IF NOT EXISTS papo_usage (user_id TEXT NOT NULL, day TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (user_id, day))"),
    q("CREATE TABLE IF NOT EXISTS papo_groq (user_id TEXT NOT NULL, day TEXT NOT NULL, model TEXT NOT NULL, amount REAL NOT NULL, calls INTEGER NOT NULL, PRIMARY KEY (user_id, day, model))"),
    q("CREATE TABLE IF NOT EXISTS papo_neurons (user_id TEXT NOT NULL, day TEXT NOT NULL, task TEXT NOT NULL, neurons REAL NOT NULL, calls INTEGER NOT NULL, PRIMARY KEY (user_id, day, task))"),
    q("CREATE TABLE IF NOT EXISTS login_fails (k TEXT PRIMARY KEY, n INTEGER NOT NULL, since INTEGER NOT NULL)"),
    q("CREATE TABLE IF NOT EXISTS papo_users (id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, nick TEXT NOT NULL, pass_hash TEXT NOT NULL, pass_salt TEXT NOT NULL, fail_count INTEGER NOT NULL DEFAULT 0, locked_until INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL)")
  ]);
  try { await q("ALTER TABLE papo_chats ADD COLUMN lang TEXT NOT NULL DEFAULT 'en'").run(); } catch { /* já existe */ }
  const now = Date.now();
  await env.DB.batch([
    ...LOCAL_SEED.map(([u, n, salt, hash]) => q("INSERT OR IGNORE INTO papo_users (id,username,nick,pass_hash,pass_salt,created_at) VALUES (?,?,?,?,?,?)").bind("p_" + u, u, n, hash, salt, now)),
    ...LOCAL_REMOVED.flatMap(u => [q("DELETE FROM papo_sessions WHERE user_id=?").bind("p_" + u), q("DELETE FROM papo_users WHERE id=?").bind("p_" + u)])
  ]);
  ready = true;
}

// ---------- contas: as do Gothic ficam em "users" (só leitura), as locais em "papo_users" (id "p_…")
export const userTable = id => String(id).startsWith("p_") ? "papo_users" : "users";
// nomes de várias contas de uma vez (painel)
export async function namesOf(env, ids) {
  const out = {};
  for (const table of ["papo_users", "users"]) {
    const list = ids.filter(id => userTable(id) === table);
    if (!list.length) continue;
    const r = await env.DB.prepare(`SELECT id, username, nick FROM ${table} WHERE id IN (${list.map(() => "?").join(",")})`).bind(...list).all();
    for (const u of r.results || []) out[u.id] = u;
  }
  return out;
}

// ---------- estado da conversa (fica no servidor: celular e computador veem a mesma; cada idioma tem a sua)
export const MAX_MSGS = 200;
export const stateKey = (lang, uid) => lang === "en" ? uid : lang + ":" + uid;
export const blank = () => ({ msgs: [], topic: "", level: "", n: 0, chatId: null, dirty: false, settings: { voice: "phone", rate: 0.95, auto: true, angry: false, v: 2 } });
// conversa nova mantendo o que é da pessoa (nível e ajustes)
export const fresh = st => ({ ...blank(), level: st.level, settings: st.settings });
const readRaw = async (env, key) => {
  const r = await env.DB.prepare("SELECT data FROM papo_state WHERE user_id=?").bind(key).first();
  try { return r ? JSON.parse(r.data) : null; } catch { return null; }
};
export async function loadState(env, key) {
  const st = { ...blank(), ...(await readRaw(env, key) || {}) };
  if (!st.settings.v) st.settings = { ...st.settings, voice: "phone", v: 2 }; // a voz antiga do servidor saiu do ar: volta pra do aparelho
  return st;
}
// Grava o estado. As correções chegam em segundo plano (depois da resposta): se alguma ficou pronta
// enquanto este pedido trabalhava com uma cópia antiga, ela é mantida em vez de ser apagada.
export async function saveState(env, key, st) {
  if (st.msgs.some(m => m.pending && !m.fix)) {
    const cur = await readRaw(env, key), done = new Map(((cur && cur.msgs) || []).filter(m => m.fix).map(m => [m.id, m.fix]));
    for (const m of st.msgs) if (m.pending && !m.fix && done.has(m.id)) { m.fix = done.get(m.id); delete m.pending; }
  }
  st.msgs = st.msgs.slice(-MAX_MSGS);
  await env.DB.prepare("INSERT INTO papo_state (user_id,data,updated_at) VALUES (?,?,?) ON CONFLICT(user_id) DO UPDATE SET data=excluded.data, updated_at=excluded.updated_at").bind(key, JSON.stringify(st), Date.now()).run();
}

// ---------- limite diário de falas (o dono não tem limite)
export const isOwner = (env, u) => !!u && !u.local && u.username === String(env.ADMIN_USERNAME || "").toLowerCase();
export const dailyLimit = env => parseInt(env.DAILY_LIMIT || "40", 10) || 40;
export const LIMIT_MSG = "Você chegou no limite de falas de hoje. Amanhã tem mais!";
export async function spendQuota(env, u, msg = LIMIT_MSG) {
  if (isOwner(env, u)) return;
  const r = await env.DB.prepare("INSERT INTO papo_usage (user_id,day,n) VALUES (?,?,1) ON CONFLICT(user_id,day) DO UPDATE SET n=n+1 RETURNING n").bind(u.id, spDay()).first();
  if (r && r.n > dailyLimit(env)) throw new HttpError(429, msg);
}

// ---------- medidores (painel do dono): neurons da Cloudflare e uso dos provedores grátis (Groq/Gemini), por pessoa e por dia
export async function meterNeurons(env, uid, task, neurons) {
  if (!uid || !(neurons > 0)) return;
  try { await env.DB.prepare("INSERT INTO papo_neurons (user_id,day,task,neurons,calls) VALUES (?,?,?,?,1) ON CONFLICT(user_id,day,task) DO UPDATE SET neurons=neurons+excluded.neurons, calls=calls+1").bind(uid, utcDay(), task, neurons).run(); }
  catch (e) { console.error("meterNeurons", e); }
}
export async function meterExternal(env, uid, model, amount) {
  if (!uid || !(amount > 0)) return;
  try { await env.DB.prepare("INSERT INTO papo_groq (user_id,day,model,amount,calls) VALUES (?,?,?,?,1) ON CONFLICT(user_id,day,model) DO UPDATE SET amount=amount+excluded.amount, calls=calls+1").bind(uid, utcDay(), model, amount).run(); }
  catch (e) { console.error("meterExternal", e); }
}
