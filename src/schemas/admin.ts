import { z } from "zod";

import { ORDER_STATUSES } from "@/utils/constants";

export const orderStatusUpdateSchema = z.object({
  status: z.enum(ORDER_STATUSES),
});

// Más que cualquier pedido posible: solo ataja un monto mal escrito.
const MAX_MOVEMENT = 100_000_000;

const pesos = z.number().int().positive().max(MAX_MOVEMENT);
const refundNote = z.string().trim().min(5).max(300);

const movementBase = {
  /** El `mp_state_stamp` del pedido que el panel tenía a la vista. */
  version: z.string().min(1).max(64),
  /** Acepta que el saldo proyectado quede bajo cero. */
  confirmar: z.boolean().optional(),
};

/**
 * Un movimiento de reembolso que registra el negocio (`FMC-0049`). Lo que
 * cierra una deuda sin que Mercado Pago lo confirme lleva nota obligatoria: el
 * medio y el comprobante, o por qué ya no corresponde devolver. Los objetos son
 * estrictos para que mandar `tipo` y `corrige` a la vez sea un error, no una
 * corrección perdida en silencio.
 */
export const refundMovementSchema = z.union([
  z.strictObject({
    tipo: z.enum(["adeudado", "declarado_mp"]),
    monto: pesos,
    nota: refundNote.optional(),
    ...movementBase,
  }),
  z.strictObject({
    tipo: z.enum(["devuelto_fuera", "condonado"]),
    monto: pesos,
    nota: refundNote,
    ...movementBase,
  }),
  z.strictObject({
    tipo: z.literal("intento_fallido"),
    nota: refundNote,
    ...movementBase,
  }),
  // Una corrección lleva signo y siempre su motivo. La clase la pone el
  // original.
  z.strictObject({
    corrige: z.number().int().positive(),
    monto: z
      .number()
      .int()
      .min(-MAX_MOVEMENT)
      .max(MAX_MOVEMENT)
      .refine((value) => value !== 0),
    nota: refundNote,
    ...movementBase,
  }),
]);

export type RefundMovementInput = z.infer<typeof refundMovementSchema>;

/** El negocio cierra una alerta de evento explicando qué pasó. */
export const alertResolutionSchema = z.object({
  nota: z.string().trim().min(5).max(300),
});

export const contactMessageStatusUpdateSchema = z.object({
  status: z.enum(["nuevo", "atendido"]),
});
