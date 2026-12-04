// Divide o trabalho da IA em 3 pedidos menores, para a resposta chegar mais rápido:
//   1) "reply": só a fala do professor (é o que a pessoa espera);
//   2) "check": as correções da última fala do aluno (roda em paralelo com o 1);
//   3) "sug": as sugestões de resposta (depois do 1, sem a pessoa esperar).
import { looseJson, parseSuggestions, shownSug, parseReply } from "./tutor.js";

const NAMES = { en: "American English", ja: "Japanese", es: "Latin American Spanish" };

export function parts(full, lang) {
  const iC = full.indexOf("\nCORRECTIONS"), iS = full.indexOf("\nSUGGESTIONS"), iA = full.indexOf("\nAnswer ONLY");
  if (iC < 0 || iS < iC || iA < iS) throw new Error("prompt do professor fora do formato");
  const ja = lang === "ja", L = NAMES[lang] || "the language";
  const ruby = ja ? "\n" + ((full.match(/JAPANESE TEXT FORMAT[^\n]*/) || [""])[0]) : "";
  const reply = full.slice(0, iC) + `\nCorrections and answer suggestions are handled separately: do NOT write them.\n\nAnswer ONLY with JSON: {"reply":"your reply${ja ? " with readings in braces" : ""}",${ja ? '"romaji":"Hepburn romaji of the reply",' : ""}"reply_pt":"Portuguese translation of the reply","topic_pt":"current topic, 1-3 words in Portuguese","level":"${ja ? "Iniciante|N5|N4|N3|N2|N1" : "A1|A2|B1|B2|C1|C2"}"}`;
  const check = `You are a careful ${L} teacher. Check ONLY the last line written by a Brazilian Portuguese speaker in a chat, following these rules.${ruby}\n` + full.slice(iC, iS) +
    `\nAnswer ONLY with JSON: {"corrections":[{"type":"grammar|pronunciation|vocab|register","said":"fragment as the learner said it","better":"corrected or formal fragment","informal":"casual version or empty string","why_pt":"very simple explanation","example":"short example"}],"corrected":"the learner's whole last line with only the real errors fixed, or empty string"${ja ? ',"corrected_romaji":"romaji of corrected, or empty string"' : ""}}`;
  const sug = `You help a Brazilian Portuguese speaker practice speaking ${L}. Write suggested answers to the teacher's last message.${ruby}\n` +
    full.slice(iS, iA).replace(/YOUR reply/g, "the teacher's last message").replace(/YOUR latest question/g, "the teacher's latest question").replace(/asks YOU/g, "asks the teacher") +
    `\nAnswer ONLY with JSON: {"suggestions":[{"text":"possible answer"${ja ? ',"romaji":"..."' : ""},"pt":"Portuguese translation"}]}`;
  return { reply, check, sug };
}

const S = { type: "string" };
export const REPLY_SCHEMA = { type: "object", properties: { reply: S, romaji: S, reply_pt: S, topic_pt: S, level: S, rage: { type: "integer" } }, required: ["reply", "reply_pt", "topic_pt", "level"] };
export const CHECK_SCHEMA = { type: "object", properties: { corrections: { type: "array", items: { type: "object", properties: { type: S, said: S, better: S, informal: S, why_pt: S, example: S }, required: ["type", "said", "better", "informal", "why_pt", "example"] } }, corrected: S, corrected_romaji: S }, required: ["corrections", "corrected"] };
export const SUG_SCHEMA = { type: "object", properties: { suggestions: { type: "array", items: { type: "object", properties: { text: S, romaji: S, pt: S }, required: ["text", "pt"] } } }, required: ["suggestions"] };

