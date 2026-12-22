/** Caracteres que não aparecem na tela: NUL e os de largura zero (U+200B a U+200D, U+2060, U+FEFF). */
const INVISIBLE_CODES = new Set([0x0000, 0x200b, 0x200c, 0x200d, 0x2060, 0xfeff]);

export function stripInvisible(text: string): string {
  let result = "";
  for (let i = 0; i < text.length; i += 1) {
    if (!INVISIBLE_CODES.has(text.charCodeAt(i))) result += text[i];
  }
  return result;
}

/** Minúsculas, sem acento e sem espaços repetidos: para comparar endereços escritos de jeitos diferentes. */
export const normalizeText = (text?: string | null) =>
  (text ?? "")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();

/** Escapa `\`, `%` e `_` para a busca por trecho (LIKE/ILIKE) procurar o caractere de verdade, não um curinga. */
export const escapeLike = (text: string) => text.replace(/[\\%_]/g, "\\$&");

/** Maior valor de um `Int` do PostgreSQL (os ids do banco). */
export const MAX_INT4 = 2147483647;

/** Número de ocorrência digitado na busca: só vira busca por id se couber em `Int4`. */
export function searchIdFrom(text: string | undefined): number | null {
  if (!text || !/^\d{1,10}$/.test(text)) return null;
  const value = Number(text);
  return value >= 1 && value <= MAX_INT4 ? value : null;
}
