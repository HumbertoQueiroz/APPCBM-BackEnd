import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../http/app";
import { prisma } from "../libe/prisma";
import { PASSWORD, actor, markEmailVerified, occurrenceBody, resetDb, validCpf } from "./helpers";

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
const call = (method: "GET" | "POST" | "PATCH", url: string, headers?: Headers, payload?: unknown) =>
  app.inject({ method, url, headers, payload: payload as object | undefined });

describe("erros de validação em português (C-11)", () => {
  it("devolve { message, code: VALIDACAO, field } com o nome do campo, sem body/ e sem inglês", async () => {
    const staff = await actor(app, "ATENDENTE");
    const res = await call("POST", "/occurrences/manual", staff.headers, {
      ...occurrenceBody(),
      callerName: "ab",
      callerPhone: "(66) 99900-1122",
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ message: "Informe o nome de quem ligou.", code: "VALIDACAO", field: "callerName" });
  });

  it("mostra o limite do motivo de trote e de cancelamento em português", async () => {
    const { staff, id } = await withOccurrence();
    const trote = await call("POST", `/occurrences/${id}/trote`, staff.headers, { value: true, reason: "x".repeat(501) });
    expect(trote.statusCode).toBe(400);
    expect(trote.json()).toEqual({ message: "O motivo deve ter no máximo 500 caracteres.", code: "VALIDACAO", field: "reason" });

    const cancel = await call("POST", `/occurrences/${id}/cancel`, staff.headers, { reason: "x".repeat(501) });
    expect(cancel.json().message).toBe("O motivo deve ter no máximo 500 caracteres.");
  });

  it("nomeia o campo em e-mail inválido, campo ausente e texto vazio", async () => {
    const email = await call("POST", "/create-user", undefined, { ...citizenBody(), email: "maria@" });
    expect(email.json()).toMatchObject({ message: "O e-mail é inválido.", code: "VALIDACAO", field: "email" });

    const staff = await actor(app, "ATENDENTE");
    const { id } = await withOccurrence();
    const empty = await call("POST", `/occurrences/${id}/finish`, staff.headers, { description: "   " });
    expect(empty.json()).toEqual({ message: "Preencha a descrição final.", code: "VALIDACAO", field: "description" });

    const missing = await call("POST", `/occurrences/${id}/reopen`, staff.headers, {});
    expect(missing.json()).toMatchObject({ message: "Informe o motivo.", code: "VALIDACAO", field: "reason" });

    const login = await call("POST", "/login-user", undefined, { email: "a@b.com" });
    expect(login.json()).toMatchObject({ message: "Informe a senha.", field: "password" });
  });

  it("junta vários erros numa mensagem só, sem prefixo técnico nem inglês", async () => {
    const res = await call("POST", "/create-user", undefined, {});
    expect(res.statusCode).toBe(400);
    const { message, code } = res.json();
    expect(code).toBe("VALIDACAO");
    expect(message).toContain("Informe o nome.");
    expect(message).toContain("Informe o CPF.");
    expect(message).not.toMatch(/body\/|Required|Invalid|must|String|Expected/);
  });

  it("os erros da busca e dos filtros também saem em português", async () => {
    const staff = await actor(app, "ATENDENTE");
    const page = await call("GET", "/occurrences?page=0", staff.headers);
    expect(page.json()).toEqual({ message: "A página deve ser no mínimo 1.", code: "VALIDACAO", field: "page" });
    const sort = await call("GET", "/occurrences?sort=xyz", staff.headers);
    expect(sort.json()).toMatchObject({ message: "A ordenação é inválida.", field: "sort" });
  });

  it("corpo grande demais, JSON quebrado, tipo não suportado e rota inexistente respondem em português", async () => {
    const big = await app.inject({
      method: "POST",
      url: "/login-user",
      headers: { "content-type": "application/json" },
      payload: JSON.stringify({ email: "a@b.com", password: "x".repeat(2_000_000) }),
    });
    expect(big.statusCode).toBe(413);
    expect(big.json()).toEqual({ message: "O conteúdo enviado é grande demais.", code: "CONTEUDO_GRANDE_DEMAIS" });

    const broken = await app.inject({
      method: "POST",
      url: "/login-user",
      headers: { "content-type": "application/json" },
      payload: '{"email":',
    });
    expect(broken.statusCode).toBe(400);
    expect(broken.json().code).toBe("JSON_INVALIDO");

    const text = await app.inject({
      method: "POST",
      url: "/login-user",
      headers: { "content-type": "application/xml" },
      payload: "<a/>",
    });
    expect(text.statusCode).toBe(415);
    expect(text.json().code).toBe("FORMATO_NAO_SUPORTADO");

    // Texto puro até chega ao validador, que recusa em português
    const plain = await app.inject({ method: "POST", url: "/login-user", headers: { "content-type": "text/plain" }, payload: "oi" });
    expect(plain.statusCode).toBe(400);
    expect(plain.json()).toEqual({ message: "Os dados enviados são inválidos.", code: "VALIDACAO" });

    const unknown = await call("GET", "/nao-existe");
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json()).toEqual({ message: "Rota não encontrada.", code: "NAO_ENCONTRADO" });
  });

  it("o Content-Type com espaço, tab ou maiúsculas não desvia a validação do corpo (aviso do fastify atualizado)", async () => {
    const citizen = await actor(app, "CIDADAO");
    for (const contentType of [" application/json", "\tapplication/json", "application/json\t", "APPLICATION/JSON", "application/json; charset=utf-8"]) {
      const res = await app.inject({
        method: "POST",
        url: "/create-occurrence",
        headers: { ...citizen.headers, "content-type": contentType },
        payload: JSON.stringify({ natOco: "Inválido", hasVictim: "talvez" }),
      });
      expect(res.statusCode, JSON.stringify(contentType)).toBeGreaterThanOrEqual(400);
      expect(res.statusCode, JSON.stringify(contentType)).toBeLessThan(500);
    }
    expect(await prisma.occurrence.count()).toBe(0);
  });

  it("cabeçalho grande demais (431) responde em português, no formato da API", async () => {
    await app.listen({ port: 0, host: "127.0.0.1" });
    const { port } = app.server.address() as AddressInfo;
    const response = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = httpRequest({ host: "127.0.0.1", port, path: `/occurrences?q=${"a".repeat(20_000)}`, method: "GET" }, (res) => {
        let body = "";
        res.on("data", (chunk) => {
          body += chunk;
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      });
      req.on("error", reject);
      req.end();
    });
    expect(response.status).toBe(431);
    expect(JSON.parse(response.body)).toEqual({
      message: "A requisição é grande demais. Reduza o texto enviado.",
      code: "CABECALHO_GRANDE_DEMAIS",
    });
  });

  it("mantém o formato dos erros que já têm code", async () => {
    const res = await call("POST", "/login-user", undefined, { email: "x@y.com", password: "Errada@123" });
    expect(res.json()).toEqual({ message: "Usuário ou senha incorretos.", code: "NAO_AUTENTICADO" });
  });
});

