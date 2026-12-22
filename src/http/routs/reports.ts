import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import z from "zod";
import { addressText, parseStatusList, secondsBetween, STATUS_LABEL } from "../../domain/occurrenceDto";
import { prisma } from "../../libe/prisma";
import { PANEL_ROLES, authenticate, requireRoles } from "../auth";
import { badRequest } from "../errors";

const MAX_ROWS = 5000;

const MIN_YEAR = 1900;
const MAX_YEAR = 2100;

const invalidDate = () => badRequest("Data inválida. Use AAAA-MM-DD (ano entre 1900 e 2100).", "DATA_INVALIDA");

/**
 * Aceita "2026-11-25" (início ou fim do dia, em UTC-4 de Mato Grosso) ou uma data e hora ISO.
 * Confere se a data existe (2026-02-31 e 2026-13-45 são recusadas) e se o ano está entre 1900 e 2100.
 */
export function parseDate(value: string | undefined, endOfDay: boolean): Date | undefined {
  if (!value) return undefined;

  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (day) {
    const [year, month, date] = [Number(day[1]), Number(day[2]), Number(day[3])];
    const check = new Date(Date.UTC(year, month - 1, date));
    const exists = check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 && check.getUTCDate() === date;
    if (!exists || year < MIN_YEAR || year > MAX_YEAR) throw invalidDate();
    const parsed = new Date(`${value}T${endOfDay ? "23:59:59.999" : "00:00:00.000"}-04:00`);
    if (Number.isNaN(parsed.getTime())) throw invalidDate();
    return parsed;
  }

  if (!/^\d{4}-\d{2}-\d{2}[T ]/.test(value)) throw invalidDate();
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime()) || parsed.getUTCFullYear() < MIN_YEAR || parsed.getUTCFullYear() > MAX_YEAR) {
    throw invalidDate();
  }
  return parsed;
}

