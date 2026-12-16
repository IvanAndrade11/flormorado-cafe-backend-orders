import { verifySessionToken } from "@/services/accountAuth";
import type { Env } from "@/types/env";

// --- Cuentas de cliente (FMC-0048; identidad por correo desde FMC-0053) -----
//
// La cuenta es lo único que prueba quién es alguien: un correo verificado con
// código. No sabe nada de celulares ni documentos, que son datos que el
// cliente escribe en cada pedido y viven en la ficha (`customers`).

export interface Account {
  id: number;
  email: string;
  session_version: number;
}

const ACCOUNT_COLUMNS = "id, email, session_version";

const isUniqueViolation = (error: unknown) =>
  error instanceof Error && /UNIQUE constraint failed/i.test(error.message);

// Una cuenta nueva, o una que estrena correo, se queda con los pedidos de
// invitado hechos con ese correo. Los de una ficha suprimida no: quien vuelve
// con ese correo empieza de cero, igual que su ficha.
const CLAIM_GUEST_ORDERS = `UPDATE orders
    SET account_id = (SELECT id FROM accounts WHERE email = ?1)
  WHERE account_id IS NULL AND lower(email) = ?1
    AND (customer_id IS NULL
         OR customer_id NOT IN (SELECT id FROM customers WHERE suppressed_at IS NOT NULL))`;

export const getAccountById = async (
  env: Env,
  id: number,
): Promise<Account | null> => {
  const row = await env.DB.prepare(
    `SELECT ${ACCOUNT_COLUMNS} FROM accounts
     WHERE id = ?1 AND suppressed_at IS NULL`,
  )
    .bind(id)
    .first<Account>();

  return row ?? null;
};

/**
 * La cuenta de un encabezado `Authorization: Bearer`, o `null` si no hay
 * token, si no es válido o si su `session_version` ya no es la vigente.
 */
export const accountFromAuthorization = async (
  env: Env,
  header: string | undefined,
  now: Date,
): Promise<Account | null> => {
  const [scheme, token] = (header ?? "").split(" ");
  if (scheme !== "Bearer" || !token) return null;

  const payload = await verifySessionToken(env, token, now);
  if ("code" in payload) return null;

  const account = await getAccountById(env, payload.sub);
  if (!account || account.session_version !== payload.sv) return null;

  return account;
};

/**
 * Busca la cuenta de un correo recién verificado o la crea, y reclama sus
 * pedidos de invitado. Todo en un lote: dos verificaciones simultáneas del
 * mismo correo terminan en la misma cuenta por el `ON CONFLICT`.
 */
export const findOrCreateAccount = async (
  env: Env,
  email: string,
  now: Date,
): Promise<Account> => {
  const timestamp = now.toISOString();
  const [, , , found] = await env.DB.batch<Account>([
    env.DB.prepare(
      `INSERT INTO accounts (email, session_version, created_at, updated_at)
       VALUES (?1, 0, ?2, ?2)
       ON CONFLICT (email) DO NOTHING`,
    ).bind(email, timestamp),
    env.DB.prepare(
      `INSERT INTO account_emails (account_id, email, verified_at)
       SELECT id, email, ?2 FROM accounts
        WHERE email = ?1
          AND NOT EXISTS (SELECT 1 FROM account_emails WHERE account_id = accounts.id)`,
    ).bind(email, timestamp),
    env.DB.prepare(CLAIM_GUEST_ORDERS).bind(email),
    env.DB.prepare(
      `SELECT ${ACCOUNT_COLUMNS} FROM accounts WHERE email = ?1`,
    ).bind(email),
  ]);

  return found.results[0];
};

/** True si ese correo ya es el de OTRA cuenta. */
export const emailTakenByAnotherAccount = async (
  env: Env,
  email: string,
  accountId: number,
): Promise<boolean> => {
  const row = await env.DB.prepare(
    "SELECT id FROM accounts WHERE email = ?1 AND id != ?2",
  )
    .bind(email, accountId)
    .first();

  return row !== null;
};

export type ChangeEmailOutcome =
  { code: "cambiado"; account: Account } | { code: "correo_en_uso" };

/**
 * Cambia el correo de la cuenta en un solo lote: cierra el registro vigente
 * del historial, abre el nuevo, sube `session_version` —lo que cierra las
 * demás sesiones— y reclama los pedidos de invitado del correo nuevo. El
 * índice único de `accounts.email` resuelve la carrera con otra cuenta que
 * verifique el mismo correo a la vez.
 */
