import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../http/app";
import { prisma } from "../libe/prisma";
import { PASSWORD, actor, createVehicle, markEmailVerified, occurrenceBody, resetDb, validCpf } from "./helpers";

let app: FastifyInstance;

beforeAll(async () => {
  app = await buildApp();
});
afterAll(async () => {
  await app.close();
  await prisma.$disconnect();
});
beforeEach(resetDb);

type Headers = { authorization: string };
const call = (method: "GET" | "POST" | "PATCH", url: string, headers?: Headers, payload?: unknown) =>
  app.inject({ method, url, headers, payload: payload as object | undefined });

const citizenBody = (overrides: Record<string, unknown> = {}) => ({
  userName: "Maria Aparecida Souza",
  cpf: validCpf(777),
  phone: "(66) 99911-2233",
  email: "maria@exemplo.com",
  password: PASSWORD,
  addressStreet: "Rua das Palmeiras",
  addressNumber: "101",
  addressDistrict: "Centro",
  addressCity: "Campo Verde",
  addressState: "MT",
  addressCEP: "78840-000",
  acceptTerms: true,
  ...overrides,
});

const internalBody = (overrides: Record<string, unknown> = {}) => ({
  userName: "Henrique Duarte Silva",
  cpf: validCpf(901),
  phone: "(66) 99777-1000",
  email: "henrique@cbm.mt.gov.br",
  password: PASSWORD,
  addressStreet: "Rua do Quartel",
  addressNumber: "10",
  addressDistrict: "Centro",
  addressCity: "Campo Verde",
  addressState: "MT",
  addressCEP: "78840-000",
  matricula: "123456",
  position: "Sargento",
  role: "ATENDENTE",
  ...overrides,
});

const vehicleBody = (overrides: Record<string, unknown> = {}) => ({
  placa: "ABC1D23",
  prefix: "ABT-01",
  type: "Auto Bomba Tanque",
  model: "Atego",
  ...overrides,
});

const long = (n: number, char = "a") => char.repeat(n);

describe("relatório: filtros e datas (C-10)", () => {
  it("situação inexistente ou herdada do Object (toString, constructor, __proto__) responde 400, não 500", async () => {
    const admin = await actor(app, "ADMIN");
    for (const status of ["toString", "constructor", "__proto__", "xyz", "hasOwnProperty"]) {
      const res = await call("GET", `/reports/occurrences?status=${status}`, admin.headers);
      expect(res.statusCode, status).toBe(400);
      expect(res.json().message).toBe("Status inválido.");
    }
    // Igual à lista de ocorrências
    expect((await call("GET", "/occurrences?status=toString", admin.headers)).statusCode).toBe(400);
    // Situações válidas continuam funcionando
    for (const status of ["FINALIZADO", "FINALIZADO,CANCELADA", "all", "open"]) {
      expect((await call("GET", `/reports/occurrences?status=${status}`, admin.headers)).statusCode, status).toBe(200);
    }
  });

  it("datas impossíveis, fora de 1900–2100 ou com ano de 5–6 dígitos respondem 400 DATA_INVALIDA", async () => {
    const admin = await actor(app, "ADMIN");
    const bad = [
      "from=2026-13-45",
      "from=2026-02-31&to=2026-03-01",
      "to=2026-02-30",
      "from=2026-02-29",
      "from=2026-00-10",
      "from=2026-04-31",
      "from=275760-01-01",
      "from=20266-01-01",
      "from=1899-12-31",
      "to=2101-01-01",
      "from=abc",
      "from=NaN",
      "from=1",
      "from=2026-13-01T00:00:00Z",
      "from=20266-01-01T00:00:00Z",
    ];
    for (const query of bad) {
      const res = await call("GET", `/reports/occurrences?${query}`, admin.headers);
      expect(res.statusCode, query).toBe(400);
      expect(res.json().code, query).toBe("DATA_INVALIDA");
    }
  });

  it("aceita datas válidas (inclusive 29/02 de ano bissexto e data e hora ISO)", async () => {
    const admin = await actor(app, "ADMIN");
    for (const query of ["from=2028-02-29&to=2028-03-01", "from=1900-01-01&to=2100-12-31", "from=2026-11-25T10:00:00Z", "from=2026-11-25T10:00:00.000-04:00"]) {
      const res = await call("GET", `/reports/occurrences?${query}`, admin.headers);
      expect(res.statusCode, query).toBe(200);
    }
    const day = (await call("GET", "/reports/occurrences?from=2026-11-25&to=2026-11-25", admin.headers)).json();
    expect(day.filters.from).toBe("2026-11-25T04:00:00.000Z");
    expect(day.filters.to).toBe("2026-11-26T03:59:59.999Z");
  });

  it("a lista de ocorrências também recusa datas fora do período (400, não 500)", async () => {
    const staff = await actor(app, "ATENDENTE");
    for (const query of ["from=275760-01-01", "from=20266-01-01", "to=3000-01-01", "from=abc"]) {
      const res = await call("GET", `/occurrences?${query}`, staff.headers);
      expect(res.statusCode, query).toBe(400);
      expect(res.json().code).toBe("VALIDACAO");
    }
    expect((await call("GET", "/occurrences?from=2026-11-01&to=2026-11-30", staff.headers)).statusCode).toBe(200);
  });
});

