import bcrypt from "bcrypt";
import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import z from "zod";
import { onlyNumber } from "../../function/onlyNumber";
import { isFullName, isValidCPF, normalizePhone, passwordProblem } from "../../domain/validators";
import { prisma } from "../../libe/prisma";
import { authenticate, roleFromMaster, type Role } from "../auth";
import { config } from "../config";
import { recordAudit } from "../audit";
import type { EmailSender } from "../../email/transport";
import { HttpError, badRequest, conflict, unauthorized } from "../errors";
import { emailNotVerified, emailUnavailable, sendVerificationLater } from "./emailVerification";

const LOGIN_FAILED = "Usuário ou senha incorretos.";

/**
 * Resposta única para e-mail, CPF ou telefone já cadastrados: não confirma a ninguém quais dados existem na base.
 * Quem já tem conta entra ou recupera a senha.
 */
const registrationNotCompleted = () =>
  conflict(
    "Não foi possível concluir o cadastro. Se você já tem conta, entre ou recupere a senha.",
    "CADASTRO_NAO_CONCLUIDO",
  );

// Hash de uma senha qualquer, usado para gastar o mesmo tempo quando o e-mail não existe
// (evita descobrir e-mails cadastrados pela diferença de tempo de resposta).
const DUMMY_HASH = bcrypt.hashSync("senha-ficticia-para-igualar-o-tempo", 10);

export function tokenTtlFor(role: Role) {
  return role === "CIDADAO" ? config.citizenTokenTtl : config.panelTokenTtl;
}

