import { z } from "zod";

import {
  DELIVERY_CITIES,
  DOCUMENT_TYPES,
  PAYMENT_METHODS,
} from "@/utils/constants";

// Las reglas replican las de CONTACT/DELIVERY/PAYMENT_FORM_FIELDS del frontend.
// Si el backend fuera más estricto rechazaría pedidos que el checkout dio por
// válidos, y el cliente vería un error sin poder corregirlo.

// Los comparte la suscripción (`schemas/subscription.ts`).
export const contactFields = {
  name: z.string().trim().min(3).max(20),
  surname: z.string().trim().min(3).max(20),
  // Mismo patrón que el frontend, no el validador de email de Zod: uno más
  // estricto rechazaría correos que el checkout ya aceptó. Tope de 100 como en
  // contacto: 30 cortaba correos corporativos con dominio de país (FMC-0053).
  email: z
    .string()
    .trim()
    .min(5)
    .max(100)
    .regex(/^.+@.+\.[a-zA-Z]{2,}$/, "correo electrónico inválido"),
  phone: z
    .string()
    .regex(/^3[0-9]{9}$/, "celular colombiano de 10 dígitos, ej: 3001234567"),
};

const contact = z.object({
  ...contactFields,
  whatsappOptIn: z.boolean().default(false),
  // Qué versión del texto de la casilla de novedades vio el cliente: es la
  // prueba de lo que aceptó. Opcional porque el backend se despliega solo al
  // mezclar y el frontend a mano; un checkout anterior no la envía y no puede
  // quedar rechazando pedidos mientras se actualiza.
  marketingConsentVersion: z.string().trim().min(1).max(40).optional(),
  // Qué versión de la política de tratamiento de datos estaba publicada cuando
  // el cliente hizo el pedido. La aceptación es implícita —el Decreto 1377
  // (art. 7) admite la conducta inequívoca de pulsar «Realizar pedido» con el
  // aviso a la vista—, así que esto es lo único que queda como prueba de qué
  // se le informó. Opcional por la misma razón que la línea de arriba.
  privacyPolicyVersion: z.string().trim().min(1).max(40).optional(),
  // Y qué versión de los términos y condiciones regía al comprar. Es otra
  // norma —Estatuto del Consumidor, no habeas data— pero el mismo mecanismo.
  termsVersion: z.string().trim().min(1).max(40).optional(),
});

export const deliverySchema = z.object({
  city: z.enum(DELIVERY_CITIES),
  neighborhood: z.string().trim().min(3).max(30),
  address: z.string().trim().min(8).max(60),
  additionalInfo: z.string().trim().max(60).optional(),
});

// Un pasaporte puede llevar letras y los demás documentos no (FMC-0055). Va en
// mayúscula porque el documento es la llave de la ficha: «ab123» y «AB123» no
// pueden abrir dos fichas.
export const identityFields = {
  documentType: z.enum(DOCUMENT_TYPES),
  documentNumber: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[0-9A-Z]{5,15}$/, "documento inválido"),
};

// El cliente ya no escribe su llave BRE-B (`FMC-0025`): la transferencia la
// identifica su banco. Un checkout anterior que aún la envíe no se rechaza,
// Zod descarta las claves desconocidas.
const payment = z
  .object({
    method: z.enum(PAYMENT_METHODS),
    ...identityFields,
  })
  .refine(
    (value) =>
      value.documentType === "PA" || /^[0-9]+$/.test(value.documentNumber),
    { message: "documento inválido", path: ["documentNumber"] },
  );

// El precio que el navegador mostró. No se usa para cobrar — se compara contra
// el catálogo para detectar un carrito viejo cuyos precios ya cambiaron.
const item = z.object({
  productId: z.string().min(1).max(60),
  quantity: z.number().int().min(1).max(50),
  grinding: z.string().trim().min(1).max(40),
  unitPrice: z.number().int().nonnegative(),
});

export const orderRequestSchema = z.object({
  // Identifica el intento de compra. El navegador la genera una vez y la
  // reenvía en cada reintento, para que un fallo de red no cree dos pedidos.
  idempotencyKey: z.string().uuid(),
  contact,
  delivery: deliverySchema,
  payment,
  items: z.array(item).min(1).max(50),
  declaredTotal: z.number().int().nonnegative(),
});

export type OrderRequest = z.infer<typeof orderRequestSchema>;
export type OrderItemRequest = z.infer<typeof item>;
