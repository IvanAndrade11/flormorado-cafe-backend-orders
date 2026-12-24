import { wipeSubscriptionSql } from "@/services/subscriptionSync";
import type { Env } from "@/types/env";

export interface CustomerListItem {
  id: number;
  phone: string;
  name: string;
  surname: string;
  email: string;
  document_type: string;
  document_number: string;
  city: string;
  whatsapp_marketing: number;
  marketing_updated_at: string;
  created_at: string;
  updated_at: string;
  /** Cuándo se atendió una solicitud de supresión. NULL = ficha vigente. */
  suppressed_at: string | null;
  pedidos: number;
  total_comprado: number;
}

export interface ListCustomersArgs {
  limit: number;
  offset: number;
  q?: string;
  /** 1 = solo quienes autorizaron novedades, 0 = solo los que están de baja. */
  marketing?: 0 | 1;
}

// `q` busca por lo que se usa para ubicar a un cliente: nombre completo,
// documento, y cualquier celular o correo que haya usado, no solo el último
// (FMC-0053), incluidos los correos de sus cuentas.
const CUSTOMER_FILTERS = `(?1 IS NULL
    OR customers.phone LIKE ?1
    OR customers.email LIKE ?1
    OR customers.document_number LIKE ?1
    OR (customers.name || ' ' || customers.surname) LIKE ?1
    OR EXISTS (SELECT 1 FROM orders o
                WHERE o.customer_id = customers.id
                  AND (o.phone LIKE ?1 OR o.email LIKE ?1))
    OR EXISTS (SELECT 1 FROM orders o
                JOIN account_emails ae ON ae.account_id = o.account_id
                WHERE o.customer_id = customers.id AND ae.email LIKE ?1))
  AND (?2 IS NULL OR customers.whatsapp_marketing = ?2)`;

// `pedidos` y `total_comprado` se calculan aquí, nunca se guardan en
// `customers` — la misma regla que ya sigue `persistOrder`.
export const listCustomers = async (
  env: Env,
  args: ListCustomersArgs,
): Promise<{ customers: CustomerListItem[]; total: number }> => {
  const q = args.q ? `%${args.q}%` : null;
  const marketing = args.marketing ?? null;

  const [rows, countRow] = await Promise.all([
    env.DB.prepare(
      `SELECT customers.*,
              COUNT(orders.id) AS pedidos,
              COALESCE(SUM(orders.total), 0) AS total_comprado
       FROM customers
       LEFT JOIN orders ON orders.customer_id = customers.id
       WHERE ${CUSTOMER_FILTERS}
       GROUP BY customers.id
       ORDER BY customers.updated_at DESC, customers.id DESC
       LIMIT ?3 OFFSET ?4`,
    )
      .bind(q, marketing, args.limit, args.offset)
      .all<CustomerListItem>(),
    env.DB.prepare(
      `SELECT COUNT(*) AS n FROM customers WHERE ${CUSTOMER_FILTERS}`,
    )
      .bind(q, marketing)
      .first<{ n: number }>(),
  ]);

  return { customers: rows.results, total: countRow?.n ?? 0 };
};

export interface CustomerOrderRow {
  id: string;
  created_at: string;
  status: string;
  payment_method: string;
  total: number;
  whatsapp_opt_in: number;
  marketing_consent_version: string | null;
  privacy_policy_version: string | null;
  terms_version: string | null;
}

/** Un celular o un correo que la ficha usó en sus pedidos, con cuándo y cuánto. */
export interface UsedContact {
  valor: string;
  pedidos: number;
  primera_vez: string;
  ultima_vez: string;
}

export interface LinkedAccountEmail {
  email: string;
  verified_at: string;
  replaced_at: string | null;
}

/** Una cuenta que hizo pedidos de esta ficha, con sus correos anteriores. */
export interface LinkedAccount {
  id: number;
  email: string;
  created_at: string;
  suppressed_at: string | null;
  pedidos: number;
  correos_anteriores: LinkedAccountEmail[];
}

// Derivados de `orders`, como `pedidos` y `total_comprado`: la ficha solo
// guarda el último celular y el último correo.
const usedContacts = async (
  env: Env,
  id: number,
  column: "phone" | "lower(email)",
): Promise<UsedContact[]> => {
  const rows = await env.DB.prepare(
    `SELECT ${column} AS valor, COUNT(*) AS pedidos,
            MIN(created_at) AS primera_vez, MAX(created_at) AS ultima_vez
     FROM orders WHERE customer_id = ?1
     GROUP BY ${column}
     ORDER BY ultima_vez DESC`,
  )
    .bind(id)
    .all<UsedContact>();

  return rows.results;
};

