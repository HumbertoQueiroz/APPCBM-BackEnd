import type { FastifyReply, FastifyRequest } from "fastify";
import { prisma } from "../libe/prisma";
import { forbidden, unauthorized } from "./errors";

export type Role = "CIDADAO" | "ATENDENTE" | "ADMIN";

export interface AuthUser {
  id: number;
  email: string;
  name: string;
  role: Role;
}

declare module "fastify" {
  interface FastifyRequest {
    auth: AuthUser;
  }
}

declare module "@fastify/jwt" {
  interface FastifyJWT {
    payload: { sub: string; iat?: number };
    user: { sub: string; iat?: number };
  }
}

/** Perfil derivado do cadastro: sem registro Master é cidadão; com Master, administrador se puder criar usuários. */
export function roleFromMaster(master: { createdNewUser: boolean } | null | undefined): Role {
  if (!master) return "CIDADAO";
  return master.createdNewUser ? "ADMIN" : "ATENDENTE";
}

/** Carrega o usuário ativo com perfil atualizado (um bloqueio ou mudança de perfil vale na hora). */
export async function loadAuthUser(userId: number, issuedAt?: number): Promise<AuthUser | null> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      email: true,
      userName: true,
      active: true,
      passwordChangedAt: true,
      MasterUser: { select: { createdNewUser: true }, take: 1 },
    },
  });
  if (!user || !user.active) return null;
  // Token emitido antes da última troca de senha (em segundos) não vale mais
  if (issuedAt !== undefined && user.passwordChangedAt && issuedAt < Math.floor(user.passwordChangedAt.getTime() / 1000)) {
    return null;
  }
  return {
    id: user.id,
    email: user.email,
    name: user.userName,
    role: roleFromMaster(user.MasterUser[0]),
  };
}

/** Exige token válido e carrega `request.auth`. */
export async function authenticate(request: FastifyRequest, _reply: FastifyReply) {
  try {
    await request.jwtVerify();
  } catch {
    throw unauthorized();
  }
  const userId = Number(request.user.sub);
  const authUser = Number.isInteger(userId) ? await loadAuthUser(userId, request.user.iat) : null;
  if (!authUser) throw unauthorized();
  request.auth = authUser;
}

/** Exige um dos perfis informados (usar depois de `authenticate`). */
export function requireRoles(...roles: Role[]) {
  return async (request: FastifyRequest, _reply: FastifyReply) => {
    if (!roles.includes(request.auth.role)) throw forbidden();
  };
}

export const PANEL_ROLES: Role[] = ["ATENDENTE", "ADMIN"];