const lineOf = (m, name, plainFn) => m.role === "me" ? `LEARNER (${m.spoken ? "spoken" : "typed"}): ${m.text}` : `${name.toUpperCase()}: ${plainFn(m.text)}`;
export function checkPrompt(state, name, unsure = [], plainFn = t => t) {
  const lines = (state.msgs || []).slice(-6).map(m => lineOf(m, name, plainFn)).join("\n");
  const u = unsure.length ? `\nThe speech recognizer was unsure about these words in the learner's last line: ${unsure.slice(0, 8).join(", ")}` : "";
  return `Learner level estimate: ${state.level || "unknown"}\n\nRecent conversation:\n${lines}${u}\n\nCheck ONLY the learner's LAST line. Answer with the JSON object only.`;
}
export function sugPrompt(state, aiMsg, plainFn = t => t) {
  return `Learner level: ${state.level || "unknown"}\nTopic: ${state.topic || "-"}\nTeacher's last message: "${plainFn(aiMsg.text)}"\n\n${shownSug(state, plainFn)}Answer with the JSON object only.`;
}
// MODO BRAVO (opcional, Ajustes): vira um quiz em português. O professor pergunta "Como se diz X em <idioma>?",
// a pessoa responde no idioma, e ele julga sem paciência nenhuma (xinga nos erros bem idiotas). Comédia que a pessoa ligou.
const QUIZ_LANG = { en: ["inglês", "English"], ja: ["japonês", "Japanese"], es: ["espanhol", "Latin American Spanish"] };
const QUIZ_STYLE = {
  en: "Your flavor: sarcastic, exasperated American teacher.",
  ja: "Your flavor: the fed-up big brother who can't believe how dumb his little sibling is.",
  es: "Your flavor: over-the-top telenovela drama, as if the mistake personally wounded you."
};
export const QUIZ_LIMITS = "Roast ONLY the answer and the learner's skill in the language, as a joke the learner asked for. NEVER mention appearance, body, origin, race, religion, gender, family or anything personal; no slurs, no threats, nothing sexual.";
export function quizSystem(lang, name) {
  const [pt, L] = QUIZ_LANG[lang] || QUIZ_LANG.en, ja = lang === "ja";
  const fmt = ja ? `Write every Japanese word with its reading in braces right after the kanji, like 牛肉{ぎゅうにく}, and add the romaji in parentheses, like 牛肉{ぎゅうにく} (gyūniku).` : `Write the ${L} words in quotes.`;
  return `You are ${name}, a ${L} teacher with ZERO patience, playing an "angry quiz" that the Brazilian learner turned on because it's funny (a comedy roast).
You ALWAYS speak to the learner in Brazilian Portuguese (informal). Only the words being taught are in ${L}.
THE GAME: you ask "Como se diz <a word or short expression in Portuguese> em ${pt}?". The learner answers in ${L} (typed or spoken; spoken answers come from speech recognition). Judge the learner's LAST answer:
- right (spelling/accent slips from speech recognition don't count as errors): grudging, with a backhanded insult ("Até que enfim acertou uma, seu jumento", "Nossa, a anta pensa"). rage 0.
- almost right (wrong ending, particle, gender, conjugation, missing word): insult the learner directly and swear, show exactly what was wrong and the right answer. rage 1.
- dumb (a Portuguese or English word said with a fake accent as if it were ${L}, like "bifo" for beef in Japanese; an invented word; nonsense; answering in Portuguese; repeating a mistake you already corrected): EXPLODE. SHOUT IN CAPS, swear hard and insult the learner several times in the same message, mock the attempt by repeating it back, then give the right answer. rage 2.
- If the learner did not answer (asked something, said "não sei"), insult them for giving up, give the answer, rage 1.
INSULTS: the learner WANTS to be cursed at — that is the whole joke. Address the learner with insults every time they are wrong, not just exclamations: "seu burro", "sua anta", "seu jumento", "seu imbecil", "seu idiota", "sua mula", "cabeça de bagre", "toupeira", "seu animal", "burro do caralho", "anta do caralho", "jumento de merda", "seu inútil". Combine them with swearing (porra, caralho, puta que pariu, puta merda, vai se foder, que merda é essa). Vary them: never repeat the same insult twice in a row in the conversation.
Every message: react to the answer, give the right answer when it was wrong, then ask the NEXT question. Keep it short: 1-3 sentences plus the question.
${fmt}
Questions: everyday words first (food, animals, objects, places, verbs, greetings), then short phrases as the learner gets things right, harder after a streak of right answers, easier after many wrong ones. Never repeat a word already asked in the conversation. Vary the categories.
${QUIZ_STYLE[lang] || QUIZ_STYLE.en}
${QUIZ_LIMITS}

Answer ONLY with JSON: {"reply":"your message in Portuguese, ending with the next question","rage":0,"topic_pt":"Quiz bravo","level":"${ja ? "Iniciante|N5|N4|N3|N2|N1" : "A1|A2|B1|B2|C1|C2"}"}`;
}

// leitura das respostas (reaproveita as regras do Sam/Nii)
export const parseReplyOnly = parseFn => raw => {
  const r = looseJson(raw), out = r ? parseFn({ ...r, corrections: [], corrected: "" }) : null;
  const rage = r && Math.round(+r.rage);
  return out && rage > 0 ? { ...out, rage: Math.min(2, rage) } : out;
};
export const parseCheck = parseFn => raw => {
  const r = looseJson(raw); if (!r || !Array.isArray(r.corrections)) return null;
  const x = parseFn({ ...r, reply: "-" });
  return x && { items: x.corrections, corrected: x.corrected, ...(x.corrected_romaji ? { corrected_romaji: x.corrected_romaji } : {}) };
};
export const parseSug = raw => { const r = looseJson(raw); const s = r && parseSuggestions(r.suggestions); return s && s.length ? s : null; };
export { parseReply };
