import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { EmailMessage, EmailSender } from "../email/transport";
import { buildApp } from "../http/app";
import { settleBackgroundWork } from "../http/routs/passwordReset";
import { prisma } from "../libe/prisma";
import { PASSWORD, createUser, resetDb, tokenFor } from "./helpers";

class MockSender implements EmailSender {
  messages: EmailMessage[] = [];
  failing = false;

  async send(message: EmailMessage) {
    if (this.failing) throw new Error("provedor fora do ar");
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
// O código é gerado e enviado depois da resposta: espera esse trabalho acabar antes de seguir (e entre os testes)
afterEach(settleBackgroundWork);
beforeEach(async () => {
  await settleBackgroundWork();
  await resetDb();
  sender.messages = [];
  sender.failing = false;
});

const forgot = async (email: string) => {
  const res = await app.inject({ method: "POST", url: "/forgot-password", payload: { email } });
  await settleBackgroundWork();
  return res;
};
const reset = (email: string, code: string, newPassword = "Nova@12345") =>
  app.inject({ method: "POST", url: "/reset-password", payload: { email, code, newPassword } });

const codeFrom = (message: EmailMessage) => {
  const match = message.text.match(/Seu código é: (\d{6})/);
  if (!match) throw new Error("código não encontrado no e-mail");
  return match[1];
};

/** Pede o código e devolve o que chegou no "e-mail". */
async function requestCode(email: string) {
  const res = await forgot(email);
  expect(res.statusCode).toBe(200);
  expect(sender.messages).toHaveLength(1);
  return codeFrom(sender.messages[0]);
}

describe("pedido de código", () => {
  it("responde igual para conta existente e inexistente, e só envia e-mail se a conta existe", async () => {
    const user = await createUser();
    const unknown = await forgot("naoexiste@teste.com");
    expect(sender.messages).toHaveLength(0);
    const known = await forgot(user.email.toUpperCase());

    expect(unknown.statusCode).toBe(200);
    expect(known.statusCode).toBe(200);
    expect(known.json()).toEqual(unknown.json());
    expect(sender.messages).toHaveLength(1);
  });

  it("envia o código de 6 dígitos ao e-mail da conta, com chave de idempotência", async () => {
    const user = await createUser();
    await prisma.user.update({ where: { id: user.id }, data: { userName: "Ana <script>alert(1)</script>" } });
    await forgot(user.email);

    const [message] = sender.messages;
    expect(message.to).toBe(user.email);
    expect(message.subject).toMatch(/redefinir a senha/);
    expect(codeFrom(message)).toMatch(/^\d{6}$/);
    expect(message.html).toContain(codeFrom(message));
    expect(message.html).not.toContain("<script>");
    expect(message.idempotencyKey).toMatch(/^password-reset-\d+$/);
  });

  it("guarda só o hash do código, nunca o código", async () => {
    const user = await createUser();
    const code = await requestCode(user.email);
    const saved = await prisma.passwordReset.findFirstOrThrow({ where: { userId: user.id } });
    expect(saved.codeHash).toMatch(/^[0-9a-f]{64}$/);
    expect(saved.codeHash).not.toContain(code);
    expect(saved.expiresAt.getTime()).toBeGreaterThan(Date.now());
  });

  it("não manda outro e-mail em pedidos seguidos; um novo pedido invalida o código anterior", async () => {
    const user = await createUser();
    const first = await requestCode(user.email);
    await forgot(user.email);
    expect(sender.messages).toHaveLength(1);

    await prisma.passwordReset.updateMany({ data: { createdAt: new Date(Date.now() - 5000) } });
    await forgot(user.email);
    expect(sender.messages).toHaveLength(2);
    const second = codeFrom(sender.messages[1]);

    expect((await reset(user.email, first)).statusCode).toBe(400);
    expect((await reset(user.email, second)).statusCode).toBe(200);
  });

  it("não envia para usuário inativo", async () => {
    const user = await createUser({ active: false });
    expect((await forgot(user.email)).statusCode).toBe(200);
    expect(sender.messages).toHaveLength(0);
  });

  it("se o provedor falha, a resposta continua igual e o código fica inutilizado", async () => {
    const user = await createUser();
    sender.failing = true;
    const res = await forgot(user.email);
    expect(res.statusCode).toBe(200);
    await vi.waitFor(async () => {
      const saved = await prisma.passwordReset.findFirstOrThrow({ where: { userId: user.id } });
      expect(saved.usedAt).not.toBeNull();
    });
  });

  it("a resposta não espera o intervalo entre pedidos, a transação nem o envio: o tempo não revela se a conta existe", async () => {
    const user = await createUser();

    // Enquanto outra transação segura o bloqueio da conta, o pedido de código fica na fila, mas a resposta sai na hora
    let release: () => void = () => {};
    const holder = prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(3::int, ${user.id}::int)`;
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      },
      { timeout: 20000 },
    );
    await new Promise((resolve) => setTimeout(resolve, 200));

    const known = await app.inject({ method: "POST", url: "/forgot-password", payload: { email: user.email } });
    const unknown = await app.inject({ method: "POST", url: "/forgot-password", payload: { email: "naoexiste@teste.com" } });
    expect(known.statusCode).toBe(200);
    expect(known.json()).toEqual(unknown.json());
    // Nada foi gravado nem enviado ainda: tudo isso vem depois da resposta
    expect(sender.messages).toHaveLength(0);
    expect(await prisma.passwordReset.count()).toBe(0);

    release();
    await holder;
    await vi.waitFor(() => expect(sender.messages).toHaveLength(1));
    expect(sender.messages[0].to).toBe(user.email);
  });

  it("pedidos simultâneos da mesma conta geram um único código e um único e-mail", async () => {
    const user = await createUser();
    const send = () => app.inject({ method: "POST", url: "/forgot-password", payload: { email: user.email } });
    const results = await Promise.all([send(), send(), send()]);
    await settleBackgroundWork();
    expect(results.map((r) => r.statusCode)).toEqual([200, 200, 200]);
    expect(sender.messages).toHaveLength(1);
    expect(await prisma.passwordReset.count({ where: { userId: user.id } })).toBe(1);
  });

  it("avisa que o serviço está indisponível quando não há envio de e-mail configurado", async () => {
    const withoutEmail = await buildApp({ emailSender: null });
    const res = await withoutEmail.inject({ method: "POST", url: "/forgot-password", payload: { email: "a@teste.com" } });
    expect(res.statusCode).toBe(503);
    expect(res.json().code).toBe("EMAIL_INDISPONIVEL");
    await withoutEmail.close();
  });
});

describe("redefinição da senha", () => {
  it("troca a senha, avisa por e-mail, derruba as sessões antigas e não aceita o código de novo", async () => {
    const user = await createUser();
    const oldToken = app.jwt.sign({ sub: String(user.id), iat: Math.floor(Date.now() / 1000) - 60 } as never);
    expect((await app.inject({ method: "GET", url: "/me", headers: { authorization: `Bearer ${oldToken}` } })).statusCode).toBe(200);

    const code = await requestCode(user.email);
    const done = await reset(user.email, code, "Outra@12345");
    expect(done.statusCode).toBe(200);

    // Entra com a nova senha; a antiga não vale mais
    expect((await app.inject({ method: "POST", url: "/login-user", payload: { email: user.email, password: PASSWORD } })).statusCode).toBe(401);
    const login = await app.inject({ method: "POST", url: "/login-user", payload: { email: user.email, password: "Outra@12345" } });
    expect(login.statusCode).toBe(200);

    // Sessão aberta antes da troca deixa de valer; a nova funciona
    expect((await app.inject({ method: "GET", url: "/me", headers: { authorization: `Bearer ${oldToken}` } })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: "/me", headers: { authorization: `Bearer ${login.json().token}` } })).statusCode).toBe(200);

    // Aviso de senha alterada
    expect(sender.messages).toHaveLength(2);
    expect(sender.messages[1].subject).toMatch(/foi alterada/);
    expect(sender.messages[1].to).toBe(user.email);

    // Uso único
    expect((await reset(user.email, code, "Terceira@123")).statusCode).toBe(400);
  });

  it("recusa código errado, com a mesma mensagem para conta inexistente", async () => {
    const user = await createUser();
    await requestCode(user.email);

    const wrong = await reset(user.email, "000000");
    const unknown = await reset("naoexiste@teste.com", "000000");
    expect(wrong.statusCode).toBe(400);
    expect(wrong.json().code).toBe("CODIGO_INVALIDO");
    expect(unknown.json()).toEqual(wrong.json());
  });

  it("limita as tentativas: depois de 5 erros nem o código certo funciona", async () => {
    const user = await createUser();
    const code = await requestCode(user.email);
    const wrong = code === "123456" ? "654321" : "123456";

    for (let i = 0; i < 5; i += 1) expect((await reset(user.email, wrong)).statusCode).toBe(400);
    expect((await reset(user.email, code)).statusCode).toBe(400);
    // E a senha não mudou
    expect((await app.inject({ method: "POST", url: "/login-user", payload: { email: user.email, password: PASSWORD } })).statusCode).toBe(200);
  });

  it("senha fraca é recusada sem gastar tentativa nem consumir o código", async () => {
    const user = await createUser();
    const code = await requestCode(user.email);

    const weak = await reset(user.email, code, "fraca");
    expect(weak.statusCode).toBe(400);
    expect(weak.json().code).toBe("SENHA_FRACA");
    expect((await prisma.passwordReset.findFirstOrThrow({ where: { userId: user.id } })).attempts).toBe(0);

    expect((await reset(user.email, code)).statusCode).toBe(200);
  });

  it("recusa código vencido", async () => {
    const user = await createUser();
    const code = await requestCode(user.email);
    await prisma.passwordReset.updateMany({ data: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await reset(user.email, code)).statusCode).toBe(400);
  });

  it("valida o formato do código", async () => {
    const user = await createUser();
    expect((await reset(user.email, "12ab56")).statusCode).toBe(400);
    expect((await reset(user.email, "12345")).statusCode).toBe(400);
  });

  it("dois pedidos ao mesmo tempo com o código certo: só um vale", async () => {
    const user = await createUser();
    const code = await requestCode(user.email);
    const results = await Promise.all([reset(user.email, code, "Primeira@123"), reset(user.email, code, "Segunda@123")]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 400]);
  });

  it("o token de quem trocou a senha por /me/password também deixa de valer nas sessões antigas", async () => {
    const user = await createUser();
    const oldToken = app.jwt.sign({ sub: String(user.id), iat: Math.floor(Date.now() / 1000) - 60 } as never);
    const current = await tokenFor(app, user.email);
    const change = await app.inject({
      method: "POST",
      url: "/me/password",
      headers: { authorization: `Bearer ${current}` },
      payload: { currentPassword: PASSWORD, newPassword: "Nova@12345" },
    });
    expect(change.statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/me", headers: { authorization: `Bearer ${oldToken}` } })).statusCode).toBe(401);
  });
});
