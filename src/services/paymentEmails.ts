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
import type { Env } from "@/types/env";
import type { CITY_LABELS, PricedLine, RefundReason } from "@/utils/constants";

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
            json_extract(detail, '$.monto') AS amount,
            json_extract(detail, '$.desde') AS since
       FROM alerts WHERE id = ?1`,
  )
    .bind(Number(alertId))
    .first<{
      kind: string;
      ref: string;
      order_id: string | null;
      amount: number | null;
      since: string | null;
    }>();
  if (!row) return null;

  const alert = {
    kind: row.kind,
    ref: row.ref,
    orderId: row.order_id,
    amount: row.amount,
    since: row.since,
  };

  return {
    to: env.ORDERS_EMAIL_TO,
    subject: criticalAlertSubject(alert),
    html: criticalAlertHtml(alert),
  };
};