export async function authRoutes(app: FastifyInstance, options: { emailSender: EmailSender | null }) {
  const typed = app.withTypeProvider<ZodTypeProvider>();
  const sender = options.emailSender;

  const loginLimit = {
    rateLimit: { max: config.loginRateLimit, timeWindow: "1 minute" },
  };

  const loginBody = z.object({
    email: z.string().trim().min(1, "Informe o e-mail.").max(254),
    password: z.string().trim().min(1, "Informe a senha."),
  });

  /**
   * Bloqueio por conta (painel): muitas falhas recentes para o mesmo e-mail, desde o último acesso bem-sucedido,
   * recusam novas tentativas por alguns minutos. Vale para qualquer e-mail digitado (existente ou não), para
   * não revelar quais contas existem.
   */
  async function isLocked(email: string) {
    const now = Date.now();
    const lastSuccess = await prisma.auditLog.findFirst({
      where: { action: "LOGIN", subject: email },
      orderBy: { createdAt: "desc" },
      select: { createdAt: true },
    });
    const windowStart = new Date(now - config.loginLockWindowMinutes * 60_000);
    const since = lastSuccess && lastSuccess.createdAt > windowStart ? lastSuccess.createdAt : windowStart;
    const failures = await prisma.auditLog.findMany({
      where: { action: "LOGIN_FALHA", subject: email, createdAt: { gt: since } },
      orderBy: { createdAt: "desc" },
      select: { createdAt: true },
      take: config.loginLockMaxFailures,
    });
    if (failures.length < config.loginLockMaxFailures) return false;
    return failures[0].createdAt.getTime() > now - config.loginLockMinutes * 60_000;
  }

  async function login(email: string, password: string, panelOnly: boolean, log: FastifyBaseLogger, ip?: string) {
    const normalizedEmail = email.toLowerCase();

    if (panelOnly && (await isLocked(normalizedEmail))) {
      await recordAudit({ action: "LOGIN_BLOQUEADO", subject: normalizedEmail, ip });
      throw new HttpError(
        429,
        `Muitas tentativas sem sucesso para esta conta. Aguarde ${config.loginLockMinutes} minutos e tente novamente, ou recupere a senha.`,
        "CONTA_BLOQUEADA_TEMPORARIAMENTE",
      );
    }

    const user = await prisma.user.findUnique({
      where: { email: normalizedEmail },
      include: { MasterUser: { select: { createdNewUser: true }, take: 1 } },
    });

    const passwordIsValid = await bcrypt.compare(password, user?.password ?? DUMMY_HASH);
    const role = roleFromMaster(user?.MasterUser[0]);

    // Mesma resposta para e-mail inexistente, senha errada, usuário inativo ou sem acesso ao painel
    if (!user || !passwordIsValid || !user.active || (panelOnly && role === "CIDADAO")) {
      if (panelOnly) await recordAudit({ action: "LOGIN_FALHA", actorId: null, subject: normalizedEmail, ip });
      throw unauthorized(LOGIN_FAILED);
    }

    // E-mail ainda não confirmado: a senha conferiu, então só agora isso pode ser dito. Vai um código novo
    // (respeitando o intervalo entre pedidos) e o app ou o painel pede para digitá-lo.
    if (!user.emailVerifiedAt) {
      if (!sender) throw emailUnavailable();
      sendVerificationLater(user, sender, log);
      throw emailNotVerified();
    }

    // Migra hashes antigos (custo baixo) para o custo atual
    if (bcrypt.getRounds(user.password) < config.bcryptRounds) {
      const upgraded = await bcrypt.hash(password, config.bcryptRounds);
      await prisma.user.update({ where: { id: user.id }, data: { password: upgraded } });
    }

    // Painel: informa o último acesso e as tentativas sem sucesso desde então (ajuda a notar uso indevido)
    let lastAccess: { at: Date | null; ip: string | null; failedAttempts: number } | null = null;
    if (panelOnly) {
      const previous = await prisma.auditLog.findFirst({
        where: { action: "LOGIN", actorId: user.id },
        orderBy: { createdAt: "desc" },
        select: { createdAt: true, ip: true },
      });
      const failedAttempts = await prisma.auditLog.count({
        where: {
          action: { in: ["LOGIN_FALHA", "LOGIN_BLOQUEADO"] },
          subject: normalizedEmail,
          ...(previous ? { createdAt: { gt: previous.createdAt } } : {}),
        },
      });
      lastAccess = previous || failedAttempts > 0 ? { at: previous?.createdAt ?? null, ip: previous?.ip ?? null, failedAttempts } : null;
      await recordAudit({
        action: "LOGIN",
        actorId: user.id,
        actorName: user.userName,
        entity: "Usuário",
        entityId: user.id,
        subject: normalizedEmail,
        ip,
      });
    }

    return { user: { id: user.id, name: user.userName, email: user.email, role }, lastAccess };
  }

  function session(app: FastifyInstance, user: { id: number; name: string; email: string; role: Role }) {
    const expiresIn = tokenTtlFor(user.role);
    const token = app.jwt.sign({ sub: String(user.id) }, { expiresIn });
    return { token, expiresIn, user };
  }

  // Login do cidadão (aplicativo)
  typed.post(
    "/login-user",
    { schema: { body: loginBody }, config: loginLimit },
    async (request) => {
      const { user } = await login(request.body.email, request.body.password, false, request.log);
      return session(app, user);
    },
  );

  // Login do militar (painel web)
  typed.post(
    "/login-admin",
    { schema: { body: loginBody }, config: loginLimit },
    async (request) => {
      const { user, lastAccess } = await login(request.body.email, request.body.password, true, request.log, request.ip);
      return { ...session(app, user), lastAccess };
    },
  );

  // Cadastro do cidadão (UC01). A conta só entra depois de confirmar o e-mail com o código enviado.
  typed.post(
    "/create-user",
    {
      schema: {
        body: z.object({
          // Nome e sobrenome: ao menos duas palavras com letras, de 5 a 50 caracteres, sem número nem emoji
          userName: z
            .string()
            .trim()
            .min(5)
            .max(50)
            .refine(isFullName, "Informe o nome completo (nome e sobrenome), só com letras."),
          cpf: z.string().trim().max(30),
          addressStreet: z.string().trim().min(1).max(255),
          addressNumber: z.string().trim().min(1).max(50),
          addressDistrict: z.string().trim().min(1).max(255),
          addressCity: z.string().trim().min(1).max(255),
          addressState: z.string().trim().min(1).max(50),
          addressCEP: z.string().trim().min(1).max(10),
          addressComp: z.string().trim().max(255).optional(),
          addressIbge: z.string().trim().max(20).optional(),
          phone: z.string().trim().max(30),
          email: z.string().trim().email().max(100),
          password: z.string().trim(),
          // Consentimento LGPD: termos de uso e política de privacidade
          acceptTerms: z.literal(true, {
            errorMap: () => ({ message: "É necessário aceitar os termos de uso e a política de privacidade." }),
          }),
        }),
      },
      config: { rateLimit: { max: Math.max(config.loginRateLimit, 10), timeWindow: "1 minute" } },
    },
    async (request, reply) => {
      const body = request.body;
      // Sem envio de e-mail o cadastro não teria como ser confirmado: nem começa
      if (!sender) throw emailUnavailable();

      if (!isValidCPF(body.cpf)) throw badRequest("CPF inválido.", "CPF_INVALIDO");
      const phone = normalizePhone(body.phone);
      if (!phone) throw badRequest("Telefone inválido: informe DDD e número.", "TELEFONE_INVALIDO");
      const problem = passwordProblem(body.password);
      if (problem) throw badRequest(problem, "SENHA_FRACA");

      const cpf = onlyNumber(body.cpf);
      const email = body.email.toLowerCase();

      // O hash vem antes da conferência de duplicidade: cadastro novo e cadastro repetido levam o mesmo tempo
      const passwordHash = await bcrypt.hash(body.password, config.bcryptRounds);

      const taken = await prisma.user.findFirst({
        where: { OR: [{ cpf }, { email }, { phone }] },
        select: { id: true },
      });
      if (taken) throw registrationNotCompleted();

      let created: { id: number; userName: string; email: string };
      try {
        created = await prisma.user.create({
          data: {
            userName: body.userName,
            cpf,
            phone,
            email,
            password: passwordHash,
            addressStreet: body.addressStreet,
            addressNumber: body.addressNumber,
            addressDistrict: body.addressDistrict,
            addressCity: body.addressCity,
            addressState: body.addressState,
            addressCEP: body.addressCEP,
            addressComp: body.addressComp,
            addressIbge: body.addressIbge,
            acceptedTermsAt: new Date(),
          },
          select: { id: true, userName: true, email: true },
        });
      } catch (error) {
        // Dois cadastros iguais ao mesmo tempo: o segundo bate no índice único e recebe a mesma resposta genérica
        if ((error as { code?: string }).code === "P2002") throw registrationNotCompleted();
        throw error;
      }

      sendVerificationLater(created, sender, request.log);

      reply.status(201);
      return {
        status: "Success Created",
        verificationRequired: true,
        email: created.email,
        message: "Cadastro recebido. Enviamos um código de 6 dígitos para o seu e-mail: digite-o para concluir.",
      };
    },
  );

  // Dados da sessão atual
  typed.get("/me", { preHandler: authenticate }, async (request) => request.auth);

  // Troca de senha pelo próprio usuário (exige a senha atual)
  typed.post(
    "/me/password",
    {
      preHandler: authenticate,
      schema: { body: z.object({ currentPassword: z.string().trim().min(1), newPassword: z.string().trim() }) },
      config: { rateLimit: { max: config.loginRateLimit, timeWindow: "1 minute" } },
    },
    async (request) => {
      const { currentPassword, newPassword } = request.body;
      const user = await prisma.user.findUniqueOrThrow({ where: { id: request.auth.id } });

      if (!(await bcrypt.compare(currentPassword, user.password))) {
        throw badRequest("A senha atual está incorreta.", "SENHA_ATUAL_INCORRETA");
      }
      const problem = passwordProblem(newPassword);
      if (problem) throw badRequest(problem, "SENHA_FRACA");
      if (newPassword === currentPassword) throw badRequest("A nova senha deve ser diferente da atual.", "SENHA_IGUAL");

      await prisma.user.update({
        where: { id: user.id },
        data: { password: await bcrypt.hash(newPassword, config.bcryptRounds), passwordChangedAt: new Date() },
      });
      return { message: "Senha alterada com sucesso." };
    },
  );
}