describe("CSV em horário de Mato Grosso (C-14)", () => {
  it("escreve data e hora como dd/MM/yyyy HH:mm em America/Cuiaba, não em UTC", async () => {
    const admin = await actor(app, "ADMIN");
    const citizen = await actor(app, "CIDADAO");
    const make = (createdAt: string, lat: number) =>
      prisma.occurrence.create({
        data: { userId: citizen.user.id, natOco: "Afogamento", description: "x", hasVictim: false, geoLat: lat, geoLong: -55, createdAt: new Date(createdAt) },
      });
    const night = await make("2026-11-26T03:38:26.738Z", -15.1);
    const noon = await make("2026-11-25T15:30:00.000Z", -15.2);
    const midnight = await make("2026-11-26T04:00:00.000Z", -15.3);

    const csv = await call("GET", "/reports/occurrences?format=csv", admin.headers);
    const line = (id: number) => csv.body.split("\r\n").find((l) => l.startsWith(`${id};`)) ?? "";
    expect(line(night.id)).toContain(";25/11/2026 23:38;");
    expect(line(noon.id)).toContain(";25/11/2026 11:30;");
    expect(line(midnight.id)).toContain(";26/11/2026 00:00;");
    expect(csv.body).not.toContain("2026-11-26T03");
  });
});

describe("endereço completo na tela, no relatório e no CSV (C-19)", () => {
  it("junta rua, número, bairro e cidade com o ponto de referência", async () => {
    const staff = await actor(app, "ATENDENTE");
    const res = await call("POST", "/occurrences/manual", staff.headers, {
      callerName: "Pedro Lima",
      callerPhone: "(66) 99900-1122",
      ...occurrenceBody({
        addressLog: "Rua das Flores",
        addressNum: "12",
        addressBairro: "Centro",
        addressCity: "Campo Verde",
        addressFull: "Perto do mercado Z",
      }),
    });
    expect(res.statusCode, res.body).toBe(201);
    const expected = "Rua das Flores, 12 - Centro - Campo Verde (ref.: Perto do mercado Z)";
    const id = res.json().id as number;
    expect(res.json().address).toBe(expected);

    expect((await call("GET", `/occurrences/${id}`, staff.headers)).json().address).toBe(expected);
    const list = (await call("GET", "/occurrences", staff.headers)).json();
    expect(list.items.find((i: { id: number }) => i.id === id).address).toBe(expected);
    const report = (await call("GET", "/reports/occurrences", staff.headers)).json();
    expect(report.items.find((i: { id: number }) => i.id === id).address).toBe(expected);
    const csv = await call("GET", "/reports/occurrences?format=csv", staff.headers);
    expect(csv.body).toContain(expected);
  });

  it("no despacho, a viatura aparece junto do endereço completo (a tela usa o mesmo address)", async () => {
    const staff = await actor(app, "ATENDENTE");
    const admin = await actor(app, "ADMIN");
    const created = await call("POST", "/occurrences/manual", staff.headers, {
      callerName: "Pedro Lima",
      callerPhone: "(66) 99900-1122",
      ...occurrenceBody({ addressFull: "Sítio do Zé, porteira azul" }),
    });
    const vehicle = await createVehicle(admin.user.id);
    const res = await call("POST", `/occurrences/${created.json().id}/dispatch`, staff.headers, { vehicleIds: [vehicle.id] });
    expect(res.json().address).toBe("Rua H2, 1577 - Jardim Primavera (ref.: Sítio do Zé, porteira azul)");
  });

  it("só o ponto de referência, só o endereço estruturado, ou o texto completo que já repete tudo", async () => {
    const citizen = await actor(app, "CIDADAO");
    const staff = await actor(app, "ATENDENTE");
    const make = async (lat: number, fields: Record<string, unknown>) => {
      const res = await call("POST", "/create-occurrence", citizen.headers, {
        natOco: "Incêndio",
        hasVictim: false,
        geoLat: lat,
        geoLong: -55,
        ...fields,
      });
      expect(res.statusCode, res.body).toBe(201);
      return (await call("GET", `/occurrences/${res.json().id}`, staff.headers)).json().address as string;
    };
    expect(await make(-15.1, { addressFull: "Estrada do Rio Verde, km 12" })).toBe("Estrada do Rio Verde, km 12");
    expect(await make(-15.2, { addressLog: "Rua A", addressNum: "5", addressBairro: "Centro", addressCity: "Campo Verde", addressState: "MT" })).toBe(
      "Rua A, 5 - Centro - Campo Verde - MT",
    );
    // O aplicativo manda o endereço completo e os campos separados: não repete
    expect(
      await make(-15.3, {
        addressFull: "Rua A, 5, Centro, Campo Verde - MT",
        addressLog: "Rua A",
        addressNum: "5",
        addressBairro: "Centro",
        addressCity: "Campo Verde",
      }),
    ).toBe("Rua A, 5, Centro, Campo Verde - MT");
  });
});

