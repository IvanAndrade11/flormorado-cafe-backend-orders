import type {
  RefundCase,
  RefundMovementKind,
  RefundStatus,
} from "@/utils/constants";

/** Un movimiento de `refund_movements`, con lo que necesita el cálculo. */
export interface RefundMovement {
  id: number;
  kind: RefundMovementKind;
  amount: number;
  corrects_id: number | null;
  mp_baseline: number | null;
  reason: string | null;
  created_at: string;
}

/** Cuánto de una declaración en Mercado Pago ya confirmó Mercado Pago. */
export interface DeclarationShare {
  id: number;
  /** Lo declarado, neto de correcciones. */
  amount: number;
  confirmed: number;
  pending: number;
}

export interface RefundState {
  status: RefundStatus | null;
  case: RefundCase | null;
  owed: number;
  external: number;
  condoned: number;
  /** Lo declarado en Mercado Pago que Mercado Pago todavía no confirma. */
  declaredPending: number;
  /** adeudado − reembolsado por Mercado Pago − devuelto por fuera − condonado. */
  balance: number;
  declarations: DeclarationShare[];
  latestDeclarationAt: string | null;
}

/**
 * El saldo si Mercado Pago confirma todo lo declarado. Bajo cero, se habría
 * devuelto de más.
 */
export const projectedBalance = (
  state: Pick<RefundState, "balance" | "declaredPending">,
) => state.balance - state.declaredPending;

/**
 * El estado del reembolso de un pago, calculado entero desde sus movimientos
 * y lo reembolsado acumulado que reporta Mercado Pago (`refunded`). Es una
 * función pura: se vuelve a correr en cada cambio, así que una corrección o
 * una confirmación nueva entran solas y nada se acumula sobre un valor viejo.
 *
 * Lo que confirma Mercado Pago se reparte entre las declaraciones **por
 * tramos y en orden**. Cada declaración guarda en `mp_baseline` lo
 * reembolsado al registrarse, y eso parte la cuenta en tramos:
 *
 *   · lo confirmado entre la base de una declaración y la de la siguiente solo
 *     puede cubrir declaraciones que ya existían en ese momento;
 *   · dentro de un tramo se cubre primero la declaración más antigua;
 *   · cada peso confirmado cubre una sola declaración;
 *   · lo confirmado antes de la primera declaración cuenta como reembolsado,
 *     pero no cubre ninguna: es un reembolso hecho directo en Mercado Pago.
 *
 * Así, con 20 confirmados, una declaración de 30, 10 confirmados más y otra
 * declaración de 15, la primera queda con 10 cubiertos y 20 pendientes, y la
 * segunda con 15 pendientes: los 10 cayeron cuando la segunda no existía.
 */
export const computeRefund = (
  refunded: number,
  movements: readonly RefundMovement[],
): RefundState => {
  const originals = movements.filter(
    (movement) => movement.corrects_id === null,
  );
  const net = new Map(
    originals.map((movement) => [movement.id, movement.amount]),
  );
  for (const movement of movements) {
    if (movement.corrects_id !== null) {
      net.set(
        movement.corrects_id,
        (net.get(movement.corrects_id) ?? 0) + movement.amount,
      );
    }
  }

  // La base impide que el neto baje de cero; el `max` es solo por si alguna
  // vez llegara un dato que no pasó por ella.
  const netOf = (movement: RefundMovement) =>
    Math.max(0, net.get(movement.id) ?? 0);
  const total = (kind: RefundMovementKind) =>
    originals
      .filter((movement) => movement.kind === kind)
      .reduce((sum, movement) => sum + netOf(movement), 0);

  const owed = total("adeudado");
  const external = total("devuelto_fuera");
  const condoned = total("condonado");

  const declared = originals
    .filter((movement) => movement.kind === "declarado_mp")
    .sort((a, b) => a.id - b.id);
  const shares: DeclarationShare[] = declared.map((movement) => ({
    id: movement.id,
    amount: netOf(movement),
    confirmed: 0,
    pending: 0,
  }));

  for (let index = 0; index < declared.length; index++) {
    const start = declared[index].mp_baseline ?? 0;
    const end = Math.min(
      index + 1 < declared.length
        ? (declared[index + 1].mp_baseline ?? refunded)
        : refunded,
      refunded,
    );
    let increment = Math.max(0, end - start);

    // Solo las declaraciones registradas hasta este tramo, la más antigua
    // primero.
    for (let eligible = 0; eligible <= index && increment > 0; eligible++) {
      const share = shares[eligible];
      const room = share.amount - share.confirmed;
      const covered = Math.min(room, increment);
      share.confirmed += covered;
      increment -= covered;
    }
  }

  for (const share of shares) share.pending = share.amount - share.confirmed;
  const declaredPending = shares.reduce((sum, share) => sum + share.pending, 0);
  const balance = owed - refunded - external - condoned;

  const latestDeclarationAt = declared.reduce<string | null>(
    (latest, movement) =>
      latest === null || movement.created_at > latest
        ? movement.created_at
        : latest,
    null,
  );

  if (movements.length === 0 && refunded === 0) {
    return {
      status: null,
      case: null,
      owed: 0,
      external: 0,
      condoned: 0,
      declaredPending: 0,
      balance: 0,
      declarations: [],
      latestDeclarationAt: null,
    };
  }

  const status: RefundStatus | null =
    owed === 0 && refunded === 0
      ? null
      : refunded === 0
        ? "pendiente"
        : refunded >= owed
          ? "realizado"
          : "parcial";

  const refundCase: RefundCase =
    balance < 0
      ? "excedido"
      : declaredPending > 0
        ? "por_verificar"
        : balance === 0
          ? "resuelto"
          : "abierto";

  return {
    status,
    case: refundCase,
    owed,
    external,
    condoned,
    declaredPending,
    balance,
    declarations: shares,
    latestDeclarationAt,
  };
};
