import { reminderWindow } from "@/services/mpSchedule";
import { OUTBOX_INSERT } from "@/services/outbox";
import { AWAITING_PAYMENT } from "@/services/paymentEmails";
import type { Env } from "@/types/env";

/**
 * Recordatorio al comprador que dejó su pedido de Mercado Pago sin pagar. Quien
 * compró sin cuenta y cerró la página no tiene otra forma de volver a su pago.
 * Sale una sola vez por pedido, y solo si Mercado Pago acaba de confirmar que no
 * hay un pago: decirle «falta tu pago» a quien ya pagó es peor que no escribirle.
 */

const MINUTE = 60 * 1000;

// Qué tan reciente tiene que ser la última consulta a Mercado Pago.
const FRESH_CHECK_MS = 30 * MINUTE;

/**
 * Recordatorios por día UTC, que es el día de Resend. De sus 100 correos salen
 * también los códigos de cuenta y las confirmaciones, que importan más: una
 * racha de pedidos abandonados no puede dejar una compra sin su confirmación.
 */
const REMINDERS_PER_DAY = 20;

// Los pedidos a los que les toca recordatorio y todavía no lo tienen. El `GLOB`
// cuenta los de hoy por el índice único de `dedupe_key`.
const DUE = `
  SELECT o.id FROM orders o
   WHERE o.created_at > ?1 AND o.created_at <= ?2
     AND ${AWAITING_PAYMENT}
     AND NOT EXISTS (
       SELECT 1 FROM outbox b WHERE b.dedupe_key = 'recordatorio_pago/' || o.id)
   ORDER BY o.created_at
   LIMIT MAX(0, ${REMINDERS_PER_DAY} - (
     SELECT COUNT(*) FROM outbox b
      WHERE b.dedupe_key GLOB 'recordatorio_pago/*' AND b.created_at >= ?3))`;

const bindings = (now: Date) => {
  const { createdAfter, createdBefore } = reminderWindow(now);
  return [
    new Date(createdAfter).toISOString(),
    new Date(createdBefore).toISOString(),
    `${now.toISOString().slice(0, 10)}T00:00:00.000Z`,
    now.toISOString(),
    new Date(now.getTime() - FRESH_CHECK_MS).toISOString(),
  ];
};

/**
 * Adelanta la revisión de rutina de los pedidos a los que les toca recordatorio
 * y llevan rato sin consultarse, para que esta misma ejecución los concilie
 * antes. Los que vienen de una consulta fallida conservan su propia espera.
 */
export const advanceReminderChecks = (env: Env, now: Date) =>
  env.DB.prepare(
    `UPDATE orders SET mp_next_check_at = ?4
      WHERE id IN (${DUE})
        AND mp_order_id IS NOT NULL AND mp_check_kind = 'rutina'
        AND mp_next_check_at > ?4
        AND (mp_last_successful_check_at IS NULL OR mp_last_successful_check_at < ?5)`,
  ).bind(...bindings(now));

/**
 * Encola los recordatorios de los pedidos recién consultados. Sin orden de
 * Mercado Pago nadie pudo pagar: no hay nada que consultar.
 */
export const queueReminders = (env: Env, now: Date) =>
  env.DB.prepare(
    `${OUTBOX_INSERT}
     SELECT 'recordatorio_pago', o.id, 'recordatorio_pago/' || o.id, ?4, ?4
       FROM orders o
      WHERE o.id IN (${DUE})
        AND (o.mp_order_id IS NULL OR o.mp_last_successful_check_at >= ?5)`,
  ).bind(...bindings(now));
