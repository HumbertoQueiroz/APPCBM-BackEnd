import type { Occurrence } from "@prisma/client";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import z from "zod";
import { OCCURRENCE_TYPES, PRIORITY_ORDER, VICTIM_CONDITIONS } from "../../domain/catalog";
import { MILESTONE_FIELD, MILESTONE_LABEL, MILESTONE_TYPES, milestoneProblem } from "../../domain/milestones";
import {
  informantRegistration,
  informantSelect,
  parseStatusList,
  responseInclude,
  toOccurrenceDto,
  toResponseDto,
  OCCURRENCE_STATUSES,
  STATUS_LABEL,
  addressText,
} from "../../domain/occurrenceDto";
import {
  createOccurrence,
  latestResponse,
  lockOccurrences,
  releaseVehicles,
  reopenOccurrence,
  type Tx,
} from "../../domain/occurrences";
import { escapeLike, searchIdFrom } from "../../domain/text";
import { isValidCPF, normalizePhone } from "../../domain/validators";
import { prisma } from "../../libe/prisma";
import { PANEL_ROLES, authenticate, requireRoles } from "../auth";
import { badRequest, conflict, notFound } from "../errors";
import { filterDate, idParams, idSchema, searchText } from "../schemas";

const OPEN_STATUSES = ["REGISTRADO", "ATENDENDO"] as const;

const CHANGED_BY_SOMEONE = "A ocorrência foi alterada por outra pessoa. Atualize a tela.";

const occurrenceFields = {
  natOco: z.enum(OCCURRENCE_TYPES, {
    errorMap: () => ({ message: "Tipo de ocorrência inválido." }),
  }),
  description: z.string().trim().max(1000, "A descrição deve ter no máximo 1000 caracteres.").optional(),
  geoLat: z.number().min(-90, "Latitude inválida.").max(90, "Latitude inválida.").optional(),
  geoLong: z.number().min(-180, "Longitude inválida.").max(180, "Longitude inválida.").optional(),
  addressFull: z.string().trim().max(500).optional(),
  addressNum: z.string().trim().max(254).optional(),
  addressLog: z.string().trim().max(500).optional(),
  addressBairro: z.string().trim().max(254).optional(),
  addressCity: z.string().trim().max(254).optional(),
  addressState: z.string().trim().max(254).optional(),
  addressCEP: z.string().trim().max(9).optional(),
  addressComp: z.string().trim().max(500).optional(),
  hasVictim: z.boolean(),
  victimsQuantity: z.number().int().max(999999).optional(),
  conditionVictim: z.enum(VICTIM_CONDITIONS).optional(),
  confirmDuplicate: z.boolean().optional(),
};

const occurrenceInclude = {
  user: { select: informantSelect },
  IncidentResponse: { include: responseInclude, orderBy: { dateInit: "asc" as const } },
} as const;

async function loadOccurrenceDetail(id: number) {
  const occurrence = await prisma.occurrence.findUnique({ where: { id }, include: occurrenceInclude });
  if (!occurrence) throw notFound("Ocorrência não encontrada.");
  return toOccurrenceDto(occurrence, { responses: occurrence.IncidentResponse });
}

const refusal = (status: string) =>
  conflict(`A ocorrência está ${STATUS_LABEL[status]?.toLowerCase() ?? status}: ação não permitida.`, "STATUS_INVALIDO");

/** Marca como trote: encerra a ocorrência aberta (libera as viaturas) ou só marca a que já estava encerrada. */
async function markTrote(tx: Tx, occurrence: Occurrence, reason: string) {
  const stillOpen = (OPEN_STATUSES as readonly string[]).includes(occurrence.statusOccurrence);
  // Condicionada ao estado lido: se outra ação (cancelar, encerrar, outro trote) chegou antes, não sobrescreve
  const updated = await tx.occurrence.updateMany({
    where: { id: occurrence.id, isTrote: false, statusOccurrence: occurrence.statusOccurrence },
    data: {
      isTrote: true,
      ...(stillOpen
        ? { statusOccurrence: "FINALIZADO", finishedIn: true, closedAt: new Date(), closeReason: `Trote: ${reason}` }
        : {}),
    },
  });
  if (updated.count !== 1) throw conflict(CHANGED_BY_SOMEONE, "CONFLITO");

  const response = await latestResponse(tx, occurrence.id);
  if (response) {
    await tx.status.create({
      data: {
        incidentResponseId: response.id,
        statusIncidentResponse: "FINALIZACAO",
        description: `OCORRÊNCIA MARCADA COMO TROTE\n${reason}`,
      },
    });
  }
  await releaseVehicles(tx, occurrence.id);
}

