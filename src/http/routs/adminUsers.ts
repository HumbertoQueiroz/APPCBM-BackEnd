import type { Prisma } from "@prisma/client";
import { randomBytes } from "node:crypto";
import bcrypt from "bcrypt";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import z from "zod";
import { onlyNumber } from "../../function/onlyNumber";
import { escapeLike } from "../../domain/text";
import {
  hasOnlyMaskedDigits,
  isValidCPF,
  maskCPF,
  normalizeMatricula,
  normalizePhone,
  passwordProblem,
} from "../../domain/validators";
import { prisma } from "../../libe/prisma";
import { authenticate, requireRoles, roleFromMaster } from "../auth";
import { config } from "../config";
import { addressText, STATUS_LABEL } from "../../domain/occurrenceDto";
import type { EmailSender } from "../../email/transport";
import { badRequest, conflict, notFound } from "../errors";
import { emailUnavailable } from "./emailVerification";
import { issuePasswordCode, sendInviteLater } from "./passwordReset";
import { idParams, searchText } from "../schemas";

const roleSchema = z.enum(["ATENDENTE", "ADMIN"]);

/** Primeira e segunda chave do bloqueio que serializa as mudanças de perfil e de ativação dos administradores. */
const LOCK_ADMIN_CHANGES = [2, 0] as const;

const LAST_ADMIN = "Não é possível remover o perfil ou desativar o último administrador.";

const userSelect = {
  id: true,
  userName: true,
  email: true,
  phone: true,
  cpf: true,
  active: true,
  createdAt: true,
  acceptedTermsAt: true,
  anonymizedAt: true,
  emailVerifiedAt: true,
  MasterUser: {
    select: {
      matricula: true,
      position: true,
      createdNewUser: true,
      createdBy: { select: { userName: true } },
    },
    take: 1,
  },
} as const;

type UserRow = Awaited<ReturnType<typeof loadUser>>;

async function loadUser(id: number) {
  return prisma.user.findUnique({ where: { id }, select: userSelect });
}

async function loadUserOrThrow(id: number) {
  return prisma.user.findUniqueOrThrow({ where: { id }, select: userSelect });
}

function toDto(u: NonNullable<UserRow>) {
  const master = u.MasterUser[0];
  return {
    id: u.id,
    name: u.userName,
    email: u.email,
    phone: u.phone,
    cpf: maskCPF(u.cpf),
    active: u.active,
    createdAt: u.createdAt,
    acceptedTermsAt: u.acceptedTermsAt,
    anonymizedAt: u.anonymizedAt,
    emailVerifiedAt: u.emailVerifiedAt,
    role: roleFromMaster(master),
    matricula: master?.matricula ?? null,
    position: master?.position ?? null,
    createdBy: master?.createdBy?.userName ?? null,
  };
}

/** Quantidade de administradores ativos (para proteger o último). */
async function activeAdminCount(db: Pick<typeof prisma, "master"> = prisma) {
  return db.master.count({ where: { createdNewUser: true, user: { active: true } } });
}

/** CEP com 8 dígitos (a máscara é aceita), guardado como 78840-000. */
const cepSchema = z
  .string()
  .trim()
  .max(15)
  .refine((value) => hasOnlyMaskedDigits(value) && onlyNumber(value).length === 8, "Informe o CEP com 8 dígitos.")
  .transform((value) => {
    const digits = onlyNumber(value);
    return `${digits.slice(0, 5)}-${digits.slice(5)}`;
  });

/** UF com 2 letras, em maiúsculas. */
const stateSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z]{2}$/, "Informe a UF com 2 letras.")
  .transform((value) => value.toUpperCase());

const matriculaMessage = "A matrícula deve ter de 3 a 20 dígitos, sem letras.";

