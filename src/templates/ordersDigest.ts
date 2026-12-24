import {
  CITY_LABELS,
  formatCop,
  PAYMENT_LABELS,
  SUBSCRIPTION_GIFT,
  type SubscriptionCanceller,
} from "@/utils/constants";

const PLUM = "#6d2649";
const INK = "#3b2314";
const MUTED = "#8a7566";
const RULE = "#e8e0d0";
const WARN = "#8a6a12";

export interface DigestItem {
  name: string;
  grinding: string;
  quantity: number;
}

export interface DigestOrder {
  id: string;
  createdAt: string;
  customer: string;
  phone: string;
  city: keyof typeof CITY_LABELS;
  neighborhood: string;
  address: string;
  additionalInfo: string | null;
  paymentMethod: keyof typeof PAYMENT_LABELS;
  total: number;
  pricesVerified: boolean;
  /** Qué entrega de una suscripción es, o `null` si es una compra suelta. */
  subscriptionDelivery: number | null;
  items: DigestItem[];
}

/** Una suscripción que empezó o que se canceló. */
export interface DigestSubscription {
  id: string;
  started: boolean;
  customer: string;
  phone: string;
  coffee: string;
  bags: number;
  amount: number;
  cancelledBy: SubscriptionCanceller | null;
}

const escape = (value: string) =>
  value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

