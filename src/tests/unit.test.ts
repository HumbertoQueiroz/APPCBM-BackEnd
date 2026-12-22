import { describe, expect, it } from "vitest";
import { computePriority } from "../domain/catalog";
import { distanceMeters } from "../domain/geo";
import { milestoneProblem } from "../domain/milestones";
import { addressText, parseStatusList } from "../domain/occurrenceDto";
import { escapeLike, normalizeText, searchIdFrom, stripInvisible } from "../domain/text";
import {
  PLATE_PATTERN,
  isFullName,
  isValidCPF,
  isValidPhone,
  maskCPF,
  normalizeMatricula,
  normalizePhone,
  normalizePlate,
  passwordProblem,
} from "../domain/validators";
import { validCpf } from "./helpers";

describe("validadores", () => {
  it("valida CPF pelos dígitos verificadores", () => {
    expect(isValidCPF("529.982.247-25")).toBe(true);
    expect(isValidCPF("529.982.247-26")).toBe(false);
    expect(isValidCPF("111.111.111-11")).toBe(false);
    expect(isValidCPF("123")).toBe(false);
    expect(isValidCPF(validCpf(42))).toBe(true);
  });

  it("valida telefone com 10 ou 11 dígitos", () => {
    expect(isValidPhone("(66) 99911-2233")).toBe(true);
    expect(isValidPhone("(66) 3411-2233")).toBe(true);
    expect(isValidPhone("99911-2233")).toBe(false);
  });

  it("exige senha forte (RN04)", () => {
    expect(passwordProblem("Senha@123")).toBeNull();
    expect(passwordProblem("senha@123")).toMatch(/maiúscula/);
    expect(passwordProblem("SENHA@123")).toMatch(/minúscula/);
    expect(passwordProblem("Senha@abc")).toMatch(/número/);
    expect(passwordProblem("Senha1234")).toMatch(/especial/);
    expect(passwordProblem("Se@1")).toMatch(/8 caracteres/);
  });

  it("mascara o CPF e normaliza a placa", () => {
    expect(maskCPF("52998224725")).toBe("***.982.247-**");
    expect(normalizePlate("abc-1d23")).toBe("ABC1D23");
  });

  it("recusa CPF com letras ou símbolos em vez de descartá-los", () => {
    expect(isValidCPF(`abc${validCpf(42)}xyz`)).toBe(false);
    expect(isValidCPF(`😀${validCpf(42)}`)).toBe(false);
    expect(isValidCPF(` ${validCpf(42)} `)).toBe(true);
  });

  it("telefone: DDD de 11 a 99, sem dígitos todos iguais, sem letras, com +55 e máscara", () => {
    expect(normalizePhone("(66) 99911-2233")).toBe("66999112233");
    expect(normalizePhone("+55 (66) 99911-2233")).toBe("66999112233");
    expect(normalizePhone("(55) 99911-2233")).toBe("55999112233");
    expect(normalizePhone("(66) 3411-2233")).toBe("6634112233");
    for (const bad of ["00000000000", "11111111111", "(00) 99911-2233", "(10) 99911-2233", "66abc999990001", "(66) 99911-22😀", "", "9991122", "669991122334455"]) {
      expect(isValidPhone(bad), bad).toBe(false);
    }
  });

  it("matrícula: 3 a 20 dígitos, aceita a máscara, recusa letras e emoji", () => {
    expect(normalizeMatricula("123")).toBe("123");
    expect(normalizeMatricula("123.456-7")).toBe("1234567");
    expect(normalizeMatricula("00123")).toBe("00123");
    for (const bad of ["12", "1e3", "12a34", "😀123", "1".repeat(21), ""]) expect(normalizeMatricula(bad), bad).toBeNull();
  });

  it("senha: de 8 a 72 caracteres (e 72 bytes, que é o que o bcrypt lê)", () => {
    expect(passwordProblem(`Aa1!${"x".repeat(68)}`)).toBeNull();
    expect(passwordProblem(`Aa1!${"x".repeat(69)}`)).toMatch(/no máximo 72/);
    expect(passwordProblem(`Aa1!${"é".repeat(40)}`)).toMatch(/72/);
  });

  it("placa nos padrões antigo e Mercosul", () => {
    for (const ok of ["ABC1234", "ABC1D23"]) expect(PLATE_PATTERN.test(ok), ok).toBe(true);
    for (const bad of ["1234567", "AAAAAAA", "ABC123", "ABC12345", "AB1C234"]) expect(PLATE_PATTERN.test(bad), bad).toBe(false);
    expect(normalizePlate(" abc 1d23 ")).toBe("ABC1D23");
  });

  it("nome completo: duas palavras com letras, sem número nem emoji", () => {
    for (const ok of ["Ana Paz", "João D'Ávila", "Jean-Luc Picard", "Dr. João", "Наталья Иванова", "山田 花子"]) expect(isFullName(ok), ok).toBe(true);
    for (const bad of ["Fernanda", "12345678", "aaaaaaaa", "😀 😀", "Maria 2º", "Ana_Paz Lima", "- -", ". ."]) expect(isFullName(bad), bad).toBe(false);
  });
});

