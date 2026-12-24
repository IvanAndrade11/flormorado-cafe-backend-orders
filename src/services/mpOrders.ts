import { meterOf } from "@/services/cronBudget";
import {
  cancelOrder,
  createOrder,
  getOrder,
  getPayment,
  searchPayments,
  type MpOrder,
  type MpOrderPayment,
  type MpOrderRequest,
  type MpPayment,
  type MpResult,
} from "@/services/mercadoPago";
import {
  loadMoneyState,
  planRefunds,
  refundStatements,
  stampGuard,
  type PaymentMoney,
} from "@/services/mpRefunds";
import {
  closingTime,
  jitter,
  nextAudit,
  paymentDeadline,
  planNextCheck,
  planRetry,
  type CheckPlan,
} from "@/services/mpSchedule";
import { deliverOutbox, OUTBOX_INSERT } from "@/services/outbox";
import {
  anomalyAlertStatements,
  hasOpenChangeAlert,
  openOrphanPaymentAlert,
} from "@/services/paymentAlerts";
import { handleSubscriptionPayment } from "@/services/subscriptionSync";
import type { Env } from "@/types/env";
import {
  CRITICAL_ANOMALIES,
  CANCELLED,
  isMpOrderInProgress,
  isMpOrderRejected,
  isMpPaymentInProgress,
  isPaidMpPayment,
  MP_ORDER_CLOSED,
  MP_ORDER_OPEN,
  MP_ORDER_PAID,
  MP_PAYMENT_REFUNDED,
  paymentPageUrl,
  type OrderActor,
  type RefundReason,
} from "@/utils/constants";
import { parsePesos } from "@/utils/money";
import { toHex, uuidFromText } from "@/utils/security";

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

/** Cuánto puede tardar la búsqueda de Mercado Pago en ver un pago recién hecho. */
const SEARCH_LAG = HOUR;

// No se abre una orden que vencería antes de que un PSE alcance a terminar:
// Mercado Pago le da al comprador 20 minutos en el banco.
const MIN_PAYMENT_TIME_MS = 30 * MINUTE;

// Con tres respuestas seguidas que traen datos distintos con la misma fecha,
// una persona tiene que mirar.
const CONFLICTS_FOR_ANOMALY = 3;

/** Lo que la tienda le muestra al comprador sobre su pago. */
export type PaymentState = "aprobado" | "pendiente" | "rechazado" | "sin_pago";

export interface MpOrderRow {
  id: string;
  created_at: string;
  status: string;
  idempotency_key: string;
  customer_name: string;
  customer_surname: string;
  email: string;
  phone: string;
  total: number;
  paid_at: string | null;
  mp_order_id: string | null;
  mp_checkout_url: string | null;
  mp_expires_at: string | null;
  mp_status: string | null;
  mp_status_detail: string | null;
  mp_state_stamp: string | null;
  mp_updated_at: string | null;
  mp_fingerprint: string | null;
  mp_seen_fingerprint: string | null;
  mp_conflicts: number;
  mp_failures: number;
  mp_in_progress_since: string | null;
  mp_anomaly: string | null;
  mp_next_check_at: string | null;
  mp_check_kind: string | null;
  mp_audit_next_at: string | null;
  mp_audit_step: number;
  /** En un pedido de suscripción, `mp_order_id` es el número de su pago. */
  subscription_id: string | null;
}

const MP_ORDER_FIELDS: (keyof MpOrderRow)[] = [
  "id",
  "created_at",
  "status",
  "idempotency_key",
  "customer_name",
  "customer_surname",
  "email",
  "phone",
  "total",
  "paid_at",
  "mp_order_id",
  "mp_checkout_url",
  "mp_expires_at",
  "mp_status",
  "mp_status_detail",
  "mp_state_stamp",
  "mp_updated_at",
  "mp_fingerprint",
  "mp_seen_fingerprint",
  "mp_conflicts",
  "mp_failures",
  "mp_in_progress_since",
  "mp_anomaly",
  "mp_next_check_at",
  "mp_check_kind",
  "mp_audit_next_at",
  "mp_audit_step",
  "subscription_id",
];

/** Las columnas de `MpOrderRow`; con alias, nombradas igual para un `JOIN` o un `UNION`. */
export const mpOrderColumns = (alias?: string) =>
  MP_ORDER_FIELDS.map((field) =>
    alias ? `${alias}.${field} AS ${field}` : field,
  ).join(", ");

/** Un pedido recién guardado, tal como queda en la base, sin volver a leerlo. */
export const freshMpOrder = (
  order: Pick<
    MpOrderRow,
    | "id"
    | "created_at"
    | "idempotency_key"
    | "customer_name"
    | "customer_surname"
    | "email"
    | "phone"
    | "total"
  >,
): MpOrderRow => ({
  ...order,
  status: "nuevo",
  paid_at: null,
  mp_order_id: null,
  mp_checkout_url: null,
  mp_expires_at: null,
  mp_status: null,
  mp_status_detail: null,
  mp_state_stamp: null,
  mp_updated_at: null,
  mp_fingerprint: null,
  mp_seen_fingerprint: null,
  mp_conflicts: 0,
  mp_failures: 0,
  mp_in_progress_since: null,
  mp_anomaly: null,
  mp_next_check_at: new Date(closingTime(order.created_at)).toISOString(),
  mp_check_kind: "cierre",
  mp_audit_next_at: null,
  mp_audit_step: 0,
  subscription_id: null,
});

export const findMpOrder = (env: Env, id: string) =>
  env.DB.prepare(
    `SELECT ${mpOrderColumns()} FROM orders
      WHERE id = ?1 AND payment_method = 'mercado_pago'`,
  )
    .bind(id)
    .first<MpOrderRow>();

/**
 * El pedido de Mercado Pago cuyo número y llave coinciden. La llave de
 * idempotencia solo la conoce el navegador que hizo la compra, así que sirve
 * de credencial para consultar el pago sin cuenta.
 */
export const findMpOrderByKey = (env: Env, id: string, key: string) =>
  env.DB.prepare(
    `SELECT ${mpOrderColumns()} FROM orders
      WHERE id = ?1 AND idempotency_key = ?2 AND payment_method = 'mercado_pago'`,
  )
    .bind(id, key)
    .first<MpOrderRow>();

/** El pedido de suscripción que creó un pago. */
const findDelivery = (env: Env, paymentId: string) =>
  env.DB.prepare(
    `SELECT ${mpOrderColumns()} FROM orders
      WHERE mp_order_id = ?1 AND subscription_id IS NOT NULL`,
  )
    .bind(paymentId)
    .first<MpOrderRow>();

/** Lo que se sabe del pago sin preguntarle a Mercado Pago. */
export const storedPaymentState = (
  order: Pick<
    MpOrderRow,
    "paid_at" | "mp_in_progress_since" | "mp_status" | "mp_status_detail"
  >,
): PaymentState => {
  if (order.paid_at) return "aprobado";
  if (
    order.mp_in_progress_since ||
    isMpOrderInProgress(order.mp_status, order.mp_status_detail)
  ) {
    return "pendiente";
  }
  return isMpOrderRejected(order.mp_status, order.mp_status_detail)
    ? "rechazado"
    : "sin_pago";
};

// Duración ISO 8601 que pide `expiration_time`, por ejemplo `PT23H59M`.
const isoDuration = (ms: number) => {
  const minutes = Math.floor(ms / MINUTE);
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return `PT${hours > 0 ? `${hours}H` : ""}${rest > 0 || hours === 0 ? `${rest}M` : ""}`;
};

const newStamp = () => crypto.randomUUID();

