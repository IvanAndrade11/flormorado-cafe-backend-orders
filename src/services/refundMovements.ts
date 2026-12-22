import type { RefundMovementInput } from "@/schemas/admin";
import { findMpOrder } from "@/services/mpOrders";
import {
  loadMoneyState,
  planRefunds,
  refundStatements,
  stampGuard,
  type MpPaymentRow,
  type RefundMovementRow,
} from "@/services/mpRefunds";
import { nextAudit } from "@/services/mpSchedule";
import type { Env } from "@/types/env";
import {
  isPaidMpPayment,
  MP_PAYMENT_REFUNDED,
  type RefundCase,
} from "@/utils/constants";
import { computeRefund, projectedBalance } from "@/utils/refunds";

/** Las cifras de la cuenta, para que el panel explique la advertencia. */
export interface RefundFigures {
  adeudado: number;
  reembolsadoMp: number;
  declaradoSinConfirmar: number;
  devueltoFuera: number;
  condonado: number;
  saldoProyectado: number;
}

export type MovementFailure =
  | { code: "pedido_no_encontrado" }
  | { code: "pago_no_encontrado" }
  | { code: "movimiento_no_encontrado" }
  /** El dinero del pedido cambió desde que el panel lo leyó. */
  | { code: "pedido_cambio" }
  | { code: "pago_no_cobrado" }
  | { code: "sin_reembolso_abierto" }
  | { code: "correccion_invalida" }
  | { code: "correccion_negativa"; neto: number }
  | { code: "monto_supera_pago"; maximo: number }
  | {
      code: "saldo_proyectado_negativo";
      antes: RefundFigures;
      despues: RefundFigures;
    };

export interface MovementResult {
  ok: true;
  movimiento: number;
  situacion: RefundCase | null;
  saldo: number;
  /** El negocio dice que reembolsó en Mercado Pago: hay que ir a mirar. */
  verificar: boolean;
}

// Un pago que nunca se cobró no tiene nada que devolver.
const wasCharged = (payment: MpPaymentRow) =>
  isPaidMpPayment(payment.status, payment.status_detail) ||
  MP_PAYMENT_REFUNDED.includes(payment.status) ||
  payment.applied === 1 ||
  payment.refunded_amount > 0 ||
  payment.refund_case !== null;

const figuresOf = (
  refunded: number,
  movements: RefundMovementRow[],
): RefundFigures => {
  const state = computeRefund(refunded, movements);
  return {
    adeudado: state.owed,
    reembolsadoMp: refunded,
    declaradoSinConfirmar: state.declaredPending,
    devueltoFuera: state.external,
    condonado: state.condoned,
    saldoProyectado: projectedBalance(state),
  };
};

type NewMovement = Omit<RefundMovementRow, "id">;

/**
 * El movimiento que se va a guardar. En una corrección la clase sale del
 * original, nunca de la petición: así solo puede mover el importe que corrige.
 */
const buildMovement = (
  payment: MpPaymentRow,
  own: RefundMovementRow[],
  input: RefundMovementInput,
  at: string,
): NewMovement | MovementFailure => {
  const common = {
    payment_id: payment.id,
    note: input.nota ?? null,
    actor: "negocio" as const,
    created_at: at,
  };

  if ("corrige" in input) {
    const original = own.find((movement) => movement.id === input.corrige);
    if (!original) return { code: "movimiento_no_encontrado" };
    if (original.corrects_id !== null || original.kind === "intento_fallido") {
      return { code: "correccion_invalida" };
    }
    const net = own
      .filter((movement) => movement.corrects_id === original.id)
      .reduce((sum, movement) => sum + movement.amount, original.amount);
    if (net + input.monto < 0) {
      return { code: "correccion_negativa", neto: net };
    }
    return {
      ...common,
      kind: original.kind,
      amount: input.monto,
      corrects_id: original.id,
      mp_baseline: null,
      reason: null,
    };
  }

  if (input.tipo === "intento_fallido") {
    if (
      payment.refund_case !== "abierto" &&
      payment.refund_case !== "por_verificar"
    ) {
      return { code: "sin_reembolso_abierto" };
    }
    return {
      ...common,
      kind: "intento_fallido",
      amount: 0,
      corrects_id: null,
      mp_baseline: null,
      reason: null,
    };
  }

  return {
    ...common,
    kind: input.tipo,
    amount: input.monto,
    corrects_id: null,
    // Desde dónde empieza a contar lo que Mercado Pago confirme de esta
    // declaración: un reembolso anterior no la puede cubrir.
    mp_baseline: input.tipo === "declarado_mp" ? payment.refunded_amount : null,
    // Los otros motivos los abre el sistema.
    reason: input.tipo === "adeudado" ? "solicitud_cliente" : null,
  };
};

/**
 * Registra un movimiento de reembolso del negocio, o la corrección de uno.
 *
 * `version` es la versión del dinero (`mp_state_stamp`) que el panel tenía a la
 * vista. Si cambió, no se escribe nada y el panel recarga. Con eso un doble
 * clic no registra dos veces la misma devolución, y nadie decide sobre cifras
 * que Mercado Pago ya movió.
 *
 * Un movimiento que deja el **saldo proyectado** bajo cero (contando lo
 * declarado sin confirmar) devolvería de más: exige `confirmar`. No se bloquea,
 * porque puede haber motivos legítimos, y uno que acerca el saldo a cero, como
 * una corrección, pasa sin preguntar.
 */