export async function adminUserRoutes(app: FastifyInstance, options: { emailSender: EmailSender | null }) {
  const sender = options.emailSender;
  await app.register(async (admin) => {
    admin.addHook("preHandler", authenticate);
    admin.addHook("preHandler", requireRoles("ADMIN"));
    const typed = admin.withTypeProvider<ZodTypeProvider>();

    // Lista usuários internos (padrão) ou cidadãos
    typed.get(
      "/admin/users",
      {
        schema: {
          querystring: z.object({
            kind: z.enum(["internal", "citizen"]).default("internal"),
            q: searchText,
            page: z.coerce.number().int().min(1).default(1),
            pageSize: z.coerce.number().int().min(1).max(100).default(25),
          }),
        },
      },
      async (request) => {
        const { kind, q, page, pageSize } = request.query;
        // % e _ da busca valem como o próprio caractere, não como curinga
        const like = q ? escapeLike(q) : "";
        const where = {
          ...(kind === "internal" ? { MasterUser: { some: {} } } : { MasterUser: { none: {} } }),
          ...(q
            ? {
                OR: [
                  { userName: { contains: like, mode: "insensitive" as const } },
                  { email: { contains: like, mode: "insensitive" as const } },
                ],
              }
            : {}),
        };
        const [total, rows] = await Promise.all([
          prisma.user.count({ where }),
          prisma.user.findMany({
            where,
            select: userSelect,
            orderBy: { userName: "asc" },
            skip: (page - 1) * pageSize,
            take: pageSize,
          }),
        ]);
        return { items: rows.map(toDto), total, page, pageSize };
      },
    );

    // Cadastro de usuário interno (UC11)
    typed.post(
      "/admin/users",
      {
        schema: {
          body: z.object({
            userName: z.string().trim().min(8, "O nome deve ter no mínimo 8 caracteres.").max(50),
            cpf: z.string().trim().max(30),
            phone: z.string().trim().max(30),
            email: z.string().trim().email().max(100),
            addressStreet: z.string().trim().min(1).max(150),
            addressNumber: z.string().trim().min(1).max(20),
            addressDistrict: z.string().trim().min(1).max(80),
            addressCity: z.string().trim().min(1).max(80),
            addressState: stateSchema,
            addressCEP: cepSchema,
            addressComp: z.string().trim().max(100).optional(),
            addressIbge: z.string().trim().max(20).optional(),
            matricula: z.string().trim().min(1, "Informe a matrícula.").max(30),
            position: z.string().trim().min(1, "Informe o cargo ou função.").max(60),
            role: roleSchema,
          }),
        },
      },
      async (request, reply) => {
        const body = request.body;
        if (!isValidCPF(body.cpf)) throw badRequest("CPF inválido.", "CPF_INVALIDO");
        const phone = normalizePhone(body.phone);
        if (!phone) throw badRequest("Telefone inválido: informe DDD e número.", "TELEFONE_INVALIDO");
        // Sem e-mail não há como a pessoa criar a senha: o cadastro nem começa
        if (!sender) throw emailUnavailable();

        const cpf = onlyNumber(body.cpf);
        const email = body.email.toLowerCase();
        const matricula = normalizeMatricula(body.matricula);
        if (!matricula) throw badRequest(matriculaMessage, "MATRICULA_INVALIDA");

        if (await prisma.user.findUnique({ where: { cpf } })) throw conflict("CPF já cadastrado.", "CPF_DUPLICADO");
        if (await prisma.user.findUnique({ where: { email } })) throw conflict("E-mail já cadastrado.", "EMAIL_DUPLICADO");
        if (await prisma.user.findUnique({ where: { phone } })) throw conflict("Telefone já cadastrado.", "TELEFONE_DUPLICADO");
        if (await prisma.master.findUnique({ where: { matricula } })) {
          throw conflict("Matrícula já cadastrada.", "MATRICULA_DUPLICADA");
        }

        const created = await prisma.user.create({
          data: {
            userName: body.userName,
            cpf,
            phone,
            email,
            // Ninguém conhece esta senha: a pessoa cria a dela pelo código do convite (que também confirma o e-mail)
            password: await bcrypt.hash(randomBytes(32).toString("hex"), config.bcryptRounds),
            addressStreet: body.addressStreet,
            addressNumber: body.addressNumber,
            addressDistrict: body.addressDistrict,
            addressCity: body.addressCity,
            addressState: body.addressState,
            addressCEP: body.addressCEP,
            addressComp: body.addressComp,
            addressIbge: body.addressIbge,
            type: body.role === "ADMIN" ? "ADM" : "SUPPORT",
            MasterUser: {
              create: {
                matricula,
                position: body.position,
                createdNewUser: body.role === "ADMIN",
                createdByUserId: request.auth.id,
              },
            },
          },
          select: { id: true, userName: true, email: true },
        });

        sendInviteLater(created, sender, request.log);
        reply.status(201);
        return toDto(await loadUserOrThrow(created.id));
      },
    );

    // Alteração de usuário interno: dados, perfil, ativação e redefinição de senha
    typed.patch(
      "/admin/users/:id",
      {
        schema: {
          params: idParams,
          body: z.object({
            userName: z.string().trim().min(8).max(50).optional(),
            phone: z.string().trim().max(30).optional(),
            position: z.string().trim().min(1).max(60).optional(),
            matricula: z.string().trim().min(1).max(30).optional(),
            role: roleSchema.optional(),
            active: z.boolean().optional(),
          }),
        },
      },
      async (request) => {
        const { id } = request.params;
        const body = request.body;

        // Corpo sem nenhum campo válido não altera nada: avisa em vez de responder 200 como se tivesse salvo
        const provided = [body.userName, body.phone, body.position, body.matricula, body.role, body.active];
        if (provided.every((value) => value === undefined)) {
          throw badRequest("Informe ao menos um campo para alterar.", "SEM_ALTERACAO");
        }

        const found = await loadUser(id);
        if (!found || found.MasterUser.length === 0) throw notFound("Usuário interno não encontrado.");

        const userData: Prisma.UserUpdateInput = {};
        if (body.userName) userData.userName = body.userName;
        if (body.phone !== undefined) {
          const phone = normalizePhone(body.phone);
          if (!phone) throw badRequest("Telefone inválido: informe DDD e número.", "TELEFONE_INVALIDO");
          const other = await prisma.user.findUnique({ where: { phone } });
          if (other && other.id !== id) throw conflict("Telefone já cadastrado.", "TELEFONE_DUPLICADO");
          userData.phone = phone;
        }
        if (body.active !== undefined) userData.active = body.active;
        if (body.role) userData.type = body.role === "ADMIN" ? "ADM" : "SUPPORT";

        const masterData: Prisma.MasterUpdateInput = {};
        if (body.position) masterData.position = body.position;
        if (body.role) masterData.createdNewUser = body.role === "ADMIN";
        if (body.matricula) {
          const matricula = normalizeMatricula(body.matricula);
          if (!matricula) throw badRequest(matriculaMessage, "MATRICULA_INVALIDA");
          const other = await prisma.master.findUnique({ where: { matricula } });
          if (other && other.userId !== id) throw conflict("Matrícula já cadastrada.", "MATRICULA_DUPLICADA");
          masterData.matricula = matricula;
        }

        const changesAdminAccess = body.role !== undefined || body.active !== undefined;

        await prisma.$transaction(async (tx) => {
          // Mudanças de perfil e de ativação entram uma de cada vez: a contagem dos administradores e a
          // gravação acontecem sem outra mudança no meio (dois administradores se rebaixando juntos)
          if (changesAdminAccess) {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(${LOCK_ADMIN_CHANGES[0]}::int, ${LOCK_ADMIN_CHANGES[1]}::int)`;
          }

          const target = await tx.user.findUnique({
            where: { id },
            select: { MasterUser: { select: { createdNewUser: true }, take: 1 } },
          });
          if (!target || target.MasterUser.length === 0) throw notFound("Usuário interno não encontrado.");

          const isAdmin = target.MasterUser[0].createdNewUser;
          const losesAdmin = isAdmin && ((body.role && body.role !== "ADMIN") || body.active === false);
          if (losesAdmin && (await activeAdminCount(tx)) <= 1) throw conflict(LAST_ADMIN, "ULTIMO_ADMIN");

          await tx.user.update({ where: { id }, data: userData });
          await tx.master.update({ where: { userId: id }, data: masterData });

          // Confere de novo depois de gravar: se ficou sem nenhum administrador ativo, desfaz tudo
          if (losesAdmin && (await activeAdminCount(tx)) < 1) throw conflict(LAST_ADMIN, "ULTIMO_ADMIN");
        });

        return toDto(await loadUserOrThrow(id));
      },
    );

    // LGPD, art. 18, II: cópia dos dados pessoais do titular e das ocorrências que ele registrou
    // Reenvia o convite de primeiro acesso (código para a pessoa criar a própria senha)
    typed.post("/admin/users/:id/invite", { schema: { params: idParams } }, async (request) => {
      const { id } = request.params;
      if (!sender) throw emailUnavailable();
      const found = await prisma.user.findUnique({
        where: { id },
        select: { id: true, userName: true, email: true, active: true, emailVerifiedAt: true, MasterUser: { select: { id: true }, take: 1 } },
      });
      if (!found || found.MasterUser.length === 0) throw notFound("Usuário interno não encontrado.");
      if (!found.active) throw conflict("Ative o usuário antes de reenviar o convite.", "USUARIO_INATIVO");
      // Quem ainda não criou a senha recebe o convite; quem já usa o painel recebe o código de redefinição
      const kind = found.emailVerifiedAt ? "reset" : "invite";
      await issuePasswordCode(found, sender, request.log, kind);
      const hours = kind === "invite" ? `${config.inviteTtlHours} horas` : `${config.passwordResetTtlMinutes} minutos`;
      return { message: `Enviamos para ${found.email} um código para criar a senha. Ele vale por ${hours}.` };
    });

    typed.get("/admin/users/:id/export", { schema: { params: idParams } }, async (request, reply) => {
      const user = await prisma.user.findUnique({
        where: { id: request.params.id },
        include: {
          MasterUser: { select: { matricula: true, position: true }, take: 1 },
          Occurrence: { orderBy: { createdAt: "asc" } },
        },
      });
      if (!user) throw notFound("Usuário não encontrado.");
      reply.header("Content-Disposition", `attachment; filename="dados-titular-${user.id}.json"`);
      return {
        geradoEm: new Date(),
        observacao:
          "Dados pessoais tratados pelo App193 (CBM Campo Verde). As ocorrências são mantidas para a execução de " +
          "política pública e a proteção da vida (LGPD, art. 7º, III e VII, e art. 16).",
        titular: {
          id: user.id,
          nome: user.userName,
          cpf: user.cpf,
          email: user.email,
          telefone: user.phone,
          endereco: {
            logradouro: user.addressStreet,
            numero: user.addressNumber,
            complemento: user.addressComp,
            bairro: user.addressDistrict,
            cidade: user.addressCity,
            uf: user.addressState,
            cep: user.addressCEP,
          },
          cadastradoEm: user.createdAt,
          aceiteDosTermosEm: user.acceptedTermsAt,
          ativo: user.active,
          anonimizadoEm: user.anonymizedAt,
          perfilInterno: user.MasterUser[0] ?? null,
        },
        ocorrencias: user.Occurrence.map((o) => ({
          numero: o.id,
          registradaEm: o.createdAt,
          tipo: o.natOco,
          situacao: STATUS_LABEL[o.statusOccurrence] ?? o.statusOccurrence,
          endereco: addressText(o),
          latitude: o.geoLat,
          longitude: o.geoLong,
          descricao: o.description,
          vitimas: o.hasVictim ? (o.victimsQuantity ?? true) : false,
          condicaoDasVitimas: o.conditionVictim,
          origem: o.source === "MANUAL" ? "Telefone (registrada pelo atendente)" : "Aplicativo",
          encerradaEm: o.closedAt,
        })),
      };
    });

    // LGPD, art. 18, IV e VI: anonimiza o cadastro do cidadão. As ocorrências ficam, sem o vínculo identificável.
    typed.post(
      "/admin/users/:id/anonymize",
      {
        schema: {
          params: idParams,
          body: z.object({
            reason: z.string().trim().min(10, "Informe o motivo (mínimo de 10 caracteres).").max(300),
          }),
        },
      },
      async (request) => {
        const { id } = request.params;
        const found = await loadUser(id);
        if (!found) throw notFound("Usuário não encontrado.");
        if (found.MasterUser.length > 0) {
          throw conflict("Usuário interno não é anonimizado: desative o acesso.", "USUARIO_INTERNO");
        }
        if (found.anonymizedAt) throw conflict("Este cadastro já foi anonimizado.", "JA_ANONIMIZADO");

        const now = new Date();
        await prisma.$transaction([
          prisma.passwordReset.deleteMany({ where: { userId: id } }),
          prisma.emailVerification.deleteMany({ where: { userId: id } }),
          prisma.user.update({
            where: { id },
            data: {
              userName: "Titular anonimizado",
              cpf: `ANON${id}`.slice(0, 14),
              phone: `ANON${id}`.slice(0, 15),
              email: `anonimizado-${id}@app193.invalid`,
              password: await bcrypt.hash(randomBytes(32).toString("hex"), 4),
              addressStreet: "",
              addressNumber: "",
              addressDistrict: "",
              addressCity: "",
              addressState: "",
              addressCEP: "",
              addressComp: null,
              addressIbge: null,
              active: false,
              passwordChangedAt: now,
              anonymizedAt: now,
            },
          }),
        ]);
        return toDto(await loadUserOrThrow(id));
      },
    );
  });
}
