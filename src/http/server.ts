import { prisma } from "../libe/prisma";
import { buildApp } from "./app";
import { ensureBootstrapAdmin } from "./bootstrap";
import { config } from "./config";

async function main() {
  const app = await buildApp();

  const shutdown = async () => {
    await app.close();
    await prisma.$disconnect();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);

  await ensureBootstrapAdmin(app.log);

  await app.listen({ port: config.port, host: "0.0.0.0" });
  console.log("HTTP server running!");
}

main().catch((error) => {
  console.error("Falha ao iniciar a API:", error instanceof Error ? error.message : error);
  process.exit(1);
});