export const registerRefundMovement = async (
  env: Env,
  orderId: string,
  paymentId: string,
  input: RefundMovementInput,
  now: Date,
): Promise<MovementResult | MovementFailure> => {
  const order = await findMpOrder(env, orderId);
  if (!order) return { code: "pedido_no_encontrado" };
  if (order.mp_state_stamp !== input.version) return { code: "pedido_cambio" };

  const money = await loadMoneyState(env, orderId);
  const payment = money.payments.find((row) => row.id === paymentId);
  if (!payment) return { code: "pago_no_encontrado" };
  if (!wasCharged(payment)) return { code: "pago_no_cobrado" };

  const at = now.toISOString();
  const own = money.movements.filter((row) => row.payment_id === paymentId);
  const movement = buildMovement(payment, own, input, at);
  if ("code" in movement) return movement;

  const movements: RefundMovementRow[] = [
    ...own,
    { ...movement, id: Number.MAX_SAFE_INTEGER },
  ];
  const before = figuresOf(payment.refunded_amount, own);
  const after = figuresOf(payment.refunded_amount, movements);

  // De un pago no se puede deber, ni devolver en un solo movimiento, más de lo
  // que se cobró: es un error al escribir el monto.
  if (movement.amount > 0) {
    const limit =
      movement.kind === "adeudado"
        ? payment.amount - before.adeudado
        : payment.amount;
    if (movement.amount > limit) {
      return { code: "monto_supera_pago", maximo: Math.max(0, limit) };
    }
  }

  if (
    after.saldoProyectado < 0 &&
    after.saldoProyectado < before.saldoProyectado &&
    !input.confirmar
  ) {
    return {
      code: "saldo_proyectado_negativo",
      antes: before,
      despues: after,
    };
  }

  const plan = planRefunds({
    payments: [
      {
        id: payment.id,
        amount: payment.amount,
        refunded: payment.refunded_amount,
        paid: isPaidMpPayment(payment.status, payment.status_detail),
      },
    ],
    stored: money.payments,
    movements,
    reasonFor: () => null,
    now,
  });
  const declared =
    movement.kind === "declarado_mp" && movement.corrects_id === null;
  for (const update of plan.updates) {
    if (movement.kind === "adeudado" && movement.corrects_id === null) {
      update.reason = "solicitud_cliente";
    }
    // Una declaración se verifica de inmediato. La ruta lo hace en segundo
    // plano; si no alcanza, el cron la toma en su siguiente pasada.
    if (declared) update.nextCheckAt = at;
  }

  // Un reembolso resuelto vuelve a empezar la vigilancia, igual que cuando lo
  // confirma Mercado Pago.
  const audit = plan.resolved ? nextAudit(0, now.getTime()) : null;
  const stamp = crypto.randomUUID();

  let results: D1Result<{ id: number }>[];
  try {
    results = await env.DB.batch<{ id: number }>([
      env.DB.prepare(
        `UPDATE orders
            SET mp_state_stamp = ?3,
                mp_audit_next_at = COALESCE(?4, mp_audit_next_at),
                mp_audit_step = COALESCE(?5, mp_audit_step)
          WHERE id = ?1 AND mp_state_stamp IS ?2`,
      ).bind(
        orderId,
        order.mp_state_stamp,
        stamp,
        audit?.at ? new Date(audit.at).toISOString() : null,
        audit?.step ?? null,
      ),
      env.DB.prepare(
        `INSERT INTO refund_movements (payment_id, kind, amount, corrects_id, mp_baseline,
                                       reason, note, actor, created_at)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9 WHERE ${stampGuard(10)}
         RETURNING id`,
      ).bind(
        movement.payment_id,
        movement.kind,
        movement.amount,
        movement.corrects_id,
        movement.mp_baseline,
        movement.reason,
        movement.note,
        movement.actor,
        movement.created_at,
        orderId,
        stamp,
      ),
      ...refundStatements(env, {
        orderId,
        stamp,
        plan,
        actor: "negocio",
        now,
        verified: false,
      }),
    ]);
  } catch (error) {
    // Los triggers de la `0014` repiten las reglas de las correcciones. Aquí
    // ya se comprobaron, así que solo se llega si algo escribió por otro lado.
    const message = error instanceof Error ? error.message : String(error);
    if (/correccion_(invalida|negativa)/.test(message)) {
      return { code: "pedido_cambio" };
    }
    throw error;
  }

  const id = results[1].results[0]?.id;
  if (results[0].meta.changes !== 1 || id === undefined) {
    return { code: "pedido_cambio" };
  }

  const [update] = plan.updates;
  return {
    ok: true,
    movimiento: id,
    situacion: update?.after.case ?? null,
    saldo: update?.after.balance ?? 0,
    verificar: declared,
  };
};
