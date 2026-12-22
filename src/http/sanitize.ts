import type { FastifyRequest } from "fastify";
import { stripInvisible } from "../domain/text";

/** Senhas passam intactas: cada caractere pode fazer parte delas. */
const PASSWORD_KEY = /^(password|newPassword|currentPassword|confirm.*)$/i;

/** Estruturas mais fundas que isto ficam como vieram (o Zod recusa o que não esperava). */
const MAX_DEPTH = 8;

function clean(value: unknown, depth: number): unknown {
  if (typeof value === "string") return stripInvisible(value);
  if (depth >= MAX_DEPTH || value === null || typeof value !== "object") return value;

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) value[i] = clean(value[i], depth + 1);
    return value;
  }

  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!PASSWORD_KEY.test(key)) record[key] = clean(record[key], depth + 1);
  }
  return record;
}

/**
 * `preValidation`: remove NUL e caracteres de largura zero dos textos do corpo e da busca (exceto senhas),
 * para que um texto "só de invisíveis" caia na regra de campo obrigatório, e troca o corpo ausente ou `null`
 * de POST e PATCH por `{}` (assim cancelar sem corpo, por exemplo, funciona).
 */
export async function sanitizeRequest(request: FastifyRequest) {
  if ((request.method === "POST" || request.method === "PATCH") && (request.body === undefined || request.body === null)) {
    request.body = {};
  }
  if (request.body !== undefined) request.body = clean(request.body, 0);
  if (request.query && typeof request.query === "object") clean(request.query, 0);
}
