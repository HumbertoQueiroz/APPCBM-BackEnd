import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import z from "zod";
import { secondsBetween } from "../../domain/occurrenceDto";
import { prisma } from "../../libe/prisma";
import { PANEL_ROLES, authenticate, requireRoles } from "../auth";
import { config } from "../config";
import { badRequest } from "../errors";
import { parseDate, percentile } from "./reports";

const MAX_ROWS = 50000;
const DAY_MS = 24 * 3600_000;
/** Mato Grosso não tem horário de verão desde 2019: UTC-4 fixo. */
const OFFSET_MS = 4 * 3600_000;

const local = (date: Date) => new Date(date.getTime() - OFFSET_MS);
const localDay = (date: Date) => local(date).toISOString().slice(0, 10);

type Row = Awaited<ReturnType<typeof loadRows>>[number];

function loadRows(from: Date, to: Date) {
  return prisma.occurrence.findMany({
    where: { createdAt: { gte: from, lte: to } },
    select: {
      id: true,
      createdAt: true,
      closedAt: true,
      natOco: true,
      addressBairro: true,
      statusOccurrence: true,
      isTrote: true,
      hasVictim: true,
      victimsQuantity: true,
      conditionVictim: true,
      source: true,
      IncidentResponse: {
        orderBy: { dateInit: "asc" },
        select: {
          dateInit: true,
          dateArrivalOccurrence: true,
          dateReturn: true,
          incidentVehicles: { select: { vehicle: { select: { id: true, placa: true, prefix: true, type: true } } } },
        },
      },
    },
    orderBy: { createdAt: "asc" },
    take: MAX_ROWS,
  });
}

const responseSeconds = (o: Row) => secondsBetween(o.IncidentResponse[0]?.dateArrivalOccurrence, o.createdAt);
const dispatchSeconds = (o: Row) => secondsBetween(o.IncidentResponse[0]?.dateInit, o.createdAt);

/** Indicadores de um conjunto de ocorrências (o período atual ou o anterior, para comparação). */
function kpis(rows: Row[], targetSeconds: number) {
  const real = rows.filter((o) => !o.isTrote);
  const responses = real.map(responseSeconds).filter((v): v is number => v != null);
  const within = responses.filter((v) => v <= targetSeconds).length;
  return {
    total: rows.length,
    trotes: rows.length - real.length,
    trotePercent: rows.length ? Math.round(((rows.length - real.length) / rows.length) * 1000) / 10 : null,
    withVictims: real.filter((o) => o.hasVictim).length,
    victims: real.reduce((sum, o) => sum + (o.hasVictim ? (o.victimsQuantity ?? 1) : 0), 0),
    medianDispatchSeconds: percentile(real.map(dispatchSeconds), 50),
    medianResponseSeconds: percentile(responses, 50),
    p90ResponseSeconds: percentile(responses, 90),
    withinTargetPercent: responses.length ? Math.round((within / responses.length) * 1000) / 10 : null,
    measuredResponses: responses.length,
  };
}

function groupBy<T>(rows: T[], key: (row: T) => string) {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const k = key(row);
    const list = groups.get(k);
    if (list) list.push(row);
    else groups.set(k, [row]);
  }
  return groups;
}

