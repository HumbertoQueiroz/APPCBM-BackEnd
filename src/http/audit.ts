import type { Prisma } from "@prisma/client";
import type { FastifyReply, FastifyRequest } from "fastify";
import { prisma } from "../libe/prisma";
import { config } from "./config";

/**
 * Trilha de auditoria (LGPD, art. 37). Registra quem viu ou alterou dados no painel e na administração.
 * Falha ao gravar NUNCA derruba o atendimento: o erro vai para o log da API.
 */

export const AUDIT_ACTION_LABEL: Record<string, string> = {
  LOGIN: "Entrou no painel",
  LOGIN_FALHA: "Tentativa de login sem sucesso",
  LOGIN_BLOQUEADO: "Login recusado (conta bloqueada temporariamente)",
  SENHA_ALTERADA: "Alterou a própria senha",
  OCORRENCIA_VISUALIZADA: "Abriu o detalhe da ocorrência",
  DADOS_REVELADOS: "Viu os dados do cadastro do solicitante",
  OCORRENCIA_CRIADA: "Registrou chamado por telefone",
  DESPACHO: "Despachou viaturas",
  ENCERRAMENTO: "Encerrou a ocorrência",
  REABERTURA: "Reabriu a ocorrência",
  TROTE: "Marcou ou desmarcou trote",
  DUPLICIDADE: "Marcou como duplicada",
  MARCO: "Registrou marco do atendimento",
  NOTA: "Registrou observação",
  RELATORIO_EXPORTADO: "Exportou relatório em CSV",
  USUARIO_CRIADO: "Cadastrou usuário interno",
  USUARIO_ALTERADO: "Alterou usuário interno",
  VIATURA_CRIADA: "Cadastrou viatura",
  VIATURA_ALTERADA: "Alterou viatura",
  TITULAR_DADOS_EXPORTADOS: "Exportou os dados de um titular (LGPD)",
  TITULAR_ANONIMIZADO: "Anonimizou o cadastro de um titular (LGPD)",
  EMAIL_VERIFICADO: "Confirmou o e-mail",
  CONVITE_ENVIADO: "Reenviou o convite de primeiro acesso",
  ADMIN_INICIAL_CRIADO: "Primeiro administrador criado na instalação",
  RETENCAO_APLICADA: "Aplicou a rotina de retenção de dados",
};

export const AUDIT_ACTIONS = Object.keys(AUDIT_ACTION_LABEL);

export interface AuditEntry {
  action: string;
  actorId?: number | null;
  actorName?: string | null;
  entity?: string | null;
  entityId?: number | null;
  subject?: string | null;
  details?: Prisma.InputJsonValue | null;
  ip?: string | null;
}

export async function recordAudit(entry: AuditEntry, log?: { error: (obj: unknown, msg?: string) => void }) {
  try {
    await prisma.auditLog.create({
      data: {
        action: entry.action,
        actorId: entry.actorId ?? null,
        actorName: entry.actorName?.slice(0, 100) ?? null,
        entity: entry.entity ?? null,
        entityId: entry.entityId ?? null,
        subject: entry.subject?.slice(0, 254) ?? null,
        details: entry.details ?? undefined,
        ip: entry.ip?.slice(0, 64) ?? null,
      },
    });
  } catch (error) {
    if (log) log.error({ err: error, action: entry.action }, "Falha ao gravar a auditoria");
    else console.error("Falha ao gravar a auditoria", entry.action, error);
  }
}

