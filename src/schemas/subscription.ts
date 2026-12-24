import { z } from "zod";

import { contactFields, deliverySchema, identityFields } from "@/schemas/order";
import { SUBSCRIPTION_BAGS } from "@/utils/constants";

const grinding = z.string().trim().min(1).max(40);
const productId = z.string().min(1).max(60);

/**
 * El alta de una suscripción (`FMC-0049`). A diferencia de un pedido, aquí las
 * versiones de los términos y de la política son obligatorias: es un cobro que
 * se repite, y ninguna tienda anterior usa esta ruta.
 */
export const subscriptionRequestSchema = z
  .object({
    // La genera el navegador una vez y la reenvía en cada reintento.
    idempotencyKey: z.string().uuid(),
    productId,
    grinding,
    bags: z.literal(SUBSCRIPTION_BAGS),
    /** El cobro mensual que el cliente vio antes de aceptar. */
    declaredAmount: z.number().int().positive(),
    contact: z.object({
      name: contactFields.name,
      surname: contactFields.surname,
      phone: contactFields.phone,
    }),
    ...identityFields,
    delivery: deliverySchema,
    /** El correo con que va a pagar en Mercado Pago. */
    payerEmail: contactFields.email.transform((value) => value.toLowerCase()),
    termsVersion: z.string().trim().min(1).max(40),
    privacyPolicyVersion: z.string().trim().min(1).max(40),
  })
  .refine(
    (value) =>
      value.documentType === "PA" || /^[0-9]+$/.test(value.documentNumber),
    { message: "documento inválido", path: ["documentNumber"] },
  );

export type SubscriptionRequest = z.infer<typeof subscriptionRequestSchema>;

/**
 * Un cambio en una suscripción. `actualizar` recibe solo lo que cambia. Los
 * objetos son estrictos para que mandar una dirección con `pausar` sea un
 * error y no un cambio perdido en silencio.
 */
export const subscriptionChangeSchema = z.union([
  z.strictObject({ accion: z.enum(["pausar", "reanudar", "cancelar"]) }),
  z
    .strictObject({
      accion: z.literal("actualizar"),
      grinding: grinding.optional(),
      productId: productId.optional(),
      phone: contactFields.phone.optional(),
      delivery: deliverySchema.optional(),
    })
    .refine(
      ({ grinding, productId, phone, delivery }) =>
        [grinding, productId, phone, delivery].some(
          (value) => value !== undefined,
        ),
      "no hay nada que cambiar",
    ),
]);

export type SubscriptionChange = z.infer<typeof subscriptionChangeSchema>;
export type SubscriptionUpdate = Extract<
  SubscriptionChange,
  { accion: "actualizar" }
>;
