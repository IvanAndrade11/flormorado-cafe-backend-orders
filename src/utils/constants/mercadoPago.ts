// Estados de Checkout Pro vía Orders API. La orden tiene el suyo y cada pago
// dentro de ella también; se guardan como texto, así que un estado nuevo de
// Mercado Pago no rompe nada: solo no cuenta como pagado ni como en curso.

/** La orden quedó pagada (`status_detail`: `accredited` o `partially_refunded`). */
export const MP_ORDER_PAID: readonly string[] = ["processed"];

/** Hay un pago en curso: PSE esperando al banco, revisión manual, 3DS… */
export const MP_ORDER_IN_PROGRESS: readonly string[] = [
  "action_required",
  "processing",
];

/**
 * La orden todavía acepta pagos y se puede cerrar. Ojo: `created` no quiere
 * decir que nadie haya pagado, porque un pago aprobado puede no llegarle nunca.
 */
export const MP_ORDER_OPEN: readonly string[] = ["created", "action_required"];

/** La orden ya no acepta pagos. */
export const MP_ORDER_CLOSED: readonly string[] = [
  "canceled",
  "cancelled",
  "expired",
  "refunded",
];

/** Un pago aprobado, aunque después se haya reembolsado en parte. */
export const MP_PAYMENT_PAID: readonly string[] = ["processed", "approved"];

/** Si un pago de la orden quedó aprobado, por su estado o su detalle. */
export const isPaidMpPayment = (
  status: string,
  detail: string | null | undefined,
) => MP_PAYMENT_PAID.includes(status) || detail === "accredited";

/**
 * Un pago reembolsado del todo. Sigue siendo un pago que se cobró: cuenta para
 * lo reembolsado, no como un pago aplicado que cambió.
 */
export const MP_PAYMENT_REFUNDED: readonly string[] = ["refunded"];

/** Un pago que todavía puede terminar aprobado. */
export const MP_PAYMENT_IN_PROGRESS: readonly string[] = [
  "action_required",
  "processing",
  "pending",
  "in_process",
  "authorized",
];

/**
 * Lista para un `IN (…)` de SQL. Solo para estas constantes: nunca para un
 * valor que venga de fuera.
 */
export const sqlList = (values: readonly string[]) =>
  values.map((value) => `'${value}'`).join(", ");
