/**
 * Un monto de Mercado Pago convertido a pesos enteros, o por qué no se pudo.
 *
 *   · `ausente`: el campo no vino. Quien lo lee decide: un `refunded_amount`
 *     que falta conserva lo guardado, nunca lo vuelve cero.
 *   · `invalido`: no es un número decimal sin signo.
 *   · `centavos`: trae centavos distintos de cero. No se redondea: un cobro en
 *     COP con centavos no debería existir, así que es algo para mirar.
 */
export type PesosResult =
  | { ok: true; value: number }
  | { ok: false; reason: "ausente" | "invalido" | "centavos" };

// Hasta 15 dígitos enteros: muy por debajo de 2^53, así que `Number` del
// texto entero es exacto.
const DECIMAL = /^(\d{1,15})(?:\.(\d{1,2}))?$/;

/**
 * Lee un monto desde su texto, sin pasar por un número con decimales: Orders
 * los manda como texto (`"45000"`, `"45000.00"`). Si llegara un número, se lee
 * desde su forma de texto, que en JavaScript es exacta para un entero.
 */
export const parsePesos = (value: unknown): PesosResult => {
  if (value === undefined || value === null || value === "") {
    return { ok: false, reason: "ausente" };
  }
  if (typeof value !== "string" && typeof value !== "number") {
    return { ok: false, reason: "invalido" };
  }

  const match = DECIMAL.exec(String(value).trim());
  if (!match) return { ok: false, reason: "invalido" };
  if (match[2] && /[1-9]/.test(match[2])) {
    return { ok: false, reason: "centavos" };
  }

  return { ok: true, value: Number(match[1]) };
};
