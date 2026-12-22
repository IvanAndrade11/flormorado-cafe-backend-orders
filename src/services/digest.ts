import { sendEmail } from "@/services/resend";
import {
  digestHtml,
  digestSubject,
  type DigestOrder,
} from "@/templates/ordersDigest";
import type { Env } from "@/types/env";
import type { CITY_LABELS, PAYMENT_LABELS } from "@/utils/constants";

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
 * paga se cancela sin que el negocio tenga que verlo.
 */
const sendDigestBatch = async (env: Env): Promise<DigestOutcome> => {
  const { results: orders } = await env.DB.prepare(
    `SELECT id, created_at, customer_name, customer_surname, phone, city,
            neighborhood, address, additional_info, payment_method,
            total, prices_verified
       FROM orders
      WHERE digest_sent = 0
        AND NOT (payment_method = 'mercado_pago' AND paid_at IS NULL)
      ORDER BY created_at ASC
      LIMIT ?1`,
  )
    .bind(BATCH_SIZE)
    .all<OrderRow>();

  if (orders.length === 0) return { sent: false, reason: "sin_pedidos" };

  const placeholders = orders.map((_, i) => `?${i + 1}`).join(",");
  const { results: items } = await env.DB.prepare(
    `SELECT order_id, name, grinding, quantity
       FROM order_items
      WHERE order_id IN (${placeholders})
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
    items: items
      .filter((item) => item.order_id === order.id)
      .map((item) => ({
        name: item.name,
        grinding: item.grinding ?? "sin especificar",
        quantity: item.quantity,
      })),
  }));

  const result = await sendEmail({
    apiKey: env.RESEND_API_KEY,
    from: env.ORDERS_EMAIL_FROM,
    to: env.ORDERS_EMAIL_TO,
    subject: digestSubject(payload.length),
    html: digestHtml(payload),
  });

  if (!result.ok)
    return { sent: false, reason: "fallo_envio", error: result.error };

  // Solo se marcan después de que el correo salió: si el envío falla, estos
  // pedidos entran en el resumen de la próxima hora en vez de perderse.
  await env.DB.prepare(
    `UPDATE orders SET digest_sent = 1 WHERE id IN (${placeholders})`,
  )
    .bind(...orders.map((o) => o.id))
    .run();

  return { sent: true, orders: payload.length };
};

/**
 * Manda los pedidos que el negocio todavía no ha visto, en lotes. Si no hay
 * pedidos nuevos no envía nada: en un día sin ventas la bandeja queda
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
