import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import z from "zod";
import { PLATE_PATTERN, normalizePlate } from "../../domain/validators";
import { prisma } from "../../libe/prisma";
import { PANEL_ROLES, authenticate, requireRoles } from "../auth";
import { badRequest, conflict, notFound } from "../errors";
import { idParams } from "../schemas";

const vehicleSelect = {
  id: true,
  placa: true,
  prefix: true,
  type: true,
  model: true,
  description: true,
  status: true,
  active: true,
  createdAt: true,
} as const;

/** Placa em maiúsculas e sem hífen; só os padrões antigo (AAA9999) e Mercosul (AAA9A99). */
const plateSchema = z
  .string()
  .trim()
  .transform(normalizePlate)
  .refine((p) => PLATE_PATTERN.test(p), "Placa inválida: use o formato ABC1D23 ou ABC1234.");

const prefixSchema = z
  .string()
  .trim()
  .toUpperCase()
  .min(1)
  .max(30);

const typeSchema = z.string().trim().min(1).max(60);
const modelSchema = z.string().trim().max(60);
const descriptionSchema = z.string().trim().max(500);

async function assertUnique(field: "placa" | "prefix", value: string, exceptId?: number) {
  const other = await prisma.vehicle.findUnique({ where: { [field]: value } as { placa: string } });
  if (other && other.id !== exceptId) {
    throw conflict(
      field === "placa" ? "Já existe uma viatura com esta placa." : "Já existe uma viatura com este prefixo.",
      field === "placa" ? "PLACA_DUPLICADA" : "PREFIXO_DUPLICADO",
    );
  }
}

const IN_SERVICE = "A viatura está em atendimento. Aguarde o encerramento para inativar ou alterar a situação.";

export async function vehicleRoutes(app: FastifyInstance) {
  await app.register(async (scope) => {
    scope.addHook("preHandler", authenticate);
    scope.addHook("preHandler", requireRoles(...PANEL_ROLES));
    const typed = scope.withTypeProvider<ZodTypeProvider>();

    // Frota completa, com a situação de cada viatura (atendente e administrador)
    typed.get(
      "/vehicles",
      {
        schema: {
          querystring: z.object({
            active: z.enum(["true", "false", "all"]).default("true"),
          }),
        },
      },
      async (request) => {
        const { active } = request.query;
        const items = await prisma.vehicle.findMany({
          where: active === "all" ? {} : { active: active === "true" },
          select: vehicleSelect,
          orderBy: [{ prefix: "asc" }, { placa: "asc" }],
          take: 500,
        });
        return { items };
      },
    );
  });

  // Cadastro e manutenção da frota: somente administrador (RN10)
  await app.register(async (admin) => {
    admin.addHook("preHandler", authenticate);
    admin.addHook("preHandler", requireRoles("ADMIN"));
    const typed = admin.withTypeProvider<ZodTypeProvider>();

    typed.post(
      "/vehicles",
      {
        schema: {
          body: z.object({
            placa: plateSchema,
            prefix: prefixSchema.optional(),
            type: z.string().trim().min(1, "Informe o tipo da viatura.").max(60),
            model: modelSchema.default(""),
            description: descriptionSchema.optional(),
          }),
        },
      },
      async (request, reply) => {
        const { placa, prefix, type, model, description } = request.body;
        await assertUnique("placa", placa);
        if (prefix) await assertUnique("prefix", prefix);

        const created = await prisma.vehicle.create({
          data: { placa, prefix, type, model, description: description || null, userId: request.auth.id },
          select: vehicleSelect,
        });
        reply.status(201);
        return created;
      },
    );

    typed.patch(
      "/vehicles/:id",
      {
        schema: {
          params: idParams,
          body: z.object({
            placa: plateSchema.optional(),
            prefix: prefixSchema.nullable().optional(),
            type: typeSchema.optional(),
            model: modelSchema.optional(),
            description: descriptionSchema.nullable().optional(),
            // Situação manual: o sistema controla EM_ATENDIMENTO sozinho
            status: z.enum(["DISPONIVEL", "MANUTENCAO"]).optional(),
            active: z.boolean().optional(),
          }),
        },
      },
      async (request) => {
        const { id } = request.params;
        const body = request.body;

        const vehicle = await prisma.vehicle.findUnique({ where: { id } });
        if (!vehicle) throw notFound("Viatura não encontrada.");

        // Viatura em atendimento não pode ser inativada nem colocada em manutenção (RN01)
        const changesAvailability = body.active === false || body.status !== undefined;
        if (vehicle.status === "EM_ATENDIMENTO" && changesAvailability) {
          throw conflict(IN_SERVICE, "VIATURA_EM_ATENDIMENTO");
        }

        if (body.placa && body.placa !== vehicle.placa) await assertUnique("placa", body.placa, id);
        if (body.prefix && body.prefix !== vehicle.prefix) await assertUnique("prefix", body.prefix, id);
        if (body.status === "DISPONIVEL" && vehicle.active === false && body.active !== true) {
          throw badRequest("Reative a viatura antes de marcá-la como disponível.");
        }

        const data = {
          ...(body.placa ? { placa: body.placa } : {}),
          ...(body.prefix !== undefined ? { prefix: body.prefix } : {}),
          ...(body.type ? { type: body.type } : {}),
          ...(body.model !== undefined ? { model: body.model } : {}),
          ...(body.description !== undefined ? { description: body.description } : {}),
          ...(body.status ? { status: body.status } : {}),
          ...(body.active !== undefined ? { active: body.active } : {}),
        };

        if (changesAvailability) {
          // Condicionada à viatura não estar em atendimento: se um despacho a levou depois da leitura acima, não vira manutenção nem inativa
          const updated = await prisma.vehicle.updateMany({
            where: { id, status: { not: "EM_ATENDIMENTO" } },
            data,
          });
          if (updated.count !== 1) {
            const now = await prisma.vehicle.findUnique({ where: { id }, select: { id: true } });
            if (!now) throw notFound("Viatura não encontrada.");
            throw conflict(IN_SERVICE, "VIATURA_EM_ATENDIMENTO");
          }
          return prisma.vehicle.findUniqueOrThrow({ where: { id }, select: vehicleSelect });
        }

        return prisma.vehicle.update({ where: { id }, data, select: vehicleSelect });
      },
    );
  });
}
