import { D1_PREVENTIVE, HTTP_PREVENTIVE } from "@/services/cronBudget";
import { deliverOutbox, OUTBOX_INSERT } from "@/services/outbox";
import type { Env } from "@/types/env";
import {
  ALERT_KINDS,
  CRITICAL_ANOMALIES,
  MP_PAYMENT_PAID,
  sqlList,
  type AlertClass,
  type AlertKind,
  type AlertSeverity,
  type ChargeIssue,
} from "@/utils/constants";

/**
 * Alertas de pagos para el panel (`FMC-0049`). El cron evalúa las de condición
 * al final de cada ejecución, y cada evaluación da uno de **tres** resultados:
 *
 *   · `presente`: abre la alerta o la mantiene, y pone en cero la cuenta de
 *     evaluaciones limpias;
 *   · `ausente`: suma una evaluación limpia, y a la segunda seguida la cierra;
 *   · sin evaluar: no hay con qué saberlo (Mercado Pago no respondió, la lectura
 *     falló, no hubo consultas). La alerta y su cuenta quedan como estaban.
 *
 * Dos evaluaciones limpias son dos comprobaciones que salieron bien, no dos
 * pasadas del cron. Si la condición vuelve después de cerrada, es una
 * incidencia nueva: la llave única solo cubre las abiertas.
 */

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

/** Vencidos que se toleran sin alerta, si duran menos de dos ejecuciones. */
export const MAX_OVERDUE = 12;
/** Atraso desde el que importa que el más antiguo siga creciendo. */
export const GROWING_DELAY_MIN = 60;
/** Un pago aprobado que en este tiempo no llegó al pedido. */
export const UNREFLECTED_MS = 30 * MINUTE;
/** Un pedido abierto nunca pasa 6 horas sin revisión: 8 dan margen. */
export const UNRECONCILED_MS = 8 * HOUR;
/** Un reembolso declarado que Mercado Pago no refleja. */
export const UNCONFIRMED_MS = 24 * HOUR;
/** Una suscripción se consulta al menos cada 29 horas: dos perdidas y margen. */
export const SUBSCRIPTION_UNRECONCILED_MS = 60 * HOUR;
/** El cron de pagos corre cada 15 minutos: tres pasadas perdidas. */
export const CRON_SILENCE_MS = 45 * MINUTE;

const CLEAN_TO_CLOSE = 2;

// Filas por regla. Si una regla llena su cupo puede haber más sin leer, y
// entonces no se puede afirmar que una alerta abierta ya no aplica.
const ROWS_PER_RULE = 50;

const iso = (ms: number) => new Date(ms).toISOString();

export type Detail = Record<string, string | number | null>;

export interface Present {
  kind: AlertKind;
  ref: string;
  detail: Detail;
  severity?: AlertSeverity;
}

export interface OpenAlert {
  id: number;
  kind: string;
  ref: string;
}

export interface Backlog {
  [source: string]: { pendientes: number; atraso_min: number };
}

/** Lo que dejó una ejecución anterior en `cron_runs`. */
export interface PastRun {
  d1_queries: number;
  http: number;
  items: number;
  backlog: Backlog;
}

/** Lo que se sabe de la ejecución en curso; `null`, lo que no se pudo medir. */
export interface CurrentRun {
  backlog: Backlog | null;
  mpRequests: number;
  mpErrors: number;
}

export interface Decision {
  present: Present[];
  /** Alertas abiertas cuya condición ya no está, según una lectura completa. */
  absent: OpenAlert[];
}

const totalDue = (backlog: Backlog) =>
  Object.values(backlog).reduce((sum, item) => sum + item.pendientes, 0);

/**
 * Las reglas sobre el propio cron. Es una función pura. `past` va de la
 * ejecución más reciente a la más antigua; `pastErrors`, igual, con los errores
 * de las que sí consultaron a Mercado Pago.
 *
 * Una condición que pide varias ejecuciones seguidas y apenas empieza queda sin
 * evaluar: todavía no es alerta, pero tampoco cuenta como limpia. Con la alerta
 * ya abierta, basta con que siga mal para mantenerla.
 */
