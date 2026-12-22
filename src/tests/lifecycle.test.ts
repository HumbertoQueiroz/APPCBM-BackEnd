import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../http/app";
import { prisma } from "../libe/prisma";
import { PASSWORD, actor, createVehicle, occurrenceBody, resetDb } from "./helpers";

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
const codes = (results: { statusCode: number }[]) => results.map((r) => r.statusCode).sort((a, b) => a - b);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let counter = 0;
/** Ocorrência aberta num lugar só dela (para não cair na regra de possível duplicidade). */
async function makeOccurrence(userId: number, overrides: Record<string, unknown> = {}) {
  counter += 1;
  return prisma.occurrence.create({
    data: {
      userId,
      natOco: "Incêndio",
      description: `ocorrência ${counter}`,
      hasVictim: false,
      geoLat: -15 - counter * 0.05,
      geoLong: -55,
      addressLog: `Rua ${counter}`,
      ...overrides,
    },
  });
}

async function setup() {
  const citizen = await actor(app, "CIDADAO");
  const staff = await actor(app, "ATENDENTE");
  const admin = await actor(app, "ADMIN");
  return { citizen, staff, admin };
}

/** Ocorrência despachada com uma viatura (sai com a viatura em atendimento). */
async function dispatched() {
  const ctx = await setup();
  const occurrence = await makeOccurrence(ctx.citizen.user.id);
  const vehicle = await createVehicle(ctx.admin.user.id);
  const res = await call("POST", `/occurrences/${occurrence.id}/dispatch`, ctx.staff.headers, { vehicleIds: [vehicle.id] });
  expect(res.statusCode, res.body).toBe(201);
  return { ...ctx, id: occurrence.id, vehicle, responseId: res.json().responses[0].id as number };
}

const history = async (occurrenceId: number) =>
  (
    await prisma.status.findMany({
      where: { incidenteResponse: { occurrenceId } },
      orderBy: { id: "asc" },
    })
  ).map((s) => ({ type: s.statusIncidentResponse, description: s.description ?? "" }));

