import { verifySessionToken } from "@/services/accountAuth";
import {
  canStartPayment,
  paymentExpiresAt,
  storedPaymentState,
  type MpOrderRow,
  type PaymentState,
} from "@/services/mpOrders";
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
  /**
   * Cómo va el pago de un pedido de Mercado Pago que sigue en `nuevo`; `null` en
   * los demás. Es lo guardado: quien consulta a Mercado Pago es `/orders/:id/pago`.
   */
  payment_state: PaymentState | null;
  /**
   * El medio del pago que pagó el pedido, con los nombres de Mercado Pago
   * (`credit_card`, `pse`…). `null` si nadie ha pagado o no fue por Mercado Pago.
   */
  paid_method_type: string | null;
  paid_method_id: string | null;
}

// Lo que hace falta para saber cómo va el pago. No sale en las respuestas: de
// aquí solo se derivan los campos `payment_*`.
const PAYMENT_COLUMNS = `idempotency_key, paid_at, mp_checkout_url, mp_expires_at,
  mp_status, mp_status_detail, mp_in_progress_since`;

// Solo el pago aplicado, que es uno por pedido: un rechazo previo pudo ser con otro medio.
const PAID_METHOD_COLUMNS = `
  (SELECT p.method_type FROM mp_payments p
    WHERE p.order_id = orders.id AND p.applied = 1) AS paid_method_type,
  (SELECT p.method_id FROM mp_payments p
    WHERE p.order_id = orders.id AND p.applied = 1) AS paid_method_id`;

type PaymentColumns = Pick<
  MpOrderRow,
  | "idempotency_key"
  | "paid_at"
  | "mp_checkout_url"
  | "mp_expires_at"
  | "mp_status"
  | "mp_status_detail"
  | "mp_in_progress_since"
>;

const pendingPaymentState = (
  order: { status: string; payment_method: string } & PaymentColumns,
) =>
  order.payment_method === "mercado_pago" && order.status === "nuevo"
    ? storedPaymentState(order)
    : null;

/**
 * Historial para la cuenta -- deliberadamente menos campos que el del panel admin, que no debe exponerse al cliente.
 * Sin `limit` van todos los pedidos.
 */
export const listAccountOrders = async (
  env: Env,
  accountId: number,
  { limit, offset }: { limit: number | null; offset: number },
): Promise<{ orders: AccountOrderRow[]; total: number }> => {
  const [rows, countRow] = await Promise.all([
    env.DB.prepare(
      `SELECT id, created_at, status, payment_method, total, ${PAYMENT_COLUMNS},
              ${PAID_METHOD_COLUMNS}
       FROM orders WHERE account_id = ?1
       ORDER BY created_at DESC, id DESC
       LIMIT ?2 OFFSET ?3`,
    )
      // En SQLite, un `LIMIT` negativo es sin tope.
      .bind(accountId, limit ?? -1, offset)
      .all<Omit<AccountOrderRow, "payment_state"> & PaymentColumns>(),
    env.DB.prepare("SELECT COUNT(*) AS n FROM orders WHERE account_id = ?1")
      .bind(accountId)
      .first<{ n: number }>(),
  ]);

  const orders = rows.results.map((row) => ({
    id: row.id,
    created_at: row.created_at,
    status: row.status,
    payment_method: row.payment_method,
    total: row.total,
    payment_state: pendingPaymentState(row),
    paid_method_type: row.paid_method_type,
    paid_method_id: row.paid_method_id,
  }));
  return { orders, total: countRow?.n ?? 0 };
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
  payment_state: PaymentState | null;
  /**
   * La llave con que `/checkout/pago` consulta este pago, mientras haya algo que
   * hacer allí: pagarlo o ver cómo va uno en curso. `null` si no.
   */
  payment_key: string | null;
  /** Hasta cuándo se puede empezar a pagar. */
  payment_expires_at: string | null;
  /** Igual que en `AccountOrderRow`. */
  paid_method_type: string | null;
  paid_method_id: string | null;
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
  now: Date,
): Promise<AccountOrderDetail | null> => {
  const row = await env.DB.prepare(
    `SELECT id, created_at, status, payment_method, subtotal, shipping, total,
            city, neighborhood, address, additional_info, ${PAYMENT_COLUMNS},
            ${PAID_METHOD_COLUMNS}
     FROM orders WHERE account_id = ?1 AND id = ?2`,
  )
    .bind(accountId, orderId)
    .first<
      Omit<
        AccountOrderDetail,
        "items" | "payment_state" | "payment_key" | "payment_expires_at"
      > &
        PaymentColumns
    >();

  if (!row) return null;

  const state = pendingPaymentState(row);
  const pending = state !== null && state !== "aprobado";

  const items = await env.DB.prepare(
    `SELECT product_id, name, brand, grinding, size, unit_price, quantity
     FROM order_items WHERE order_id = ?1 ORDER BY id`,
  )
    .bind(orderId)
    .all<AccountOrderItem>();

  return {
    id: row.id,
    created_at: row.created_at,
    status: row.status,
    payment_method: row.payment_method,
    subtotal: row.subtotal,
    shipping: row.shipping,
    total: row.total,
    city: row.city,
    neighborhood: row.neighborhood,
    address: row.address,
    additional_info: row.additional_info,
    payment_state: state,
    payment_key:
      pending && (state === "pendiente" || canStartPayment(row, now))
        ? row.idempotency_key
        : null,
    payment_expires_at: pending ? paymentExpiresAt(row) : null,
    paid_method_type: row.paid_method_type,
    paid_method_id: row.paid_method_id,
    items: items.results,
  };
};