export const changeAccountEmail = async (
  env: Env,
  account: Account,
  newEmail: string,
  now: Date,
): Promise<ChangeEmailOutcome> => {
  const timestamp = now.toISOString();

  try {
    const results = await env.DB.batch<Account>([
      env.DB.prepare(
        `UPDATE account_login_codes SET consumed_at = ?3
          WHERE consumed_at IS NULL AND (account_id = ?1 OR email = ?2)`,
      ).bind(account.id, account.email, timestamp),
      env.DB.prepare(
        `UPDATE account_emails SET replaced_at = ?2
          WHERE account_id = ?1 AND replaced_at IS NULL`,
      ).bind(account.id, timestamp),
      env.DB.prepare(
        `INSERT INTO account_emails (account_id, email, verified_at)
         VALUES (?1, ?2, ?3)`,
      ).bind(account.id, newEmail, timestamp),
      env.DB.prepare(
        `UPDATE accounts
            SET email = ?2, session_version = session_version + 1, updated_at = ?3
          WHERE id = ?1`,
      ).bind(account.id, newEmail, timestamp),
      env.DB.prepare(CLAIM_GUEST_ORDERS).bind(newEmail),
      env.DB.prepare(
        `SELECT ${ACCOUNT_COLUMNS} FROM accounts WHERE id = ?1`,
      ).bind(account.id),
    ]);

    return { code: "cambiado", account: results[5].results[0] };
  } catch (error) {
    if (isUniqueViolation(error)) return { code: "correo_en_uso" };
    throw error;
  }
};

/**
 * Cierra todas las sesiones de la cuenta y descarta sus códigos pendientes,
 * sin tocar nada más. Es lo que hace el negocio desde el panel cuando un
 * cliente cree que alguien entró a su cuenta.
 */
export const closeAccountSessions = async (
  env: Env,
  id: number,
  now: Date,
): Promise<boolean> => {
  const timestamp = now.toISOString();
  const [, updated] = await env.DB.batch([
    env.DB.prepare(
      `UPDATE account_login_codes SET consumed_at = ?2
        WHERE consumed_at IS NULL
          AND (account_id = ?1 OR email = (SELECT email FROM accounts WHERE id = ?1))`,
    ).bind(id, timestamp),
    env.DB.prepare(
      `UPDATE accounts
          SET session_version = session_version + 1, updated_at = ?2
        WHERE id = ?1 AND suppressed_at IS NULL`,
    ).bind(id, timestamp),
  ]);

  return updated.meta.changes > 0;
};

export interface AccountProfile {
  nombre: string;
  apellido: string;
  celular: string;
  ciudad: string;
}

/**
 * Sale del último pedido de la cuenta: sirve para precargar el checkout,
 * nunca como prueba de identidad. Vacío si todavía no hay ninguno.
 */
export const getAccountProfile = async (
  env: Env,
  accountId: number,
): Promise<AccountProfile> => {
  const row = await env.DB.prepare(
    `SELECT customer_name, customer_surname, phone, city FROM orders
     WHERE account_id = ?1
     ORDER BY created_at DESC LIMIT 1`,
  )
    .bind(accountId)
    .first<{
      customer_name: string;
      customer_surname: string;
      phone: string;
      city: string;
    }>();

  return {
    nombre: row?.customer_name ?? "",
    apellido: row?.customer_surname ?? "",
    celular: row?.phone ?? "",
    ciudad: row?.city ?? "",
  };
};

export interface AccountOrderRow {
  id: string;
  created_at: string;
  status: string;
  payment_method: string;
  total: number;
}

/** Historial para la cuenta -- deliberadamente menos campos que el del panel admin, que no debe exponerse al cliente. */
export const listAccountOrders = async (
  env: Env,
  accountId: number,
): Promise<AccountOrderRow[]> => {
  const rows = await env.DB.prepare(
    `SELECT id, created_at, status, payment_method, total
     FROM orders WHERE account_id = ?1
     ORDER BY created_at DESC`,
  )
    .bind(accountId)
    .all<AccountOrderRow>();

  return rows.results;
};

export interface AccountOrderItem {
  product_id: string;
  name: string;
  brand: string | null;
  grinding: string | null;
  size: string | null;
  unit_price: number;
  quantity: number;
}

export interface AccountOrderDetail {
  id: string;
  created_at: string;
  status: string;
  payment_method: string;
  subtotal: number;
  shipping: number;
  total: number;
  city: string;
  neighborhood: string;
  address: string;
  additional_info: string | null;
  items: AccountOrderItem[];
}

/**
 * El dueño se comprueba en la misma consulta: un cliente no puede ver el
 * pedido de otro ni probando ids ajenos.
 */
export const getAccountOrderDetail = async (
  env: Env,
  accountId: number,
  orderId: string,
): Promise<AccountOrderDetail | null> => {
  const order = await env.DB.prepare(
    `SELECT id, created_at, status, payment_method, subtotal, shipping, total,
            city, neighborhood, address, additional_info
     FROM orders WHERE account_id = ?1 AND id = ?2`,
  )
    .bind(accountId, orderId)
    .first<Omit<AccountOrderDetail, "items">>();

  if (!order) return null;

  const items = await env.DB.prepare(
    `SELECT product_id, name, brand, grinding, size, unit_price, quantity
     FROM order_items WHERE order_id = ?1 ORDER BY id`,
  )
    .bind(orderId)
    .all<AccountOrderItem>();

  return { ...order, items: items.results };
};
