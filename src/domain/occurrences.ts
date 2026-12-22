import { Prisma } from "@prisma/client";
import { config } from "../http/config";
import { badRequest, conflict } from "../http/errors";
import { prisma } from "../libe/prisma";
import { VICTIM_CONDITIONS } from "./catalog";
import { distanceMeters } from "./geo";
import { addressText } from "./occurrenceDto";
import { normalizeText as normalize } from "./text";

export type Tx = Prisma.TransactionClient;

/** Primeira chave dos bloqueios consultivos do PostgreSQL (a segunda identifica o recurso). */
const LOCK_CREATE_OCCURRENCE = 1;

export interface NewOccurrenceInput {
  natOco: string;
  description?: string;
  geoLat?: number;
  geoLong?: number;
  addressFull?: string;
  addressNum?: string;
  addressLog?: string;
  addressBairro?: string;
  addressCity?: string;
  addressState?: string;
  addressCEP?: string;
  addressComp?: string;
  hasVictim: boolean;
  victimsQuantity?: number;
  conditionVictim?: string;
  /** O solicitante viu o aviso de possível duplicidade e quer enviar mesmo assim. */
  confirmDuplicate?: boolean;
}

export interface OccurrenceContext {
  userId: number;
  source: "APP" | "MANUAL";
  callerName?: string;
  callerPhone?: string;
  callerCpf?: string;
  /** Painel: pode ver os dados da ocorrência semelhante. Cidadão: só o resumo. */
  exposeSimilarDetails: boolean;
}

type Candidate = {
  id: number;
  natOco: string;
  createdAt: Date;
  statusOccurrence: string;
  geoLat: number | null;
  geoLong: number | null;
  addressFull: string | null;
  addressLog: string | null;
  addressNum: string | null;
  addressBairro: string | null;
  addressCity: string | null;
  addressState: string | null;
};

/**
 * Procura uma ocorrência aberta parecida: mesmo tipo, dentro da janela de tempo
 * e perto (raio em metros) ou com o mesmo endereço quando não há coordenadas (RN02).
 */
export async function findSimilarOpen(
  input: Pick<NewOccurrenceInput, "natOco" | "geoLat" | "geoLong" | "addressLog" | "addressNum" | "addressBairro">,
  now = new Date(),
  db: Tx | typeof prisma = prisma,
) {
  const since = new Date(now.getTime() - config.duplicateWindowMinutes * 60_000);
  const candidates: Candidate[] = await db.occurrence.findMany({
    where: {
      natOco: input.natOco,
      statusOccurrence: { in: ["REGISTRADO", "ATENDENDO"] },
      isTrote: false,
      createdAt: { gte: since },
    },
    select: {
      id: true,
      natOco: true,
      createdAt: true,
      statusOccurrence: true,
      geoLat: true,
      geoLong: true,
      addressFull: true,
      addressLog: true,
      addressNum: true,
      addressBairro: true,
      addressCity: true,
      addressState: true,
    },
    orderBy: { createdAt: "desc" },
    take: 50,
  });

  const hasCoords = input.geoLat != null && input.geoLong != null;
  const street = normalize(input.addressLog);
  const number = normalize(input.addressNum);
  const district = normalize(input.addressBairro);

  let best: { candidate: Candidate; meters: number | null } | null = null;

  for (const c of candidates) {
    let meters: number | null = null;
    let match = false;

    if (hasCoords && c.geoLat != null && c.geoLong != null) {
      meters = distanceMeters(input.geoLat as number, input.geoLong as number, c.geoLat, c.geoLong);
      match = meters <= config.duplicateRadiusMeters;
    } else if (street && normalize(c.addressLog) === street) {
      match =
        normalize(c.addressNum) === number &&
        (!district || !c.addressBairro || normalize(c.addressBairro) === district);
    }

    if (match && (best === null || (meters ?? Number.MAX_SAFE_INTEGER) < (best.meters ?? Number.MAX_SAFE_INTEGER))) {
      best = { candidate: c, meters };
    }
  }

  return best;
}

