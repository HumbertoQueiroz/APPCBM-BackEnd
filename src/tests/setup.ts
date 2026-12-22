// Os testes APAGAM todos os dados do banco. Por segurança, só rodam contra um banco
// informado em TEST_DATABASE_URL cujo nome contenha "test" ou "verify".
const url = process.env.TEST_DATABASE_URL;
if (!url) {
  throw new Error(
    "Defina TEST_DATABASE_URL com um banco exclusivo para testes (os testes apagam todos os dados).",
  );
}
const dbName = new URL(url).pathname.slice(1);
if (!/test|verify/i.test(dbName)) {
  throw new Error(`O banco de testes "${dbName}" precisa ter "test" ou "verify" no nome.`);
}

process.env.DATABASE_URL = url;
process.env.NODE_ENV = "test";
process.env.BCRYPT_ROUNDS = "4";
