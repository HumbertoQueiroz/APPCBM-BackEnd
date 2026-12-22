import type { Prisma } from "@prisma/client";
import { computePriority } from "./catalog";
import { normalizeText } from "./text";
import { maskCPF } from "./validators";

/** Campos do informante devolvidos ao painel (nunca a senha). */
export const informantSelect = {
  id: true,
  userName: true,
  email: true,
  phone: true,
  cpf: true,
  addressStreet: true,
  addressNumber: true,
  addressDistrict: true,
  addressCity: true,
  addressState: true,
} satisfies Prisma.UserSelect;

export const responseInclude = {
  userResponse: { select: { id: true, userName: true } },
  incidentVehicles: {
    include: {
      vehicle: { select: { id: true, placa: true, prefix: true, type: true, model: true } },
    },
  },
  Status: { orderBy: { date: "asc" as const } },
} satisfies Prisma.IncidentResponseInclude;

type OccurrenceWithInformant = Prisma.OccurrenceGetPayload<{
  include: { user: { select: typeof informantSelect } };
}> & { IncidentResponse?: unknown };

type ResponseFull = Prisma.IncidentResponseGetPayload<{ include: typeof responseInclude }>;

/** Diferença em segundos (arredondada), ou null quando falta uma das datas. */
export function secondsBetween(later?: Date | null, earlier?: Date | null): number | null {
  if (!later || !earlier) return null;
  return Math.max(0, Math.round((later.getTime() - earlier.getTime()) / 1000));
}

/**
 * Endereço em uma linha: o estruturado (rua, número, bairro, cidade, UF) e, quando existe, o ponto de
 * referência: "Rua X, 12 - Bairro - Cidade (ref.: perto do mercado)". Se o texto livre já repete tudo o que
 * o estruturado diz (caso do aplicativo, que manda o endereço completo e os campos separados), mostra só ele.
 */
export function addressText(o: {
  addressFull: string | null;
  addressLog: string | null;
  addressNum: string | null;
  addressBairro: string | null;
  addressCity: string | null;
  addressState: string | null;
}): string {
  const reference = o.addressFull?.trim() ?? "";
  const structured = [
    o.addressLog && (o.addressNum ? `${o.addressLog}, ${o.addressNum}` : o.addressLog),
    o.addressBairro,
    o.addressCity,
    o.addressState,
  ]
    .filter(Boolean)
    .join(" - ");

  if (!reference) return structured;
  if (!structured) return reference;

  const text = normalizeText(reference);
  const repeated = [o.addressLog, o.addressBairro, o.addressCity].every((part) => !part || text.includes(normalizeText(part)));
  return repeated ? reference : `${structured} (ref.: ${reference})`;
}

export function toResponseDto(r: ResponseFull, occurrenceCreatedAt: Date) {
  return {
    id: r.id,
    dateInit: r.dateInit,
    dateStartDisplacement: r.dateStartDisplacement,
    dateArrivalOccurrence: r.dateArrivalOccurrence,
    arrivalHospital: r.arrivalHospital,
    dateReturn: r.dateReturn,
    attendant: { id: r.userResponse.id, name: r.userResponse.userName },
    vehicles: r.incidentVehicles.map((iv) => iv.vehicle),
    history: r.Status.map((s) => ({
      id: s.id,
      date: s.date,
      type: s.statusIncidentResponse,
      description: s.description,
    })),
    times: {
      dispatchSeconds: secondsBetween(r.dateInit, occurrenceCreatedAt),
      responseSeconds: secondsBetween(r.dateArrivalOccurrence, occurrenceCreatedAt),
    },
  };
}

type DtoOptions = {
  responses?: ResponseFull[];
};

/**
 * Representação de uma ocorrência para o painel. Mantém os nomes de campo do
 * banco (addressLog, statusOccurrence...) e acrescenta informante, prioridade,
 * endereço em texto e tempos calculados.
 */
export function toOccurrenceDto(o: OccurrenceWithInformant, options: DtoOptions = {}) {
  const { user, IncidentResponse: _ignored, ...rest } = o;
  const manual = o.source === "MANUAL";
  const responses = options.responses ?? [];
  const firstResponse = responses.length
    ? [...responses].sort((a, b) => a.dateInit.getTime() - b.dateInit.getTime())[0]
    : undefined;

  return {
    ...rest,
    priority: computePriority(o),
    address: addressText(o),
    informant: {
      id: user.id,
      // Chamado cadastrado pelo atendente: o solicitante é quem ligou, não o usuário do painel
      name: manual ? (o.callerName ?? user.userName) : user.userName,
      phone: manual ? (o.callerPhone ?? user.phone) : user.phone,
      // Minimização (LGPD): CPF mascarado; e-mail e endereço do cadastro só com motivo (POST /occurrences/:id/reveal)
      cpf: manual ? (o.callerCpf ? maskCPF(o.callerCpf) : null) : maskCPF(user.cpf),
      hasRegistration: !manual,
    },
    times: {
      dispatchSeconds: secondsBetween(firstResponse?.dateInit, o.createdAt),
      responseSeconds: secondsBetween(firstResponse?.dateArrivalOccurrence, o.createdAt),
      totalSeconds: secondsBetween(o.closedAt, o.createdAt),
    },
    ...(options.responses ? { responses: responses.map((r) => toResponseDto(r, o.createdAt)) } : {}),
  };
}

export const OCCURRENCE_STATUSES = ["REGISTRADO", "ATENDENDO", "FINALIZADO", "CANCELADA", "DUPLICADA"] as const;
export type OccurrenceStatus = (typeof OCCURRENCE_STATUSES)[number];

/** Lista de situações separadas por vírgula (filtro de lista e de relatório): fica só com as que existem. */
export function parseStatusList(raw: string): OccurrenceStatus[] {
  return raw
    .split(",")
    .map((part) => part.trim())
    .filter((part): part is OccurrenceStatus => (OCCURRENCE_STATUSES as readonly string[]).includes(part));
}

/** Rótulo em português do status, para telas e relatórios. */
export const STATUS_LABEL: Record<string, string> = {
  REGISTRADO: "Aberta",
  ATENDENDO: "Em atendimento",
  FINALIZADO: "Encerrada",
  CANCELADA: "Cancelada",
  DUPLICADA: "Duplicada",
};

/** Dados do cadastro do cidadão, entregues só pela rota que pede motivo e registra a auditoria. */
export function informantRegistration(user: {
  cpf: string;
  email: string;
  addressStreet: string;
  addressNumber: string;
  addressDistrict: string;
  addressCity: string;
  addressState: string;
}) {
  return {
    cpf: user.cpf,
    email: user.email,
    address: [user.addressStreet, user.addressNumber, user.addressDistrict, user.addressCity, user.addressState]
      .filter(Boolean)
      .join(", "),
  };
}
