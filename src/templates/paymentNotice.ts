import { formatCop, type RefundReason } from "@/utils/constants";

// Mismos colores y estilos en línea que los demás correos: Gmail y Outlook
// descartan <style>.
const PLUM = "#6d2649";
const INK = "#3b2314";
const MUTED = "#8a7566";
const RULE = "#e8e0d0";
const WARN = "#b5562a";

const escape = (value: string) =>
  value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

/** Los avisos al negocio sobre el dinero de un pedido de Mercado Pago. */
export type PaymentNoticeKind =
  "reembolso_pendiente" | "recordatorio_reembolso" | "pago_atascado";

export interface PaymentNotice {
  kind: PaymentNoticeKind;
  orderId: string;
  customer: string;
  phone: string;
  amount: number;
  paymentId: string;
  methodType: string | null;
  methodId: string | null;
  reason: RefundReason | null;
}

/** El medio con que se pagó, como lo reconoce el negocio. */
export const paymentMethodLabel = (
  type: string | null,
  id: string | null,
): string => {
  if (id === "pse") return "PSE";
  // Mercado Pago ofrece otras transferencias en Colombia («Transferencia con
  // Bancolombia»): van con su id para no hacerlas pasar por PSE.
  if (type === "bank_transfer")
    return `transferencia bancaria (${id ?? "sin id"})`;
  if (type === "credit_card") return "tarjeta de crédito";
  if (type === "debit_card") return "tarjeta débito";
  if (type === "prepaid_card") return "tarjeta prepago";
  return type ?? "medio sin identificar";
};

export const paymentNoticeSubject = (notice: PaymentNotice) => {
  if (notice.kind === "pago_atascado") {
    return `⚠ Pago en proceso hace más de 48 horas — pedido ${notice.orderId}`;
  }
  if (notice.kind === "recordatorio_reembolso") {
    return `Recordatorio: reembolso pendiente del pedido ${notice.orderId}`;
  }
  return notice.reason === "pago_duplicado"
    ? `⚠ Cobro doble en el pedido ${notice.orderId} — hay que reembolsar`
    : `⚠ Pago recibido en el pedido cancelado ${notice.orderId} — hay que reembolsar`;
};

const paragraph = (html: string) =>
  `<p style="margin:0 0 12px;color:${INK};font-size:15px;line-height:1.5">${html}</p>`;

const body = (notice: PaymentNotice) => {
  const order = `<strong>${escape(notice.orderId)}</strong>`;
  const payment = `<strong>${escape(notice.paymentId)}</strong>`;
  const amount = `<strong>${formatCop(notice.amount)}</strong>`;
  const method = escape(paymentMethodLabel(notice.methodType, notice.methodId));
  const contact = `${escape(notice.customer)} (${escape(notice.phone)})`;

  if (notice.kind === "pago_atascado") {
    return {
      title: "Un pago lleva más de 48 horas en proceso",
      html:
        paragraph(
          `El pago ${payment} del pedido ${order} (${amount} con ${method}) sigue en proceso en Mercado Pago.`,
        ) +
        paragraph(
          `El pedido no se cancela solo mientras el pago esté en curso. Revísalo en el panel de Mercado Pago y, si hace falta, habla con ${contact}.`,
        ),
    };
  }

  if (notice.kind === "recordatorio_reembolso") {
    return {
      title: "Hay un reembolso pendiente desde hace más de 3 días",
      html:
        paragraph(
          `Del pago ${payment} del pedido ${order}, con ${method}, faltan ${amount} por reembolsar.`,
        ) +
        paragraph(
          `Si ya lo reembolsaste en Mercado Pago, quedará como realizado cuando Mercado Pago lo confirme. Si lo devolviste por otro medio o acordaste con ${contact} no devolverlo, regístralo en el pedido desde el panel para cerrarlo.`,
        ),
    };
  }

  if (notice.reason === "pago_duplicado") {
    return {
      title: "Entró un cobro doble",
      html:
        paragraph(
          `El pedido ${order} ya estaba pagado y Mercado Pago aprobó otro pago: ${payment}, por ${amount} con ${method}.`,
        ) +
        paragraph(
          `Reembolsa ese pago desde el panel de Mercado Pago y avísale a ${contact}. En el panel de la tienda quedó marcado como reembolso pendiente.`,
        ),
    };
  }

  return {
    title: "Entró un pago en un pedido cancelado",
    html:
      paragraph(
        `Mercado Pago aprobó ${amount} con ${method} para el pedido ${order}, que ya estaba cancelado.`,
      ) +
      paragraph(
        `Reembolsa el pago ${payment} desde el panel de Mercado Pago y avísale a ${contact}. En el panel de la tienda quedó marcado como reembolso pendiente.`,
      ),
  };
};

/**
 * Aviso al negocio sobre dinero que necesita una persona: un cobro que hay que
 * devolver, un reembolso que no se ha hecho o un pago atascado. Ninguno de
 * estos sale en el resumen, así que se avisa por correo una sola vez.
 */
export const paymentNoticeHtml = (notice: PaymentNotice) => {
  const { title, html } = body(notice);
  return `<!doctype html>
<html lang="es">
<body style="margin:0;padding:24px 12px;background:#fff6e6;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif">
  <table role="presentation" cellpadding="0" cellspacing="0" style="max-width:560px;margin:0 auto;background:#fffdf7;border:1px solid ${RULE};border-left:3px solid ${WARN};border-radius:10px">
    <tr>
      <td style="padding:24px 28px">
        <div style="color:${MUTED};font-size:11px;letter-spacing:1.5px;text-transform:uppercase;font-weight:700">Flormorado Café · Mercado Pago</div>
        <h1 style="margin:8px 0 12px;color:${PLUM};font-size:21px;line-height:1.3">${title}</h1>
        ${html}
        <p style="margin:0;color:${MUTED};font-size:13px;line-height:1.5">
          El detalle del pago y su reembolso está en el panel, en el pedido.
        </p>
      </td>
    </tr>
  </table>
</body>
</html>`;
};
