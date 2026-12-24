import type { Catalog, CatalogProduct } from "@/schemas/catalog";
import type { SubscriptionRequest } from "@/schemas/subscription";
import {
  createPreapproval,
  setPreapprovalStatus,
  type MpPreapprovalRequest,
} from "@/services/mercadoPago";
import { planSubscriptionCheck } from "@/services/mpSchedule";
import { colombianDayStamp } from "@/services/orders";
import type { Env } from "@/types/env";
import {
  MAX_OPEN_SUBSCRIPTIONS,
  parseCopPrice,
  priceSubscription,
  SUBSCRIPTION_DISCOUNT_PERCENT,
  SUBSCRIPTION_PENDING_MS,
  subscriptionsPageUrl,
  type CITY_LABELS,
  type OrderActor,
  type SubscriptionCanceller,
  type SubscriptionEventKind,
  type SubscriptionPrice,
  type SubscriptionStatus,
} from "@/utils/constants";
import { uuidFromText } from "@/utils/security";

/**
 * Suscripción mensual (`FMC-0049`, entrega 2): el alta y las consultas de la
 * cuenta y del panel. Lo que depende de la respuesta de Mercado Pago —el estado,
 * los cobros y los pedidos que crean— vive en `subscriptionSync.ts`.
 */

export interface SubscriptionRow {
  id: string;
  account_id: number;
  status: SubscriptionStatus;
  cancelled_by: SubscriptionCanceller | null;
  idempotency_key: string;
  product_id: string;
  product_name: string;
  product_brand: string | null;
  product_size: string | null;
  grinding: string;
  bags: number;
  list_price: number;
  discount_percent: number;
  unit_price: number;
  subtotal: number;
  shipping: number;
  amount: number;
  customer_name: string;
  customer_surname: string;
  phone: string;
  document_type: string;
  document_number: string;
  city: keyof typeof CITY_LABELS;
  neighborhood: string;
  address: string;
  additional_info: string | null;
  payer_email: string;
  terms_version: string;
  privacy_policy_version: string;
  mp_preapproval_id: string | null;
  mp_checkout_url: string | null;
  mp_updated_at: string | null;
  next_payment_date: string | null;
  requested_status: SubscriptionStatus | null;
  requested_by: "cliente" | "negocio" | null;
  requested_at: string | null;
  state_stamp: string;
  next_check_at: string | null;
  check_failures: number;
  last_successful_check_at: string | null;
  created_at: string;
  updated_at: string;
  activated_at: string | null;
  cancelled_at: string | null;
  suppressed_at: string | null;
  /** El correo vigente de la cuenta. */
  email: string;
}

/** Una suscripción siempre se lee con el correo vigente de su cuenta. */
export const SELECT_SUBSCRIPTION = `SELECT s.*, a.email
  FROM subscriptions s JOIN accounts a ON a.id = s.account_id`;

export const findSubscription = (env: Env, id: string) =>
  env.DB.prepare(`${SELECT_SUBSCRIPTION} WHERE s.id = ?1`)
    .bind(id)
    .first<SubscriptionRow>();

/** El dueño va en la consulta: nadie ve la suscripción de otro probando números. */
export const findAccountSubscription = (
  env: Env,
  accountId: number,
  id: string,
) =>
  env.DB.prepare(`${SELECT_SUBSCRIPTION} WHERE s.id = ?1 AND s.account_id = ?2`)
    .bind(id, accountId)
    .first<SubscriptionRow>();

// --- Precio --------------------------------------------------------------------

export type SubscriptionFailure =
  | { code: "producto_inexistente" }
  | { code: "producto_agotado" }
  | { code: "producto_sin_suscripcion" }
  | { code: "monto_no_coincide"; actual: number };