export const decideCronAlerts = (args: {
  current: CurrentRun;
  past: PastRun[];
  pastErrors: number[];
  open: OpenAlert[];
}): Decision => {
  const { current, past } = args;
  const decision: Decision = { present: [], absent: [] };
  const openOf = (kind: AlertKind, ref = "") =>
    args.open.find((alert) => alert.kind === kind && alert.ref === ref);

  const settle = (
    kind: AlertKind,
    ref: string,
    outcome: "mal" | "bien",
    sustained: boolean,
    detail: Detail,
  ) => {
    const open = openOf(kind, ref);
    if (outcome === "bien") {
      if (open) decision.absent.push(open);
    } else if (sustained || open) {
      decision.present.push({ kind, ref, detail });
    }
  };

  // Que esta ejecución llegue hasta aquí prueba que el cron corre.
  settle("cron_detenido", "", "bien", false, {});

  if (current.backlog) {
    const due = totalDue(current.backlog);
    settle(
      "cron_acumulacion",
      "",
      due > MAX_OVERDUE ? "mal" : "bien",
      past.length > 0 && totalDue(past[0].backlog) > MAX_OVERDUE,
      { pendientes: due },
    );

    // El más antiguo de cada categoría: detecta una que recibe trabajo más
    // rápido de lo que se procesa, aunque nunca pase del tope de vencidos.
    const sources = new Set([
      ...Object.keys(current.backlog),
      ...args.open
        .filter((alert) => alert.kind === "cron_atraso_creciente")
        .map((alert) => alert.ref),
    ]);
    for (const source of sources) {
      const delays = [current.backlog, ...past.map((run) => run.backlog)].map(
        (backlog) => backlog[source]?.atraso_min ?? 0,
      );
      // Se abre si el atraso creció en tres ejecuciones seguidas, y no se cierra
      // hasta que baje del límite: uno que dejó de crecer sigue siendo atraso.
      settle(
        "cron_atraso_creciente",
        source,
        delays[0] > GROWING_DELAY_MIN ? "mal" : "bien",
        past.length >= 3 &&
          delays[0] > delays[1] &&
          delays[1] > delays[2] &&
          delays[2] > delays[3],
        {
          categoria: source,
          atraso_min: delays[0],
          pendientes: current.backlog[source]?.pendientes ?? 0,
        },
      );
    }
  }

  // Sin consultas a Mercado Pago no se sabe si ya responde.
  if (current.mpRequests > 0) {
    settle(
      "cron_errores_mp",
      "",
      current.mpErrors > 0 ? "mal" : "bien",
      args.pastErrors.length >= 2 &&
        args.pastErrors.slice(0, 2).every((errors) => errors > 0),
      { errores: current.mpErrors },
    );
  }

  // Se mira la ejecución anterior, que ya tiene su consumo completo. Una sin
  // trabajo no dice nada de las estimaciones.
  const last = past[0];
  if (last) {
    const over = last.d1_queries > D1_PREVENTIVE || last.http > HTTP_PREVENTIVE;
    if (over || last.items > 0) {
      settle("cron_sobre_umbral", "", over ? "mal" : "bien", true, {
        consultas_d1: last.d1_queries,
        peticiones: last.http,
      });
    }
  }

  return decision;
};

interface RuleRow {
  ref: string;
  order_id: string | null;
  subscription_id?: string;
  since: string | null;
  amount: number | null;
  info: string | null;
}

