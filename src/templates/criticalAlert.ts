import { formatCop } from "@/utils/constants";

// Mismos colores y estilos en línea que los demás correos: Gmail y Outlook
// descartan <style>.
const PLUM = "#6d2649";
const INK = "#3b2314";
const MUTED = "#8a7566";
const RULE = "#e8e0d0";
const BLOCK = "#9b2c2c";

const escape = (value: string) =>
  value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

export interface CriticalAlert {
  kind: string;
  /** El pago, el pedido, o vacío en una alerta del cron. */
  ref: string;
  orderId: string | null;
  subscriptionId: string | null;
  amount: number | null;
  since: string | null;
  /** El motivo, en las alertas que lo distinguen. */
  reason: string | null;
}

const timeInColombia = (value: string) =>
  new Date(value).toLocaleString("es-CO", {
    timeZone: "America/Bogota",
    dateStyle: "medium",
    timeStyle: "short",
  });

/** Un cobro mensual que la tienda no puede resolver sola. */
const subscriptionCharge = (
  alert: CriticalAlert,
  subscription: string,
  amount: string,
) => {
  if (alert.reason === "suscripcion_cancelada") {
    return {
      title: "Se cobró una suscripción que ya estaba cancelada",
      subject: `⛔ Cobro en la suscripción cancelada ${alert.subscriptionId}`,
      paragraphs: [
        `Mercado Pago cobró${amount} de la suscripción ${subscription} después de su cancelación. La tienda creó el pedido <strong>${escape(alert.orderId ?? "sin identificar")}</strong>, porque el dinero entró.`,
        "<strong>No lo despaches todavía.</strong> Habla con el cliente: si no lo quiere, cancela el pedido en el panel y devuélvele el pago en Mercado Pago. Después cierra la alerta con una nota.",
      ],
    };
  }
  if (alert.reason === "suscripcion_suprimida") {
    return {
      title: "Se cobró una suscripción cuyos datos ya se borraron",
      subject: `⛔ Cobro en la suscripción ${alert.subscriptionId}, sin datos del cliente`,
      paragraphs: [
        `Mercado Pago cobró${amount} de la suscripción ${subscription}, pero los datos del cliente ya se suprimieron y no hay a quién entregarle.`,
        "Devuelve el pago en Mercado Pago y cierra la alerta en el panel con una nota.",
      ],
    };
  }
  return {
    title: "Se cobró una suscripción por un monto que no coincide",
    subject: `⛔ Cobro con otro monto en la suscripción ${alert.subscriptionId}`,
    paragraphs: [
      `Mercado Pago aprobó un cobro${amount} de la suscripción ${subscription}, y no es el valor que el cliente aceptó. La tienda no creó el pedido.`,
      "Compara el cobro en Mercado Pago con la suscripción en el panel. Según el caso, despacha el pedido a mano o devuelve el pago, y cierra la alerta con una nota.",
    ],
  };
};

