import type { RenderedEmail } from "@/services/paymentEmails";
import {
  subscriptionDeliveryHtml,
  subscriptionDeliverySubject,
  subscriptionEventHtml,
  subscriptionEventSubject,
  subscriptionRejectedHtml,
  subscriptionRejectedSubject,
  type SubscriptionChanges,
} from "@/templates/subscription";
import type { Env } from "@/types/env";
import {
  newSubscriptionPageUrl,
  subscriptionsPageUrl,
  type CITY_LABELS,
  type OrderActor,
  type SubscriptionCanceller,
  type SubscriptionEventKind,
} from "@/utils/constants";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Los correos de una suscripción (`FMC-0049`, entrega 2), armados al enviarse
 * con lo que esté guardado. `null` si ya no hay a quién escribirle.
 */

/**
 * La confirmación del pedido que creó un cobro mensual. La del primero también es
 * la bienvenida (`welcome`), salvo que el correo de activación ya haya salido
 * aparte porque el cobro tardó.
 */
export const renderSubscriptionDelivery = async (
  env: Env,
  orderId: string,
): Promise<RenderedEmail | null> => {
  const row = await env.DB.prepare(
    `SELECT o.id, o.subscription_id, o.subscription_delivery, o.customer_name,
            o.email, o.city, o.neighborhood, o.address, o.additional_info,
            o.subtotal, o.shipping, o.total, o.paid_at,
            i.name, i.grinding, i.quantity,
            s.discount_percent, s.next_payment_date, s.activated_at,
            (s.status = 'activa'
             AND NOT EXISTS (SELECT 1 FROM orders p
                              WHERE p.subscription_id = o.subscription_id
                                AND p.created_at < o.created_at)
             AND NOT EXISTS (SELECT 1 FROM subscription_events e
                               JOIN outbox b ON b.dedupe_key = 'evento_suscripcion/' || e.id
                              WHERE e.subscription_id = s.id AND e.kind = 'activada'
                                AND b.status IN ('enviando', 'enviado'))) AS welcome
       FROM orders o
       JOIN order_items i ON i.order_id = o.id
       JOIN subscriptions s ON s.id = o.subscription_id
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
      paid_at: string;
      discount_percent: number;
      next_payment_date: string | null;
      activated_at: string | null;
      welcome: number;
      name: string;
      grinding: string;
      quantity: number;
    }>();
  if (!row) return null;

  // Recién autorizada, Mercado Pago puede dar todavía la fecha de este cobro.
  const next = row.next_payment_date;
  const nextPaymentDate =
    next && Date.parse(next) - Date.parse(row.paid_at) > DAY_MS ? next : null;
  const welcome = row.welcome
    ? {
        at: row.activated_at ?? row.paid_at,
        discountPercent: row.discount_percent,
        nextPaymentDate,
      }
    : null;

  return {
    to: row.email,
    subject: subscriptionDeliverySubject(row.id, welcome !== null),
    html: subscriptionDeliveryHtml({
      orderId: row.id,
      subscriptionId: row.subscription_id,
      customer: row.customer_name,
      name: row.name,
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
      welcome,
      pageUrl: subscriptionsPageUrl(env.STORE_BASE_URL, row.subscription_id),
    }),
  };
};

/**
 * La constancia de un cambio, al correo vigente de la cuenta. Si se canceló porque
 * rechazaron la tarjeta en el primer cobro (`rejected`), el correo es otro: ahí ya no
 * quedan los datos del cliente, así que no lleva ni su nombre ni su dirección. Y no
 * sale si el cliente ya creó otra suscripción.
 */
export const renderSubscriptionEvent = async (
  env: Env,
  eventId: string,
): Promise<RenderedEmail | null> => {
  const row = await env.DB.prepare(
    `SELECT e.kind, e.actor, e.detail, e.created_at AS event_at, a.email,
            s.id, s.customer_name, s.phone, s.product_name,
            s.grinding, s.bags, s.discount_percent, s.subtotal, s.shipping,
            s.amount, s.city, s.neighborhood, s.address, s.additional_info,
            s.next_payment_date, s.cancelled_by, s.product_id, s.product_size,
            e.kind = 'cancelada' AND COALESCE(
              (SELECT MIN(c.payment_status = 'rejected') FROM subscription_charges c
                WHERE c.subscription_id = s.id), 0) AS rejected,
            EXISTS (SELECT 1 FROM subscriptions later
                     WHERE later.account_id = s.account_id
                       AND later.created_at > s.created_at) AS retried
       FROM subscription_events e
       JOIN subscriptions s ON s.id = e.subscription_id
       JOIN accounts a ON a.id = s.account_id
      WHERE e.id = ?1 AND a.suppressed_at IS NULL
        AND (s.suppressed_at IS NULL OR rejected)`,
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
      product_id: string;
      product_size: string | null;
      rejected: number;
      retried: number;
    }>();
  if (!row) return null;

  if (row.rejected) {
    if (row.retried) return null;
    return {
      to: row.email,
      subject: subscriptionRejectedSubject(row.id),
      html: subscriptionRejectedHtml({
        subscriptionId: row.id,
        at: row.event_at,
        name: row.product_name,
        grinding: row.grinding,
        bags: row.bags,
        amount: row.amount,
        retryUrl: newSubscriptionPageUrl(env.STORE_BASE_URL, {
          productId: row.product_id,
          size: row.product_size,
          grinding: row.grinding,
          bags: row.bags,
        }),
      }),
    };
  }

  const notice = {
    kind: row.kind,
    subscriptionId: row.id,
    customer: row.customer_name,
    phone: row.phone,
    at: row.event_at,
    name: row.product_name,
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