// Las condiciones que se leen de lo guardado. Cada una devuelve lo que está mal
// ahora mismo; lo que no aparece, ya no lo está. Leer lo guardado basta: estos
// datos solo cambian con una consulta a Mercado Pago que salió bien o con un
// movimiento del negocio, así que un error de red nunca las despeja.
const STORED_RULES: {
  kind: AlertKind;
  sql: string;
  since: (now: number) => string | null;
}[] = [
  {
    // Aprobado y sin efecto: ni pagó el pedido ni quedó por devolver.
    kind: "pago_sin_reflejar",
    sql: `SELECT p.id AS ref, p.order_id, p.updated_at AS since, p.amount, p.status AS info
            FROM mp_payments p
           WHERE p.applied = 0 AND p.refund_case IS NULL
             AND (p.status IN (${sqlList(MP_PAYMENT_PAID)}) OR p.status_detail = 'accredited')
             AND p.updated_at < ?1`,
    since: (now) => iso(now - UNREFLECTED_MS),
  },
  {
    kind: "pedido_sin_conciliar",
    sql: `SELECT o.id AS ref, o.id AS order_id,
                 COALESCE(o.mp_last_successful_check_at, o.created_at) AS since,
                 o.total AS amount, NULL AS info
            FROM orders o
           WHERE o.payment_method = 'mercado_pago' AND o.status = 'nuevo'
             AND o.paid_at IS NULL AND o.mp_order_id IS NOT NULL
             AND COALESCE(o.mp_last_successful_check_at, o.created_at) < ?1`,
    since: (now) => iso(now - UNRECONCILED_MS),
  },
  {
    // En un pedido cerrado la incidencia es un evento y se avisa al escribirla
    // (`anomalyAlertStatements`).
    kind: "incidencia_mp",
    sql: `SELECT o.id AS ref, o.id AS order_id, o.mp_anomaly_at AS since,
                 o.total AS amount, o.mp_anomaly AS info
            FROM orders o
           WHERE o.payment_method = 'mercado_pago' AND o.status = 'nuevo'
             AND o.paid_at IS NULL AND o.mp_anomaly IS NOT NULL`,
    since: () => null,
  },
  {
    kind: "reembolso_excedido",
    sql: `SELECT p.id AS ref, p.order_id, p.refund_updated_at AS since,
                 -p.refund_balance AS amount, NULL AS info
            FROM mp_payments p
           WHERE p.refund_case = 'excedido'`,
    since: () => null,
  },
  {
    // Lo confirmado cubre primero la declaración más antigua, así que lo
    // pendiente está siempre en las últimas: si suma más que lo declarado en
    // las últimas 24 horas, alguna anterior sigue sin reflejarse.
    kind: "reembolso_sin_confirmar",
    sql: `SELECT p.id AS ref, p.order_id, p.refund_updated_at AS since,
                 p.refund_declared_pending AS amount, NULL AS info
            FROM mp_payments p
           WHERE p.refund_case IS NOT NULL AND p.refund_declared_pending > 0
             AND p.refund_declared_pending > (
             SELECT COALESCE(SUM(m.amount), 0) FROM refund_movements m
              WHERE m.payment_id = p.id AND m.kind = 'declarado_mp'
                AND COALESCE((SELECT o.created_at FROM refund_movements o
                               WHERE o.id = m.corrects_id), m.created_at) >= ?1)`,
    since: (now) => iso(now - UNCONFIRMED_MS),
  },
  {
    // El dinero de un mes entró y no hay pedido que despachar.
    kind: "cobro_sin_pedido",
    sql: `SELECT c.id AS ref, NULL AS order_id, c.subscription_id, c.updated_at AS since,
                 c.amount, NULL AS info
            FROM subscription_charges c
           WHERE c.order_id IS NULL AND c.issue IS NULL
             AND (c.payment_status IN (${sqlList(MP_PAYMENT_PAID)})
                  OR c.payment_status_detail = 'accredited')
             AND c.updated_at < ?1`,
    since: (now) => iso(now - UNREFLECTED_MS),
  },
  {
    kind: "suscripcion_sin_conciliar",
    sql: `SELECT s.id AS ref, NULL AS order_id, s.id AS subscription_id,
                 COALESCE(s.last_successful_check_at, s.created_at) AS since,
                 s.amount, s.status AS info
            FROM subscriptions s
           WHERE s.status != 'cancelada'
             AND COALESCE(s.last_successful_check_at, s.created_at) < ?1`,
    since: (now) => iso(now - SUBSCRIPTION_UNRECONCILED_MS),
  },
];