describe("duplicada cruzada e original inválida (C-01)", () => {
  it("A duplicada de B e B duplicada de A ao mesmo tempo: só uma vira duplicada", async () => {
    const { citizen, staff, admin } = await setup();
    for (let round = 0; round < 4; round += 1) {
      const a = await makeOccurrence(citizen.user.id);
      const b = await makeOccurrence(citizen.user.id);
      const results = await Promise.all([
        call("POST", `/occurrences/${a.id}/duplicate`, staff.headers, { ofId: b.id }),
        call("POST", `/occurrences/${b.id}/duplicate`, admin.headers, { ofId: a.id }),
      ]);
      expect(codes(results), `rodada ${round}`).toEqual([200, 409]);
      const states = await prisma.occurrence.findMany({ where: { id: { in: [a.id, b.id] } } });
      expect(states.filter((o) => o.statusOccurrence === "DUPLICADA")).toHaveLength(1);
      expect(states.filter((o) => o.statusOccurrence === "REGISTRADO")).toHaveLength(1);
    }
  });

  it("com as duas linhas travadas por outra transação, as requisições cruzadas entram uma de cada vez", async () => {
    const { citizen, staff, admin } = await setup();
    const a = await makeOccurrence(citizen.user.id);
    const b = await makeOccurrence(citizen.user.id);

    let release: () => void = () => {};
    const holder = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM "Occurrence" WHERE id IN (${a.id}, ${b.id}) FOR UPDATE`;
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      },
      { timeout: 20000 },
    );
    await sleep(200);
    const pending = [
      call("POST", `/occurrences/${a.id}/duplicate`, staff.headers, { ofId: b.id }),
      call("POST", `/occurrences/${b.id}/duplicate`, admin.headers, { ofId: a.id }),
    ];
    await sleep(300);
    release();
    await holder;

    const results = await Promise.all(pending);
    expect(codes(results)).toEqual([200, 409]);
    const loser = results.find((r) => r.statusCode === 409);
    expect(loser?.json().code).toBe("ORIGINAL_INVALIDA");
  });

  it("recusa original encerrada, cancelada, trote ou já duplicada; aceita a original em atendimento", async () => {
    const { citizen, staff } = await setup();
    const target = (await makeOccurrence(citizen.user.id)).id;
    const markAs = (original: number) => call("POST", `/occurrences/${target}/duplicate`, staff.headers, { ofId: original });

    const cancelled = await makeOccurrence(citizen.user.id, { statusOccurrence: "CANCELADA" });
    const finished = await makeOccurrence(citizen.user.id, { statusOccurrence: "FINALIZADO" });
    const trote = await makeOccurrence(citizen.user.id, { statusOccurrence: "FINALIZADO", isTrote: true });
    const duplicated = await makeOccurrence(citizen.user.id, { statusOccurrence: "DUPLICADA" });
    for (const original of [cancelled, finished, trote, duplicated]) {
      const res = await markAs(original.id);
      expect(res.statusCode, `original ${original.statusOccurrence}`).toBe(409);
      expect(res.json().code).toBe("ORIGINAL_INVALIDA");
    }
    expect((await prisma.occurrence.findUniqueOrThrow({ where: { id: target } })).statusOccurrence).toBe("REGISTRADO");

    const inService = await makeOccurrence(citizen.user.id, { statusOccurrence: "ATENDENDO" });
    const ok = await markAs(inService.id);
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json()).toMatchObject({ statusOccurrence: "DUPLICADA", duplicateOfId: inService.id });
  });

  it("não marca uma ocorrência como duplicada dela mesma e não cria ciclo", async () => {
    const { citizen, staff } = await setup();
    const a = await makeOccurrence(citizen.user.id);
    const b = await makeOccurrence(citizen.user.id);
    expect((await call("POST", `/occurrences/${a.id}/duplicate`, staff.headers, { ofId: a.id })).statusCode).toBe(400);
    expect((await call("POST", `/occurrences/${a.id}/duplicate`, staff.headers, { ofId: b.id })).statusCode).toBe(200);
    // B não pode virar duplicata de A, que já é duplicata dela
    const cycle = await call("POST", `/occurrences/${b.id}/duplicate`, staff.headers, { ofId: a.id });
    expect(cycle.statusCode).toBe(409);
  });
});

describe("senha redefinida pelo administrador (C-02)", () => {
  it("derruba as sessões abertas antes da redefinição e a nova senha entra", async () => {
    const admin = await actor(app, "ADMIN");
    const staff = await actor(app, "ATENDENTE");
    const oldToken = app.jwt.sign({ sub: String(staff.user.id), iat: Math.floor(Date.now() / 1000) - 60 } as never);
    const me = (token: string) => app.inject({ method: "GET", url: "/me", headers: { authorization: `Bearer ${token}` } });
    expect((await me(oldToken)).statusCode).toBe(200);

    const reset = await call("PATCH", `/admin/users/${staff.user.id}`, admin.headers, { newPassword: "Nova@12345" });
    expect(reset.statusCode, reset.body).toBe(200);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: staff.user.id } })).passwordChangedAt).not.toBeNull();

    expect((await me(oldToken)).statusCode).toBe(401);
    expect((await me(staff.headers.authorization.replace("Bearer ", ""))).statusCode).toBe(200);
    const login = await app.inject({ method: "POST", url: "/login-admin", payload: { email: staff.user.email, password: "Nova@12345" } });
    expect(login.statusCode).toBe(200);
    expect((await me(login.json().token)).statusCode).toBe(200);
    expect(
      (await app.inject({ method: "POST", url: "/login-admin", payload: { email: staff.user.email, password: PASSWORD } })).statusCode,
    ).toBe(401);
  });
});

describe("último administrador (C-03)", () => {
  const activeAdmins = () => prisma.master.count({ where: { createdNewUser: true, user: { active: true } } });

  it("dois administradores se rebaixando ao mesmo tempo: sobra pelo menos um", async () => {
    const first = await actor(app, "ADMIN");
    const second = await actor(app, "ADMIN");
    const results = await Promise.all([
      call("PATCH", `/admin/users/${second.user.id}`, first.headers, { role: "ATENDENTE" }),
      call("PATCH", `/admin/users/${first.user.id}`, second.headers, { role: "ATENDENTE" }),
    ]);
    expect(results.filter((r) => r.statusCode === 200).length).toBeLessThanOrEqual(1);
    expect(await activeAdmins()).toBeGreaterThanOrEqual(1);
  });

  it("mudar perfil ou ativação espera o bloqueio dos administradores; as demais edições não esperam", async () => {
    const first = await actor(app, "ADMIN");
    const second = await actor(app, "ADMIN");

    let release: () => void = () => {};
    const holder = prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(2::int, 0::int)`;
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      },
      { timeout: 20000 },
    );
    await sleep(200);

    const waiting = call("PATCH", `/admin/users/${second.user.id}`, first.headers, { role: "ATENDENTE" });
    const state = await Promise.race([waiting.then(() => "terminou"), sleep(600).then(() => "esperando")]);
    expect(state).toBe("esperando");
    // Editar o cargo não mexe nos administradores: segue sem esperar
    expect((await call("PATCH", `/admin/users/${first.user.id}`, first.headers, { position: "Major" })).statusCode).toBe(200);

    release();
    await holder;
    expect((await waiting).statusCode).toBe(200);
    expect(await activeAdmins()).toBe(1);
  });

  it("com as duas requisições já na fila do bloqueio, a segunda recebe 409 ULTIMO_ADMIN", async () => {
    const first = await actor(app, "ADMIN");
    const second = await actor(app, "ADMIN");

    let release: () => void = () => {};
    const holder = prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(2::int, 0::int)`;
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      },
      { timeout: 20000 },
    );
    await sleep(200);
    const pending = [
      call("PATCH", `/admin/users/${second.user.id}`, first.headers, { role: "ATENDENTE" }),
      call("PATCH", `/admin/users/${first.user.id}`, second.headers, { active: false }),
    ];
    await sleep(300);
    release();
    await holder;

    const results = await Promise.all(pending);
    expect(codes(results)).toEqual([200, 409]);
    expect(results.find((r) => r.statusCode === 409)?.json().code).toBe("ULTIMO_ADMIN");
    expect(await activeAdmins()).toBe(1);
  });
});

describe("reabrir sem atendimento (C-04)", () => {
  it("trote antes do despacho: reabrir volta para aberta, guarda o motivo e a ocorrência pode ser despachada", async () => {
    const { citizen, staff, admin } = await setup();
    const id = (await makeOccurrence(citizen.user.id)).id;
    const vehicle = await createVehicle(admin.user.id);

    expect((await call("POST", `/occurrences/${id}/trote`, staff.headers, { value: true, reason: "Ligação de trote" })).statusCode).toBe(200);
    const reopened = await call("POST", `/occurrences/${id}/reopen`, staff.headers, { reason: "Era uma emergência de verdade" });
    expect(reopened.statusCode, reopened.body).toBe(200);
    expect(reopened.json()).toMatchObject({
      statusOccurrence: "REGISTRADO",
      isTrote: false,
      closedAt: null,
      closeReason: "Reaberta: Era uma emergência de verdade",
    });
    expect(reopened.json().responses).toHaveLength(0);

    // Aparece na fila de abertas e pode ser despachada; o motivo da reabertura vai para o histórico
    const open = await call("GET", "/occurrences", staff.headers);
    expect(open.json().items.map((i: { id: number }) => i.id)).toContain(id);
    const dispatch = await call("POST", `/occurrences/${id}/dispatch`, staff.headers, { vehicleIds: [vehicle.id] });
    expect(dispatch.statusCode, dispatch.body).toBe(201);
    expect(dispatch.json().closeReason).toBeNull();
    const [start] = await history(id);
    expect(start.type).toBe("INICIO");
    expect(start.description).toContain("Reaberta: Era uma emergência de verdade");

    // E a descrição final nunca se perde
    const done = await call("POST", `/occurrences/${id}/finish`, staff.headers, { description: "DESCRICAO FINAL" });
    expect(done.statusCode).toBe(200);
    expect((await history(id)).at(-1)).toEqual({ type: "FINALIZACAO", description: "DESCRICAO FINAL" });
  });

  it("encerrar uma ocorrência sem atendimento é recusado em vez de descartar a descrição final", async () => {
    const { citizen, staff } = await setup();
    // Estado que a reabertura antiga deixava: "em atendimento" e nenhum atendimento
    const id = (await makeOccurrence(citizen.user.id, { statusOccurrence: "ATENDENDO" })).id;
    const res = await call("POST", `/occurrences/${id}/finish`, staff.headers, { description: "DESCRICAO FINAL" });
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe("SEM_ATENDIMENTO");
    // Nada mudou: segue "em atendimento", sem encerramento gravado
    const saved = await prisma.occurrence.findUniqueOrThrow({ where: { id } });
    expect(saved).toMatchObject({ statusOccurrence: "ATENDENDO", closedAt: null, finishedIn: false });
  });

  it("uma ocorrência 'em atendimento' sem atendimento (resquício da reabertura antiga) ainda pode ser despachada", async () => {
    const { citizen, staff, admin } = await setup();
    const id = (await makeOccurrence(citizen.user.id, { statusOccurrence: "ATENDENDO" })).id;
    const vehicle = await createVehicle(admin.user.id);
    const res = await call("POST", `/occurrences/${id}/dispatch`, staff.headers, { vehicleIds: [vehicle.id] });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json().responses).toHaveLength(1);
    // Já despachada de verdade: não despacha de novo
    expect((await call("POST", `/occurrences/${id}/dispatch`, staff.headers, {})).statusCode).toBe(409);
  });

  it("com atendimento, reabrir volta para em atendimento e registra o motivo no histórico", async () => {
    const { staff, id } = await dispatched();
    await call("POST", `/occurrences/${id}/finish`, staff.headers, { description: "Controlado" });
    const reopened = await call("POST", `/occurrences/${id}/reopen`, staff.headers, { reason: "Reignição" });
    expect(reopened.json()).toMatchObject({ statusOccurrence: "ATENDENDO", closeReason: null });
    expect((await history(id)).at(-1)).toEqual({ type: "REABERTURA", description: "OCORRÊNCIA REABERTA\nReignição" });
  });
});

describe("trote e cancelamento simultâneos (C-05)", () => {
  it("o mesmo trote enviado 3 vezes ao mesmo tempo grava um único registro no histórico", async () => {
    const { staff, id } = await dispatched();
    const send = () => call("POST", `/occurrences/${id}/trote`, staff.headers, { value: true, reason: "Trote repetido" });
    const results = await Promise.all([send(), send(), send()]);
    expect(codes(results)).toEqual([200, 409, 409]);
    expect(results.filter((r) => r.statusCode === 409).every((r) => r.json().code === "SEM_ALTERACAO")).toBe(true);
    const trotes = (await history(id)).filter((h) => h.description.startsWith("OCORRÊNCIA MARCADA COMO TROTE"));
    expect(trotes).toHaveLength(1);
  });

  it("cancelamento e trote ao mesmo tempo: uma ação vence e a cancelada nunca vira encerrada", async () => {
    const { citizen, staff, admin } = await setup();
    for (let round = 0; round < 4; round += 1) {
      const id = (await makeOccurrence(citizen.user.id)).id;
      const results = await Promise.all([
        call("POST", `/occurrences/${id}/cancel`, staff.headers, { reason: "Cancelado pelo atendente" }),
        call("POST", `/occurrences/${id}/trote`, admin.headers, { value: true, reason: "Trote do administrador" }),
      ]);
      expect(codes(results), `rodada ${round}`).toEqual([200, 409]);
      const saved = await prisma.occurrence.findUniqueOrThrow({ where: { id } });
      if (saved.statusOccurrence === "CANCELADA") {
        expect(saved.isTrote).toBe(false);
        expect(saved.closeReason).toBe("Cancelado pelo atendente");
      } else {
        expect(saved).toMatchObject({ statusOccurrence: "FINALIZADO", isTrote: true });
      }
    }
  });

  it("trote que chega com a ocorrência travada por um cancelamento não a reabre nem a encerra", async () => {
    const { citizen, admin } = await setup();
    const id = (await makeOccurrence(citizen.user.id)).id;

    // A linha fica travada por outra transação enquanto o trote chega; ela cancela e solta
    let release: () => void = () => {};
    const holder = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM "Occurrence" WHERE id = ${id} FOR UPDATE`;
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        await tx.occurrence.update({ where: { id }, data: { statusOccurrence: "CANCELADA", closedAt: new Date(), closeReason: "Cancelada" } });
      },
      { timeout: 20000 },
    );
    await sleep(200);
    const trote = call("POST", `/occurrences/${id}/trote`, admin.headers, { value: true, reason: "Trote tardio" });
    await sleep(300);
    release();
    await holder;

    // O trote só vê a ocorrência depois de solta: marca o trote sobre a cancelada, sem reabri-la nem encerrá-la
    expect((await trote).statusCode).toBe(200);
    const saved = await prisma.occurrence.findUniqueOrThrow({ where: { id } });
    expect(saved).toMatchObject({ statusOccurrence: "CANCELADA", isTrote: true, closeReason: "Cancelada" });
  });
});