/** Qué pasó y qué hacer, sin tecnicismos: lo lee quien atiende la tienda. */
const content = (alert: CriticalAlert) => {
  const order = `<strong>${escape(alert.orderId ?? "sin identificar")}</strong>`;
  const payment = `<strong>${escape(alert.ref)}</strong>`;
  const subscription = `<strong>${escape(alert.subscriptionId ?? "sin identificar")}</strong>`;
  const amount =
    alert.amount === null
      ? ""
      : ` por <strong>${formatCop(alert.amount)}</strong>`;

  if (alert.kind === "pago_sin_reflejar") {
    return {
      title: "Hay un pago aprobado que no llegó al pedido",
      subject: `⛔ Pago aprobado sin reflejar en el pedido ${alert.orderId}`,
      paragraphs: [
        `Mercado Pago aprobó el pago ${payment}${amount} del pedido ${order}, pero el pedido sigue sin marcarse como pagado.`,
        "Lo más probable es que el monto no coincida con el total. Compara el pago en Mercado Pago con el pedido en el panel antes de despacharlo o de cancelarlo.",
      ],
    };
  }
  if (alert.kind === "pago_sin_orden") {
    return {
      title: "Llegó un pago para un pedido que no tenía enlace",
      subject: `⛔ Pago inesperado en el pedido ${alert.orderId}`,
      paragraphs: [
        `Mercado Pago aprobó el pago ${payment}${amount} para el pedido ${order}, que no tiene una orden de pago abierta.`,
        "La tienda no lo aplicó. Revísalo en Mercado Pago y, si no corresponde, devuélvelo. Después cierra la alerta en el panel con una nota.",
      ],
    };
  }
  if (alert.kind === "cambio_en_pedido_cerrado") {
    return {
      title: "Cambió el pago de un pedido que ya estaba pagado",
      subject: `⛔ El pago del pedido ${alert.orderId} dejó de estar aprobado`,
      paragraphs: [
        `El pago que confirmó el pedido ${order} ya no aparece como aprobado en Mercado Pago. Puede ser un contracargo o un reclamo.`,
        "Si el pedido no ha salido, detenlo. El estado del pedido no cambió solo: revísalo en Mercado Pago y cierra la alerta en el panel con una nota.",
      ],
    };
  }
  if (alert.kind === "cobro_sin_pedido") {
    return {
      title: "Se cobró una suscripción y no se creó su pedido",
      subject: `⛔ Cobro sin pedido en la suscripción ${alert.subscriptionId}`,
      paragraphs: [
        `Mercado Pago aprobó un cobro mensual${amount} de la suscripción ${subscription}, pero la tienda no ha podido crear el pedido.`,
        "La tienda lo sigue intentando cada 15 minutos. Si esta alerta sigue abierta en unas horas, hay que revisar el Worker en Cloudflare: el cliente ya pagó su café.",
      ],
    };
  }
  if (alert.kind === "cobro_suscripcion") {
    return subscriptionCharge(alert, subscription, amount);
  }
  return {
    title: "La revisión automática de pagos está detenida",
    subject: "⛔ La revisión automática de pagos está detenida",
    paragraphs: [
      `La tienda revisa los pagos de Mercado Pago cada 15 minutos, y la última revisión fue ${alert.since ? `el <strong>${escape(timeInColombia(alert.since))}</strong>` : "hace más de 45 minutos"}.`,
      "Mientras tanto, los pagos se confirman solo por el aviso de Mercado Pago o cuando el comprador vuelve a la tienda, y los pedidos sin pagar no se cancelan. Hay que mirar el Worker en Cloudflare.",
    ],
  };
};

export const criticalAlertSubject = (alert: CriticalAlert) =>
  content(alert).subject;

/** Correo de una alerta crítica: sale una vez por incidencia, al abrirse. */
export const criticalAlertHtml = (alert: CriticalAlert) => {
  const { title, paragraphs } = content(alert);
  return `<!doctype html>
<html lang="es">
<body style="margin:0;padding:24px 12px;background:#fff6e6;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif">
  <table role="presentation" cellpadding="0" cellspacing="0" style="max-width:560px;margin:0 auto;background:#fffdf7;border:1px solid ${RULE};border-left:3px solid ${BLOCK};border-radius:10px">
    <tr>
      <td style="padding:24px 28px">
        <div style="color:${MUTED};font-size:11px;letter-spacing:1.5px;text-transform:uppercase;font-weight:700">Flormorado Café · Alerta de pagos</div>
        <h1 style="margin:8px 0 12px;color:${PLUM};font-size:21px;line-height:1.3">${title}</h1>
        ${paragraphs
          .map(
            (html) =>
              `<p style="margin:0 0 12px;color:${INK};font-size:15px;line-height:1.5">${html}</p>`,
          )
          .join("")}
        <p style="margin:0;color:${MUTED};font-size:13px;line-height:1.5">
          Este aviso sale una sola vez. La alerta queda en el panel hasta que se resuelva.
        </p>
      </td>
    </tr>
  </table>
</body>
</html>`;
};