describe("viaturas: limites e placa (C-21)", () => {
  it("normaliza a placa (maiúsculas, sem hífen) e aceita os padrões antigo e Mercosul", async () => {
    const admin = await actor(app, "ADMIN");
    const a = await call("POST", "/vehicles", admin.headers, vehicleBody({ placa: "abc-1d23", prefix: "V1" }));
    expect(a.statusCode, a.body).toBe(201);
    expect(a.json().placa).toBe("ABC1D23");
    const b = await call("POST", "/vehicles", admin.headers, vehicleBody({ placa: "abc1234", prefix: "V2" }));
    expect(b.statusCode, b.body).toBe(201);
    expect(b.json().placa).toBe("ABC1234");
  });

  it("recusa placa fora do padrão: só números, sem letras, tamanho errado ou símbolo", async () => {
    const admin = await actor(app, "ADMIN");
    let n = 0;
    for (const placa of ["1234567", "AAAAAAA", "ABC123", "ABC12345", "AB1C234", "ABC1D2", "ABC😀D23", "A-B-C-1-2-3-4-5", "ABC1D2!"]) {
      n += 1;
      const res = await call("POST", "/vehicles", admin.headers, vehicleBody({ placa, prefix: `P${n}` }));
      expect(res.statusCode, placa).toBe(400);
      expect(res.json()).toMatchObject({ code: "VALIDACAO", field: "placa" });
    }
  });

  it("limita prefixo (30), tipo (60), modelo (60) e observações (500), no cadastro e na edição", async () => {
    const admin = await actor(app, "ADMIN");
    const over: [string, number][] = [["prefix", 31], ["type", 61], ["model", 61], ["description", 501]];
    for (const [field, size] of over) {
      const res = await call("POST", "/vehicles", admin.headers, vehicleBody({ [field]: long(size) }));
      expect(res.statusCode, field).toBe(400);
      expect(res.json(), field).toMatchObject({ code: "VALIDACAO", field });
      expect(res.json().message).toBe(`${{ prefix: "O prefixo", type: "O tipo", model: "O modelo", description: "A descrição" }[field]} deve ter no máximo ${size - 1} caracteres.`);
    }

    const ok = await call("POST", "/vehicles", admin.headers, vehicleBody({ prefix: long(30), type: long(60), model: long(60), description: long(500) }));
    expect(ok.statusCode, ok.body).toBe(201);

    for (const [field, size] of over) {
      const res = await call("PATCH", `/vehicles/${ok.json().id}`, admin.headers, { [field]: long(size) });
      expect(res.statusCode, `PATCH ${field}`).toBe(400);
      expect(res.json().field).toBe(field);
    }
  });

  it("texto só de caracteres invisíveis no tipo ou prefixo é recusado", async () => {
    const admin = await actor(app, "ADMIN");
    const res = await call("POST", "/vehicles", admin.headers, vehicleBody({ type: "​​" }));
    expect(res.statusCode).toBe(400);
    expect(res.json().field).toBe("type");
    expect((await call("POST", "/vehicles", admin.headers, vehicleBody({ prefix: "​​" }))).statusCode).toBe(400);
  });
});

