import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../http/app";
import { applyRetention } from "../http/retention";
import { prisma } from "../libe/prisma";
import { PASSWORD, actor, createUser, createVehicle, occurrenceBody, resetDb } from "./helpers";

let app: FastifyInstance;

beforeAll(async () => {
  app = await buildApp();
});
afterAll(async () => {
  await app.close();
  await prisma.$disconnect();
});
beforeEach(resetDb);

type Headers = { authorization: string };
const call = (method: "GET" | "POST" | "PATCH", url: string, headers: Headers, payload?: object) =>
  app.inject({ method, url, headers, payload });

async function newOccurrence(headers: Headers, overrides: Record<string, unknown> = {}) {
  const res = await call("POST", "/create-occurrence", headers, occurrenceBody(overrides));
  expect(res.statusCode).toBe(201);
  return res.json().id as number;
}

const loginAdmin = (email: string, password = PASSWORD) =>
  app.inject({ method: "POST", url: "/login-admin", payload: { email, password } });

describe("auditoria", () => {
  it("registra login, visualização (sem repetir), despacho e exportação; só o administrador consulta", async () => {
    const admin = await actor(app, "ADMIN");
    const staff = await actor(app, "ATENDENTE");
    const citizen = await actor(app, "CIDADAO");
    const vehicle = await createVehicle(admin.user.id);
    const id = await newOccurrence(citizen.headers);

    expect((await call("GET", `/occurrences/${id}`, staff.headers)).statusCode).toBe(200);
    expect((await call("GET", `/occurrences/${id}`, staff.headers)).statusCode).toBe(200);
    const dispatched = await call("POST", `/occurrences/${id}/dispatch`, staff.headers, { vehicleIds: [vehicle.id] });
    expect(dispatched.statusCode).toBe(201);
    expect((await call("GET", "/reports/occurrences?format=csv", staff.headers)).statusCode).toBe(200);

    const logs = await prisma.auditLog.findMany({ orderBy: { id: "asc" } });
    const actions = logs.map((l) => l.action);
    expect(actions.filter((a) => a === "LOGIN")).toHaveLength(2);
    expect(actions.filter((a) => a === "OCORRENCIA_VISUALIZADA")).toHaveLength(1);
    const dispatch = logs.find((l) => l.action === "DESPACHO");
    expect(dispatch).toMatchObject({ actorId: staff.user.id, entity: "Ocorrência", entityId: id });
    expect(dispatch?.details).toMatchObject({ vehicleIds: [vehicle.id] });
    expect(logs.find((l) => l.action === "RELATORIO_EXPORTADO")?.details).toMatchObject({ includePersonal: false });
    // O cidadão não é auditado como usuário do painel
    expect(logs.some((l) => l.actorId === citizen.user.id)).toBe(false);

    expect((await call("GET", "/admin/audit", staff.headers)).statusCode).toBe(403);
    const list = await call("GET", "/admin/audit?action=DESPACHO", admin.headers);
    expect(list.statusCode).toBe(200);
    expect(list.json().total).toBe(1);
    expect(list.json().items[0]).toMatchObject({ actionLabel: "Despachou viaturas", actorName: staff.user.userName });
    expect((await call("GET", "/admin/audit?action=INVENTADA", admin.headers)).statusCode).toBe(400);
  });

  it("o administrador não define senha de ninguém: só reenvia o convite, que fica auditado", async () => {
    const admin = await actor(app, "ADMIN");
    const staff = await actor(app, "ATENDENTE");
    const res = await call("PATCH", `/admin/users/${staff.user.id}`, admin.headers, { newPassword: "Nova@Senha123" });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe("SEM_ALTERACAO");
    const invite = await call("POST", `/admin/users/${staff.user.id}/invite`, admin.headers);
    expect(invite.statusCode, invite.body).toBe(200);
    const log = await prisma.auditLog.findFirstOrThrow({ where: { action: "CONVITE_ENVIADO" } });
    expect(log.entityId).toBe(staff.user.id);
  });
});

describe("login do painel", () => {
  it("bloqueia a conta depois de 5 falhas, também para e-mail inexistente, e informa o último acesso", async () => {
    const staff = await createUser({ role: "ATENDENTE" });

    const first = await loginAdmin(staff.email);
    expect(first.statusCode).toBe(200);
    expect(first.json().lastAccess).toBeNull();

    for (let i = 0; i < 2; i++) expect((await loginAdmin(staff.email, "errada")).statusCode).toBe(401);
    const second = await loginAdmin(staff.email);
    expect(second.json().lastAccess).toMatchObject({ failedAttempts: 2 });
    expect(second.json().lastAccess.at).toBeTruthy();

    for (let i = 0; i < 5; i++) expect((await loginAdmin(staff.email, "errada")).statusCode).toBe(401);
    const locked = await loginAdmin(staff.email);
    expect(locked.statusCode).toBe(429);
    expect(locked.json().code).toBe("CONTA_BLOQUEADA_TEMPORARIAMENTE");

    for (let i = 0; i < 5; i++) expect((await loginAdmin("ninguem@teste.com", "x")).statusCode).toBe(401);
    expect((await loginAdmin("ninguem@teste.com", "x")).json().code).toBe("CONTA_BLOQUEADA_TEMPORARIAMENTE");

    // Passado o bloqueio, a conta volta a entrar
    await prisma.auditLog.updateMany({
      where: { subject: staff.email },
      data: { createdAt: new Date(Date.now() - 6 * 60_000) },
    });
    expect((await loginAdmin(staff.email)).statusCode).toBe(200);
  });
});