/** El café y su cobro mensual con el catálogo de hoy, o por qué no se puede. */
export const quoteSubscription = (
  catalog: Catalog,
  args: { productId: string; bags: number; expected: number },
):
  | { product: CatalogProduct; price: SubscriptionPrice }
  | { failure: SubscriptionFailure } => {
  const product = catalog.products.find(({ id }) => id === args.productId);
  if (!product) return { failure: { code: "producto_inexistente" } };
  if (!product.suscripcion) {
    return { failure: { code: "producto_sin_suscripcion" } };
  }
  if (!product.stock) return { failure: { code: "producto_agotado" } };

  const price = priceSubscription({
    listPrice: parseCopPrice(product.price),
    shippingPrice: product.shippingPrice,
    bags: args.bags,
  });
  return price.total === args.expected
    ? { product, price }
    : { failure: { code: "monto_no_coincide", actual: price.total } };
};

// --- Alta ----------------------------------------------------------------------

const ID_ATTEMPTS = 5;

const isUniqueViolation = (error: unknown) =>
  error instanceof Error && /UNIQUE constraint failed/i.test(error.message);

/** Número legible, como el de los pedidos: SUS-20261224-001 */
const buildSubscriptionId = async (env: Env, now: Date) => {
  const prefix = `SUS-${colombianDayStamp(now)}-`;
  const row = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM subscriptions WHERE id LIKE ?1",
  )
    .bind(`${prefix}%`)
    .first<{ n: number }>();
  return `${prefix}${String((row?.n ?? 0) + 1).padStart(3, "0")}`;
};

export const findSubscriptionByKey = (
  env: Env,
  accountId: number,
  key: string,
) =>
  env.DB.prepare(
    `${SELECT_SUBSCRIPTION} WHERE s.idempotency_key = ?1 AND s.account_id = ?2`,
  )
    .bind(key, accountId)
    .first<SubscriptionRow>();

/**
 * Guarda la suscripción en `pendiente`, antes de hablar con Mercado Pago, igual
 * que un pedido. `null` si la cuenta ya tiene el máximo: el conteo va en la misma
 * instrucción que inserta, así que varias solicitudes a la vez no se pasan.
 */
export const persistSubscription = async (
  env: Env,
  args: {
    accountId: number;
    request: SubscriptionRequest;
    product: CatalogProduct;
    price: SubscriptionPrice;
    now: Date;
  },
): Promise<SubscriptionRow | null> => {
  const { accountId, request, product, price, now } = args;
  const at = now.toISOString();

  for (let attempt = 0; attempt < ID_ATTEMPTS; attempt++) {
    const id = await buildSubscriptionId(env, now);
    try {
      const { meta } = await env.DB.prepare(
        `INSERT INTO subscriptions (
           id, account_id, idempotency_key,
           product_id, product_name, product_brand, product_size, grinding, bags,
           list_price, discount_percent, unit_price, subtotal, shipping, amount,
           customer_name, customer_surname, phone, document_type, document_number,
           city, neighborhood, address, additional_info, payer_email,
           terms_version, privacy_policy_version,
           state_stamp, next_check_at, created_at, updated_at
         )
         SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20,
                ?21,?22,?23,?24,?25,?26,?27,?28,?29,?30,?30
          WHERE (SELECT COUNT(*) FROM subscriptions
                  WHERE account_id = ?2 AND status != 'cancelada') < ${MAX_OPEN_SUBSCRIPTIONS}`,
      )
        .bind(
          id,
          accountId,
          request.idempotencyKey,
          product.id,
          product.name,
          product.brand,
          product.size,
          request.grinding,
          request.bags,
          price.listPrice,
          SUBSCRIPTION_DISCOUNT_PERCENT,
          price.unitPrice,
          price.subtotal,
          price.shipping,
          price.total,
          request.contact.name,
          request.contact.surname,
          request.contact.phone,
          request.documentType,
          request.documentNumber,
          request.delivery.city,
          request.delivery.neighborhood,
          request.delivery.address,
          request.delivery.additionalInfo ?? null,
          request.payerEmail,
          request.termsVersion,
          request.privacyPolicyVersion,
          crypto.randomUUID(),
          // Nace con su cierre programado: si nunca se autoriza, el cron la cierra.
          new Date(now.getTime() + SUBSCRIPTION_PENDING_MS).toISOString(),
          at,
        )
        .run();
      return meta.changes === 1 ? await findSubscription(env, id) : null;
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      // O dos altas pelearon por el mismo número, o el navegador mandó dos
      // veces la misma llave y ganó la otra petición.
      const raced = await findSubscriptionByKey(
        env,
        accountId,
        request.idempotencyKey,
      );
      if (raced) return raced;
    }
  }
  throw new Error("no se pudo numerar la suscripción");
};

