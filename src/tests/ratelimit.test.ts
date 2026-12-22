import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// O limite é lido na importação da configuração: precisa ser definido antes dos imports
vi.hoisted(() => {
  process.env.LOGIN_RATE_LIMIT = "3";
});

import { buildApp } from "../http/app";
import { prisma } from "../libe/prisma";

describe("limite de tentativas de login", () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildApp();
  });
  afterAll(async () => {
    await app.close();
    await prisma.$disconnect();
  });

  it("depois de 3 tentativas no minuto responde 429 em português", async () => {
    const attempt = () =>
      app.inject({ method: "POST", url: "/login-user", payload: { email: "x@teste.com", password: "Errada@123" } });

    for (let i = 0; i < 3; i++) expect((await attempt()).statusCode).toBe(401);
    const blocked = await attempt();
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json().message).toMatch(/Muitas tentativas/);
  });
});
