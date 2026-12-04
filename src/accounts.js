// Contas e sessão. Contas do Gothic (usuário + senha + 2FA) e contas só do Englishu (usuário + senha).
// A sessão usa um cookie próprio ("ps"): entrar aqui não mexe no login do Gothic.
import { checkPassword, hashPassword, checkTotp, randomToken, sha256 } from "./auth.js";
import { json, fail } from "./http.js";
import { loadState, isOwner, userTable } from "./db.js";

const SESSION_DAYS = 30;
const TOO_MANY = "Muitas tentativas. Tente de novo em alguns minutos.";
const BAD_LOGIN = "Usuário ou senha incorretos.";

const cookieOf = req => { const m = (req.headers.get("Cookie") || "").match(/(?:^|;\s*)ps=([^;]+)/); return m ? m[1] : null; };
const setCookie = (t, age) => `ps=${t}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${age}`;
async function newSession(env, userId, stage) {
  const t = randomToken(), now = Date.now();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO papo_sessions (token_hash,user_id,stage,created_at,expires_at) VALUES (?,?,?,?,?)").bind(await sha256(t), userId, stage, now, now + SESSION_DAYS * 864e5),
    env.DB.prepare("DELETE FROM papo_sessions WHERE user_id=? AND expires_at<?").bind(userId, now)
  ]);
  return { "Set-Cookie": setCookie(t, SESSION_DAYS * 86400) };
}
// quem está usando: a conta (do Gothic ou local) + dados da sessão, ou null
export async function session(req, env) {
  const t = cookieOf(req); if (!t) return null;
  const ses = await env.DB.prepare("SELECT token_hash,user_id,stage,expires_at FROM papo_sessions WHERE token_hash=?").bind(await sha256(t)).first();
  if (!ses || ses.expires_at <= Date.now()) return null;
  const table = userTable(ses.user_id);
  const u = await env.DB.prepare(`SELECT * FROM ${table} WHERE id=?`).bind(ses.user_id).first();
  return u ? { ...u, token_hash: ses.token_hash, stage: ses.stage, expires_at: ses.expires_at, local: table === "papo_users" } : null;
}
export const meOut = (env, u) => ({ username: u.username, nick: u.nick, avatar: u.avatar || null, color: u.nick_color || null, owner: isOwner(env, u), local: !!u.local });

// tentativas de login: mesmas regras e chaves do Gothic (errar aqui ou lá conta junto)
const LF_WIN = 15 * 60000, LF_USER = 5, LF_NET = 20;
function netOf(req) {
  const ip = req.headers.get("CF-Connecting-IP") || "local"; if (!ip.includes(":")) return ip;
  const [h, tl = ""] = ip.split("::"), a = h ? h.split(":") : [], b = tl ? tl.split(":") : [];
  const full = [...a, ...Array(Math.max(0, 8 - a.length - b.length)).fill("0"), ...b];
  return full.slice(0, 4).map(x => parseInt(x || "0", 16).toString(16)).join(":") + "::/64";
}
async function countAttempt(env, k, now) {
  const r = await env.DB.prepare("INSERT INTO login_fails (k, n, since) VALUES (?, 1, ?) ON CONFLICT(k) DO UPDATE SET n = CASE WHEN since < ? THEN 1 ELSE n + 1 END, since = CASE WHEN since < ? THEN excluded.since ELSE since END RETURNING n").bind(k, now, now - LF_WIN, now - LF_WIN).first();
  return r ? r.n : 1;
}
async function registerFail(env, id, table) {
  const r = await env.DB.prepare(`UPDATE ${table} SET fail_count=fail_count+1 WHERE id=? RETURNING fail_count`).bind(id).first();
  if (r && r.fail_count >= 5) await env.DB.prepare(`UPDATE ${table} SET fail_count=0, locked_until=? WHERE id=?`).bind(Date.now() + 15 * 60000, id).run();
}
const clearFails = (env, kUser, now) => env.DB.prepare("DELETE FROM login_fails WHERE k=? OR since<?").bind(kUser, now - LF_WIN).run();

