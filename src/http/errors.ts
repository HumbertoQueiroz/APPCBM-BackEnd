/**
 * Erro de negócio com status HTTP. O manipulador global (app.ts) converte em
 * resposta JSON `{ message, code?, ...details }`.
 */
export class HttpError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
    public readonly code?: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export const badRequest = (message: string, code?: string) =>
  new HttpError(400, message, code);
export const unauthorized = (message = "Sessão inválida ou expirada.") =>
  new HttpError(401, message, "NAO_AUTENTICADO");
export const forbidden = (message = "Você não tem permissão para esta ação.") =>
  new HttpError(403, message, "SEM_PERMISSAO");
export const notFound = (message: string) =>
  new HttpError(404, message, "NAO_ENCONTRADO");
export const conflict = (
  message: string,
  code?: string,
  details?: Record<string, unknown>,
) => new HttpError(409, message, code, details);
