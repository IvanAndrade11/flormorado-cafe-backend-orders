import { meterOf } from "@/services/cronBudget";
import {
  renderCriticalAlert,
  renderPaymentConfirmation,
  renderPaymentNotice,
  renderPaymentReminder,
  type RenderedEmail,
} from "@/services/paymentEmails";
import { isReminderHour } from "@/services/mpSchedule";
import { sendEmail } from "@/services/resend";
import {
  renderSubscriptionDelivery,
  renderSubscriptionEvent,
} from "@/services/subscriptionEmails";
import type { Env } from "@/types/env";

/**
 * Outbox de correos (`migrations/0014`). Quien cambia algo que merece un
 * correo escribe la fila en el **mismo lote** que el cambio, así que no hay
 * cambio sin correo pendiente ni correo de un cambio que no ocurrió. El envío
 * va después: un intento inmediato y, si falla o el Worker se corta, el cron
 * de pagos lo reintenta. La `dedupe_key` es a la vez la llave única de la
 * fila y la `Idempotency-Key` de Resend, que no reenvía lo que ya aceptó: así
 * un reintento después de un corte entre «Resend lo aceptó» y «lo anotamos»
 * no duplica el correo.
 */
export const OUTBOX_KINDS = [
  // Al cliente, cuando se confirma el pago. `ref`: el pedido.
  "confirmacion_pago",
  // Al cliente, si a su pedido le falta el pago. `ref`: el pedido.
  "recordatorio_pago",
  // Al negocio, cuando un pago hay que devolverlo. `ref`: el pago.
  "reembolso_pendiente",
  // Al negocio, cuando un reembolso lleva días pendiente. `ref`: el pago.
  "recordatorio_reembolso",
  // Al negocio, cuando un pago lleva más de 48 h en curso. `ref`: el pedido.
  "pago_atascado",
  // Al negocio, cuando se abre una alerta crítica. `ref`: la alerta.
  "alerta_critica",
  // Al cliente, por cada cobro mensual que creó su pedido. `ref`: el pedido.
  "entrega_suscripcion",
  // Al cliente, la constancia de un cambio en su suscripción. `ref`: el evento.
  "evento_suscripcion",
] as const;

export type OutboxKind = (typeof OUTBOX_KINDS)[number];

/** Cabeza de un `INSERT … SELECT` que encola un correo dentro de un lote. */
export const OUTBOX_INSERT =
  "INSERT OR IGNORE INTO outbox (kind, ref, dedupe_key, next_attempt_at, created_at)";

const MAX_ATTEMPTS = 5;

// Mientras una ejecución envía, ninguna otra toma la fila. Si se corta, la
// fila vuelve a estar disponible pasado este tiempo.
const LOCK_MS = 5 * 60 * 1000;

// Espera antes de cada reintento: 15 min, 30 min, 1 h y 2 h. Entre todos
// cubren unas 4 horas, dentro de las 24 en que Resend recuerda la llave.
const RETRY_DELAYS_MS = [15, 30, 60, 120].map((minutes) => minutes * 60_000);

// Correos por llamada fuera del cron (el webhook y el regreso del comprador).
// Cada uno cuesta una consulta a D1 y una petición a Resend; en el cron, el
// tope lo calcula el presupuesto (`paymentsCron.ts`).
export const DELIVERY_LIMIT = 5;

interface ClaimedRow {
  id: number;
  kind: OutboxKind;
  ref: string;
  dedupe_key: string;
  attempts: number;
}

const render = (
  env: Env,
  row: ClaimedRow,
  now: Date,
): Promise<RenderedEmail | null> => {
  if (row.kind === "confirmacion_pago") {
    return renderPaymentConfirmation(env, row.ref);
  }
  if (row.kind === "recordatorio_pago") {
    return renderPaymentReminder(env, row.ref, now);
  }
  if (row.kind === "alerta_critica") return renderCriticalAlert(env, row.ref);
  if (row.kind === "entrega_suscripcion") {
    return renderSubscriptionDelivery(env, row.ref);
  }
  if (row.kind === "evento_suscripcion") {
    return renderSubscriptionEvent(env, row.ref);
  }
  return renderPaymentNotice(env, row.kind, row.ref);
};

export interface DeliveryOutcome {
  sent: number;
  retrying: number;
  failed: number;
}

/**
 * Envía los correos pendientes que ya tocan, hasta `limit`. Cada fila se
 * reclama con un `UPDATE … RETURNING` condicional antes de enviarse, así que
 * dos ejecuciones simultáneas nunca toman la misma. Una alerta crítica pasa
 * primero, por más correos que haya en fila, y un recordatorio de pago va de
 * último y solo en su horario: el que se quedó sin salir espera a la mañana.
 */
