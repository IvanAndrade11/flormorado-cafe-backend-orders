import { paymentDeadline } from "@/services/mpSchedule";
import {
  criticalAlertHtml,
  criticalAlertSubject,
} from "@/templates/criticalAlert";
import {
  confirmationHtml,
  confirmationSubject,
} from "@/templates/orderConfirmation";
import {
  paymentNoticeHtml,
  paymentNoticeSubject,
  type PaymentNoticeKind,
} from "@/templates/paymentNotice";
import {
  paymentReminderHtml,
  paymentReminderSubject,
} from "@/templates/paymentReminder";
import type { Env } from "@/types/env";
import {
  MP_ORDER_CLOSED,
  paymentPageUrl,
  sqlList,
  type CITY_LABELS,
  type PricedLine,
  type RefundReason,
} from "@/utils/constants";

export interface RenderedEmail {
  to: string;
  subject: string;
  html: string;
}

/**
 * La confirmación de un pedido recién pagado, armada desde lo guardado: el
 * pedido se confirma minutos u horas después de crearse, sin la solicitud
 * original a mano. `null` si el pedido ya no existe.
 */
export const renderPaymentConfirmation = async (
  env: Env,
  orderId: string,
): Promise<RenderedEmail | null> => {
  const [orderResult, itemsResult] = await env.DB.batch([
    env.DB.prepare(
      `SELECT id, customer_name, email, city, neighborhood, address,
              additional_info, subtotal, shipping, total
         FROM orders WHERE id = ?1`,
    ).bind(orderId),
    env.DB.prepare(
      `SELECT product_id, name, brand, grinding, size, unit_price, quantity
         FROM order_items WHERE order_id = ?1 ORDER BY id`,
    ).bind(orderId),
  ]);

  const order = orderResult.results[0] as
    | {
        id: string;
        customer_name: string;
        email: string;
        city: keyof typeof CITY_LABELS;
        neighborhood: string;
        address: string;
        additional_info: string | null;
        subtotal: number;
        shipping: number;
        total: number;
      }
    | undefined;
  if (!order) return null;

  const items = itemsResult.results as {
    product_id: string;
    name: string;
    brand: string | null;
    grinding: string | null;
    size: string | null;
    unit_price: number;
    quantity: number;
  }[];

  const lines: PricedLine[] = items.map((item) => ({
    productId: item.product_id,
    name: item.name,
    brand: item.brand,
    size: item.size,
    grinding: item.grinding ?? "sin especificar",
    quantity: item.quantity,
    unitPrice: item.unit_price,
    shippingPrice: 0,
  }));

  return {
    to: order.email,
    subject: confirmationSubject(order.id),
    html: confirmationHtml({
      orderId: order.id,
      request: {
        contact: { name: order.customer_name },
        delivery: {
          city: order.city,
          neighborhood: order.neighborhood,
          address: order.address,
          additionalInfo: order.additional_info ?? undefined,
        },
        payment: { method: "mercado_pago" },
      },
      lines,
      totals: {
        subtotal: order.subtotal,
        shipping: order.shipping,
        total: order.total,
      },
    }),
  };
};

/**
 * Condición sobre `orders o`: al pedido de verdad le falta el pago y tiene
 * sentido recordarlo. Queda fuera el que tiene un pago en curso o algo que una
 * persona debe mirar (podría estar pagado), el de alguien que después hizo otro
 * pedido (lo compraría dos veces) y el de una ficha suprimida.
 */
export const AWAITING_PAYMENT = `
  o.payment_method = 'mercado_pago' AND o.status = 'nuevo' AND o.paid_at IS NULL
  AND o.mp_in_progress_since IS NULL AND o.mp_anomaly IS NULL
  AND (o.mp_status IS NULL OR o.mp_status NOT IN (${sqlList(MP_ORDER_CLOSED)}))
  AND NOT EXISTS (
    SELECT 1 FROM orders later
     WHERE later.customer_id = o.customer_id AND later.created_at > o.created_at
       AND later.status != 'cancelado')
  AND NOT EXISTS (
    SELECT 1 FROM customers c
     WHERE c.id = o.customer_id AND c.suppressed_at IS NOT NULL)`;

/**
 * El recordatorio al cliente de un pedido sin pagar, con el enlace para volver a
 * su pago. `null` si mientras esperaba en la fila dejó de hacer falta.
 */
