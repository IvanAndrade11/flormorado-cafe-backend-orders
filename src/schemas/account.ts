import { z } from "zod";

// Mismo patrón de celular y correo que `schemas/order.ts`, para no rechazar
// un dato que el resto del backend ya acepta.
const phone = z
  .string()
  .regex(/^3[0-9]{9}$/, "celular colombiano de 10 dígitos, ej: 3001234567");

// El índice único parcial de la 0011 compara el valor exacto de `email`, así
// que normalizarlo aquí evita que "Ana@X.com" y "ana@x.com" se traten como
// cuentas distintas en el resto del backend.
const email = z
  .string()
  .trim()
  .min(5)
  .max(30)
  .regex(/^.+@.+\.[a-zA-Z]{2,}$/, "correo electrónico inválido")
  .transform((value) => value.toLowerCase());

export const registerRequestSchema = z.object({ phone, email });
export type RegisterRequest = z.infer<typeof registerRequestSchema>;

export const loginRequestSchema = z.object({ email });
export type LoginRequest = z.infer<typeof loginRequestSchema>;

export const verifyRequestSchema = z.object({
  email,
  code: z.string().regex(/^[0-9]{6}$/, "código de 6 dígitos"),
});
export type VerifyRequest = z.infer<typeof verifyRequestSchema>;
