import {
  CITY_LABELS,
  DELIVERY_WINDOW,
  formatCop,
  SUBSCRIPTION_GIFT,
  type SubscriptionCanceller,
  type SubscriptionEventKind,
} from "@/utils/constants";

// Mismos colores y estilos en línea que los demás correos: Gmail y Outlook
// descartan <style>.
const PLUM = "#6d2649";
const INK = "#3b2314";
const MUTED = "#8a7566";
const RULE = "#e8e0d0";

const escape = (value: string) =>
  value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

const dateIn = (iso: string, withTime: boolean) =>
  new Intl.DateTimeFormat("es-CO", {
    day: "numeric",
    month: "long",
    year: "numeric",
    ...(withTime ? { hour: "numeric", minute: "2-digit" } : {}),
    timeZone: "America/Bogota",
  }).format(new Date(iso));

const heading = (text: string) =>
  `<div style="color:${MUTED};font-size:11px;letter-spacing:1px;text-transform:uppercase;font-weight:700;margin-bottom:6px">${text}</div>`;

const section = (content: string) => `
    <tr>
      <td style="padding:22px 28px 0">${content}</td>
    </tr>`;

const paragraph = (html: string) =>
  `<p style="margin:0 0 10px;color:${INK};font-size:15px;line-height:1.5">${html}</p>`;

const row = (label: string, value: string, strong = false) => `
  <tr>
    <td style="padding:5px 12px 5px 0;color:${strong ? INK : MUTED};font-size:15px;vertical-align:top;${strong ? "font-weight:700" : ""}">${label}</td>
    <td style="padding:5px 0;color:${strong ? PLUM : INK};font-size:15px;text-align:right;${strong ? "font-weight:700" : ""}">${value}</td>
  </tr>`;

const table = (rows: string[]) =>
  `<table role="presentation" cellpadding="0" cellspacing="0" width="100%">${rows.join("")}</table>`;

const button = (url: string, label: string) =>
  `<a href="${escape(url)}" style="display:inline-block;background:${PLUM};color:#ffffff;text-decoration:none;font-size:16px;font-weight:700;padding:13px 26px;border-radius:8px">${label}</a>`;

const layout = (args: {
  title: string;
  intro: string;
  sections: string[];
  footer: string;
}) => `<!doctype html>
<html lang="es">
<body style="margin:0;padding:24px 12px;background:#fff6e6;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif">
  <table role="presentation" cellpadding="0" cellspacing="0" style="max-width:560px;margin:0 auto;background:#fffdf7;border:1px solid ${RULE};border-radius:10px">
    <tr>
      <td style="padding:28px 28px 20px;border-bottom:3px solid ${PLUM}">
        <div style="color:${MUTED};font-size:11px;letter-spacing:1.5px;text-transform:uppercase;font-weight:700">Flormorado Café · Suscripción</div>
        <h1 style="margin:8px 0 6px;color:${PLUM};font-size:24px;line-height:1.2">${args.title}</h1>
        <p style="margin:0;color:${MUTED};font-size:15px;line-height:1.5">${args.intro}</p>
      </td>
    </tr>
    ${args.sections.join("")}
    <tr>
      <td style="padding:22px 28px 28px">
        <p style="margin:0;padding-top:16px;border-top:1px solid ${RULE};color:${MUTED};font-size:13px;line-height:1.5">${args.footer}</p>
      </td>
    </tr>
  </table>
</body>
</html>`;

interface Coffee {
  name: string;
  size: string | null;
  grinding: string;
  bags: number;
}

interface Address {
  city: keyof typeof CITY_LABELS;
  neighborhood: string;
  address: string;
  additionalInfo: string | null;
}

const coffeeLine = ({ name, size, grinding, bags }: Coffee) =>
  `${bags} &times; ${escape(name)}${size ? ` &middot; ${escape(size)} g` : ""} &middot; Molienda: ${escape(grinding)}`;

const shippingLabel = (shipping: number) =>
  shipping === 0 ? "¡Gratis!" : formatCop(shipping);

const addressBlock = ({
  city,
  neighborhood,
  address,
  additionalInfo,
}: Address) => `
  <p style="margin:0;color:${INK};font-size:15px;line-height:1.5">
    ${escape(address)}<br>
    ${escape(neighborhood)}, ${CITY_LABELS[city]}
    ${additionalInfo ? `<br><span style="color:${MUTED}">${escape(additionalInfo)}</span>` : ""}
  </p>`;

// --- El pedido de cada mes -----------------------------------------------------