const buildOrderRequest = (
  env: Env,
  order: MpOrderRow,
  remainingMs: number,
): MpOrderRequest => {
  const returnUrl = paymentPageUrl(
    env.STORE_BASE_URL,
    order.id,
    order.idempotency_key,
  );
  const title = `Pedido ${order.id} — Flormorado Café`;

  return {
    type: "online",
    processing_mode: "manual",
    capture_mode: "automatic_async",
    external_reference: order.id,
    description: title,
    // Un solo ítem por el total, envío incluido: el detalle ya está en el
    // correo y en la tienda, y así el cobro no puede diferir del pedido.
    total_amount: String(order.total),
    expiration_time: isoDuration(remainingMs),
    payer: {
      email: order.email,
      first_name: order.customer_name,
      last_name: order.customer_surname,
    },
    items: [
      {
        external_code: order.id,
        title,
        quantity: 1,
        unit_price: String(order.total),
      },
    ],
    config: {
      statement_descriptor: "FLORMORADO",
      // Sin efectivo ni cajero: un pago que tarda días no cabe en la ventana
      // de 24 horas del pedido.
      payment_method: { not_allowed_types: ["ticket", "atm"] },
      // Mercado Pago no devuelve al comprador a una URL sin https: en local
      // vuelve a la tienda por su cuenta.
      ...(returnUrl.startsWith("https://")
        ? {
            online: {
              success_url: returnUrl,
              failure_url: returnUrl,
              pending_url: returnUrl,
              auto_return: "approved" as const,
            },
          }
        : {}),
    },
  };
};

/**
 * Abre la orden de Mercado Pago del pedido y la guarda. Un pedido tiene una
 * sola orden, aunque lleguen varias solicitudes a la vez:
 *   · la llave de idempotencia sale del número de pedido, así que Mercado Pago
 *     devuelve la misma orden a todas;
 *   · la orden se guarda solo si el pedido no tenía una, y la solicitud que
 *     llega tarde devuelve el enlace de la que se guardó. El suyo nunca sale
 *     del Worker, así que nadie puede pagarlo.
 * Con la orden abierta, el pedido pasa del calendario de cierre al de rutina.
 */
const openMpOrder = async (
  env: Env,
  token: string,
  order: MpOrderRow,
  now: Date,
): Promise<string | null> => {
  const deadline = paymentDeadline(order.created_at);
  const remaining = deadline - now.getTime();

  const result = await createOrder(
    token,
    buildOrderRequest(env, order, remaining),
    await uuidFromText(`mp-order:${order.id}`),
  );
  if (!result.ok || !result.data.checkout_url) {
    console.error("orden_mp_no_creada", {
      orderId: order.id,
      error: result.ok ? "sin checkout_url" : result.error,
    });
    return null;
  }

  const mp = result.data;
  const plan = planNextCheck({
    createdAt: order.created_at,
    active: true,
    hasMpOrder: true,
    inProgress: false,
    mpClosed: false,
    inProgressSince: null,
    anomaly: false,
    now: now.getTime(),
  });
  const { meta } = await env.DB.prepare(
    `UPDATE orders
        SET mp_order_id = ?2, mp_checkout_url = ?3, mp_expires_at = ?4,
            mp_status = ?5, mp_status_detail = ?6, mp_state_stamp = ?7,
            mp_next_check_at = ?8, mp_check_kind = ?9
      WHERE id = ?1 AND mp_order_id IS NULL AND status = 'nuevo'`,
  )
    .bind(
      order.id,
      mp.id,
      mp.checkout_url,
      new Date(deadline).toISOString(),
      mp.status,
      mp.status_detail ?? null,
      newStamp(),
      plan ? new Date(plan.at).toISOString() : null,
      plan?.kind ?? null,
    )
    .run();
  if (meta.changes === 1) return mp.checkout_url ?? null;

  const stored = await env.DB.prepare(
    "SELECT mp_order_id, mp_checkout_url FROM orders WHERE id = ?1",
  )
    .bind(order.id)
    .first<{ mp_order_id: string | null; mp_checkout_url: string | null }>();
  if (stored?.mp_order_id && stored.mp_order_id !== mp.id) {
    console.error("orden_mp_descartada", {
      orderId: order.id,
      guardada: stored.mp_order_id,
      descartada: mp.id,
    });
  }
  return stored?.mp_checkout_url ?? null;
};

/**
 * Si el pedido todavía se puede empezar a pagar: ni pagado ni cancelado, con su
 * orden de Mercado Pago vigente o, si no alcanzó a abrirse, con tiempo de abrirla.
 */
export const canStartPayment = (
  order: Pick<
    MpOrderRow,
    | "status"
    | "paid_at"
    | "created_at"
    | "mp_checkout_url"
    | "mp_expires_at"
    | "mp_status"
  >,
  now: Date,
) => {
  if (order.paid_at || order.status !== "nuevo") return false;
  if (!order.mp_checkout_url) {
    return (
      paymentDeadline(order.created_at) - now.getTime() >= MIN_PAYMENT_TIME_MS
    );
  }

  const closed =
    order.mp_status !== null && MP_ORDER_CLOSED.includes(order.mp_status);
  const expired =
    order.mp_expires_at !== null &&
    now.getTime() >= Date.parse(order.mp_expires_at);
  return !closed && !expired;
};

/**
 * Enlace para pagar el pedido, o `null` si ya no se puede pagar o Mercado Pago
 * no respondió. Con una orden guardada devuelve su enlace sin llamar a Mercado
 * Pago; nunca abre una segunda.
 */
export const paymentUrl = async (
  env: Env,
  order: MpOrderRow,
  now: Date,
): Promise<string | null> => {
  if (!env.MP_ACCESS_TOKEN || !canStartPayment(order, now)) return null;

  return (
    order.mp_checkout_url ?? openMpOrder(env, env.MP_ACCESS_TOKEN, order, now)
  );
};

/** La hora hasta la que se puede empezar a pagar el pedido. */
export const paymentExpiresAt = (
  order: Pick<MpOrderRow, "created_at" | "mp_expires_at">,
) =>
  order.mp_expires_at ??
  new Date(paymentDeadline(order.created_at)).toISOString();

export interface SyncOutcome {
  state: PaymentState;
  /** Este llamado fue el que pasó el pedido a `pago_confirmado`. */
  confirmed: boolean;
  /** Quedó al menos un correo en el outbox. */
  queued: boolean;
  /** Mercado Pago respondió con la orden de este pedido. */
  reached: boolean;
  /**
   * Lo guardado refleja esta respuesta: se aplicó, o era idéntica a lo
   * guardado. Solo con esto se puede cancelar.
   */
  trusted: boolean;
  /** Hay un pago que todavía puede terminar aprobado. */
  inProgress: boolean;
  /** La orden de Mercado Pago ya no acepta pagos. */
  closed: boolean;
  /** La orden todavía acepta pagos, según esta respuesta. */
  acceptsPayments: boolean;
  /** Algo no cuadra y una persona tiene que mirarlo. */
  anomaly: boolean;
  /** La consulta a Mercado Pago falló. */
  error: boolean;
  /** La versión del dinero que dejó esta consulta, para cancelar sobre ella. */
  stamp: string | null;
}

const outcome = (
  order: MpOrderRow,
  patch: Partial<SyncOutcome>,
): SyncOutcome => ({
  state: storedPaymentState(order),
  confirmed: false,
  queued: false,
  reached: false,
  trusted: false,
  inProgress: false,
  closed: false,
  acceptsPayments: false,
  anomaly: false,
  error: false,
  stamp: order.mp_state_stamp,
  ...patch,
});

// --- Lectura de la respuesta -------------------------------------------------

interface ParsedPayment {
  id: string;
  status: string;
  statusDetail: string | null;
  amount: number;
  currency: string;
  /** `null` si Mercado Pago no lo mandó: se conserva lo guardado. */
  refunded: number | null;
  methodType: string | null;
  methodId: string | null;
}

