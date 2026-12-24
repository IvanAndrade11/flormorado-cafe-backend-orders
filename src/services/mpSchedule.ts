import {
  SUBSCRIPTION_PENDING_MS,
  type RefundCase,
  type SubscriptionStatus,
} from "@/utils/constants";

/**
 * Calendario de conciliación de Mercado Pago (`FMC-0049`). Todo lo de aquí es
 * puro: recibe la hora y el azar, así que se puede razonar (y probar) sin D1.
 *
 * Tres reglas sostienen el calendario:
 *
 *   · **La variación va en el intervalo**, contado desde la revisión que de
 *     verdad ocurrió, nunca en la edad del pedido: así dos revisiones no
 *     pueden quedar a más de `MAX_GAP_MS`.
 *   · **La cancelación nunca se adelanta.** El cierre se programa exacto a las
 *     26 horas, sin variación, y quien cancela vuelve a comprobar la hora real.
 *   · **Ninguna revisión de rutina cae entre el vencimiento y el cierre.** Esas
 *     dos horas son la gracia de un pago que empezó justo antes de vencer.
 */

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

// Un pedido de Mercado Pago se puede empezar a pagar durante 24 horas: a esa
// hora vence su orden en Mercado Pago. Vencer el enlace no cancela el pedido
// por sí solo; eso depende de si hay un pago en curso.
export const PAYMENT_WINDOW_MS = 24 * HOUR;

// Margen entre el vencimiento y la cancelación: un pago que empezó justo antes
// de vencer puede tardar en aparecer en la orden.
export const CANCEL_GRACE_MS = 2 * HOUR;

/** Hasta cuándo se puede empezar a pagar. */
export const paymentDeadline = (createdAt: string) =>
  Date.parse(createdAt) + PAYMENT_WINDOW_MS;

/** Desde cuándo se puede cancelar un pedido sin pagar: nunca antes. */
export const closingTime = (createdAt: string) =>
  paymentDeadline(createdAt) + CANCEL_GRACE_MS;

// ±20 %: suficiente para que, cuando Mercado Pago vuelve de una caída, los
// reintentos no caigan todos en la misma pasada del cron.
const JITTER = 0.2;

export type Random = () => number;

/** `ms` con una variación de ±20 %. */
export const jitter = (ms: number, random: Random = Math.random) =>
  Math.round(ms * (1 - JITTER + 2 * JITTER * random()));

// Espera antes de cada reintento por error: 15 min, 30 min, 1 h y de ahí en
// adelante cada 2 h.
const RETRY_MS = [15, 30, 60, 120].map((minutes) => minutes * MINUTE);

/** Espera, con variación, antes del intento número `attempt` (desde 1). */
export const retryDelay = (attempt: number, random: Random = Math.random) =>
  jitter(RETRY_MS[Math.min(Math.max(attempt, 1), RETRY_MS.length) - 1], random);

// Entre dos revisiones de un pedido abierto nunca pasan más de 6 horas.
const MAX_GAP_MS = 6 * HOUR;

// La última revisión de rutina posible, si la siguiente cayera después del
// vencimiento y el cierre quedara a más de `MAX_GAP_MS`.
const LAST_ROUTINE_BEFORE_EXPIRY_MS = 30 * MINUTE;

// Intervalo de rutina según la edad del pedido. Sin variación da revisiones a
// los 30 min, 2 h, 6 h, 11 h, 16 h y 21 h, y el cierre a las 26 h.
const routineInterval = (ageMs: number) =>
  ageMs < 15 * MINUTE
    ? 30 * MINUTE
    : ageMs < HOUR
      ? 90 * MINUTE
      : ageMs < 3 * HOUR
        ? 4 * HOUR
        : 5 * HOUR;

// Un pago en curso se mira cada 15 minutos la primera hora y después cada
// hora, sin variación: va al ritmo del cron.
const IN_PROGRESS_FAST_MS = 15 * MINUTE;
const IN_PROGRESS_SLOW_MS = HOUR;

// Algo que no cuadra no se arregla solo: basta con volver a mirar cada 2 horas
// mientras una persona lo revisa.
const ANOMALY_RECHECK_MS = 2 * HOUR;