// Mercado Pago exige una dirección de regreso y no acepta una sin https. En
// local manda a su propia página, y quien prueba vuelve a la tienda por su cuenta.
const LOCAL_BACK_URL = "https://www.mercadopago.com.co";

const buildPreapprovalRequest = (
  env: Env,
  sub: SubscriptionRow,
): MpPreapprovalRequest => {
  const backUrl = subscriptionsPageUrl(env.STORE_BASE_URL, sub.id);
  return {
    // Sin el nombre del café: el cliente lo puede cambiar después.
    reason: `Suscripción mensual ${sub.id} — Flormorado Café`,
    external_reference: sub.id,
    payer_email: sub.payer_email,
    back_url: backUrl.startsWith("https://") ? backUrl : LOCAL_BACK_URL,
    status: "pending",
    auto_recurring: {
      frequency: 1,
      frequency_type: "months",
      transaction_amount: sub.amount,
      currency_id: "COP",
    },
  };
};

/**
 * El enlace para autorizar el cobro mensual, o `null` si ya no aplica o Mercado
 * Pago no respondió. Una suscripción tiene una sola autorización: se guarda solo
 * si no había otra, y la que pierde la carrera se cierra sin que nadie haya visto
 * su enlace. Dos vivas serían dos cobros al mes.
 */
export const subscriptionCheckoutUrl = async (
  env: Env,
  sub: SubscriptionRow,
  now: Date,
): Promise<string | null> => {
  const token = env.MP_ACCESS_TOKEN;
  if (!token || sub.status !== "pendiente") return null;
  if (now.getTime() >= Date.parse(sub.created_at) + SUBSCRIPTION_PENDING_MS) {
    return null;
  }
  if (sub.mp_preapproval_id) return sub.mp_checkout_url;

  const result = await createPreapproval(
    token,
    buildPreapprovalRequest(env, sub),
    await uuidFromText(`mp-preapproval:${sub.id}`),
  );
  if (!result.ok || !result.data.init_point) {
    console.error("suscripcion_mp_no_creada", {
      subscriptionId: sub.id,
      error: result.ok ? "sin init_point" : result.error,
    });
    return null;
  }

  const mp = result.data;
  const next = planSubscriptionCheck({
    status: "pendiente",
    createdAt: sub.created_at,
    cancelledAt: null,
    nextPaymentDate: null,
    hasPreapproval: true,
    now: now.getTime(),
  });
  const { meta } = await env.DB.prepare(
    `UPDATE subscriptions
        SET mp_preapproval_id = ?2, mp_checkout_url = ?3, state_stamp = ?4,
            next_check_at = ?5, updated_at = ?6
      WHERE id = ?1 AND mp_preapproval_id IS NULL AND status = 'pendiente'`,
  )
    .bind(
      sub.id,
      mp.id,
      mp.init_point,
      crypto.randomUUID(),
      next === null ? null : new Date(next).toISOString(),
      now.toISOString(),
    )
    .run();
  if (meta.changes === 1) return mp.init_point ?? null;

  const stored = await findSubscription(env, sub.id);
  if (stored?.mp_preapproval_id !== mp.id) {
    console.error("suscripcion_mp_descartada", {
      subscriptionId: sub.id,
      guardada: stored?.mp_preapproval_id,
      descartada: mp.id,
    });
    await setPreapprovalStatus(token, mp.id, "cancelled");
  }
  return stored?.status === "pendiente" ? stored.mp_checkout_url : null;
};

// --- Cuenta --------------------------------------------------------------------

// Campo por campo, y no `s.*`: ni la llave ni lo interno de la conciliación
// tienen por qué salir de aquí.
const PUBLIC_COLUMNS = `s.id, s.status, s.cancelled_by, s.created_at, s.activated_at,
  s.cancelled_at, s.product_id, s.product_name, s.product_size, s.grinding, s.bags,
  s.list_price, s.discount_percent, s.unit_price, s.subtotal, s.shipping, s.amount,
  s.next_payment_date`;

