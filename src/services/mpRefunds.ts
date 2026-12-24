import { planRefundCheck, type Random } from "@/services/mpSchedule";
import type { Env } from "@/types/env";
import type {
  OrderActor,
  RefundCase,
  RefundReason,
  RefundStatus,
} from "@/utils/constants";
import {
  computeRefund,
  type RefundMovement,
  type RefundState,
} from "@/utils/refunds";

export interface MpPaymentRow {
  id: string;
  order_id: string;
  mp_order_id: string;
  status: string;
  status_detail: string | null;
  amount: number;
  refunded_amount: number;
  method_type: string | null;
  method_id: string | null;
  applied: number;
  refund_reason: RefundReason | null;
  refund_opened_at: string | null;
  refund_status: RefundStatus | null;
  refund_case: RefundCase | null;
  refund_owed: number;
  refund_external: number;
  refund_condoned: number;
  refund_declared_pending: number;
  refund_balance: number;
  refund_updated_at: string | null;
  refund_next_check_at: string | null;
  refund_verified_at: string | null;
  first_seen_at: string;
  updated_at: string;
}

export interface RefundMovementRow extends RefundMovement {
  payment_id: string;
  note: string | null;
  actor: OrderActor;
}

export interface MpRefundHistoryRow {
  id: number;
  payment_id: string;
  status_from: RefundStatus | null;
  status_to: RefundStatus | null;
  case_from: RefundCase | null;
  case_to: RefundCase | null;
  refunded_from: number | null;
  refunded_to: number | null;
  balance_from: number | null;
  balance_to: number | null;
  actor: OrderActor;
  changed_at: string;
}

/** Los pagos de un pedido con sus movimientos de reembolso, en una consulta. */
export const loadMoneyState = async (env: Env, orderId: string) => {
  const [payments, movements] = await env.DB.batch([
    env.DB.prepare(
      "SELECT * FROM mp_payments WHERE order_id = ?1 ORDER BY first_seen_at, id",
    ).bind(orderId),
    env.DB.prepare(
      `SELECT m.* FROM refund_movements m
         JOIN mp_payments p ON p.id = m.payment_id
        WHERE p.order_id = ?1
        ORDER BY m.id`,
    ).bind(orderId),
  ]);

  return {
    payments: payments.results as unknown as MpPaymentRow[],
    movements: movements.results as unknown as RefundMovementRow[],
  };
};

/** Para el panel: los pagos, sus movimientos y el historial de sus reembolsos. */
export const getOrderPayments = async (env: Env, orderId: string) => {
  const [money, history] = await Promise.all([
    loadMoneyState(env, orderId),
    env.DB.prepare(
      `SELECT h.* FROM mp_refund_history h
         JOIN mp_payments p ON p.id = h.payment_id
        WHERE p.order_id = ?1
        ORDER BY h.changed_at, h.id`,
    )
      .bind(orderId)
      .all<MpRefundHistoryRow>(),
  ]);

  return {
    payments: money.payments,
    movements: money.movements,
    refundHistory: history.results,
  };
};

/** Lo que un pago tiene después del cambio que se está escribiendo. */
export interface PaymentMoney {
  id: string;
  amount: number;
  /** Lo reembolsado acumulado, ya decidido: el nuevo o el guardado. */
  refunded: number;
  paid: boolean;
  /**
   * Mercado Pago ya lo reembolsó del todo, así que dejó de contar como pagado.
   * Solo lo indica la cancelación: ahí esa devolución ya tiene su motivo.
   */
  returned?: boolean;
}

export interface RefundOpen {
  paymentId: string;
  amount: number;
  reason: RefundReason;
}

export interface RefundUpdate {
  paymentId: string;
  before: RefundState | null;
  refundedBefore: number | null;
  after: RefundState;
  refundedAfter: number;
  reason: RefundReason | null;
  nextCheckAt: string | null;
  /** Cambió algo del estado derivado o lo reembolsado. */
  changed: boolean;
}

