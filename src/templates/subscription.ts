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
  /** El del catálogo, que ya trae el tamaño. */
  name: string;
  grinding: string;
  bags: number;
}

interface Address {
  city: keyof typeof CITY_LABELS;
  neighborhood: string;
  address: string;
  additionalInfo: string | null;
}

const coffeeLine = ({ name, grinding, bags }: Coffee) =>
  `${bags} &times; ${escape(name)} &middot; Molienda: ${escape(grinding)}`;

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

// Con el plazo de entrega y el envío, lo que el art. 50 (lit. d) de la Ley 1480 pide
// en el acuse de recibo: el precio con impuestos y cómo se pagó. Lo de los impuestos
// es lo que dicen los términos publicados.
const paymentRows = () => [
  row("Forma de pago", "Tarjeta de crédito, con Mercado Pago"),
  row("Impuestos", "Incluidos los que apliquen"),
];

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
  /** Con el primer cobro, este correo también cuenta que quedó activa. */
  welcome: {
    /** Cuándo se activó: es su constancia, así que lleva fecha y hora. */
    at: string;
    discountPercent: number;
    nextPaymentDate: string | null;
  } | null;
  pageUrl: string;
}

export const subscriptionDeliverySubject = (
  orderId: string,
  welcome: boolean,
) =>
  welcome
    ? `Tu suscripción está activa: pedido ${orderId} — Flormorado Café`
    : `Tu café de este mes: pedido ${orderId} — Flormorado Café`;

/** Sale con cada cobro mensual aprobado: es la confirmación de ese pedido. */
export const subscriptionDeliveryHtml = (delivery: SubscriptionDelivery) => {
  const { welcome } = delivery;
  const name = escape(delivery.customer);
  const strong = (value: string) =>
    `<strong style="color:${INK}">${value}</strong>`;

  return layout({
    title: welcome
      ? `¡Tu suscripción está activa, ${name}!`
      : `${name}, ya estamos preparando tu café de este mes`,
    intro: welcome
      ? `Recibimos tu primer pago y ya estamos preparando tu café. Tu pedido es el ${strong(delivery.orderId)} y tu suscripción es la ${strong(delivery.subscriptionId)}.`
      : `Recibimos el pago mensual de tu suscripción. Tu pedido es el ${strong(delivery.orderId)}.`,
    sections: [
      section(
        `${heading("Tu pedido")}${paragraph(coffeeLine(delivery))}${
          delivery.first
            ? paragraph(
                `Como es tu primera entrega, lleva <strong>${SUBSCRIPTION_GIFT}</strong>.`,
              )
            : ""
        }${table([
          row(
            welcome
              ? `Subtotal, con ${welcome.discountPercent} % de descuento`
              : "Subtotal",
            formatCop(delivery.subtotal),
          ),
          row("Envío", shippingLabel(delivery.shipping)),
          row("Total cobrado", formatCop(delivery.total), true),
          ...paymentRows(),
        ])}`,
      ),
      section(
        `${heading("Dónde lo entregamos")}${addressBlock(delivery)}
        <p style="margin:10px 0 0;color:${MUTED};font-size:14px;line-height:1.5">
          Llega en ${strong(DELIVERY_WINDOW)}.
        </p>`,
      ),
      ...(welcome
        ? [
            section(
              `${heading("Cómo sigue tu suscripción")}${paragraph(
                `Mercado Pago te cobra ${strong(formatCop(delivery.total))} cada mes${
                  welcome.nextPaymentDate
                    ? `. El próximo cobro es el ${strong(dateIn(welcome.nextPaymentDate, false))}`
                    : ""
                }, y con cada pago preparamos y te enviamos tu café. El valor no cambia mientras la suscripción siga activa, y no hay un tiempo mínimo: la puedes pausar o cancelar cuando quieras desde tu cuenta.`,
              )}`,
            ),
          ]
        : []),
      section(button(delivery.pageUrl, "Ver mi suscripción")),
    ],
    footer: welcome
      ? `Constancia del ${dateIn(welcome.at, true)}, hora de Colombia. Si algo no cuadra, respóndenos a este correo mencionando el número <strong>${delivery.subscriptionId}</strong>.`
      : `Desde tu cuenta puedes cambiar la molienda o la dirección de las próximas entregas, pausar o cancelar cuando quieras. Si algo no cuadra con este pedido, respóndenos mencionando el número <strong>${delivery.orderId}</strong>.`,
  });
};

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
  // Solo si lo cambió el negocio: lo que cambia el cliente no lleva correo.
  actualizada: "Cambiamos tu suscripción",
};