export async function insightRoutes(app: FastifyInstance) {
  await app.register(async (scope) => {
    scope.addHook("preHandler", authenticate);
    scope.addHook("preHandler", requireRoles(...PANEL_ROLES));
    const typed = scope.withTypeProvider<ZodTypeProvider>();

    // Indicadores para a gestão: tendência, picos, bairros, tipos, viaturas e comparação com o período anterior
    typed.get(
      "/reports/insights",
      {
        schema: {
          querystring: z.object({
            from: z.string().max(40).optional(),
            to: z.string().max(40).optional(),
            targetMinutes: z.coerce.number().int().min(1).max(240).optional(),
          }),
        },
      },
      async (request) => {
        const q = request.query;
        const to = parseDate(q.to, true) ?? new Date();
        const from = parseDate(q.from, false) ?? new Date(to.getTime() - 30 * DAY_MS);
        if (from > to) throw badRequest("Período inválido: a data final é anterior à inicial.", "PERIODO_INVALIDO");
        if (to.getTime() - from.getTime() > 366 * DAY_MS) {
          throw badRequest("Escolha um período de até um ano.", "PERIODO_LONGO_DEMAIS");
        }

        const length = to.getTime() - from.getTime() + 1;
        const prevTo = new Date(from.getTime() - 1);
        const prevFrom = new Date(from.getTime() - length);
        const targetMinutes = q.targetMinutes ?? config.responseTargetMinutes;
        const targetSeconds = targetMinutes * 60;

        const [rows, previousRows, openNow] = await Promise.all([
          loadRows(from, to),
          loadRows(prevFrom, prevTo),
          prisma.occurrence.count({ where: { statusOccurrence: { in: ["REGISTRADO", "ATENDENDO"] }, isTrote: false } }),
        ]);
        const real = rows.filter((o) => !o.isTrote);

        // Ocorrências por dia (todos os dias do período, inclusive os sem ocorrência)
        const perDay = groupBy(rows, (o) => localDay(o.createdAt));
        const daily: { date: string; total: number; trotes: number }[] = [];
        const lastDay = localDay(to);
        for (let day = localDay(from); day <= lastDay && daily.length <= 366; ) {
          const list = perDay.get(day) ?? [];
          daily.push({ date: day, total: list.length, trotes: list.filter((o) => o.isTrote).length });
          day = new Date(Date.parse(`${day}T12:00:00Z`) + DAY_MS).toISOString().slice(0, 10);
        }

        // Mapa de calor: dia da semana (0 = domingo) × hora, no horário de Mato Grosso, sem trotes
        const heatmap = Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => 0));
        for (const o of real) {
          const d = local(o.createdAt);
          heatmap[d.getUTCDay()][d.getUTCHours()] += 1;
        }
        let peak: { weekday: number; hour: number; total: number } | null = null;
        heatmap.forEach((hours, weekday) =>
          hours.forEach((total, hour) => {
            if (total > 0 && (!peak || total > peak.total)) peak = { weekday, hour, total };
          }),
        );

        const summarize = (groups: Map<string, Row[]>) =>
          [...groups.entries()]
            .map(([key, list]) => ({
              key,
              total: list.length,
              withVictims: list.filter((o) => o.hasVictim).length,
              medianResponseSeconds: percentile(list.map(responseSeconds), 50),
            }))
            .sort((a, b) => b.total - a.total || a.key.localeCompare(b.key, "pt-BR"));

        const previousByDistrict = groupBy(previousRows.filter((o) => !o.isTrote), (o) => o.addressBairro?.trim() || "Não informado");
        const districts = summarize(groupBy(real, (o) => o.addressBairro?.trim() || "Não informado"))
          .slice(0, 10)
          .map((d) => ({ ...d, previousTotal: previousByDistrict.get(d.key)?.length ?? 0 }));
        const types = summarize(groupBy(real, (o) => o.natOco));

        // Viaturas: quantas saídas e quanto tempo ocupadas (do despacho ao retorno ou ao encerramento)
        const vehicleMap = new Map<number, { id: number; label: string; type: string; dispatches: number; busySeconds: number }>();
        for (const o of real) {
          for (const r of o.IncidentResponse) {
            const busy = secondsBetween(r.dateReturn ?? o.closedAt, r.dateInit) ?? 0;
            for (const { vehicle } of r.incidentVehicles) {
              const entry = vehicleMap.get(vehicle.id) ?? {
                id: vehicle.id,
                label: vehicle.prefix ?? vehicle.placa,
                type: vehicle.type,
                dispatches: 0,
                busySeconds: 0,
              };
              entry.dispatches += 1;
              entry.busySeconds += busy;
              vehicleMap.set(vehicle.id, entry);
            }
          }
        }
        const vehicles = [...vehicleMap.values()].sort((a, b) => b.dispatches - a.dispatches);

        const conditions = [...groupBy(real.filter((o) => o.hasVictim), (o) => o.conditionVictim ?? "Não informada").entries()]
          .map(([key, list]) => ({ key, total: list.length }))
          .sort((a, b) => b.total - a.total);

        return {
          period: { from, to },
          previousPeriod: { from: prevFrom, to: prevTo },
          targetMinutes,
          truncated: rows.length === MAX_ROWS,
          openNow,
          current: kpis(rows, targetSeconds),
          previous: kpis(previousRows, targetSeconds),
          daily,
          heatmap,
          peak,
          districts,
          types,
          vehicles,
          sources: {
            app: real.filter((o) => o.source === "APP").length,
            manual: real.filter((o) => o.source === "MANUAL").length,
          },
          conditions,
        };
      },
    );
  });
}