const linkedAccounts = async (
  env: Env,
  id: number,
): Promise<LinkedAccount[]> => {
  const accounts = await env.DB.prepare(
    `SELECT accounts.id, accounts.email, accounts.created_at,
            accounts.suppressed_at, COUNT(orders.id) AS pedidos
     FROM accounts
     JOIN orders ON orders.account_id = accounts.id
     WHERE orders.customer_id = ?1
     GROUP BY accounts.id
     ORDER BY accounts.created_at`,
  )
    .bind(id)
    .all<Omit<LinkedAccount, "correos_anteriores">>();

  if (accounts.results.length === 0) return [];

  const previous = await env.DB.prepare(
    `SELECT account_id, email, verified_at, replaced_at FROM account_emails
     WHERE replaced_at IS NOT NULL
       AND account_id IN (SELECT value FROM json_each(?1))
     ORDER BY verified_at`,
  )
    .bind(JSON.stringify(accounts.results.map((a) => a.id)))
    .all<LinkedAccountEmail & { account_id: number }>();

  return accounts.results.map((account) => ({
    ...account,
    correos_anteriores: previous.results
      .filter((row) => row.account_id === account.id)
      .map(({ email, verified_at, replaced_at }) => ({
        email,
        verified_at,
        replaced_at,
      })),
  }));
};

/**
 * El historial trae, por cada pedido, lo que el cliente respondió en la casilla
 * de novedades y qué versión del texto vio: esa es la prueba del consentimiento
 * bajo la Ley 1581, que vive en `orders` y no en `customers`.
 */
export const getCustomerDetail = async (env: Env, id: number) => {
  const customer = await env.DB.prepare(
    `SELECT customers.*,
            COUNT(orders.id) AS pedidos,
            COALESCE(SUM(orders.total), 0) AS total_comprado
     FROM customers
     LEFT JOIN orders ON orders.customer_id = customers.id
     WHERE customers.id = ?1
     GROUP BY customers.id`,
  )
    .bind(id)
    .first<CustomerListItem>();

  if (!customer) return null;

  const history = await env.DB.prepare(
    `SELECT id, created_at, status, payment_method, total,
            whatsapp_opt_in, marketing_consent_version, privacy_policy_version,
            terms_version
     FROM orders
     WHERE customer_id = ?1
     ORDER BY created_at DESC`,
  )
    .bind(id)
    .all<CustomerOrderRow>();

  // Una ficha suprimida no vuelve a mostrar en el panel los datos que se
  // suprimieron, aunque sus pedidos los conserven por el deber contable.
  if (customer.suppressed_at) {
    return {
      customer,
      history: history.results,
      phones: [],
      emails: [],
      accounts: [],
    };
  }

  const [phones, emails, accounts] = await Promise.all([
    usedContacts(env, id, "phone"),
    usedContacts(env, id, "lower(email)"),
    linkedAccounts(env, id),
  ]);

  return { customer, history: history.results, phones, emails, accounts };
};

/** Lo que queda en una ficha suprimida: no es un dato, es la marca de que ahí hubo uno. */
const SUPRIMIDO = "(suprimido)";

export type SuppressOutcome =
  | { code: "cliente_no_encontrado" }
  | { code: "ya_suprimido" }
  | { code: "suscripcion_activa"; suscripciones: string[] }
  | { code: "suprimido"; mensajesBorrados: number; cuentasCerradas: number };

/**
 * Supresión del artículo 8 de la Ley 1581. No borra todo, y eso es deliberado:
 * los pedidos son soporte contable y la ley permite negar la supresión cuando
 * hay un deber legal de conservar. Se anonimiza la ficha, se borran los
 * mensajes de contacto —donde no existe ese deber— y queda la constancia de
 * que la solicitud se atendió. Ver `migrations/0009`.
 *
 * Desde FMC-0053 también se anonimizan las cuentas que hicieron pedidos de la
 * ficha: la cuenta es un dato personal más (su correo y su historial), y una
 * sesión abierta seguiría mostrando pedidos de una persona que pidió ser
 * olvidada. Sus suscripciones canceladas pierden la copia de sus datos; con una
 * abierta no se suprime nada hasta que se cancele.
 */
