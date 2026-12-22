import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { EmailMessage, EmailSender } from "../email/transport";
import { buildApp } from "../http/app";
import { ensureBootstrapAdmin } from "../http/bootstrap";
import { settleBackgroundWork } from "../http/routs/passwordReset";
import { prisma } from "../libe/prisma";
import { PASSWORD, actor, createUser, resetDb, validCpf } from "./helpers";

class MockSender implements EmailSender {
  messages: EmailMessage[] = [];
  async send(message: EmailMessage) {
    this.messages.push(message);
  }
}

let app: FastifyInstance;
let sender: MockSender;

beforeAll(async () => {
  sender = new MockSender();
  app = await buildApp({ emailSender: sender });
});
afterAll(async () => {
  await app.close();
  await prisma.$disconnect();
});
afterEach(settleBackgroundWork);
beforeEach(async () => {
  await settleBackgroundWork();
  await resetDb();
  sender.messages = [];
});

const citizen = (overrides: Record<string, unknown> = {}) => ({
  userName: "Maria da Silva",
  cpf: validCpf(901),
  phone: "66999112233",
  email: "maria@exemplo.com",
  password: PASSWORD,
  addressStreet: "Rua A",
  addressNumber: "10",
  addressDistrict: "Centro",
  addressCity: "Campo Verde",
  addressState: "MT",
  addressCEP: "78840-000",
  acceptTerms: true,
  ...overrides,
});

const post = async (url: string, payload: object, target = app) => {
  const res = await target.inject({ method: "POST", url, payload });
  await settleBackgroundWork();
  return res;
};

/** Código de 6 dígitos do último e-mail enviado (de confirmação ou de redefinição). */
const lastCode = () => {
  const text = sender.messages.at(-1)?.text ?? "";
  const match = text.match(/(?:^|: )(\d{6})$/m);
  if (!match) throw new Error("código não encontrado no e-mail");
  return match[1];
};

/** Faz o próximo pedido de código não cair no intervalo mínimo entre pedidos. */
const skipCooldown = () =>
  prisma.emailVerification.updateMany({ data: { createdAt: new Date(Date.now() - 10 * 60_000) } });

