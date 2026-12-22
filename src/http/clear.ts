import { prisma } from '../libe/prisma'

/**
 * Apaga TODOS os dados do banco (uso apenas em desenvolvimento).
 *
 * Exige CONFIRM_CLEAR=yes para executar e nunca imprime dados pessoais,
 * apenas a contagem de registros restantes.
 *
 *   CONFIRM_CLEAR=yes npx tsx src/http/clear.ts
 */
async function clear() {
  if (process.env.CONFIRM_CLEAR !== 'yes') {
    console.error('Operação destrutiva. Defina CONFIRM_CLEAR=yes para apagar todos os dados.')
    process.exit(1)
  }

  await prisma.master.deleteMany()

  await prisma.vehicle.deleteMany()

  await prisma.status.deleteMany()
  await prisma.incidentResponse.deleteMany()
  await prisma.occurrence.deleteMany()

  await prisma.user.deleteMany()

  console.log('Registros restantes:', {
    users: await prisma.user.count(),
    master: await prisma.master.count(),
    vehicles: await prisma.vehicle.count(),
    occurrences: await prisma.occurrence.count(),
    status: await prisma.status.count(),
  })
}

clear().finally(() => prisma.$disconnect())
