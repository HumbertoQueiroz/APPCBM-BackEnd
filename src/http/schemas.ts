import z from "zod";
import { MAX_INT4 } from "../domain/text";

/** Id numérico do banco (`Int4`): em rota, corpo ou busca. Acima de 2.147.483.647 o PostgreSQL daria erro 500. */
export const idSchema = z.coerce.number().int().positive().max(MAX_INT4);

/** Parâmetro `:id` da rota. Se for inválido (ou grande demais), o manipulador de erros responde 404. */
export const idParams = z.object({ id: idSchema });

/** Texto da busca (`q`): até 100 caracteres. */
export const searchText = z.string().trim().max(100).optional();

/** Data do filtro (De/Até): rejeita datas impossíveis e anos fora de 1900 a 2100. */
export const filterDate = z.coerce
  .date()
  .refine((date) => date.getUTCFullYear() >= 1900 && date.getUTCFullYear() <= 2100)
  .optional();
