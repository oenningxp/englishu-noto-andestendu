// Respostas da API e erros "esperados" (lançados pelos handlers e convertidos em JSON num lugar só).
export const json = (data, status = 200, headers = {}) => Response.json(data, { status, headers });
export const err = (msg, status = 400) => json({ error: msg }, status);
export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
export const fail = (status, message) => { throw new HttpError(status, message); };
export const errText = e => String(e && (e.message || e) || "").slice(0, 200);