const DELIVERY_COLUMNS = `s.phone, s.city, s.neighborhood, s.address,
  s.additional_info, s.payer_email`;

export type SubscriptionSummary = Pick<
  SubscriptionRow,
  | "id"
  | "status"
  | "cancelled_by"
  | "created_at"
  | "activated_at"
  | "cancelled_at"
  | "product_id"
  | "product_name"
  | "product_size"
  | "grinding"
  | "bags"
  | "list_price"
  | "discount_percent"
  | "unit_price"
  | "subtotal"
  | "shipping"
  | "amount"
  | "next_payment_date"
>;

/**
 * Las suscripciones de la cuenta, de la más reciente a la más antigua. Las que
 * nunca empezaron no salen: el cliente no llegó a tener esa suscripción. La
 * excepción es una con la tarjeta rechazada, porque el cliente entra a buscar qué
 * pasó; en cuanto crea otra deja de salir, para no juntar intentos fallidos.
 */
export const listAccountSubscriptions = async (env: Env, accountId: number) => {
  const { results } = await env.DB.prepare(
    `SELECT ${PUBLIC_COLUMNS} FROM subscriptions s
      WHERE s.account_id = ?1
        AND (s.status != 'cancelada' OR s.activated_at IS NOT NULL
             OR (EXISTS (SELECT 1 FROM subscription_charges c
                          WHERE c.subscription_id = s.id
                            AND c.payment_status = 'rejected')
                 AND NOT EXISTS (SELECT 1 FROM subscriptions later
                                  WHERE later.account_id = s.account_id
                                    AND later.created_at > s.created_at)))
      ORDER BY s.created_at DESC, s.id DESC`,
  )
    .bind(accountId)
    .all<SubscriptionSummary>();
  return results;
};

export interface ChargeView {
  id: string;
  status: string;
  amount: number;
  debit_date: string | null;
  retry_attempt: number;
  payment_id: string | null;
  payment_status: string | null;
  payment_status_detail: string | null;
  issue: string | null;
  /** El pedido que creó el cobro, y cómo va. */
  order_id: string | null;
  order_status: string | null;
}

export interface SubscriptionEventView {
  id: string;
  kind: SubscriptionEventKind;
  actor: OrderActor;
  created_at: string;
}

// El estado sale del pago cuando ya creó su pedido: Mercado Pago anota ahí una
// devolución o un contracargo, y el cobro de la suscripción sigue en `approved`.
const chargesStatement = (env: Env, id: string) =>
  env.DB.prepare(
    `SELECT c.id, c.status, c.amount, c.debit_date, c.retry_attempt, c.payment_id,
            COALESCE(p.status, c.payment_status) AS payment_status,
            CASE WHEN p.id IS NULL THEN c.payment_status_detail
                 ELSE p.status_detail END AS payment_status_detail,
            c.issue, c.order_id, o.status AS order_status
       FROM subscription_charges c
       LEFT JOIN orders o ON o.id = c.order_id
       LEFT JOIN mp_payments p ON p.id = c.payment_id
      WHERE c.subscription_id = ?1
      ORDER BY COALESCE(c.debit_date, c.first_seen_at) DESC, c.id DESC`,
  ).bind(id);

/**
 * Lo que el cliente ve de una suscripción suya. `history` son las veces que cambió
 * de estado, de la más reciente a la más antigua; lo que cambió de su entrega no va,
 * porque ya lo ve al día en la misma página.
 */