export const subscriptionEventSubject = (
  notice: Pick<SubscriptionEventNotice, "kind" | "subscriptionId">,
) => `${SUBJECTS[notice.kind]} — ${notice.subscriptionId}`;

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
        ...paymentRows(),
        ...(notice.nextPaymentDate
          ? [row("Próximo cobro", dateIn(notice.nextPaymentDate, false))]
          : []),
      ],
    )}`,
  );

const deliverySection = (notice: SubscriptionEventNotice) =>
  section(`${heading("Dónde lo entregamos")}${addressBlock(notice)}`);

/**
 * Todo lo que recibe, y no solo lo que cambió: dos cambios seguidos llegan en un
 * solo correo, y el detalle es el del último.
 */
const currentState = ({ changes, ...notice }: SubscriptionEventNotice) => {
  // Si después lo cambió el cliente, el «antes» ya no explica lo que hay.
  const before = (
    current: string,
    change: { de: string; a: string } | undefined,
  ) => (change?.a === current ? ` (antes ${escape(change.de)})` : "");
  return section(
    `${heading("Así quedó")}${table([
      row(
        "Café",
        `${notice.bags} &times; ${escape(notice.name)}${before(notice.name, changes.cafe)}`,
      ),
      row(
        "Molienda",
        `${escape(notice.grinding)}${before(notice.grinding, changes.molienda)}`,
      ),
      row(changes.celular ? "Celular nuevo" : "Celular", escape(notice.phone)),
      row(
        changes.direccion ? "Dirección nueva" : "Dirección",
        `${escape(notice.address)}<br>${escape(notice.neighborhood)}, ${CITY_LABELS[notice.city]}${
          notice.additionalInfo ? `<br>${escape(notice.additionalInfo)}` : ""
        }`,
      ),
    ])}`,
  );
};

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
          `Preparamos tu café cuando se apruebe el primer cobro, y desde ahí llega en <strong>${DELIVERY_WINDOW}</strong>. Esa primera entrega lleva <strong>${SUBSCRIPTION_GIFT}</strong>. El valor mensual no cambia mientras la suscripción siga activa, y no hay un tiempo mínimo: la puedes pausar o cancelar cuando quieras desde tu cuenta.`,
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
    title: `${name}, cambiamos tu suscripción`,
    intro: `El cambio en la suscripción ${id} aplica desde la próxima entrega. El cobro mensual sigue igual: <strong style="color:${INK}">${formatCop(notice.amount)}</strong>.`,
    sections: [currentState(notice)],
  };
};

/**
 * El correo de un cambio en una suscripción. El de activación es el acuse de recibo
 * que pide la Ley 1480 (art. 50, lit. d). Los demás no los exige: son respaldo del
 * cliente y del negocio si hay un reclamo.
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

// --- La tarjeta rechazada al suscribirse -----------------------------------------

export interface SubscriptionRejectedNotice extends Coffee {
  subscriptionId: string;
  at: string;
  amount: number;
  /** El formulario de la tienda con el mismo café. */
  retryUrl: string;
}

export const subscriptionRejectedSubject = (subscriptionId: string) =>
  `No pudimos activar tu suscripción — ${subscriptionId}`;

export const subscriptionRejectedHtml = (notice: SubscriptionRejectedNotice) =>
  layout({
    title: "No pudimos activar tu suscripción",
    intro: `Tu tarjeta fue rechazada en el primer cobro de la suscripción <strong style="color:${INK}">${notice.subscriptionId}</strong>. No se te cobró nada.`,
    sections: [
      section(
        `${heading("Lo que ibas a recibir cada mes")}${paragraph(coffeeLine(notice))}${table(
          [row("Cobro mensual", formatCop(notice.amount), true)],
        )}`,
      ),
      section(
        `${heading("Cómo intentarlo de nuevo")}${paragraph(
          "Suscríbete otra vez desde aquí, con otra tarjeta de crédito. En la página de Mercado Pago ese intento ya quedó cerrado, aunque te ofrezca pagar con otro medio.",
        )}${paragraph("El precio es el que tenga el café ese día.")}`,
      ),
      section(button(notice.retryUrl, "Suscribirme de nuevo")),
    ],
    footer: `Te escribimos porque el ${dateIn(notice.at, true)}, hora de Colombia, se intentó crear esta suscripción con tu cuenta. Si no fuiste tú, respóndenos a este correo mencionando el número <strong>${notice.subscriptionId}</strong>.`,
  });