export const renderPaymentReminder = async (
  env: Env,
  orderId: string,
  now: Date,
): Promise<RenderedEmail | null> => {
  const [orderResult, itemsResult] = await env.DB.batch([
    env.DB.prepare(
      `SELECT o.id, o.created_at, o.idempotency_key, o.customer_name, o.email,
              o.total, o.mp_expires_at
         FROM orders o WHERE o.id = ?1 AND ${AWAITING_PAYMENT}`,
    ).bind(orderId),
    env.DB.prepare(
      "SELECT name, quantity FROM order_items WHERE order_id = ?1 ORDER BY id",
    ).bind(orderId),
  ]);

  const order = orderResult.results[0] as
    | {
        id: string;
        created_at: string;
        idempotency_key: string;
        customer_name: string;
        email: string;
        total: number;
        mp_expires_at: string | null;
      }
    | undefined;
  if (!order) return null;

  const payUntil = order.mp_expires_at
    ? Date.parse(order.mp_expires_at)
    : paymentDeadline(order.created_at);
  if (payUntil <= now.getTime()) return null;

  return {
    to: order.email,
    subject: paymentReminderSubject(order.id),
    html: paymentReminderHtml({
      orderId: order.id,
      name: order.customer_name,
      items: itemsResult.results as { name: string; quantity: number }[],
      total: order.total,
      payUntil: new Date(payUntil),
      payUrl: paymentPageUrl(
        env.STORE_BASE_URL,
        order.id,
        order.idempotency_key,
      ),
    }),
  };
};

interface NoticeRow {
  order_id: string;
  customer_name: string;
  customer_surname: string;
  phone: string;
  payment_id: string;
  amount: number;
  method_type: string | null;
  method_id: string | null;
  refund_reason: RefundReason | null;
  refund_owed: number;
  refund_balance: number;
}

const NOTICE_COLUMNS = `o.id AS order_id, o.customer_name, o.customer_surname,
  o.phone, p.id AS payment_id, p.amount, p.method_type, p.method_id,
  p.refund_reason, p.refund_owed, p.refund_balance`;

/**
 * El monto que importa en cada aviso: el del pago si está atascado, lo
 * adeudado al abrirse el reembolso y lo que falta en el recordatorio. Se lee
 * al enviar, así que el recordatorio nunca cobra de más lo que ya se devolvió.
 */
const noticeAmount = (kind: PaymentNoticeKind, row: NoticeRow) => {
  if (kind === "pago_atascado") return row.amount;
  if (kind === "recordatorio_reembolso" && row.refund_balance > 0) {
    return row.refund_balance;
  }
  return row.refund_owed > 0 ? row.refund_owed : row.amount;
};

/**
 * Un aviso al negocio sobre el dinero de un pedido. El de pago atascado lleva
 * el número de pedido y muestra su último pago; los de reembolso llevan el
 * pago. `null` si ya no hay de qué avisar.
 */
export const renderPaymentNotice = async (
  env: Env,
  kind: PaymentNoticeKind,
  ref: string,
): Promise<RenderedEmail | null> => {
  const row =
    kind === "pago_atascado"
      ? await env.DB.prepare(
          `SELECT ${NOTICE_COLUMNS}
             FROM orders o JOIN mp_payments p ON p.order_id = o.id
            WHERE o.id = ?1
            ORDER BY p.first_seen_at DESC
            LIMIT 1`,
        )
          .bind(ref)
          .first<NoticeRow>()
      : await env.DB.prepare(
          `SELECT ${NOTICE_COLUMNS}
             FROM mp_payments p JOIN orders o ON o.id = p.order_id
            WHERE p.id = ?1`,
        )
          .bind(ref)
          .first<NoticeRow>();

  if (!row) return null;

  const notice = {
    kind,
    orderId: row.order_id,
    customer: `${row.customer_name} ${row.customer_surname}`,
    phone: row.phone,
    amount: noticeAmount(kind, row),
    paymentId: row.payment_id,
    methodType: row.method_type,
    methodId: row.method_id,
    reason: row.refund_reason,
  };

  return {
    to: env.ORDERS_EMAIL_TO,
    subject: paymentNoticeSubject(notice),
    html: paymentNoticeHtml(notice),
  };
};

/**
 * El correo de una alerta crítica (`paymentAlerts.ts`). Sale aunque la alerta ya
 * se haya cerrado mientras se reintentaba: el negocio tiene que saber que pasó.
 */
export const renderCriticalAlert = async (
  env: Env,
  alertId: string,
): Promise<RenderedEmail | null> => {
  const row = await env.DB.prepare(
    `SELECT kind, ref, json_extract(detail, '$.pedido') AS order_id,
            json_extract(detail, '$.suscripcion') AS subscription_id,
            json_extract(detail, '$.dato') AS reason,
            json_extract(detail, '$.monto') AS amount,
            json_extract(detail, '$.desde') AS since
       FROM alerts WHERE id = ?1`,
  )
    .bind(Number(alertId))
    .first<{
      kind: string;
      ref: string;
      order_id: string | null;
      subscription_id: string | null;
      reason: string | null;
      amount: number | null;
      since: string | null;
    }>();
  if (!row) return null;

  const alert = {
    kind: row.kind,
    ref: row.ref,
    orderId: row.order_id,
    subscriptionId: row.subscription_id,
    amount: row.amount,
    since: row.since,
    reason: row.reason,
  };

  return {
    to: env.ORDERS_EMAIL_TO,
    subject: criticalAlertSubject(alert),
    html: criticalAlertHtml(alert),
  };
};
