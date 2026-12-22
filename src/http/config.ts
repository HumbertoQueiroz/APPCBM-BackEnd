import { randomBytes } from "node:crypto";

const nodeEnv = process.env.NODE_ENV ?? "development";
const isTest = nodeEnv === "test" || Boolean(process.env.VITEST);
const isProduction = nodeEnv === "production";

function resolveJwtSecret(): string {
  const secret = process.env.JWT_SECRET;
  if (secret && secret.length >= 32) return secret;

  if (isProduction) {
    throw new Error(
      "Defina JWT_SECRET (mínimo 32 caracteres) no ambiente de produção.",
    );
  }
  if (!isTest) {
    console.warn(
      "JWT_SECRET não definida: usando um segredo temporário. As sessões deixam de valer quando a API reinicia.",
    );
  }
  return randomBytes(48).toString("hex");
}

// TRUST_PROXY: "true" confia em qualquer proxy (o IP vem do início do X-Forwarded-For, que o cliente
// pode forjar); um número N confia só nos N últimos saltos, o que é o certo atrás de um proxy
// conhecido como o da Railway (TRUST_PROXY=1). Vazio ou "false": não confia.
function resolveTrustProxy(): boolean | ((address: string, hop: number) => boolean) {
  const value = (process.env.TRUST_PROXY ?? "").trim();
  if (value === "true") return true;
  const hops = Number(value);
  // Mesma regra do proxy-addr para um número: confia nos `hops` saltos mais próximos da API
  return Number.isInteger(hops) && hops > 0 ? (_address, hop) => hop < hops : false;
}

function numberFromEnv(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

export const config = {
  nodeEnv,
  isTest,
  isProduction,
  port: numberFromEnv("PORT", 8080),
  jwtSecret: resolveJwtSecret(),

  // Validade da sessão. Cidadão: 30 dias (RN11). Painel: 12 h (valor a validar com o CBM).
  citizenTokenTtl: process.env.CITIZEN_TOKEN_TTL ?? "30d",
  panelTokenTtl: process.env.PANEL_TOKEN_TTL ?? "12h",

  // Custo do bcrypt (recomendado >= 10)
  bcryptRounds: numberFromEnv("BCRYPT_ROUNDS", 12),

  // Origens permitidas no CORS, separadas por vírgula. Em produção é obrigatório
  // informar; em desenvolvimento, sem a variável, todas as origens são aceitas.
  corsOrigins: (process.env.CORS_ORIGINS ?? "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean),
  trustProxy: resolveTrustProxy(),

  // Tentativas de login por minuto e por IP
  loginRateLimit: numberFromEnv("LOGIN_RATE_LIMIT", isTest ? 1000 : 10),
  // Limite geral por minuto e por IP
  globalRateLimit: numberFromEnv("GLOBAL_RATE_LIMIT", isTest ? 100000 : 300),

  // Duplicidade de ocorrências (RN02). Critérios provisórios: a definir com o CBM.
  duplicateRadiusMeters: numberFromEnv("DUPLICATE_RADIUS_METERS", 200),
  duplicateWindowMinutes: numberFromEnv("DUPLICATE_WINDOW_MINUTES", 15),

  // Envio de e-mail pelo Resend (https://resend.com). EMAIL_FROM precisa usar um
  // domínio verificado no Resend, ex.: "App193 <nao-responda@seudominio.com.br>".
  resendApiKey: process.env.RESEND_API_KEY ?? "",
  emailFrom: process.env.EMAIL_FROM ?? "",

  // Redefinição de senha: validade do código, tentativas e intervalo entre pedidos
  passwordResetTtlMinutes: numberFromEnv("PASSWORD_RESET_TTL_MINUTES", 30),
  passwordResetMaxAttempts: numberFromEnv("PASSWORD_RESET_MAX_ATTEMPTS", 5),
  passwordResetCooldownSeconds: numberFromEnv("PASSWORD_RESET_COOLDOWN_SECONDS", isTest ? 1 : 60),

  // Bloqueio por conta no login do painel: LOGIN_LOCK_MAX_FAILURES falhas em LOGIN_LOCK_WINDOW_MINUTES
  // bloqueiam a conta por LOGIN_LOCK_MINUTES (curto: o atendente não pode ficar fora numa emergência)
  loginLockMaxFailures: numberFromEnv("LOGIN_LOCK_MAX_FAILURES", 5),
  loginLockWindowMinutes: numberFromEnv("LOGIN_LOCK_WINDOW_MINUTES", 15),
  loginLockMinutes: numberFromEnv("LOGIN_LOCK_MINUTES", 5),

  // Confirmação de e-mail: validade do código (as tentativas e o intervalo entre pedidos seguem os da senha)
  emailVerificationTtlMinutes: numberFromEnv("EMAIL_VERIFICATION_TTL_MINUTES", 30),
  // Convite de quem é cadastrado no painel: o código para criar a própria senha vale por mais tempo
  inviteTtlHours: numberFromEnv("INVITE_TTL_HOURS", 48),
  // Endereço do painel, usado no link do convite (padrão: a primeira origem do CORS)
  panelUrl: (process.env.PANEL_URL ?? process.env.CORS_ORIGINS?.split(",")[0] ?? "http://localhost:3000").trim().replace(/\/+$/, ""),

  // Primeiro administrador: criado na subida da API quando não há nenhum. Sem senha conhecida: a pessoa
  // define a senha pelo "Esqueci a senha" do painel, o que também confirma o e-mail.
  bootstrapAdminEmail: (process.env.BOOTSTRAP_ADMIN_EMAIL ?? "").trim().toLowerCase(),

  // Abrir o mesmo detalhe de novo dentro deste intervalo não gera outro registro de visualização
  auditViewDedupMinutes: numberFromEnv("AUDIT_VIEW_DEDUP_MINUTES", 30),

  // Meta de tempo de resposta (minutos) usada nos indicadores (valor a validar com o CBM)
  responseTargetMinutes: numberFromEnv("RESPONSE_TARGET_MINUTES", 15),

  // Retenção (LGPD): meses depois do encerramento para anonimizar quem ligou. Sem valor, nada é apagado.
  retentionMonths: numberFromEnv("RETENTION_MONTHS", 0),
} as const;