describe("ids (C-09) e busca (C-24, C-15)", () => {
  it("id acima de Int4 (ou que não é número) na rota responde 404, nunca 500", async () => {
    const admin = await actor(app, "ADMIN");
    const citizen = await actor(app, "CIDADAO");
    const huge = 3_000_000_000;

    const results = await Promise.all([
      call("GET", `/occurrences/${huge}`, admin.headers),
      call("GET", "/occurrences/2147483648", admin.headers),
      call("GET", "/occurrences/99999999999999999999", admin.headers),
      call("GET", "/occurrences/abc", admin.headers),
      call("GET", "/occurrences/0", admin.headers),
      call("POST", `/occurrences/${huge}/cancel`, citizen.headers, {}),
      call("PATCH", `/admin/users/${huge}`, admin.headers, { position: "Cabo" }),
      call("PATCH", `/vehicles/${huge}`, admin.headers, { model: "X" }),
      call("POST", `/incident-responses/${huge}/notes`, admin.headers, { type: "OBSERVACAO", description: "teste" }),
      call("POST", `/incident-responses/${huge}/milestones`, admin.headers, { type: "SAIDA" }),
      call("POST", `/occurrences/${huge}/dispatch`, admin.headers, {}),
      call("POST", `/occurrences/${huge}/finish`, admin.headers, { description: "ok" }),
      call("POST", `/occurrences/${huge}/reopen`, admin.headers, { reason: "ok" }),
      call("POST", `/occurrences/${huge}/trote`, admin.headers, { value: false }),
      call("POST", `/occurrences/${huge}/duplicate`, admin.headers, { ofId: 1 }),
    ]);
    for (const res of results) {
      expect(res.statusCode, res.body).toBe(404);
      expect(res.json().code).toBe("NAO_ENCONTRADO");
    }
  });

  it("id acima de Int4 no corpo (ofId, vehicleIds) responde 400 com o campo", async () => {
    const { staff, id } = await withOccurrence();
    const duplicate = await call("POST", `/occurrences/${id}/duplicate`, staff.headers, { ofId: 3_000_000_000 });
    expect(duplicate.statusCode).toBe(400);
    expect(duplicate.json()).toMatchObject({ code: "VALIDACAO", field: "ofId", message: "O número da ocorrência original é inválido." });
    expect((await call("POST", `/occurrences/${id}/duplicate`, staff.headers, { ofId: 1e20 })).statusCode).toBe(400);

    const dispatch = await call("POST", `/occurrences/${id}/dispatch`, staff.headers, { vehicleIds: [99999999999] });
    expect(dispatch.statusCode).toBe(400);
    expect(dispatch.json()).toMatchObject({ code: "VALIDACAO", field: "vehicleIds" });
  });

  it("busca numérica grande não derruba a lista; só vira busca por id se couber em Int4", async () => {
    const { staff, id } = await withOccurrence();
    for (const q of ["66999990001", "2147483648", "99999999999999999999"]) {
      const res = await call("GET", `/occurrences?status=all&q=${q}`, staff.headers);
      expect(res.statusCode, q).toBe(200);
      expect(res.json().total).toBe(0);
    }
    const byId = await call("GET", `/occurrences?status=all&q=${id}`, staff.headers);
    expect(byId.json().items.map((i: { id: number }) => i.id)).toEqual([id]);
  });

  it("a busca aceita até 100 caracteres (lista de ocorrências e de usuários)", async () => {
    const admin = await actor(app, "ADMIN");
    expect((await call("GET", `/occurrences?q=${"a".repeat(100)}`, admin.headers)).statusCode).toBe(200);
    const long = await call("GET", `/occurrences?q=${"a".repeat(101)}`, admin.headers);
    expect(long.statusCode).toBe(400);
    expect(long.json()).toEqual({ message: "A busca deve ter no máximo 100 caracteres.", code: "VALIDACAO", field: "q" });
    expect((await call("GET", `/admin/users?q=${"a".repeat(101)}`, admin.headers)).statusCode).toBe(400);
  });

  it("%, _ e \\ na busca valem como o próprio caractere, não como curinga", async () => {
    const { staff, citizen } = await withOccurrence();
    const make = (description: string, lat: number) =>
      prisma.occurrence.create({
        data: { userId: citizen.user.id, natOco: "Incêndio", description, hasVictim: false, geoLat: lat, geoLong: -55 },
      });
    const percent = await make("desconto de 100% no local", -15.1);
    const underscore = await make("placa_azul", -15.2);
    const backslash = await make("pasta C:\\temp", -15.3);
    await make("100 certo", -15.4);
    await make("placaXazul", -15.5);

    const ids = async (q: string) =>
      (await call("GET", `/occurrences?status=all&q=${encodeURIComponent(q)}`, staff.headers)).json().items.map((i: { id: number }) => i.id);
    expect(await ids("%")).toEqual([percent.id]);
    expect(await ids("100%")).toEqual([percent.id]);
    expect(await ids("_")).toEqual([underscore.id]);
    expect(await ids("a_a")).toEqual([underscore.id]);
    expect(await ids("\\")).toEqual([backslash.id]);

    // Usuários: nome com % só aparece na busca por %
    const admin = await actor(app, "ADMIN");
    await prisma.user.update({ where: { id: citizen.user.id }, data: { userName: "Cem% Por Cento" } });
    const users = async (q: string) =>
      (await call("GET", `/admin/users?kind=citizen&q=${encodeURIComponent(q)}`, admin.headers)).json().total as number;
    expect(await users("%")).toBe(1);
    expect(await users("_")).toBe(0);
    expect(await users("Cem")).toBe(1);
  });
});

