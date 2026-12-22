import { onlyNumber } from "../function/onlyNumber";

/** Só dígitos e a máscara usual (`.`, `-`, `(`, `)`, espaço e `+`): letras, emoji e outros símbolos são recusados, não descartados. */
const MASKED_DIGITS = /^[\d\s().+-]+$/;

export const hasOnlyMaskedDigits = (value: string | null | undefined) => MASKED_DIGITS.test(value ?? "");

/** CPF válido pelos dígitos verificadores; rejeita sequências repetidas e texto com letras ou símbolos. */
export function isValidCPF(value: string): boolean {
  if (!hasOnlyMaskedDigits(value)) return false;
  const digits = onlyNumber(value);
  if (digits.length !== 11) return false;
  if (/^(\d)\1{10}$/.test(digits)) return false;

  const check = (length: number) => {
    let sum = 0;
    for (let i = 0; i < length; i++) {
      sum += Number(digits[i]) * (length + 1 - i);
    }
    const result = (sum * 10) % 11;
    return result === 10 ? 0 : result;
  };

  return check(9) === Number(digits[9]) && check(10) === Number(digits[10]);
}

/**
 * Telefone brasileiro com DDD (RN04): devolve só os 10 (fixo) ou 11 (celular) dígitos, ou null se for inválido.
 * Aceita a máscara e o código do país (+55 antes de 10 ou 11 dígitos); recusa letras e símbolos, DDD fora de
 * 11 a 99 (sem zero) e número com todos os dígitos iguais.
 */
export function normalizePhone(value: string | null | undefined): string | null {
  if (!hasOnlyMaskedDigits(value)) return null;
  let digits = onlyNumber(value as string);
  // Só 12 ou 13 dígitos começando em 55 trazem o código do país: com 10 ou 11, o 55 é o DDD do Rio Grande do Sul
  if ((digits.length === 12 || digits.length === 13) && digits.startsWith("55")) digits = digits.slice(2);
  if (!/^\d{10,11}$/.test(digits)) return null;
  if (Number(digits.slice(0, 2)) < 11) return null;
  if (/^(\d)\1+$/.test(digits)) return null;
  return digits;
}

export const isValidPhone = (value: string | null | undefined) => normalizePhone(value) !== null;

/** Maior tamanho de senha que o bcrypt considera (72 bytes); o que passa disso seria ignorado em silêncio. */
export const PASSWORD_MAX_LENGTH = 72;

/** Senha: de 8 a 72 caracteres, com maiúscula, minúscula, número e caractere especial (RN04). */
export function passwordProblem(password: string): string | null {
  if (password.length < 8) return "A senha deve ter no mínimo 8 caracteres.";
  if (password.length > PASSWORD_MAX_LENGTH) return `A senha deve ter no máximo ${PASSWORD_MAX_LENGTH} caracteres.`;
  if (Buffer.byteLength(password, "utf8") > PASSWORD_MAX_LENGTH) {
    return `A senha é longa demais: use no máximo ${PASSWORD_MAX_LENGTH} caracteres (acentos e emojis contam mais de um).`;
  }
  if (!/[A-Z]/.test(password)) return "A senha deve ter ao menos uma letra maiúscula.";
  if (!/[a-z]/.test(password)) return "A senha deve ter ao menos uma letra minúscula.";
  if (!/\d/.test(password)) return "A senha deve ter ao menos um número.";
  if (!/[^A-Za-z0-9]/.test(password)) return "A senha deve ter ao menos um caractere especial.";
  return null;
}

/** "***.456.789-**": mostra só o miolo do CPF. */
export function maskCPF(value: string | null | undefined): string {
  const digits = onlyNumber(value ?? "");
  if (digits.length !== 11) return "***";
  return `***.${digits.slice(3, 6)}.${digits.slice(6, 9)}-**`;
}

/** Placa em maiúsculas, sem hífen nem espaços (formato antigo AAA9999 ou Mercosul AAA9A99). */
export function normalizePlate(value: string): string {
  return (value ?? "").replace(/[\s-]/g, "").toUpperCase();
}

/** Padrão das placas aceitas (antiga e Mercosul), já normalizadas. */
export const PLATE_PATTERN = /^[A-Z]{3}[0-9][A-Z0-9][0-9]{2}$/;

/** Matrícula funcional: só dígitos (a máscara é aceita), de 3 a 20. Devolve os dígitos ou null. */
export function normalizeMatricula(value: string | null | undefined): string | null {
  if (!hasOnlyMaskedDigits(value)) return null;
  const digits = onlyNumber(value as string);
  return /^\d{3,20}$/.test(digits) ? digits : null;
}

/** Nome completo: ao menos duas palavras com letras (acento, apóstrofo, hífen e ponto permitidos), sem número nem emoji. */
export function isFullName(value: string): boolean {
  const name = value.trim();
  if (!/^[\p{L}\p{M}][\p{L}\p{M}'’.\-\p{Zs}]*$/u.test(name)) return false;
  const words = name.split(/\s+/).filter((word) => /\p{L}/u.test(word));
  return words.length >= 2;
}
