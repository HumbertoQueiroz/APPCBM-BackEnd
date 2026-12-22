import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../http/app";
import { prisma } from "../libe/prisma";
import { actor, createVehicle, occurrenceBody, resetDb } from "./helpers";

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

async function setup() {
  const citizen = await actor(app, "CIDADAO");
  const staff = await actor(app, "ATENDENTE");
  const admin = await actor(app, "ADMIN");
  return { citizen, staff, admin };
}

async function newOccurrence(headers: Headers, overrides: Record<string, unknown> = {}) {
  const res = await call("POST", "/create-occurrence", headers, occurrenceBody(overrides));
  expect(res.statusCode, res.body).toBe(201);
  return res.json().id as number;
}

describe("registro da ocorrência (UC03)", () => {
  it("registra com status aberta, solicitante e data, e a descrição é opcional", async () => {
    const { citizen } = await setup();
    const id = await newOccurrence(citizen.headers, { description: undefined });
    const saved = await prisma.occurrence.findUniqueOrThrow({ where: { id } });
    expect(saved.statusOccurrence).toBe("REGISTRADO");
    expect(saved.userId).toBe(citizen.user.id);
    expect(saved.description).toMatch(/Sem descrição/);
  });

  it("aceita só o endereço digitado, sem GPS (RN07), e guarda o texto", async () => {
    const { citizen } = await setup();
    const id = await newOccurrence(citizen.headers, {
      geoLat: undefined,
      geoLong: undefined,
      addressLog: undefined,
      addressNum: undefined,
      addressBairro: undefined,
      addressFull: "Estrada do Rio Verde, km 12, fazenda Santa Rita",
    });
    const saved = await prisma.occurrence.findUniqueOrThrow({ where: { id } });
    expect(saved.addressFull).toBe("Estrada do Rio Verde, km 12, fazenda Santa Rita");
    expect(saved.geoLat).toBeNull();
  });

  it("rejeita ocorrência sem coordenadas e sem endereço", async () => {
    const { citizen } = await setup();
    const res = await call("POST", "/create-occurrence", citizen.headers, {
      natOco: "Incêndio",
      hasVictim: false,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe("SEM_LOCALIZACAO");
  });

  it("valida o tipo (RN05) e as vítimas (RN06)", async () => {
    const { citizen } = await setup();
    const badType = await call("POST", "/create-occurrence", citizen.headers, occurrenceBody({ natOco: "Enchente" }));
    expect(badType.statusCode).toBe(400);

    const noQuantity = await call("POST", "/create-occurrence", citizen.headers, occurrenceBody({ hasVictim: true, conditionVictim: "Fatal" }));
    expect(noQuantity.statusCode).toBe(400);
    expect(noQuantity.json().code).toBe("VITIMAS_SEM_QUANTIDADE");

    const noCondition = await call("POST", "/create-occurrence", citizen.headers, occurrenceBody({ hasVictim: true, victimsQuantity: 2 }));
    expect(noCondition.statusCode).toBe(400);

    const ok = await call("POST", "/create-occurrence", citizen.headers, occurrenceBody({ hasVictim: true, victimsQuantity: 2, conditionVictim: "Ferida (Grave)" }));
    expect(ok.statusCode).toBe(201);
  });

  it("bloqueia o toque repetido do mesmo usuário", async () => {
    const { citizen } = await setup();
    await newOccurrence(citizen.headers);
    const again = await call("POST", "/create-occurrence", citizen.headers, occurrenceBody());
    expect(again.statusCode).toBe(409);
    expect(again.json().code).toBe("OCORRENCIA_REPETIDA");
  });
});

describe("duplicidade (RN02, RF14)", () => {
  it("avisa quando outro cidadão relata o mesmo fato perto, e deixa confirmar", async () => {
    const { citizen } = await setup();
    const second = await actor(app, "CIDADAO");
    const firstId = await newOccurrence(citizen.headers);

    // ~45 m de distância, mesmo tipo
    const near = occurrenceBody({ geoLat: -15.5461, geoLong: -55.1689, addressNum: "1580" });
    const warned = await call("POST", "/create-occurrence", second.headers, near);
    expect(warned.statusCode).toBe(409);
    expect(warned.json().code).toBe("POSSIVEL_DUPLICIDADE");
    // O cidadão não vê o endereço nem o número da outra ocorrência
    expect(warned.json().similar.id).toBeUndefined();
    expect(warned.json().similar.address).toBeUndefined();

    const confirmed = await call("POST", "/create-occurrence", second.headers, { ...near, confirmDuplicate: true });
    expect(confirmed.statusCode).toBe(201);
    const saved = await prisma.occurrence.findUniqueOrThrow({ where: { id: confirmed.json().id } });
    expect(saved.possibleDuplicateOfId).toBe(firstId);
  });

  it("não avisa para tipo diferente ou local distante", async () => {
    const { citizen } = await setup();
    const second = await actor(app, "CIDADAO");
    const third = await actor(app, "CIDADAO");
    await newOccurrence(citizen.headers);
    expect((await call("POST", "/create-occurrence", second.headers, occurrenceBody({ natOco: "Acidente de Trânsito", geoLat: -15.5461 }))).statusCode).toBe(201);
    expect((await call("POST", "/create-occurrence", third.headers, occurrenceBody({ geoLat: -15.56, geoLong: -55.18 }))).statusCode).toBe(201);
  });

  it("o atendente vê os detalhes da semelhante no chamado manual e confirma a duplicidade", async () => {
    const { citizen, staff } = await setup();
    const firstId = await newOccurrence(citizen.headers);

    const manual = { callerName: "Pedro Lima", callerPhone: "(66) 99900-1122", ...occurrenceBody({ geoLat: -15.5461 }) };
    const warned = await call("POST", "/occurrences/manual", staff.headers, manual);
    expect(warned.statusCode).toBe(409);
    expect(warned.json().similar.id).toBe(firstId);

    const created = await call("POST", "/occurrences/manual", staff.headers, { ...manual, confirmDuplicate: true });
    expect(created.statusCode).toBe(201);
    const newId = created.json().id as number;
    expect(created.json().informant.name).toBe("Pedro Lima");
    expect(created.json().source).toBe("MANUAL");

    const marked = await call("POST", `/occurrences/${newId}/duplicate`, staff.headers, { ofId: firstId });
    expect(marked.statusCode).toBe(200);
    expect(marked.json().statusOccurrence).toBe("DUPLICADA");
    expect(marked.json().duplicateOfId).toBe(firstId);
  });
});

describe("lista do painel (HU10)", () => {
  it("mostra só as abertas, da mais urgente para a menos, com CPF mascarado e contadores", async () => {
    const { citizen, staff } = await setup();
    const low = await actor(app, "CIDADAO");
    const lowId = await newOccurrence(low.headers, { natOco: "Acidente de Trânsito", geoLat: -15.6, geoLong: -55.3 });
    const highId = await newOccurrence(citizen.headers, { hasVictim: true, victimsQuantity: 1, conditionVictim: "Ferida (Grave)" });
    const closedId = (await prisma.occurrence.create({ data: { userId: citizen.user.id, natOco: "Incêndio", description: "encerrada", hasVictim: false, statusOccurrence: "FINALIZADO", addressLog: "x" } })).id;

    const res = await call("GET", "/occurrences", staff.headers);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.items.map((i: { id: number }) => i.id)).toEqual([highId, lowId]);
    expect(body.items.map((i: { id: number }) => i.id)).not.toContain(closedId);
    expect(body.items[0].priority).toBe("ALTA");
    expect(body.items[0].informant.cpf).toMatch(/^\*\*\*\./);
    expect(body.counts).toMatchObject({ open: 2, registrado: 2, atendendo: 0 });

    // Minimização (LGPD): o detalhe também mascara o CPF e não traz e-mail nem endereço do cadastro
    const detail = await call("GET", `/occurrences/${highId}`, staff.headers);
    expect(detail.json().informant.cpf).toMatch(/^\*\*\*\./);
    expect(detail.json().informant.email).toBeUndefined();
    expect(detail.json().informant.hasRegistration).toBe(true);
  });

  it("filtra por tipo e busca por número, valida o período e pagina", async () => {
    const { citizen, staff } = await setup();
    const second = await actor(app, "CIDADAO");
    const a = await newOccurrence(citizen.headers);
    await newOccurrence(second.headers, { natOco: "Afogamento", geoLat: -15.7, geoLong: -55.4 });

    const byType = await call("GET", "/occurrences?type=Afogamento", staff.headers);
    expect(byType.json().items).toHaveLength(1);
    const byId = await call("GET", `/occurrences?q=${a}`, staff.headers);
    expect(byId.json().items.map((i: { id: number }) => i.id)).toEqual([a]);
    const badPeriod = await call("GET", "/occurrences?from=2026-02-01&to=2026-01-01", staff.headers);
    expect(badPeriod.statusCode).toBe(400);
    const paged = await call("GET", "/occurrences?pageSize=1&page=2", staff.headers);
    expect(paged.json().items).toHaveLength(1);
    expect(paged.json().total).toBe(2);
  });
});

describe("despacho (UC07, RN01)", () => {
  it("despacha, muda para em atendimento e ocupa a viatura", async () => {
    const { citizen, staff, admin } = await setup();
    const id = await newOccurrence(citizen.headers);
    const vehicle = await createVehicle(admin.user.id);

    const res = await call("POST", `/occurrences/${id}/dispatch`, staff.headers, { vehicleIds: [vehicle.id] });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json().statusOccurrence).toBe("ATENDENDO");
    expect(res.json().responses[0].vehicles[0].id).toBe(vehicle.id);
    expect(res.json().responses[0].attendant.id).toBe(staff.user.id);
    expect((await prisma.vehicle.findUniqueOrThrow({ where: { id: vehicle.id } })).status).toBe("EM_ATENDIMENTO");
  });

  it("não despacha duas vezes a mesma ocorrência", async () => {
    const { citizen, staff } = await setup();
    const id = await newOccurrence(citizen.headers);
    expect((await call("POST", `/occurrences/${id}/dispatch`, staff.headers, {})).statusCode).toBe(201);
    const again = await call("POST", `/occurrences/${id}/dispatch`, staff.headers, {});
    expect(again.statusCode).toBe(409);
  });

  it("dois atendentes despachando ao mesmo tempo: só um consegue e a viatura não fica presa", async () => {
    const { citizen, staff, admin } = await setup();
    const other = await actor(app, "ATENDENTE");
    const id = await newOccurrence(citizen.headers);
    const vehicle = await createVehicle(admin.user.id);

    const results = await Promise.all([
      call("POST", `/occurrences/${id}/dispatch`, staff.headers, { vehicleIds: [vehicle.id] }),
      call("POST", `/occurrences/${id}/dispatch`, other.headers, { vehicleIds: [vehicle.id] }),
    ]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([201, 409]);
    expect(await prisma.incidentResponse.count({ where: { occurrenceId: id } })).toBe(1);
  });

  it("bloqueia viatura ocupada ou inativa e desfaz tudo (a ocorrência continua aberta)", async () => {
    const { citizen, staff, admin } = await setup();
    const second = await actor(app, "CIDADAO");
    const first = await newOccurrence(citizen.headers);
    const other = await newOccurrence(second.headers, { geoLat: -15.9, geoLong: -55.9 });
    const vehicle = await createVehicle(admin.user.id);
    const free = await createVehicle(admin.user.id);
    const inactive = await createVehicle(admin.user.id, { active: false });

    await call("POST", `/occurrences/${first}/dispatch`, staff.headers, { vehicleIds: [vehicle.id] });

    const busy = await call("POST", `/occurrences/${other}/dispatch`, staff.headers, { vehicleIds: [free.id, vehicle.id] });
    expect(busy.statusCode).toBe(409);
    expect(busy.json().code).toBe("VIATURA_INDISPONIVEL");
    expect(busy.json().unavailable[0].id).toBe(vehicle.id);

    const off = await call("POST", `/occurrences/${other}/dispatch`, staff.headers, { vehicleIds: [inactive.id] });
    expect(off.statusCode).toBe(409);

    // Nada foi gravado: ocorrência aberta e a viatura livre continua livre
    expect((await prisma.occurrence.findUniqueOrThrow({ where: { id: other } })).statusOccurrence).toBe("REGISTRADO");
    expect((await prisma.vehicle.findUniqueOrThrow({ where: { id: free.id } })).status).toBe("DISPONIVEL");
  });

  it("permite várias viaturas e o despacho sem deslocamento", async () => {
    const { citizen, staff, admin } = await setup();
    const second = await actor(app, "CIDADAO");
    const a = await newOccurrence(citizen.headers);
    const b = await newOccurrence(second.headers, { geoLat: -15.9, geoLong: -55.9 });
    const v1 = await createVehicle(admin.user.id);
    const v2 = await createVehicle(admin.user.id);

    const many = await call("POST", `/occurrences/${a}/dispatch`, staff.headers, { vehicleIds: [v1.id, v2.id] });
    expect(many.json().responses[0].vehicles).toHaveLength(2);
    const none = await call("POST", `/occurrences/${b}/dispatch`, staff.headers, {});
    expect(none.statusCode).toBe(201);
  });
});

describe("marcos e encerramento (UC08, RN09)", () => {
  async function dispatched(options: { departed?: boolean } = {}) {
    const { citizen, staff, admin } = await setup();
    const id = await newOccurrence(citizen.headers);
    const vehicle = await createVehicle(admin.user.id);
    const res = await call("POST", `/occurrences/${id}/dispatch`, staff.headers, { vehicleIds: [vehicle.id], departed: options.departed ?? true });
    return { citizen, staff, admin, id, vehicle, responseId: res.json().responses[0].id as number };
  }

  it("registra em ordem e bloqueia marco fora de ordem, indicando o que falta", async () => {
    const { staff, responseId } = await dispatched({ departed: false });
    const milestone = (type: string) => call("POST", `/incident-responses/${responseId}/milestones`, staff.headers, { type });

    const early = await milestone("CHEGADA_LOCAL");
    expect(early.statusCode).toBe(409);
    expect(early.json().code).toBe("MARCO_FORA_DE_ORDEM");
    expect(early.json().message).toMatch(/Registre antes: Saída/);

    expect((await milestone("SAIDA")).statusCode).toBe(200);
    expect((await milestone("CHEGADA_LOCAL")).statusCode).toBe(200);
    expect((await milestone("SAIDA")).statusCode).toBe(409);
    expect((await milestone("HOSPITAL")).statusCode).toBe(200);
    const back = await milestone("RETORNO");
    expect(back.statusCode).toBe(200);
    expect(back.json().history.map((h: { type: string }) => h.type)).toEqual(
      expect.arrayContaining(["INICIO", "SAIDA", "CHEGADA_LOCAL", "HOSPITAL", "RETORNO"]),
    );
  });

  it("o hospital pode ser pulado, e o retorno libera a viatura", async () => {
    const { staff, vehicle, responseId } = await dispatched();
    const milestone = (type: string) => call("POST", `/incident-responses/${responseId}/milestones`, staff.headers, { type });
    await milestone("CHEGADA_LOCAL");
    expect((await prisma.vehicle.findUniqueOrThrow({ where: { id: vehicle.id } })).status).toBe("EM_ATENDIMENTO");
    expect((await milestone("RETORNO")).statusCode).toBe(200);
    expect((await prisma.vehicle.findUniqueOrThrow({ where: { id: vehicle.id } })).status).toBe("DISPONIVEL");
  });

  it("calcula o tempo até o despacho e o tempo de resposta", async () => {
    const { staff, id, responseId } = await dispatched();
    await prisma.occurrence.update({ where: { id }, data: { createdAt: new Date(Date.now() - 10 * 60_000) } });
    await call("POST", `/incident-responses/${responseId}/milestones`, staff.headers, { type: "CHEGADA_LOCAL" });
    const detail = (await call("GET", `/occurrences/${id}`, staff.headers)).json();
    expect(detail.times.dispatchSeconds).toBeGreaterThanOrEqual(595);
    expect(detail.times.responseSeconds).toBeGreaterThanOrEqual(595);
    expect(detail.times.totalSeconds).toBeNull();
  });

  it("encerra com descrição obrigatória, libera as viaturas e permite reabrir", async () => {
    const { staff, id, vehicle } = await dispatched();
    const blank = await call("POST", `/occurrences/${id}/finish`, staff.headers, { description: "  " });
    expect(blank.statusCode).toBe(400);

    const done = await call("POST", `/occurrences/${id}/finish`, staff.headers, { description: "Fogo controlado, sem vítimas." });
    expect(done.statusCode).toBe(200);
    expect(done.json().statusOccurrence).toBe("FINALIZADO");
    expect(done.json().closedAt).toBeTruthy();
    expect(done.json().times.totalSeconds).not.toBeNull();
    expect((await prisma.vehicle.findUniqueOrThrow({ where: { id: vehicle.id } })).status).toBe("DISPONIVEL");

    // Atendimento encerrado: não aceita marcos nem observações novas
    const responseId = done.json().responses[0].id;
    expect((await call("POST", `/incident-responses/${responseId}/notes`, staff.headers, { type: "OBSERVACAO", description: "teste" })).statusCode).toBe(409);

    const reopened = await call("POST", `/occurrences/${id}/reopen`, staff.headers, { reason: "Reignição do fogo" });
    expect(reopened.statusCode).toBe(200);
    expect(reopened.json().statusOccurrence).toBe("ATENDENDO");
    expect(reopened.json().responses[0].history.at(-1).type).toBe("REABERTURA");
  });

  it("não encerra ocorrência que ainda não foi despachada", async () => {
    const { citizen, staff } = await setup();
    const id = await newOccurrence(citizen.headers);
    const res = await call("POST", `/occurrences/${id}/finish`, staff.headers, { description: "teste" });
    expect(res.statusCode).toBe(409);
  });
});

describe("trote e cancelamento (UC05)", () => {
  it("trote exige motivo, encerra a ocorrência e libera a viatura", async () => {
    const { citizen, staff, admin } = await setup();
    const id = await newOccurrence(citizen.headers);
    const vehicle = await createVehicle(admin.user.id);
    await call("POST", `/occurrences/${id}/dispatch`, staff.headers, { vehicleIds: [vehicle.id] });

    expect((await call("POST", `/occurrences/${id}/trote`, staff.headers, { value: true })).statusCode).toBe(400);
    const res = await call("POST", `/occurrences/${id}/trote`, staff.headers, { value: true, reason: "Ligação repetida de trote" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ isTrote: true, statusOccurrence: "FINALIZADO" });
    expect((await prisma.vehicle.findUniqueOrThrow({ where: { id: vehicle.id } })).status).toBe("DISPONIVEL");
  });

  it("cidadão cancela a própria ocorrência ainda aberta e acompanha o status", async () => {
    const { citizen, staff } = await setup();
    const id = await newOccurrence(citizen.headers);

    const mine = await call("GET", "/my-occurrences", citizen.headers);
    expect(mine.json().items[0]).toMatchObject({ id, statusLabel: "Aberta", canCancel: true });

    const cancelled = await call("POST", `/occurrences/${id}/cancel`, citizen.headers, {});
    expect(cancelled.statusCode).toBe(200);
    expect(cancelled.json().status).toBe("CANCELADA");

    const after = await call("GET", "/my-occurrences", citizen.headers);
    expect(after.json().items[0]).toMatchObject({ statusLabel: "Cancelada", canCancel: false });
    // O histórico é preservado: o atendente ainda enxerga a ocorrência cancelada
    const seen = await call("GET", `/occurrences/${id}`, staff.headers);
    expect(seen.json().statusOccurrence).toBe("CANCELADA");
    expect(seen.json().closeReason).toMatch(/solicitante/);
  });

  it("com a viatura já despachada, o pedido do cidadão fica para o atendente analisar", async () => {
    const { citizen, staff, admin } = await setup();
    const id = await newOccurrence(citizen.headers);
    const vehicle = await createVehicle(admin.user.id);
    await call("POST", `/occurrences/${id}/dispatch`, staff.headers, { vehicleIds: [vehicle.id] });

    const asked = await call("POST", `/occurrences/${id}/cancel`, citizen.headers, { reason: "Foi alarme falso" });
    expect(asked.statusCode).toBe(200);
    expect(asked.json().cancelRequested).toBe(true);
    const saved = await prisma.occurrence.findUniqueOrThrow({ where: { id } });
    expect(saved.statusOccurrence).toBe("ATENDENDO");
    expect(saved.cancelRequestedAt).not.toBeNull();

    // Pedido repetido não duplica
    expect((await call("POST", `/occurrences/${id}/cancel`, citizen.headers, {})).statusCode).toBe(409);

    // O atendente cancela de fato, informando o motivo
    expect((await call("POST", `/occurrences/${id}/cancel`, staff.headers, {})).statusCode).toBe(400);
    const final = await call("POST", `/occurrences/${id}/cancel`, staff.headers, { reason: "Confirmado alarme falso" });
    expect(final.json().status).toBe("CANCELADA");
    expect((await prisma.vehicle.findUniqueOrThrow({ where: { id: vehicle.id } })).status).toBe("DISPONIVEL");
  });

  it("cidadão não cancela nem enxerga ocorrência de outra pessoa", async () => {
    const { citizen } = await setup();
    const stranger = await actor(app, "CIDADAO");
    const id = await newOccurrence(citizen.headers);
    expect((await call("POST", `/occurrences/${id}/cancel`, stranger.headers, {})).statusCode).toBe(404);
    expect((await call("GET", "/my-occurrences", stranger.headers)).json().items).toHaveLength(0);
  });
});
