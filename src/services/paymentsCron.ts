import {
  CronBudget,
  CronMeter,
  D1_PREVENTIVE,
  HTTP_PREVENTIVE,
  loadObservedCosts,
  meteredEnv,
  NO_COST,
  OUTBOX_FIXED_D1,
  OUTBOX_MIN_EMAILS,
  scaleCost,
  sumCosts,
  type Cost,
  type Deferral,
  type Operation,
} from "@/services/cronBudget";
import {
  closeMpOrder,
  DUE_TOLERANCE_MS,
  mpOrderColumns,
  readyToCancel,
  shouldCloseMpOrder,
  syncOrderPayment,
  type MpOrderRow,
} from "@/services/mpOrders";
import {
  closingTime,
  isReminderHour,
  type CheckKind,
} from "@/services/mpSchedule";
import { updateOrderStatus } from "@/services/orders";
import {
  DELIVERY_LIMIT,
  deliverOutbox,
  OUTBOX_INSERT,
} from "@/services/outbox";
import { evaluateAlerts } from "@/services/paymentAlerts";
import {
  advanceReminderChecks,
  queueReminders,
} from "@/services/paymentReminders";
import type { SubscriptionRow } from "@/services/subscriptions";
import {
  dueSubscriptionsStatement,
  reconcileSubscription,
} from "@/services/subscriptionSync";
import type { Env } from "@/types/env";
import { CANCELLED } from "@/utils/constants";

/**
 * El cron de pagos (`*\/15 * * * *`, `FMC-0049`). Solo toma lo que tiene una
 * revisión vencida: nunca recorre todos los pedidos. Cada pedido de Mercado
 * Pago lleva su próxima revisión (`mp_next_check_at`, con su categoría en
 * `mp_check_kind`), su vigilancia posterior al cierre (`mp_audit_next_at`) y
 * la de cada reembolso (`mp_payments.refund_next_check_at`).
 *
 * El orden de una ejecución:
 *   1. el costo estimado de cada operación, de los últimos 7 días;
 *   2. pedidos activos que perdieron su fecha (no debería pasar; abre alerta) y
 *      los que hay que consultar ya porque les toca recordatorio;
 *   3. lo vencido de cada categoría, hasta 16 por categoría, en una consulta;
 *   4. el reparto entre categorías y la conciliación, con presupuesto;
 *   5. las suscripciones vencidas, con lugar reservado para al menos una;
 *   6. los recordatorios al negocio y al comprador que no ha pagado;
 *   7. lo que quedó pendiente por categoría y, con eso, las alertas;
 *   8. el outbox, que corre siempre;
 *   9. el registro de la ejecución.
 */

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Pedidos que se concilian, como mucho, en una ejecución. */
export const MAX_RECONCILE_ITEMS = 16;

/**
 * Suscripciones que se consultan, como mucho, en una ejecución. Cada una se mira
 * una vez al día y el cron corre 96 veces: alcanza para más de 400, y para unas
 * 90 aunque los pedidos ocupen todo lo demás.
 */
export const MAX_SUBSCRIPTIONS = 5;

// Reserva por categoría en la primera pasada: así una categoría con mucho
// vencido no deja sin turno a las demás. Lo que sobra se reparte después.
// La rutina incluye la vigilancia posterior al cierre, por fecha.
const CATEGORIES = [
  "en_curso",
  "incierto",
  "cierre",
  "reembolso",
  "rutina",
] as const;
type Category = (typeof CATEGORIES)[number];

const RESERVES: Record<Category, number> = {
  en_curso: 4,
  incierto: 2,
  cierre: 2,
  reembolso: 2,
  rutina: 2,
};

// Lo que lleva más de 2 horas vencido pasa primero en la segunda pasada, sea
// de la categoría que sea: así nada se posterga indefinidamente.
const OVERDUE_MS = 2 * HOUR;

/** De dónde sale una revisión vencida. */
type Source = CheckKind | "auditoria" | "reembolso";

// Si un pedido aparece en varias, cuenta en la más urgente.
const SOURCE_PRIORITY: Source[] = [
  "en_curso",
  "incierto",
  "cierre",
  "reembolso",
  "rutina",
  "auditoria",
];

const categoryOf = (source: Source): Category =>
  source === "auditoria" ? "rutina" : source;

// Avisos al negocio que dependen del tiempo.
const STUCK_PAYMENT_MS = 48 * HOUR;
const REFUND_REMINDER_MS = 3 * DAY;

