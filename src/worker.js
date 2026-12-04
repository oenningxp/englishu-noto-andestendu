// Englishu Noto Andestêndu: site, contas (Gothic + locais) e os professores de IA.
// Este arquivo só roteia; o trabalho fica nos módulos:
//   accounts.js (login e sessão) · conversa.js (chat, correções, comandos, voz) · admin.js (painel do dono)
//   ai.js (fila de provedores de IA) · voice.js (ouvir/falar) · db.js (banco, estado, limites) · tutors.js (Sam, Nii, Juan)
import { json, err, HttpError } from "./http.js";
import { ensureTables, loadState, stateKey } from "./db.js";
import { session, meOut, login, loginTotp, logout, password } from "./accounts.js";
import * as conversa from "./conversa.js";
import * as admin from "./admin.js";
import { TUTORS, tutorOf } from "./tutors.js";

// rotas que precisam de conta (entrada completa). Chave: "MÉTODO caminho".
const ROUTES = {
  "POST password": password,
  "POST chat": c => conversa.talk(c, "chat"),
  "POST skip": c => conversa.talk(c, "skip"),
  "POST theme": c => conversa.talk(c, "theme"),
  "POST sug": conversa.sug,
  "POST moresug": conversa.moreSug,
  "POST explain": conversa.explain,
  "POST simplify": conversa.simplify,
  "POST cmd": conversa.cmd,
  "GET chats": conversa.chats,
  "POST open": conversa.open,
  "POST reset": conversa.reset,
  "POST settings": conversa.settings,
  "POST stt": conversa.stt,
  "POST tts": conversa.tts,
  "GET admin/export": admin.exportChats,
  "GET admin/usage": admin.usage,
  "GET admin/speed": admin.speed,
  "GET tts-check": admin.ttsCheck,
  "GET me": async c => json({ user: meOut(c.env, c.s), state: await loadState(c.env, c.sk), lang: c.lang })
};
// rotas antes de entrar (ou no meio do login com 2FA)
const OPEN = { "POST login": login, "POST login/totp": loginTotp, "POST logout": logout };

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url), p = url.pathname;
    try {
      if (p.startsWith("/img/")) return await image(env, p.slice(5));
      if (!p.startsWith("/api/")) return env.ASSETS.fetch(req);
      if (req.method !== "GET" && !sameOrigin(req, url)) return err("origem inválida", 403);
      await ensureTables(env);
      return await api(req, env, url, ctx);
    } catch (e) {
      if (e instanceof HttpError) return err(e.message, e.status);
      console.error(e); return err("erro interno", 500);
    }
  }
};
const sameOrigin = (req, url) => { const o = req.headers.get("Origin"); return !o || o === url.origin; };

async function api(req, env, url, ctx) {
  const path = url.pathname.slice(5), key = req.method + " " + path;
  const body = req.method === "POST" && path !== "stt" ? await req.json().catch(() => ({})) : {};
  const s = await session(req, env);
  const c = { req, env, url, body, s, waitUntil: ctx && ctx.waitUntil ? p => ctx.waitUntil(p) : null };
  if (OPEN[key]) return OPEN[key](c);
  if (!s || s.stage !== "full") return path === "me" ? json({ user: null }) : err("Entre na sua conta.", 401);
  const asked = body.lang || url.searchParams.get("lang");
  c.lang = TUTORS[asked] ? asked : "en"; c.T = tutorOf(c.lang); c.sk = stateKey(c.lang, s.id);
  const route = ROUTES[key];
  return route ? route(c) : err("não encontrado", 404);
}

// foto de perfil do Gothic (mesmo espaço de imagens)
async function image(env, key) {
  if (!/^[A-Za-z0-9_-]{8,40}$/.test(key)) return new Response("not found", { status: 404 });
  const { value, metadata } = await env.IMAGES.getWithMetadata("img/" + key, { type: "arrayBuffer" });
  if (!value) return new Response("not found", { status: 404 });
  return new Response(value, { headers: { "Content-Type": metadata?.type || "image/png", "Cache-Control": "public, max-age=31536000, immutable", "X-Content-Type-Options": "nosniff" } });
}