/**
 * Desmarca o trote. Se foi o trote que encerrou a ocorrência, ela é reaberta (REGISTRADO sem atendimento,
 * ATENDENDO com atendimento), o motivo de trote some e o histórico registra quem desmarcou. Se o trote foi
 * marcado depois de a ocorrência já estar encerrada ou cancelada, só a marca sai e o estado continua.
 */
async function unmarkTrote(tx: Tx, occurrence: Occurrence, who: string, reason: string | undefined) {
  const extra = reason ? `\n${reason}` : "";
  const closedByTrote = occurrence.statusOccurrence === "FINALIZADO" && Boolean(occurrence.closeReason?.startsWith("Trote:"));

  if (closedByTrote) {
    await reopenOccurrence(tx, occurrence.id, {
      history: `OCORRÊNCIA REABERTA: marcação de trote removida por ${who}.${extra}`,
      withoutResponse: `Reaberta: marcação de trote removida por ${who}.${reason ? ` ${reason}` : ""}`,
    });
    return;
  }

  const updated = await tx.occurrence.updateMany({
    where: { id: occurrence.id, isTrote: true },
    data: { isTrote: false, ...(occurrence.closeReason?.startsWith("Trote:") ? { closeReason: null } : {}) },
  });
  if (updated.count !== 1) throw conflict(CHANGED_BY_SOMEONE, "CONFLITO");

  const response = await latestResponse(tx, occurrence.id);
  if (response) {
    await tx.status.create({
      data: {
        incidentResponseId: response.id,
        statusIncidentResponse: "OBSERVACAO",
        description: `Marcação de trote removida por ${who}.${extra}`,
      },
    });
  }
}