const parseBacklog = (text: string): Backlog => {
  try {
    return JSON.parse(text) as Backlog;
  } catch {
    return {};
  }
};

/** Abre la alerta, o actualiza la que ya está abierta. */
const presentStatement = (env: Env, alert: Present, at: string) => {
  const rule = ALERT_KINDS[alert.kind];
  return env.DB.prepare(
    `INSERT INTO alerts (kind, ref, severity, class, detail,
                         first_detected_at, last_detected_at, last_evaluated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6, ?6)
     ON CONFLICT (kind, ref) WHERE resolved_at IS NULL DO UPDATE
        SET severity = excluded.severity, detail = excluded.detail,
            last_detected_at = excluded.last_detected_at,
            last_evaluated_at = excluded.last_evaluated_at,
            clean_evaluations = 0`,
  ).bind(
    alert.kind,
    alert.ref,
    alert.severity ?? rule.severity,
    rule.class,
    JSON.stringify(alert.detail),
    at,
  );
};

/** Una evaluación limpia; a la segunda seguida, la alerta se cierra. */
const absentStatement = (env: Env, alert: OpenAlert, at: string) =>
  env.DB.prepare(
    `UPDATE alerts
        SET clean_evaluations = clean_evaluations + 1, last_evaluated_at = ?2,
            resolved_at = CASE WHEN clean_evaluations + 1 >= ${CLEAN_TO_CLOSE} THEN ?2 END,
            resolved_by = CASE WHEN clean_evaluations + 1 >= ${CLEAN_TO_CLOSE} THEN 'sistema' END
      WHERE id = ?1 AND resolved_at IS NULL AND class = 'condicion'`,
  ).bind(alert.id, at);

/**
 * Encola el correo de toda alerta crítica abierta que no lo tenga: uno por
 * incidencia. La llave lleva la fecha además del `id` porque Resend la recuerda
 * por cuenta, y la base local y la de producción numeran cada una desde 1.
 */
const criticalEmailStatement = (env: Env, at: string) =>
  env.DB.prepare(
    `${OUTBOX_INSERT}
     SELECT 'alerta_critica', CAST(a.id AS TEXT),
            'alerta_critica/' || a.id || '/' || a.first_detected_at, ?1, ?1
       FROM alerts a
      WHERE a.resolved_at IS NULL AND a.severity = 'critica' AND a.email_sent_at IS NULL`,
  ).bind(at);

/**
 * Evalúa todas las alertas de condición y guarda el resultado: una lectura y,
 * si hay algo que anotar, una escritura. Si la lectura falla, lanza el error y
 * ninguna alerta cambia.
 */
export const evaluateAlerts = async (
  env: Env,
  current: CurrentRun,
  /** Pedidos que habían perdido su próxima revisión y se acaban de reparar. */
  repaired: string[],
  now: Date,
) => {
  const time = now.getTime();
  const at = now.toISOString();

  const results = await env.DB.batch([
    env.DB.prepare(
      "SELECT id, kind, ref FROM alerts WHERE resolved_at IS NULL AND class = 'condicion'",
    ),
    env.DB.prepare(
      `SELECT d1_queries, mp_requests + resend_requests AS http, items, backlog
         FROM cron_runs ORDER BY id DESC LIMIT 3`,
    ),
    env.DB.prepare(
      `SELECT mp_errors FROM cron_runs
        WHERE mp_requests > 0 ORDER BY id DESC LIMIT 2`,
    ),
    ...STORED_RULES.map((rule) => {
      const since = rule.since(time);
      const statement = env.DB.prepare(`${rule.sql} LIMIT ${ROWS_PER_RULE}`);
      return since === null ? statement : statement.bind(since);
    }),
  ]);

  const open = results[0].results as unknown as OpenAlert[];
  const past = (
    results[1].results as unknown as (Omit<PastRun, "backlog"> & {
      backlog: string;
    })[]
  ).map((run) => ({ ...run, backlog: parseBacklog(run.backlog) }));
  const pastErrors = (
    results[2].results as unknown as { mp_errors: number }[]
  ).map((run) => run.mp_errors);

  const { present, absent } = decideCronAlerts({
    current,
    past,
    pastErrors,
    open,
  });

  STORED_RULES.forEach((rule, index) => {
    const rows = results[index + 3].results as unknown as RuleRow[];
    const found = new Set(rows.map((row) => row.ref));
    for (const row of rows) {
      present.push({
        kind: rule.kind,
        ref: row.ref,
        detail: {
          pedido: row.order_id,
          ...(row.subscription_id ? { suscripcion: row.subscription_id } : {}),
          desde: row.since,
          monto: row.amount,
          ...(row.info ? { dato: row.info } : {}),
        },
      });
    }
    if (rule.kind === "pedido_sin_conciliar") {
      for (const id of repaired) {
        if (found.has(id)) continue;
        found.add(id);
        present.push({
          kind: rule.kind,
          ref: id,
          detail: { pedido: id, dato: "sin_proxima_revision" },
        });
      }
    }
    if (rows.length < ROWS_PER_RULE) {
      absent.push(
        ...open.filter(
          (alert) => alert.kind === rule.kind && !found.has(alert.ref),
        ),
      );
    }
  });

  if (present.length > 0 || absent.length > 0) {
    await env.DB.batch([
      ...present.map((alert) => presentStatement(env, alert, at)),
      ...absent.map((alert) => absentStatement(env, alert, at)),
      criticalEmailStatement(env, at),
    ]);
  }

  return { presentes: present.length, ausentes: absent.length };
};

