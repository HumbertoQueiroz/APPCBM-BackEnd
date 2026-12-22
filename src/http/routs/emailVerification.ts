import { createHmac, randomInt, timingSafeEqual } from "node:crypto";
import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import z from "zod";
import { emailVerificationEmail } from "../../email/templates";
import type { EmailSender } from "../../email/transport";
import { prisma } from "../../libe/prisma";
import { recordAudit } from "../audit";
import { config } from "../config";
import { HttpError, badRequest } from "../errors";
import { afterResponse } from "./passwordReset";

/** Mesma resposta exista ou não a conta, verificada ou não: ninguém descobre quais e-mails estão cadastrados. */
const GENERIC_MESSAGE =
  "Se houver um cadastro aguardando confirmação para este e-mail, enviamos um novo código de 6 dígitos. Confira também a caixa de spam.";

const INVALID_CODE = "Código inválido ou expirado. Peça um novo código.";

/** Segunda chave do bloqueio consultivo que serializa os pedidos de código de uma mesma conta. */
const LOCK_EMAIL_VERIFICATION = 4;

/** Só o hash do código fica no banco. O prefixo impede usar um código de redefinição de senha aqui. */
function hashCode(userId: number, code: string): string {
  return createHmac("sha256", config.jwtSecret).update(`verificar-email:${userId}:${code}`).digest("hex");
}

