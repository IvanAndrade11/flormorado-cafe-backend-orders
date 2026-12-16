import { z } from "zod";

// Mismo patrón de correo que `schemas/order.ts`, para no rechazar un dato que
// el resto del backend ya acepta. Va en minúscula porque `accounts.email` es
// único y se compara exacto: "Ana@X.com" y "ana@x.com" son la misma cuenta.
const email = z
  .string()
  .trim()
  .min(5)
  .max(100)
  .regex(/^.+@.+\.[a-zA-Z]{2,}$/, "correo electrónico inválido")
  .transform((value) => value.toLowerCase());

const code = z.string().regex(/^[0-9]{6}$/, "código de 6 dígitos");

// También lo usa `/account/register`, que quedó como alias para la tienda
// anterior: Zod descarta el `phone` que todavía manda.
export const loginRequestSchema = z.object({ email });
export type LoginRequest = z.infer<typeof loginRequestSchema>;

export const verifyRequestSchema = z.object({ email, code });
export type VerifyRequest = z.infer<typeof verifyRequestSchema>;

export const emailChangeRequestSchema = z.object({ email });
export type EmailChangeRequest = z.infer<typeof emailChangeRequestSchema>;

export const emailChangeVerifySchema = z.object({ code });
export type EmailChangeVerify = z.infer<typeof emailChangeVerifySchema>;