/**
 * El aviso de que un pedido **cerrado** cambió: un pago que dejó de estar
 * aprobado (un contracargo), un reembolso que retrocede… Va en el mismo lote que
 * escribe la incidencia y solo cuando es nueva, que es cuando `mp_anomaly_at`
 * queda en `now`. Así, cerrada por una persona, no se vuelve a abrir mientras
 * la incidencia siga siendo la misma.
 */
export const anomalyAlertStatements = (
  env: Env,
  orderId: string,
  anomaly: string,
  now: Date,
): D1PreparedStatement[] => {
  const at = now.toISOString();
  return [
    env.DB.prepare(
      `INSERT INTO alerts (kind, ref, severity, class, detail,
                           first_detected_at, last_detected_at)
       SELECT 'cambio_en_pedido_cerrado', o.id, ?3, 'evento', ?4, ?2, ?2
         FROM orders o
        WHERE o.id = ?1 AND o.mp_anomaly = ?5 AND o.mp_anomaly_at = ?2
          AND (o.status != 'nuevo' OR o.paid_at IS NOT NULL)
       ON CONFLICT (kind, ref) WHERE resolved_at IS NULL DO UPDATE
          SET severity = CASE WHEN severity = 'critica' THEN severity ELSE excluded.severity END,
              detail = excluded.detail,
              last_detected_at = excluded.last_detected_at`,
    ).bind(
      orderId,
      at,
      CRITICAL_ANOMALIES.includes(anomaly) ? "critica" : "aviso",
      JSON.stringify({ pedido: orderId, desde: at, dato: anomaly }),
      anomaly,
    ),
    criticalEmailStatement(env, at),
  ];
};

/**
 * Llegó dinero para un pedido que nunca mostró su enlace de pago. Una sola vez
 * por pago: Mercado Pago repite sus avisos, y uno repetido no es otra
 * incidencia aunque la primera ya esté cerrada.
 */
export const openOrphanPaymentAlert = async (
  env: Env,
  payment: { id: string; orderId: string; amount: number | null },
  now: Date,
) => {
  const known = await env.DB.prepare(
    "SELECT 1 AS n FROM alerts WHERE kind = 'pago_sin_orden' AND ref = ?1",
  )
    .bind(payment.id)
    .first();
  if (known) return;

  const at = now.toISOString();
  await env.DB.batch([
    presentStatement(
      env,
      {
        kind: "pago_sin_orden",
        ref: payment.id,
        detail: { pedido: payment.orderId, desde: at, monto: payment.amount },
      },
      at,
    ),
    criticalEmailStatement(env, at),
  ]);
  await deliverOutbox(env, now);
};

