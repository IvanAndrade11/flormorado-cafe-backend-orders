// Plazo de entrega prometido. El artículo 50 de la Ley 1480 obliga a
// informarlo antes de cerrar la compra, y el correo de confirmación hace de
// acuse de recibo, así que tiene que decirlo también. Si no se informara, la
// ley impone 30 días calendario. Debe coincidir con DELIVERY_WINDOW del
// frontend (src/utils/constants/common/legal.ts) y con los términos y
// condiciones publicados: incumplirlo deja al cliente terminar el contrato y
// exigir la devolución en 15 días calendario.
export const DELIVERY_WINDOW = "2 a 5 días hábiles";

// Debe coincidir con BOGOTA_NEARBY_CITIES del frontend: el negocio entrega en
// moto, así que el alcance es Bogotá y municipios aledaños.
export const CITY_LABELS = {
  bogota: "Bogotá D.C.",
  soacha: "Soacha",
  chia: "Chía",
  cota: "Cota",
  cajica: "Cajicá",
  "la-calera": "La Calera",
  mosquera: "Mosquera",
  funza: "Funza",
} as const;

export const DELIVERY_CITIES = Object.keys(CITY_LABELS) as [
  keyof typeof CITY_LABELS,
  ...(keyof typeof CITY_LABELS)[],
];

export const PAYMENT_LABELS = {
  cash_on_delivery: "Pago contraentrega",
  bre_b: "Llave BRE-B",
  mercado_pago: "Tarjeta, PSE o Bancolombia (Mercado Pago)",
} as const;

export const DOCUMENT_TYPES = ["CC", "CE", "NIT", "PA"] as const;

export const PAYMENT_METHODS = [
  "cash_on_delivery",
  "bre_b",
  "mercado_pago",
] as const;

export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

// En contraentrega el pago ocurre al entregar, así que 'pago_confirmado' no
// aplica: solo tiene sentido cuando hay un pago que verificar, sea una
// transferencia BRE-B o un cobro de Mercado Pago.
export const ORDER_FLOW = {
  cash_on_delivery: ["nuevo", "en_preparacion", "por_entregar", "entregado"],
  bre_b: [
    "nuevo",
    "pago_confirmado",
    "en_preparacion",
    "por_entregar",
    "entregado",
  ],
  mercado_pago: [
    "nuevo",
    "pago_confirmado",
    "en_preparacion",
    "por_entregar",
    "entregado",
  ],
} as const;

export const CANCELLED = "cancelado" as const;

// Quién cambió el estado, para el historial (`migrations/0014`): el negocio
// desde el panel, la pasarela (webhook o regreso del comprador), el cron, o
// el cliente.
export const ORDER_ACTORS = ["negocio", "pasarela", "cron", "cliente"] as const;

export type OrderActor = (typeof ORDER_ACTORS)[number];

// `email_status` de un pedido de Mercado Pago sin pagar: la confirmación sale
// cuando se aprueba el pago, y hasta entonces no hay correo que alertar.
export const EMAIL_AWAITING_PAYMENT = "espera_pago";

// Reembolsos de Mercado Pago (`migrations/0014`). Se hacen a mano en el panel
// de Mercado Pago; aquí queda su rastro, por pago y no por pedido, porque un
// pedido puede tener más de un pago aprobado. Es aparte del estado del pedido:
// ese dice qué pasa con el café, y este qué pasa con el dinero.
//
// Lo que confirma Mercado Pago (`refund_status`) y la situación comercial
// (`refund_case`) van por separado: «el negocio dice que reembolsó» no es lo
// mismo que «Mercado Pago lo confirma». Los dos se derivan de los movimientos
// (`refund_movements`) y de lo reembolsado acumulado; nadie los escribe a mano.

/** Lo que Mercado Pago confirma frente a lo adeudado. */
export const REFUND_STATUSES = [
  "pendiente",
  "parcial",
  "realizado",
  // Para cuando los reembolsos se pidan por la API de Mercado Pago.
  "solicitado",
] as const;

export type RefundStatus = (typeof REFUND_STATUSES)[number];

/** La situación comercial del reembolso, a partir del saldo. */
export const REFUND_CASES = [
  "abierto",
  "por_verificar",
  "resuelto",
  "excedido",
] as const;

export type RefundCase = (typeof REFUND_CASES)[number];

export const REFUND_REASONS = [
  "pedido_cancelado",
  "pago_duplicado",
  "solicitud_cliente",
] as const;

export type RefundReason = (typeof REFUND_REASONS)[number];

export const REFUND_MOVEMENT_KINDS = [
  "adeudado",
  "devuelto_fuera",
  "condonado",
  "declarado_mp",
  "intento_fallido",
] as const;

export type RefundMovementKind = (typeof REFUND_MOVEMENT_KINDS)[number];

export const ORDER_STATUSES = [
  "nuevo",
  "pago_confirmado",
  "en_preparacion",
  "por_entregar",
  "entregado",
  "cancelado",
] as const;

/**
 * Próximos estados válidos desde el estado y método de pago actuales. El
 * panel solo debería ofrecer estos como opción, pero quien de verdad lo exige
 * es `updateOrderStatus` en el backend — nunca confiar en lo que mande el
 * panel, igual que nunca se confía en el total que manda el navegador.
 */
export const nextStatuses = (
  paymentMethod: PaymentMethod,
  current: string,
): string[] => {
  if (current === CANCELLED) return [];

  // El pago con Mercado Pago lo confirma solo la pasarela: el panel no puede
  // dar por pagado un pedido que Mercado Pago no ha aprobado.
  if (paymentMethod === "mercado_pago" && current === "nuevo") {
    return [CANCELLED];
  }

  const flow: readonly string[] = ORDER_FLOW[paymentMethod];
  const index = flow.indexOf(current);
  if (index === -1) return [CANCELLED];

  const forward = index < flow.length - 1 ? [flow[index + 1]] : [];
  return [...forward, CANCELLED];
};
