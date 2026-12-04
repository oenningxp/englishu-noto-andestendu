// Voz: ouvir (áudio → texto) e falar no servidor (texto → mp3).
import { unsureWords } from "./tutor.js";
import { meterNeurons, meterExternal } from "./db.js";
import { GROQ_URL, chatCompletion, geminiModels, geminiOn, cfBlocked, blockCf, quotaErr } from "./ai.js";

export const MAX_AUDIO = 3 * 1024 * 1024;
const STT_MODEL = "@cf/openai/whisper-large-v3-turbo", STT_PER_MIN = 46.63, TTS_PER_1K_CHARS = 2727.27;
export const b64 = buf => { let s = ""; const a = new Uint8Array(buf); for (let i = 0; i < a.length; i += 0x8000) s += String.fromCharCode(...a.subarray(i, i + 0x8000)); return btoa(s); };
const audioSeconds = buf => Math.max(0, buf.byteLength - 44) / 32000; // WAV 16 kHz, 16 bits, mono
const clean = t => String(t || "").replace(/\s+/g, " ").trim();

// dica inicial do Whisper: puxa a escrita pro japonês (sem ela ele às vezes "ouve" inglês)
const STT_PROMPT = { ja: "こんにちは。わたしは日本語を勉強しています。" };
// o Nii ouve pelo Gemini: o Whisper confundia o japonês do aluno com inglês
const GEMINI_STT = "Você transcreve o áudio de um aluno brasileiro iniciante falando JAPONÊS. Escreva exatamente o que ele disse, em japonês (hiragana/katakana/kanji), mesmo com sotaque ou erros: não corrija, não traduza, não complete. Palavras em português que ele disser, escreva em português. Se não der para entender nada, responda vazio. Responda só com a transcrição, sem aspas nem comentários.";

async function geminiStt(env, buf, uid) {
  let last;
  for (const model of geminiModels(env)) {
    try {
      const d = await chatCompletion("gemini", env, { model, temperature: 0, max_tokens: 300, messages: [{ role: "system", content: GEMINI_STT }, { role: "user", content: [{ type: "input_audio", input_audio: { data: b64(buf), format: "wav" } }] }] });
      await meterExternal(env, uid, "gemini:" + model, 1);
      return String((d.choices && d.choices[0] && d.choices[0].message && d.choices[0].message.content) || "").replace(/^["「“]|["」”]$/g, "");
    } catch (e) { last = e; console.error(e); if (!geminiOn(env)) break; }
  }
  throw last || new Error("gemini stt");
}
async function groqStt(env, buf, language, uid) {
  const fd = new FormData();
  fd.append("file", new Blob([buf], { type: "audio/wav" }), "audio.wav");
  fd.append("model", "whisper-large-v3-turbo"); fd.append("language", language); fd.append("response_format", "json");
  if (STT_PROMPT[language]) fd.append("prompt", STT_PROMPT[language]);
  const r = await fetch(GROQ_URL + "/audio/transcriptions", { method: "POST", headers: { Authorization: "Bearer " + env.GROQ_API_KEY }, body: fd });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`groq ${r.status}: ${(d.error && d.error.message || "").slice(0, 160)}`);
  await meterExternal(env, uid, "whisper-large-v3-turbo", Math.max(10, audioSeconds(buf))); // a Groq cobra no mínimo 10 s por áudio
  return String(d.text || "");
}
async function cfStt(env, buf, language, uid) {
  const r = await env.AI.run(STT_MODEL, { audio: b64(buf), language, ...(STT_PROMPT[language] ? { initial_prompt: STT_PROMPT[language] } : {}) });
  await meterNeurons(env, uid, "microfone", audioSeconds(buf) / 60 * STT_PER_MIN);
  return { text: clean(r && r.text), unsure: unsureWords(r) };
}

// ordem: japonês pelo Gemini; Groq (se preferida ou se a Cloudflare está sem cota); Cloudflare; Groq de novo se a cota acabou agora
export async function transcribe(env, buf, language, uid) {
  const groq = async () => ({ text: clean(await groqStt(env, buf, language, uid)), unsure: [] });
  if (language === "ja" && geminiOn(env)) { try { return { text: clean(await geminiStt(env, buf, uid)), unsure: [] }; } catch (e) { console.error(e); } }
  const groqFirst = env.GROQ_API_KEY && (env.PREFER_GROQ === "1" || cfBlocked());
  if (groqFirst) { try { return await groq(); } catch (e) { console.error(e); } }
  try { return await cfStt(env, buf, language, uid); }
  catch (e) {
    if (quotaErr(e)) { blockCf(); if (env.GROQ_API_KEY && !groqFirst) { try { return await groq(); } catch (e2) { console.error(e2); } } }
    throw e;
  }
}

// voz do servidor: Deepgram Aura-2 (inglês e espanhol). Japonês usa a voz do aparelho.
export const VOICES = { en: { model: "@cf/deepgram/aura-2-en", speaker: "arcas" }, es: { model: "@cf/deepgram/aura-2-es" } };
async function toBytes(r) {
  const a = r && r.audio !== undefined ? r.audio : r;
  if (typeof a === "string") return Uint8Array.from(atob(a), c => c.charCodeAt(0));
  if (a instanceof Uint8Array) return a;
  if (a instanceof ArrayBuffer) return new Uint8Array(a);
  if (a instanceof ReadableStream) return new Uint8Array(await new Response(a).arrayBuffer());
  return null;
}
// devolve { bytes, tried } (tried é o diagnóstico para o dono); erro de cota é lançado
export async function serverVoice(env, text, lang, uid) {
  const v = VOICES[lang];
  if (!v) return { bytes: null, tried: [{ model: "nenhum", error: "sem voz do servidor para este idioma" }] };
  try {
    const bytes = await toBytes(await env.AI.run(v.model, { text, ...(v.speaker ? { speaker: v.speaker } : {}), encoding: "mp3" }));
    const ok = bytes && bytes.byteLength ? bytes : null;
    if (ok) await meterNeurons(env, uid, "voz do servidor", text.length / 1000 * TTS_PER_1K_CHARS);
    return { bytes: ok, tried: [{ model: v.model, size: bytes ? bytes.byteLength : 0 }] };
  } catch (e) { if (quotaErr(e)) throw e; return { bytes: null, tried: [{ model: v.model, error: String(e && e.message || e).slice(0, 300) }] }; }
}