// POST /api/login
export async function login({ req, env, body }) {
  const username = String(body.username || "").trim().toLowerCase(), pw = String(body.password || ""), now = Date.now(), net = netOf(req);
  const kUser = "u|" + net + "|" + username;
  const cUser = await countAttempt(env, kUser, now), cNet = await countAttempt(env, "n|" + net, now);
  if (cUser > LF_USER || cNet > LF_NET) fail(429, TOO_MANY);
  // conta só do Englishu: entra direto, sem 2FA
  const lu = await env.DB.prepare("SELECT * FROM papo_users WHERE username=?").bind(username).first();
  if (lu) {
    if (lu.locked_until > now) fail(429, TOO_MANY);
    if (!(await checkPassword(pw, lu.pass_salt, lu.pass_hash))) { await registerFail(env, lu.id, "papo_users"); fail(401, BAD_LOGIN); }
    await env.DB.prepare("UPDATE papo_users SET fail_count=0 WHERE id=?").bind(lu.id).run();
    await clearFails(env, kUser, now);
    return json({ user: meOut(env, { ...lu, local: true }), state: await loadState(env, lu.id) }, 200, await newSession(env, lu.id, "full"));
  }
  // conta do Gothic: senha aqui, código do app autenticador no passo seguinte
  const u = await env.DB.prepare("SELECT * FROM users WHERE username=?").bind(username).first();
  if (u && u.locked_until > now) fail(429, TOO_MANY);
  if (!u) { await hashPassword(pw, "gothic-sem-conta-000000"); fail(401, BAD_LOGIN); } // mesmo tempo de resposta de uma senha errada
  if (!(await checkPassword(pw, u.pass_salt, u.pass_hash))) fail(401, BAD_LOGIN);
  await clearFails(env, kUser, now);
  if (u.status !== "active" || !u.totp_on) fail(403, "Termine o cadastro da sua conta no Gothic primeiro (app autenticador).");
  return json({ stage: "totp" }, 200, await newSession(env, u.id, "totp"));
}
// POST /api/login/totp
export async function loginTotp({ env, body, s }) {
  if (!s || s.stage !== "totp") fail(401, "Sessão expirada. Entre de novo.");
  if (s.locked_until > Date.now()) fail(429, TOO_MANY);
  if (!(await checkTotp(s.totp_secret, body.code))) { await registerFail(env, s.id, "users"); fail(401, "Código incorreto. Confira o app autenticador e tente de novo."); }
  await env.DB.batch([
    env.DB.prepare("UPDATE users SET fail_count=0 WHERE id=?").bind(s.id),
    env.DB.prepare("UPDATE papo_sessions SET stage='full' WHERE token_hash=?").bind(s.token_hash)
  ]);
  return json({ user: meOut(env, s), state: await loadState(env, s.id) });
}
// POST /api/logout
export async function logout({ env, s }) {
  if (s) await env.DB.prepare("DELETE FROM papo_sessions WHERE token_hash=?").bind(s.token_hash).run();
  return json({ ok: true }, 200, { "Set-Cookie": setCookie("", 0) });
}
// POST /api/password (só contas locais; a do Gothic se troca no Gothic). Derruba as outras sessões.
export async function password({ env, body, s }) {
  if (!s.local) fail(400, "A senha da conta Gothic se troca no Gothic.");
  const nw = String(body.new || "");
  if (nw.length < 6 || nw.length > 128) fail(400, "A senha nova precisa ter pelo menos 6 caracteres.");
  if (!(await checkPassword(String(body.old || ""), s.pass_salt, s.pass_hash))) fail(401, "Senha atual incorreta.");
  const { hash, salt } = await hashPassword(nw);
  await env.DB.batch([
    env.DB.prepare("UPDATE papo_users SET pass_hash=?, pass_salt=? WHERE id=?").bind(hash, salt, s.id),
    env.DB.prepare("DELETE FROM papo_sessions WHERE user_id=? AND token_hash<>?").bind(s.id, s.token_hash)
  ]);
  return json({ ok: true });
}