interface ParsedOrder {
  total: number;
  payments: ParsedPayment[];
  /** De un número de operación al id que Orders le da al mismo pago. */
  orderIds: Map<string, string>;
  updatedAt: number | null;
  fingerprint: string;
}

const encoder = new TextEncoder();

const COP = "COP";

// Lo reembolsado de un pago: `undefined` si el monto no se puede leer.
const parseRefunded = (
  value: unknown,
  status: string,
  amount: number,
): number | null | undefined => {
  const refunded = parsePesos(value);
  if (refunded.ok) return refunded.value;
  if (refunded.reason !== "ausente") return undefined;
  // Sin el campo, un pago reembolsado del todo se toma por su monto.
  return MP_PAYMENT_REFUNDED.includes(status) ? amount : null;
};

/**
 * Si un pago de la orden trae su número de operación, que es el `id` con que
 * sale en la búsqueda. Con PSE, `reference_id` puede venir con otro código
 * (`000jeeiqxx`), que no sirve para reconocerlo.
 */
const hasOperationNumber = (
  payment: MpOrderPayment,
): payment is MpOrderPayment & { reference_id: string } =>
  /^\d+$/.test(payment.reference_id ?? "");

/**
 * En qué va un pago, con los nombres de cualquiera de las dos APIs. Sirve para
 * emparejar un pago de la orden sin número de operación con el de la búsqueda:
 * mismo monto y misma situación. Contarlo dos veces abriría un reembolso por un
 * cobro doble que no ocurrió.
 */
const situationOf = (status: string, detail: string | null | undefined) => {
  if (isPaidMpPayment(status, detail)) return "pagado";
  if (isMpPaymentInProgress(status, detail)) return "en_curso";
  return MP_PAYMENT_REFUNDED.includes(status) ? "reembolsado" : "cerrado";
};

/**
 * Junta lo que Mercado Pago dice del pedido por sus dos vías: la orden y la
 * búsqueda de pagos por número de pedido. Hacen falta las dos porque un pago
 * aprobado puede no aparecer nunca en la orden (visto en el sandbox el
 * 2026-12-21): la orden dice hasta cuándo se puede pagar, y la búsqueda, qué se
 * pagó.
 *
 *   · Un pago es el mismo en las dos por su número de operación, que es también
 *     su id aquí. Si está en las dos, manda la búsqueda, que trae lo
 *     reembolsado acumulado.
 *   · Uno que solo trae la orden también cuenta: la búsqueda puede tardar en
 *     verlo.
 *   · Uno de la orden sin número de operación se empareja con uno de la búsqueda
 *     por el mismo monto y la misma situación, y cada uno se empareja una sola
 *     vez: así ni se cuenta doble el mismo pago ni se pierde un cobro doble.
 *   · `payments` es `null` cuando la búsqueda falló (ver `reconcile`).
 *
 * Lee los montos en pesos enteros y calcula la huella: un SHA-256 de lo
 * financiero (estados y montos), sin lo que cambia sin importar, como el
 * enlace. `null` si un monto no se puede leer o trae centavos.
 */
const parseSnapshot = async (
  mp: MpOrder,
  payments: MpPayment[] | null,
): Promise<ParsedOrder | null> => {
  const total = parsePesos(mp.total_amount);
  if (!total.ok) return null;

  const currency = mp.currency ?? COP;
  const dates = [mp.last_updated_date];
  const parsed = new Map<string, ParsedPayment>();

  for (const payment of payments ?? []) {
    const id = String(payment.id);
    const amount = parsePesos(payment.transaction_amount);
    if (!amount.ok) return null;
    const refunded = parseRefunded(
      payment.transaction_amount_refunded,
      payment.status,
      amount.value,
    );
    if (refunded === undefined) return null;

    dates.push(payment.date_last_updated ?? undefined);
    parsed.set(id, {
      id,
      status: payment.status,
      statusDetail: payment.status_detail ?? null,
      amount: amount.value,
      currency: payment.currency_id ?? currency,
      refunded,
      methodType: payment.payment_type_id ?? null,
      methodId: payment.payment_method_id ?? null,
    });
  }

  const searched = [...parsed.values()];
  const orderIds = new Map<string, string>();
  const inOrder = mp.transactions?.payments ?? [];
  // Primero los que traen número de operación: así uno sin número no se empareja
  // con un pago de la búsqueda que ya es de otro.
  const numbered = inOrder.filter(hasOperationNumber);
  const unnumbered = inOrder.filter((payment) => !hasOperationNumber(payment));
  for (const payment of [...numbered, ...unnumbered]) {
    const amount = parsePesos(payment.amount ?? payment.paid_amount);
    let id = payment.id;
    if (hasOperationNumber(payment)) {
      id = payment.reference_id;
      orderIds.set(id, payment.id);
      if (parsed.has(id)) continue;
    } else {
      const same = searched.find(
        (other) =>
          !orderIds.has(other.id) &&
          amount.ok &&
          other.amount === amount.value &&
          situationOf(other.status, other.statusDetail) ===
            situationOf(payment.status, payment.status_detail),
      );
      if (same) {
        orderIds.set(same.id, payment.id);
        continue;
      }
    }

    if (!amount.ok) return null;
    const refunded = parseRefunded(
      payment.refunded_amount,
      payment.status,
      amount.value,
    );
    if (refunded === undefined) return null;

    parsed.set(id, {
      id,
      status: payment.status,
      statusDetail: payment.status_detail ?? null,
      amount: amount.value,
      currency,
      refunded,
      methodType: payment.payment_method?.type ?? null,
      methodId: payment.payment_method?.id ?? null,
    });
  }
  const merged = [...parsed.values()].sort((a, b) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  );

  // La fecha de la respuesta es la más nueva de las que trae: un pago que no
  // llega a la orden tampoco mueve la fecha de la orden.
  const times = dates
    .map((date) => (date ? Date.parse(date) : NaN))
    .filter((time) => !Number.isNaN(time));
  const canonical = JSON.stringify({
    status: mp.status,
    statusDetail: mp.status_detail ?? null,
    currency: mp.currency ?? null,
    total: total.value,
    payments: merged.map((payment) => [
      payment.id,
      payment.status,
      payment.statusDetail,
      payment.amount,
      payment.currency,
      payment.refunded,
    ]),
  });
  const digest = await crypto.subtle.digest(
    "SHA-256",
    encoder.encode(canonical),
  );

  return {
    total: total.value,
    payments: merged,
    orderIds,
    updatedAt: times.length > 0 ? Math.max(...times) : null,
    fingerprint: toHex(new Uint8Array(digest)),
  };
};

type Freshness = "aplicar" | "igual" | "vieja" | "distinta";

/**
 * Si una respuesta se aplica. Su fecha es la más nueva entre la de la orden y
 * las de sus pagos, y sola no identifica una versión: dos respuestas pueden
 * tener la misma fecha y datos distintos.
 *
 *   · Fecha más vieja que la aplicada: no se aplica.
 *   · Fecha más nueva: se aplica.
 *   · Misma fecha (o una de las dos ilegible) y la misma huella: se ignora.
 *   · Misma fecha y otra huella: se vuelve a consultar, salvo que sea la misma
 *     huella vista la vez anterior; dos consultas seguidas iguales son la
 *     versión vigente, y esa se aplica.
 */
const freshness = (order: MpOrderRow, parsed: ParsedOrder): Freshness => {
  if (order.mp_fingerprint === null) return "aplicar";

  const stored = order.mp_updated_at ? Date.parse(order.mp_updated_at) : NaN;
  if (parsed.updatedAt !== null && !Number.isNaN(stored)) {
    if (parsed.updatedAt < stored) return "vieja";
    if (parsed.updatedAt > stored) return "aplicar";
  }

  if (parsed.fingerprint === order.mp_fingerprint) return "igual";
  if (parsed.fingerprint === order.mp_seen_fingerprint) return "aplicar";
  return "distinta";
};

