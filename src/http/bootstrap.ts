import { randomBytes } from "node:crypto";
import bcrypt from "bcrypt";
import { prisma } from "../libe/prisma";
import { recordAudit } from "./audit";
import { config } from "./config";

/**
 * Primeiro administrador de uma instalação nova (BOOTSTRAP_ADMIN_EMAIL).
 *
 * Só age quando ainda não existe nenhum administrador. A conta nasce com uma senha aleatória que ninguém
 * conhece e com o e-mail não confirmado: a pessoa entra no painel por "Esqueci a senha", recebe o código no
 * e-mail, define a própria senha e, com isso, confirma o e-mail. Nenhuma senha passa por variável de ambiente.
 * Os dados de cadastro ficam provisórios e podem ser corrigidos depois.
 */
export async function ensureBootstrapAdmin(
  log: { info: (msg: string) => void; warn: (msg: string) => void },
  email: string = config.bootstrapAdminEmail,
) {
  if (!email) return;

  const hasAdmin = await prisma.master.count({ where: { createdNewUser: true, user: { active: true } } });
  if (hasAdmin > 0) return;

  if (await prisma.user.findUnique({ where: { email }, select: { id: true } })) {
    log.warn(`BOOTSTRAP_ADMIN_EMAIL: já existe um usuário com ${email}, mas ele não é administrador. Nada foi alterado.`);
    return;
  }

  // CPF, telefone e matrícula são únicos no banco: valores provisórios que não colidem com cadastros reais
  const suffix = randomBytes(3).toString("hex");
  const created = await prisma.user.create({
    data: {
      userName: "Administrador do Sistema",
      cpf: `ADM${suffix}`,
      phone: `ADM${suffix}`,
      email,
      password: await bcrypt.hash(randomBytes(32).toString("hex"), config.bcryptRounds),
      addressStreet: "A preencher",
      addressNumber: "S/N",
      addressDistrict: "A preencher",
      addressCity: "Campo Verde",
      addressState: "MT",
      addressCEP: "78840-000",
      type: "ADM",
      MasterUser: { create: { matricula: `ADM-${suffix}`, position: "Administrador do sistema", createdNewUser: true } },
    },
    select: { id: true },
  });

  await recordAudit({
    action: "ADMIN_INICIAL_CRIADO",
    actorName: "Sistema",
    entity: "Usuário",
    entityId: created.id,
    subject: email,
  });
  log.info(
    `Primeiro administrador criado para ${email}. Para entrar, use "Esqueci a senha" no painel: o código chega nesse e-mail.`,
  );
}