// Las ejecuciones se guardan 30 días: alcanzan para los 7 de las estimaciones
// y para revisar a mano un mes de consumo.
const RUN_RETENTION_MS = 30 * DAY;

interface CandidateRow extends MpOrderRow {
  source: Source;
  due_at: string;
}

interface Unit {
  row: MpOrderRow;
  source: Source;
  category: Category;
  dueAt: number;
}

interface CategoryReport {
  vencidos: number;
  seleccionados: number;
  procesados: number;
  diferidos: Partial<Record<Deferral, number>>;
}

const iso = (ms: number) => new Date(ms).toISOString();

/**
 * Lo vencido de cada categoría, con el pedido completo, y las suscripciones que
 * tocan: un lote, que para el presupuesto es una sola consulta.
 */
const loadCandidates = async (env: Env, now: Date) => {
  const columns = mpOrderColumns("o");

  // D1 admite como mucho 5 términos en un SELECT compuesto (un sexto falla con
  // «too many terms in compound SELECT»), así que las cuatro categorías del
  // calendario van en un solo término, con un turno por categoría. El cierre
  // se toma sin margen: nunca se cancela antes de las 26 horas.
  const query = `
    SELECT ${mpOrderColumns()}, source, due_at FROM (
      SELECT ${columns}, o.mp_check_kind AS source, o.mp_next_check_at AS due_at,
             ROW_NUMBER() OVER (PARTITION BY o.mp_check_kind ORDER BY o.mp_next_check_at) AS turno
        FROM orders o
       WHERE o.mp_next_check_at IS NOT NULL
         AND o.mp_next_check_at <= CASE WHEN o.mp_check_kind = 'cierre' THEN ?2 ELSE ?1 END)
     WHERE turno <= ?3
    UNION ALL
    SELECT * FROM (
      SELECT ${columns}, 'auditoria' AS source, o.mp_audit_next_at AS due_at
        FROM orders o
       WHERE o.mp_audit_next_at <= ?1
       ORDER BY o.mp_audit_next_at
       LIMIT ?3)
    UNION ALL
    SELECT * FROM (
      SELECT ${columns}, 'reembolso' AS source, r.due_at AS due_at
        FROM (SELECT order_id, MIN(refund_next_check_at) AS due_at
                FROM mp_payments
               WHERE refund_next_check_at <= ?1
               GROUP BY order_id
               ORDER BY due_at
               LIMIT ?3) r
        JOIN orders o ON o.id = r.order_id)`;

  const [orders, subscriptions] = await env.DB.batch([
    env.DB.prepare(query).bind(
      iso(now.getTime() + DUE_TOLERANCE_MS),
      now.toISOString(),
      MAX_RECONCILE_ITEMS,
    ),
    // Sin margen, igual que el cierre de un pedido: una suscripción sin
    // autorizar nunca se cierra antes de sus 48 horas.
    dueSubscriptionsStatement(env, now.toISOString(), MAX_SUBSCRIPTIONS),
  ]);
  return {
    orders: orders.results as unknown as CandidateRow[],
    subscriptions: subscriptions.results as unknown as SubscriptionRow[],
  };
};

/** Un pedido por unidad, en su categoría más urgente, en orden de vencimiento. */
const toUnits = (rows: CandidateRow[]) => {
  const best = new Map<string, CandidateRow>();
  for (const row of rows) {
    const current = best.get(row.id);
    if (
      !current ||
      SOURCE_PRIORITY.indexOf(row.source) <
        SOURCE_PRIORITY.indexOf(current.source)
    ) {
      best.set(row.id, row);
    }
  }

  const units: Unit[] = [...best.values()].map(
    ({ source, due_at, ...row }) => ({
      row,
      source,
      category: categoryOf(source),
      dueAt: Date.parse(due_at),
    }),
  );
  return units.sort((a, b) => a.dueAt - b.dueAt);
};

/**
 * Qué unidades entran y en qué orden. Primera pasada: por turnos entre
 * categorías, cada una hasta su reserva. Segunda: lo que lleva más de 2 horas
 * vencido, el más viejo primero, y después el resto por prioridad. Dentro de
 * cada categoría, el que venció primero.
 */