describe("confirmação de e-mail no cadastro", () => {
  it("cadastro envia o código; o login só entra depois de confirmar", async () => {
    const created = await post("/create-user", citizen());
    expect(created.statusCode).toBe(201);
    expect(created.json().token).toBeUndefined();
    expect(sender.messages).toHaveLength(1);
    expect(sender.messages[0]).toMatchObject({ to: "maria@exemplo.com", subject: expect.stringMatching(/Confirme/) });
    const code = lastCode();

    const blocked = await post("/login-user", { email: "maria@exemplo.com", password: PASSWORD });
    expect(blocked.statusCode).toBe(403);
    expect(blocked.json().code).toBe("EMAIL_NAO_VERIFICADO");

    const wrong = await post("/verify-email", { email: "maria@exemplo.com", code: code === "000000" ? "111111" : "000000" });
    expect(wrong.statusCode).toBe(400);
    expect(wrong.json().code).toBe("CODIGO_INVALIDO");

    const ok = await post("/verify-email", { email: "maria@exemplo.com", code });
    expect(ok.statusCode).toBe(200);

    const login = await post("/login-user", { email: "maria@exemplo.com", password: PASSWORD });
    expect(login.statusCode).toBe(200);
    expect(login.json().token).toBeTruthy();

    const user = await prisma.user.findUniqueOrThrow({ where: { email: "maria@exemplo.com" } });
    expect(user.emailVerifiedAt).not.toBeNull();
    const audit = await prisma.auditLog.findFirst({ where: { action: "EMAIL_VERIFICADO", entityId: user.id } });
    expect(audit).not.toBeNull();
  });

  it("senha errada de conta não confirmada responde como qualquer senha errada e não envia código", async () => {
    await post("/create-user", citizen());
    sender.messages = [];
    await skipCooldown();
    const res = await post("/login-user", { email: "maria@exemplo.com", password: "Errada@123" });
    expect(res.statusCode).toBe(401);
    expect(sender.messages).toHaveLength(0);
  });

  it("login de conta não confirmada envia um código novo, que substitui o anterior", async () => {
    await post("/create-user", citizen());
    const first = lastCode();
    await skipCooldown();
    await post("/login-user", { email: "maria@exemplo.com", password: PASSWORD });
    expect(sender.messages).toHaveLength(2);
    const second = lastCode();
    if (first !== second) {
      expect((await post("/verify-email", { email: "maria@exemplo.com", code: first })).statusCode).toBe(400);
    }
    expect((await post("/verify-email", { email: "maria@exemplo.com", code: second })).statusCode).toBe(200);
  });

  it("o código vale uma vez e para depois de 5 tentativas erradas", async () => {
    await post("/create-user", citizen());
    const code = lastCode();
    const wrong = code === "000000" ? "111111" : "000000";
    for (let i = 0; i < 5; i++) {
      expect((await post("/verify-email", { email: "maria@exemplo.com", code: wrong })).statusCode).toBe(400);
    }
    // Esgotadas as tentativas, nem o código certo serve: é preciso pedir outro
    expect((await post("/verify-email", { email: "maria@exemplo.com", code })).statusCode).toBe(400);
  });

  it("reenvio: mesma resposta para qualquer e-mail, e só conta não confirmada recebe código", async () => {
    await post("/create-user", citizen());
    await createUser(); // conta já confirmada
    sender.messages = [];
    await skipCooldown();

    const unknown = await post("/resend-verification", { email: "ninguem@exemplo.com" });
    const verified = await post("/resend-verification", { email: "user1@teste.com" });
    const pending = await post("/resend-verification", { email: "maria@exemplo.com" });
    expect(unknown.json()).toEqual(pending.json());
    expect(verified.json()).toEqual(pending.json());
    expect(sender.messages.map((m) => m.to)).toEqual(["maria@exemplo.com"]);

    // Pedido logo em seguida não manda outro e-mail
    await post("/resend-verification", { email: "maria@exemplo.com" });
    expect(sender.messages).toHaveLength(1);
  });

  it("sem envio de e-mail o cadastro não começa (nada fica gravado)", async () => {
    const noEmail = await buildApp({ emailSender: null });
    try {
      const res = await post("/create-user", citizen(), noEmail);
      expect(res.statusCode).toBe(503);
      expect(res.json().code).toBe("EMAIL_INDISPONIVEL");
      expect(await prisma.user.count()).toBe(0);
    } finally {
      await noEmail.close();
    }
  });

  it("redefinir a senha pelo código do e-mail também confirma o e-mail", async () => {
    await post("/create-user", citizen());
    sender.messages = [];
    await post("/forgot-password", { email: "maria@exemplo.com" });
    const reset = await post("/reset-password", { email: "maria@exemplo.com", code: lastCode(), newPassword: "Nova@12345" });
    expect(reset.statusCode).toBe(200);
    expect((await post("/login-user", { email: "maria@exemplo.com", password: "Nova@12345" })).statusCode).toBe(200);
  });
});

