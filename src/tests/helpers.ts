import bcrypt from "bcrypt";
import type { FastifyInstance } from "fastify";
import { prisma } from "../libe/prisma";

export const PASSWORD = "Senha@123";

let sequence = 0;
const next = () => ++sequence;

/** Gera um CPF válido (dígitos verificadores corretos) a partir de um número. */
export function validCpf(seed: number): string {
  const base = String(100000000 + seed).slice(0, 9).split('').map(Number);
  const digit = (nums: number[]) => {
    const sum = nums.reduce((acc, n, i) => acc + n * (nums.length + 1 - i), 0);
    const result = (sum * 10) % 11;
    return result === 10 ? 0 : result;
  };
  const d1 = digit(base);
  const d2 = digit([...base, d1]);
  return [...base, d1, d2].join('');
}

/** Simula a confirmação do e-mail (o fluxo do código é testado em emailVerification.test.ts). */
export async function markEmailVerified(email: string) {
  await prisma.user.update({ where: { email: email.toLowerCase() }, data: { emailVerifiedAt: new Date() } });
}

export async function resetDb() {
  await prisma.$executeRawUnsafe(
    'TRUNCATE TABLE "AuditLog","PasswordReset","EmailVerification","Status","IncidentResponseVehicle","IncidentResponse","Occurrence","Vehicle","Master","User" RESTART IDENTITY CASCADE',
  );
}

export async function createUser(options: { role?: "CIDADAO" | "ATENDENTE" | "ADMIN"; active?: boolean; emailVerified?: boolean } = {}) {
  const n = next();
  const role = options.role ?? "CIDADAO";
  const user = await prisma.user.create({
    data: {
      userName: `Usuario Teste ${n}`,
      cpf: validCpf(n),
      phone: `6699${String(1000000 + n)}`,
      email: `user${n}@teste.com`,
      password: await bcrypt.hash(PASSWORD, 4),
      addressStreet: "Rua A",
      addressNumber: "1",
      addressDistrict: "Centro",
      addressCity: "Campo Verde",
      addressState: "MT",
      addressCEP: "78840-000",
      active: options.active ?? true,
      emailVerifiedAt: options.emailVerified === false ? null : new Date(),
      ...(role !== "CIDADAO"
        ? {
            MasterUser: {
              create: {
                matricula: String(5000 + n),
                position: "Sargento",
                createdNewUser: role === "ADMIN",
              },
            },
          }
        : {}),
    },
  });
  return user;
}

export async function tokenFor(app: FastifyInstance, email: string, panel = false) {
  const res = await app.inject({
    method: "POST",
    url: panel ? "/login-admin" : "/login-user",
    payload: { email, password: PASSWORD },
  });
  if (res.statusCode !== 200) throw new Error(`login falhou: ${res.statusCode} ${res.body}`);
  return res.json().token as string;
}

export async function actor(app: FastifyInstance, role: "CIDADAO" | "ATENDENTE" | "ADMIN") {
  const user = await createUser({ role });
  const token = await tokenFor(app, user.email, role !== "CIDADAO");
  return { user, headers: { authorization: `Bearer ${token}` } };
}

export async function createVehicle(adminId: number, data: Partial<{ placa: string; prefix: string; status: "DISPONIVEL" | "EM_ATENDIMENTO" | "MANUTENCAO"; active: boolean }> = {}) {
  const n = next();
  return prisma.vehicle.create({
    data: {
      placa: data.placa ?? `TST${String(1000 + n)}`,
      prefix: data.prefix ?? `VTR-${n}`,
      type: "Auto Bomba",
      model: "Modelo",
      status: data.status ?? "DISPONIVEL",
      active: data.active ?? true,
      userId: adminId,
    },
  });
}

export const occurrenceBody = (overrides: Record<string, unknown> = {}) => ({
  natOco: "Incêndio",
  description: "Fogo na cozinha da casa",
  geoLat: -15.5457,
  geoLong: -55.1689,
  addressLog: "Rua H2",
  addressNum: "1577",
  addressBairro: "Jardim Primavera",
  hasVictim: false,
  ...overrides,
});