export const getAccountSubscription = async (
  env: Env,
  accountId: number,
  id: string,
) => {
  const [found, charges, history] = await env.DB.batch([
    env.DB.prepare(
      `SELECT ${PUBLIC_COLUMNS}, ${DELIVERY_COLUMNS} FROM subscriptions s
        WHERE s.id = ?1 AND s.account_id = ?2`,
    ).bind(id, accountId),
    chargesStatement(env, id),
    env.DB.prepare(
      `SELECT id, kind, actor, created_at FROM subscription_events
        WHERE subscription_id = ?1
          AND kind IN ('activada', 'pausada', 'reanudada', 'cancelada')
        ORDER BY created_at DESC, rowid DESC`,
    ).bind(id),
  ]);
  const subscription = found.results[0] as unknown as
    | (SubscriptionSummary &
        Pick<
          SubscriptionRow,
          | "phone"
          | "city"
          | "neighborhood"
          | "address"
          | "additional_info"
          | "payer_email"
        >)
    | undefined;
  if (!subscription) return null;

  return {
    subscription,
    charges: (charges.results as unknown as ChargeView[]).map((charge) => ({
      id: charge.id,
      status: charge.status,
      amount: charge.amount,
      debit_date: charge.debit_date,
      payment_status: charge.payment_status,
      order_id: charge.order_id,
      order_status: charge.order_status,
    })),
    history: history.results as unknown as SubscriptionEventView[],
  };
};

// --- Panel ---------------------------------------------------------------------

export interface AdminSubscriptionItem extends SubscriptionSummary {
  customer_name: string;
  customer_surname: string;
  phone: string;
  city: string;
  email: string;
  /** Pedidos que ha creado, sin los cancelados. */
  deliveries: number;
}

const ADMIN_FILTERS = `(?1 IS NULL
    OR s.id LIKE ?1
    OR s.document_number LIKE ?1
    OR s.phone LIKE ?1
    OR a.email LIKE ?1
    OR s.payer_email LIKE ?1
    OR (s.customer_name || ' ' || s.customer_surname) LIKE ?1)
  AND (?2 IS NULL OR s.status = ?2)`;

export const listSubscriptions = async (
  env: Env,
  args: { limit: number; offset: number; q?: string; status?: string },
) => {
  const q = args.q ? `%${args.q}%` : null;
  const status = args.status ?? null;
  const from = "FROM subscriptions s JOIN accounts a ON a.id = s.account_id";

  const [rows, count] = await env.DB.batch([
    env.DB.prepare(
      `SELECT ${PUBLIC_COLUMNS}, s.customer_name, s.customer_surname, s.phone,
              s.city, a.email,
              (SELECT COUNT(*) FROM orders o
                WHERE o.subscription_id = s.id AND o.status != 'cancelado') AS deliveries
         ${from} WHERE ${ADMIN_FILTERS}
        ORDER BY s.created_at DESC, s.id DESC
        LIMIT ?3 OFFSET ?4`,
    ).bind(q, status, args.limit, args.offset),
    env.DB.prepare(`SELECT COUNT(*) AS n ${from} WHERE ${ADMIN_FILTERS}`).bind(
      q,
      status,
    ),
  ]);
  return {
    subscriptions: rows.results as unknown as AdminSubscriptionItem[],
    total: (count.results[0] as { n: number } | undefined)?.n ?? 0,
  };
};

export const getSubscriptionDetail = async (env: Env, id: string) => {
  const [found, charges, events] = await env.DB.batch([
    env.DB.prepare(
      `SELECT ${PUBLIC_COLUMNS}, ${DELIVERY_COLUMNS}, s.customer_name,
              s.customer_surname, s.document_type, s.document_number, a.email,
              s.terms_version, s.privacy_policy_version, s.mp_preapproval_id,
              s.last_successful_check_at, s.suppressed_at
         FROM subscriptions s JOIN accounts a ON a.id = s.account_id
        WHERE s.id = ?1`,
    ).bind(id),
    chargesStatement(env, id),
    env.DB.prepare(
      `SELECT id, kind, actor, detail, created_at FROM subscription_events
        WHERE subscription_id = ?1 ORDER BY created_at, rowid`,
    ).bind(id),
  ]);
  const subscription = found.results[0] as unknown as
    (AdminSubscriptionItem & Pick<SubscriptionRow, "product_id">) | undefined;
  if (!subscription) return null;

  return {
    subscription,
    charges: charges.results as unknown as ChargeView[],
    events: (
      events.results as unknown as (SubscriptionEventView & {
        detail: string | null;
      })[]
    ).map(({ detail, ...event }) => ({
      ...event,
      detail: detail ? (JSON.parse(detail) as Record<string, unknown>) : null,
    })),
  };
};