describe("usuário interno cadastrado no painel", () => {
  const internal = {
    userName: "Henrique Atendente",
    cpf: validCpf(902),
    phone: "66999887766",
    email: "henrique@cbm.mt.gov.br",
    addressStreet: "Rua B",
    addressNumber: "2",
    addressDistrict: "Centro",
    addressCity: "Campo Verde",
    addressState: "MT",
    addressCEP: "78840-000",
    matricula: "654321",
    position: "Soldado",
    role: "ATENDENTE",
  };
  const inviteCode = () => {
    const match = sender.messages.at(-1)?.text.match(/Código: (\d{6})/);
    if (!match) throw new Error("convite sem código");
    return match[1];
  };

  it("recebe o convite, cria a própria senha (o que confirma o e-mail) e entra", async () => {
    const admin = await actor(app, "ADMIN");
    const created = await app.inject({ method: "POST", url: "/admin/users", headers: admin.headers, payload: { ...internal, password: "Ignorada@123" } });
    expect(created.statusCode, created.body).toBe(201);
    expect(created.json().emailVerifiedAt).toBeNull();
    await settleBackgroundWork();

    const invite = sender.messages.at(-1);
    expect(invite?.to).toBe("henrique@cbm.mt.gov.br");
    expect(invite?.subject).toBe("Seu acesso ao painel do App193");
    expect(invite?.text).toContain("/primeiro-acesso?email=henrique%40cbm.mt.gov.br");
    // A senha enviada pelo administrador (se houver) é ignorada
    expect((await post("/login-admin", { email: "henrique@cbm.mt.gov.br", password: "Ignorada@123" })).statusCode).toBe(401);

    const reset = await post("/reset-password", { email: "henrique@cbm.mt.gov.br", code: inviteCode(), newPassword: "Henrique@2026" });
    expect(reset.statusCode, reset.body).toBe(200);
    const login = await post("/login-admin", { email: "henrique@cbm.mt.gov.br", password: "Henrique@2026" });
    expect(login.statusCode).toBe(200);
    expect(login.json().user.role).toBe("ATENDENTE");
    expect((await prisma.user.findUniqueOrThrow({ where: { email: "henrique@cbm.mt.gov.br" } })).emailVerifiedAt).not.toBeNull();
  });

  it("o convite vale por mais tempo que o código de redefinição e pode ser reenviado", async () => {
    const admin = await actor(app, "ADMIN");
    const created = await app.inject({ method: "POST", url: "/admin/users", headers: admin.headers, payload: internal });
    await settleBackgroundWork();
    const row = await prisma.passwordReset.findFirstOrThrow({ where: { userId: created.json().id } });
    expect(row.expiresAt.getTime() - row.createdAt.getTime()).toBeGreaterThan(24 * 3600_000);

    await prisma.passwordReset.updateMany({ data: { createdAt: new Date(Date.now() - 3600_000) } });
    const resend = await app.inject({ method: "POST", url: `/admin/users/${created.json().id}/invite`, headers: admin.headers });
    expect(resend.statusCode, resend.body).toBe(200);
    expect(sender.messages.filter((m) => m.subject === "Seu acesso ao painel do App193")).toHaveLength(2);

    const staff = await actor(app, "ATENDENTE");
    expect((await app.inject({ method: "POST", url: `/admin/users/${created.json().id}/invite`, headers: staff.headers })).statusCode).toBe(403);
  });

  it("sem serviço de e-mail o cadastro nem começa", async () => {
    const noEmail = await buildApp({ emailSender: null });
    try {
      const admin = await actor(noEmail, "ADMIN");
      const res = await noEmail.inject({ method: "POST", url: "/admin/users", headers: admin.headers, payload: internal });
      expect(res.statusCode).toBe(503);
      expect(await prisma.user.count({ where: { email: "henrique@cbm.mt.gov.br" } })).toBe(0);
    } finally {
      await noEmail.close();
    }
  });
});

describe("primeiro administrador da instalação (BOOTSTRAP_ADMIN_EMAIL)", () => {
  const log = { info: () => {}, warn: () => {} };

  it("cria o administrador sem senha conhecida; ele entra definindo a senha pelo código do e-mail", async () => {
    {
      await ensureBootstrapAdmin(log, "chefe@cbm.mt.gov.br");
      await ensureBootstrapAdmin(log, "chefe@cbm.mt.gov.br"); // segunda subida da API: nada muda
      const admins = await prisma.master.findMany({ where: { createdNewUser: true }, include: { user: true } });
      expect(admins).toHaveLength(1);
      expect(admins[0].user.email).toBe("chefe@cbm.mt.gov.br");
      expect(admins[0].user.emailVerifiedAt).toBeNull();

      await post("/forgot-password", { email: "chefe@cbm.mt.gov.br" });
      const reset = await post("/reset-password", { email: "chefe@cbm.mt.gov.br", code: lastCode(), newPassword: "Chefe@2026x" });
      expect(reset.statusCode).toBe(200);
      const login = await post("/login-admin", { email: "chefe@cbm.mt.gov.br", password: "Chefe@2026x" });
      expect(login.statusCode).toBe(200);
      expect(login.json().user.role).toBe("ADMIN");
    }
  });

  it("não faz nada quando já existe administrador", async () => {
    await createUser({ role: "ADMIN" });
    await ensureBootstrapAdmin(log, "outro@cbm.mt.gov.br");
    expect(await prisma.user.findUnique({ where: { email: "outro@cbm.mt.gov.br" } })).toBeNull();
  });
});
