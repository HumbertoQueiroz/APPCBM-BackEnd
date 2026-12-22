import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../http/app";
import { prisma } from "../libe/prisma";
import { actor, createVehicle, occurrenceBody, resetDb, validCpf, markEmailVerified } from "./helpers";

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

describe("viaturas (UC10)", () => {
  const body = (overrides: Record<string, unknown> = {}) => ({
    placa: "abc-1d23",
    prefix: "abt-01",
    type: "Auto Bomba Tanque",
    model: "Atego",
    ...overrides,
  });

  it("só o administrador cadastra; o atendente apenas consulta", async () => {
    const admin = await actor(app, "ADMIN");
    const staff = await actor(app, "ATENDENTE");
    const citizen = await actor(app, "CIDADAO");

    expect((await call("POST", "/vehicles", citizen.headers, body())).statusCode).toBe(403);
    expect((await call("POST", "/vehicles", staff.headers, body())).statusCode).toBe(403);

    const created = await call("POST", "/vehicles", admin.headers, body());
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ placa: "ABC1D23", prefix: "ABT-01", status: "DISPONIVEL", active: true });

    const list = await call("GET", "/vehicles", staff.headers);
    expect(list.statusCode).toBe(200);
    expect(list.json().items).toHaveLength(1);
    expect((await call("GET", "/vehicles", citizen.headers)).statusCode).toBe(403);
  });

  it("recusa placa e prefixo duplicados e placa inválida", async () => {
    const admin = await actor(app, "ADMIN");
    await call("POST", "/vehicles", admin.headers, body());

    const samePlate = await call("POST", "/vehicles", admin.headers, body({ prefix: "ABT-02" }));
    expect(samePlate.statusCode).toBe(409);
    expect(samePlate.json().code).toBe("PLACA_DUPLICADA");

    const samePrefix = await call("POST", "/vehicles", admin.headers, body({ placa: "XYZ9K88" }));
    expect(samePrefix.statusCode).toBe(409);
    expect(samePrefix.json().code).toBe("PREFIXO_DUPLICADO");

    expect((await call("POST", "/vehicles", admin.headers, body({ placa: "AB12" }))).statusCode).toBe(400);
  });

  it("altera, coloca em manutenção e inativa, mas não mexe em viatura em atendimento (RN01)", async () => {
    const admin = await actor(app, "ADMIN");
    const staff = await actor(app, "ATENDENTE");
    const citizen = await actor(app, "CIDADAO");
    const vehicle = await createVehicle(admin.user.id);

    const edited = await call("PATCH", `/vehicles/${vehicle.id}`, admin.headers, { model: "Novo modelo", status: "MANUTENCAO" });
    expect(edited.json()).toMatchObject({ model: "Novo modelo", status: "MANUTENCAO" });

    // Viatura em manutenção não pode ser despachada
    const id = (await call("POST", "/create-occurrence", citizen.headers, occurrenceBody())).json().id;
    const blocked = await call("POST", `/occurrences/${id}/dispatch`, staff.headers, { vehicleIds: [vehicle.id] });
    expect(blocked.statusCode).toBe(409);

    await call("PATCH", `/vehicles/${vehicle.id}`, admin.headers, { status: "DISPONIVEL" });
    await call("POST", `/occurrences/${id}/dispatch`, staff.headers, { vehicleIds: [vehicle.id] });

    const busy = await call("PATCH", `/vehicles/${vehicle.id}`, admin.headers, { active: false });
    expect(busy.statusCode).toBe(409);
    expect(busy.json().code).toBe("VIATURA_EM_ATENDIMENTO");

    await call("POST", `/occurrences/${id}/finish`, staff.headers, { description: "ok" });
    const off = await call("PATCH", `/vehicles/${vehicle.id}`, admin.headers, { active: false });
    expect(off.json().active).toBe(false);
    expect((await call("GET", "/vehicles", staff.headers)).json().items).toHaveLength(0);
    expect((await call("GET", "/vehicles?active=all", staff.headers)).json().items).toHaveLength(1);
  });
});