describe("senha de 8 a 72 caracteres (C-22)", () => {
  const tooLong = `Aa1!${long(69)}`; // 73
  const limit = `Aa1!${long(68)}`; // 72

  it("cadastro do cidadão", async () => {
    const res = await call("POST", "/create-user", undefined, citizenBody({ password: tooLong }));
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ message: "A senha deve ter no máximo 72 caracteres.", code: "SENHA_FRACA" });
    expect((await call("POST", "/create-user", undefined, citizenBody({ password: limit }))).statusCode).toBe(201);
  });

  it("a senha de 72 caracteres entra inteira (nada é ignorado em silêncio)", async () => {
    await call("POST", "/create-user", undefined, citizenBody({ password: limit }));
    await markEmailVerified("maria@exemplo.com");
    const wrongTail = `${limit.slice(0, 71)}Z`;
    expect((await call("POST", "/login-user", undefined, { email: "maria@exemplo.com", password: limit })).statusCode).toBe(200);
    expect((await call("POST", "/login-user", undefined, { email: "maria@exemplo.com", password: wrongTail })).statusCode).toBe(401);
  });

  it("acentos e emojis contam por byte: mais de 72 bytes é recusado", async () => {
    const res = await call("POST", "/create-user", undefined, citizenBody({ password: `Aa1!${long(40, "é")}` }));
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe("SENHA_FRACA");
    expect(res.json().message).toMatch(/72/);
  });

  it("troca pelo próprio usuário, criação e redefinição pelo administrador", async () => {
    const admin = await actor(app, "ADMIN");
    const staff = await actor(app, "ATENDENTE");

    const change = await call("POST", "/me/password", staff.headers, { currentPassword: PASSWORD, newPassword: tooLong });
    expect(change.statusCode).toBe(400);
    expect(change.json().code).toBe("SENHA_FRACA");

    const create = await call("POST", "/admin/users", admin.headers, internalBody({ password: tooLong }));
    expect(create.statusCode).toBe(400);
    expect(create.json().code).toBe("SENHA_FRACA");

    const reset = await call("PATCH", `/admin/users/${staff.user.id}`, admin.headers, { newPassword: tooLong });
    expect(reset.statusCode).toBe(400);
    expect(reset.json().code).toBe("SENHA_FRACA");
    expect((await call("PATCH", `/admin/users/${staff.user.id}`, admin.headers, { newPassword: limit })).statusCode).toBe(200);
  });

  it("limita os campos do cadastro do cidadão (rua, bairro, cidade, complemento 255; número e estado 50; CEP 10)", async () => {
    const over: [string, number][] = [
      ["addressStreet", 256],
      ["addressDistrict", 256],
      ["addressCity", 256],
      ["addressComp", 256],
      ["addressNumber", 51],
      ["addressState", 51],
      ["addressCEP", 11],
    ];
    for (const [field, size] of over) {
      const res = await call("POST", "/create-user", undefined, citizenBody({ [field]: long(size, "1") }));
      expect(res.statusCode, field).toBe(400);
      expect(res.json(), field).toMatchObject({ code: "VALIDACAO", field });
    }
    const ok = await call(
      "POST",
      "/create-user",
      undefined,
      citizenBody({ addressStreet: long(255), addressDistrict: long(255), addressCity: long(255), addressComp: long(255), addressNumber: long(50), addressState: long(50), addressCEP: "78.840-000" }),
    );
    expect(ok.statusCode, ok.body).toBe(201);
  });
});