describe("minimização dos dados do solicitante", () => {
  it("mostra CPF, e-mail e endereço só com motivo, e registra", async () => {
    const staff = await actor(app, "ATENDENTE");
    const citizen = await actor(app, "CIDADAO");
    const id = await newOccurrence(citizen.headers);

    const detail = (await call("GET", `/occurrences/${id}`, staff.headers)).json();
    expect(detail.informant.cpf).not.toBe(citizen.user.cpf);
    expect(detail.informant.phone).toBe(citizen.user.phone);

    expect((await call("POST", `/occurrences/${id}/reveal`, staff.headers, { reason: "curto" })).statusCode).toBe(400);
    const revealed = await call("POST", `/occurrences/${id}/reveal`, staff.headers, { reason: "Confirmar identidade do solicitante" });
    expect(revealed.statusCode).toBe(200);
    expect(revealed.json()).toMatchObject({ cpf: citizen.user.cpf, email: citizen.user.email });
    const log = await prisma.auditLog.findFirstOrThrow({ where: { action: "DADOS_REVELADOS" } });
    expect(log).toMatchObject({ actorId: staff.user.id, entityId: id });
    expect(log.details).toMatchObject({ reason: "Confirmar identidade do solicitante" });

    expect((await call("POST", `/occurrences/${id}/reveal`, citizen.headers, { reason: "Confirmar identidade" })).statusCode).toBe(403);
  });

  it("CSV só leva o nome do solicitante quando pedido", async () => {
    const staff = await actor(app, "ATENDENTE");
    const citizen = await actor(app, "CIDADAO");
    await newOccurrence(citizen.headers);

    const plain = await call("GET", "/reports/occurrences?format=csv", staff.headers);
    expect(plain.body).not.toContain("Solicitante");
    expect(plain.body).not.toContain(citizen.user.userName);
    const full = await call("GET", "/reports/occurrences?format=csv&includePersonal=true", staff.headers);
    expect(full.body).toContain(citizen.user.userName);

    const json = (await call("GET", "/reports/occurrences", staff.headers)).json();
    expect(json.items[0].informant).toBeUndefined();
    expect(json.summary.byDistrict[0]).toMatchObject({ key: "Jardim Primavera", total: 1 });
  });
});

describe("direitos do titular", () => {
  it("exporta os dados e anonimiza o cadastro do cidadão, mantendo as ocorrências", async () => {
    const admin = await actor(app, "ADMIN");
    const staff = await actor(app, "ATENDENTE");
    const citizen = await actor(app, "CIDADAO");
    const id = await newOccurrence(citizen.headers);

    expect((await call("GET", `/admin/users/${citizen.user.id}/export`, staff.headers)).statusCode).toBe(403);
    const exported = await call("GET", `/admin/users/${citizen.user.id}/export`, admin.headers);
    expect(exported.statusCode).toBe(200);
    expect(exported.json().titular).toMatchObject({ cpf: citizen.user.cpf, email: citizen.user.email });
    expect(exported.json().ocorrencias.map((o: { numero: number }) => o.numero)).toEqual([id]);

    expect((await call("POST", `/admin/users/${staff.user.id}/anonymize`, admin.headers, { reason: "Pedido do titular por e-mail" })).json().code).toBe("USUARIO_INTERNO");
    const anon = await call("POST", `/admin/users/${citizen.user.id}/anonymize`, admin.headers, { reason: "Pedido do titular por e-mail" });
    expect(anon.statusCode).toBe(200);
    expect(anon.json()).toMatchObject({ name: "Titular anonimizado", active: false });
    expect(anon.json().anonymizedAt).toBeTruthy();

    const stored = await prisma.user.findUniqueOrThrow({ where: { id: citizen.user.id } });
    expect(stored.cpf).not.toBe(citizen.user.cpf);
    expect(stored.email).not.toBe(citizen.user.email);
    expect(await prisma.occurrence.count({ where: { userId: citizen.user.id } })).toBe(1);

    // A sessão antiga deixa de valer e a pessoa não entra mais
    expect((await call("GET", "/my-occurrences", citizen.headers)).statusCode).toBe(401);
    expect((await call("POST", `/admin/users/${citizen.user.id}/anonymize`, admin.headers, { reason: "Pedido do titular por e-mail" })).json().code).toBe("JA_ANONIMIZADO");
    expect(await prisma.auditLog.count({ where: { action: { in: ["TITULAR_DADOS_EXPORTADOS", "TITULAR_ANONIMIZADO"] } } })).toBe(2);
  });

  it("lista de cidadãos mostra o aceite dos termos", async () => {
    const admin = await actor(app, "ADMIN");
    const citizen = await createUser();
    await prisma.user.update({ where: { id: citizen.id }, data: { acceptedTermsAt: new Date() } });
    const res = await call("GET", "/admin/users?kind=citizen", admin.headers);
    expect(res.json().items[0].acceptedTermsAt).toBeTruthy();
  });
});