describe("criação repetida (C-06)", () => {
  it("3 envios iguais e simultâneos do mesmo cidadão criam uma única ocorrência", async () => {
    const { citizen } = await setup();
    const send = () => call("POST", "/create-occurrence", citizen.headers, occurrenceBody());
    const results = await Promise.all([send(), send(), send()]);
    expect(codes(results)).toEqual([201, 409, 409]);
    expect(results.filter((r) => r.statusCode === 409).every((r) => r.json().code === "OCORRENCIA_REPETIDA")).toBe(true);
    expect(await prisma.occurrence.count()).toBe(1);
  });

  it("o mesmo vale para o chamado manual do atendente", async () => {
    const { staff } = await setup();
    const body = { callerName: "Pedro Lima", callerPhone: "(66) 99900-1122", ...occurrenceBody() };
    const send = () => call("POST", "/occurrences/manual", staff.headers, body);
    const results = await Promise.all([send(), send(), send()]);
    expect(codes(results)).toEqual([201, 409, 409]);
    expect(await prisma.occurrence.count()).toBe(1);
  });

  it("cidadãos diferentes não se bloqueiam entre si", async () => {
    const first = await actor(app, "CIDADAO");
    const second = await actor(app, "CIDADAO");
    const results = await Promise.all([
      call("POST", "/create-occurrence", first.headers, occurrenceBody({ geoLat: -15.1 })),
      call("POST", "/create-occurrence", second.headers, occurrenceBody({ geoLat: -15.9, geoLong: -55.9 })),
    ]);
    expect(codes(results)).toEqual([201, 201]);
  });
});

