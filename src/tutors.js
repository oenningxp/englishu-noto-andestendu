// Os três professores. Cada um é o módulo do idioma (prompts, esquemas e leitores das respostas) mais alguns dados fixos.
import * as EN from "./tutor.js";
import * as JA from "./tutor-ja.js";
import * as ES from "./tutor-es.js";

const same = t => t;
export const TUTORS = {
  en: { ...EN, lang: "en", name: "Sam", system: () => EN.SYSTEM, stt: "en", plain: same },
  es: { ...ES, lang: "es", name: "Juan", stt: "es", plain: same },
  ja: { ...JA, lang: "ja", name: "Nii", stt: "ja" }
};
export const tutorOf = lang => TUTORS[lang] ? TUTORS[lang] : TUTORS.en;
