import { afterEach, describe, expect, it, vi } from "vitest";
import { passwordChangedEmail, passwordResetEmail } from "../email/templates";
import { EmailError, ResendSender } from "../email/transport";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetModules();
});

const message = {
  to: "maria@exemplo.com",
  subject: "Assunto",
  html: "<p>oi</p>",
  text: "oi",
  idempotencyKey: "chave-1",
};

describe("ResendSender", () => {
  it("chama a API do Resend com chave, remetente, destinatário e idempotência", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ id: "abc" }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await new ResendSender("re_chave_de_teste", "App193 <nao-responda@exemplo.com.br>").send(message);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, options] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.resend.com/emails");
    expect(options.method).toBe("POST");
    const headers = options.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer re_chave_de_teste");
    expect(headers["Content-Type"]).toBe("application/json");
    expect(headers["User-Agent"]).toBeTruthy();
    expect(headers["Idempotency-Key"]).toBe("chave-1");
    expect(JSON.parse(options.body as string)).toEqual({
      from: "App193 <nao-responda@exemplo.com.br>",
      to: ["maria@exemplo.com"],
      subject: "Assunto",
      html: "<p>oi</p>",
      text: "oi",
    });
  });

  it("não manda Idempotency-Key quando não há chave", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await new ResendSender("k", "a@b.com").send({ ...message, idempotencyKey: undefined });
    const [, options] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect((options.headers as Record<string, string>)["Idempotency-Key"]).toBeUndefined();
  });

  it("traduz a recusa do Resend sem repetir o destinatário", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ message: "The domain is not verified" }), { status: 403 })),
    );
    const error = await new ResendSender("k", "a@b.com").send(message).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(EmailError);
    expect((error as EmailError).status).toBe(403);
    expect((error as EmailError).message).toContain("The domain is not verified");
    expect((error as EmailError).message).not.toContain("maria@exemplo.com");
  });

  it("trata falha de rede e tempo esgotado", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("fetch failed"); }));
    await expect(new ResendSender("k", "a@b.com").send(message)).rejects.toThrow(/rede/);

    vi.stubGlobal("fetch", vi.fn(async () => { throw Object.assign(new Error("aborted"), { name: "AbortError" }); }));
    await expect(new ResendSender("k", "a@b.com").send(message)).rejects.toThrow(/Tempo esgotado/);
  });
});

describe("escolha do envio conforme o ambiente", () => {
  const load = async () => (await import("../email/transport.js")).createEmailSender();

  it("usa o Resend quando há chave e remetente", async () => {
    vi.stubEnv("RESEND_API_KEY", "re_x");
    vi.stubEnv("EMAIL_FROM", "App193 <a@b.com>");
    vi.resetModules();
    const sender = await load();
    expect(sender?.constructor.name).toBe("ResendSender");
  });

  it("em desenvolvimento sem chave, simula no console", async () => {
    vi.stubEnv("RESEND_API_KEY", "");
    vi.resetModules();
    expect((await load())?.constructor.name).toBe("ConsoleSender");
  });

  it("em produção sem chave, não há envio (as rotas respondem 503)", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("VITEST", "");
    vi.stubEnv("JWT_SECRET", "x".repeat(40));
    vi.stubEnv("RESEND_API_KEY", "");
    vi.stubEnv("EMAIL_FROM", "");
    vi.resetModules();
    expect(await load()).toBeNull();
  });
});

describe("modelos", () => {
  it("o e-mail do código traz o código, a validade e o aviso de segurança, e escapa o nome", () => {
    const { subject, text, html } = passwordResetEmail({ name: 'Ana "<b>" Souza', code: "042917", ttlMinutes: 30 });
    expect(subject).toMatch(/código/);
    expect(text).toContain("042917");
    expect(text).toContain("30 minutos");
    expect(text).toMatch(/Se não foi você/);
    expect(html).toContain("042917");
    expect(html).not.toContain("<b>");
  });

  it("o aviso de senha alterada orienta quem não fez a troca", () => {
    const { text, html } = passwordChangedEmail({ name: "Carlos Alves" });
    expect(text).toContain("Carlos");
    expect(html).toMatch(/Se não foi você/);
  });
});
