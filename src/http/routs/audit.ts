import type { Prisma } from "@prisma/client";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import z from "zod";
import { escapeLike } from "../../domain/text";
import { prisma } from "../../libe/prisma";
import { AUDIT_ACTION_LABEL, AUDIT_ACTIONS } from "../audit";
import { authenticate, requireRoles } from "../auth";
import { badRequest } from "../errors";
import { filterDate, idSchema, searchText } from "../schemas";

/** Consulta da trilha de auditoria (só administrador). Nenhuma rota altera ou apaga registros. */
export async function auditRoutes(app: FastifyInstance) {
  await app.register(async (admin) => {
    admin.addHook("preHandler", authenticate);
    admin.addHook("preHandler", requireRoles("ADMIN"));
    const typed = admin.withTypeProvider<ZodTypeProvider>();

    typed.get(
      "/admin/audit",
      {
        schema: {
          querystring: z.object({
            from: filterDate,
            to: filterDate,
            action: z.string().trim().max(40).optional(),
            actor: searchText,
            entity: z.string().trim().max(30).optional(),
            entityId: idSchema.optional(),
            page: z.coerce.number().int().min(1).default(1),
            pageSize: z.coerce.number().int().min(1).max(100).default(50),
          }),
        },
      },
      async (request) => {
        const q = request.query;
        if (q.action && !AUDIT_ACTIONS.includes(q.action)) throw badRequest("Ação inválida.", "ACAO_INVALIDA");
        if (q.from && q.to && q.from > q.to) {
          throw badRequest("Período inválido: a data final é anterior à inicial.", "PERIODO_INVALIDO");
        }
        const like = q.actor ? escapeLike(q.actor) : "";
        const where: Prisma.AuditLogWhereInput = {
          ...(q.action ? { action: q.action } : {}),
          ...(q.entity ? { entity: q.entity } : {}),
          ...(q.entityId ? { entityId: q.entityId } : {}),
          ...(q.from || q.to ? { createdAt: { ...(q.from ? { gte: q.from } : {}), ...(q.to ? { lte: q.to } : {}) } } : {}),
          ...(q.actor
            ? {
                OR: [
                  { actorName: { contains: like, mode: "insensitive" } },
                  { subject: { contains: like, mode: "insensitive" } },
                ],
              }
            : {}),
        };
        const [total, rows] = await Promise.all([
          prisma.auditLog.count({ where }),
          prisma.auditLog.findMany({
            where,
            orderBy: { createdAt: "desc" },
            skip: (q.page - 1) * q.pageSize,
            take: q.pageSize,
          }),
        ]);
        return {
          items: rows.map((r) => ({
            id: r.id,
            createdAt: r.createdAt,
            action: r.action,
            actionLabel: AUDIT_ACTION_LABEL[r.action] ?? r.action,
            actorId: r.actorId,
            actorName: r.actorName,
            subject: r.subject,
            entity: r.entity,
            entityId: r.entityId,
            details: r.details,
            ip: r.ip,
          })),
          total,
          page: q.page,
          pageSize: q.pageSize,
          actions: AUDIT_ACTIONS.map((key) => ({ key, label: AUDIT_ACTION_LABEL[key] })),
        };
      },
    );
  });
}
