// Mismos estilos en línea que `accountVerificationCode.ts`: Gmail y Outlook
// descartan <style>.
const PLUM = "#6d2649";
const MUTED = "#8a7566";
const RULE = "#e8e0d0";

const CONTACT_URL = "https://flormoradocafe.com/contacto";

// El esquema admite cualquier carácter antes de la arroba.
const escape = (value: string) =>
  value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

/**
 * "an***@dominio.com": basta para que el dueño reconozca si fue él, sin
 * dejar el correo nuevo completo en un buzón que quizá ya no controla.
 */
export const maskEmail = (email: string) => {
  const [local, domain] = email.split("@");
  return `${local.slice(0, 2)}***@${domain}`;
};

export const emailChangedSubject = () =>
  "El correo de tu cuenta de Flormorado Café cambió";

// Lo recibe el correo anterior: si el cambio no lo hizo su dueño, este aviso
// es lo único que le cuenta que alguien entró a su cuenta.
export const emailChangedHtml = (newEmail: string) => `<!doctype html>
<html lang="es">
<body style="margin:0;padding:24px 12px;background:#fff6e6;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif">
  <table role="presentation" cellpadding="0" cellspacing="0" style="max-width:460px;margin:0 auto;background:#fffdf7;border:1px solid ${RULE};border-radius:10px">
    <tr>
      <td style="padding:28px 28px 20px;border-bottom:3px solid ${PLUM}">
        <div style="color:${MUTED};font-size:11px;letter-spacing:1.5px;text-transform:uppercase;font-weight:700">Flormorado Café</div>
        <h1 style="margin:8px 0 6px;color:${PLUM};font-size:22px;line-height:1.2">Tu cuenta tiene un correo nuevo</h1>
        <p style="margin:0;color:${MUTED};font-size:15px">Desde ahora entras a tu cuenta con <strong>${escape(maskEmail(newEmail))}</strong>, y este correo ya no sirve para hacerlo.</p>
      </td>
    </tr>
    <tr>
      <td style="padding:20px 28px 28px">
        <p style="margin:0;color:${MUTED};font-size:13px;line-height:1.5">
          Si no hiciste este cambio, escríbenos desde <a href="${CONTACT_URL}" style="color:${PLUM}">Contacto</a> para recuperar tu cuenta.
        </p>
      </td>
    </tr>
  </table>
</body>
</html>`;
