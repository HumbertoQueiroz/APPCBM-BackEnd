import { PrismaClient } from "@prisma/client";

// Nunca registrar "query": o log do Prisma imprime os parâmetros das consultas
// (e-mails, CPFs, hashes de senha) no console.
export const prisma = new PrismaClient({
  log: ["warn", "error"],
});