const hourInColombia = (iso: string) => {
  const local = new Date(new Date(iso).getTime() - 5 * 60 * 60 * 1000);
  const hh = String(local.getUTCHours()).padStart(2, "0");
  const mm = String(local.getUTCMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
};

const orderBlock = (order: DigestOrder) => `
  <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="margin-bottom:18px;border:1px solid ${RULE};border-left:3px solid ${PLUM};border-radius:0 8px 8px 0">
    <tr>
      <td style="padding:14px 16px">
        <div style="color:${PLUM};font-size:16px;font-weight:700">${order.id}</div>
        <div style="color:${MUTED};font-size:13px;margin-top:2px">
          ${hourInColombia(order.createdAt)} &middot; ${escape(order.customer)} &middot; ${escape(order.phone)}
        </div>
        ${
          order.subscriptionDelivery === null
            ? ""
            : `<div style="margin-top:8px;color:${PLUM};font-size:13px;font-weight:700">Suscripción &middot; entrega ${order.subscriptionDelivery}</div>`
        }
        ${
          order.subscriptionDelivery === 1
            ? `<div style="margin-top:8px;background:#f1dee7;border-radius:6px;padding:8px 10px;color:${INK};font-size:13px">
                 <strong>Incluye ${SUBSCRIPTION_GIFT}:</strong> es la primera entrega de esta suscripción.
               </div>`
            : ""
        }

        ${
          order.pricesVerified
            ? ""
            : `<div style="margin-top:10px;background:#f2e7c8;border:1px solid ${WARN};border-radius:6px;padding:8px 10px;color:${INK};font-size:13px">
                 <strong>Revisar el precio antes de preparar.</strong> No se pudo consultar el catálogo cuando entró el pedido, así que el total viene del navegador del cliente.
               </div>`
        }

        <div style="margin-top:12px;color:${MUTED};font-size:11px;letter-spacing:1px;text-transform:uppercase;font-weight:700">Qué empacar</div>
        <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="margin-top:4px">
          ${order.items
            .map(
              (item) => `
          <tr>
            <td style="padding:4px 0;color:${INK};font-size:15px">
              <strong>${item.quantity} &times;</strong> ${escape(item.name)}
              <span style="color:${MUTED}"> &middot; ${escape(item.grinding)}</span>
            </td>
          </tr>`,
            )
            .join("")}
        </table>

        <div style="margin-top:12px;color:${MUTED};font-size:11px;letter-spacing:1px;text-transform:uppercase;font-weight:700">A dónde</div>
        <div style="color:${INK};font-size:15px;line-height:1.5;margin-top:2px">
          ${escape(order.address)}<br>
          ${escape(order.neighborhood)}, ${CITY_LABELS[order.city]}
          ${order.additionalInfo ? `<br><span style="color:${MUTED}">${escape(order.additionalInfo)}</span>` : ""}
        </div>

        <div style="margin-top:12px;padding-top:10px;border-top:1px solid ${RULE};color:${INK};font-size:15px">
          ${
            order.paymentMethod === "cash_on_delivery"
              ? `<strong>Cobrar ${formatCop(order.total)}</strong> contraentrega`
              : order.paymentMethod === "mercado_pago"
                ? `<strong>${formatCop(order.total)}</strong> pagados con Mercado Pago — listo para preparar`
                : `<strong>${formatCop(order.total)}</strong> por llave BRE-B — verificar que la transferencia llegó`
          }
        </div>
      </td>
    </tr>
  </table>`;

const CANCELLED_BY: Record<SubscriptionCanceller, string> = {
  cliente: "la canceló el cliente",
  negocio: "la canceló el negocio",
  pasarela: "la canceló Mercado Pago",
  sin_completar: "nunca se autorizó el cobro",
};

const subscriptionRow = (subscription: DigestSubscription) => `
  <tr>
    <td style="padding:10px 0;border-bottom:1px solid ${RULE};color:${INK};font-size:15px;line-height:1.5">
      <strong style="color:${subscription.started ? PLUM : WARN}">${subscription.started ? "Nueva" : "Cancelada"}</strong> &middot; ${subscription.id}<br>
      ${escape(subscription.customer)} &middot; ${escape(subscription.phone)}<br>
      <span style="color:${MUTED};font-size:13px">
        ${subscription.bags} &times; ${escape(subscription.coffee)} &middot; ${formatCop(subscription.amount)} al mes${
          subscription.cancelledBy
            ? ` &middot; ${CANCELLED_BY[subscription.cancelledBy]}`
            : ""
        }
      </span>
    </td>
  </tr>`;

const subscriptionCount = (count: number) =>
  count === 1
    ? "1 cambio en suscripciones"
    : `${count} cambios en suscripciones`;

const digestTitle = (orders: number, subscriptions: number) => {
  if (orders === 0) return subscriptionCount(subscriptions);
  return orders === 1 ? "1 pedido nuevo" : `${orders} pedidos nuevos`;
};

export const digestSubject = (orders: number, subscriptions = 0) =>
  `${digestTitle(orders, subscriptions)} — Flormorado Café`;

export const digestHtml = (
  orders: DigestOrder[],
  subscriptions: DigestSubscription[] = [],
) => {
  const revenue = orders.reduce((acc, order) => acc + order.total, 0);

  return `<!doctype html>
<html lang="es">
<body style="margin:0;padding:24px 12px;background:#fff6e6;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif">
  <table role="presentation" cellpadding="0" cellspacing="0" style="max-width:600px;margin:0 auto">
    <tr>
      <td style="padding:0 0 18px;border-bottom:3px solid ${PLUM}">
        <div style="color:${MUTED};font-size:11px;letter-spacing:1.5px;text-transform:uppercase;font-weight:700">Resumen de pedidos</div>
        <h1 style="margin:6px 0 4px;color:${PLUM};font-size:22px">
          ${digestTitle(orders.length, subscriptions.length)}
        </h1>
        ${orders.length > 0 ? `<div style="color:${INK};font-size:15px">${formatCop(revenue)} en total</div>` : ""}
      </td>
    </tr>
    ${
      orders.length > 0
        ? `<tr>
      <td style="padding:20px 0 0">
        ${orders.map(orderBlock).join("")}
      </td>
    </tr>`
        : ""
    }
    ${
      subscriptions.length > 0
        ? `<tr>
      <td style="padding:20px 0 18px">
        <div style="color:${MUTED};font-size:11px;letter-spacing:1px;text-transform:uppercase;font-weight:700">Suscripciones</div>
        <table role="presentation" cellpadding="0" cellspacing="0" width="100%">
          ${subscriptions.map(subscriptionRow).join("")}
        </table>
      </td>
    </tr>`
        : ""
    }
    <tr>
      <td style="padding:4px 0 0;border-top:1px solid ${RULE}">
        <p style="margin:14px 0 0;color:${MUTED};font-size:13px;line-height:1.5">
          Este resumen sale cada hora entre 8am y 8pm, y solo cuando hay pedidos nuevos o cambios en las suscripciones.
        </p>
      </td>
    </tr>
  </table>
</body>
</html>`;
};