describe("CORS (C-18)", () => {
  it("o pré-voo libera GET, HEAD, POST, PATCH, DELETE e OPTIONS", async () => {
    const res = await app.inject({
      method: "OPTIONS",
      url: "/vehicles/1",
      headers: { origin: "http://localhost:3100", "access-control-request-method": "PATCH" },
    });
    const allowed = String(res.headers["access-control-allow-methods"]).split(",").map((m) => m.trim());
    expect(allowed).toEqual(expect.arrayContaining(["GET", "HEAD", "POST", "PATCH", "DELETE", "OPTIONS"]));
    expect(res.headers["access-control-allow-origin"]).toBeTruthy();
  });
});

describe("chamado por telefone: CPF opcional e tipo Outros", () => {
  const manual = (extra: Record<string, unknown> = {}) => ({
    ...occurrenceBody(),
    callerName: "Pedro Lima",
    callerPhone: "(66) 99900-1122",
    ...extra,
  });

  it("sem CPF continua aceito; com CPF válido guarda só os dígitos e mostra mascarado", async () => {
    const staff = await actor(app, "ATENDENTE");
    const without = await call("POST", "/occurrences/manual", staff.headers, manual());
    expect(without.statusCode, without.body).toBe(201);
    expect(without.json().informant.cpf).toBeNull();

    const cpf = validCpf(321);
    const withCpf = await call("POST", "/occurrences/manual", staff.headers, manual({ callerCpf: `${cpf.slice(0, 3)}.${cpf.slice(3, 6)}.${cpf.slice(6, 9)}-${cpf.slice(9)}`, natOco: "Outros", confirmDuplicate: true }));
    expect(withCpf.statusCode, withCpf.body).toBe(201);
    expect(withCpf.json().natOco).toBe("Outros");
    expect(withCpf.json().informant.cpf).not.toContain(cpf.slice(3, 9));
    expect((await prisma.occurrence.findUniqueOrThrow({ where: { id: withCpf.json().id } })).callerCpf).toBe(cpf);
  });

  it("CPF informado e inválido é recusado", async () => {
    const staff = await actor(app, "ATENDENTE");
    const res = await call("POST", "/occurrences/manual", staff.headers, manual({ callerCpf: "123.456.789-00" }));
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe("CPF_INVALIDO");
  });
});

