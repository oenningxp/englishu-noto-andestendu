// Rotas da conversa: falar com o professor, correções, sugestões, explicações, comandos (/save /new…) e voz.
// Cada handler recebe c = { req, env, url, body, s (conta), lang, T (professor), sk (chave do estado), waitUntil }.
import { randomToken } from "./auth.js";
import { json, fail } from "./http.js";
import { loadState, saveState, blank, fresh, spendQuota, isOwner, spDay } from "./db.js";
import { isAngry, askReply, askCheck, askSug, askMoreSug, askExplain, askSimplify, aiFailure } from "./ai.js";
import { transcribe, serverVoice, VOICES, MAX_AUDIO } from "./voice.js";
import { opener, quizOpener } from "./openers.js";

const MAX_SAVED = 30;
const brDate = () => spDay().split("-").reverse().join("/");
const chatTitle = st => (st.topic || "Conversa") + " · " + brDate();
const findMsg = (st, id) => st.msgs.find(m => m.id === id) || fail(404, "Mensagem não encontrada.");
// muda o estado e devolve a conversa inteira (é o que a tela redesenha)
async function commit(c, st, extra = {}) { st.dirty = true; await saveState(c.env, c.sk, st); return json({ state: st, ...extra }); }

// ---------- POST chat (fala do aluno), skip (trocar de assunto), theme (assunto escolhido)
export async function talk(c, kind) {
  const { env, body, s, T, sk } = c;
  const st = await loadState(env, sk);
  let extra = "", unsure = [];
  if (kind === "theme") {
    const topic = String(body.topic || "").replace(/[\r\n"]+/g, " ").trim().slice(0, 60);
    if (!topic) fail(400, "Escolha um tema.");
    extra = `The learner chose the topic "${topic}". ${st.msgs.length ? "Switch to it now with a short, natural transition" : "Greet the learner briefly and start"} talking about it with one easy, open question about it. Set topic_pt to this topic in Portuguese. Return an empty corrections list.`;
  } else if (kind === "skip") {
    extra = "The learner asked to change the topic. Briefly acknowledge, start a clearly different topic, and return an empty corrections list.";
  } else {
    const text = String(body.text || "").replace(/\s+/g, " ").trim().slice(0, 600);
    if (text) { st.msgs.push({ role: "me", id: "m" + (++st.n), text, spoken: !!body.spoken }); unsure = Array.isArray(body.unsure) ? body.unsure.map(String).slice(0, 10) : []; }
    else if (st.msgs.length) fail(400, "Mensagem vazia.");
    else {
      // "Começar conversa": primeira fala pronta, sem esperar a IA (nem gastar cota)
      const o = isAngry(st) ? quizOpener(c.lang) : opener(c.lang, s.nick);
      st.topic = o.topic_pt;
      st.msgs.push({ role: "ai", id: "m" + (++st.n), text: o.reply, pt: o.reply_pt, ...(o.romaji ? { romaji: o.romaji } : {}), ...(o.suggestions.length ? { sug: o.suggestions } : {}), ...(o.quiz ? { quiz: true } : {}) });
      return commit(c, st);
    }
  }
  await spendQuota(env, s);
  const last = st.msgs[st.msgs.length - 1];
  const quiz = isAngry(st);
  // no quiz bravo o próprio professor julga a resposta: não tem correção separada
  const learner = last && last.role === "me" && !extra && !quiz ? last : null;
  // a correção começa junto com a resposta (em paralelo); a pessoa só espera a resposta
  const checkP = learner ? askCheck(env, T, s.nick, st, unsure, s.id).catch(e => { console.error(e); return null; }) : null;
  let r;
  try { r = await askReply(env, T, s.nick, st, { extra, unsure }, s.id); }
  catch (e) { console.error(e); throw aiFailure(e, `O ${T.name} não respondeu. Tente de novo.`, isOwner(env, s)); }
  if (!r) fail(502, `O ${T.name} se enrolou na resposta. Tente de novo.`);
  if (r.topic_pt) st.topic = r.topic_pt;
  if (r.level) st.level = r.level;
  st.msgs.push({ role: "ai", id: "m" + (++st.n), text: r.reply, pt: r.reply_pt, ...(r.romaji ? { romaji: r.romaji } : {}), ...(r.rage ? { rage: r.rage } : {}), ...(quiz ? { quiz: true } : {}) });
  if (learner) learner.pending = Date.now();
  const res = await commit(c, st);
  if (!checkP) return res;
  // depois de responder: termina a correção e grava quando ficar pronta (a tela busca de novo até chegar)
  const followUp = (async () => {
    const fix = await checkP;
    const cur = await loadState(env, sk), L = cur.msgs.find(m => m.id === learner.id);
    if (L && !L.fix) { L.fix = fix || { items: [], corrected: "", failed: !fix }; delete L.pending; await saveState(env, sk, cur); }
  })();
  if (c.waitUntil) { c.waitUntil(followUp); return res; }
  await followUp; return json({ state: await loadState(env, sk) }); // sem waitUntil (testes): espera e devolve já corrigido
}

// ---------- sugestões de resposta (só no japonês, e só quando a pessoa pede)
const SUG_FAIL = "Não consegui criar sugestões agora. Tente de novo.";
async function sugFor(c, more) {
  const { env, body, s, T, sk } = c;
  if (c.lang !== "ja") fail(400, "Sugestões de resposta só no japonês.");
  const st = await loadState(env, sk), m = findMsg(st, body.id);
  if (m.role !== "ai") fail(404, "Mensagem não encontrada.");
  if (!more && m.sug && m.sug.length) return json({ state: st });
  await spendQuota(env, s);
  let list;
  try { list = more ? await askMoreSug(env, T, st, m, s.id) : await askSug(env, T, s.nick, st, m, s.id); }
  catch (e) { console.error(e); throw aiFailure(e, SUG_FAIL); }
  if (!list) fail(502, SUG_FAIL);
  if (more) m.sugOld = [...(m.sugOld || []), ...(m.sug || [])].slice(-15); // "Mais sugestões" troca por outras e não repete as antigas
  m.sug = list;
  return commit(c, st);
}
export const sug = c => sugFor(c, false);
export const moreSug = c => sugFor(c, true);

// ---------- "Explicar de outro jeito" (uma correção) e "Não entendi" (uma fala do professor)
const EXPLAIN_FAIL = "Não consegui explicar agora. Tente de novo.";
async function explainWith(c, ask) {
  await spendQuota(c.env, c.s);
  let out;
  try { out = await ask(); } catch (e) { console.error(e); throw aiFailure(e, EXPLAIN_FAIL); }
  if (!out) fail(502, EXPLAIN_FAIL);
  return out;
}
export async function explain(c) {
  const { env, body, s, T, sk } = c, st = await loadState(env, sk), m = findMsg(st, body.id);
  const fix = m.role === "me" && m.fix && m.fix.items[+body.idx];
  if (!fix) fail(404, "Correção não encontrada.");
  if (fix.more) return json({ state: st });
  fix.more = await explainWith(c, () => askExplain(env, T, m.text, fix, st.level, s.id));
  return commit(c, st);
}
export async function simplify(c) {
  const { env, body, s, T, sk } = c, st = await loadState(env, sk), m = findMsg(st, body.id);
  if (m.role !== "ai") fail(400, `Só dá para simplificar falas do ${T.name}.`);
  if (m.simple) return json({ state: st });
  m.simple = await explainWith(c, () => askSimplify(env, T, m.text, s.id));
  return commit(c, st);
}

// ---------- comandos do chat (/save /new /clear /delete) e conversas salvas
const savedData = st => JSON.stringify({ msgs: st.msgs, topic: st.topic, n: st.n });
const unsaved = st => st.msgs.length > 0 && (st.dirty || !st.chatId);
async function save(c, st) {
  const { env, s } = c;
  if (!st.msgs.length) return json({ state: st, note: "Não tem nada pra salvar ainda." });
  const now = Date.now(), title = chatTitle(st);
  const upd = st.chatId && await env.DB.prepare("UPDATE papo_chats SET title=?, data=?, updated_at=? WHERE id=? AND user_id=? RETURNING id").bind(title, savedData(st), now, st.chatId, s.id).first();
  if (!upd) {
    const cnt = await env.DB.prepare("SELECT COUNT(*) AS n FROM papo_chats WHERE user_id=?").bind(s.id).first();
    if (cnt && cnt.n >= MAX_SAVED) return json({ state: st, note: `Você já tem ${MAX_SAVED} conversas salvas. Apague alguma (abra e use /delete) antes de salvar outra.` });
    st.chatId = "c" + randomToken(9);
    await env.DB.prepare("INSERT INTO papo_chats (id,user_id,title,data,created_at,updated_at,lang) VALUES (?,?,?,?,?,?,?)").bind(st.chatId, s.id, title, savedData(st), now, now, c.lang).run();
  }
  st.dirty = false;
  await saveState(env, c.sk, st);
  return json({ state: st, note: `Conversa salva como "${title}". Ela fica em Ajustes → Conversas salvas. Conversas salvas também ajudam a melhorar o app (são revisadas sem o seu nome).` });
}
export async function cmd(c) {
  const { env, body, s, sk } = c, st = await loadState(env, sk), name = String(body.cmd || "");
  if (name === "save") return save(c, st);
  if (!["new", "clear", "delete"].includes(name)) fail(400, "Comando desconhecido.");
  if (name === "new" && unsaved(st) && !body.force) return json({ state: st, confirm: "new", note: "Esta conversa não foi salva. Quer salvar antes de abrir uma nova?" });
  if (name === "delete" && st.msgs.length && !body.force) return json({ state: st, confirm: "delete", note: st.chatId ? "Apagar esta conversa, inclusive a cópia salva? Não dá pra desfazer." : "Apagar esta conversa? Não dá pra desfazer." });
  if (name === "delete" && st.chatId) await env.DB.prepare("DELETE FROM papo_chats WHERE id=? AND user_id=?").bind(st.chatId, s.id).run();
  // /clear esvazia a tela; a cópia salva só muda se usar /save de novo
  const nst = name === "clear" ? { ...st, msgs: [], topic: "", dirty: !!st.chatId } : fresh(st);
  await saveState(env, sk, nst);
  return json({ state: nst, note: { new: "Conversa nova aberta.", clear: "Conversa limpa.", delete: "Conversa apagada." }[name] });
}
export async function chats({ env, s, lang }) {
  const r = await env.DB.prepare("SELECT id,title,updated_at FROM papo_chats WHERE user_id=? AND lang=? ORDER BY updated_at DESC LIMIT ?").bind(s.id, lang, MAX_SAVED).all();
  return json({ chats: r.results || [] });
}
export async function open(c) {
  const { env, body, s, sk } = c, st = await loadState(env, sk);
  const row = await env.DB.prepare("SELECT * FROM papo_chats WHERE id=? AND user_id=? AND lang=?").bind(String(body.id || ""), s.id, c.lang).first();
  if (!row) fail(404, "Conversa não encontrada.");
  if (unsaved(st) && st.chatId !== row.id && !body.force) return json({ state: st, confirm: "open", note: "A conversa atual não foi salva. Abrir mesmo assim?" });
  let d = {}; try { d = JSON.parse(row.data); } catch {}
  const nst = { ...fresh(st), msgs: d.msgs || [], topic: d.topic || "", n: d.n || 0, chatId: row.id, dirty: false };
  await saveState(env, sk, nst);
  return json({ state: nst, note: `Conversa "${row.title}" aberta.` });
}
export async function reset({ env, sk }) {
  const st = await loadState(env, sk), nst = { ...blank(), settings: st.settings, level: st.level };
  await saveState(env, sk, nst);
  return json({ state: nst });
}
export async function settings({ env, body, sk }) {
  const st = await loadState(env, sk), v = body || {};
  st.settings = { voice: v.voice === "server" ? "server" : "phone", rate: Math.min(1.3, Math.max(0.7, +v.rate || 0.95)), auto: v.auto !== false, angry: v.angry === true, v: 2 };
  await saveState(env, sk, st);
  return json({ settings: st.settings });
}

// ---------- voz
export async function stt({ req, env, s, T }) {
  const buf = await req.arrayBuffer();
  if (!buf.byteLength || buf.byteLength > MAX_AUDIO) fail(400, "Áudio vazio ou longo demais (máx. 30 s).");
  try { return json(await transcribe(env, buf, T.stt, s.id)); }
  catch (e) { console.error(e); throw aiFailure(e, "Não consegui entender o áudio. Tente de novo."); }
}
export async function tts({ env, body, s, T, lang }) {
  const text = T.plain(String(body.text || "")).trim().slice(0, 600);
  if (!text) fail(400, "Sem texto.");
  if (!VOICES[lang]) fail(501, "Sem voz do servidor para este idioma.");
  await spendQuota(env, s, "Você chegou no limite de hoje. Use a voz do aparelho (Ajustes).");
  let bytes;
  try { ({ bytes } = await serverVoice(env, text, lang, s.id)); } catch (e) { console.error(e); throw aiFailure(e, "Voz indisponível."); }
  if (!bytes) fail(502, "Voz indisponível.");
  return new Response(bytes, { headers: { "Content-Type": "audio/mpeg", "Cache-Control": "private, max-age=86400" } });
}
