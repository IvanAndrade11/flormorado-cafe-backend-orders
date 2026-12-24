import { sendEmail } from "@/services/resend";
import {
  failureAlertHtml,
  failureAlertSubject,
  type FailedContactMessage,
  type FailedOrder,
  type FailedPaymentNotice,
} from "@/templates/failureAlert";
import type { Env } from "@/types/env";

// Un correo que sigue "pendiente" pasado este tiempo no está en camino: el
// envío corre en `waitUntil` y, si el Worker se cortó antes de terminar, el
// estado nunca se actualizó. Antes de este umbral puede estar enviándose. En
// un pedido de Mercado Pago el correo sale al pagarse, así que se cuenta desde
// `paid_at`; sin pagar está en `espera_pago` y no entra aquí.
const STALE_PENDING_MS = 30 * 60 * 1000;

// Tope por aviso para que un pico de fallos no arme un correo gigante; lo que
// sobre sale en el aviso de la hora siguiente.
const MAX_PER_ALERT = 50;

interface OrderRow {
  id: string;
  created_at: string;
  customer_name: string;
  customer_surname: string;
  phone: string;
  email_status: string;
}

interface OutboxRow {
  id: number;
  created_at: string;
  kind: string;
  ref: string;
  last_error: string | null;
}

interface ContactRow {
  id: number;
  created_at: string;
  name: string;
  email: string;
  email_status: string;
}

export type AlertOutcome =
  | { sent: false; reason: "sin_fallos" }
  | { sent: false; reason: "fallo_envio"; error: string }
  | { sent: true; orders: number; messages: number; notices: number };

const describe = (channel: string, status: string) =>
  status === "pendiente"
    ? `${channel}: sin confirmar, el envío no terminó`
    : `${channel}: ${status}`;

/**
 * Avisa al negocio de pedidos y mensajes cuya notificación falló. Cada caso se
 * avisa una sola vez: la bandera `failure_alerted` se marca después de que el
 * aviso salió, así que si el envío falla —lo más probable es que Resend sea la
 * causa— el caso se reintenta a la hora siguiente en vez de perderse.
 */
export const sendFailureAlerts = async (
  env: Env,
  now: Date = new Date(),
): Promise<AlertOutcome> => {
  const staleBefore = new Date(now.getTime() - STALE_PENDING_MS).toISOString();

  const [orders, messages, notices] = await Promise.all([
    env.DB.prepare(
      `SELECT id, created_at, customer_name, customer_surname, phone,
              email_status
         FROM orders
        WHERE failure_alerted = 0
          AND (email_status LIKE 'fallo%'
               OR (email_status = 'pendiente'
                   AND COALESCE(paid_at, created_at) < ?1))
        ORDER BY created_at ASC
        LIMIT ?2`,
    )
      .bind(staleBefore, MAX_PER_ALERT)
      .all<OrderRow>(),
    env.DB.prepare(
      `SELECT id, created_at, name, email, email_status
         FROM contact_messages
        WHERE failure_alerted = 0
          AND (email_status LIKE 'fallo%'
               OR (email_status = 'pendiente' AND created_at < ?1))
        ORDER BY created_at ASC
        LIMIT ?2`,
    )
      .bind(staleBefore, MAX_PER_ALERT)
      .all<ContactRow>(),
    // Los avisos de Mercado Pago al negocio y las constancias de una suscripción
    // que el outbox dio por fallidos. La confirmación de un pedido no va aquí: ya
    // cuenta en `orders.email_status`. El recordatorio de pago tampoco: perderlo
    // no le deja nada por hacer al negocio. La constancia se nombra por su
    // suscripción, porque el número del evento no le dice nada a nadie.
    env.DB.prepare(
      `SELECT id, created_at, kind, last_error,
              COALESCE((SELECT e.subscription_id FROM subscription_events e
                         WHERE outbox.kind = 'evento_suscripcion' AND e.id = outbox.ref),
                       ref) AS ref
         FROM outbox
        WHERE failure_alerted = 0 AND status = 'fallido'
          AND kind NOT IN ('confirmacion_pago', 'recordatorio_pago', 'entrega_suscripcion')
        ORDER BY created_at ASC
        LIMIT ?1`,
    )
      .bind(MAX_PER_ALERT)
      .all<OutboxRow>(),
  ]);

  if (
    orders.results.length === 0 &&
    messages.results.length === 0 &&
    notices.results.length === 0
  ) {
    return { sent: false, reason: "sin_fallos" };
  }

  const failedOrders: FailedOrder[] = orders.results.map((order) => ({
    id: order.id,
    createdAt: order.created_at,
    customer: `${order.customer_name} ${order.customer_surname}`,
    phone: order.phone,
    failures: [describe("Correo al cliente", order.email_status)],
  }));

  const failedMessages: FailedContactMessage[] = messages.results.map(
    (message) => ({
      id: message.id,
      createdAt: message.created_at,
      name: message.name,
      email: message.email,
      failure: describe("Correo al negocio", message.email_status),
    }),
  );

  const failedNotices: FailedPaymentNotice[] = notices.results.map(
    (notice) => ({
      id: notice.id,
      createdAt: notice.created_at,
      kind: notice.kind,
      ref: notice.ref,
      failure: notice.last_error ?? "sin detalle",
    }),
  );

  const result = await sendEmail({
    apiKey: env.RESEND_API_KEY,
    from: env.ORDERS_EMAIL_FROM,
    to: env.ORDERS_EMAIL_TO,
    subject: failureAlertSubject(
      failedOrders.length + failedMessages.length + failedNotices.length,
    ),
    html: failureAlertHtml(failedOrders, failedMessages, failedNotices),
  });

  if (!result.ok) {
    console.error("alerta_fallos_no_enviada", { error: result.error });
    return { sent: false, reason: "fallo_envio", error: result.error };
  }

  const statements = [
    ...(failedOrders.length > 0
      ? [
          env.DB.prepare(
            `UPDATE orders SET failure_alerted = 1
              WHERE id IN (${failedOrders.map((_, i) => `?${i + 1}`).join(",")})`,
          ).bind(...failedOrders.map((order) => order.id)),
        ]
      : []),
    ...(failedMessages.length > 0
      ? [
          env.DB.prepare(
            `UPDATE contact_messages SET failure_alerted = 1
              WHERE id IN (${failedMessages.map((_, i) => `?${i + 1}`).join(",")})`,
          ).bind(...failedMessages.map((message) => message.id)),
        ]
      : []),
    ...(failedNotices.length > 0
      ? [
          env.DB.prepare(
            `UPDATE outbox SET failure_alerted = 1
              WHERE id IN (${failedNotices.map((_, i) => `?${i + 1}`).join(",")})`,
          ).bind(...failedNotices.map((notice) => notice.id)),
        ]
      : []),
  ];

  await env.DB.batch(statements);

  return {
    sent: true,
    orders: failedOrders.length,
    messages: failedMessages.length,
    notices: failedNotices.length,
  };
};