describe("marcos e pedido de cancelamento repetidos (C-07)", () => {
  it("o mesmo marco enviado 3 vezes ao mesmo tempo gera um único registro", async () => {
    const { staff, id, responseId } = await dispatched();
    const milestone = (type: string) => call("POST", `/incident-responses/${responseId}/milestones`, staff.headers, { type });
    expect((await milestone("CHEGADA_LOCAL")).statusCode).toBe(200);

    const results = await Promise.all([milestone("HOSPITAL"), milestone("HOSPITAL"), milestone("HOSPITAL")]);
    expect(codes(results)).toEqual([200, 409, 409]);
    expect(results.filter((r) => r.statusCode === 409).every((r) => r.json().code === "MARCO_FORA_DE_ORDEM")).toBe(true);
    expect((await history(id)).filter((h) => h.type === "HOSPITAL")).toHaveLength(1);
  });

  it("marco depois do encerramento é recusado", async () => {
    const { staff, id, responseId } = await dispatched();
    await call("POST", `/occurrences/${id}/finish`, staff.headers, { description: "Encerrada" });
    const late = await call("POST", `/incident-responses/${responseId}/milestones`, staff.headers, { type: "CHEGADA_LOCAL" });
    expect(late.statusCode).toBe(409);
    expect(late.json().code).toBe("STATUS_INVALIDO");
  });

  it("o pedido de cancelamento do cidadão enviado 3 vezes ao mesmo tempo gera um único registro", async () => {
    const { citizen, staff, admin } = await setup();
    const id = (await makeOccurrence(citizen.user.id)).id;
    const vehicle = await createVehicle(admin.user.id);
    await call("POST", `/occurrences/${id}/dispatch`, staff.headers, { vehicleIds: [vehicle.id] });

    const ask = () => call("POST", `/occurrences/${id}/cancel`, citizen.headers, { reason: "Foi alarme falso" });
    const results = await Promise.all([ask(), ask(), ask()]);
    expect(codes(results)).toEqual([200, 409, 409]);
    expect(results.filter((r) => r.statusCode === 409).every((r) => r.json().code === "PEDIDO_JA_REGISTRADO")).toBe(true);
    expect((await history(id)).filter((h) => h.type === "CANCELAMENTO")).toHaveLength(1);
  });
});