const allocate = (units: Unit[], now: Date) => {
  const queues = new Map<Category, Unit[]>(
    CATEGORIES.map((category) => [
      category,
      units.filter((unit) => unit.category === category),
    ]),
  );
  const selected: Unit[] = [];
  const taken = new Map<Category, number>();

  let progress = true;
  while (progress && selected.length < MAX_RECONCILE_ITEMS) {
    progress = false;
    for (const category of CATEGORIES) {
      if (selected.length >= MAX_RECONCILE_ITEMS) break;
      const queue = queues.get(category) ?? [];
      const count = taken.get(category) ?? 0;
      if (count >= RESERVES[category] || queue.length === 0) continue;
      selected.push(queue.shift() as Unit);
      taken.set(category, count + 1);
      progress = true;
    }
  }

  const rest = CATEGORIES.flatMap((category) => queues.get(category) ?? []);
  const overdue = rest
    .filter((unit) => now.getTime() - unit.dueAt > OVERDUE_MS)
    .sort((a, b) => a.dueAt - b.dueAt);
  const others = rest
    .filter((unit) => now.getTime() - unit.dueAt <= OVERDUE_MS)
    .sort(
      (a, b) =>
        CATEGORIES.indexOf(a.category) - CATEGORIES.indexOf(b.category) ||
        a.dueAt - b.dueAt,
    );

  const left: Unit[] = [];
  for (const unit of [...overdue, ...others]) {
    if (selected.length < MAX_RECONCILE_ITEMS) selected.push(unit);
    else left.push(unit);
  }
  return { selected, left };
};

const isOpen = (row: MpOrderRow) => row.status === "nuevo" && !row.paid_at;

/** Las operaciones que puede necesitar una unidad, para estimar su costo. */
const unitOperations = (unit: Unit, now: Date): Operation[] => {
  if (!unit.row.mp_order_id) return ["cerrar_sin_orden"];
  const closing = now.getTime() >= closingTime(unit.row.created_at);
  return isOpen(unit.row) && closing
    ? ["conciliar", "cancelar", "cerrar_orden"]
    : ["conciliar", "cerrar_orden"];
};

/** Lo que quedó vencido por categoría al terminar, y hace cuánto. */
const loadBacklog = async (env: Env, now: Date) => {
  const dueBy = iso(now.getTime() + DUE_TOLERANCE_MS);
  const { results } = await env.DB.prepare(
    `SELECT mp_check_kind AS source, COUNT(*) AS due, MIN(mp_next_check_at) AS oldest
       FROM orders WHERE mp_next_check_at <= ?1 GROUP BY mp_check_kind
     UNION ALL
     SELECT 'suscripcion', COUNT(*), MIN(next_check_at)
       FROM subscriptions WHERE next_check_at <= ?1
     UNION ALL
     SELECT 'auditoria', COUNT(*), MIN(mp_audit_next_at)
       FROM orders WHERE mp_audit_next_at <= ?1
     UNION ALL
     SELECT 'reembolso', COUNT(DISTINCT order_id), MIN(refund_next_check_at)
       FROM mp_payments WHERE refund_next_check_at <= ?1`,
  )
    .bind(dueBy)
    .all<{ source: string; due: number; oldest: string | null }>();

  const backlog: Record<string, { pendientes: number; atraso_min: number }> =
    {};
  for (const row of results) {
    if (row.due === 0 || row.oldest === null) continue;
    backlog[row.source] = {
      pendientes: row.due,
      atraso_min: Math.max(
        0,
        Math.round((now.getTime() - Date.parse(row.oldest)) / MINUTE),
      ),
    };
  }
  return backlog;
};