/** Ação registrada automaticamente para cada rota (método + caminho), quando a resposta é de sucesso. */
const ROUTE_AUDIT: Record<string, { action: string; entity?: string; dedup?: boolean }> = {
  "GET /occurrences/:id": { action: "OCORRENCIA_VISUALIZADA", entity: "Ocorrência", dedup: true },
  "POST /occurrences/:id/reveal": { action: "DADOS_REVELADOS", entity: "Ocorrência" },
  "POST /occurrences/manual": { action: "OCORRENCIA_CRIADA", entity: "Ocorrência" },
  "POST /occurrences/:id/dispatch": { action: "DESPACHO", entity: "Ocorrência" },
  "POST /occurrences/:id/finish": { action: "ENCERRAMENTO", entity: "Ocorrência" },
  "POST /occurrences/:id/reopen": { action: "REABERTURA", entity: "Ocorrência" },
  "POST /occurrences/:id/trote": { action: "TROTE", entity: "Ocorrência" },
  "POST /occurrences/:id/duplicate": { action: "DUPLICIDADE", entity: "Ocorrência" },
  "POST /incident-responses/:id/milestones": { action: "MARCO", entity: "Atendimento" },
  "POST /incident-responses/:id/notes": { action: "NOTA", entity: "Atendimento" },
  "POST /admin/users": { action: "USUARIO_CRIADO", entity: "Usuário" },
  "PATCH /admin/users/:id": { action: "USUARIO_ALTERADO", entity: "Usuário" },
  "POST /vehicles": { action: "VIATURA_CRIADA", entity: "Viatura" },
  "PATCH /vehicles/:id": { action: "VIATURA_ALTERADA", entity: "Viatura" },
  "POST /me/password": { action: "SENHA_ALTERADA", entity: "Usuário" },
  "GET /admin/users/:id/export": { action: "TITULAR_DADOS_EXPORTADOS", entity: "Usuário" },
  "POST /admin/users/:id/anonymize": { action: "TITULAR_ANONIMIZADO", entity: "Usuário" },
  "POST /admin/users/:id/invite": { action: "CONVITE_ENVIADO", entity: "Usuário" },
};

/** Campos do corpo que podem ir para a auditoria (nunca senha, texto livre de observação ou dado pessoal). */
const SAFE_BODY_FIELDS = ["reason", "vehicleIds", "type", "ofId", "value", "active", "role", "status", "natOco"];
const FIELD_NAME: Record<string, string> = { newPassword: "senha" };

function detailsFor(request: FastifyRequest): Record<string, unknown> | null {
  const body = (request.body ?? {}) as Record<string, unknown>;
  const details: Record<string, unknown> = {};
  for (const field of SAFE_BODY_FIELDS) {
    const value = body[field];
    if (value === undefined) continue;
    details[field] = typeof value === "string" ? value.slice(0, 500) : value;
  }
  // Alterações: registra QUAIS campos mudaram, não os valores (telefone, senha...)
  if (request.method === "PATCH") {
    details.fields = Object.keys(body).map((key) => FIELD_NAME[key] ?? key);
  }
  if (request.routeOptions.url === "/reports/occurrences") {
    const q = request.query as Record<string, unknown>;
    details.filters = { from: q.from ?? null, to: q.to ?? null, type: q.type ?? null, status: q.status ?? null };
    details.includePersonal = q.includePersonal === "true" || q.includePersonal === true;
  }
  return Object.keys(details).length ? details : null;
}

function idFromPayload(payload: unknown): number | null {
  if (typeof payload !== "string") return null;
  try {
    const parsed = JSON.parse(payload) as { id?: unknown };
    return typeof parsed.id === "number" ? parsed.id : null;
  } catch {
    return null;
  }
}

/**
 * Gancho `onSend`: grava a auditoria antes de a resposta sair (assim o registro existe quando o cliente
 * recebe o resultado). Só respostas de sucesso de usuários autenticados.
 */
export async function auditHook(request: FastifyRequest, reply: FastifyReply, payload: unknown) {
  if (reply.statusCode >= 400 || !request.auth) return payload;

  const route = request.routeOptions.url;
  const isCsvExport = route === "/reports/occurrences" && (request.query as { format?: string }).format === "csv";
  const rule = isCsvExport ? { action: "RELATORIO_EXPORTADO", entity: "Relatório" } : ROUTE_AUDIT[`${request.method} ${route}`];
  if (!rule) return payload;

  const params = (request.params ?? {}) as { id?: number | string };
  const entityId = params.id !== undefined ? Number(params.id) : idFromPayload(payload);

  if ("dedup" in rule && rule.dedup) {
    const since = new Date(Date.now() - config.auditViewDedupMinutes * 60_000);
    const recent = await prisma.auditLog
      .findFirst({
        where: { action: rule.action, actorId: request.auth.id, entityId, createdAt: { gte: since } },
        select: { id: true },
      })
      .catch(() => null);
    if (recent) return payload;
  }

  await recordAudit(
    {
      action: rule.action,
      actorId: request.auth.id,
      actorName: request.auth.name,
      entity: rule.entity ?? null,
      entityId: Number.isFinite(entityId) ? entityId : null,
      details: detailsFor(request) as Prisma.InputJsonValue | null,
      ip: request.ip,
    },
    request.log,
  );
  return payload;
}