describe("desmarcar o trote reabre a ocorrência (C-08)", () => {
  it("com atendimento: volta para em atendimento, tira o motivo de trote, registra no histórico e reempenha a viatura", async () => {
    const { staff, id, vehicle } = await dispatched();
    const marked = await call("POST", `/occurrences/${id}/trote`, staff.headers, { value: true, reason: "Parecia trote" });
    expect(marked.json()).toMatchObject({ statusOccurrence: "FINALIZADO", isTrote: true, closeReason: "Trote: Parecia trote" });
    expect((await prisma.vehicle.findUniqueOrThrow({ where: { id: vehicle.id } })).status).toBe("DISPONIVEL");

    const res = await call("POST", `/occurrences/${id}/trote`, staff.headers, { value: false });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ statusOccurrence: "ATENDENDO", isTrote: false, closeReason: null, closedAt: null, finishedIn: false });

    const last = (await history(id)).at(-1);
    expect(last?.type).toBe("REABERTURA");
    expect(last?.description).toContain(`removida por ${staff.user.userName}`);
    expect((await prisma.vehicle.findUniqueOrThrow({ where: { id: vehicle.id } })).status).toBe("EM_ATENDIMENTO");

    // Volta à fila de abertas e conta como atendimento real no relatório
    const open = await call("GET", "/occurrences", staff.headers);
    expect(open.json().items.map((i: { id: number }) => i.id)).toContain(id);
    const report = (await call("GET", "/reports/occurrences", staff.headers)).json();
    expect(report.summary.trotes).toBe(0);
    expect(report.items[0]).toMatchObject({ id, isTrote: false, statusLabel: "Em atendimento", closeReason: null });
  });

  it("sem atendimento: volta para aberta e o motivo de trote some", async () => {
    const { citizen, staff } = await setup();
    const id = (await makeOccurrence(citizen.user.id)).id;
    await call("POST", `/occurrences/${id}/trote`, staff.headers, { value: true, reason: "Parecia trote" });

    const res = await call("POST", `/occurrences/${id}/trote`, staff.headers, { value: false, reason: "Foi engano meu" });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ statusOccurrence: "REGISTRADO", isTrote: false, closedAt: null });
    expect(res.json().closeReason).not.toMatch(/^Trote:/);
    expect(res.json().closeReason).toContain(staff.user.userName);
    expect(res.json().closeReason).toContain("Foi engano meu");
  });

  it("trote marcado depois de a ocorrência já estar encerrada: desmarcar só tira a marca", async () => {
    const { staff, id } = await dispatched();
    await call("POST", `/occurrences/${id}/finish`, staff.headers, { description: "Controlado" });
    await call("POST", `/occurrences/${id}/trote`, staff.headers, { value: true, reason: "Depois se viu que era trote" });

    const res = await call("POST", `/occurrences/${id}/trote`, staff.headers, { value: false });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ statusOccurrence: "FINALIZADO", isTrote: false });
    const last = (await history(id)).at(-1);
    expect(last?.type).toBe("OBSERVACAO");
    expect(last?.description).toContain("Marcação de trote removida");
  });

  it("desmarcar o que não é trote continua sendo recusado", async () => {
    const { staff, id } = await dispatched();
    const res = await call("POST", `/occurrences/${id}/trote`, staff.headers, { value: false });
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe("SEM_ALTERACAO");
  });
});