describe("cadastro do cidadão: nome completo (C-27)", () => {
  const status = async (userName: string) => (await call("POST", "/create-user", undefined, citizenBody({ userName }))).statusCode;

  it("aceita nome e sobrenome, com acento, apóstrofo, hífen, ponto e outros alfabetos", async () => {
    let n = 0;
    for (const userName of ["Ana Paz", "Li Wei", "Maria Aparecida Souza", "João D'Ávila", "Jean-Luc Picard", "Dr. João", "Наталья Иванова", "山田 花子", "  Maria   Souza  "]) {
      n += 1;
      const res = await call("POST", "/create-user", undefined, citizenBody({ userName, cpf: validCpf(800 + n), phone: `669991122${n}0`.slice(0, 11), email: `n${n}@exemplo.com` }));
      expect(res.statusCode, userName).toBe(201);
    }
  });

  it("recusa número, emoji, uma palavra só, símbolos, nomes curtos (menos de 5) e longos (mais de 50)", async () => {
    for (const userName of ["12345678", "aaaaaaaa", "Fernanda", "😀😀😀😀", "😀 😀 😀", "Maria 😀", "Ana 2º Souza", "A B", "Jo Á", "Maria@Souza Lima", "Ana_Paz Lima", "​​​​​​​​", `${long(26)} ${long(25)}`]) {
      const res = await call("POST", "/create-user", undefined, citizenBody({ userName }));
      expect(res.statusCode, userName).toBe(400);
      expect(res.json(), userName).toMatchObject({ code: "VALIDACAO", field: "userName" });
    }
    expect(await status(`${long(25)} ${long(24)}`)).toBe(201);
  });

  it("a regra do nome é só do cadastro do cidadão (o usuário interno segue a regra própria)", async () => {
    const admin = await actor(app, "ADMIN");
    const res = await call("POST", "/admin/users", admin.headers, internalBody({ userName: "Fernanda1" }));
    expect(res.statusCode, res.body).toBe(201);
  });
});