export const suppressCustomer = async (
  env: Env,
  id: number,
  now: Date,
): Promise<SuppressOutcome> => {
  const customer = await env.DB.prepare(
    `SELECT id, email, document_type, document_number, suppressed_at
       FROM customers WHERE id = ?1`,
  )
    .bind(id)
    .first<{
      id: number;
      email: string;
      document_type: string;
      document_number: string;
      suppressed_at: string | null;
    }>();

  if (!customer) return { code: "cliente_no_encontrado" };
  // Repetir la supresión no debe volver a escribir: `suppressed_at` es la fecha
  // en que se atendió la solicitud, no la del último clic en el botón.
  if (customer.suppressed_at) return { code: "ya_suprimido" };

  const accountRows = await env.DB.prepare(
    `SELECT DISTINCT account_id AS id FROM orders
     WHERE customer_id = ?1 AND account_id IS NOT NULL`,
  )
    .bind(id)
    .all<{ id: number }>();
  const accountIds = JSON.stringify(accountRows.results.map((row) => row.id));

  // Las suscripciones de sus cuentas y las que llevan su documento, aunque
  // todavía no hayan creado un pedido (FMC-0049). Con una abierta no se puede
  // suprimir: Mercado Pago le seguiría cobrando a alguien que aquí ya no existe.
  const subscriptionRows = await env.DB.prepare(
    `SELECT id, status FROM subscriptions
      WHERE account_id IN (SELECT value FROM json_each(?1))
         OR (document_type = ?2 AND document_number = ?3)`,
  )
    .bind(accountIds, customer.document_type, customer.document_number)
    .all<{ id: string; status: string }>();
  const open = subscriptionRows.results.filter(
    (row) => row.status !== "cancelada",
  );
  if (open.length > 0) {
    return {
      code: "suscripcion_activa",
      suscripciones: open.map((row) => row.id),
    };
  }
  const subscriptionIds = JSON.stringify(
    subscriptionRows.results.map((row) => row.id),
  );

  // Todos los correos de la persona: el de la ficha, los de sus pedidos y los
  // de sus cuentas, vigentes o anteriores. Sus mensajes de contacto se borran.
  const emailRows = await env.DB.prepare(
    `SELECT lower(email) AS email FROM orders WHERE customer_id = ?1
     UNION SELECT email FROM account_emails
      WHERE account_id IN (SELECT value FROM json_each(?2))`,
  )
    .bind(id, accountIds)
    .all<{ email: string }>();
  const emails = JSON.stringify([
    customer.email.toLowerCase(),
    ...emailRows.results.map((row) => row.email),
  ]);

  const timestamp = now.toISOString();
  // El documento y el celular quedan en un centinela propio de la ficha: así
  // no chocan con la llave única, y si esa persona vuelve a comprar el upsert
  // le crea una ficha nueva. Compra nueva, autorización nueva. Los códigos se
  // descartan antes de anonimizar la cuenta, mientras su correo aún se puede
  // leer.
  const [, , , closed, messages] = await env.DB.batch([
    env.DB.prepare(
      `UPDATE customers
          SET name = ?2, surname = ?2, email = ?2, city = ?2,
              document_type = ?2, document_number = ?3, phone = ?3,
              whatsapp_marketing = 0,
              marketing_updated_at = CASE
                WHEN whatsapp_marketing = 1 THEN ?4
                ELSE marketing_updated_at
              END,
              suppressed_at = ?4,
              updated_at = ?4
        WHERE id = ?1`,
    ).bind(id, SUPRIMIDO, `suprimido-${id}`, timestamp),
    env.DB.prepare(
      `UPDATE account_login_codes SET consumed_at = ?2
        WHERE consumed_at IS NULL
          AND (account_id IN (SELECT value FROM json_each(?1))
               OR email IN (SELECT email FROM accounts
                             WHERE id IN (SELECT value FROM json_each(?1))))`,
    ).bind(accountIds, timestamp),
    env.DB.prepare(
      `DELETE FROM account_emails
        WHERE account_id IN (SELECT value FROM json_each(?1))`,
    ).bind(accountIds),
    env.DB.prepare(
      `UPDATE accounts
          SET email = 'suprimido-' || id,
              session_version = session_version + 1,
              suppressed_at = ?2,
              updated_at = ?2
        WHERE id IN (SELECT value FROM json_each(?1)) AND suppressed_at IS NULL`,
    ).bind(accountIds, timestamp),
    env.DB.prepare(
      `DELETE FROM contact_messages
        WHERE lower(email) IN (SELECT value FROM json_each(?1))`,
    ).bind(emails),
    env.DB.prepare(
      wipeSubscriptionSql(
        "status = 'cancelada' AND id IN (SELECT value FROM json_each(?1))",
        "?2",
      ),
    ).bind(subscriptionIds, timestamp),
  ]);

  return {
    code: "suprimido",
    mensajesBorrados: messages.meta.changes,
    cuentasCerradas: closed.meta.changes,
  };
};

/** Revocación exigida por la Ley 1581: en cualquier momento, no solo en el próximo pedido. */
export const optOutCustomer = async (
  env: Env,
  id: number,
  now: Date,
): Promise<boolean> => {
  const result = await env.DB.prepare(
    `UPDATE customers
     SET whatsapp_marketing = 0, marketing_updated_at = ?2, updated_at = ?2
     WHERE id = ?1`,
  )
    .bind(id, now.toISOString())
    .run();

  return result.meta.changes > 0;
};