export const deliverOutbox = async (
  env: Env,
  now: Date = new Date(),
  limit: number = DELIVERY_LIMIT,
): Promise<DeliveryOutcome> => {
  const outcome: DeliveryOutcome = { sent: 0, retrying: 0, failed: 0 };
  if (limit <= 0) return outcome;
  const nowIso = now.toISOString();

  const { results: claimed } = await env.DB.prepare(
    `UPDATE outbox
        SET status = 'enviando', attempts = attempts + 1, locked_until = ?2
      WHERE id IN (
        SELECT id FROM outbox
         WHERE ((status = 'pendiente' AND next_attempt_at <= ?1)
             OR (status = 'enviando' AND locked_until <= ?1))
           AND (kind != 'recordatorio_pago' OR ?4 = 1)
         ORDER BY kind = 'alerta_critica' DESC, kind = 'recordatorio_pago',
                  next_attempt_at
         LIMIT ?3)
      RETURNING id, kind, ref, dedupe_key, attempts`,
  )
    .bind(
      nowIso,
      new Date(now.getTime() + LOCK_MS).toISOString(),
      limit,
      isReminderHour(now) ? 1 : 0,
    )
    .all<ClaimedRow>();

  if (claimed.length === 0) return outcome;

  const updates: D1PreparedStatement[] = [];

  // Cada actualización exige que la fila siga reclamada por este intento: si
  // el envío tardó más que el bloqueo y otra ejecución la tomó, no se pisa.
  const finish = (
    row: ClaimedRow,
    status: "enviado" | "pendiente" | "fallido",
    error: string | null,
  ) => {
    const delay =
      RETRY_DELAYS_MS[Math.min(row.attempts, RETRY_DELAYS_MS.length) - 1];
    updates.push(
      env.DB.prepare(
        `UPDATE outbox
            SET status = ?3, last_error = ?4, locked_until = NULL,
                sent_at = CASE WHEN ?3 = 'enviado' THEN ?5 ELSE sent_at END,
                next_attempt_at = CASE WHEN ?3 = 'pendiente' THEN ?6 ELSE next_attempt_at END
          WHERE id = ?1 AND attempts = ?2 AND status = 'enviando'`,
      ).bind(
        row.id,
        row.attempts,
        status,
        error,
        nowIso,
        new Date(now.getTime() + delay).toISOString(),
      ),
    );

    // El panel muestra el correo del cliente en `orders.email_status`, y las
    // alertas lo leen de ahí: mientras se reintenta no es una falla todavía.
    if (
      row.kind === "confirmacion_pago" ||
      row.kind === "entrega_suscripcion"
    ) {
      const emailStatus =
        status === "enviado"
          ? "enviado"
          : `${status === "pendiente" ? "reintentando" : "fallo"}: ${error}`;
      updates.push(
        env.DB.prepare(
          "UPDATE orders SET email_status = ?2 WHERE id = ?1",
        ).bind(row.ref, emailStatus.slice(0, 200)),
      );
    }

    if (row.kind === "alerta_critica" && status === "enviado") {
      updates.push(
        env.DB.prepare(
          "UPDATE alerts SET email_sent_at = ?2 WHERE id = ?1",
        ).bind(Number(row.ref), nowIso),
      );
    }

    if (status === "enviado") outcome.sent++;
    else if (status === "pendiente") outcome.retrying++;
    else outcome.failed++;
  };

  for (const row of claimed) {
    // Una fila que se cortó en su último intento ya no se envía.
    if (row.attempts > MAX_ATTEMPTS) {
      finish(row, "fallido", "sin intentos");
      continue;
    }

    let email: RenderedEmail | null;
    try {
      email = await render(env, row, now);
    } catch (error) {
      const message = error instanceof Error ? error.message : "error de D1";
      finish(
        row,
        row.attempts >= MAX_ATTEMPTS ? "fallido" : "pendiente",
        message,
      );
      continue;
    }

    if (!email) {
      // Un recordatorio se vuelve a comprobar al enviarlo: si el pedido se pagó
      // o se canceló mientras esperaba, no sale.
      finish(
        row,
        "fallido",
        row.kind === "recordatorio_pago"
          ? "ya no hacía falta"
          : "no se encontró qué enviar",
      );
      continue;
    }

    // Resend comparte con Mercado Pago el cupo de peticiones externas.
    meterOf(env)?.http("resend");
    const sent = await sendEmail({
      apiKey: env.RESEND_API_KEY,
      from: env.ORDERS_EMAIL_FROM,
      to: email.to,
      subject: email.subject,
      html: email.html,
      idempotencyKey: row.dedupe_key,
    });

    if (sent.ok) {
      finish(row, "enviado", null);
    } else {
      console.error("correo_outbox_no_enviado", {
        kind: row.kind,
        ref: row.ref,
        attempt: row.attempts,
        error: sent.error,
      });
      finish(
        row,
        row.attempts >= MAX_ATTEMPTS ? "fallido" : "pendiente",
        sent.error.slice(0, 200),
      );
    }
  }

  await env.DB.batch(updates);
  return outcome;
};