export interface SubscriptionDelivery extends Coffee, Address {
  orderId: string;
  subscriptionId: string;
  customer: string;
  subtotal: number;
  shipping: number;
  total: number;
  /** La primera entrega lleva el regalo de bienvenida. */
  first: boolean;
  pageUrl: string;
}

export const subscriptionDeliverySubject = (orderId: string) =>
  `Tu café de este mes: pedido ${orderId} — Flormorado Café`;

/** Sale con cada cobro mensual aprobado: es la confirmación de ese pedido. */
export const subscriptionDeliveryHtml = (delivery: SubscriptionDelivery) =>
  layout({
    title: `${escape(delivery.customer)}, ya estamos preparando tu café de este mes`,
    intro: `Recibimos el pago mensual de tu suscripción. Tu pedido es el <strong style="color:${INK}">${delivery.orderId}</strong>.`,
    sections: [
      section(
        `${heading("Tu pedido")}${paragraph(coffeeLine(delivery))}${
          delivery.first
            ? paragraph(
                `Como es tu primera entrega, lleva <strong>${SUBSCRIPTION_GIFT}</strong>.`,
              )
            : ""
        }${table([
          row("Subtotal", formatCop(delivery.subtotal)),
          row("Envío", shippingLabel(delivery.shipping)),
          row("Total cobrado", formatCop(delivery.total), true),
        ])}`,
      ),
      section(
        `${heading("Dónde lo entregamos")}${addressBlock(delivery)}
        <p style="margin:10px 0 0;color:${MUTED};font-size:14px;line-height:1.5">
          Llega en <strong style="color:${INK}">${DELIVERY_WINDOW}</strong>.
        </p>`,
      ),
      section(button(delivery.pageUrl, "Ver mi suscripción")),
    ],
    footer: `Desde tu cuenta puedes cambiar la molienda o la dirección de las próximas entregas, pausar o cancelar cuando quieras. Si algo no cuadra con este pedido, respóndenos mencionando el número <strong>${delivery.orderId}</strong>.`,
  });

// --- Constancia de un cambio ---------------------------------------------------

/** Lo que cambió en una actualización (`subscription_events.detail`). */
export interface SubscriptionChanges {
  cafe?: { de: string; a: string };
  molienda?: { de: string; a: string };
  celular?: boolean;
  direccion?: boolean;
}

export interface SubscriptionEventNotice extends Coffee, Address {
  kind: SubscriptionEventKind;
  subscriptionId: string;
  customer: string;
  phone: string;
  /** Cuándo pasó: es una constancia, así que lleva fecha y hora. */
  at: string;
  subtotal: number;
  shipping: number;
  amount: number;
  discountPercent: number;
  nextPaymentDate: string | null;
  cancelledBy: SubscriptionCanceller | null;
  /** Quién lo hizo: el cliente, el negocio o Mercado Pago. */
  byCustomer: boolean;
  byStore: boolean;
  changes: SubscriptionChanges;
  pageUrl: string;
}

const SUBJECTS: Record<SubscriptionEventKind, string> = {
  activada: "Tu suscripción está activa",
  pausada: "Tu suscripción quedó en pausa",
  reanudada: "Tu suscripción está activa otra vez",
  cancelada: "Tu suscripción quedó cancelada",
  actualizada: "Cambiaste tu suscripción",
};

export const subscriptionEventSubject = (
  notice: Pick<SubscriptionEventNotice, "kind" | "subscriptionId" | "byStore">,
) =>
  `${
    notice.kind === "actualizada" && notice.byStore
      ? "Cambiamos tu suscripción"
      : SUBJECTS[notice.kind]
  } — ${notice.subscriptionId}`;

const summary = (notice: SubscriptionEventNotice) =>
  section(
    `${heading("Lo que recibes cada mes")}${paragraph(coffeeLine(notice))}${table(
      [
        row(
          `Subtotal, con ${notice.discountPercent} % de descuento`,
          formatCop(notice.subtotal),
        ),
        row("Envío", shippingLabel(notice.shipping)),
        row("Cobro mensual", formatCop(notice.amount), true),
        ...(notice.nextPaymentDate
          ? [row("Próximo cobro", dateIn(notice.nextPaymentDate, false))]
          : []),
      ],
    )}`,
  );

const deliverySection = (notice: SubscriptionEventNotice) =>
  section(`${heading("Dónde lo entregamos")}${addressBlock(notice)}`);

