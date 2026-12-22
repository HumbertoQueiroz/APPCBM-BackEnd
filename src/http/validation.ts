import z, { type ZodIssue, type ZodIssueOptionalMessage } from "zod";
import { MAX_INT4 } from "../domain/text";

/**
 * Nome de cada campo (com artigo) para montar as mensagens de validação em português:
 * "O motivo deve ter no máximo 500 caracteres.", "Informe o nome de quem ligou."
 */
const FIELD_LABELS: Record<string, string> = {
  email: "o e-mail",
  password: "a senha",
  currentPassword: "a senha atual",
  newPassword: "a nova senha",
  code: "o código",
  userName: "o nome",
  cpf: "o CPF",
  phone: "o telefone",
  addressStreet: "a rua",
  addressNumber: "o número",
  addressDistrict: "o bairro",
  addressCity: "a cidade",
  addressState: "o estado",
  addressCEP: "o CEP",
  addressComp: "o complemento",
  addressIbge: "o código IBGE",
  acceptTerms: "o aceite dos termos",
  matricula: "a matrícula",
  position: "o cargo",
  role: "o perfil",
  active: "a situação",
  natOco: "o tipo da ocorrência",
  description: "a descrição",
  geoLat: "a latitude",
  geoLong: "a longitude",
  addressFull: "o ponto de referência",
  addressNum: "o número",
  addressLog: "a rua",
  addressBairro: "o bairro",
  hasVictim: "a informação de vítimas",
  victimsQuantity: "a quantidade de vítimas",
  conditionVictim: "a condição da vítima",
  confirmDuplicate: "a confirmação",
  callerName: "o nome de quem ligou",
  callerPhone: "o telefone de quem ligou",
  vehicleIds: "a lista de viaturas",
  departed: "a saída da viatura",
  reason: "o motivo",
  value: "o valor",
  ofId: "o número da ocorrência original",
  id: "o identificador",
  type: "o tipo",
  placa: "a placa",
  prefix: "o prefixo",
  model: "o modelo",
  status: "a situação",
  q: "a busca",
  from: "a data inicial",
  to: "a data final",
  page: "a página",
  pageSize: "o tamanho da página",
  kind: "o tipo de usuário",
  sort: "a ordenação",
  trote: "o filtro de trote",
  format: "o formato",
};

type Label = { article: "o" | "a"; name: string };

function labelFor(path: (string | number)[]): Label | null {
  const key = path.find((part): part is string => typeof part === "string");
  if (!key) return null;
  const text = FIELD_LABELS[key];
  if (!text) return { article: "o", name: `campo ${key}` };
  const [article, ...name] = text.split(" ");
  return { article: article === "a" ? "a" : "o", name: name.join(" ") };
}

const capitalized = (label: Label) => `${label.article === "a" ? "A" : "O"} ${label.name}`;
const plain = (label: Label) => `${label.article} ${label.name}`;
const invalid = (label: Label) => `${capitalized(label)} é ${label.article === "a" ? "inválida" : "inválido"}.`;

function messageFor(issue: ZodIssueOptionalMessage): string {
  const label = labelFor(issue.path);
  if (!label) return "Os dados enviados são inválidos.";

  switch (issue.code) {
    case "invalid_type":
      return issue.received === "undefined" || issue.received === "null"
        ? `Informe ${plain(label)}.`
        : invalid(label);

    case "too_small": {
      if (issue.type === "string") {
        return issue.minimum <= 1
          ? `Informe ${plain(label)}.`
          : `${capitalized(label)} deve ter no mínimo ${issue.minimum} caracteres.`;
      }
      if (issue.type === "array") return `Informe ao menos ${issue.minimum} item em ${plain(label)}.`;
      // Ids e números positivos: "maior que 0" não ajuda quem digitou
      if (issue.type === "number" && issue.minimum === 0 && !issue.inclusive) return invalid(label);
      if (issue.type === "number") {
        return `${capitalized(label)} deve ser ${issue.inclusive ? "no mínimo" : "maior que"} ${issue.minimum}.`;
      }
      return invalid(label);
    }

    case "too_big": {
      if (issue.type === "string") return `${capitalized(label)} deve ter no máximo ${issue.maximum} caracteres.`;
      if (issue.type === "array") return `${capitalized(label)} deve ter no máximo ${issue.maximum} itens.`;
      if (issue.type === "number" && issue.maximum === MAX_INT4) return invalid(label);
      if (issue.type === "number") {
        return `${capitalized(label)} deve ser ${issue.inclusive ? "no máximo" : "menor que"} ${issue.maximum}.`;
      }
      return invalid(label);
    }

    case "invalid_date":
    case "invalid_string":
    case "invalid_enum_value":
    case "invalid_literal":
    case "invalid_union":
    case "invalid_union_discriminator":
    case "not_multiple_of":
    case "not_finite":
    case "custom":
      return invalid(label);

    default:
      return invalid(label);
  }
}

/** Troca as mensagens padrão do Zod (em inglês) por frases em português com o nome do campo. */
export function installPortugueseValidationMessages() {
  z.setErrorMap((issue) => ({ message: messageFor(issue) }));
}

export interface ValidationBody {
  message: string;
  code: "VALIDACAO";
  field?: string;
}

/** Máximo de frases juntas na mensagem (um corpo com milhares de erros não vira uma resposta gigante). */
const MAX_MESSAGES = 5;

/** Junta os erros do Zod em `{ message, code: "VALIDACAO", field }`, sem `body/` e sem inglês. */
export function formatValidationIssues(issues: ZodIssue[]): ValidationBody {
  const messages = [...new Set(issues.map((issue) => issue.message))].slice(0, MAX_MESSAGES);
  const first = issues[0]?.path.find((part): part is string => typeof part === "string");
  return {
    message: messages.join(" ") || "Os dados enviados são inválidos.",
    code: "VALIDACAO",
    ...(first ? { field: first } : {}),
  };
}