describe("texto invisível e corpo vazio (C-20, C-25)", () => {
  it("texto só de caracteres invisíveis cai na regra de campo obrigatório", async () => {
    const staff = await actor(app, "ATENDENTE");
    const res = await call("POST", "/occurrences/manual", staff.headers, {
      ...occurrenceBody(),
      callerName: "\u200b\u200b\u200b\u2060\ufeff",
      callerPhone: "(66) 99900-1122",
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ message: "Informe o nome de quem ligou.", field: "callerName" });
  });

  it("\\u0000 e caracteres de largura zero são removidos em vez de dar erro 500", async () => {
    const second = await actor(app, "CIDADAO");
    const res = await call("POST", "/create-occurrence", second.headers, occurrenceBody({
      description: "fogo\u0000 no\u200b mato\u200d",
      addressLog: "Rua\u0000 H2",
      geoLat: -15.9,
      geoLong: -55.9,
    }));
    expect(res.statusCode, res.body).toBe(201);
    const saved = await prisma.occurrence.findUniqueOrThrow({ where: { id: res.json().id } });
    expect(saved.description).toBe("fogo no mato");
    expect(saved.addressLog).toBe("Rua H2");

    const query = await call("GET", "/occurrences?q=a%00b", (await actor(app, "ATENDENTE")).headers);
    expect(query.statusCode).toBe(200);
  });

  it("senhas passam intactas: o caractere invisível faz parte da senha", async () => {
    const password = "Senha\u200b@123";
    const created = await call("POST", "/create-user", undefined, { ...citizenBody(), password });
    expect(created.statusCode, created.body).toBe(201);
    await markEmailVerified("maria@exemplo.com");
    const same = await call("POST", "/login-user", undefined, { email: "maria@exemplo.com", password });
    expect(same.statusCode).toBe(200);
    const stripped = await call("POST", "/login-user", undefined, { email: "maria@exemplo.com", password: "Senha@123" });
    expect(stripped.statusCode).toBe(401);
  });

  it("cancelar sem corpo (ou com corpo vazio ou null) funciona como {}", async () => {
    const owner = await actor(app, "CIDADAO");
    const make = async (lat: number) => {
      const res = await call("POST", "/create-occurrence", owner.headers, occurrenceBody({ geoLat: lat, geoLong: -55.5, natOco: "Afogamento" }));
      return res.json().id as number;
    };
    const ids = [await make(-15.1), await make(-15.2), await make(-15.3)];

    const noBody = await app.inject({ method: "POST", url: `/occurrences/${ids[0]}/cancel`, headers: owner.headers });
    expect(noBody.statusCode, noBody.body).toBe(200);

    const emptyJson = await app.inject({
      method: "POST",
      url: `/occurrences/${ids[1]}/cancel`,
      headers: { ...owner.headers, "content-type": "application/json" },
      payload: "",
    });
    expect(emptyJson.statusCode, emptyJson.body).toBe(200);

    const nullJson = await app.inject({
      method: "POST",
      url: `/occurrences/${ids[2]}/cancel`,
      headers: { ...owner.headers, "content-type": "application/json" },
      payload: "null",
    });
    expect(nullJson.statusCode, nullJson.body).toBe(200);
  });
});

// ---------------------------------------------------------------- apoio

async function withOccurrence() {
  const citizen = await actor(app, "CIDADAO");
  const staff = await actor(app, "ATENDENTE");
  const res = await call("POST", "/create-occurrence", citizen.headers, occurrenceBody());
  return { citizen, staff, id: res.json().id as number };
}

function citizenBody(overrides: Record<string, unknown> = {}) {
  return {
    userName: "Maria Aparecida Souza",
    cpf: validCpf(777),
    phone: "(66) 99911-2233",
    email: "maria@exemplo.com",
    password: PASSWORD,
    addressStreet: "Rua das Palmeiras",
    addressNumber: "101",
    addressDistrict: "Centro",
    addressCity: "Campo Verde",
    addressState: "MT",
    addressCEP: "78840-000",
    acceptTerms: true,
    ...overrides,
  };
}