export async function occurrenceRoutes(app: FastifyInstance) {
  // ---------------------------------------------------------------- cidadão (qualquer usuário autenticado)
  await app.register(async (user) => {
    user.addHook("preHandler", authenticate);
    const typed = user.withTypeProvider<ZodTypeProvider>();

    // UC03: o cidadão registra a ocorrência. A identidade vem do token.
    typed.post("/create-occurrence", { schema: { body: z.object(occurrenceFields) } }, async (request, reply) => {
      const created = await createOccurrence(request.body, {
        userId: request.auth.id,
        source: "APP",
        exposeSimilarDetails: false,
      });
      reply.status(201);
      return { message: "Ocorrência registrada.", id: created.id };
    });

    // UC04: ocorrências do próprio cidadão e o andamento de cada uma
    typed.get("/my-occurrences", async (request) => {
      const rows = await prisma.occurrence.findMany({
        where: { userId: request.auth.id, source: "APP" },
        orderBy: { createdAt: "desc" },
        take: 50,
        include: {
          IncidentResponse: {
            orderBy: { dateInit: "asc" },
            select: { dateInit: true, dateStartDisplacement: true, dateArrivalOccurrence: true },
          },
        },
      });

      return {
        items: rows.map((o) => {
          const first = o.IncidentResponse[0];
          const timeline = [
            { key: "REGISTRADA", label: "Ocorrência registrada", date: o.createdAt },
            first && { key: "DESPACHADA", label: "Viatura despachada", date: first.dateInit },
            first?.dateStartDisplacement && { key: "A_CAMINHO", label: "Viatura a caminho", date: first.dateStartDisplacement },
            first?.dateArrivalOccurrence && { key: "NO_LOCAL", label: "Viatura no local", date: first.dateArrivalOccurrence },
            o.statusOccurrence === "FINALIZADO" && o.closedAt && { key: "ENCERRADA", label: "Atendimento encerrado", date: o.closedAt },
            o.statusOccurrence === "CANCELADA" && o.closedAt && { key: "CANCELADA", label: "Ocorrência cancelada", date: o.closedAt },
            o.cancelRequestedAt && o.statusOccurrence === "ATENDENDO" && { key: "PEDIDO_CANCELAMENTO", label: "Cancelamento solicitado", date: o.cancelRequestedAt },
          ].filter(Boolean);

          return {
            id: o.id,
            createdAt: o.createdAt,
            natOco: o.natOco,
            address: addressText(o),
            status: o.statusOccurrence,
            statusLabel: o.isTrote ? "Encerrada" : (STATUS_LABEL[o.statusOccurrence] ?? o.statusOccurrence),
            closedAt: o.closedAt,
            cancelRequested: o.cancelRequestedAt != null,
            canCancel: ["REGISTRADO", "ATENDENDO"].includes(o.statusOccurrence) && o.cancelRequestedAt == null,
            timeline,
          };
        }),
      };
    });

    // UC05: cancelamento. Cidadão cancela a própria ocorrência (ou pede, se já despachada); atendente cancela com motivo.
    typed.post(
      "/occurrences/:id/cancel",
      {
        schema: {
          params: idParams,
          body: z.object({ reason: z.string().trim().max(500).optional() }).default({}),
        },
      },
      async (request) => {
        const { id } = request.params;
        const reason = request.body.reason;
        const occurrence = await prisma.occurrence.findUnique({ where: { id } });
        const isPanel = PANEL_ROLES.includes(request.auth.role);

        // Para o cidadão, ocorrência de outra pessoa é como se não existisse
        if (!occurrence || (!isPanel && occurrence.userId !== request.auth.id)) {
          throw notFound("Ocorrência não encontrada.");
        }
        if (!OPEN_STATUSES.includes(occurrence.statusOccurrence as (typeof OPEN_STATUSES)[number])) {
          throw refusal(occurrence.statusOccurrence);
        }
        if (isPanel && (!reason || reason.length < 3)) {
          throw badRequest("Informe o motivo do cancelamento.", "MOTIVO_OBRIGATORIO");
        }

        // Cidadão com viatura já despachada: registra o pedido para o atendente analisar (UC05 A2)
        if (!isPanel && occurrence.statusOccurrence === "ATENDENDO") {
          const alreadyAsked = () =>
            conflict("O pedido de cancelamento já foi registrado e será analisado.", "PEDIDO_JA_REGISTRADO");
          if (occurrence.cancelRequestedAt) throw alreadyAsked();

          await prisma.$transaction(async (tx) => {
            // Só o primeiro dos pedidos simultâneos grava; os outros recebem 409 e o histórico não se repete
            const asked = await tx.occurrence.updateMany({
              where: { id, statusOccurrence: "ATENDENDO", cancelRequestedAt: null },
              data: { cancelRequestedAt: new Date() },
            });
            if (asked.count !== 1) {
              const now = await tx.occurrence.findUnique({ where: { id }, select: { cancelRequestedAt: true } });
              throw now?.cancelRequestedAt ? alreadyAsked() : conflict(CHANGED_BY_SOMEONE, "CONFLITO");
            }
            const response = await latestResponse(tx, id);
            if (response) {
              await tx.status.create({
                data: {
                  incidentResponseId: response.id,
                  statusIncidentResponse: "CANCELAMENTO",
                  description: `Solicitante pediu o cancelamento da ocorrência.${reason ? `\n${reason}` : ""}`,
                },
              });
            }
          });
          return { status: occurrence.statusOccurrence, cancelRequested: true };
        }

        await prisma.$transaction(async (tx) => {
          // O cidadão só cancela direto enquanto ninguém despachou; se a viatura saiu no meio-tempo, recebe 409
          const updated = await tx.occurrence.updateMany({
            where: { id, statusOccurrence: isPanel ? { in: [...OPEN_STATUSES] } : "REGISTRADO" },
            data: {
              statusOccurrence: "CANCELADA",
              closedAt: new Date(),
              closeReason: isPanel ? reason : `Cancelada pelo solicitante.${reason ? ` ${reason}` : ""}`,
            },
          });
          if (updated.count !== 1) throw conflict(CHANGED_BY_SOMEONE, "CONFLITO");
          const response = await latestResponse(tx, id);
          if (response) {
            await tx.status.create({
              data: {
                incidentResponseId: response.id,
                statusIncidentResponse: "CANCELAMENTO",
                description: isPanel ? `Ocorrência cancelada pelo atendente.\n${reason}` : "Ocorrência cancelada pelo solicitante.",
              },
            });
          }
          await releaseVehicles(tx, id);
        });
        return { status: "CANCELADA", cancelRequested: false };
      },
    );
  });

  // ---------------------------------------------------------------- painel (atendente e administrador)
  await app.register(async (panel) => {
    panel.addHook("preHandler", authenticate);
    panel.addHook("preHandler", requireRoles(...PANEL_ROLES));
    const typed = panel.withTypeProvider<ZodTypeProvider>();

    // Lista com filtros, busca e paginação (HU10). Padrão: abertas, da mais urgente para a menos.
    typed.get(
      "/occurrences",
      {
        schema: {
          querystring: z.object({
            status: z.string().trim().max(100).default("open"),
            type: z.string().trim().max(100).optional(),
            from: filterDate,
            to: filterDate,
            q: searchText,
            trote: z.enum(["exclude", "only", "all"]).optional(),
            sort: z.enum(["priority", "newest", "oldest"]).optional(),
            page: z.coerce.number().int().min(1).default(1),
            pageSize: z.coerce.number().int().min(1).max(100).default(25),
          }),
        },
      },
      async (request) => {
        const query = request.query;
        const isOpenScope = query.status === "open";
        const statuses = isOpenScope
          ? [...OPEN_STATUSES]
          : query.status === "all"
            ? [...OCCURRENCE_STATUSES]
            : parseStatusList(query.status);
        if (statuses.length === 0) throw badRequest("Status inválido.");

        const trote = query.trote ?? (isOpenScope ? "exclude" : "all");
        const sort = query.sort ?? (isOpenScope ? "priority" : "newest");

        if (query.from && query.to && query.from > query.to) {
          throw badRequest("Período inválido: a data final é anterior à inicial.", "PERIODO_INVALIDO");
        }

        // Número só vira busca por id se couber no Int4 do banco; % e _ da busca valem como o próprio caractere
        const searchId = searchIdFrom(query.q);
        const like = query.q ? escapeLike(query.q) : "";
        const where = {
          statusOccurrence: { in: statuses },
          ...(trote === "exclude" ? { isTrote: false } : trote === "only" ? { isTrote: true } : {}),
          ...(query.type ? { natOco: query.type } : {}),
          ...(query.from || query.to
            ? { createdAt: { ...(query.from ? { gte: query.from } : {}), ...(query.to ? { lte: query.to } : {}) } }
            : {}),
          ...(query.q
            ? {
                OR: [
                  ...(searchId ? [{ id: searchId }] : []),
                  { description: { contains: like, mode: "insensitive" as const } },
                  { addressLog: { contains: like, mode: "insensitive" as const } },
                  { addressBairro: { contains: like, mode: "insensitive" as const } },
                  { callerName: { contains: like, mode: "insensitive" as const } },
                  { user: { userName: { contains: like, mode: "insensitive" as const } } },
                ],
              }
            : {}),
        };

        const total = await prisma.occurrence.count({ where });
        const paginateInMemory = sort === "priority";
        const dbPage: { skip?: number; take: number } = paginateInMemory
          ? { take: 500 }
          : { skip: (query.page - 1) * query.pageSize, take: query.pageSize };
        const rows = await prisma.occurrence.findMany({
          where,
          include: occurrenceInclude,
          orderBy: { createdAt: sort === "oldest" ? "asc" : "desc" },
          ...dbPage,
        });

        let items = rows.map((o) => toOccurrenceDto(o, { responses: o.IncidentResponse }));
        if (paginateInMemory) {
          items = items
            .sort(
              (a, b) =>
                PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority] ||
                a.createdAt.getTime() - b.createdAt.getTime(),
            )
            .slice((query.page - 1) * query.pageSize, query.page * query.pageSize);
        }

        const grouped = await prisma.occurrence.groupBy({
          by: ["statusOccurrence"],
          where: { statusOccurrence: { in: [...OPEN_STATUSES] }, isTrote: false },
          _count: { _all: true },
        });
        const count = (s: string) => grouped.find((g) => g.statusOccurrence === s)?._count._all ?? 0;

        return {
          items,
          total,
          page: query.page,
          pageSize: query.pageSize,
          counts: { open: count("REGISTRADO") + count("ATENDENDO"), registrado: count("REGISTRADO"), atendendo: count("ATENDENDO") },
        };
      },
    );

    typed.get("/occurrences/:id", { schema: { params: idParams } }, async (request) =>
      loadOccurrenceDetail(request.params.id),
    );

    // LGPD: CPF completo, e-mail e endereço do cadastro do solicitante, com motivo (fica na auditoria)
    typed.post(
      "/occurrences/:id/reveal",
      {
        schema: {
          params: idParams,
          body: z.object({
            reason: z.string().trim().min(10, "Informe o motivo (mínimo de 10 caracteres).").max(300),
          }),
        },
      },
      async (request) => {
        const occurrence = await prisma.occurrence.findUnique({
          where: { id: request.params.id },
          select: { source: true, user: { select: informantSelect } },
        });
        if (!occurrence) throw notFound("Ocorrência não encontrada.");
        if (occurrence.source === "MANUAL") {
          throw conflict("Chamado por telefone não tem cadastro de cidadão vinculado.", "SEM_CADASTRO");
        }
        return informantRegistration(occurrence.user);
      },
    );

    // UC06: chamado recebido por telefone ou outro meio, cadastrado pelo atendente
    typed.post(
      "/occurrences/manual",
      {
        schema: {
          body: z.object({
            ...occurrenceFields,
            callerName: z.string().trim().min(3, "Informe o nome de quem ligou.").max(80),
            callerPhone: z.string().trim().min(1).max(30),
            // Opcional: só é conferido quando informado
            callerCpf: z.string().trim().max(20).optional(),
          }),
        },
      },
      async (request, reply) => {
        const { callerName, callerPhone, callerCpf, ...input } = request.body;
        const phone = normalizePhone(callerPhone);
        if (!phone) throw badRequest("Telefone inválido: informe DDD e número.", "TELEFONE_INVALIDO");
        const cpf = callerCpf ? callerCpf.replace(/\D/g, "") : "";
        if (callerCpf && !isValidCPF(cpf)) throw badRequest("CPF inválido.", "CPF_INVALIDO");

        const created = await createOccurrence(input, {
          userId: request.auth.id,
          source: "MANUAL",
          callerName,
          callerPhone: phone,
          callerCpf: cpf || undefined,
          exposeSimilarDetails: true,
        });
        reply.status(201);
        return loadOccurrenceDetail(created.id);
      },
    );

    // UC07: despacho. Bloqueia viatura ocupada ou inativa e ocorrência já despachada (RN01).
    typed.post(
      "/occurrences/:id/dispatch",
      {
        schema: {
          params: idParams,
          body: z.object({
            vehicleIds: z.array(idSchema).max(50).default([]),
            description: z.string().trim().max(1000).optional(),
            // Viatura já saiu: registra a saída junto com o despacho
            departed: z.boolean().default(true),
          }),
        },
      },
      async (request, reply) => {
        const { id } = request.params;
        const { description, departed } = request.body;
        const vehicleIds = [...new Set(request.body.vehicleIds)];

        const occurrence = await prisma.occurrence.findUnique({
          where: { id },
          select: { statusOccurrence: true, isTrote: true, closeReason: true, _count: { select: { IncidentResponse: true } } },
        });
        if (!occurrence) throw notFound("Ocorrência não encontrada.");
        if (occurrence.isTrote) throw conflict("A ocorrência está marcada como trote.", "TROTE");
        // "Em atendimento" sem nenhum atendimento é o resquício de uma reabertura antiga: pode ser despachada
        const withoutResponse = occurrence.statusOccurrence === "ATENDENDO" && occurrence._count.IncidentResponse === 0;
        if (occurrence.statusOccurrence !== "REGISTRADO" && !withoutResponse) {
          throw conflict(
            occurrence.statusOccurrence === "ATENDENDO"
              ? "Esta ocorrência já foi despachada."
              : `A ocorrência está ${STATUS_LABEL[occurrence.statusOccurrence]?.toLowerCase()}: não pode ser despachada.`,
            "STATUS_INVALIDO",
          );
        }
        // O motivo da reabertura (ocorrência reaberta antes de ser despachada) passa para o histórico do atendimento
        const reopenNote = occurrence.closeReason?.startsWith("Reaberta:") ? occurrence.closeReason : null;

        await prisma.$transaction(async (tx) => {
          // Trava a ocorrência: se outro atendente despachou antes, o update não encontra a linha
          const claimed = await tx.occurrence.updateMany({
            where: {
              id,
              isTrote: false,
              OR: [{ statusOccurrence: "REGISTRADO" }, { statusOccurrence: "ATENDENDO", IncidentResponse: { none: {} } }],
            },
            data: { statusOccurrence: "ATENDENDO", closeReason: null },
          });
          if (claimed.count !== 1) {
            throw conflict("Esta ocorrência já foi despachada ou encerrada por outro atendente.", "OCORRENCIA_JA_DESPACHADA");
          }

          if (vehicleIds.length > 0) {
            const vehicles = await tx.vehicle.findMany({
              where: { id: { in: vehicleIds } },
              select: { id: true, placa: true, prefix: true, status: true, active: true },
            });
            if (vehicles.length !== vehicleIds.length) throw notFound("Viatura não encontrada.");

            const unavailable = vehicles.filter((v) => !v.active || v.status !== "DISPONIVEL");
            if (unavailable.length > 0) {
              throw conflict(
                `Viatura indisponível: ${unavailable.map((v) => v.prefix ?? v.placa).join(", ")}. Escolha outra.`,
                "VIATURA_INDISPONIVEL",
                { unavailable: unavailable.map((v) => ({ id: v.id, placa: v.placa, prefix: v.prefix, status: v.active ? v.status : "INATIVA" })) },
              );
            }

            // Atualização condicional: se outra requisição levou a viatura no meio-tempo, a contagem não bate
            const taken = await tx.vehicle.updateMany({
              where: { id: { in: vehicleIds }, active: true, status: "DISPONIVEL" },
              data: { status: "EM_ATENDIMENTO" },
            });
            if (taken.count !== vehicleIds.length) {
              throw conflict("Uma das viaturas acabou de ser empenhada em outro atendimento. Escolha outra.", "VIATURA_INDISPONIVEL");
            }
          }

          const response = await tx.incidentResponse.create({
            data: {
              userId: request.auth.id,
              occurrenceId: id,
              dateStartDisplacement: departed && vehicleIds.length > 0 ? new Date() : null,
              incidentVehicles: { create: vehicleIds.map((vehicleId) => ({ vehicleId })) },
            },
          });
          await tx.status.create({
            data: {
              incidentResponseId: response.id,
              statusIncidentResponse: "INICIO",
              description: [description || "Despacho registrado.", reopenNote].filter(Boolean).join("\n"),
            },
          });
          if (departed && vehicleIds.length > 0) {
            await tx.status.create({
              data: {
                incidentResponseId: response.id,
                statusIncidentResponse: "SAIDA",
                description: "Saída da viatura registrada no despacho.",
              },
            });
          }
        });

        reply.status(201);
        return loadOccurrenceDetail(id);
      },
    );

    // UC08: encerramento com a descrição final (libera as viaturas)
    typed.post(
      "/occurrences/:id/finish",
      {
        schema: {
          params: idParams,
          body: z.object({ description: z.string().trim().min(1, "Preencha a descrição final.").max(2000) }),
        },
      },
      async (request) => {
        const { id } = request.params;
        const occurrence = await prisma.occurrence.findUnique({ where: { id }, select: { statusOccurrence: true } });
        if (!occurrence) throw notFound("Ocorrência não encontrada.");
        if (occurrence.statusOccurrence !== "ATENDENDO") {
          throw conflict(
            occurrence.statusOccurrence === "REGISTRADO"
              ? "Despache a ocorrência antes de encerrá-la."
              : `A ocorrência está ${STATUS_LABEL[occurrence.statusOccurrence]?.toLowerCase()}: não pode ser encerrada.`,
            "STATUS_INVALIDO",
          );
        }

        await prisma.$transaction(async (tx) => {
          const updated = await tx.occurrence.updateMany({
            where: { id, statusOccurrence: "ATENDENDO" },
            data: { statusOccurrence: "FINALIZADO", finishedIn: true, closedAt: new Date() },
          });
          if (updated.count !== 1) throw conflict(CHANGED_BY_SOMEONE, "CONFLITO");
          // A descrição final vai para o histórico do atendimento; sem atendimento ela se perderia, então não encerra
          const response = await latestResponse(tx, id);
          if (!response) {
            throw conflict("Esta ocorrência não tem atendimento registrado. Despache antes de encerrar.", "SEM_ATENDIMENTO");
          }
          await tx.status.create({
            data: {
              incidentResponseId: response.id,
              statusIncidentResponse: "FINALIZACAO",
              description: request.body.description,
            },
          });
          await releaseVehicles(tx, id);
        });
        return loadOccurrenceDetail(id);
      },
    );

    // Reabertura de ocorrência encerrada, com motivo
    typed.post(
      "/occurrences/:id/reopen",
      {
        schema: {
          params: idParams,
          body: z.object({ reason: z.string().trim().min(1, "Preencha o motivo da reabertura.").max(2000) }),
        },
      },
      async (request) => {
        const { id } = request.params;
        const { reason } = request.body;

        await prisma.$transaction(async (tx) => {
          await lockOccurrences(tx, [id]);
          const occurrence = await tx.occurrence.findUnique({ where: { id }, select: { statusOccurrence: true } });
          if (!occurrence) throw notFound("Ocorrência não encontrada.");
          if (occurrence.statusOccurrence !== "FINALIZADO") {
            throw conflict("Só é possível reabrir uma ocorrência encerrada.", "STATUS_INVALIDO");
          }
          // Com atendimento volta a "em atendimento"; sem atendimento (trote antes do despacho) volta a "aberta"
          await reopenOccurrence(tx, id, { history: `OCORRÊNCIA REABERTA\n${reason}`, withoutResponse: `Reaberta: ${reason}` });
        });
        return loadOccurrenceDetail(id);
      },
    );

    // Trote: marca (com motivo) e encerra a ocorrência; ou desmarca, reabrindo-a
    typed.post(
      "/occurrences/:id/trote",
      {
        schema: {
          params: idParams,
          body: z.object({ value: z.boolean(), reason: z.string().trim().max(500).optional() }),
        },
      },
      async (request) => {
        const { id } = request.params;
        const { value, reason } = request.body;

        await prisma.$transaction(async (tx) => {
          // Trava a ocorrência: trote, cancelamento e encerramento simultâneos acontecem um de cada vez
          await lockOccurrences(tx, [id]);
          const occurrence = await tx.occurrence.findUnique({ where: { id } });
          if (!occurrence) throw notFound("Ocorrência não encontrada.");
          if (value && (!reason || reason.length < 3)) {
            throw badRequest("Informe o motivo para marcar como trote.", "MOTIVO_OBRIGATORIO");
          }
          if (occurrence.isTrote === value) {
            throw conflict(value ? "A ocorrência já está marcada como trote." : "A ocorrência não está marcada como trote.", "SEM_ALTERACAO");
          }

          if (value) await markTrote(tx, occurrence, reason as string);
          else await unmarkTrote(tx, occurrence, request.auth.name, reason);
        });
        return loadOccurrenceDetail(id);
      },
    );

    // RF14: o atendente confirma que a ocorrência repete outra já aberta
    typed.post(
      "/occurrences/:id/duplicate",
      { schema: { params: idParams, body: z.object({ ofId: idSchema }) } },
      async (request) => {
        const { id } = request.params;
        const { ofId } = request.body;
        if (id === ofId) throw badRequest("Uma ocorrência não pode ser duplicata dela mesma.");

        await prisma.$transaction(async (tx) => {
          // As duas linhas ficam travadas (em ordem de id): A→B e B→A ao mesmo tempo não passam juntas
          await lockOccurrences(tx, [id, ofId]);
          const [occurrence, original] = await Promise.all([
            tx.occurrence.findUnique({ where: { id }, select: { statusOccurrence: true } }),
            tx.occurrence.findUnique({ where: { id: ofId }, select: { statusOccurrence: true, isTrote: true, duplicateOfId: true } }),
          ]);
          if (!occurrence || !original) throw notFound("Ocorrência não encontrada.");

          // A original precisa estar aberta: duplicata de ocorrência encerrada, cancelada, trote ou já duplicada deixaria a emergência sem ninguém
          if (original.isTrote) {
            throw conflict("A ocorrência original está marcada como trote.", "ORIGINAL_INVALIDA");
          }
          if (original.statusOccurrence === "DUPLICADA" || original.duplicateOfId === id) {
            throw conflict("A ocorrência original já está marcada como duplicada.", "ORIGINAL_INVALIDA");
          }
          if (!(OPEN_STATUSES as readonly string[]).includes(original.statusOccurrence)) {
            throw conflict(
              `A ocorrência original está ${STATUS_LABEL[original.statusOccurrence]?.toLowerCase()}: só é possível duplicar uma ocorrência aberta.`,
              "ORIGINAL_INVALIDA",
            );
          }
          if (occurrence.statusOccurrence !== "REGISTRADO") {
            throw conflict("Só é possível marcar como duplicada uma ocorrência ainda não despachada.", "STATUS_INVALIDO");
          }

          const updated = await tx.occurrence.updateMany({
            where: { id, statusOccurrence: "REGISTRADO" },
            data: {
              statusOccurrence: "DUPLICADA",
              duplicateOfId: ofId,
              closedAt: new Date(),
              closeReason: `Duplicada da ocorrência #${ofId}.`,
            },
          });
          if (updated.count !== 1) throw conflict(CHANGED_BY_SOMEONE, "CONFLITO");
        });
        return loadOccurrenceDetail(id);
      },
    );

    // UC08: marcos do atendimento, em ordem (RN09)
    typed.post(
      "/incident-responses/:id/milestones",
      {
        schema: {
          params: idParams,
          body: z.object({ type: z.enum(MILESTONE_TYPES as [string, ...string[]]), description: z.string().trim().max(1000).optional() }),
        },
      },
      async (request) => {
        const { id } = request.params;
        const type = request.body.type as (typeof MILESTONE_TYPES)[number];
        const field = MILESTONE_FIELD[type];

        const occurrenceCreatedAt = await prisma.$transaction(async (tx) => {
          // Trava a ocorrência do atendimento: marcos repetidos ou simultâneos com o encerramento entram um de cada vez
          const locked = await tx.$queryRaw<{ id: number }[]>`
            SELECT o.id FROM "Occurrence" o
            JOIN "IncidentResponse" r ON r."occurrenceId" = o.id
            WHERE r.id = ${id}
            FOR UPDATE OF o`;
          if (locked.length === 0) throw notFound("Atendimento não encontrado.");

          const response = await tx.incidentResponse.findUniqueOrThrow({
            where: { id },
            include: { occurrence: { select: { id: true, statusOccurrence: true, createdAt: true } } },
          });
          if (response.occurrence.statusOccurrence !== "ATENDENDO") {
            throw conflict("Só é possível registrar marcos em uma ocorrência em atendimento.", "STATUS_INVALIDO");
          }
          const problem = milestoneProblem(response, type);
          if (problem) throw conflict(problem, "MARCO_FORA_DE_ORDEM");

          // Condicionada ao marco ainda vazio: nunca grava (nem registra no histórico) o mesmo marco duas vezes
          const marked = await tx.incidentResponse.updateMany({
            where: { id, [field]: null },
            data: { [field]: new Date() },
          });
          if (marked.count !== 1) throw conflict(`${MILESTONE_LABEL[type]} já foi registrada.`, "MARCO_FORA_DE_ORDEM");

          await tx.status.create({
            data: {
              incidentResponseId: id,
              statusIncidentResponse: type,
              description: request.body.description || MILESTONE_LABEL[type],
            },
          });
          // De volta ao quartel: as viaturas deste atendimento ficam livres
          if (type === "RETORNO") {
            const links = await tx.incidentResponseVehicle.findMany({ where: { incidentResponseId: id }, select: { vehicleId: true } });
            if (links.length > 0) {
              await tx.vehicle.updateMany({
                where: { id: { in: links.map((l) => l.vehicleId) }, status: "EM_ATENDIMENTO" },
                data: { status: "DISPONIVEL" },
              });
            }
          }
          return response.occurrence.createdAt;
        });

        const updated = await prisma.incidentResponse.findUniqueOrThrow({ where: { id }, include: responseInclude });
        return toResponseDto(updated, occurrenceCreatedAt);
      },
    );

    // Observações, comunicações e ligações registradas durante o atendimento
    typed.post(
      "/incident-responses/:id/notes",
      {
        schema: {
          params: idParams,
          body: z.object({
            type: z.enum(["COMUNICACAO", "OBSERVACAO", "LIGACAO"]),
            description: z.string().trim().min(1, "Preencha a descrição.").max(1000),
          }),
        },
      },
      async (request, reply) => {
        const { id } = request.params;
        const response = await prisma.incidentResponse.findUnique({
          where: { id },
          include: { occurrence: { select: { statusOccurrence: true, createdAt: true } } },
        });
        if (!response) throw notFound("Atendimento não encontrado.");
        if (response.occurrence.statusOccurrence !== "ATENDENDO") {
          throw conflict("Ocorrência encerrada. Só é possível reabri-la.", "STATUS_INVALIDO");
        }
        await prisma.status.create({
          data: { incidentResponseId: id, statusIncidentResponse: request.body.type, description: request.body.description },
        });
        const updated = await prisma.incidentResponse.findUniqueOrThrow({ where: { id }, include: responseInclude });
        reply.status(201);
        return toResponseDto(updated, response.occurrence.createdAt);
      },
    );
  });
}