describe("usuários internos (UC11)", () => {
  const body = (overrides: Record<string, unknown> = {}) => ({
    userName: "Henrique Duarte Silva",
    cpf: validCpf(901),
    phone: "(66) 99777-1000",
    email: "henrique@cbm.mt.gov.br",
    password: "Senha@123",
    addressStreet: "Rua do Quartel",
    addressNumber: "10",
    addressDistrict: "Centro",
    addressCity: "Campo Verde",
    addressState: "MT",
    addressCEP: "78840-000",
    matricula: "123456",
    position: "Sargento",
    role: "ATENDENTE",
    ...overrides,
  });

  it("cria atendente e administrador, com a matrícula única e quem criou", async () => {
    const admin = await actor(app, "ADMIN");
    const created = await call("POST", "/admin/users", admin.headers, body());
    expect(created.statusCode, created.body).toBe(201);
    expect(created.json()).toMatchObject({ role: "ATENDENTE", matricula: "123456", createdBy: admin.user.userName });

    const sameRegistration = await call("POST", "/admin/users", admin.headers, body({ cpf: validCpf(902), email: "outro@cbm.mt.gov.br", phone: "66977771001" }));
    expect(sameRegistration.statusCode).toBe(409);
    expect(sameRegistration.json().code).toBe("MATRICULA_DUPLICADA");

    // O novo atendente entra no painel, mas não administra
    // Antes de confirmar o e-mail, o primeiro acesso pede o código
    const unverified = await app.inject({ method: "POST", url: "/login-admin", payload: { email: "henrique@cbm.mt.gov.br", password: "Senha@123" } });
    expect(unverified.statusCode).toBe(403);
    expect(unverified.json().code).toBe("EMAIL_NAO_VERIFICADO");
    await markEmailVerified("henrique@cbm.mt.gov.br");
    const login = await app.inject({ method: "POST", url: "/login-admin", payload: { email: "henrique@cbm.mt.gov.br", password: "Senha@123" } });
    expect(login.statusCode).toBe(200);
    expect(login.json().user.role).toBe("ATENDENTE");
  });

  it("valida senha, CPF e perfil, e só o administrador acessa", async () => {
    const admin = await actor(app, "ADMIN");
    const staff = await actor(app, "ATENDENTE");
    expect((await call("POST", "/admin/users", admin.headers, body({ password: "fraca" }))).statusCode).toBe(400);
    expect((await call("POST", "/admin/users", admin.headers, body({ cpf: "11111111111" }))).statusCode).toBe(400);
    expect((await call("POST", "/admin/users", admin.headers, body({ role: "ROOT" }))).statusCode).toBe(400);
    expect((await call("POST", "/admin/users", staff.headers, body())).statusCode).toBe(403);
  });

  it("protege o último administrador (UC11 A2)", async () => {
    const admin = await actor(app, "ADMIN");
    const demote = await call("PATCH", `/admin/users/${admin.user.id}`, admin.headers, { role: "ATENDENTE" });
    expect(demote.statusCode).toBe(409);
    expect(demote.json().code).toBe("ULTIMO_ADMIN");
    expect((await call("PATCH", `/admin/users/${admin.user.id}`, admin.headers, { active: false })).statusCode).toBe(409);

    // Com um segundo administrador, a troca é permitida
    const second = await actor(app, "ADMIN");
    expect((await call("PATCH", `/admin/users/${second.user.id}`, admin.headers, { role: "ATENDENTE" })).statusCode).toBe(200);
  });

  it("lista, desativa e reativa usuários; o desativado não entra mais", async () => {
    const admin = await actor(app, "ADMIN");
    const staff = await actor(app, "ATENDENTE");
    await actor(app, "CIDADAO");

    const internal = await call("GET", "/admin/users", admin.headers);
    expect(internal.json().total).toBe(2);
    expect(internal.json().items[0].cpf).toMatch(/^\*\*\*\./);
    const citizens = await call("GET", "/admin/users?kind=citizen", admin.headers);
    expect(citizens.json().total).toBe(1);

    await call("PATCH", `/admin/users/${staff.user.id}`, admin.headers, { active: false });
    const blocked = await app.inject({ method: "POST", url: "/login-admin", payload: { email: staff.user.email, password: "Senha@123" } });
    expect(blocked.statusCode).toBe(401);
    await call("PATCH", `/admin/users/${staff.user.id}`, admin.headers, { active: true });
    const back = await app.inject({ method: "POST", url: "/login-admin", payload: { email: staff.user.email, password: "Senha@123" } });
    expect(back.statusCode).toBe(200);
  });
});

