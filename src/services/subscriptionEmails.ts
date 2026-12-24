import type { RenderedEmail } from "@/services/paymentEmails";
import {
  subscriptionDeliveryHtml,
  subscriptionDeliverySubject,
  subscriptionEventHtml,
  subscriptionEventSubject,
  type SubscriptionChanges,
} from "@/templates/subscription";
import type { Env } from "@/types/env";
import {
  subscriptionsPageUrl,
  type CITY_LABELS,
  type OrderActor,
  type SubscriptionCanceller,
  type SubscriptionEventKind,
} from "@/utils/constants";

/**
 * Los correos de una suscripción (`FMC-0049`, entrega 2), armados al enviarse
 * con lo que esté guardado. `null` si ya no hay a quién escribirle.
 */

/** La confirmación del pedido que creó un cobro mensual. */
export const renderSubscriptionDelivery = async (
  env: Env,
  orderId: string,
): Promise<RenderedEmail | null> => {
  const row = await env.DB.prepare(
    `SELECT o.id, o.subscription_id, o.subscription_delivery, o.customer_name,
            o.email, o.city, o.neighborhood, o.address, o.additional_info,
            o.subtotal, o.shipping, o.total, i.name, i.size, i.grinding, i.quantity
       FROM orders o JOIN order_items i ON i.order_id = o.id
      WHERE o.id = ?1 AND o.subscription_id IS NOT NULL
      ORDER BY i.id LIMIT 1`,
  )
    .bind(orderId)
    .first<{
      id: string;
      subscription_id: string;
      subscription_delivery: number;
      customer_name: string;
      email: string;
      city: keyof typeof CITY_LABELS;
      neighborhood: string;
      address: string;
      additional_info: string | null;
      subtotal: number;
      shipping: number;
      total: number;
      name: string;
      size: string | null;
      grinding: string;
      quantity: number;
    }>();
  if (!row) return null;

  return {
    to: row.email,
    subject: subscriptionDeliverySubject(row.id),
    html: subscriptionDeliveryHtml({
      orderId: row.id,
      subscriptionId: row.subscription_id,
      customer: row.customer_name,
      name: row.name,
      size: row.size,
      grinding: row.grinding,
      bags: row.quantity,
      city: row.city,
      neighborhood: row.neighborhood,
      address: row.address,
      additionalInfo: row.additional_info,
      subtotal: row.subtotal,
      shipping: row.shipping,
      total: row.total,
      first: row.subscription_delivery === 1,
      pageUrl: subscriptionsPageUrl(env.STORE_BASE_URL, row.subscription_id),
    }),
  };
};

/** La constancia de un cambio, al correo vigente de la cuenta. */
export const renderSubscriptionEvent = async (
  env: Env,
  eventId: string,
): Promise<RenderedEmail | null> => {
  const row = await env.DB.prepare(
    `SELECT e.kind, e.actor, e.detail, e.created_at AS event_at, a.email,
            s.id, s.customer_name, s.phone, s.product_name, s.product_size,
            s.grinding, s.bags, s.discount_percent, s.subtotal, s.shipping,
            s.amount, s.city, s.neighborhood, s.address, s.additional_info,
            s.next_payment_date, s.cancelled_by
       FROM subscription_events e
       JOIN subscriptions s ON s.id = e.subscription_id
       JOIN accounts a ON a.id = s.account_id
      WHERE e.id = ?1 AND s.suppressed_at IS NULL AND a.suppressed_at IS NULL`,
  )
    .bind(eventId)
    .first<{
      kind: SubscriptionEventKind;
      actor: OrderActor;
      detail: string | null;
      event_at: string;
      email: string;
      id: string;
      customer_name: string;
      phone: string;
      product_name: string;
      product_size: string | null;
      grinding: string;
      bags: number;
      discount_percent: number;
      subtotal: number;
      shipping: number;
      amount: number;
      city: keyof typeof CITY_LABELS;
      neighborhood: string;
      address: string;
      additional_info: string | null;
      next_payment_date: string | null;
      cancelled_by: SubscriptionCanceller | null;
    }>();
  if (!row) return null;

  const notice = {
    kind: row.kind,
    subscriptionId: row.id,
    customer: row.customer_name,
    phone: row.phone,
    at: row.event_at,
    name: row.product_name,
    size: row.product_size,
    grinding: row.grinding,
    bags: row.bags,
    city: row.city,
    neighborhood: row.neighborhood,
    address: row.address,
    additionalInfo: row.additional_info,
    subtotal: row.subtotal,
    shipping: row.shipping,
    amount: row.amount,
    discountPercent: row.discount_percent,
    nextPaymentDate: row.next_payment_date,
    cancelledBy: row.cancelled_by,
    byCustomer: row.actor === "cliente",
    byStore: row.actor === "negocio",
    changes: row.detail ? (JSON.parse(row.detail) as SubscriptionChanges) : {},
    pageUrl: subscriptionsPageUrl(env.STORE_BASE_URL),
  };

  return {
    to: row.email,
    subject: subscriptionEventSubject(notice),
    html: subscriptionEventHtml(notice),
  };
};