export interface RefundPlan {
  opens: RefundOpen[];
  updates: RefundUpdate[];
  /** Algún reembolso pasó a resuelto: la vigilancia posterior vuelve a empezar. */
  resolved: boolean;
  /** Algún pago quedó con más devuelto que lo adeudado. */
  exceeded: boolean;
}

const derivedOf = (row: MpPaymentRow | undefined): RefundState | null =>
  row && (row.refund_case !== null || row.refund_status !== null)
    ? {
        status: row.refund_status,
        case: row.refund_case,
        owed: row.refund_owed,
        external: row.refund_external,
        condoned: row.refund_condoned,
        declaredPending: row.refund_declared_pending,
        balance: row.refund_balance,
        declarations: [],
        latestDeclarationAt: null,
      }
    : null;

const sameDerived = (a: RefundState | null, b: RefundState) =>
  a !== null &&
  a.status === b.status &&
  a.case === b.case &&
  a.owed === b.owed &&
  a.external === b.external &&
  a.condoned === b.condoned &&
  a.declaredPending === b.declaredPending &&
  a.balance === b.balance;

/**
 * Qué reembolsos abrir y cómo queda cada uno. Un pago aprobado con un motivo
 * (`reasonFor`) se abre una sola vez por motivo, por lo que falte hasta su
 * monto: si el negocio corrige después lo adeudado, la corrección se respeta y
 * no se vuelve a abrir. Uno ya devuelto (`returned`) se abre solo hasta lo
 * reembolsado: por más, pediría devolver dinero que ya salió. Después se
 * recalcula todo desde los movimientos.
 */
export const planRefunds = (args: {
  payments: PaymentMoney[];
  stored: MpPaymentRow[];
  movements: RefundMovementRow[];
  reasonFor: (payment: PaymentMoney) => RefundReason | null;
  now: Date;
  random?: Random;
}): RefundPlan => {
  const stored = new Map(args.stored.map((row) => [row.id, row]));
  const plan: RefundPlan = {
    opens: [],
    updates: [],
    resolved: false,
    exceeded: false,
  };
  const nowIso = args.now.toISOString();

  for (const payment of args.payments) {
    let own: RefundMovement[] = args.movements.filter(
      (movement) => movement.payment_id === payment.id,
    );
    const row = stored.get(payment.id);
    const reason =
      payment.paid || payment.returned ? args.reasonFor(payment) : null;
    const due = payment.paid
      ? payment.amount
      : Math.min(payment.amount, payment.refunded);
    let opened: RefundReason | null = null;

    if (
      reason &&
      !own.some(
        (movement) =>
          movement.kind === "adeudado" &&
          movement.corrects_id === null &&
          movement.reason === reason,
      )
    ) {
      const amount = due - computeRefund(payment.refunded, own).owed;
      if (amount > 0) {
        plan.opens.push({ paymentId: payment.id, amount, reason });
        opened = reason;
        own = [
          ...own,
          {
            id: Number.MAX_SAFE_INTEGER,
            kind: "adeudado",
            amount,
            corrects_id: null,
            mp_baseline: null,
            reason,
            created_at: nowIso,
          },
        ];
      }
    }

    const after = computeRefund(payment.refunded, own);
    const before = derivedOf(row);
    const refundedBefore = row?.refunded_amount ?? null;
    if (after.case === null && before === null) continue;

    const changed =
      !sameDerived(before, after) || refundedBefore !== payment.refunded;
    if (
      before?.case &&
      before.case !== "resuelto" &&
      after.case === "resuelto"
    ) {
      plan.resolved = true;
    }
    if (after.case === "excedido" && before?.case !== "excedido") {
      plan.exceeded = true;
    }

    const next = planRefundCheck(
      after.case,
      after.latestDeclarationAt,
      args.now.getTime(),
      args.random,
    );
    plan.updates.push({
      paymentId: payment.id,
      before,
      refundedBefore,
      after,
      refundedAfter: payment.refunded,
      reason: opened,
      nextCheckAt: next === null ? null : new Date(next).toISOString(),
      changed,
    });
  }

  return plan;
};

