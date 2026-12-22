import { createHmac, randomInt, timingSafeEqual } from "node:crypto";
import bcrypt from "bcrypt";
import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import z from "zod";
import { passwordProblem } from "../../domain/validators";
import { inviteEmail, passwordChangedEmail, passwordResetEmail } from "../../email/templates";
import type { EmailSender } from "../../email/transport";
import { prisma } from "../../libe/prisma";
import { config } from "../config";
import { HttpError, badRequest } from "../errors";

/** Mesma resposta exista ou não a conta: ninguém descobre quais e-mails estão cadastrados. */
const GENERIC_MESSAGE =
  "Se o e-mail estiver cadastrado, enviamos um código de 6 dígitos para ele. Confira também a caixa de spam.";

const INVALID_CODE = "Código inválido ou expirado. Peça um novo código.";

/** Segunda chave do bloqueio consultivo que serializa os pedidos de código de uma mesma conta. */
const LOCK_PASSWORD_RESET = 3;

/** Só o hash do código fica no banco (HMAC com o segredo da API). */
function hashCode(userId: number, code: string): string {
  return createHmac("sha256", config.jwtSecret).update(`${userId}:${code}`).digest("hex");
}

function sameHash(a: string, b: string): boolean {
  const x = Buffer.from(a, "hex");
  const y = Buffer.from(b, "hex");
  return x.length === y.length && timingSafeEqual(x, y);
}

// Trabalho que continua depois de a resposta ir embora (pedido de código). Guardado para o encerramento
// da API e os testes poderem esperar o fim.
const background = new Set<Promise<void>>();

/** Espera terminar o que ficou rodando em segundo plano depois das respostas. */
export async function settleBackgroundWork() {
  await Promise.allSettled([...background]);
}

/** Roda a tarefa depois da resposta (próximo ciclo do Node), sem deixar um erro solto derrubar o processo. */
export function afterResponse(task: () => Promise<void>, log: FastifyBaseLogger) {
  const promise: Promise<void> = new Promise<void>((resolve) => setImmediate(resolve))
    .then(task)
    .catch((error: unknown) => {
      log.error({ reason: error instanceof Error ? error.message : "falha" }, "Falha ao gerar o código enviado por e-mail");
    })
    .finally(() => background.delete(promise));
  background.add(promise);
}

/**
 * Gera o código, invalida os anteriores e envia o e-mail.
 * - `reset`: "Esqueci a senha"; respeita o intervalo entre pedidos e vale por PASSWORD_RESET_TTL_MINUTES.
 * - `invite`: convite de quem foi cadastrado no painel; vale por INVITE_TTL_HOURS e a pessoa cria a própria senha.
 */