const iso = (ms: number | null | undefined) =>
  ms === null || ms === undefined ? null : new Date(ms).toISOString();

const isDue = (at: string | null, now: Date) =>
  at !== null && Date.parse(at) <= now.getTime() + DUE_TOLERANCE_MS;

/**
 * El cron toma lo que vence dentro de este margen, para que una revisión
 * programada a los 15 minutos no se vaya a la pasada siguiente por segundos.
 */
export const DUE_TOLERANCE_MS = 2 * MINUTE;

// --- Escrituras sin aplicar --------------------------------------------------

/**
 * Una consulta que no sirvió: Mercado Pago no respondió, la orden no era de
 * este pedido o la respuesta era más vieja que lo guardado. Solo se reprograma
 * lo que ya tenía revisión: un pedido cerrado no vuelve a conciliarse por un
 * error de red, pero su vigilancia o la verificación de su reembolso sí se
 * reintentan. Exige la versión que se leyó: si otra vía aplicó algo en medio,
 * su calendario manda.
 */
const recordFailure = (env: Env, order: MpOrderRow, now: Date) => {
  const retry = iso(planRetry(order.mp_failures + 1, now.getTime()).at);
  const dueBy = iso(now.getTime() + DUE_TOLERANCE_MS);
  return env.DB.batch([
    env.DB.prepare(
      `UPDATE orders
          SET mp_failures = mp_failures + 1,
              mp_next_check_at = CASE WHEN mp_next_check_at IS NOT NULL THEN ?3 END,
              mp_check_kind = CASE WHEN mp_next_check_at IS NOT NULL THEN 'incierto' END,
              mp_audit_next_at = CASE WHEN mp_audit_next_at <= ?4 THEN ?3 ELSE mp_audit_next_at END
        WHERE id = ?1 AND mp_state_stamp IS ?2`,
    ).bind(order.id, order.mp_state_stamp, retry, dueBy),
    env.DB.prepare(
      `UPDATE mp_payments SET refund_next_check_at = ?3
        WHERE order_id = ?1 AND refund_next_check_at <= ?4
          AND EXISTS (SELECT 1 FROM orders WHERE id = ?1 AND mp_state_stamp IS ?2)`,
    ).bind(order.id, order.mp_state_stamp, retry, dueBy),
  ]);
};

/**
 * Misma fecha y datos distintos a los aplicados: no se aplica, se guarda la
 * huella vista y se vuelve a consultar pronto, aunque el pedido esté cerrado.
 * A la tercera seguida queda la incidencia `respuesta_cambiante`.
 */
const recordConflict = (
  env: Env,
  order: MpOrderRow,
  parsed: ParsedOrder,
  now: Date,
) => {
  const conflicts = order.mp_conflicts + 1;
  const retry = iso(planRetry(conflicts, now.getTime()).at);
  const anomaly =
    conflicts >= CONFLICTS_FOR_ANOMALY ? "respuesta_cambiante" : null;
  const update = env.DB.prepare(
    `UPDATE orders
        SET mp_failures = mp_failures + 1, mp_conflicts = ?3,
            mp_seen_fingerprint = ?4,
            mp_next_check_at = ?5, mp_check_kind = 'incierto',
            mp_anomaly_at = CASE WHEN ?6 IS NOT NULL AND mp_anomaly IS NOT ?6 THEN ?7 ELSE mp_anomaly_at END,
            mp_anomaly = COALESCE(?6, mp_anomaly)
      WHERE id = ?1 AND mp_state_stamp IS ?2`,
  ).bind(
    order.id,
    order.mp_state_stamp,
    conflicts,
    parsed.fingerprint,
    retry,
    anomaly,
    now.toISOString(),
  );
  return env.DB.batch([
    update,
    ...(anomaly ? anomalyAlertStatements(env, order.id, anomaly, now) : []),
  ]);
};

/** Un monto ilegible o con centavos: no se aplica nada y una persona mira. */
const recordInvalidAmount = (env: Env, order: MpOrderRow, now: Date) => {
  const retry = iso(planRetry(order.mp_failures + 1, now.getTime()).at);
  return env.DB.batch([
    env.DB.prepare(
      `UPDATE orders
          SET mp_failures = mp_failures + 1,
              mp_next_check_at = ?3, mp_check_kind = 'incierto',
              mp_anomaly_at = CASE WHEN mp_anomaly IS 'monto_invalido' THEN mp_anomaly_at ELSE ?4 END,
              mp_anomaly = 'monto_invalido'
        WHERE id = ?1 AND mp_state_stamp IS ?2`,
    ).bind(order.id, order.mp_state_stamp, retry, now.toISOString()),
    ...anomalyAlertStatements(env, order.id, "monto_invalido", now),
  ]);
};

// --- Decisiones a partir de una respuesta confiable --------------------------

interface Verdict {
  state: PaymentState;
  inProgress: boolean;
  closed: boolean;
  acceptsPayments: boolean;
}

/**
 * Qué dice Mercado Pago del pedido, sin mirar lo guardado. Un pago aprobado
 * cuenta aunque la orden siga sin mostrarlo.
 */
const readVerdict = (mp: MpOrder, parsed: ParsedOrder): Verdict => {
  const inProgress =
    isMpOrderInProgress(mp.status, mp.status_detail) ||
    parsed.payments.some((payment) =>
      isMpPaymentInProgress(payment.status, payment.statusDetail),
    );
  const paid = parsed.payments.some((payment) =>
    isPaidMpPayment(payment.status, payment.statusDetail),
  );
  const state: PaymentState = paid
    ? "aprobado"
    : inProgress
      ? "pendiente"
      : isMpOrderRejected(mp.status, mp.status_detail) ||
          parsed.payments.length > 0
        ? "rechazado"
        : "sin_pago";

  return {
    state,
    inProgress,
    closed: MP_ORDER_CLOSED.includes(mp.status),
    acceptsPayments: MP_ORDER_OPEN.includes(mp.status),
  };
};

/** Vigilancia posterior al cierre después de una consulta confiable. */
const auditAfter = (
  order: MpOrderRow,
  plan: CheckPlan | null,
  resolved: boolean,
  now: Date,
): { step: number; at: string | null } => {
  const time = now.getTime();
  const hasMpOrder = order.mp_order_id !== null;
  // Un reembolso que se resuelve vuelve a empezar la vigilancia.
  if (resolved && hasMpOrder) {
    const audit = nextAudit(0, time);
    return { step: audit.step, at: iso(audit.at) };
  }
  // Recién cerrado: la primera vigilancia, a +1 día.
  if (plan === null && order.mp_audit_step === 0 && hasMpOrder) {
    const audit = nextAudit(0, time);
    return { step: audit.step, at: iso(audit.at) };
  }
  // Esta consulta fue la vigilancia que tocaba: la siguiente, o ninguna.
  if (isDue(order.mp_audit_next_at, now)) {
    const audit = nextAudit(order.mp_audit_step, time);
    return { step: audit.step, at: iso(audit.at) };
  }
  return { step: order.mp_audit_step, at: order.mp_audit_next_at };
};

// Anomalías que salen de que las respuestas no cuadran entre sí; una respuesta
// idéntica a la aplicada las despeja. Las de los datos (`monto_no_coincide`,
// `reembolso_retrocede`, `pago_aplicado_cambio`) solo las despeja una
// respuesta nueva que ya no las tenga.
const RESPONSE_ANOMALIES = ["respuesta_cambiante", "monto_invalido"];

/**
 * La respuesta es idéntica a lo aplicado: no se escribe ningún dato, solo que
 * la consulta salió bien y la próxima revisión. Los reembolsos abiertos quedan
 * verificados y se reprograman sin leer sus movimientos: nada cambió.
 */