describe("retenção", () => {
  it("simula e depois anonimiza quem ligou em chamados antigos encerrados", async () => {
    const staff = await actor(app, "ATENDENTE");
    const base = { userId: staff.user.id, natOco: "Incêndio", description: "x", hasVictim: false, source: "MANUAL" as const };
    const old = await prisma.occurrence.create({
      data: { ...base, callerName: "Maria Souza", callerPhone: "66999990000", statusOccurrence: "FINALIZADO", closedAt: new Date("2019-01-01") },
    });
    const recent = await prisma.occurrence.create({
      data: { ...base, callerName: "João Lima", callerPhone: "66999990001", statusOccurrence: "FINALIZADO", closedAt: new Date() },
    });

    expect(await applyRetention({ apply: false, months: 0 })).toMatchObject({ skipped: true });
    expect(await applyRetention({ apply: false, months: 60 })).toMatchObject({ callers: 1, applied: false });
    expect((await prisma.occurrence.findUniqueOrThrow({ where: { id: old.id } })).callerName).toBe("Maria Souza");

    await applyRetention({ apply: true, months: 60 });
    expect(await prisma.occurrence.findUniqueOrThrow({ where: { id: old.id } })).toMatchObject({ callerName: "Anonimizado", callerPhone: null });
    expect((await prisma.occurrence.findUniqueOrThrow({ where: { id: recent.id } })).callerName).toBe("João Lima");
    expect(await prisma.auditLog.count({ where: { action: "RETENCAO_APLICADA" } })).toBe(1);
  });
});

describe("indicadores", () => {
  it("calcula totais, tempos, picos, bairros, viaturas e a comparação com o período anterior", async () => {
    const admin = await actor(app, "ADMIN");
    const staff = await actor(app, "ATENDENTE");
    const citizen = await actor(app, "CIDADAO");
    const vehicle = await createVehicle(admin.user.id);

    const a = await newOccurrence(citizen.headers);
    await newOccurrence(citizen.headers, { natOco: "Afogamento", addressBairro: "Centro", geoLat: -15.6, geoLong: -55.3, hasVictim: true, victimsQuantity: 2, conditionVictim: "Ferida (Leve)" });
    const trote = await newOccurrence(citizen.headers, { natOco: "Afogamento", geoLat: -15.7, geoLong: -55.4 });
    await call("POST", `/occurrences/${trote}/trote`, staff.headers, { value: true, reason: "Ligação falsa" });

    // Atendimento de 10 minutos até a chegada
    const created = await prisma.occurrence.findUniqueOrThrow({ where: { id: a } });
    await call("POST", `/occurrences/${a}/dispatch`, staff.headers, { vehicleIds: [vehicle.id] });
    await prisma.incidentResponse.updateMany({
      where: { occurrenceId: a },
      data: { dateArrivalOccurrence: new Date(created.createdAt.getTime() + 600_000) },
    });

    // Uma ocorrência no período anterior
    const before = new Date(Date.now() - 40 * 24 * 3600_000);
    await prisma.occurrence.create({ data: { userId: citizen.user.id, natOco: "Incêndio", description: "x", hasVictim: false, createdAt: before } });

    expect((await call("GET", "/reports/insights", citizen.headers)).statusCode).toBe(403);
    const res = await call("GET", "/reports/insights", staff.headers);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.current).toMatchObject({ total: 3, trotes: 1, withVictims: 1, victims: 2, medianResponseSeconds: 600, withinTargetPercent: 100 });
    expect(body.previous.total).toBe(1);
    expect(body.daily.length).toBeGreaterThanOrEqual(30);
    expect(body.daily.reduce((sum: number, d: { total: number }) => sum + d.total, 0)).toBe(3);
    expect(body.heatmap.flat().reduce((s: number, n: number) => s + n, 0)).toBe(2);
    expect(body.peak.total).toBeGreaterThanOrEqual(1);
    expect(body.districts.map((d: { key: string }) => d.key).sort()).toEqual(["Centro", "Jardim Primavera"]);
    expect(body.vehicles[0]).toMatchObject({ id: vehicle.id, dispatches: 1 });
    expect(body.sources).toEqual({ app: 2, manual: 0 });

    expect((await call("GET", "/reports/insights?from=2020-01-01&to=2026-01-01", staff.headers)).json().code).toBe("PERIODO_LONGO_DEMAIS");
    expect((await call("GET", "/reports/insights?from=2026-02-01&to=2026-01-01", staff.headers)).json().code).toBe("PERIODO_INVALIDO");
  });
});