/**
 * Exige, dentro de un lote, que el dinero del pedido siga en la versión que
 * escribió la primera instrucción. Usa los parámetros `?n` (pedido) y `?n+1`
 * (versión).
 */
export const stampGuard = (n: number) =>
  `EXISTS (SELECT 1 FROM orders WHERE id = ?${n} AND mp_state_stamp = ?${n + 1})`;

/**
 * Las instrucciones que escriben un plan de reembolsos, todas condicionadas a
 * la versión `stamp`. `verified` dice si este cambio salió de una consulta a
 * Mercado Pago: solo entonces se mueve `refund_verified_at`. Un reembolso que se
 * vuelve a abrir después de resuelto estrena motivo y fecha: el recordatorio
 * cuenta desde ahí, no desde el anterior.
 */
export const refundStatements = (
  env: Env,
  args: {
    orderId: string;
    stamp: string;
    plan: RefundPlan;
    actor: OrderActor;
    now: Date;
    verified: boolean;
  },
): D1PreparedStatement[] => {
  const at = args.now.toISOString();
  const statements: D1PreparedStatement[] = [];

  for (const open of args.plan.opens) {
    statements.push(
      env.DB.prepare(
        `INSERT INTO refund_movements (payment_id, kind, amount, reason, actor, created_at)
         SELECT ?1, 'adeudado', ?2, ?3, ?4, ?5 WHERE ${stampGuard(6)}`,
      ).bind(
        open.paymentId,
        open.amount,
        open.reason,
        args.actor,
        at,
        args.orderId,
        args.stamp,
      ),
    );
  }

  for (const update of args.plan.updates) {
    const { after } = update;
    statements.push(
      env.DB.prepare(
        `UPDATE mp_payments
            SET refund_status = ?2, refund_case = ?3,
                refund_owed = ?4, refund_external = ?5, refund_condoned = ?6,
                refund_declared_pending = ?7, refund_balance = ?8,
                refund_reason = CASE
                  WHEN ?9 IS NOT NULL
                       AND (refund_reason IS NULL OR refund_case IS NULL
                            OR refund_case IN ('resuelto', 'excedido')) THEN ?9
                  ELSE refund_reason END,
                refund_opened_at = CASE
                  WHEN ?10 IS NOT NULL
                       AND (refund_opened_at IS NULL OR refund_case IS NULL
                            OR refund_case IN ('resuelto', 'excedido')) THEN ?10
                  ELSE refund_opened_at END,
                refund_updated_at = CASE WHEN ?11 = 1 THEN ?12 ELSE refund_updated_at END,
                refund_next_check_at = ?13,
                refund_verified_at = CASE WHEN ?14 = 1 THEN ?12 ELSE refund_verified_at END
          WHERE id = ?1 AND ${stampGuard(15)}`,
      ).bind(
        update.paymentId,
        after.status,
        after.case,
        after.owed,
        after.external,
        after.condoned,
        after.declaredPending,
        after.balance,
        update.reason,
        update.reason ? at : null,
        update.changed ? 1 : 0,
        at,
        update.nextCheckAt,
        args.verified ? 1 : 0,
        args.orderId,
        args.stamp,
      ),
    );

    if (update.changed) {
      statements.push(
        env.DB.prepare(
          `INSERT INTO mp_refund_history (payment_id, status_from, status_to, case_from, case_to,
                                          refunded_from, refunded_to, balance_from, balance_to,
                                          actor, changed_at)
           SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11 WHERE ${stampGuard(12)}`,
        ).bind(
          update.paymentId,
          update.before?.status ?? null,
          after.status,
          update.before?.case ?? null,
          after.case,
          update.refundedBefore,
          update.refundedAfter,
          update.before?.balance ?? null,
          after.balance,
          args.actor,
          at,
          args.orderId,
          args.stamp,
        ),
      );
    }
  }

  return statements;
};
