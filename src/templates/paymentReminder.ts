import { formatCop } from "@/utils/constants";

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

const deadline = (date: Date) =>
  new Intl.DateTimeFormat("es-CO", {
    weekday: "long",
    day: "numeric",
    month: "long",
    hour: "numeric",
    minute: "2-digit",
    timeZone: "America/Bogota",
  }).format(date);

export interface PaymentReminder {
  orderId: string;
  name: string;
  items: { name: string; quantity: number }[];
  total: number;
  payUntil: Date;
  /** La página de la tienda, no la de Mercado Pago: comprueba el pago antes de ofrecerlo. */
  payUrl: string;
}

export const paymentReminderSubject = (orderId: string) =>
  `Falta el pago de tu pedido ${orderId} — Flormorado Café`;

export const paymentReminderHtml = ({
  orderId,
  name,
  items,
  total,
  payUntil,
  payUrl,
}: PaymentReminder) => `<!doctype html>
<html lang="es">
<body style="margin:0;padding:24px 12px;background:#fff6e6;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif">
  <table role="presentation" cellpadding="0" cellspacing="0" style="max-width:560px;margin:0 auto;background:#fffdf7;border:1px solid ${RULE};border-radius:10px">
    <tr>
      <td style="padding:28px 28px 20px;border-bottom:3px solid ${PLUM}">
        <div style="color:${MUTED};font-size:11px;letter-spacing:1.5px;text-transform:uppercase;font-weight:700">Flormorado Café</div>
        <h1 style="margin:8px 0 6px;color:${PLUM};font-size:24px;line-height:1.2">${escape(name)}, tu pedido está guardado</h1>
        <p style="margin:0;color:${MUTED};font-size:15px;line-height:1.5">
          Todavía no nos aparece el pago del pedido <strong style="color:${INK}">${orderId}</strong>. Lo preparamos apenas se apruebe.
        </p>
      </td>
    </tr>

    <tr>
      <td style="padding:22px 28px 0;color:${INK};font-size:15px;line-height:1.6">
        ${items.map((item) => `${item.quantity} &times; ${escape(item.name)}`).join("<br>")}
        <p style="margin:12px 0 0">Total con envío: <strong style="color:${PLUM}">${formatCop(total)}</strong></p>
      </td>
    </tr>

    <tr>
      <td style="padding:22px 28px 28px">
        <a href="${escape(payUrl)}" style="display:inline-block;background:${PLUM};color:#ffffff;text-decoration:none;font-size:16px;font-weight:700;padding:13px 26px;border-radius:8px">Completar el pago</a>
        <p style="margin:16px 0 0;color:${INK};font-size:15px;line-height:1.5">
          Tienes hasta el <strong>${deadline(payUntil)}</strong>. Si ya no lo quieres, no tienes que hacer nada: se cancela solo.
        </p>
      </td>
    </tr>

    <tr>
      <td style="padding:0 28px 28px;border-top:1px solid ${RULE}">
        <p style="margin:16px 0 0;color:${MUTED};font-size:13px;line-height:1.5">
          ¿Ya pagaste? No pagues otra vez: la confirmación te llega a este correo cuando el pago se apruebe.
          Si algo no te funcionó, respóndenos mencionando el número <strong>${orderId}</strong>.
        </p>
      </td>
    </tr>
  </table>
</body>
</html>`;