/**
 * Un cobro mensual aprobado que una persona tiene que mirar. Va en el lote de
 * quien marca el cobro, y solo se abre una vez: un cobro ya marcado no se
 * vuelve a procesar.
 */
export const chargeAlertStatements = (
  env: Env,
  charge: {
    chargeId: string;
    subscriptionId: string;
    /** El pedido que creó, si lo creó. */
    orderId: string | null;
    amount: number;
    issue: ChargeIssue;
  },
  now: Date,
): D1PreparedStatement[] => {
  const at = now.toISOString();
  return [
    presentStatement(
      env,
      {
        kind: "cobro_suscripcion",
        ref: charge.chargeId,
        detail: {
          pedido: charge.orderId,
          suscripcion: charge.subscriptionId,
          desde: at,
          monto: charge.amount,
          dato: charge.issue,
        },
      },
      at,
    ),
    criticalEmailStatement(env, at),
  ];
};

/**
 * Si el cambio de un pedido cerrado sigue sin que nadie lo revise. Mientras
 * tanto el pedido se vuelve a consultar; cuando una persona cierra la alerta,
 * ya no hace falta, aunque Mercado Pago siga respondiendo lo mismo.
 */
export const hasOpenChangeAlert = async (env: Env, orderId: string) =>
  (await env.DB.prepare(
    `SELECT 1 AS n FROM alerts
      WHERE kind = 'cambio_en_pedido_cerrado' AND ref = ?1 AND resolved_at IS NULL`,
  )
    .bind(orderId)
    .first()) !== null;

/**
 * Comprueba desde el cron de cada hora que el de pagos siga corriendo: si se
 * detiene, o muere siempre antes de registrarse, no puede avisar de sí mismo.
 * El correo también sale de aquí, porque quien vacía el outbox es justo el que
 * no está corriendo. La alerta la cierra el propio cron de pagos cuando vuelve.
 *
 * Sin ninguna ejecución registrada se cuenta desde la revisión más vencida; si
 * tampoco hay, no hay con qué saberlo.
 */
export const checkPaymentsCron = async (env: Env, now: Date = new Date()) => {
  const row = await env.DB.prepare(
    `SELECT COALESCE((SELECT MAX(started_at) FROM cron_runs),
                     (SELECT MIN(mp_next_check_at) FROM orders
                       WHERE mp_next_check_at IS NOT NULL)) AS last`,
  ).first<{ last: string | null }>();
  if (!row?.last) return { detenido: false };

  const silence = now.getTime() - Date.parse(row.last);
  if (silence <= CRON_SILENCE_MS) return { detenido: false };

  const at = now.toISOString();
  console.error("cron_pagos_detenido", { desde: row.last });
  await env.DB.batch([
    presentStatement(
      env,
      {
        kind: "cron_detenido",
        ref: "",
        detail: { desde: row.last, atraso_min: Math.round(silence / MINUTE) },
      },
      at,
    ),
    criticalEmailStatement(env, at),
  ]);
  await deliverOutbox(env, now);
  return { detenido: true };
};

// --- Panel -------------------------------------------------------------------

export interface AlertRow {
  id: number;
  kind: string;
  ref: string;
  severity: AlertSeverity;
  class: AlertClass;
  detail: string | null;
  first_detected_at: string;
  last_detected_at: string;
  last_evaluated_at: string | null;
  acknowledged_at: string | null;
  resolved_at: string | null;
  resolved_by: "sistema" | "negocio" | null;
  resolution_note: string | null;
  /** El pedido del que trata, para abrirlo desde la alerta. */
  order_id: string | null;
}

const ALERT_COLUMNS = `a.id, a.kind, a.ref, a.severity, a.class, a.detail,
  a.first_detected_at, a.last_detected_at, a.last_evaluated_at,
  a.acknowledged_at, a.resolved_at, a.resolved_by, a.resolution_note,
  json_extract(a.detail, '$.pedido') AS order_id`;