function sameHash(a: string, b: string): boolean {
  const x = Buffer.from(a, "hex");
  const y = Buffer.from(b, "hex");
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Resposta do login de quem ainda não confirmou o e-mail (só depois de a senha conferir). */
export function emailNotVerified() {
  return new HttpError(
    403,
    "Confirme o seu e-mail para entrar. Enviamos um código de 6 dígitos para ele; confira também a caixa de spam.",
    "EMAIL_NAO_VERIFICADO",
  );
}

/** Sem envio de e-mail não há como confirmar a conta: cadastro e login de contas novas ficam indisponíveis. */
export function emailUnavailable() {
  return new HttpError(
    503,
    "O envio de e-mail está indisponível no momento, por isso não é possível confirmar a conta. Tente mais tarde.",
    "EMAIL_INDISPONIVEL",
  );
}

/**
 * Gera um código, invalida os anteriores e envia o e-mail. Pedidos em sequência (dentro do intervalo mínimo)
 * não geram outro e-mail: o código anterior continua valendo.
 */
export async function issueVerificationCode(
  user: { id: number; userName: string; email: string },
  sender: EmailSender | null,
  log: FastifyBaseLogger,
) {
  if (!sender) return;
  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");

  const verification = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${LOCK_EMAIL_VERIFICATION}::int, ${user.id}::int)`;
    const last = await tx.emailVerification.findFirst({
      where: { userId: user.id },
      orderBy: { createdAt: "desc" },
      select: { createdAt: true },
    });
    const waited = last ? Date.now() - last.createdAt.getTime() : Number.POSITIVE_INFINITY;
    if (waited < config.passwordResetCooldownSeconds * 1000) return null;

    await tx.emailVerification.updateMany({ where: { userId: user.id, usedAt: null }, data: { usedAt: new Date() } });
    return tx.emailVerification.create({
      data: {
        userId: user.id,
        codeHash: hashCode(user.id, code),
        expiresAt: new Date(Date.now() + config.emailVerificationTtlMinutes * 60_000),
      },
    });
  });
  if (!verification) return;

  const message = emailVerificationEmail({ name: user.userName, code, ttlMinutes: config.emailVerificationTtlMinutes });
  try {
    await sender.send({ to: user.email, ...message, idempotencyKey: `email-verification-${verification.id}` });
  } catch (error) {
    log.error(
      { reason: error instanceof Error ? error.message : "falha no envio" },
      "Falha ao enviar o e-mail de confirmação",
    );
    // Código que ninguém recebeu não deve ficar valendo (e não pode segurar o próximo pedido)
    await prisma.emailVerification.delete({ where: { id: verification.id } }).catch(() => {});
  }
}

/** Envia o código depois da resposta, sem atrasar quem chamou nem revelar nada pelo tempo de resposta. */
export function sendVerificationLater(
  user: { id: number; userName: string; email: string },
  sender: EmailSender | null,
  log: FastifyBaseLogger,
) {
  afterResponse(() => issueVerificationCode(user, sender, log), log);
}

/**
 * Confirmação de e-mail por código (cadastro do cidadão e primeiro acesso de quem foi cadastrado no painel).
 * POST /verify-email {email, code} confirma; POST /resend-verification {email} pede outro código.
 */
export async function emailVerificationRoutes(app: FastifyInstance, options: { emailSender: EmailSender | null }) {
  const typed = app.withTypeProvider<ZodTypeProvider>();
  const sender = options.emailSender;
  const limit = { rateLimit: { max: Math.max(Math.floor(config.loginRateLimit / 2), 3), timeWindow: "1 minute" } };

  typed.post(
    "/verify-email",
    {
      schema: {
        body: z.object({
          email: z.string().trim().min(3).max(254),
          code: z.string().trim().regex(/^\d{6}$/, "Informe o código de 6 dígitos."),
        }),
      },
      config: limit,
    },
    async (request) => {
      const user = await prisma.user.findUnique({
        where: { email: request.body.email.toLowerCase() },
        select: { id: true, userName: true, email: true, active: true, emailVerifiedAt: true },
      });
      const invalid = () => badRequest(INVALID_CODE, "CODIGO_INVALIDO");
      if (!user?.active) throw invalid();
      // Já confirmado: nada a fazer (mesma resposta de sucesso, sem gastar tentativa)
      if (user.emailVerifiedAt) return { message: "E-mail confirmado. Você já pode entrar." };

      const verification = await prisma.emailVerification.findFirst({
        where: { userId: user.id, usedAt: null, expiresAt: { gt: new Date() } },
        orderBy: { createdAt: "desc" },
      });
      if (!verification || verification.attempts >= config.passwordResetMaxAttempts) throw invalid();

      // Cada tentativa é contada antes de comparar: impede adivinhar o código por força bruta
      const counted = await prisma.emailVerification.updateMany({
        where: { id: verification.id, usedAt: null, attempts: { lt: config.passwordResetMaxAttempts } },
        data: { attempts: { increment: 1 } },
      });
      if (counted.count !== 1) throw invalid();
      if (!sameHash(verification.codeHash, hashCode(user.id, request.body.code))) throw invalid();

      const now = new Date();
      await prisma.$transaction(async (tx) => {
        const claimed = await tx.emailVerification.updateMany({
          where: { id: verification.id, usedAt: null },
          data: { usedAt: now },
        });
        if (claimed.count !== 1) throw invalid();
        await tx.emailVerification.updateMany({ where: { userId: user.id, usedAt: null }, data: { usedAt: now } });
        await tx.user.update({ where: { id: user.id }, data: { emailVerifiedAt: now } });
      });

      await recordAudit({
        action: "EMAIL_VERIFICADO",
        actorId: user.id,
        actorName: user.userName,
        entity: "Usuário",
        entityId: user.id,
        subject: user.email,
        ip: request.ip,
      });
      return { message: "E-mail confirmado. Você já pode entrar." };
    },
  );

  typed.post(
    "/resend-verification",
    { schema: { body: z.object({ email: z.string().trim().min(3).max(254) }) }, config: limit },
    async (request) => {
      if (!sender) throw emailUnavailable();
      const user = await prisma.user.findUnique({
        where: { email: request.body.email.toLowerCase() },
        select: { id: true, userName: true, email: true, active: true, emailVerifiedAt: true },
      });
      if (user?.active && !user.emailVerifiedAt) sendVerificationLater(user, sender, request.log);
      return { message: GENERIC_MESSAGE };
    },
  );
}