describe("texto", () => {
  it("remove NUL e caracteres de largura zero, e só eles", () => {
    expect(stripInvisible("a\u0000b\u200bc\u200cd\u200de\u2060f\ufeffg")).toBe("abcdefg");
    expect(stripInvisible("João da Silva 😀")).toBe("João da Silva 😀");
    expect(stripInvisible("\u200b\u200b")).toBe("");
  });

  it("escapa \\, % e _ para a busca por trecho", () => {
    expect(escapeLike("100%")).toBe("100\\%");
    expect(escapeLike("a_b")).toBe("a\\_b");
    expect(escapeLike("c:\\x")).toBe("c:\\\\x");
    expect(escapeLike("normal")).toBe("normal");
  });

  it("número da busca só vira id se couber em Int4", () => {
    expect(searchIdFrom("12")).toBe(12);
    expect(searchIdFrom("2147483647")).toBe(2147483647);
    expect(searchIdFrom("2147483648")).toBeNull();
    expect(searchIdFrom("66999990001")).toBeNull();
    expect(searchIdFrom("0")).toBeNull();
    expect(searchIdFrom("12a")).toBeNull();
    expect(searchIdFrom(undefined)).toBeNull();
  });

  it("compara textos sem acento, maiúsculas nem espaços repetidos", () => {
    expect(normalizeText("  Avenida  São   JOÃO ")).toBe("avenida sao joao");
  });

  it("filtro de situações ignora o que não existe (inclusive nomes herdados do Object)", () => {
    expect(parseStatusList("FINALIZADO, CANCELADA ,xyz")).toEqual(["FINALIZADO", "CANCELADA"]);
    expect(parseStatusList("toString,constructor,__proto__")).toEqual([]);
  });
});

describe("endereço em texto (C-19)", () => {
  const base = { addressFull: null, addressLog: null, addressNum: null, addressBairro: null, addressCity: null, addressState: null };

  it("junta o endereço estruturado e o ponto de referência", () => {
    expect(addressText({ ...base, addressLog: "Rua X", addressNum: "12", addressBairro: "Bairro", addressCity: "Cidade", addressFull: "perto do mercado" })).toBe(
      "Rua X, 12 - Bairro - Cidade (ref.: perto do mercado)",
    );
  });

  it("só uma das partes, ou o texto completo que já repete o estruturado", () => {
    expect(addressText({ ...base, addressFull: "Sítio Boa Vista" })).toBe("Sítio Boa Vista");
    expect(addressText({ ...base, addressLog: "Rua X" })).toBe("Rua X");
    expect(addressText(base)).toBe("");
    expect(addressText({ ...base, addressLog: "Rua X", addressNum: "12", addressCity: "Cidade", addressFull: "RUA X, 12, cidade - MT" })).toBe("RUA X, 12, cidade - MT");
  });
});

describe("geografia e prioridade", () => {
  it("calcula a distância em metros", () => {
    // Cerca de 111 m por 0,001 grau de latitude
    const d = distanceMeters(-15.5457, -55.1689, -15.5467, -55.1689);
    expect(d).toBeGreaterThan(105);
    expect(d).toBeLessThan(118);
    expect(distanceMeters(-15, -55, -15, -55)).toBe(0);
  });

  it("classifica a prioridade", () => {
    expect(computePriority({ natOco: "Atropelamento", hasVictim: true, conditionVictim: "Ferida (Grave)" })).toBe("ALTA");
    expect(computePriority({ natOco: "Incêndio", hasVictim: false, conditionVictim: null })).toBe("ALTA");
    expect(computePriority({ natOco: "Acidente de Trânsito", hasVictim: true, conditionVictim: "Ferida (Leve)" })).toBe("MEDIA");
    expect(computePriority({ natOco: "Acidente de Trânsito", hasVictim: false, conditionVictim: null })).toBe("BAIXA");
  });
});

describe("ordem dos marcos (RN09)", () => {
  const none = { dateStartDisplacement: null, dateArrivalOccurrence: null, arrivalHospital: null, dateReturn: null };
  const d = new Date();

  it("exige a saída antes da chegada", () => {
    expect(milestoneProblem(none, "CHEGADA_LOCAL")).toMatch(/Registre antes: Saída/);
    expect(milestoneProblem(none, "SAIDA")).toBeNull();
  });

  it("o hospital é opcional: o retorno só exige a chegada ao local", () => {
    const arrived = { ...none, dateStartDisplacement: d, dateArrivalOccurrence: d };
    expect(milestoneProblem(arrived, "RETORNO")).toBeNull();
    expect(milestoneProblem(arrived, "HOSPITAL")).toBeNull();
  });

  it("bloqueia marco repetido e marco depois de um posterior", () => {
    const returned = { dateStartDisplacement: d, dateArrivalOccurrence: d, arrivalHospital: null, dateReturn: d };
    expect(milestoneProblem(returned, "RETORNO")).toMatch(/já foi registrada/);
    expect(milestoneProblem(returned, "HOSPITAL")).toMatch(/depois de/);
  });
});