const confirmUnchanged = async (
  env: Env,
  order: MpOrderRow,
  mp: MpOrder,
  parsed: ParsedOrder,
  now: Date,
): Promise<SyncOutcome> => {
  const verdict = readVerdict(mp, parsed);
  const anomaly =
    order.mp_anomaly && !RESPONSE_ANOMALIES.includes(order.mp_anomaly)
      ? order.mp_anomaly
      : null;
  const time = now.getTime();
  const inProgressSince = verdict.inProgress
    ? (order.mp_in_progress_since ?? now.toISOString())
    : null;
  // En un pedido cerrado, una incidencia que una persona ya revisó no lo deja
  // consultándose para siempre: sigue solo su vigilancia.
  const active = order.status === "nuevo" && !order.paid_at;
  const unreviewed =
    anomaly !== null && (active || (await hasOpenChangeAlert(env, order.id)));
  const plan = planNextCheck({
    createdAt: order.created_at,
    active,
    hasMpOrder: true,
    inProgress: verdict.inProgress,
    mpClosed: verdict.closed,
    inProgressSince: inProgressSince ? Date.parse(inProgressSince) : null,
    anomaly: unreviewed,
    now: time,
  });
  const audit = auditAfter(order, plan, false, now);
  const at = now.toISOString();

  const [updated] = await env.DB.batch([
    env.DB.prepare(
      `UPDATE orders
          SET mp_failures = 0, mp_conflicts = 0, mp_seen_fingerprint = NULL,
              mp_last_successful_check_at = ?3, mp_in_progress_since = ?4,
              mp_anomaly = ?5, mp_anomaly_at = CASE WHEN ?5 IS NULL THEN NULL ELSE mp_anomaly_at END,
              mp_next_check_at = ?6, mp_check_kind = ?7,
              mp_audit_next_at = ?8, mp_audit_step = ?9
        WHERE id = ?1 AND mp_state_stamp IS ?2`,
    ).bind(
      order.id,
      order.mp_state_stamp,
      at,
      inProgressSince,
      anomaly,
      iso(plan?.at),
      plan?.kind ?? null,
      audit.at,
      audit.step,
    ),
    // Un reembolso declarado hace menos de una hora se vuelve a mirar a la
    // hora; los demás abiertos, a las 6 horas (`planRefundCheck`).
    env.DB.prepare(
      `UPDATE mp_payments
          SET refund_verified_at = ?3,
              refund_next_check_at = CASE
                WHEN refund_case = 'abierto' THEN ?4
                WHEN refund_case = 'por_verificar' AND EXISTS (
                  SELECT 1 FROM refund_movements m
                   WHERE m.payment_id = mp_payments.id AND m.kind = 'declarado_mp'
                     AND m.corrects_id IS NULL AND m.created_at > ?6) THEN ?5
                WHEN refund_case = 'por_verificar' THEN ?4
              END
        WHERE order_id = ?1 AND refund_case IS NOT NULL
          AND EXISTS (SELECT 1 FROM orders WHERE id = ?1 AND mp_state_stamp IS ?2)`,
    ).bind(
      order.id,
      order.mp_state_stamp,
      at,
      iso(time + jitter(6 * HOUR)),
      iso(time + jitter(HOUR)),
      iso(time - HOUR),
    ),
  ]);

  // Un pago por otro monto sigue sin aplicarse: para el comprador, en revisión.
  const mismatch = anomaly === "monto_no_coincide";
  return outcome(order, {
    state: order.paid_at ? "aprobado" : mismatch ? "pendiente" : verdict.state,
    reached: true,
    trusted: updated.meta.changes === 1,
    inProgress: verdict.inProgress || mismatch,
    closed: verdict.closed,
    acceptsPayments: verdict.acceptsPayments,
    anomaly: anomaly !== null,
  });
};

/**
 * Aplica al pedido lo que Mercado Pago dice de su orden y de sus pagos, en un
 * solo lote (una transacción de D1). Nunca le cree a un aviso: todo llega de la
 * API, y además tiene que ser de este pedido, en pesos y por el total exacto.
 *
 * La primera instrucción del lote cambia la versión del dinero del pedido
 * **solo si sigue siendo la que se leyó**, y todas las demás exigen la versión
 * nueva. Así, si otra vía aplicó algo entre la lectura y el lote, este lote no
 * escribe nada: ni pagos, ni reembolsos, ni calendario.
 *
 *   · Guarda cada pago en `mp_payments`, con lo reembolsado acumulado; si
 *     Mercado Pago no lo manda, se conserva lo guardado.
 *   · Con un pago aprobado por el total, pasa el pedido a `pago_confirmado` y
 *     encola la confirmación.
 *   · Un pago aprobado de un pedido ya pagado (cobro doble) o cancelado queda
 *     con reembolso adeudado, y el negocio recibe un aviso.
 *   · Recalcula cada reembolso desde sus movimientos y deja la próxima
 *     revisión del pedido, de sus reembolsos y de su vigilancia.
 *   · Si algo cambió en un pedido ya cerrado, abre una alerta para que lo mire
 *     una persona: el estado del pedido no retrocede solo.
 */
