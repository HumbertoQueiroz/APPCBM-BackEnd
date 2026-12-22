import { prisma } from "../libe/prisma";
import bcrypt from "bcrypt";

async function seed() {
  // Credenciais do administrador inicial vêm do ambiente (.env), nunca do código.
  const adminEmail = process.env.SEED_ADMIN_EMAIL;
  const adminPassword = process.env.SEED_ADMIN_PASSWORD;
  if (!adminEmail || !adminPassword) {
    console.error("Defina SEED_ADMIN_EMAIL e SEED_ADMIN_PASSWORD no arquivo .env antes de executar o seed.");
    process.exit(1);
  }

  const hashPassword = await bcrypt.hash(adminPassword, 6);
  await prisma.user.create({
    data: {
      userName: "Admin",
      cpf: "00000000000",
      phone: "0000000000000",
      email: adminEmail.toLowerCase(),
      password: hashPassword,
      addressStreet: "teste",
      addressNumber: "1323",
      addressDistrict: "tegfv",
      addressCity: "ygsygvsy",
      addressState: "udhiughg",
      addressCEP: "78844548",
      addressComp: "yudgsbbb",
      addressIbge: "78522135",
      type: "ADM",
      MasterUser: {
        create: {
          matricula: "1234567989",
          position: "Tenente",
          createdNewUser: true,
          createdByUserId: 1,
        },
      },
    },
  });

  // await prisma.vehicle.create({
  //   data: {
  //     id:1,
  //     placa: 'Caio54165',
  //     type: 'Ambulância',
  //     model: 'Citroen - van',
  //     description: 'van',
  //     userId: 1,
  //   },
  // })

  await prisma.$disconnect();

  return;
}

seed();