/** Valida e grava a ocorrência (RN05, RN06, RN07, RN02) para o app do cidadão e para o chamado manual. */
export async function createOccurrence(input: NewOccurrenceInput, ctx: OccurrenceContext) {
  // RN06: com vítimas, quantidade > 0 e condição informada
  if (input.hasVictim) {
    if (!input.victimsQuantity || input.victimsQuantity <= 0) {
      throw badRequest("Informado que há vítima(s), mas não foi informada a quantidade.", "VITIMAS_SEM_QUANTIDADE");
    }
    if (!input.conditionVictim || !(VICTIM_CONDITIONS as readonly string[]).includes(input.conditionVictim)) {
      throw badRequest("Informado que há vítima(s), mas não foi informada a condição.", "VITIMAS_SEM_CONDICAO");
    }
  }

  // Latitude e longitude vão juntas ou nenhuma: só uma das duas não localiza ninguém
  if ((input.geoLat == null) !== (input.geoLong == null)) {
    throw badRequest("Informe latitude e longitude juntas, ou nenhuma delas.", "COORDENADAS_INCOMPLETAS");
  }

  // RN07: o acionamento não depende do GPS, mas precisa de coordenadas OU de um endereço digitado
  const hasCoords = input.geoLat != null && input.geoLong != null;
  const hasAddress = Boolean(
    input.addressFull?.trim() || input.addressLog?.trim() || input.addressBairro?.trim(),
  );
  if (!hasCoords && !hasAddress) {
    throw badRequest("Informe a localização ou o endereço da ocorrência.", "SEM_LOCALIZACAO");
  }

  const description = input.description?.trim() || "Sem descrição informada pelo solicitante.";

  // A verificação de toque repetido e a gravação acontecem na mesma transação, com um bloqueio por usuário:
  // dois envios ao mesmo tempo (toque duplo, reenvio da rede) não passam juntos pela verificação.
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${LOCK_CREATE_OCCURRENCE}::int, ${ctx.userId}::int)`;

    // Toque repetido: mesmo usuário e mesmos dados nos últimos 3 minutos (não pode ser confirmado)
    const threeMinutesAgo = new Date(Date.now() - 3 * 60_000);
    const repeated = await tx.occurrence.findFirst({
      where: {
        userId: ctx.userId,
        natOco: input.natOco,
        geoLat: input.geoLat ?? null,
        geoLong: input.geoLong ?? null,
        addressLog: input.addressLog ?? null,
        addressNum: input.addressNum ?? null,
        addressFull: input.addressFull ?? null,
        createdAt: { gte: threeMinutesAgo },
      },
      select: { id: true },
    });
    if (repeated) {
      throw conflict(
        "Já existe uma ocorrência registrada com os mesmos dados nos últimos minutos.",
        "OCORRENCIA_REPETIDA",
      );
    }

    // RN02: ocorrência semelhante já aberta → avisa antes de registrar
    const similar = await findSimilarOpen(input, new Date(), tx);
    if (similar && !input.confirmDuplicate) {
      const summary = {
        id: ctx.exposeSimilarDetails ? similar.candidate.id : undefined,
        natOco: similar.candidate.natOco,
        createdAt: similar.candidate.createdAt,
        address: ctx.exposeSimilarDetails ? addressText(similar.candidate) : undefined,
        status: ctx.exposeSimilarDetails ? similar.candidate.statusOccurrence : undefined,
        distanceMeters: similar.meters != null ? Math.round(similar.meters) : undefined,
      };
      throw conflict(
        "Já existe uma ocorrência semelhante aberta. Confirme se deseja registrar mesmo assim.",
        "POSSIVEL_DUPLICIDADE",
        { similar: summary },
      );
    }

    return tx.occurrence.create({
      data: {
        userId: ctx.userId,
        source: ctx.source,
        callerName: ctx.callerName ?? null,
        callerPhone: ctx.callerPhone ?? null,
        callerCpf: ctx.callerCpf ?? null,
        natOco: input.natOco,
        geoLat: input.geoLat ?? null,
        geoLong: input.geoLong ?? null,
        addressFull: input.addressFull?.trim() || null,
        addressNum: input.addressNum ?? null,
        addressLog: input.addressLog ?? null,
        addressBairro: input.addressBairro ?? null,
        addressCity: input.addressCity ?? null,
        addressState: input.addressState ?? null,
        addressCEP: input.addressCEP ?? null,
        addressComp: input.addressComp ?? null,
        description,
        hasVictim: input.hasVictim,
        victimsQuantity: input.hasVictim ? input.victimsQuantity : null,
        conditionVictim: input.hasVictim ? input.conditionVictim : null,
        possibleDuplicateOfId: similar ? similar.candidate.id : null,
      },
    });
  });
}

/** Libera as viaturas empenhadas na ocorrência (ficam disponíveis de novo). */
export async function releaseVehicles(tx: Tx, occurrenceId: number) {
  const links = await tx.incidentResponseVehicle.findMany({
    where: { incidentResponse: { occurrenceId } },
    select: { vehicleId: true },
  });
  const ids = [...new Set(links.map((l) => l.vehicleId))];
  if (ids.length > 0) {
    await tx.vehicle.updateMany({
      where: { id: { in: ids }, status: "EM_ATENDIMENTO" },
      data: { status: "DISPONIVEL" },
    });
  }
}

/** Atendimento mais recente da ocorrência (onde entram os registros do histórico). */
export async function latestResponse(tx: Tx | typeof prisma, occurrenceId: number) {
  return tx.incidentResponse.findFirst({
    where: { occurrenceId },
    orderBy: { dateInit: "desc" },
    select: { id: true },
  });
}

/**
 * Trava as linhas das ocorrências até o fim da transação (`SELECT ... FOR UPDATE`, sempre em ordem de id para
 * duas requisições cruzadas não ficarem esperando uma pela outra). Depois de travar, uma nova leitura já vê
 * o que a requisição concorrente gravou.
 */
export async function lockOccurrences(tx: Tx, ids: number[]) {
  const sorted = [...new Set(ids)].sort((a, b) => a - b);
  await tx.$queryRaw`SELECT id FROM "Occurrence" WHERE id IN (${Prisma.join(sorted)}) ORDER BY id FOR UPDATE`;
}

/** Volta a empenhar as viaturas do atendimento que ainda estiverem livres (reabertura da ocorrência). */
export async function reengageVehicles(tx: Tx, occurrenceId: number) {
  const links = await tx.incidentResponseVehicle.findMany({
    where: { incidentResponse: { occurrenceId } },
    select: { vehicleId: true },
  });
  if (links.length > 0) {
    await tx.vehicle.updateMany({
      where: { id: { in: links.map((l) => l.vehicleId) }, active: true, status: "DISPONIVEL" },
      data: { status: "EM_ATENDIMENTO" },
    });
  }
}

/**
 * Reabre uma ocorrência encerrada (FINALIZADO). Com atendimento registrado, volta para ATENDENDO e o motivo
 * entra no histórico; sem atendimento (por exemplo, trote antes do despacho), volta para REGISTRADO, aguardando
 * despacho, e o motivo fica em `closeReason`, para não se perder.
 */
export async function reopenOccurrence(tx: Tx, id: number, note: { history: string; withoutResponse: string }) {
  const response = await latestResponse(tx, id);
  const updated = await tx.occurrence.updateMany({
    where: { id, statusOccurrence: "FINALIZADO" },
    data: {
      statusOccurrence: response ? "ATENDENDO" : "REGISTRADO",
      finishedIn: false,
      closedAt: null,
      closeReason: response ? null : note.withoutResponse,
      isTrote: false,
    },
  });
  if (updated.count !== 1) {
    throw conflict("A ocorrência foi alterada por outra pessoa. Atualize a tela.", "CONFLITO");
  }
  if (!response) return;

  await tx.status.create({
    data: { incidentResponseId: response.id, statusIncidentResponse: "REABERTURA", description: note.history },
  });
  await reengageVehicles(tx, id);
}