describe("cadastro repetido (C-12)", () => {
  it("e-mail, CPF e telefone repetidos dão a mesma resposta genérica; as demais validações continuam específicas", async () => {
    await call("POST", "/create-user", undefined, citizenBody());
    const generic = {
      message: "Não foi possível concluir o cadastro. Se você já tem conta, entre ou recupere a senha.",
      code: "CADASTRO_NAO_CONCLUIDO",
    };
    expect((await call("POST", "/create-user", undefined, citizenBody({ cpf: validCpf(778), phone: "66988887777" }))).json()).toEqual(generic);
    expect((await call("POST", "/create-user", undefined, citizenBody({ email: "outro@exemplo.com", phone: "66988887777" }))).json()).toEqual(generic);
    expect((await call("POST", "/create-user", undefined, citizenBody({ email: "outro@exemplo.com", cpf: validCpf(778) }))).json()).toEqual(generic);

    expect((await call("POST", "/create-user", undefined, citizenBody({ cpf: "11111111111" }))).json().code).toBe("CPF_INVALIDO");
    expect((await call("POST", "/create-user", undefined, citizenBody({ password: "fraca" }))).json().code).toBe("SENHA_FRACA");
    expect((await call("POST", "/create-user", undefined, citizenBody({ phone: "123" }))).json().code).toBe("TELEFONE_INVALIDO");
  });

  it("dois cadastros iguais ao mesmo tempo: um é criado e o outro recebe a resposta genérica (corrida no índice único)", async () => {
    const send = () => call("POST", "/create-user", undefined, citizenBody());
    const results = await Promise.all([send(), send(), send()]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([201, 409, 409]);
    for (const res of results.filter((r) => r.statusCode === 409)) expect(res.json().code).toBe("CADASTRO_NAO_CONCLUIDO");
    expect(await prisma.user.count()).toBe(1);
  });
});

describe("usuário interno: limites e formatos (C-23)", () => {
  it("limita nome (50), cargo (60), rua (150), número (20), bairro (80) e cidade (80)", async () => {
    const admin = await actor(app, "ADMIN");
    const over: [string, number][] = [
      ["userName", 51],
      ["position", 61],
      ["addressStreet", 151],
      ["addressNumber", 21],
      ["addressDistrict", 81],
      ["addressCity", 81],
    ];
    for (const [field, size] of over) {
      const res = await call("POST", "/admin/users", admin.headers, internalBody({ [field]: long(size) }));
      expect(res.statusCode, field).toBe(400);
      expect(res.json(), field).toMatchObject({ code: "VALIDACAO", field });
    }
    const ok = await call(
      "POST",
      "/admin/users",
      admin.headers,
      internalBody({ userName: long(50), position: long(60), addressStreet: long(150), addressNumber: long(20), addressDistrict: long(80), addressCity: long(80) }),
    );
    expect(ok.statusCode, ok.body).toBe(201);
  });

  it("CEP com 8 dígitos (a máscara é aceita) e UF com 2 letras", async () => {
    const admin = await actor(app, "ADMIN");
    for (const addressCEP of ["abc", "1234567", "123456789", "78840-00a", long(5000, "1"), "😀8840-000"]) {
      const res = await call("POST", "/admin/users", admin.headers, internalBody({ addressCEP }));
      expect(res.statusCode, addressCEP.slice(0, 12)).toBe(400);
      expect(res.json().field).toBe("addressCEP");
    }
    for (const addressState of ["12", "M", "MTT", "M1", "😀😀", ""]) {
      const res = await call("POST", "/admin/users", admin.headers, internalBody({ addressState }));
      expect(res.statusCode, addressState).toBe(400);
      expect(res.json().field).toBe("addressState");
    }
    const ok = await call("POST", "/admin/users", admin.headers, internalBody({ addressCEP: "78840000", addressState: "mt" }));
    expect(ok.statusCode, ok.body).toBe(201);
    const saved = await prisma.user.findUniqueOrThrow({ where: { email: "henrique@cbm.mt.gov.br" } });
    expect(saved).toMatchObject({ addressCEP: "78840-000", addressState: "MT" });
  });

  it("matrícula só com dígitos (3 a 20): recusa letras, emoji e símbolos em vez de descartá-los", async () => {
    const admin = await actor(app, "ADMIN");
    for (const matricula of ["1e3", "12a34", "😀123", "12", "1".repeat(21), "abc", "12/34", "#1234"]) {
      const res = await call("POST", "/admin/users", admin.headers, internalBody({ matricula }));
      expect(res.statusCode, matricula).toBe(400);
      expect(res.json().code, matricula).toBe("MATRICULA_INVALIDA");
    }
    const ok = await call("POST", "/admin/users", admin.headers, internalBody({ matricula: "123.456-7" }));
    expect(ok.statusCode, ok.body).toBe(201);
    expect(ok.json().matricula).toBe("1234567");
  });

  it("CPF e telefone com letras, emoji ou símbolos são recusados (nada é descartado em silêncio)", async () => {
    const admin = await actor(app, "ADMIN");
    const badCpf = await call("POST", "/admin/users", admin.headers, internalBody({ cpf: `abc${validCpf(901)}xyz` }));
    expect(badCpf.statusCode).toBe(400);
    expect(badCpf.json().code).toBe("CPF_INVALIDO");
    expect((await call("POST", "/admin/users", admin.headers, internalBody({ cpf: `😀${validCpf(901)}` }))).json().code).toBe("CPF_INVALIDO");

    for (const phone of ["66abc999990001", "(66) 99777-100😀", "66 99777#1000", "6699777100x"]) {
      const res = await call("POST", "/admin/users", admin.headers, internalBody({ phone }));
      expect(res.statusCode, phone).toBe(400);
      expect(res.json().code, phone).toBe("TELEFONE_INVALIDO");
    }
  });

  it("telefone: DDD de 11 a 99 e sem todos os dígitos iguais (cadastro do cidadão, usuário interno e chamado manual)", async () => {
    const admin = await actor(app, "ADMIN");
    const staff = await actor(app, "ATENDENTE");
    for (const phone of ["00000000000", "11111111111", "(00) 99999-9999", "(10) 99999-9999", "(01) 3411-2233", "6666666666", "(55) 5555-5555"]) {
      const user = await call("POST", "/create-user", undefined, citizenBody({ phone }));
      expect(user.statusCode, `cidadão ${phone}`).toBe(400);
      expect(user.json().code).toBe("TELEFONE_INVALIDO");
      const internal = await call("POST", "/admin/users", admin.headers, internalBody({ phone }));
      expect(internal.statusCode, `interno ${phone}`).toBe(400);
      const manual = await call("POST", "/occurrences/manual", staff.headers, { callerName: "Pedro Lima", callerPhone: phone, ...occurrenceBody() });
      expect(manual.statusCode, `manual ${phone}`).toBe(400);
      expect(manual.json().code).toBe("TELEFONE_INVALIDO");
    }
    // Telefones reais continuam valendo (celular, fixo e com +55)
    const valid = [["(11) 99999-9999", "11999999999"], ["(66) 3411-2233", "6634112233"], ["+55 66 99888-7766", "66998887766"]];
    for (const [index, [phone, saved]] of valid.entries()) {
      const manual = await call("POST", "/occurrences/manual", staff.headers, {
        callerName: "Pedro Lima",
        callerPhone: phone,
        ...occurrenceBody({ geoLat: -15.1 - index * 0.1, addressLog: phone }),
      });
      expect(manual.statusCode, phone).toBe(201);
      expect((await prisma.occurrence.findUniqueOrThrow({ where: { id: manual.json().id } })).callerPhone).toBe(saved);
    }
  });

  it("latitude e longitude juntas ou nenhuma (COORDENADAS_INCOMPLETAS)", async () => {
    const staff = await actor(app, "ATENDENTE");
    const citizen = await actor(app, "CIDADAO");
    const manual = (overrides: Record<string, unknown>) =>
      call("POST", "/occurrences/manual", staff.headers, { callerName: "Pedro Lima", callerPhone: "(66) 99900-1122", ...occurrenceBody(overrides) });

    for (const overrides of [{ geoLong: undefined }, { geoLat: undefined }]) {
      const res = await manual(overrides);
      expect(res.statusCode).toBe(400);
      expect(res.json().code).toBe("COORDENADAS_INCOMPLETAS");
    }
    const app1 = await call("POST", "/create-occurrence", citizen.headers, occurrenceBody({ geoLong: undefined }));
    expect(app1.statusCode).toBe(400);
    expect(app1.json().code).toBe("COORDENADAS_INCOMPLETAS");
    expect(await prisma.occurrence.count()).toBe(0);

    // As duas, ou nenhuma (com endereço), continuam valendo
    expect((await manual({})).statusCode).toBe(201);
    expect((await manual({ geoLat: undefined, geoLong: undefined, addressLog: "Rua do Sítio" })).statusCode).toBe(201);
  });
});

describe("alteração de usuário interno sem campo válido (C-26)", () => {
  it("corpo vazio, sem campos conhecidos ou com senha só de espaços não responde 200", async () => {
    const admin = await actor(app, "ADMIN");
    const staff = await actor(app, "ATENDENTE");
    const patch = (payload: object) => call("PATCH", `/admin/users/${staff.user.id}`, admin.headers, payload);

    for (const payload of [{}, { foo: 1 }, { userName: undefined }]) {
      const res = await patch(payload);
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
      expect(res.json().code).toBe("SEM_ALTERACAO");
    }
    const blank = await patch({ newPassword: "     " });
    expect(blank.statusCode).toBe(400);
    expect(blank.json()).toMatchObject({ code: "VALIDACAO", field: "newPassword" });
    // A senha antiga continua valendo
    expect((await app.inject({ method: "POST", url: "/login-admin", payload: { email: staff.user.email, password: PASSWORD } })).statusCode).toBe(200);

    expect((await patch({ position: "Subtenente" })).statusCode).toBe(200);
  });

  it("limita e valida os campos da edição (cargo, matrícula, telefone)", async () => {
    const admin = await actor(app, "ADMIN");
    const staff = await actor(app, "ATENDENTE");
    const patch = (payload: object) => call("PATCH", `/admin/users/${staff.user.id}`, admin.headers, payload);
    expect((await patch({ position: long(61) })).statusCode).toBe(400);
    expect((await patch({ matricula: "12a34" })).json().code).toBe("MATRICULA_INVALIDA");
    expect((await patch({ phone: "00000000000" })).json().code).toBe("TELEFONE_INVALIDO");
    expect((await patch({ matricula: "9876", phone: "(66) 98888-7766" })).statusCode).toBe(200);
  });
});