// Recordatorio de pago al comprador: una hora después del pedido, si quedan al
// menos dos para pagarlo. Solo de 8 a. m. a 7 p. m. de Colombia, que está en
// UTC-5 todo el año; un pedido de la noche lo recibe en la mañana.
const REMINDER_DELAY_MS = HOUR;
const REMINDER_MIN_LEFT_MS = 2 * HOUR;
const REMINDER_FROM_HOUR = 8;
const REMINDER_UNTIL_HOUR = 19;
const COLOMBIA_OFFSET_MS = 5 * HOUR;

export const isReminderHour = (now: Date) => {
  const hour = new Date(now.getTime() - COLOMBIA_OFFSET_MS).getUTCHours();
  return hour >= REMINDER_FROM_HOUR && hour < REMINDER_UNTIL_HOUR;
};

/** Entre qué horas se creó un pedido al que ya le toca su recordatorio. */
export const reminderWindow = (now: Date) => ({
  createdAfter: now.getTime() - (PAYMENT_WINDOW_MS - REMINDER_MIN_LEFT_MS),
  createdBefore: now.getTime() - REMINDER_DELAY_MS,
});

export type CheckKind = "en_curso" | "incierto" | "cierre" | "rutina";

export interface CheckPlan {
  kind: CheckKind;
  at: number;
}

export interface PlanInput {
  createdAt: string;
  /** Sigue en `nuevo` y sin pagar después de esta revisión. */
  active: boolean;
  hasMpOrder: boolean;
  /** Mercado Pago reporta un pago que todavía puede terminar aprobado. */
  inProgress: boolean;
  /** La orden de Mercado Pago ya no acepta pagos. */
  mpClosed: boolean;
  inProgressSince: number | null;
  /** Hay algo que una persona tiene que mirar. */
  anomaly: boolean;
  now: number;
  random?: Random;
}

/**
 * La próxima revisión de un pedido después de una consulta que terminó bien, o
 * `null` si no necesita más conciliación: está pagado o cancelado, sin pagos
 * en curso ni incidencias. Un pedido cerrado vuelve a tener revisión si llega
 * un aviso o aparece una incidencia; su vigilancia posterior va aparte.
 */
export const planNextCheck = (input: PlanInput): CheckPlan | null => {
  const { now } = input;
  const random = input.random ?? Math.random;

  if (input.anomaly) {
    return { kind: "incierto", at: now + jitter(ANOMALY_RECHECK_MS, random) };
  }

  // Manda el calendario de pagos en curso, por más vieja que sea la orden.
  if (input.inProgress) {
    const since = input.inProgressSince ?? now;
    return {
      kind: "en_curso",
      at:
        now + (now - since < HOUR ? IN_PROGRESS_FAST_MS : IN_PROGRESS_SLOW_MS),
    };
  }

  if (!input.active) return null;

  const closing = closingTime(input.createdAt);
  // Ya se puede cancelar: queda vencido hasta que el cron lo cancele.
  if (now >= closing) return { kind: "cierre", at: now };
  // Sin orden de Mercado Pago nadie vio un enlace, y con la orden cerrada
  // nadie puede pagar: no hay nada que mirar hasta el cierre.
  if (!input.hasMpOrder || input.mpClosed) {
    return { kind: "cierre", at: closing };
  }

  const expiry = paymentDeadline(input.createdAt);
  const age = now - Date.parse(input.createdAt);
  const next = now + Math.min(jitter(routineInterval(age), random), MAX_GAP_MS);

  if (next < expiry) return { kind: "rutina", at: next };
  // La siguiente caería después del vencimiento: si el cierre queda a 6 horas
  // o menos, la siguiente es el cierre; si no, una última de rutina antes de
  // vencer, para no dejar un hueco mayor.
  if (closing - now <= MAX_GAP_MS) return { kind: "cierre", at: closing };
  return { kind: "rutina", at: expiry - LAST_ROUTINE_BEFORE_EXPIRY_MS };
};

/** La revisión después de una consulta que no sirvió. */
export const planRetry = (
  attempt: number,
  now: number,
  random: Random = Math.random,
): CheckPlan => ({ kind: "incierto", at: now + retryDelay(attempt, random) });