export async function issuePasswordCode(
  user: { id: number; userName: string; email: string },
  sender: EmailSender | null,
  log: FastifyBaseLogger,
  kind: "reset" | "invite" = "reset",
) {
  if (!sender) return;
  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
  const ttlMinutes = kind === "invite" ? config.inviteTtlHours * 60 : config.passwordResetTtlMinutes;

  const reset = await prisma.$transaction(async (tx) => {
    // Um pedido por vez para a mesma conta: dois pedidos simultâneos não geram dois e-mails
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${LOCK_PASSWORD_RESET}::int, ${user.id}::int)`;
    const last = await tx.passwordReset.findFirst({
      where: { userId: user.id },
      orderBy: { createdAt: "desc" },
      select: { createdAt: true },
    });
    const waited = last ? Date.now() - last.createdAt.getTime() : Number.POSITIVE_INFINITY;

    // Pedidos em sequência não geram novos e-mails (evita spam na caixa da pessoa)
    if (waited < config.passwordResetCooldownSeconds * 1000) return null;

    await tx.passwordReset.updateMany({ where: { userId: user.id, usedAt: null }, data: { usedAt: new Date() } });
    return tx.passwordReset.create({
      data: {
        userId: user.id,
        codeHash: hashCode(user.id, code),
        expiresAt: new Date(Date.now() + ttlMinutes * 60_000),
      },
    });
  });
  if (!reset) return;

  const message =
    kind === "invite"
      ? inviteEmail({ name: user.userName, email: user.email, code, ttlHours: config.inviteTtlHours, panelUrl: config.panelUrl })
      : passwordResetEmail({ name: user.userName, code, ttlMinutes });
  try {
    await sender.send({ to: user.email, ...message, idempotencyKey: `password-${kind}-${reset.id}` });
  } catch (error) {
    log.error(
      { reason: error instanceof Error ? error.message : "falha no envio" },
      kind === "invite" ? "Falha ao enviar o convite de primeiro acesso" : "Falha ao enviar o e-mail de redefinição de senha",
    );
    // Código que ninguém recebeu não deve ficar valendo
    await prisma.passwordReset.update({ where: { id: reset.id }, data: { usedAt: new Date() } }).catch(() => {});
  }
}

/** Convite enviado depois da resposta ao administrador (não atrasa o cadastro). */
export function sendInviteLater(
  user: { id: number; userName: string; email: string },
  sender: EmailSender | null,
  log: FastifyBaseLogger,
) {
  afterResponse(() => issuePasswordCode(user, sender, log, "invite"), log);
}

/**
 * Recuperação de senha por código enviado por e-mail (UC02 A6).
 * Passo 1: POST /forgot-password {email}. Passo 2: POST /reset-password {email, code, newPassword}.
 */
export async function passwordResetRoutes(app: FastifyInstance, options: { emailSender: EmailSender | null }) {
  const typed = app.withTypeProvider<ZodTypeProvider>();
  const sender = options.emailSender;
  const limit = { rateLimit: { max: Math.max(Math.floor(config.loginRateLimit / 2), 3), timeWindow: "1 minute" } };

  app.addHook("onClose", settleBackgroundWork);

  typed.post(
    "/forgot-password",
    { schema: { body: z.object({ email: z.string().trim().min(3).max(254) }) }, config: limit },
    async (request) => {
      if (!sender) {
        throw new HttpError(
          503,
          "A recuperação de senha está indisponível no momento. Procure um administrador ou o Corpo de Bombeiros.",
          "EMAIL_INDISPONIVEL",
        );
      }

      const user = await prisma.user.findUnique({
        where: { email: request.body.email.toLowerCase() },
        select: { id: true, userName: true, email: true, active: true },
      });

      // A resposta sai já aqui, com ou sem conta. Intervalo entre pedidos, código e e-mail vêm depois dela:
      // o tempo de resposta não revela quais e-mails estão cadastrados.
      if (user?.active) afterResponse(() => issuePasswordCode(user, sender, request.log), request.log);

      return { message: GENERIC_MESSAGE };
    },
  );

  typed.post(
    "/reset-password",
    {
      schema: {
        body: z.object({
          email: z.string().trim().min(3).max(254),
          code: z.string().trim().regex(/^\d{6}$/, "Informe o código de 6 dígitos."),
          newPassword: z.string().trim(),
        }),
      },
      config: limit,
    },
    async (request) => {
      const { code, newPassword } = request.body;

      // A regra da senha não revela nada sobre a conta: confere antes de gastar uma tentativa
      const problem = passwordProblem(newPassword);
      if (problem) throw badRequest(problem, "SENHA_FRACA");

      const user = await prisma.user.findUnique({
        where: { email: request.body.email.toLowerCase() },
        select: { id: true, userName: true, email: true, active: true, emailVerifiedAt: true },
      });
      const invalid = () => badRequest(INVALID_CODE, "CODIGO_INVALIDO");
      if (!user?.active) throw invalid();

      const reset = await prisma.passwordReset.findFirst({
        where: { userId: user.id, usedAt: null, expiresAt: { gt: new Date() } },
        orderBy: { createdAt: "desc" },
      });
      if (!reset || reset.attempts >= config.passwordResetMaxAttempts) throw invalid();

      // Cada tentativa é contada antes de comparar: impede adivinhar o código por força bruta
      const counted = await prisma.passwordReset.updateMany({
        where: { id: reset.id, usedAt: null, attempts: { lt: config.passwordResetMaxAttempts } },
        data: { attempts: { increment: 1 } },
      });
      if (counted.count !== 1) throw invalid();
      if (!sameHash(reset.codeHash, hashCode(user.id, code))) throw invalid();

      const passwordHash = await bcrypt.hash(newPassword, config.bcryptRounds);
      const now = new Date();
      await prisma.$transaction(async (tx) => {
        // Uso único: só uma requisição consegue consumir o código
        const claimed = await tx.passwordReset.updateMany({
          where: { id: reset.id, usedAt: null },
          data: { usedAt: now },
        });
        if (claimed.count !== 1) throw invalid();

        await tx.passwordReset.updateMany({ where: { userId: user.id, usedAt: null }, data: { usedAt: now } });
        // Sessões abertas antes da troca deixam de valer. O código chegou ao e-mail: ele fica confirmado.
        await tx.user.update({
          where: { id: user.id },
          data: { password: passwordHash, passwordChangedAt: now, emailVerifiedAt: user.emailVerifiedAt ?? now },
        });
      });

      if (sender) {
        sender
          .send({ to: user.email, ...passwordChangedEmail({ name: user.userName }) })
          .catch((error: unknown) =>
            request.log.error(
              { reason: error instanceof Error ? error.message : "falha no envio" },
              "Falha ao enviar o aviso de senha alterada",
            ),
          );
      }

      return { message: "Senha redefinida. Entre com a nova senha." };
    },
  );
}