const applyFresh = async (
  env: Env,
  order: MpOrderRow,
  mp: MpOrder,
  parsed: ParsedOrder,
  actor: OrderActor,
  now: Date,
): Promise<SyncOutcome> => {
  const money = await loadMoneyState(env, order.id);
  const stored = new Map(money.payments.map((row) => [row.id, row]));
  const verdict = readVerdict(mp, parsed);
  const time = now.getTime();
  const at = now.toISOString();

  // Un pago que se guardó con el id de Orders, porque aún no traía su número de
  // operación, lo conserva: sus movimientos de reembolso apuntan a él.
  const payments = parsed.payments.map((payment) => {
    const orderId = parsed.orderIds.get(payment.id);
    return orderId && stored.has(orderId) && !stored.has(payment.id)
      ? { ...payment, id: orderId }
      : payment;
  });

  const paid = payments.filter((payment) =>
    isPaidMpPayment(payment.status, payment.statusDetail),
  );
  // El pago que confirma el pedido: uno por el total exacto y en pesos. Solo
  // si la propia orden se da por pagada se acepta otro monto, porque el total
  // lo cubrió entre varios pagos.
  const inPesos =
    parsed.total === order.total && (mp.currency ?? COP) === COP
      ? paid.filter((payment) => payment.currency === COP)
      : [];
  const settled =
    inPesos.find((payment) => payment.amount === order.total) ??
    (MP_ORDER_PAID.includes(mp.status) ? inPesos[0] : undefined);
  const appliedRow = money.payments.find((row) => row.applied === 1);
  const mismatch = paid.length > 0 && !settled && !appliedRow;

  // Cerrar la orden le pone una fecha más nueva que la del pago, así que una
  // búsqueda atrasada, sin el pago recién aplicado o con su versión anterior, ya
  // no se reconoce por la fecha. Dentro de la primera hora se toma por vieja;
  // después, es que algo cambió de verdad.
  const appliedNow = payments.find((payment) => payment.id === appliedRow?.id);
  const appliedHolds =
    appliedNow !== undefined &&
    (isPaidMpPayment(appliedNow.status, appliedNow.statusDetail) ||
      MP_PAYMENT_REFUNDED.includes(appliedNow.status));
  if (
    appliedRow &&
    !appliedHolds &&
    order.paid_at &&
    time - Date.parse(order.paid_at) < SEARCH_LAG
  ) {
    console.warn("pagos_mp_busqueda_atrasada", { orderId: order.id });
    await recordFailure(env, order, now);
    return outcome(order, { reached: true });
  }

  // Anomalías de los datos.
  let anomaly: string | null = null;
  if (mismatch) anomaly = "monto_no_coincide";
  // Un pago guardado que Mercado Pago ya no trae se conserva tal cual: solo una
  // persona puede saber qué pasó, y si era el aplicado, hay que mirarlo.
  const responseIds = new Set(payments.map((payment) => payment.id));
  const missing = money.payments.filter((row) => !responseIds.has(row.id));
  const appliedMissing = missing.some((row) => row.applied === 1);
  if (appliedMissing) anomaly = "pago_aplicado_cambio";
  for (const payment of payments) {
    const row = stored.get(payment.id);
    if (
      row &&
      payment.refunded !== null &&
      payment.refunded < row.refunded_amount
    ) {
      anomaly = "reembolso_retrocede";
    }
    if (
      appliedRow?.id === payment.id &&
      !isPaidMpPayment(payment.status, payment.statusDetail) &&
      !MP_PAYMENT_REFUNDED.includes(payment.status)
    ) {
      anomaly = "pago_aplicado_cambio";
    }
  }
  if (anomaly) {
    console.error("orden_mp_incidencia", {
      orderId: order.id,
      mpOrderId: mp.id,
      incidencia: anomaly,
    });
  }

  const winner =
    order.status === "nuevo" && !order.paid_at ? (settled ?? null) : null;
  const appliedId = appliedRow?.id ?? winner?.id ?? null;
  const paidAfter = order.paid_at !== null || winner !== null;
  const cancelled = order.status === CANCELLED;

  const moneyAfter: PaymentMoney[] = [
    ...payments.map((payment) => ({
      id: payment.id,
      amount: payment.amount,
      refunded:
        payment.refunded ?? stored.get(payment.id)?.refunded_amount ?? 0,
      paid: isPaidMpPayment(payment.status, payment.statusDetail),
    })),
    ...missing.map((row) => ({
      id: row.id,
      amount: row.amount,
      refunded: row.refunded_amount,
      paid: isPaidMpPayment(row.status, row.status_detail),
    })),
  ];
  const refunds = planRefunds({
    payments: moneyAfter,
    stored: money.payments,
    movements: money.movements,
    // Si el pago aplicado desapareció de la respuesta, no se sabe si otro es un
    // cobro doble o el mismo: lo decide una persona con la incidencia.
    reasonFor: (payment): RefundReason | null =>
      cancelled
        ? "pedido_cancelado"
        : paidAfter && !appliedMissing && payment.id !== appliedId
          ? "pago_duplicado"
          : null,
    now,
  });

  const inProgressSince = verdict.inProgress
    ? (order.mp_in_progress_since ?? at)
    : null;
  const plan = planNextCheck({
    createdAt: order.created_at,
    active: order.status === "nuevo" && !paidAfter,
    hasMpOrder: true,
    inProgress: verdict.inProgress,
    mpClosed: verdict.closed,
    inProgressSince: inProgressSince ? Date.parse(inProgressSince) : null,
    anomaly: anomaly !== null,
    now: time,
  });
  const audit = auditAfter(
    { ...order, mp_order_id: order.mp_order_id ?? mp.id },
    plan,
    refunds.resolved,
    now,
  );

  const stamp = newStamp();
  const statements: D1PreparedStatement[] = [
    env.DB.prepare(
      `UPDATE orders
          SET mp_state_stamp = ?3,
              mp_order_id = COALESCE(mp_order_id, ?4),
              mp_checkout_url = COALESCE(mp_checkout_url, ?5),
              mp_expires_at = COALESCE(mp_expires_at, ?6),
              mp_status = ?7, mp_status_detail = ?8,
              mp_updated_at = COALESCE(?9, mp_updated_at),
              mp_fingerprint = ?10, mp_seen_fingerprint = NULL,
              mp_conflicts = 0, mp_failures = 0,
              mp_last_successful_check_at = ?11,
              mp_in_progress_since = ?12,
              mp_anomaly_at = CASE WHEN ?13 IS NULL THEN NULL
                                   WHEN mp_anomaly IS ?13 THEN mp_anomaly_at
                                   ELSE ?11 END,
              mp_anomaly = ?13,
              mp_next_check_at = ?14, mp_check_kind = ?15,
              mp_audit_next_at = ?16, mp_audit_step = ?17
        WHERE id = ?1 AND mp_state_stamp IS ?2
          AND (mp_order_id IS NULL OR mp_order_id = ?4)`,
    ).bind(
      order.id,
      order.mp_state_stamp,
      stamp,
      mp.id,
      mp.checkout_url ?? null,
      new Date(paymentDeadline(order.created_at)).toISOString(),
      mp.status,
      mp.status_detail ?? null,
      iso(parsed.updatedAt),
      parsed.fingerprint,
      at,
      inProgressSince,
      anomaly,
      iso(plan?.at),
      plan?.kind ?? null,
      audit.at,
      audit.step,
    ),
  ];

  for (const payment of payments) {
    const refunded =
      payment.refunded ?? stored.get(payment.id)?.refunded_amount ?? 0;
    statements.push(
      env.DB.prepare(
        `INSERT INTO mp_payments (id, order_id, mp_order_id, status, status_detail,
                                  amount, refunded_amount, method_type, method_id,
                                  first_seen_at, updated_at)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10
          WHERE ${stampGuard(11)}
         ON CONFLICT (id) DO UPDATE
            SET status = excluded.status, status_detail = excluded.status_detail,
                amount = excluded.amount, refunded_amount = excluded.refunded_amount,
                method_type = COALESCE(excluded.method_type, method_type),
                method_id = COALESCE(excluded.method_id, method_id),
                updated_at = excluded.updated_at
          WHERE status IS NOT excluded.status
             OR status_detail IS NOT excluded.status_detail
             OR amount IS NOT excluded.amount
             OR refunded_amount IS NOT excluded.refunded_amount`,
      ).bind(
        payment.id,
        order.id,
        mp.id,
        payment.status,
        payment.statusDetail,
        payment.amount,
        refunded,
        payment.methodType,
        payment.methodId,
        at,
        order.id,
        stamp,
      ),
    );
  }

  let confirmIndex = -1;
  if (winner) {
    statements.push(
      env.DB.prepare(
        `INSERT INTO order_status_history (order_id, from_status, to_status, changed_at, actor)
         SELECT ?1, 'nuevo', 'pago_confirmado', ?2, ?3
          WHERE EXISTS (
            SELECT 1 FROM orders
             WHERE id = ?1 AND status = 'nuevo' AND paid_at IS NULL AND mp_state_stamp = ?4
          )`,
      ).bind(order.id, at, actor, stamp),
    );
    confirmIndex = statements.length;
    statements.push(
      // `paid_at` es cuándo se confirmó aquí, no cuándo lo aprobó Mercado
      // Pago: las alertas miden desde ahí si el correo se quedó sin salir.
      env.DB.prepare(
        `UPDATE orders
            SET status = 'pago_confirmado', paid_at = ?2, email_status = 'pendiente'
          WHERE id = ?1 AND status = 'nuevo' AND paid_at IS NULL AND mp_state_stamp = ?3`,
      ).bind(order.id, at, stamp),
      env.DB.prepare(
        `UPDATE mp_payments SET applied = 1
          WHERE id = ?2 AND order_id = ?1
            AND EXISTS (SELECT 1 FROM orders WHERE id = ?1 AND paid_at = ?3 AND mp_state_stamp = ?4)`,
      ).bind(order.id, winner.id, at, stamp),
      env.DB.prepare(
        `${OUTBOX_INSERT}
         SELECT 'confirmacion_pago', ?1, 'confirmacion_pago/' || ?1, ?2, ?2
          WHERE EXISTS (SELECT 1 FROM orders WHERE id = ?1 AND paid_at = ?2 AND mp_state_stamp = ?3)`,
      ).bind(order.id, at, stamp),
    );
  }

  statements.push(
    ...refundStatements(env, {
      orderId: order.id,
      stamp,
      plan: refunds,
      actor,
      now,
      verified: true,
    }),
  );

  // El negocio se entera de un cobro que hay que devolver y que no pidió.
  for (const open of refunds.opens) {
    statements.push(
      env.DB.prepare(
        `${OUTBOX_INSERT}
         SELECT 'reembolso_pendiente', ?1, 'reembolso_pendiente/' || ?1, ?2, ?2
          WHERE ${stampGuard(3)}`,
      ).bind(open.paymentId, at, order.id, stamp),
    );
  }

  if (anomaly) {
    statements.push(...anomalyAlertStatements(env, order.id, anomaly, now));
  }

  const results = await env.DB.batch(statements);
  if (results[0].meta.changes !== 1) {
    // Otra vía escribió primero; su calendario y sus datos mandan.
    console.warn("orden_mp_version_cambiada", { orderId: order.id });
    return outcome(order, { reached: true });
  }

  const confirmed =
    confirmIndex >= 0 && results[confirmIndex].meta.changes === 1;
  if (confirmed && !MP_ORDER_PAID.includes(mp.status)) {
    // Para saber qué tan seguido pasa en producción.
    console.warn("pago_mp_fuera_de_la_orden", {
      orderId: order.id,
      mpOrderId: mp.id,
      pago: winner?.id,
    });
  }
  if (refunds.opens.length > 0) {
    console.error("pago_por_reembolsar", {
      orderId: order.id,
      mpOrderId: mp.id,
      pagos: refunds.opens.map((open) => open.paymentId),
    });
  }

  // Un pago que no cuadra con el pedido lo revisa una persona: mientras tanto
  // se trata como en curso, para que nadie cancele el pedido.
  const state: PaymentState = mismatch
    ? "pendiente"
    : winner || order.paid_at
      ? "aprobado"
      : verdict.state;

  return outcome(order, {
    state,
    confirmed,
    queued:
      confirmed ||
      refunds.opens.length > 0 ||
      (anomaly !== null && CRITICAL_ANOMALIES.includes(anomaly)),
    reached: true,
    trusted: true,
    inProgress: verdict.inProgress || mismatch,
    closed: verdict.closed,
    acceptsPayments: verdict.acceptsPayments,
    anomaly: anomaly !== null,
    stamp,
  });
};

