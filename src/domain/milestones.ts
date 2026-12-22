export type MilestoneType = "SAIDA" | "CHEGADA_LOCAL" | "HOSPITAL" | "RETORNO";

export const MILESTONE_TYPES: MilestoneType[] = ["SAIDA", "CHEGADA_LOCAL", "HOSPITAL", "RETORNO"];

/** Coluna de IncidentResponse em que cada marco é gravado. */
export const MILESTONE_FIELD = {
  SAIDA: "dateStartDisplacement",
  CHEGADA_LOCAL: "dateArrivalOccurrence",
  HOSPITAL: "arrivalHospital",
  RETORNO: "dateReturn",
} as const;

export const MILESTONE_LABEL: Record<MilestoneType, string> = {
  SAIDA: "Saída da viatura",
  CHEGADA_LOCAL: "Chegada ao local",
  HOSPITAL: "Chegada ao hospital",
  RETORNO: "Retorno ao quartel",
};

/** Marco que precisa ter sido registrado antes (RN09). O hospital é opcional. */
const PREREQUISITE: Record<MilestoneType, MilestoneType | null> = {
  SAIDA: null,
  CHEGADA_LOCAL: "SAIDA",
  HOSPITAL: "CHEGADA_LOCAL",
  RETORNO: "CHEGADA_LOCAL",
};

type Dates = {
  dateStartDisplacement: Date | null;
  dateArrivalOccurrence: Date | null;
  arrivalHospital: Date | null;
  dateReturn: Date | null;
};

/**
 * Confere se o marco pode ser registrado agora. Devolve a mensagem de erro
 * (para mostrar ao atendente) ou null quando está tudo certo.
 * Ordem: saída → chegada ao local → hospital (opcional) → retorno.
 */
export function milestoneProblem(response: Dates, type: MilestoneType): string | null {
  const done = (t: MilestoneType) => response[MILESTONE_FIELD[t]] != null;

  if (done(type)) return `${MILESTONE_LABEL[type]} já foi registrada.`;

  const previous = PREREQUISITE[type];
  if (previous && !done(previous)) {
    return `Registre antes: ${MILESTONE_LABEL[previous]}.`;
  }

  const index = MILESTONE_TYPES.indexOf(type);
  const later = MILESTONE_TYPES.slice(index + 1).find(done);
  if (later) {
    return `Não é possível registrar ${MILESTONE_LABEL[type].toLowerCase()} depois de: ${MILESTONE_LABEL[later].toLowerCase()}.`;
  }

  return null;
}