const changeList = ({ changes, ...notice }: SubscriptionEventNotice) =>
  section(
    `${heading("Qué cambió")}${table([
      ...(changes.cafe
        ? [
            row(
              "Café",
              `${escape(changes.cafe.a)} (antes ${escape(changes.cafe.de)})`,
            ),
          ]
        : []),
      ...(changes.molienda
        ? [
            row(
              "Molienda",
              `${escape(changes.molienda.a)} (antes ${escape(changes.molienda.de)})`,
            ),
          ]
        : []),
      ...(changes.celular ? [row("Celular", escape(notice.phone))] : []),
      ...(changes.direccion
        ? [
            row(
              "Dirección",
              `${escape(notice.address)}<br>${escape(notice.neighborhood)}, ${CITY_LABELS[notice.city]}`,
            ),
          ]
        : []),
    ])}`,
  );

const text = (html: string) => section(paragraph(html));

/** Lo propio de cada cambio: la entrada y las secciones. */
const eventContent = (
  notice: SubscriptionEventNotice,
): { title: string; intro: string; sections: string[] } => {
  const name = escape(notice.customer);
  const id = `<strong style="color:${INK}">${notice.subscriptionId}</strong>`;

  if (notice.kind === "activada") {
    return {
      title: `¡Tu suscripción está activa, ${name}!`,
      intro: `Tu suscripción es la ${id}. Mercado Pago hace el cobro cada mes, y con cada pago preparamos y te enviamos tu café.`,
      sections: [
        summary(notice),
        text(
          `Tu primera entrega lleva <strong>${SUBSCRIPTION_GIFT}</strong>. El valor mensual no cambia mientras la suscripción siga activa, y no hay un tiempo mínimo: la puedes pausar o cancelar cuando quieras desde tu cuenta.`,
        ),
        deliverySection(notice),
      ],
    };
  }

  if (notice.kind === "pausada") {
    return {
      title: `${name}, tu suscripción quedó en pausa`,
      intro: `La suscripción ${id} no te va a cobrar ni a enviar café mientras siga en pausa.`,
      sections: [
        text(
          `${
            notice.byCustomer
              ? ""
              : notice.byStore
                ? "La pausamos nosotros. Si no hablamos contigo antes, respóndenos a este correo. "
                : "La pausa la hizo Mercado Pago, que es quien cobra. "
          }Puedes reanudarla cuando quieras desde tu cuenta. Una suscripción que pasa 90 días en pausa se cancela sola.`,
        ),
      ],
    };
  }

  if (notice.kind === "reanudada") {
    return {
      title: `${name}, tu suscripción está activa otra vez`,
      intro: `La suscripción ${id} vuelve a cobrarse y a enviarse cada mes.`,
      sections: [summary(notice), deliverySection(notice)],
    };
  }

  if (notice.kind === "cancelada") {
    return {
      title: `${name}, tu suscripción quedó cancelada`,
      intro: `La suscripción ${id} no te va a cobrar más. Este correo es tu constancia.`,
      sections: [
        text(
          `${
            notice.cancelledBy === "cliente"
              ? "La cancelaste tú."
              : notice.cancelledBy === "negocio"
                ? "La cancelamos nosotros. Si no hablamos contigo antes, respóndenos a este correo."
                : "La canceló Mercado Pago. Suele pasar cuando el cobro no se pudo hacer varias veces o cuando la suscripción pasó mucho tiempo en pausa."
          } Si tienes un pedido ya pagado que no te ha llegado, lo entregamos igual.`,
        ),
        text(
          "Puedes suscribirte otra vez cuando quieras, con el precio de ese día.",
        ),
      ],
    };
  }

  return {
    title: notice.byStore
      ? `${name}, cambiamos tu suscripción`
      : `${name}, cambiaste tu suscripción`,
    intro: `El cambio en la suscripción ${id} aplica desde la próxima entrega. El cobro mensual sigue igual: <strong style="color:${INK}">${formatCop(notice.amount)}</strong>.`,
    sections: [changeList(notice)],
  };
};

/**
 * La constancia de cada cambio en una suscripción. La Ley 1480 pide que quede
 * prueba de lo que se contrató y de que se canceló.
 */
export const subscriptionEventHtml = (notice: SubscriptionEventNotice) => {
  const { title, intro, sections } = eventContent(notice);
  return layout({
    title,
    intro,
    sections: [
      ...sections,
      section(button(notice.pageUrl, "Ver mis suscripciones")),
    ],
    footer: `Constancia del ${dateIn(notice.at, true)}, hora de Colombia. Si no reconoces este cambio, respóndenos a este correo mencionando el número <strong>${notice.subscriptionId}</strong>.`,
  });
};
