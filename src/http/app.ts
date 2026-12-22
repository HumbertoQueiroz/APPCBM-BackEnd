import { STATUS_CODES } from "node:http";
import type { Socket } from "node:net";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import jwt from "@fastify/jwt";
import rateLimit from "@fastify/rate-limit";
import fastify from "fastify";
import {
  hasZodFastifySchemaValidationErrors,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from "fastify-type-provider-zod";
import { type EmailSender, createEmailSender } from "../email/transport";
import { auditHook } from "./audit";
import { prisma } from "../libe/prisma";
import { config } from "./config";
import { HttpError } from "./errors";
import { sanitizeRequest } from "./sanitize";
import { adminUserRoutes } from "./routs/adminUsers";
import { auditRoutes } from "./routs/audit";
import { authRoutes } from "./routs/auth";
import { emailVerificationRoutes } from "./routs/emailVerification";
import { insightRoutes } from "./routs/insights";
import { occurrenceRoutes } from "./routs/occurrences";
import { passwordResetRoutes } from "./routs/passwordReset";
import { reportRoutes } from "./routs/reports";
import { vehicleRoutes } from "./routs/vehicles";
import { formatValidationIssues, installPortugueseValidationMessages } from "./validation";

/** Métodos que a API usa; sem `PATCH` o navegador bloqueia toda edição no pré-voo do CORS. */
const CORS_METHODS = ["GET", "HEAD", "POST", "PATCH", "DELETE", "OPTIONS"];

/** Erros 4xx do Fastify (corpo grande, JSON ruim...) em português, com código próprio. */
function clientError(statusCode: number, message: string | undefined) {
  if (statusCode === 413) {
    return { message: "O conteúdo enviado é grande demais.", code: "CONTEUDO_GRANDE_DEMAIS" };
  }
  if (statusCode === 415) {
    return { message: "Formato de conteúdo não suportado. Envie os dados em JSON.", code: "FORMATO_NAO_SUPORTADO" };
  }
  if (statusCode === 431) {
    return { message: "A requisição é grande demais. Reduza o texto enviado.", code: "CABECALHO_GRANDE_DEMAIS" };
  }
  if (statusCode === 400 && /json/i.test(message ?? "")) {
    return { message: "O corpo da requisição não é um JSON válido.", code: "JSON_INVALIDO" };
  }
  return { message: "Requisição inválida.", code: "REQUISICAO_INVALIDA" };
}

/**
 * Erros de conexão que o Node recusa antes de a requisição chegar às rotas (cabeçalho grande demais, por exemplo).
 * Responde em português, no mesmo formato JSON da API.
 */
function clientErrorHandler(error: NodeJS.ErrnoException, socket: Socket) {
  if (error.code === "ECONNRESET" || socket.destroyed) return;

  let status = 400;
  let body: { message: string; code: string } = clientError(400, undefined);
  if (error.code === "ERR_HTTP_REQUEST_TIMEOUT") {
    status = 408;
    body = { message: "O tempo para enviar a requisição acabou. Tente novamente.", code: "TEMPO_ESGOTADO" };
  } else if (error.code === "HPE_HEADER_OVERFLOW") {
    status = 431;
    body = clientError(431, undefined);
  }

  const json = JSON.stringify(body);
  if (socket.writable) {
    socket.write(
      `HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nContent-Length: ${Buffer.byteLength(json)}\r\nContent-Type: application/json; charset=utf-8\r\nConnection: close\r\n\r\n${json}`,
    );
  }
  socket.destroy(error);
}

/** Monta a API (sem abrir a porta), para o servidor e para os testes. */
export async function buildApp(options: { emailSender?: EmailSender | null } = {}) {
  // Sem opção: escolhe pelo ambiente (Resend, console ou nenhum). Os testes injetam o envio.
  const emailSender = options.emailSender === undefined ? createEmailSender() : options.emailSender;

  installPortugueseValidationMessages();

  const app = fastify({
    // O log não registra corpo de requisição nem o cabeçalho Authorization (dados pessoais e token)
    logger: config.isTest ? false : { level: "info", redact: ["req.headers.authorization"] },
    trustProxy: config.trustProxy,
    clientErrorHandler,
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  // Corpo JSON vazio (POST sem dados, como cancelar sem motivo) vale como `{}` em vez de dar erro
  const parseJson = app.getDefaultJsonParser("error", "error");
  app.removeContentTypeParser("application/json");
  app.addContentTypeParser("application/json", { parseAs: "string" }, (request, body, done) => {
    if (typeof body === "string" && body.trim() === "") return done(null, {});
    parseJson(request, body as string, done);
  });

  // Antes de validar: tira caracteres invisíveis dos textos e trata corpo ausente como `{}`
  app.addHook("preValidation", sanitizeRequest);

  // Trilha de auditoria (LGPD): grava as ações do painel antes de a resposta sair
  app.addHook("onSend", auditHook);

  await app.register(helmet);
  await app.register(cors, {
    // Em produção só as origens listadas em CORS_ORIGINS; em desenvolvimento, qualquer uma
    origin: config.corsOrigins.length > 0 ? config.corsOrigins : !config.isProduction,
    methods: CORS_METHODS,
  });
  await app.register(rateLimit, { global: true, max: config.globalRateLimit, timeWindow: "1 minute" });
  await app.register(jwt, { secret: config.jwtSecret });

  app.setNotFoundHandler((_request, reply) =>
    reply.status(404).send({ message: "Rota não encontrada.", code: "NAO_ENCONTRADO" }),
  );

  app.setErrorHandler((error: unknown, request, reply) => {
    if (error instanceof HttpError) {
      return reply
        .status(error.statusCode)
        .send({ message: error.message, code: error.code, ...(error.details ?? {}) });
    }

    // Erro de validação do Zod: frase em português com o nome do campo
    if (hasZodFastifySchemaValidationErrors(error)) {
      // Id inválido ou grande demais na rota: o recurso não existe
      if ((error as { validationContext?: string }).validationContext === "params") {
        return reply.status(404).send({ message: "Registro não encontrado.", code: "NAO_ENCONTRADO" });
      }
      return reply.status(400).send(formatValidationIssues(error.validation.map((item) => item.params.issue)));
    }

    const e = error as { statusCode?: number; code?: string; message?: string };

    if (e.statusCode === 429) {
      return reply.status(429).send({ message: "Muitas tentativas. Aguarde um minuto e tente novamente.", code: "MUITAS_TENTATIVAS" });
    }
    if (e.code === "P2002") {
      return reply.status(409).send({ message: "Já existe um registro com esses dados.", code: "REGISTRO_DUPLICADO" });
    }
    if (e.code === "P2025") {
      return reply.status(404).send({ message: "Registro não encontrado.", code: "NAO_ENCONTRADO" });
    }
    if (e.statusCode && e.statusCode >= 400 && e.statusCode < 500) {
      return reply.status(e.statusCode).send(clientError(e.statusCode, e.message));
    }

    request.log.error(error);
    return reply.status(500).send({ message: "Erro interno." });
  });

  // Verificação de saúde: API e banco de dados
  app.get("/", { config: { rateLimit: false } }, async (_request, reply) => {
    try {
      await prisma.$queryRaw`SELECT 1`;
      return { message: "API backend online.", db: "Banco de dados online" };
    } catch {
      return reply.status(503).send({ message: "API backend online.", db: "Banco de dados indisponível" });
    }
  });

  await app.register(authRoutes, { emailSender });
  await app.register(emailVerificationRoutes, { emailSender });
  await app.register(passwordResetRoutes, { emailSender });
  await app.register(adminUserRoutes, { emailSender });
  await app.register(vehicleRoutes);
  await app.register(occurrenceRoutes);
  await app.register(reportRoutes);
  await app.register(auditRoutes);
  await app.register(insightRoutes);

  return app;
}