/** Aplica una respuesta de Mercado Pago según las reglas de `freshness`. */
const applyMpOrder = async (
  env: Env,
  order: MpOrderRow,
  mp: MpOrder,
  payments: MpPayment[] | null,
  actor: OrderActor,
  now: Date,
): Promise<SyncOutcome> => {
  if (mp.external_reference !== order.id) {
    console.error("orden_mp_de_otro_pedido", {
      orderId: order.id,
      mpOrderId: mp.id,
    });
    await recordFailure(env, order, now);
    return outcome(order, {});
  }
  if (order.mp_order_id && order.mp_order_id !== mp.id) {
    // Otra orden con la misma referencia: nunca reemplaza la del pedido.
    console.error("orden_mp_ajena", {
      orderId: order.id,
      guardada: order.mp_order_id,
      recibida: mp.id,
    });
    return outcome(order, {});
  }

  const parsed = await parseSnapshot(mp, payments);
  if (!parsed) {
    console.error("orden_mp_monto_invalido", {
      orderId: order.id,
      mpOrderId: mp.id,
    });
    await recordInvalidAmount(env, order, now);
    return outcome(order, { reached: true, anomaly: true });
  }

  const decision = freshness(order, parsed);
  if (decision === "vieja") {
    console.warn("orden_mp_respuesta_vieja", { orderId: order.id });
    await recordFailure(env, order, now);
    return outcome(order, { reached: true });
  }
  if (decision === "distinta") {
    console.warn("orden_mp_respuesta_distinta", {
      orderId: order.id,
      seguidas: order.mp_conflicts + 1,
    });
    await recordConflict(env, order, parsed, now);
    return outcome(order, { reached: true });
  }
  if (decision === "igual") {
    return confirmUnchanged(env, order, mp, parsed, now);
  }
  return applyFresh(env, order, mp, parsed, actor, now);
};

// El pago que trajo un aviso se leyó directo por su id; la búsqueda puede tardar
// en verlo o traer una versión anterior, así que gana el más nuevo.
const withKnown = (payments: MpPayment[], known: MpPayment | undefined) => {
  if (!known) return payments;
  const time = (payment: MpPayment) =>
    payment.date_last_updated ? Date.parse(payment.date_last_updated) : 0;
  const found = payments.find((payment) => payment.id === known.id);
  if (found && time(found) > time(known)) return payments;
  return [...payments.filter((payment) => payment.id !== known.id), known];
};

const showsPaid = (mp: MpOrder) =>
  MP_ORDER_PAID.includes(mp.status) &&
  (mp.transactions?.payments ?? []).some((payment) =>
    isPaidMpPayment(payment.status, payment.status_detail),
  );

/**
 * Aplica la orden junto con la búsqueda de sus pagos. Si la búsqueda falló, no
 * se sabe todo lo que se pagó, así que la consulta cuenta como fallida y se
 * reintenta: nadie cancela ni vuelve a ofrecer el enlace con media respuesta.
 * La excepción es un pedido sin pagar cuya orden ya se da por pagada: con eso
 * alcanza para confirmarlo, y su vigilancia busca después otros pagos.
 */
const reconcile = async (
  env: Env,
  order: MpOrderRow,
  mp: MpOrder,
  search: MpResult<MpPayment[]>,
  actor: OrderActor,
  now: Date,
  known?: MpPayment,
): Promise<SyncOutcome> => {
  if (search.ok) {
    const payments = withKnown(search.data, known);
    return applyMpOrder(env, order, mp, payments, actor, now);
  }

  console.error("pagos_mp_no_consultados", {
    orderId: order.id,
    error: search.error,
  });
  if (order.status === "nuevo" && !order.paid_at && showsPaid(mp)) {
    return applyMpOrder(env, order, mp, null, actor, now);
  }

  await recordFailure(env, order, now);
  const inProgress = isMpOrderInProgress(mp.status, mp.status_detail);
  return outcome(order, {
    ...(inProgress && !order.paid_at ? { state: "pendiente" as const } : {}),
    inProgress,
    error: true,
  });
};

/**
 * Un pedido de suscripción no tiene orden de Mercado Pago que consultar, solo el
 * pago del mes. Se le pregunta por él y se arma la orden que tendría —cerrada y
 * por el total—, para que los reembolsos, la vigilancia y las incidencias pasen
 * por las mismas reglas que los de una compra suelta.
 */
const syncDelivery = async (
  env: Env,
  token: string,
  order: MpOrderRow & { mp_order_id: string },
  actor: OrderActor,
  now: Date,
  known?: MpPayment,
): Promise<SyncOutcome> => {
  let payment = known;
  if (!payment || String(payment.id) !== order.mp_order_id) {
    meterOf(env)?.http("mercado_pago");
    const result = await getPayment(token, order.mp_order_id);
    if (!result.ok) {
      console.error("pago_mp_no_consultado", {
        orderId: order.id,
        error: result.error,
      });
      await recordFailure(env, order, now);
      return outcome(order, { error: true });
    }
    payment = result.data;
  }

  const mp: MpOrder = {
    id: order.mp_order_id,
    status: "processed",
    external_reference: order.id,
    total_amount: String(order.total),
    currency: COP,
  };
  return applyMpOrder(env, order, mp, [payment], actor, now);
};

/**
 * Le pregunta a Mercado Pago por la orden del pedido y por sus pagos, a la vez,
 * y aplica lo que respondan. Es lo que hacen el regreso del comprador y el
 * cron. Un pedido sin orden guardada nunca mostró un enlace de pago, así que
 * nadie pudo pagarlo: se sabe sin preguntar.
 */
