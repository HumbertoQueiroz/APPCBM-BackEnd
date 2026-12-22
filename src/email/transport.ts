import { config } from "../http/config";

export interface EmailMessage {
  to: string;
  subject: string;
  html: string;
  text: string;
  /** Evita e-mail duplicado se a requisição for repetida (cabeçalho Idempotency-Key do Resend). */
  idempotencyKey?: string;
}

export interface EmailSender {
  send(message: EmailMessage): Promise<void>;
}

export class EmailError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
  ) {
    super(message);
    this.name = "EmailError";
  }
}

const RESEND_URL = "https://api.resend.com/emails";
const TIMEOUT_MS = 10_000;

/**
 * Envio pela API do Resend. Usa `fetch` direto: sem dependência extra e fácil de testar.
 * Documentação: https://resend.com/docs/api-reference/emails/send-email
 */
export class ResendSender implements EmailSender {
  constructor(
    private readonly apiKey: string,
    private readonly from: string,
    private readonly url: string = RESEND_URL,
  ) {}

  async send(message: EmailMessage): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

    let response: Response;
    try {
      response = await fetch(this.url, {
        method: "POST",
        signal: controller.signal,
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Content-Type": "application/json",
          // O Resend recusa chamadas sem User-Agent
          "User-Agent": "app193-api/1.0",
          ...(message.idempotencyKey ? { "Idempotency-Key": message.idempotencyKey } : {}),
        },
        body: JSON.stringify({
          from: this.from,
          to: [message.to],
          subject: message.subject,
          html: message.html,
          text: message.text,
        }),
      });
    } catch (error) {
      const timedOut = error instanceof Error && error.name === "AbortError";
      throw new EmailError(timedOut ? "Tempo esgotado ao enviar e-mail." : "Falha de rede ao enviar e-mail.");
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      // Não repete o corpo da requisição (tem o destinatário): só o motivo informado pelo Resend
      const body = (await response.json().catch(() => null)) as { message?: string } | null;
      throw new EmailError(`Resend recusou o envio (${response.status}): ${body?.message ?? "sem detalhe"}`, response.status);
    }
  }
}

/** Desenvolvimento sem chave: escreve o e-mail no console em vez de enviar. Nunca usado em produção. */
export class ConsoleSender implements EmailSender {
  async send(message: EmailMessage): Promise<void> {
    console.log(`\n[e-mail simulado] Para: ${message.to}\nAssunto: ${message.subject}\n${message.text}\n`);
  }
}

/**
 * Escolhe o envio conforme o ambiente:
 * - com RESEND_API_KEY e EMAIL_FROM: Resend;
 * - sem chave em desenvolvimento: console;
 * - sem chave em produção: null (as rotas que dependem de e-mail respondem 503).
 */
export function createEmailSender(): EmailSender | null {
  if (config.resendApiKey && config.emailFrom) {
    return new ResendSender(config.resendApiKey, config.emailFrom);
  }
  if (config.isProduction) return null;
  return new ConsoleSender();
}