describe("viatura despachada não vira manutenção por edição concorrente (C-16)", () => {
  it("se o despacho ocupa a viatura entre a leitura e a gravação, a edição recebe 409", async () => {
    const admin = await actor(app, "ADMIN");
    const vehicle = await createVehicle(admin.user.id);

    // A viatura fica travada por outra transação (o despacho) enquanto a edição chega
    let release: () => void = () => {};
    const holder = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM "Vehicle" WHERE id = ${vehicle.id} FOR UPDATE`;
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        await tx.vehicle.update({ where: { id: vehicle.id }, data: { status: "EM_ATENDIMENTO" } });
      },
      { timeout: 20000 },
    );
    await sleep(200);
    const edit = call("PATCH", `/vehicles/${vehicle.id}`, admin.headers, { status: "MANUTENCAO" });
    await sleep(300);
    release();
    await holder;

    const res = await edit;
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json().code).toBe("VIATURA_EM_ATENDIMENTO");
    expect((await prisma.vehicle.findUniqueOrThrow({ where: { id: vehicle.id } })).status).toBe("EM_ATENDIMENTO");

    // Inativar também
    const off = await call("PATCH", `/vehicles/${vehicle.id}`, admin.headers, { active: false });
    expect(off.statusCode).toBe(409);
    expect((await prisma.vehicle.findUniqueOrThrow({ where: { id: vehicle.id } })).active).toBe(true);
  });
});