export const runPaymentsCron = async (raw: Env, now: Date = new Date()) => {
  const meter = new CronMeter();
  const env = meteredEnv(raw, meter);
  const errors: { paso: string; error: string }[] = [];
  const steps: Record<string, Record<string, unknown>> = {};

  // Cada paso falla por su cuenta: que Mercado Pago no responda no puede
  // dejar sin enviar los correos pendientes. Y cada uno deja lo que consumió.
  const step = async <T>(name: string, run: () => Promise<T>) => {
    const before = meter.used();
    try {
      return await run();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      errors.push({ paso: name, error: message.slice(0, 200) });
      console.error("cron_pagos_fallo", { paso: name, error: message });
      return null;
    } finally {
      const after = meter.used();
      steps[name] = {
        ...steps[name],
        d1: after.d1 - before.d1,
        mercado_pago: after.mercado_pago - before.mercado_pago,
        resend: after.resend - before.resend,
      };
    }
  };

  // 1. Estimaciones.
  const observed =
    (await step("estimaciones", () => loadObservedCosts(env, now))) ?? {};
  const budget = new CronBudget(meter, observed);

  // Lo que se deja apartado para después de conciliar: los recordatorios, el
  // alertas, el outbox con sus correos mínimos y el cierre (lo pendiente y el
  // registro).
  const outboxFixed: Cost = { ...NO_COST, d1: OUTBOX_FIXED_D1 };
  const tailReserve = () =>
    sumCosts(
      budget.estimates.recordatorios,
      budget.estimates.alertas,
      outboxFixed,
      scaleCost(budget.estimates.correo, OUTBOX_MIN_EMAILS),
      budget.estimates.cierre_ejecucion,
    );

  // Sin credenciales, el enlace del recordatorio no llevaría a ninguna parte.
  const remind = Boolean(raw.MP_ACCESS_TOKEN) && isReminderHour(now);

  // 2. Un pedido sin pagar que perdió su fecha no lo vería nadie: se repara y
  // abre una alerta, porque es un error del código.
  let repaired: string[] = [];
  await step("reparar", async () => {
    const [{ results }] = await env.DB.batch<{ id: string }>([
      env.DB.prepare(
        `UPDATE orders SET mp_next_check_at = ?1, mp_check_kind = 'incierto'
          WHERE payment_method = 'mercado_pago' AND status = 'nuevo'
            AND paid_at IS NULL AND mp_next_check_at IS NULL
         RETURNING id`,
      ).bind(now.toISOString()),
      ...(remind ? [advanceReminderChecks(env, now)] : []),
    ]);
    repaired = results.map((row) => row.id);
    if (repaired.length > 0) {
      console.error("conciliacion_sin_fecha", { pedidos: repaired });
    }
    steps.reparar = { pedidos: results.length };
  });

  // 3 y 4. Conciliación.
  const report = Object.fromEntries(
    CATEGORIES.map((category) => [
      category,
      { vencidos: 0, seleccionados: 0, procesados: 0, diferidos: {} },
    ]),
  ) as Record<Category, CategoryReport>;
  const defer = (unit: Unit, reason: Deferral) => {
    const deferred = report[unit.category].diferidos;
    deferred[reason] = (deferred[reason] ?? 0) + 1;
  };

  let items = 0;
  let mpErrors = 0;
  let cancelled = 0;
  let subscriptions: SubscriptionRow[] = [];

  await step("conciliar", async () => {
    const candidates = await loadCandidates(env, now);
    // Sin credenciales solo se puede cerrar la que nunca llegó a Mercado Pago.
    subscriptions = candidates.subscriptions.filter(
      (sub) => raw.MP_ACCESS_TOKEN || !sub.mp_preapproval_id,
    );
    // Muchos pedidos vencidos no pueden dejar sin turno a las suscripciones.
    const reserve = () =>
      subscriptions.length > 0
        ? sumCosts(tailReserve(), budget.estimates.suscripcion)
        : tailReserve();
    const units = toUnits(candidates.orders);
    for (const unit of units) report[unit.category].vencidos++;

    const { selected, left } = allocate(units, now);
    for (const unit of left) defer(unit, "tope_registros");

    for (const unit of selected) {
      report[unit.category].seleccionados++;
      const { row } = unit;

      if (row.mp_order_id && !raw.MP_ACCESS_TOKEN) {
        // Sin credenciales no se puede consultar; queda como estaba.
        continue;
      }

      const cost = sumCosts(
        ...unitOperations(unit, now).map((op) => budget.estimates[op]),
      );
      const reason = budget.fits(cost, reserve());
      if (reason) {
        defer(unit, reason);
        continue;
      }

      try {
        if (!row.mp_order_id) {
          // Nadie vio un enlace de pago: no hay nada que preguntar.
          await budget.run("cerrar_sin_orden", async () => {
            if (isOpen(row) && now.getTime() >= closingTime(row.created_at)) {
              const result = await updateOrderStatus(
                env,
                row.id,
                CANCELLED,
                now,
                {
                  actor: "cron",
                  expectUnpaid: true,
                  expectStamp: row.mp_state_stamp,
                },
              );
              if ("ok" in result) cancelled++;
            } else if (!isOpen(row)) {
              await env.DB.prepare(
                `UPDATE orders SET mp_next_check_at = NULL, mp_check_kind = NULL
                  WHERE id = ?1 AND mp_state_stamp IS ?2 AND mp_order_id IS NULL`,
              )
                .bind(row.id, row.mp_state_stamp)
                .run();
            }
          });
        } else {
          const sync = await budget.run("conciliar", () =>
            syncOrderPayment(env, row, "cron", now),
          );
          if (sync.error) mpErrors++;
          let close = shouldCloseMpOrder(row, sync);

          // Cancela solo sobre una consulta confiable y sobre la versión del
          // dinero que esa consulta dejó: si otra vía confirmó un pago en
          // medio, la cancelación no aplica.
          if (readyToCancel(row, sync, now)) {
            const result = await budget.run("cancelar", () =>
              updateOrderStatus(env, row.id, CANCELLED, now, {
                actor: "cron",
                expectUnpaid: true,
                expectStamp: sync.stamp,
              }),
            );
            if ("ok" in result) {
              cancelled++;
              close = sync.acceptsPayments;
              console.log("pedido_mp_cancelado", { orderId: row.id });
            } else {
              console.warn("pedido_mp_no_cancelado", {
                orderId: row.id,
                razon: result.code,
              });
            }
          }
          if (close) {
            await budget.run("cerrar_orden", () => closeMpOrder(env, row));
          }
        }
        items++;
        report[unit.category].procesados++;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        errors.push({
          paso: `conciliar:${row.id}`,
          error: message.slice(0, 200),
        });
        console.error("cron_pagos_fallo", {
          paso: "conciliar",
          orderId: row.id,
          error: message,
        });
      }
    }
    steps.conciliar = { categorias: report, cancelados: cancelled };
  });

  // 5. Suscripciones: su estado y los pedidos de los cobros que se aprobaron.
  if (subscriptions.length > 0) {
    await step("suscripciones", async () => {
      const deferred: Partial<Record<Deferral, number>> = {};
      let processed = 0;
      for (const sub of subscriptions) {
        const reason = budget.fits(budget.estimates.suscripcion, tailReserve());
        if (reason) {
          deferred[reason] = (deferred[reason] ?? 0) + 1;
          continue;
        }
        try {
          const { error } = await budget.run("suscripcion", () =>
            reconcileSubscription(env, sub, now),
          );
          if (error) mpErrors++;
          processed++;
          items++;
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          errors.push({
            paso: `suscripcion:${sub.id}`,
            error: message.slice(0, 200),
          });
          console.error("cron_pagos_fallo", {
            paso: "suscripciones",
            subscriptionId: sub.id,
            error: message,
          });
        }
      }
      steps.suscripciones = {
        vencidas: subscriptions.length,
        procesadas: processed,
        diferidas: deferred,
      };
    });
  }

  // 6. Recordatorios. Al negocio: un pago en curso hace más de 48 horas y un
  // reembolso abierto hace más de 3 días. Al comprador: su pedido sin pagar.
  // Cada uno sale una sola vez (`dedupe_key`).
  if (
    !budget.fitsLimit(
      budget.estimates.recordatorios,
      budget.estimates.cierre_ejecucion,
    )
  ) {
    steps.recordatorios = { omitido: "presupuesto_d1" };
  } else {
    await step("recordatorios", () =>
      budget.run("recordatorios", () =>
        env.DB.batch([
          env.DB.prepare(
            `${OUTBOX_INSERT}
             SELECT 'pago_atascado', o.id, 'pago_atascado/' || o.id, ?1, ?1
               FROM orders o
              WHERE o.payment_method = 'mercado_pago' AND o.status = 'nuevo'
                AND o.paid_at IS NULL AND o.mp_in_progress_since < ?2`,
          ).bind(now.toISOString(), iso(now.getTime() - STUCK_PAYMENT_MS)),
          env.DB.prepare(
            `${OUTBOX_INSERT}
             SELECT 'recordatorio_reembolso', p.id,
                    'recordatorio_reembolso/' || p.id || '/' || p.refund_opened_at, ?1, ?1
               FROM mp_payments p
              WHERE p.refund_case = 'abierto' AND p.refund_opened_at < ?2`,
          ).bind(now.toISOString(), iso(now.getTime() - REFUND_REMINDER_MS)),
          ...(remind ? [queueReminders(env, now)] : []),
        ]),
      ),
    );
  }

  // 7. Lo que quedó pendiente, y con eso las alertas. Van antes de los correos
  // para que el de una alerta crítica salga en esta misma ejecución. Lo que no
  // se pudo medir se queda sin evaluar: no abre ni cierra nada.
  const backlogBefore = meter.used();
  const backlog = await step("pendientes", () => loadBacklog(env, now));
  const backlogD1 = meter.used().d1 - backlogBefore.d1;

  if (
    !budget.fitsLimit(
      budget.estimates.alertas,
      sumCosts(outboxFixed, budget.estimates.cierre_ejecucion),
    )
  ) {
    steps.alertas = { omitido: "presupuesto_d1" };
  } else {
    await step("alertas", async () => {
      steps.alertas = await budget.run("alertas", () =>
        evaluateAlerts(
          env,
          { backlog, mpRequests: meter.used().mercado_pago, mpErrors },
          repaired,
          now,
        ),
      );
    });
  }

  // 8. Outbox: lo que quepa bajo el umbral preventivo, nunca menos de los
  // correos reservados ni más de lo que admite el límite duro.
  await step("correos", async () => {
    const used = meter.used();
    const email = budget.estimates.correo;
    const closing = budget.estimates.cierre_ejecucion;
    const byD1 = Math.floor(
      (D1_PREVENTIVE - used.d1 - OUTBOX_FIXED_D1 - closing.d1) /
        Math.max(email.d1, 1),
    );
    const byHttp = Math.floor(
      (HTTP_PREVENTIVE -
        used.mercado_pago -
        used.resend -
        closing.mercado_pago -
        closing.resend) /
        Math.max(email.resend + email.mercado_pago, 1),
    );
    let limit = Math.min(
      DELIVERY_LIMIT,
      Math.max(OUTBOX_MIN_EMAILS, Math.min(byD1, byHttp)),
    );
    while (
      limit > 0 &&
      !budget.fitsLimit(sumCosts(outboxFixed, scaleCost(email, limit)), closing)
    ) {
      limit--;
    }

    const before = meter.used();
    const delivered = await deliverOutbox(env, now, limit);
    const after = meter.used();
    const attempted = delivered.sent + delivered.retrying + delivered.failed;
    if (attempted > 0) {
      // Por correo, sin las dos consultas fijas del outbox.
      budget.record("correo", {
        d1: Math.ceil((after.d1 - before.d1 - OUTBOX_FIXED_D1) / attempted),
        mercado_pago: 0,
        resend: Math.ceil((after.resend - before.resend) / attempted),
      });
    }
    steps.correos = {
      cupo: limit,
      enviados: delivered.sent,
      reintentando: delivered.retrying,
      fallidos: delivered.failed,
    };
  });

  // 9. El registro. Su propio lote va sumado a mano, porque se escribe en él.
  const finishedAt = new Date();
  const total = meter.used();
  const d1Queries = total.d1 + 1;
  const http = total.mercado_pago + total.resend;
  budget.record("cierre_ejecucion", {
    d1: backlogD1 + 1,
    mercado_pago: 0,
    resend: 0,
  });

  await step("registro", () =>
    env.DB.batch([
      env.DB.prepare(
        `INSERT INTO cron_runs (started_at, finished_at, d1_queries, d1_statements,
                                mp_requests, resend_requests, mp_errors, items,
                                steps, costs, backlog, errors)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)`,
      ).bind(
        now.toISOString(),
        finishedAt.toISOString(),
        d1Queries,
        meter.d1Statements + 2,
        total.mercado_pago,
        total.resend,
        mpErrors,
        items,
        JSON.stringify(steps),
        JSON.stringify(budget.observed),
        JSON.stringify(backlog ?? {}),
        JSON.stringify(errors),
      ),
      env.DB.prepare("DELETE FROM cron_runs WHERE started_at < ?1").bind(
        iso(now.getTime() - RUN_RETENTION_MS),
      ),
    ]),
  );

  const summary = {
    consultas_d1: d1Queries,
    mercado_pago: total.mercado_pago,
    resend: total.resend,
    conciliados: items,
    cancelados: cancelled,
    errores_mp: mpErrors,
    pendientes: backlog ?? {},
  };
  // Pasar del umbral preventivo no debería ocurrir: si ocurre, una estimación
  // se quedó corta. La alerta la abre la siguiente ejecución, que ya puede leer
  // el consumo completo de esta.
  if (d1Queries > D1_PREVENTIVE || http > HTTP_PREVENTIVE) {
    console.warn("cron_pagos_sobre_umbral", summary);
  }
  console.log("cron_pagos", summary);
  return summary;
};