// Un reembolso abierto se verifica cada 6 horas. Uno que el negocio declaró
// hecho se verifica de inmediato (al registrarlo), a la hora y después cada 6
// horas; si a las 24 sigue sin reflejarse, hay alerta.
const REFUND_OPEN_MS = 6 * HOUR;
const REFUND_DECLARED_FIRST_MS = HOUR;

/** La próxima verificación del reembolso de un pago, o `null` si no hace falta. */
export const planRefundCheck = (
  refundCase: RefundCase | null,
  latestDeclarationAt: string | null,
  now: number,
  random: Random = Math.random,
): number | null => {
  if (refundCase === "abierto") return now + jitter(REFUND_OPEN_MS, random);
  if (refundCase === "por_verificar") {
    const recent =
      latestDeclarationAt !== null &&
      now - Date.parse(latestDeclarationAt) < REFUND_DECLARED_FIRST_MS;
    return (
      now + jitter(recent ? REFUND_DECLARED_FIRST_MS : REFUND_OPEN_MS, random)
    );
  }
  return null;
};

// Vigilancia posterior al cierre: una revisión al día y otra a la semana.
const AUDIT_INTERVALS_MS = [DAY, 6 * DAY];

export interface AuditPlan {
  step: number;
  at: number | null;
}

/**
 * La siguiente revisión de vigilancia. Desde el paso 0 (sin programar) va a
 * +1 día; desde el 1, a +6 días más (la semana); desde el 2, ninguna.
 */
export const nextAudit = (
  step: number,
  now: number,
  random: Random = Math.random,
): AuditPlan => {
  if (step >= AUDIT_INTERVALS_MS.length) return { step: 3, at: null };
  return {
    step: step + 1,
    at: now + jitter(AUDIT_INTERVALS_MS[step], random),
  };
};

// --- Suscripciones -------------------------------------------------------------

// Todo cambio llega también por un aviso de Mercado Pago; esto cubre el que se
// pierde. Un cobro se busca una hora después de su fecha y, si no aparece, cada
// 6 horas; el resto del mes basta con mirar una vez al día.
const SUBSCRIPTION_DAILY_MS = DAY;
const CHARGE_DELAY_MS = HOUR;
const CHARGE_RECHECK_MS = 6 * HOUR;
const PENDING_FIRST_MS = 30 * MINUTE;
const PENDING_RECHECK_MS = 6 * HOUR;

export interface SubscriptionPlanInput {
  status: SubscriptionStatus;
  createdAt: string;
  cancelledAt: string | null;
  nextPaymentDate: string | null;
  /** Mercado Pago ya creó la autorización de cobro. */
  hasPreapproval: boolean;
  now: number;
  random?: Random;
}

/**
 * La próxima consulta de una suscripción, o `null` si ya no hace falta. Una
 * cancelada se mira al día y a la semana: un cobro que ya iba en camino puede
 * aprobarse después, y ese dinero necesita un pedido.
 */
export const planSubscriptionCheck = (
  input: SubscriptionPlanInput,
): number | null => {
  const { now } = input;
  const random = input.random ?? Math.random;

  if (input.status === "cancelada") {
    if (!input.hasPreapproval || !input.cancelledAt) return null;
    const since = Date.parse(input.cancelledAt);
    return (
      [DAY, 7 * DAY].map((ms) => since + ms).find((at) => at > now) ?? null
    );
  }

  if (input.status === "pendiente") {
    const created = Date.parse(input.createdAt);
    const closing = created + SUBSCRIPTION_PENDING_MS;
    // Ya se puede cerrar: queda vencida hasta que el cron la cierre.
    if (now >= closing) return now;
    if (!input.hasPreapproval) return closing;
    const wait = now - created < HOUR ? PENDING_FIRST_MS : PENDING_RECHECK_MS;
    return Math.min(now + jitter(wait, random), closing);
  }

  const daily = now + jitter(SUBSCRIPTION_DAILY_MS, random);
  if (input.status === "pausada" || !input.nextPaymentDate) return daily;

  const charge = Date.parse(input.nextPaymentDate) + CHARGE_DELAY_MS;
  if (Number.isNaN(charge)) return daily;
  return charge > now
    ? Math.min(charge, daily)
    : now + jitter(CHARGE_RECHECK_MS, random);
};
