/**
 * Rotina de retenção (LGPD, art. 15 e 16). Uso:
 *
 *   RETENTION_MONTHS=60 npm run retencao              # simulação: só conta o que seria anonimizado
 *   RETENTION_MONTHS=60 npm run retencao -- --aplicar # grava
 *
 * - Chamados por telefone encerrados há mais de RETENTION_MONTHS meses: nome e telefone de quem ligou são
 *   substituídos ("Anonimizado"). O registro operacional (tipo, local, horários, viaturas) fica.
 * - Códigos de redefinição de senha com mais de 30 dias são apagados.
 *
 * O prazo é decisão do CBM. Sem RETENTION_MONTHS a rotina não faz nada.
 */
import { prisma } from "../libe/prisma";
import { recordAudit } from "./audit";
import { config } from "./config";

export async function applyRetention({ apply, months = config.retentionMonths, now = new Date() }: { apply: boolean; months?: number; now?: Date }) {
  if (!months || months <= 0) {
    return { skipped: true as const, reason: "RETENTION_MONTHS não definido: nada foi feito." };
  }
  const cutoff = new Date(now);
  cutoff.setMonth(cutoff.getMonth() - months);
  const resetCutoff = new Date(now.getTime() - 30 * 24 * 3600_000);

  const callerWhere = {
    source: "MANUAL" as const,
    closedAt: { lt: cutoff },
    statusOccurrence: { notIn: ["REGISTRADO" as const, "ATENDENDO" as const] },
    NOT: { callerName: "Anonimizado" },
  };
  const callers = await prisma.occurrence.count({ where: callerWhere });
  const resets = await prisma.passwordReset.count({ where: { createdAt: { lt: resetCutoff } } });

  if (apply) {
    await prisma.$transaction([
      prisma.occurrence.updateMany({ where: callerWhere, data: { callerName: "Anonimizado", callerPhone: null, callerCpf: null } }),
      prisma.passwordReset.deleteMany({ where: { createdAt: { lt: resetCutoff } } }),
      prisma.emailVerification.deleteMany({ where: { createdAt: { lt: resetCutoff } } }),
    ]);
    await recordAudit({
      action: "RETENCAO_APLICADA",
      details: { months, cutoff: cutoff.toISOString(), callersAnonymized: callers, passwordResetsDeleted: resets },
    });
  }
  return { skipped: false as const, applied: apply, months, cutoff, callers, resets };
}

if (require.main === module) {
  const apply = process.argv.includes("--aplicar");
  applyRetention({ apply })
    .then((result) => {
      if (result.skipped) console.log(result.reason);
      else {
        console.log(
          `${result.applied ? "Aplicado" : "Simulação (use --aplicar para gravar)"}: ` +
            `${result.callers} chamado(s) por telefone encerrado(s) antes de ${result.cutoff.toLocaleDateString("pt-BR")} ` +
            `e ${result.resets} código(s) de redefinição antigos.`,
        );
      }
    })
    .catch((error) => {
      console.error(error);
      process.exitCode = 1;
    })
    .finally(() => prisma.$disconnect());
}
