import { sendEmail } from "@/services/resend";
import {
  digestHtml,
  digestSubject,
  type DigestOrder,
  type DigestSubscription,
} from "@/templates/ordersDigest";
import type { Env } from "@/types/env";
import type {
  CITY_LABELS,
  PAYMENT_LABELS,
  SubscriptionCanceller,
} from "@/utils/constants";

interface OrderRow {
  id: string;
  created_at: string;
  customer_name: string;
  customer_surname: string;
  phone: string;
  city: keyof typeof CITY_LABELS;
  neighborhood: string;
  address: string;
  additional_info: string | null;
  payment_method: keyof typeof PAYMENT_LABELS;
  total: number;
  prices_verified: number;
  subscription_delivery: number | null;
}

interface SubscriptionRow {
  event_id: string;
  kind: "activada" | "cancelada";
  id: string;
  customer_name: string;
  customer_surname: string;
  phone: string;
  product_name: string;
  bags: number;
  amount: number;
  cancelled_by: SubscriptionCanceller | null;
}

interface ItemRow {
  order_id: string;
  name: string;
  grinding: string | null;
  quantity: number;
}

// D1 admite 100 parámetros por consulta y aquí va uno por pedido: sin tope,
// 100 pedidos sin reportar trababan el resumen para siempre (FMC-0055). Lo que
// pase de un lote sale en otro correo de la misma hora, hasta MAX_BATCHES.
const BATCH_SIZE = 50;
const MAX_BATCHES = 4;

export type DigestOutcome =
  | { sent: false; reason: "sin_pedidos" }
  | { sent: false; reason: "fallo_envio"; error: string }
  | { sent: true; orders: number };

/**
 * Manda un correo con los pedidos que el negocio todavía no ha visto, hasta
 * BATCH_SIZE, y los marca como reportados. Un pedido de Mercado Pago entra
 * cuando se paga (FMC-0049): antes no hay nada que preparar, y si nunca se
 * paga se cancela sin que el negocio tenga que verlo. También lleva las
 * suscripciones que empezaron o se cancelaron, haya o no pedidos nuevos.
 */
const sendDigestBatch = async (env: Env): Promise<DigestOutcome> => {
  const [orderRows, eventRows] = await env.DB.batch([
    env.DB.prepare(
      `SELECT id, created_at, customer_name, customer_surname, phone, city,
              neighborhood, address, additional_info, payment_method,
              total, prices_verified, subscription_delivery
         FROM orders
        WHERE digest_sent = 0
          AND NOT (payment_method = 'mercado_pago' AND paid_at IS NULL)
        ORDER BY created_at ASC
        LIMIT ?1`,
    ).bind(BATCH_SIZE),
    env.DB.prepare(
      `SELECT e.id AS event_id, e.kind, s.id, s.customer_name, s.customer_surname,
              s.phone, s.product_name, s.bags, s.amount, s.cancelled_by
         FROM subscription_events e JOIN subscriptions s ON s.id = e.subscription_id
        WHERE e.digest_sent = 0
        ORDER BY e.created_at ASC
        LIMIT ?1`,
    ).bind(BATCH_SIZE),
  ]);
  const orders = orderRows.results as unknown as OrderRow[];
  const events = eventRows.results as unknown as SubscriptionRow[];

  if (orders.length === 0 && events.length === 0) {
    return { sent: false, reason: "sin_pedidos" };
  }

  const placeholders = (rows: unknown[]) =>
    rows.map((_, i) => `?${i + 1}`).join(",");
  const { results: items } =
    orders.length === 0
      ? { results: [] }
      : await env.DB.prepare(
          `SELECT order_id, name, grinding, quantity
             FROM order_items
            WHERE order_id IN (${placeholders(orders)})
            ORDER BY id ASC`,
        )
          .bind(...orders.map((o) => o.id))
          .all<ItemRow>();

  const payload: DigestOrder[] = orders.map((order) => ({
    id: order.id,
    createdAt: order.created_at,
    customer: `${order.customer_name} ${order.customer_surname}`,
    phone: order.phone,
    city: order.city,
    neighborhood: order.neighborhood,
    address: order.address,
    additionalInfo: order.additional_info,
    paymentMethod: order.payment_method,
    total: order.total,
    pricesVerified: order.prices_verified === 1,
    subscriptionDelivery: order.subscription_delivery,
    items: items
      .filter((item) => item.order_id === order.id)
      .map((item) => ({
        name: item.name,
        grinding: item.grinding ?? "sin especificar",
        quantity: item.quantity,
      })),
  }));

  const subscriptions: DigestSubscription[] = events.map((event) => ({
    id: event.id,
    started: event.kind === "activada",
    customer: `${event.customer_name} ${event.customer_surname}`,
    phone: event.phone,
    coffee: event.product_name,
    bags: event.bags,
    amount: event.amount,
    // Si empezó y se canceló en la misma hora, el autor va solo en la segunda.
    cancelledBy: event.kind === "cancelada" ? event.cancelled_by : null,
  }));

  const result = await sendEmail({
    apiKey: env.RESEND_API_KEY,
    from: env.ORDERS_EMAIL_FROM,
    to: env.ORDERS_EMAIL_TO,
    subject: digestSubject(payload.length, subscriptions.length),
    html: digestHtml(payload, subscriptions),
  });

  if (!result.ok)
    return { sent: false, reason: "fallo_envio", error: result.error };

  // Solo se marcan después de que el correo salió: si el envío falla, estos
  // pedidos entran en el resumen de la próxima hora en vez de perderse.
  await env.DB.batch([
    ...(orders.length > 0
      ? [
          env.DB.prepare(
            `UPDATE orders SET digest_sent = 1 WHERE id IN (${placeholders(orders)})`,
          ).bind(...orders.map((o) => o.id)),
        ]
      : []),
    ...(events.length > 0
      ? [
          env.DB.prepare(
            `UPDATE subscription_events SET digest_sent = 1 WHERE id IN (${placeholders(events)})`,
          ).bind(...events.map((event) => event.event_id)),
        ]
      : []),
  ]);

  return { sent: true, orders: payload.length };
};

/**
 * Manda los pedidos que el negocio todavía no ha visto, en lotes. Si no hay
 * pedidos ni cambios de suscripciones no envía nada: en un día sin ventas la bandeja queda
 * tranquila.
 */
export const sendPendingDigest = async (env: Env): Promise<DigestOutcome> => {
  let sent = 0;

  for (let batch = 0; batch < MAX_BATCHES; batch++) {
    const outcome = await sendDigestBatch(env);
    if (!outcome.sent) {
      return sent > 0 && outcome.reason === "sin_pedidos"
        ? { sent: true, orders: sent }
        : outcome;
    }

    sent += outcome.orders;
    if (outcome.orders < BATCH_SIZE) break;
  }

  return { sent: true, orders: sent };
};
