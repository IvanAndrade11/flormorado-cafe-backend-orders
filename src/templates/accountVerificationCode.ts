// Mismos colores que `orderConfirmation.ts`, en línea y sin hoja de estilos
// externa: Gmail y Outlook descartan <style>.
const PLUM = "#6d2649";
const MUTED = "#8a7566";
const RULE = "#e8e0d0";

export type CodePurpose = "ingreso" | "cambio_correo";

// El mismo correo sirve para entrar y para confirmar un correo nuevo; solo
// cambia lo que se le dice al cliente sobre para qué es el código.
const COPY: Record<
  CodePurpose,
  { subject: string; title: string; intro: string; footer: string }
> = {
  ingreso: {
    subject: "Tu código de Flormorado Café",
    title: "Tu código de acceso",
    intro: "Úsalo para entrar a tu cuenta. Vence en 10 minutos.",
    footer:
      "Si no pediste este código, ignora este correo — nadie puede entrar a tu cuenta sin él.",
  },
  cambio_correo: {
    subject: "Confirma tu nuevo correo en Flormorado Café",
    title: "Confirma tu nuevo correo",
    intro:
      "Úsalo para que este sea el correo de tu cuenta. Vence en 10 minutos.",
    footer:
      "Si no pediste este cambio, ignora este correo — tu dirección no quedará ligada a ninguna cuenta.",
  },
};

export const verificationCodeSubject = (purpose: CodePurpose = "ingreso") =>
  COPY[purpose].subject;

export const verificationCodeHtml = (
  code: string,
  purpose: CodePurpose = "ingreso",
) => `<!doctype html>
<html lang="es">
<body style="margin:0;padding:24px 12px;background:#fff6e6;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif">
  <table role="presentation" cellpadding="0" cellspacing="0" style="max-width:460px;margin:0 auto;background:#fffdf7;border:1px solid ${RULE};border-radius:10px">
    <tr>
      <td style="padding:28px 28px 20px;border-bottom:3px solid ${PLUM}">
        <div style="color:${MUTED};font-size:11px;letter-spacing:1.5px;text-transform:uppercase;font-weight:700">Flormorado Café</div>
        <h1 style="margin:8px 0 6px;color:${PLUM};font-size:22px;line-height:1.2">${COPY[purpose].title}</h1>
        <p style="margin:0;color:${MUTED};font-size:15px">${COPY[purpose].intro}</p>
      </td>
    </tr>
    <tr>
      <td style="padding:28px;text-align:center">
        <div style="display:inline-block;background:#f1dee7;border-radius:8px;padding:16px 28px;font-size:34px;font-weight:700;letter-spacing:8px;color:${PLUM}">
          ${code}
        </div>
      </td>
    </tr>
    <tr>
      <td style="padding:0 28px 28px;border-top:1px solid ${RULE}">
        <p style="margin:16px 0 0;color:${MUTED};font-size:13px;line-height:1.5">
          ${COPY[purpose].footer}
        </p>
      </td>
    </tr>
  </table>
</body>
</html>`;