const toAlert = ({ detail, ...row }: AlertRow) => ({
  ...row,
  detail: detail ? (JSON.parse(detail) as Detail) : {},
});

export const ALERT_STATES = ["abiertas", "cerradas", "todas"] as const;
export type AlertState = (typeof ALERT_STATES)[number];

const STATE_FILTER: Record<AlertState, string> = {
  abiertas: "a.resolved_at IS NULL",
  cerradas: "a.resolved_at IS NOT NULL",
  todas: "1 = 1",
};

/**
 * Las alertas para el panel: las críticas primero entre las abiertas y, en todo
 * lo demás, la más reciente. `abiertas` y `sinVer` no dependen del filtro: son
 * los contadores de la pestaña.
 */
export const listAlerts = async (
  env: Env,
  args: { state: AlertState; limit: number; offset: number },
) => {
  const where = STATE_FILTER[args.state];
  const [rows, totals] = await env.DB.batch([
    env.DB.prepare(
      `SELECT ${ALERT_COLUMNS} FROM alerts a
        WHERE ${where}
        ORDER BY (a.resolved_at IS NULL AND a.severity = 'critica') DESC,
                 a.first_detected_at DESC, a.id DESC
        LIMIT ?1 OFFSET ?2`,
    ).bind(args.limit, args.offset),
    env.DB.prepare(
      `SELECT (SELECT COUNT(*) FROM alerts a WHERE ${where}) AS total,
              COUNT(*) AS open,
              COALESCE(SUM(acknowledged_at IS NULL), 0) AS unseen
         FROM alerts WHERE resolved_at IS NULL`,
    ),
  ]);
  const counts = totals.results[0] as unknown as {
    total: number;
    open: number;
    unseen: number;
  };

  return {
    alerts: (rows.results as unknown as AlertRow[]).map(toAlert),
    total: counts.total,
    open: counts.open,
    unseen: counts.unseen,
  };
};

/** Las alertas abiertas de un pedido o de sus pagos. */
export const listOrderAlerts = async (env: Env, orderId: string) => {
  const { results } = await env.DB.prepare(
    `SELECT ${ALERT_COLUMNS} FROM alerts a
      WHERE a.resolved_at IS NULL AND json_extract(a.detail, '$.pedido') = ?1
      ORDER BY a.severity = 'critica' DESC, a.first_detected_at DESC, a.id DESC`,
  )
    .bind(orderId)
    .all<AlertRow>();
  return results.map(toAlert);
};

/** El negocio la vio. No la cierra. */
export const acknowledgeAlert = async (env: Env, id: number, now: Date) => {
  const { meta } = await env.DB.prepare(
    `UPDATE alerts SET acknowledged_at = COALESCE(acknowledged_at, ?2) WHERE id = ?1`,
  )
    .bind(id, now.toISOString())
    .run();
  return meta.changes === 1;
};

export type ResolutionFailure =
  "alerta_no_encontrada" | "alerta_cerrada" | "alerta_de_condicion";

/**
 * El negocio cierra una alerta de evento, con una nota. Una de condición no se
 * puede cerrar a mano: seguiría siendo cierta, y se volvería a abrir sola en la
 * siguiente pasada.
 */
export const resolveAlert = async (
  env: Env,
  id: number,
  note: string,
  now: Date,
): Promise<ResolutionFailure | null> => {
  const at = now.toISOString();
  const { meta } = await env.DB.prepare(
    `UPDATE alerts
        SET resolved_at = ?2, resolved_by = 'negocio', resolution_note = ?3,
            acknowledged_at = COALESCE(acknowledged_at, ?2)
      WHERE id = ?1 AND class = 'evento' AND resolved_at IS NULL`,
  )
    .bind(id, at, note)
    .run();
  if (meta.changes === 1) return null;

  const row = await env.DB.prepare(
    "SELECT resolved_at FROM alerts WHERE id = ?1",
  )
    .bind(id)
    .first<{ resolved_at: string | null }>();
  if (!row) return "alerta_no_encontrada";
  return row.resolved_at ? "alerta_cerrada" : "alerta_de_condicion";
};
