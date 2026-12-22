import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../http/app";
import { prisma } from "../libe/prisma";
import { PASSWORD, actor, createUser, resetDb, validCpf } from "./helpers";

let app: FastifyInstance;

beforeAll(async () => {
  app = await buildApp();
});
afterAll(async () => {
  await app.close();
  await prisma.$disconnect();
});
beforeEach(resetDb);

const login = (path: string, email: string, password = PASSWORD) =>
  app.inject({ method: "POST", url: path, payload: { email, password } });

describe("login", () => {
  it("devolve token e perfil", async () => {
    const user = await createUser({ role: "ATENDENTE" });
    const res = await login("/login-admin", user.email);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.token).toBeTruthy();
    expect(body.user).toMatchObject({ id: user.id, role: "ATENDENTE" });
  });

  it("dá a mesma resposta para e-mail inexistente, senha errada, inativo e cidadão no painel", async () => {
    const citizen = await createUser();
    const inactive = await createUser({ role: "ATENDENTE", active: false });
    const attempts = await Promise.all([
      login("/login-admin", "naoexiste@teste.com"),
      login("/login-admin", citizen.email, "Errada@123"),
      login("/login-admin", citizen.email),
      login("/login-admin", inactive.email),
    ]);
    for (const res of attempts) {
      expect(res.statusCode).toBe(401);
      expect(res.json().message).toBe("Usuário ou senha incorretos.");
    }
  });

  it("cidadão entra pelo login do aplicativo, sem diferenciar maiúsculas no e-mail", async () => {
    const citizen = await createUser();
    const res = await login("/login-user", citizen.email.toUpperCase());
    expect(res.statusCode).toBe(200);
    expect(res.json().user.role).toBe("CIDADAO");
  });
});

describe("autorização", () => {
  it("rejeita rotas protegidas sem token ou com token inválido", async () => {
    expect((await app.inject({ method: "GET", url: "/occurrences" })).statusCode).toBe(401);
    expect(
      (await app.inject({ method: "GET", url: "/vehicles", headers: { authorization: "Bearer lixo" } })).statusCode,
    ).toBe(401);
  });

  it("cidadão não acessa rotas do painel; atendente não acessa rotas de administrador", async () => {
    const citizen = await actor(app, "CIDADAO");
    const staff = await actor(app, "ATENDENTE");
    expect((await app.inject({ method: "GET", url: "/occurrences", headers: citizen.headers })).statusCode).toBe(403);
    expect((await app.inject({ method: "GET", url: "/admin/users", headers: staff.headers })).statusCode).toBe(403);
    expect((await app.inject({ method: "GET", url: "/occurrences", headers: staff.headers })).statusCode).toBe(200);
  });

  it("um usuário desativado perde o acesso na hora, mesmo com token válido", async () => {
    const staff = await actor(app, "ATENDENTE");
    await prisma.user.update({ where: { id: staff.user.id }, data: { active: false } });
    expect((await app.inject({ method: "GET", url: "/occurrences", headers: staff.headers })).statusCode).toBe(401);
  });

  it("a identidade vem do token: o e-mail enviado no corpo é ignorado", async () => {
    const owner = await actor(app, "CIDADAO");
    const other = await createUser();
    const res = await app.inject({
      method: "POST",
      url: "/create-occurrence",
      headers: owner.headers,
      payload: { user: other.email, natOco: "Incêndio", hasVictim: false, addressLog: "Rua X", addressNum: "1" },
    });
    expect(res.statusCode).toBe(201);
    const created = await prisma.occurrence.findFirstOrThrow();
    expect(created.userId).toBe(owner.user.id);
  });
});

describe("troca de senha", () => {
  it("exige a senha atual e a política de senha, e vale no login seguinte", async () => {
    const { user, headers } = await actor(app, "ATENDENTE");
    const change = (payload: object) => app.inject({ method: "POST", url: "/me/password", headers, payload });

    expect((await change({ currentPassword: "Errada@123", newPassword: "Nova@12345" })).json().code).toBe("SENHA_ATUAL_INCORRETA");
    expect((await change({ currentPassword: PASSWORD, newPassword: "fraca" })).json().code).toBe("SENHA_FRACA");
    expect((await change({ currentPassword: PASSWORD, newPassword: PASSWORD })).json().code).toBe("SENHA_IGUAL");

    expect((await change({ currentPassword: PASSWORD, newPassword: "Nova@12345" })).statusCode).toBe(200);
    expect((await login("/login-admin", user.email, PASSWORD)).statusCode).toBe(401);
    expect((await login("/login-admin", user.email, "Nova@12345")).statusCode).toBe(200);
  });
});

describe("cadastro do cidadão", () => {
  const body = (overrides: Record<string, unknown> = {}) => ({
    userName: "Maria Aparecida Souza",
    cpf: validCpf(777),
    phone: "(66) 99911-2233",
    email: "maria@exemplo.com",
    password: "Senha@123",
    addressStreet: "Rua das Palmeiras",
    addressNumber: "101",
    addressDistrict: "Centro",
    addressCity: "Campo Verde",
    addressState: "MT",
    addressCEP: "78840-000",
    acceptTerms: true,
    ...overrides,
  });
  const post = (payload: unknown) => app.inject({ method: "POST", url: "/create-user", payload: payload as object });

  it("cria o usuário, registra o aceite dos termos e pede a confirmação do e-mail (sem sessão)", async () => {
    const res = await post(body());
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ verificationRequired: true, email: "maria@exemplo.com" });
    expect(res.json().token).toBeUndefined();
    const user = await prisma.user.findUniqueOrThrow({ where: { email: "maria@exemplo.com" } });
    expect(user.acceptedTermsAt).not.toBeNull();
    expect(user.password).not.toContain("Senha@123");
  });

  it.each([
    ["senha fraca", { password: "12345678" }, /senha/i],
    ["CPF inválido", { cpf: "11111111111" }, /CPF/],
    ["telefone curto", { phone: "99911-2233" }, /Telefone/],
    ["nome curto", { userName: "Ana" }, /nome/i],
    ["e-mail inválido", { email: "maria@" }, /mail/i],
    ["sem aceite dos termos", { acceptTerms: false }, /termos/i],
  ])("rejeita %s", async (_label, overrides, message) => {
    const res = await post(body(overrides));
    expect(res.statusCode).toBe(400);
    expect(res.json().message).toMatch(message);
  });

  it("recusa CPF, e-mail e telefone já cadastrados (RN03) sem dizer qual deles repete", async () => {
    expect((await post(body())).statusCode).toBe(201);
    const sameCpf = await post(body({ email: "outra@exemplo.com", phone: "66988887777" }));
    const sameEmail = await post(body({ cpf: validCpf(778), phone: "66988887777" }));
    const samePhone = await post(body({ cpf: validCpf(779), email: "terceira@exemplo.com" }));
    for (const res of [sameCpf, sameEmail, samePhone]) {
      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual({
        message: "Não foi possível concluir o cadastro. Se você já tem conta, entre ou recupere a senha.",
        code: "CADASTRO_NAO_CONCLUIDO",
      });
    }
  });
});