export const syncOrderPayment = async (
  env: Env,
  order: MpOrderRow,
  actor: OrderActor,
  now: Date,
  known?: MpPayment,
): Promise<SyncOutcome> => {
  if (!env.MP_ACCESS_TOKEN) return outcome(order, {});

  if (!order.mp_order_id) {
    return outcome(order, { state: "sin_pago", reached: true, trusted: true });
  }
  if (order.subscription_id) {
    return syncDelivery(
      env,
      env.MP_ACCESS_TOKEN,
      { ...order, mp_order_id: order.mp_order_id },
      actor,
      now,
      known,
    );
  }

  const meter = meterOf(env);
  meter?.http("mercado_pago");
  meter?.http("mercado_pago");
  const [result, search] = await Promise.all([
    getOrder(env.MP_ACCESS_TOKEN, order.mp_order_id),
    searchPayments(env.MP_ACCESS_TOKEN, order.id),
  ]);
  if (!result.ok) {
    console.error("orden_mp_no_consultada", {
      orderId: order.id,
      error: result.error,
    });
    await recordFailure(env, order, now);
    return outcome(order, { error: true });
  }

  return reconcile(env, order, result.data, search, actor, now, known);
};

/**
 * Si hay que cerrar la orden en Mercado Pago: el pedido ya está pagado o
 * cancelado y su enlace todavía cobra. Mercado Pago no lo cierra solo, porque
 * un pago que no llega a la orden la deja en `created`, y el mismo enlace
 * acepta otro (visto en el sandbox el 2026-12-21). Como se decide en cada
 * consulta, un cierre que falló se reintenta en la siguiente.
 */
export const shouldCloseMpOrder = (order: MpOrderRow, sync: SyncOutcome) =>
  sync.acceptsPayments &&
  (sync.confirmed || order.status !== "nuevo" || order.paid_at !== null);

/**
 * Cierra la orden en Mercado Pago para que su enlace deje de cobrar. No toca un
 * pago ya aprobado. Si falla solo queda en el registro: el pedido no depende de
 * esto, y un segundo pago se detecta igual. Un `409` es que ya estaba cerrada o
 * que su estado no admite cerrarla.
 */
export const closeMpOrder = async (
  env: Env,
  order: Pick<MpOrderRow, "id" | "mp_order_id">,
) => {
  if (!env.MP_ACCESS_TOKEN || !order.mp_order_id) return;

  meterOf(env)?.http("mercado_pago");
  const result = await cancelOrder(env.MP_ACCESS_TOKEN, order.mp_order_id);
  if (!result.ok && result.status !== 409) {
    console.error("orden_mp_no_cerrada", {
      orderId: order.id,
      mpOrderId: order.mp_order_id,
      error: result.error,
    });
  }
};

/** Cierra la orden de un pedido que el negocio acaba de cancelar. */
export const closeCancelledMpOrder = async (env: Env, orderId: string) => {
  const order = await findMpOrder(env, orderId);
  if (order?.status !== CANCELLED) return;
  if (order.mp_status && !MP_ORDER_OPEN.includes(order.mp_status)) return;
  await closeMpOrder(env, order);
};

/**
 * Va a mirar a Mercado Pago un reembolso que el negocio acaba de declarar. Si
 * no alcanza o falla, el cron lo retoma: el movimiento lo dejó vencido.
 */
export const verifyDeclaredRefund = async (env: Env, orderId: string) => {
  const order = await findMpOrder(env, orderId);
  if (!order) return;

  const now = new Date();
  const sync = await syncOrderPayment(env, order, "pasarela", now);
  await finishSync(env, order, sync, now);
};

/**
 * Lo que sigue a una consulta fuera del cron: cerrar la orden si ya no debe
 * cobrar y enviar lo que haya quedado en el outbox.
 */
export const finishSync = async (
  env: Env,
  order: MpOrderRow,
  sync: SyncOutcome,
  now: Date,
) => {
  await Promise.all([
    shouldCloseMpOrder(order, sync) ? closeMpOrder(env, order) : undefined,
    sync.queued ? deliverOutbox(env, now) : undefined,
  ]);
};

/**
 * Atiende un aviso del webhook sobre una orden: la consulta por su id, busca el
 * pedido por la referencia que trae, la aplica con sus pagos, la cierra si ya
 * no debe cobrar y envía de inmediato lo que haya quedado en el outbox. Vale también para un pedido ya
 * cerrado: un aviso posterior (un reembolso, un contracargo) se concilia igual.
 * Una orden de otra venta de la misma cuenta de Mercado Pago no tiene pedido
 * aquí y se ignora.
 */
export const handleOrderNotice = async (env: Env, mpOrderId: string) => {
  if (!env.MP_ACCESS_TOKEN) return;

  const result = await getOrder(env.MP_ACCESS_TOKEN, mpOrderId);
  if (!result.ok) {
    console.error("orden_mp_no_consultada", {
      mpOrderId,
      error: result.error,
    });
    return;
  }

  const reference = result.data.external_reference;
  if (!reference) return;

  const order = await findMpOrder(env, reference);
  if (!order) return;

  const now = new Date();
  const search = await searchPayments(env.MP_ACCESS_TOKEN, order.id);
  const synced = await reconcile(
    env,
    order,
    result.data,
    search,
    "pasarela",
    now,
  );
  await finishSync(env, order, synced, now);
};

/**
 * Atiende un aviso del webhook sobre un pago. Hace falta además del de la
 * orden: un pago que no llega a la orden no la cambia, y sin este aviso se
 * confirmaría solo cuando vuelva el comprador o pase el cron.
 */
export const handlePaymentNotice = async (env: Env, paymentId: string) => {
  if (!env.MP_ACCESS_TOKEN) return;

  const result = await getPayment(env.MP_ACCESS_TOKEN, paymentId);
  if (!result.ok) {
    console.error("pago_mp_no_consultado", { paymentId, error: result.error });
    return;
  }

  // El pago de una suscripción no trae el número del pedido: se busca por el
  // número del pago, que es su `mp_order_id`. Sin pedido todavía, el cobro lo
  // crea la suscripción.
  const reference = result.data.external_reference;
  const order =
    (reference ? await findMpOrder(env, reference) : null) ??
    (await findDelivery(env, paymentId));
  if (!order) {
    if (reference) await handleSubscriptionPayment(env, reference);
    return;
  }
  if (!order.mp_order_id) {
    // Llegó dinero para un pedido que nunca mostró su enlace: no debería pasar,
    // y nada más lo va a mirar.
    const { status, status_detail, transaction_amount } = result.data;
    console.error("pago_mp_sin_orden", { orderId: order.id, paymentId });
    if (isPaidMpPayment(status, status_detail)) {
      const amount = parsePesos(transaction_amount);
      await openOrphanPaymentAlert(
        env,
        {
          id: paymentId,
          orderId: order.id,
          amount: amount.ok ? amount.value : null,
        },
        new Date(),
      );
    }
    return;
  }

  const now = new Date();
  const synced = await syncOrderPayment(
    env,
    order,
    "pasarela",
    now,
    result.data,
  );
  await finishSync(env, order, synced, now);
};

/**
 * Si el cron puede cancelar el pedido después de esta consulta: Mercado Pago
 * respondió por la orden **y** por los pagos del pedido, y lo guardado lo
 * refleja; no hay pago aprobado, en curso ni nada que mirar, y ya pasaron las
 * 26 horas **reales**. La fecha programada nunca
 * decide sola.
 */
export const readyToCancel = (
  order: MpOrderRow,
  sync: SyncOutcome,
  now: Date,
) =>
  sync.trusted &&
  !sync.inProgress &&
  !sync.anomaly &&
  sync.state !== "aprobado" &&
  order.status === "nuevo" &&
  !order.paid_at &&
  now.getTime() >= closingTime(order.created_at);
