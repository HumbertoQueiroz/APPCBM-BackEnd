/** Tipos de ocorrência aceitos (RN05). */
export const OCCURRENCE_TYPES = [
  "Incêndio",
  "Parada Respiratória",
  "Engasgamento",
  "Afogamento",
  "Atropelamento",
  "Acidente de Trânsito",
  "Outros",
] as const;

/** Condição da vítima principal ou mais grave (RN06). */
export const VICTIM_CONDITIONS = [
  "Ilesa",
  "Ferida (Leve)",
  "Ferida (Moderada)",
  "Ferida (Grave)",
  "Fatal",
  "Desconhecido",
] as const;

export type Priority = "ALTA" | "MEDIA" | "BAIXA";

/**
 * Prioridade de atendimento. Critério provisório, a validar com o CBM:
 * alta para vítima grave/fatal ou tipos de risco imediato à vida; média quando
 * há vítimas; baixa nos demais casos.
 */
export function computePriority(o: {
  natOco: string;
  hasVictim: boolean;
  conditionVictim: string | null;
}): Priority {
  const lifeRisk = ["Incêndio", "Parada Respiratória", "Afogamento", "Engasgamento"];
  const severe = ["Ferida (Grave)", "Fatal"];
  if (o.hasVictim && o.conditionVictim && severe.includes(o.conditionVictim)) return "ALTA";
  if (lifeRisk.includes(o.natOco)) return "ALTA";
  if (o.hasVictim) return "MEDIA";
  return "BAIXA";
}

export const PRIORITY_ORDER: Record<Priority, number> = { ALTA: 0, MEDIA: 1, BAIXA: 2 };
