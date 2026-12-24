import { computeTotals, type Totals } from "./pricing";

// Lo que promete la suscripción (`FMC-0049`). Son términos publicados: el
// descuento y las bolsas tienen que coincidir con los de la tienda
// (`src/utils/constants/store/subscriptions.ts`) y con los términos y
// condiciones. Cambiarlos solo afecta a las suscripciones nuevas, porque cada
// una guarda su precio.
export const SUBSCRIPTION_DISCOUNT_PERCENT = 10;
export const SUBSCRIPTION_BAGS = [1, 2] as const;
export const SUBSCRIPTION_GIFT = "un regalo de bienvenida";

/** Cuánto se espera a que el cliente autorice el cobro en Mercado Pago. */
export const SUBSCRIPTION_PENDING_MS = 48 * 60 * 60 * 1000;

// Ningún cliente real llega a esto; evita que una cuenta llene de
// autorizaciones la de Mercado Pago.
export const MAX_OPEN_SUBSCRIPTIONS = 5;

export const SUBSCRIPTION_STATUSES = [
  "pendiente",
  "activa",
  "pausada",
  "cancelada",
] as const;

export type SubscriptionStatus = (typeof SUBSCRIPTION_STATUSES)[number];

/** Las que Mercado Pago cobra o puede llegar a cobrar. */
export const OPEN_SUBSCRIPTION: readonly SubscriptionStatus[] = [
  "pendiente",
  "activa",
  "pausada",
];

export type SubscriptionCanceller =
  "cliente" | "negocio" | "pasarela" | "sin_completar";

export type SubscriptionEventKind =
  "activada" | "pausada" | "reanudada" | "cancelada" | "actualizada";

/** Los estados de Mercado Pago (`preapproval`) con los nombres de aquí. */
export const SUBSCRIPTION_FROM_MP: Readonly<
  Record<string, SubscriptionStatus | undefined>
> = {
  pending: "pendiente",
  authorized: "activa",
  paused: "pausada",
  cancelled: "cancelada",
  canceled: "cancelada",
};

/** Por qué un cobro aprobado necesita que una persona lo mire. */
export type ChargeIssue =
  "monto_no_coincide" | "suscripcion_suprimida" | "suscripcion_cancelada";

export interface SubscriptionPrice extends Totals {
  /** El precio del catálogo, sin descuento. */
  listPrice: number;
  unitPrice: number;
}

/**
 * Lo que se cobra cada mes: el precio con descuento, por las bolsas, más el
 * envío con la misma regla de una compra suelta. La tienda hace la misma cuenta
 * antes de que el cliente acepte.
 */
export const priceSubscription = (args: {
  listPrice: number;
  shippingPrice: number;
  bags: number;
}): SubscriptionPrice => {
  const unitPrice = Math.round(
    (args.listPrice * (100 - SUBSCRIPTION_DISCOUNT_PERCENT)) / 100,
  );
  const totals = computeTotals([
    {
      productId: "",
      name: null,
      brand: null,
      size: null,
      grinding: "",
      quantity: args.bags,
      unitPrice,
      shippingPrice: args.shippingPrice,
    },
  ]);
  return { listPrice: args.listPrice, unitPrice, ...totals };
};

/** La página de la tienda donde el cliente ve y cambia sus suscripciones. */
export const subscriptionsPageUrl = (storeBaseUrl: string, id?: string) =>
  `${storeBaseUrl}/cuenta/suscripciones${id ? `?${new URLSearchParams({ suscripcion: id })}` : ""}`;
