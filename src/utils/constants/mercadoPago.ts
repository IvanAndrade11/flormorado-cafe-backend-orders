// Estados de Checkout Pro vía Orders API. La orden tiene el suyo y cada pago
// dentro de ella también; se guardan como texto, así que un estado nuevo de
// Mercado Pago no rompe nada: solo no cuenta como pagado ni como en curso.

/** La orden quedó pagada (`status_detail`: `accredited` o `partially_refunded`). */
export const MP_ORDER_PAID: readonly string[] = ["processed"];

const IN_PROGRESS: readonly string[] = ["action_required", "processing"];

/**
 * Detalle de `action_required` tras un pago rechazado: la orden espera otro
 * intento. No hay un pago que pueda aprobarse, así que no cuenta como en curso.
 */
const WAITING_RETRY = "waiting_retry";

/** Hay un pago en curso: PSE esperando al banco, revisión manual, 3DS… */
export const isMpOrderInProgress = (
  status: string | null,
  detail: string | null | undefined,
) =>
  status !== null && IN_PROGRESS.includes(status) && detail !== WAITING_RETRY;

/** La orden dice que su último pago no se aprobó. */
export const isMpOrderRejected = (
  status: string | null,
  detail: string | null | undefined,
) =>
  status === "failed" ||
  (status === "action_required" && detail === WAITING_RETRY);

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

/** Un pago que todavía puede terminar aprobado, con los nombres de las dos APIs. */
export const isMpPaymentInProgress = (
  status: string,
  detail: string | null | undefined,
) =>
  isMpOrderInProgress(status, detail) ||
  ["pending", "in_process", "authorized"].includes(status);

/**
 * La página de la tienda que consulta el pago de un pedido y ofrece pagarlo. La
 * llave es la credencial: con ella basta, sin cuenta ni sesión.
 */
export const paymentPageUrl = (
  storeBaseUrl: string,
  orderId: string,
  key: string,
) =>
  `${storeBaseUrl}/checkout/pago?${new URLSearchParams({ pedido: orderId, llave: key })}`;

/**
 * Lista para un `IN (…)` de SQL. Solo para estas constantes: nunca para un
 * valor que venga de fuera.
 */
export const sqlList = (values: readonly string[]) =>
  values.map((value) => `'${value}'`).join(", ");