describe("relatórios (UC09)", () => {
  it("filtra por período, tipo e status e resume os tempos", async () => {
    const admin = await actor(app, "ADMIN");
    const citizen = await actor(app, "CIDADAO");
    const other = await actor(app, "CIDADAO");
    const vehicle = await createVehicle(admin.user.id);

    const fire = (await call("POST", "/create-occurrence", citizen.headers, occurrenceBody())).json().id as number;
    await call("POST", "/create-occurrence", other.headers, occurrenceBody({ natOco: "Afogamento", geoLat: -15.9, geoLong: -55.9 }));
    await prisma.occurrence.update({ where: { id: fire }, data: { createdAt: new Date(Date.now() - 12 * 60_000) } });
    const dispatch = await call("POST", `/occurrences/${fire}/dispatch`, admin.headers, { vehicleIds: [vehicle.id] });
    await call("POST", `/incident-responses/${dispatch.json().responses[0].id}/milestones`, admin.headers, { type: "CHEGADA_LOCAL" });
    await call("POST", `/occurrences/${fire}/finish`, admin.headers, { description: "Concluído" });

    const all = (await call("GET", "/reports/occurrences", admin.headers)).json();
    expect(all.summary.total).toBe(2);
    expect(all.summary.byType.map((t: { key: string }) => t.key).sort()).toEqual(["Afogamento", "Incêndio"]);
    expect(all.summary.avgResponseSeconds).toBeGreaterThanOrEqual(700);

    const onlyFire = (await call("GET", "/reports/occurrences?type=Inc%C3%AAndio&status=FINALIZADO", admin.headers)).json();
    expect(onlyFire.summary.total).toBe(1);
    expect(onlyFire.items[0]).toMatchObject({ id: fire, statusLabel: "Encerrada", vehicles: [vehicle.prefix] });

    const empty = (await call("GET", "/reports/occurrences?from=2020-01-01&to=2020-01-31", admin.headers)).json();
    expect(empty.summary.total).toBe(0);
  });

  it("recusa período invertido e exporta CSV protegido contra injeção de fórmulas", async () => {
    const admin = await actor(app, "ADMIN");
    const citizen = await actor(app, "CIDADAO");
    const bad = await call("GET", "/reports/occurrences?from=2026-12-01&to=2026-11-01", admin.headers);
    expect(bad.statusCode).toBe(400);
    expect(bad.json().code).toBe("PERIODO_INVALIDO");

    await call("POST", "/create-occurrence", citizen.headers, occurrenceBody({ addressLog: "=HYPERLINK(\"http://x\")", addressNum: undefined }));
    const csv = await call("GET", "/reports/occurrences?format=csv", admin.headers);
    expect(csv.headers["content-type"]).toMatch(/text\/csv/);
    expect(csv.body.startsWith("﻿Número;Data;Tipo")).toBe(true);
    expect(csv.body).toContain("'=HYPERLINK");
    expect(csv.body).not.toMatch(/;=HYPERLINK/);
  });

  it("o cidadão não acessa relatórios", async () => {
    const citizen = await actor(app, "CIDADAO");
    expect((await call("GET", "/reports/occurrences", citizen.headers)).statusCode).toBe(403);
  });
});