const cuiabaFormat = new Intl.DateTimeFormat("pt-BR", {
  timeZone: "America/Cuiaba",
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

/** "25/11/2026 23:38", no horário de Mato Grosso (e não em UTC, que adianta quatro horas). */
function localDateTime(date: Date): string {
  const parts = Object.fromEntries(cuiabaFormat.formatToParts(date).map((part) => [part.type, part.value]));
  return `${parts.day}/${parts.month}/${parts.year} ${parts.hour}:${parts.minute}`;
}

export const average = (values: (number | null)[]) => {
  const valid = values.filter((v): v is number => v != null);
  return valid.length ? Math.round(valid.reduce((a, b) => a + b, 0) / valid.length) : null;
};

/** Evita que o Excel execute fórmulas digitadas pelo cidadão (injeção de CSV). */
function csvCell(value: unknown): string {
  let text = value == null ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[";\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** Percentil (método do posto mais próximo), ou null sem valores. */
export function percentile(values: (number | null)[], p: number): number | null {
  const valid = values.filter((v): v is number => v != null).sort((a, b) => a - b);
  if (!valid.length) return null;
  const rank = Math.ceil((p / 100) * valid.length);
  return valid[Math.min(valid.length, Math.max(1, rank)) - 1];
}

const minutes = (seconds: number | null) => (seconds == null ? "" : (seconds / 60).toFixed(1).replace(".", ","));

export async function reportRoutes(app: FastifyInstance) {
  await app.register(async (scope) => {
    scope.addHook("preHandler", authenticate);
    scope.addHook("preHandler", requireRoles(...PANEL_ROLES));
    const typed = scope.withTypeProvider<ZodTypeProvider>();

    // UC09: relatório de ocorrências por período, tipo e status, com tempos de resposta
    typed.get(
      "/reports/occurrences",
      {
        schema: {
          querystring: z.object({
            from: z.string().max(40).optional(),
            to: z.string().max(40).optional(),
            type: z.string().trim().max(100).optional(),
            status: z.string().trim().max(100).optional(),
            format: z.enum(["json", "csv"]).default("json"),
            // LGPD: o CSV só leva o nome do solicitante quando pedido (e a exportação fica na auditoria)
            includePersonal: z.enum(["true", "false"]).default("false"),
          }),
        },
      },
      async (request, reply) => {
        const q = request.query;
        const from = parseDate(q.from, false);
        const to = parseDate(q.to, true);
        if (from && to && from > to) {
          throw badRequest("Período inválido: a data final é anterior à inicial.", "PERIODO_INVALIDO");
        }
        // Mesma regra da lista de ocorrências: situação que não existe é erro (e não 500 nem "tudo")
        const statuses =
          !q.status || q.status === "all"
            ? []
            : q.status === "open"
              ? (["REGISTRADO", "ATENDENDO"] as const)
              : parseStatusList(q.status);
        if (q.status && q.status !== "all" && statuses.length === 0) throw badRequest("Status inválido.");

        const rows = await prisma.occurrence.findMany({
          where: {
            ...(q.type ? { natOco: q.type } : {}),
            ...(statuses.length ? { statusOccurrence: { in: [...statuses] } } : {}),
            ...(from || to ? { createdAt: { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } } : {}),
          },
          include: {
            user: { select: { userName: true } },
            IncidentResponse: {
              orderBy: { dateInit: "asc" },
              include: { incidentVehicles: { include: { vehicle: { select: { placa: true, prefix: true } } } } },
            },
          },
          orderBy: { createdAt: "desc" },
          take: MAX_ROWS,
        });

        const items = rows.map((o) => {
          const first = o.IncidentResponse[0];
          return {
            id: o.id,
            createdAt: o.createdAt,
            natOco: o.natOco,
            status: o.statusOccurrence,
            statusLabel: STATUS_LABEL[o.statusOccurrence] ?? o.statusOccurrence,
            isTrote: o.isTrote,
            address: addressText(o),
            district: o.addressBairro?.trim() || null,
            informant: o.source === "MANUAL" ? (o.callerName ?? o.user.userName) : o.user.userName,
            source: o.source,
            hasVictim: o.hasVictim,
            victimsQuantity: o.victimsQuantity,
            conditionVictim: o.conditionVictim,
            vehicles: o.IncidentResponse.flatMap((r) => r.incidentVehicles.map((iv) => iv.vehicle.prefix ?? iv.vehicle.placa)),
            dispatchSeconds: secondsBetween(first?.dateInit, o.createdAt),
            responseSeconds: secondsBetween(first?.dateArrivalOccurrence, o.createdAt),
            totalSeconds: secondsBetween(o.closedAt, o.createdAt),
            closeReason: o.closeReason,
          };
        });

        if (q.format === "csv") {
          const personal = q.includePersonal === "true";
          const header = [
            "Número", "Data", "Tipo", "Situação", "Trote", "Endereço", "Bairro", ...(personal ? ["Solicitante"] : []), "Origem", "Vítimas",
            "Condição", "Viaturas", "Tempo até despacho (min)", "Tempo de resposta (min)", "Duração total (min)", "Motivo do encerramento",
          ];
          const lines = items.map((i) =>
            [
              i.id, localDateTime(i.createdAt), i.natOco, i.statusLabel, i.isTrote ? "Sim" : "Não", i.address, i.district ?? "",
              ...(personal ? [i.informant] : []),
              i.source === "MANUAL" ? "Telefone" : "Aplicativo", i.hasVictim ? (i.victimsQuantity ?? "Sim") : "Não",
              i.conditionVictim ?? "", i.vehicles.join(" "), minutes(i.dispatchSeconds), minutes(i.responseSeconds),
              minutes(i.totalSeconds), i.closeReason ?? "",
            ].map(csvCell).join(";"),
          );
          reply
            .header("Content-Type", "text/csv; charset=utf-8")
            .header("Content-Disposition", 'attachment; filename="relatorio-ocorrencias.csv"');
          // BOM para o Excel reconhecer o UTF-8
          return `﻿${[header.join(";"), ...lines].join("\r\n")}\r\n`;
        }

        const countBy = (values: string[]) => {
          const totals = new Map<string, number>();
          for (const value of values) totals.set(value, (totals.get(value) ?? 0) + 1);
          return [...totals.entries()].map(([key, total]) => ({ key, total })).sort((a, b) => b.total - a.total);
        };

        return {
          filters: { from: from ?? null, to: to ?? null, type: q.type ?? null, status: [...statuses] },
          truncated: rows.length === MAX_ROWS,
          summary: {
            total: items.length,
            trotes: items.filter((i) => i.isTrote).length,
            byType: countBy(items.map((i) => i.natOco)),
            byStatus: countBy(items.map((i) => i.statusLabel)),
            avgDispatchSeconds: average(items.map((i) => i.dispatchSeconds)),
            avgResponseSeconds: average(items.map((i) => i.responseSeconds)),
            avgTotalSeconds: average(items.map((i) => i.totalSeconds)),
            // A média esconde os piores atendimentos: mediana e percentil 90 mostram a distribuição
            medianResponseSeconds: percentile(items.map((i) => i.responseSeconds), 50),
            p90ResponseSeconds: percentile(items.map((i) => i.responseSeconds), 90),
            byDistrict: countBy(items.map((i) => i.district ?? "Não informado")).slice(0, 15),
          },
          // O nome do solicitante não vai para a tela do relatório (minimização); só para o CSV, se pedido
          items: items.map(({ informant: _informant, ...item }) => item),
        };
      },
    );
  });
}
