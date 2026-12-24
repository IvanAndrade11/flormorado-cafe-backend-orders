import type {
  SubscriptionChange,
  SubscriptionUpdate,
} from "@/schemas/subscription";
import { tryFetchCatalog } from "@/services/catalog";
import { meterOf } from "@/services/cronBudget";
import {
  getCharge,
  getPayment,
  getPreapproval,
  searchCharges,
  setPreapprovalStatus,
  type MpCharge,
  type MpPayment,
  type MpPreapproval,
  type MpResult,
} from "@/services/mercadoPago";
import {
  nextAudit,
  planSubscriptionCheck,
  retryDelay,
} from "@/services/mpSchedule";
import { buildOrderId } from "@/services/orders";
import { deliverOutbox, OUTBOX_INSERT } from "@/services/outbox";
import { chargeAlertStatements } from "@/services/paymentAlerts";
import {
  findSubscription,
  quoteSubscription,
  SELECT_SUBSCRIPTION,
  type SubscriptionFailure,
  type SubscriptionRow,
} from "@/services/subscriptions";
import type { Env } from "@/types/env";
import {
  isPaidMpPayment,
  SUBSCRIPTION_FROM_MP,
  SUBSCRIPTION_NOTICE_GAP_HOURS,
  SUBSCRIPTION_PENDING_MS,
  SUBSCRIPTION_WELCOME_WAIT_MS,
  type ChargeIssue,
  type OrderActor,
  type SubscriptionEventKind,
  type SubscriptionStatus,
} from "@/utils/constants";
import { parsePesos } from "@/utils/money";
import { uuidFromText } from "@/utils/security";

/**
 * Lo que Mercado Pago dice de una suscripción (`FMC-0049`, entrega 2). El
 * webhook, el regreso del cliente y el cron hacen lo mismo que en una compra
 * suelta: le preguntan a la API y nunca le creen al aviso.
 *
 *   · El **estado** se aplica en un lote que exige la versión que se leyó
 *     (`state_stamp`). Si otra vía escribió en medio, se vuelve a leer y se
 *     decide otra vez.
 *   · Cada **cobro aprobado** crea un pedido ya pagado, con lo que la
 *     suscripción tenga en ese momento. La llave del pedido sale del cobro y su
 *     `mp_order_id` es el número del pago, los dos únicos: el mismo cobro no
 *     puede crear dos pedidos, lleguen las vías que lleguen.
 *   · Desde ahí el pedido es uno más: sus reembolsos y su vigilancia los lleva
 *     `mpOrders.ts`, que en vez de una orden consulta el pago.
 */

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const COP = "COP";

const WRITE_ATTEMPTS = 3;
const ORDER_ID_ATTEMPTS = 5;

// Cuánto vale lo que alguien pidió para explicar un cambio en Mercado Pago.
const REQUEST_VALID_MS = HOUR;

// Hasta cuándo sirve avisar que rechazaron la tarjeta al suscribirse.
const REJECTION_NOTICE_MS = HOUR;

// 120 cobros: diez años de una suscripción mensual.
const MAX_CHARGE_PAGES = 8;

const iso = (value: string | number | null | undefined) => {
  if (value === null || value === undefined) return null;
  const time = typeof value === "number" ? value : Date.parse(value);
  return Number.isNaN(time) ? null : new Date(time).toISOString();
};

const newStamp = () => crypto.randomUUID();

const isUniqueViolation = (error: unknown) =>
  error instanceof Error && /UNIQUE constraint failed/i.test(error.message);

/** Exige, dentro de un lote, la versión que escribió la primera instrucción. */
const stampGuard = (n: number) =>
  `EXISTS (SELECT 1 FROM subscriptions WHERE id = ?${n} AND state_stamp = ?${n + 1})`;

/**
 * Borra la copia de los datos personales de las suscripciones que cumplan
 * `where`. La usan la supresión de un cliente y el cierre de una que nunca se
 * autorizó: ahí no hubo contrato ni cobro que obligue a conservarlos.
 */
export const wipeSubscriptionSql = (where: string, at: string) =>
  `UPDATE subscriptions
      SET customer_name = '(suprimido)', customer_surname = '(suprimido)',
          phone = '(suprimido)', document_type = '(suprimido)',
          document_number = '(suprimido)', city = '(suprimido)',
          neighborhood = '(suprimido)', address = '(suprimido)',
          additional_info = NULL, payer_email = '(suprimido)', suppressed_at = ${at}
    WHERE suppressed_at IS NULL AND ${where}`;

// --- Eventos ---------------------------------------------------------------------

type ChangeKind = Exclude<SubscriptionEventKind, "activada">;

/**
 * Los correos que uno nuevo deja sin sentido si todavía no han salido: solo
 * importa en qué quedó la suscripción. Una cancelación los reemplaza todos.
 */
const REPLACED_NOTICES: Record<ChangeKind, readonly SubscriptionEventKind[]> = {
  pausada: ["pausada", "reanudada"],
  reanudada: ["pausada", "reanudada"],
  actualizada: ["actualizada"],
  cancelada: ["activada", "pausada", "reanudada", "actualizada"],
};

/**
 * Encola el correo de activación, que espera al primer cobro: el de esa entrega lo
 * reemplaza (`createDelivery`). Sale solo si el cobro tarda o lo rechazan.
 */
const welcomeStatement = (
  env: Env,
  args: { eventId: string; subscriptionId: string; stamp: string; at: string },
) =>
  env.DB.prepare(
    `${OUTBOX_INSERT}
     SELECT 'evento_suscripcion', ?1, 'evento_suscripcion/' || ?1, ?5, ?2
      WHERE ${stampGuard(3)}
        AND NOT EXISTS (SELECT 1 FROM orders WHERE subscription_id = ?3)`,
  ).bind(
    args.eventId,
    args.at,
    args.subscriptionId,
    args.stamp,
    iso(Date.parse(args.at) + SUBSCRIPTION_WELCOME_WAIT_MS),
  );

/**
 * Encola el correo de un cambio. El primero sale de inmediato; los que sigan
 * dentro de `SUBSCRIPTION_NOTICE_GAP_HOURS` se juntan en uno, con el último
 * cambio, que sale al cumplirse el plazo. La cancelación pasa una sola vez, así
 * que no espera.
 */
const noticeStatements = (
  env: Env,
  args: {
    eventId: string;
    subscriptionId: string;
    stamp: string;
    kind: ChangeKind;
    at: string;
  },
): D1PreparedStatement[] => {
  const replaced = JSON.stringify(REPLACED_NOTICES[args.kind]);
  return [
    // El de activación, si aún espera el primer cobro, sale ya y antes que este: es
    // el acuse de recibo, y una pausa puede dejar ese cobro para mucho después.
    ...(args.kind === "pausada"
      ? [
          env.DB.prepare(
            `UPDATE outbox SET next_attempt_at = created_at
              WHERE status = 'pendiente' AND attempts = 0
                AND dedupe_key IN (
                  SELECT 'evento_suscripcion/' || id FROM subscription_events
                   WHERE subscription_id = ?1 AND kind = 'activada')
                AND ${stampGuard(1)}`,
          ).bind(args.subscriptionId, args.stamp),
        ]
      : []),
    env.DB.prepare(
      `DELETE FROM outbox
        WHERE status = 'pendiente'
          AND dedupe_key IN (
            SELECT 'evento_suscripcion/' || id FROM subscription_events
             WHERE subscription_id = ?1 AND kind IN (SELECT value FROM json_each(?3)))
          AND ${stampGuard(1)}`,
    ).bind(args.subscriptionId, args.stamp, replaced),
    env.DB.prepare(
      `${OUTBOX_INSERT}
       SELECT 'evento_suscripcion', ?1, 'evento_suscripcion/' || ?1,
              MAX(?2, COALESCE((
                SELECT strftime('%Y-%m-%dT%H:%M:%fZ',
                                MAX(COALESCE(o.sent_at, o.locked_until)), ?6)
                  FROM subscription_events e
                  JOIN outbox o ON o.dedupe_key = 'evento_suscripcion/' || e.id
                 WHERE ?7 = 1 AND e.subscription_id = ?3
                   AND e.kind IN (SELECT value FROM json_each(?5))
                   AND o.status IN ('enviando', 'enviado')), ?2)),
              ?2
        WHERE ${stampGuard(3)}`,
    ).bind(
      args.eventId,
      args.at,
      args.subscriptionId,
      args.stamp,
      replaced,
      `+${SUBSCRIPTION_NOTICE_GAP_HOURS} hours`,
      args.kind === "cancelada" ? 0 : 1,
    ),
  ];
};

/**
 * Anota un cambio y, si le hace falta al cliente, encola su correo, en el lote del
 * cambio. `visible` es falso cuando la suscripción nunca llegó a estar activa: no
 * hay nada de qué dejar constancia ni que contarle al negocio.
 *
 * Lo que el cliente cambia de su próxima entrega no lleva correo: acaba de verlo en
 * pantalla, no toca el cobro, y el correo de esa entrega trae el café, la molienda
 * y la dirección antes de despacharla.
 */
const eventStatements = (
  env: Env,
  args: {
    subscriptionId: string;
    stamp: string;
    kind: SubscriptionEventKind;
    actor: OrderActor;
    detail?: Record<string, unknown>;
    visible: boolean;
    at: string;
  },
): D1PreparedStatement[] => {
  const id = crypto.randomUUID();
  const inDigest =
    args.visible && (args.kind === "activada" || args.kind === "cancelada");
  const { kind } = args;
  const notices = () => {
    if (!args.visible) return [];
    if (kind === "activada") {
      return [welcomeStatement(env, { ...args, eventId: id })];
    }
    if (kind === "actualizada" && args.actor === "cliente") return [];
    return noticeStatements(env, { ...args, kind, eventId: id });
  };
  return [
    env.DB.prepare(
      `INSERT INTO subscription_events (id, subscription_id, kind, actor, detail, created_at, digest_sent)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7 WHERE ${stampGuard(8)}`,
    ).bind(
      id,
      args.subscriptionId,
      args.kind,
      args.actor,
      args.detail ? JSON.stringify(args.detail) : null,
      args.at,
      inDigest ? 0 : 1,
      args.subscriptionId,
      args.stamp,
    ),
    ...notices(),
  ];
};

// --- Estado ----------------------------------------------------------------------

/** Una autorización de Mercado Pago; sin `id`, el cierre de una que nunca se abrió. */
type PreapprovalState = Omit<MpPreapproval, "id"> & { id: string | null };

/**
 * En qué queda la suscripción con esta respuesta. Una más vieja que la aplicada
 * no cambia nada, una cancelada no revive y una que ya se autorizó no vuelve a
 * `pendiente`.
 */
const nextStatus = (
  sub: SubscriptionRow,
  mp: PreapprovalState,
): SubscriptionStatus => {
  if (sub.status === "cancelada") return sub.status;

  const seen = iso(mp.last_modified);
  if (seen && sub.mp_updated_at && seen < sub.mp_updated_at) return sub.status;

  const to = SUBSCRIPTION_FROM_MP[mp.status];
  if (!to) {
    console.warn("suscripcion_mp_estado_desconocido", {
      subscriptionId: sub.id,
      estado: mp.status,
    });
    return sub.status;
  }
  return to === "pendiente" ? sub.status : to;
};

const eventKind = (
  from: SubscriptionStatus,
  to: SubscriptionStatus,
): SubscriptionEventKind => {
  if (to === "activa") return from === "pausada" ? "reanudada" : "activada";
  return to === "pausada" ? "pausada" : "cancelada";
};

interface Applied {
  subscription: SubscriptionRow;
  /** Quedó un correo en el outbox. */
  queued: boolean;
}

/**
 * Aplica el estado que reporta Mercado Pago y deja la próxima consulta. `null` si
 * la respuesta no es de esta suscripción o si otra vía le ganó todas las veces.
 */
const applyPreapproval = async (
  env: Env,
  current: SubscriptionRow,
  mp: PreapprovalState,
  now: Date,
  /** Ya se le cobró al menos una vez, aunque aquí siga en `pendiente`. */
  charged = false,
): Promise<Applied | null> => {
  const at = now.toISOString();
  let sub = current;

  for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt++) {
    if (attempt > 0) {
      const reloaded = await findSubscription(env, current.id);
      if (!reloaded) return null;
      sub = reloaded;
    }
    if (sub.mp_preapproval_id && sub.mp_preapproval_id !== mp.id) {
      console.error("suscripcion_mp_ajena", {
        subscriptionId: sub.id,
        guardada: sub.mp_preapproval_id,
        recibida: mp.id,
      });
      return null;
    }

    const to = nextStatus(sub, mp);
    const changed = to !== sub.status;
    const requestedBy =
      sub.requested_at &&
      now.getTime() - Date.parse(sub.requested_at) < REQUEST_VALID_MS
        ? sub.requested_by
        : null;
    // Lo pidió alguien y Mercado Pago ya lo hizo, o la solicitud ya no explica nada.
    const settled = !requestedBy || to === sub.requested_status;
    const author = to === sub.requested_status ? requestedBy : null;
    const neverActive =
      sub.status === "pendiente" && to === "cancelada" && !charged;
    const cancelledBy =
      author ?? (neverActive ? "sin_completar" : ("pasarela" as const));
    const cancelledAt = changed && to === "cancelada" ? at : sub.cancelled_at;
    const nextPayment =
      to === "cancelada" ? null : iso(mp.next_payment_date ?? null);
    const next = planSubscriptionCheck({
      status: to,
      createdAt: sub.created_at,
      cancelledAt,
      nextPaymentDate: nextPayment,
      hasPreapproval: mp.id !== null,
      now: now.getTime(),
    });
    const seen = iso(mp.last_modified);
    const updatedAt =
      seen && (!sub.mp_updated_at || seen > sub.mp_updated_at)
        ? seen
        : sub.mp_updated_at;

    const stamp = newStamp();
    const statements = [
      env.DB.prepare(
        `UPDATE subscriptions
            SET state_stamp = ?3, status = ?4,
                cancelled_by = CASE WHEN ?4 != 'cancelada' THEN NULL ELSE COALESCE(cancelled_by, ?5) END,
                cancelled_at = ?6,
                activated_at = CASE WHEN ?4 IN ('activa', 'pausada') OR ?15 = 1
                                    THEN COALESCE(activated_at, ?7) ELSE activated_at END,
                mp_preapproval_id = COALESCE(mp_preapproval_id, ?8),
                mp_checkout_url = COALESCE(mp_checkout_url, ?9),
                mp_updated_at = ?10, next_payment_date = ?11,
                requested_status = CASE WHEN ?12 = 1 THEN NULL ELSE requested_status END,
                requested_by = CASE WHEN ?12 = 1 THEN NULL ELSE requested_by END,
                requested_at = CASE WHEN ?12 = 1 THEN NULL ELSE requested_at END,
                next_check_at = ?13, check_failures = 0,
                last_successful_check_at = ?7,
                updated_at = CASE WHEN ?14 = 1 THEN ?7 ELSE updated_at END
          WHERE id = ?1 AND state_stamp = ?2`,
      ).bind(
        sub.id,
        sub.state_stamp,
        stamp,
        to,
        cancelledBy,
        cancelledAt,
        at,
        mp.id,
        mp.init_point ?? null,
        updatedAt,
        nextPayment,
        settled ? 1 : 0,
        iso(next),
        changed ? 1 : 0,
        charged ? 1 : 0,
      ),
    ];
    if (changed) {
      statements.push(
        ...eventStatements(env, {
          subscriptionId: sub.id,
          stamp,
          kind: eventKind(sub.status, to),
          actor: author ?? "pasarela",
          visible: !neverActive,
          at,
        }),
      );
    }
    if (neverActive) {
      statements.push(
        env.DB.prepare(
          wipeSubscriptionSql("id = ?1 AND state_stamp = ?2", "?3"),
        ).bind(sub.id, stamp, at),
      );
    }

    const [updated] = await env.DB.batch(statements);
    if (updated.meta.changes === 1) {
      if (changed) {
        console.log("suscripcion_cambio", { subscriptionId: sub.id, a: to });
      }
      return {
        subscription: {
          ...sub,
          status: to,
          cancelled_at: cancelledAt,
          next_payment_date: nextPayment,
          mp_preapproval_id: sub.mp_preapproval_id ?? mp.id,
          mp_checkout_url: sub.mp_checkout_url ?? mp.init_point ?? null,
          state_stamp: stamp,
          suppressed_at: neverActive ? at : sub.suppressed_at,
        },
        queued: changed && !neverActive,
      };
    }
  }

  console.warn("suscripcion_version_cambiada", { subscriptionId: current.id });
  return null;
};

// --- Cobros ----------------------------------------------------------------------

interface ChargeRow {
  id: string;
  status: string;
  amount: number;
  debit_date: string | null;
  payment_id: string | null;
  payment_status: string | null;
  payment_status_detail: string | null;
  order_id: string | null;
  issue: ChargeIssue | null;
  mp_updated_at: string | null;
}

/** Un cobro de Mercado Pago como se guarda; `amount` en 0 si no se pudo leer. */
const parseCharge = (
  charge: MpCharge,
): Omit<ChargeRow, "order_id" | "issue"> & {
  retryAttempt: number;
} => {
  const amount = parsePesos(charge.transaction_amount);
  const inPesos = (charge.currency_id ?? COP) === COP;
  return {
    id: String(charge.id),
    status: charge.status,
    // En 0 nunca coincide con la suscripción, así que lo revisa una persona.
    amount: amount.ok && inPesos ? amount.value : 0,
    debit_date: iso(charge.debit_date),
    payment_id: charge.payment?.id ? String(charge.payment.id) : null,
    payment_status: charge.payment?.status ?? null,
    payment_status_detail: charge.payment?.status_detail ?? null,
    mp_updated_at: iso(charge.last_modified),
    retryAttempt: charge.retry_attempt ?? 0,
  };
};

type ParsedCharge = ReturnType<typeof parseCharge>;

const loadCharges = async (env: Env, subscriptionId: string) => {
  const { results } = await env.DB.prepare(
    "SELECT * FROM subscription_charges WHERE subscription_id = ?1",
  )
    .bind(subscriptionId)
    .all<ChargeRow>();
  return new Map(results.map((row) => [row.id, row]));
};

const chargeChanged = (row: ChargeRow | undefined, charge: ParsedCharge) =>
  !row ||
  row.status !== charge.status ||
  row.amount !== charge.amount ||
  row.debit_date !== charge.debit_date ||
  row.payment_id !== charge.payment_id ||
  row.payment_status !== charge.payment_status ||
  row.payment_status_detail !== charge.payment_status_detail;

// La versión más nueva gana en la propia instrucción: así un cobro no depende de
// que otra vía haya escrito antes la suscripción.
const chargeStatement = (
  env: Env,
  subscriptionId: string,
  charge: ParsedCharge,
  at: string,
) =>
  env.DB.prepare(
    `INSERT INTO subscription_charges (id, subscription_id, status, amount, debit_date,
                                       retry_attempt, payment_id, payment_status,
                                       payment_status_detail, mp_updated_at,
                                       first_seen_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?11)
     ON CONFLICT (id) DO UPDATE
        SET status = excluded.status, amount = excluded.amount,
            debit_date = excluded.debit_date, retry_attempt = excluded.retry_attempt,
            payment_id = excluded.payment_id, payment_status = excluded.payment_status,
            payment_status_detail = excluded.payment_status_detail,
            mp_updated_at = COALESCE(excluded.mp_updated_at, mp_updated_at),
            updated_at = excluded.updated_at
      WHERE excluded.mp_updated_at IS NULL OR mp_updated_at IS NULL
         OR excluded.mp_updated_at >= mp_updated_at`,
  ).bind(
    charge.id,
    subscriptionId,
    charge.status,
    charge.amount,
    charge.debit_date,
    charge.retryAttempt,
    charge.payment_id,
    charge.payment_status,
    charge.payment_status_detail,
    charge.mp_updated_at,
    at,
  );

/** Un cobro que no puede crear su pedido: se marca y se abre su alerta. */
const flagCharge = (
  env: Env,
  sub: SubscriptionRow,
  charge: ParsedCharge,
  issue: ChargeIssue,
  now: Date,
) => {
  console.error("cobro_suscripcion_sin_pedido", {
    subscriptionId: sub.id,
    cobro: charge.id,
    motivo: issue,
  });
  return env.DB.batch([
    env.DB.prepare(
      "UPDATE subscription_charges SET issue = ?2 WHERE id = ?1 AND issue IS NULL",
    ).bind(charge.id, issue),
    ...chargeAlertStatements(
      env,
      {
        chargeId: charge.id,
        subscriptionId: sub.id,
        orderId: null,
        amount: charge.amount,
        issue,
      },
      now,
    ),
  ]);
};

/**
 * El pedido de un cobro aprobado, ya en `pago_confirmado` y con su pago aplicado,
 * en un solo lote: pedido, línea, pago, cobro y correo entran juntos o no entra
 * ninguno. Devuelve `false` si no se pudo crear.
 *
 * La ficha del cliente se crea si no existe, pero nunca se actualiza: este pedido
 * no lo escribió nadie hoy. Si lo hiciera, cada cobro apagaría la autorización
 * de novedades que el cliente dio en otra compra y le devolvería un celular
 * viejo.
 */
const createDelivery = async (
  env: Env,
  sub: SubscriptionRow,
  charge: ParsedCharge,
  payment: MpPayment,
  issue: ChargeIssue | null,
  now: Date,
): Promise<boolean> => {
  const at = now.toISOString();
  const paymentId = String(payment.id);
  const key = await uuidFromText(`cobro-suscripcion:${charge.id}`);
  const refunded = parsePesos(payment.transaction_amount_refunded);
  const audit = nextAudit(0, now.getTime());

  for (let attempt = 0; attempt < ORDER_ID_ATTEMPTS; attempt++) {
    const orderId = await buildOrderId(env.DB, now);
    const stamp = newStamp();
    try {
      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO customers (
             document_type, document_number, phone, name, surname, email, city,
             whatsapp_marketing, marketing_updated_at, created_at, updated_at
           ) VALUES (?1,?2,?3,?4,?5,?6,?7,0,?8,?8,?8)
           ON CONFLICT (document_type, document_number) DO NOTHING`,
        ).bind(
          sub.document_type,
          sub.document_number,
          sub.phone,
          sub.customer_name,
          sub.customer_surname,
          sub.email,
          sub.city,
          at,
        ),
        // `whatsapp_opt_in` queda en 0 y sin versión de la casilla: en este
        // pedido nadie respondió por las novedades.
        env.DB.prepare(
          `INSERT INTO orders (
             id, created_at, status, idempotency_key,
             customer_name, customer_surname, email, phone, whatsapp_opt_in,
             city, neighborhood, address, additional_info,
             document_type, document_number, payment_method,
             subtotal, shipping, total, prices_verified,
             customer_id, account_id, privacy_policy_version, terms_version,
             email_status, paid_at,
             mp_order_id, mp_status, mp_state_stamp, mp_last_successful_check_at,
             mp_audit_next_at, mp_audit_step,
             subscription_id, subscription_delivery
           ) VALUES (
             ?1,?2,'pago_confirmado',?3,?4,?5,?6,?7,0,?8,?9,?10,?11,?12,?13,'mercado_pago',
             ?14,?15,?16,1,
             (SELECT id FROM customers WHERE document_type = ?12 AND document_number = ?13),
             ?17,?18,?19,'pendiente',?2,
             ?20,'processed',?21,?2,?22,?23,?24,
             (SELECT COALESCE(MAX(subscription_delivery), 0) + 1 FROM orders
               WHERE subscription_id = ?24 AND status != 'cancelado')
           )`,
        ).bind(
          orderId,
          at,
          key,
          sub.customer_name,
          sub.customer_surname,
          sub.email,
          sub.phone,
          sub.city,
          sub.neighborhood,
          sub.address,
          sub.additional_info,
          sub.document_type,
          sub.document_number,
          sub.subtotal,
          sub.shipping,
          sub.amount,
          sub.account_id,
          sub.privacy_policy_version,
          sub.terms_version,
          paymentId,
          stamp,
          iso(audit.at),
          audit.step,
          sub.id,
        ),
        env.DB.prepare(
          `INSERT INTO order_items (order_id, product_id, name, brand, grinding, size, unit_price, quantity)
           VALUES (?1,?2,?3,?4,?5,?6,?7,?8)`,
        ).bind(
          orderId,
          sub.product_id,
          sub.product_name,
          sub.product_brand,
          sub.grinding,
          sub.product_size,
          sub.unit_price,
          sub.bags,
        ),
        env.DB.prepare(
          `INSERT INTO order_status_history (order_id, from_status, to_status, changed_at, actor)
           VALUES (?1, 'nuevo', 'pago_confirmado', ?2, 'pasarela')`,
        ).bind(orderId, at),
        env.DB.prepare(
          `INSERT INTO mp_payments (id, order_id, mp_order_id, status, status_detail,
                                    amount, refunded_amount, method_type, method_id,
                                    applied, first_seen_at, updated_at)
           VALUES (?1, ?2, ?1, ?3, ?4, ?5, ?6, ?7, ?8, 1, ?9, ?9)`,
        ).bind(
          paymentId,
          orderId,
          payment.status,
          payment.status_detail ?? null,
          sub.amount,
          refunded.ok ? refunded.value : 0,
          payment.payment_type_id ?? null,
          payment.payment_method_id ?? null,
          at,
        ),
        env.DB.prepare(
          "UPDATE subscription_charges SET order_id = ?2, issue = ?3 WHERE id = ?1",
        ).bind(charge.id, orderId, issue),
        env.DB.prepare(
          `${OUTBOX_INSERT}
           VALUES ('entrega_suscripcion', ?1, 'entrega_suscripcion/' || ?1, ?2, ?2)`,
        ).bind(orderId, at),
        // El de activación, si aún espera: el de esta entrega ya lo cuenta.
        env.DB.prepare(
          `DELETE FROM outbox
            WHERE status = 'pendiente'
              AND dedupe_key IN (
                SELECT 'evento_suscripcion/' || id FROM subscription_events
                 WHERE subscription_id = ?1 AND kind = 'activada')`,
        ).bind(sub.id),
        ...(issue
          ? chargeAlertStatements(
              env,
              {
                chargeId: charge.id,
                subscriptionId: sub.id,
                orderId,
                amount: charge.amount,
                issue,
              },
              now,
            )
          : []),
      ]);
      console.log("pedido_suscripcion_creado", {
        subscriptionId: sub.id,
        orderId,
      });
      return true;
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      // O dos pedidos pelearon por el mismo número, o otra vía ya creó el de
      // este cobro.
      const existing = await env.DB.prepare(
        "SELECT id FROM orders WHERE idempotency_key = ?1 AND subscription_id = ?2",
      )
        .bind(key, sub.id)
        .first();
      if (existing) return true;
    }
  }

  console.error("pedido_suscripcion_no_creado", {
    subscriptionId: sub.id,
    cobro: charge.id,
  });
  return false;
};

/**
 * Lo que toca con un cobro que Mercado Pago da por aprobado. El pago se consulta
 * aparte: el cobro no trae lo reembolsado ni el medio, y es el pago el que dice
 * si el dinero sigue ahí. `hecho` es que no queda nada por reintentar.
 */
const settleCharge = async (
  env: Env,
  token: string,
  sub: SubscriptionRow,
  charge: ParsedCharge & { payment_id: string },
  now: Date,
): Promise<"creado" | "hecho" | "error"> => {
  // Sin los datos del cliente no hay a quién entregarle.
  if (sub.suppressed_at) {
    await flagCharge(env, sub, charge, "suscripcion_suprimida", now);
    return "hecho";
  }

  meterOf(env)?.http("mercado_pago");
  const result = await getPayment(token, charge.payment_id);
  if (!result.ok) {
    console.error("pago_suscripcion_no_consultado", {
      subscriptionId: sub.id,
      cobro: charge.id,
      error: result.error,
    });
    return "error";
  }

  const payment = result.data;
  if (!isPaidMpPayment(payment.status, payment.status_detail)) {
    // Se aprobó y ya no lo está (un reembolso, un contracargo): sin dinero no
    // hay pedido.
    await env.DB.prepare(
      `UPDATE subscription_charges
          SET payment_status = ?2, payment_status_detail = ?3, updated_at = ?4
        WHERE id = ?1`,
    )
      .bind(
        charge.id,
        payment.status,
        payment.status_detail ?? null,
        now.toISOString(),
      )
      .run();
    return "hecho";
  }

  const amount = parsePesos(payment.transaction_amount);
  if (
    charge.amount !== sub.amount ||
    !amount.ok ||
    amount.value !== sub.amount ||
    (payment.currency_id ?? COP) !== COP
  ) {
    await flagCharge(env, sub, charge, "monto_no_coincide", now);
    return "hecho";
  }

  // Un cobro posterior a la cancelación no debería existir. El dinero entró, así
  // que tiene su pedido, y una persona decide si se entrega o se devuelve.
  const late =
    sub.status === "cancelada" &&
    sub.cancelled_at !== null &&
    charge.debit_date !== null &&
    charge.debit_date > sub.cancelled_at;
  const created = await createDelivery(
    env,
    sub,
    charge,
    payment,
    late ? "suscripcion_cancelada" : null,
    now,
  );
  return created ? "creado" : "error";
};

// --- Consulta --------------------------------------------------------------------

/** Todos los cobros de la suscripción: una lista incompleta es un error. */
const fetchCharges = async (
  env: Env,
  token: string,
  preapprovalId: string,
): Promise<MpResult<MpCharge[]>> => {
  const charges: MpCharge[] = [];
  let offset = 0;
  for (let page = 0; page < MAX_CHARGE_PAGES; page++) {
    meterOf(env)?.http("mercado_pago");
    const result = await searchCharges(token, preapprovalId, offset);
    if (!result.ok) return result;
    charges.push(...result.data.charges);
    offset += result.data.received;
    if (offset >= result.data.total) return { ok: true, data: charges };
    if (result.data.received === 0) break;
  }
  return { ok: false, error: "búsqueda de cobros incompleta" };
};

// El cobro que trajo un aviso se leyó directo por su id; la búsqueda puede tardar
// en verlo, así que gana el más nuevo.
const withKnown = (charges: MpCharge[], known: MpCharge | undefined) => {
  if (!known) return charges;
  const time = (charge: MpCharge) => iso(charge.last_modified) ?? "";
  const id = String(known.id);
  const found = charges.find((charge) => String(charge.id) === id);
  if (found && time(found) > time(known)) return charges;
  return [...charges.filter((charge) => String(charge.id) !== id), known];
};

/**
 * Encola el correo de una suscripción que no empezó porque rechazaron la tarjeta en
 * el primer cobro. Mercado Pago la cancela ahí mismo, pero le sigue ofreciendo al
 * cliente «otro medio de pago» que nunca funciona: este correo lo trae de vuelta.
 *
 * Va aparte de los demás cambios porque el rechazo se puede conocer después que la
 * cancelación. Uno por cuenta cada `SUBSCRIPTION_NOTICE_GAP_HOURS`: quien prueba
 * varias tarjetas seguidas ya sabe qué hacer.
 */
const queueRejectionNotice = async (
  env: Env,
  subscriptionId: string,
  now: Date,
): Promise<boolean> => {
  const { meta } = await env.DB.prepare(
    `${OUTBOX_INSERT}
     SELECT 'evento_suscripcion', e.id, 'evento_suscripcion/' || e.id, ?2, ?2
       FROM subscription_events e JOIN subscriptions s ON s.id = e.subscription_id
      WHERE s.id = ?1 AND s.cancelled_by = 'sin_completar'
        AND e.kind = 'cancelada' AND e.created_at > ?3
        AND NOT EXISTS (
          SELECT 1 FROM subscriptions other
            JOIN subscription_events oe ON oe.subscription_id = other.id
            JOIN outbox o ON o.dedupe_key = 'evento_suscripcion/' || oe.id
           WHERE other.account_id = s.account_id AND other.id != s.id
             AND other.cancelled_by = 'sin_completar' AND o.created_at > ?4)`,
  )
    .bind(
      subscriptionId,
      now.toISOString(),
      iso(now.getTime() - REJECTION_NOTICE_MS),
      iso(now.getTime() - SUBSCRIPTION_NOTICE_GAP_HOURS * HOUR),
    )
    .run();
  return meta.changes === 1;
};

/** Una consulta que no sirvió: se reintenta cada vez con más espera. */
const recordFailure = (env: Env, sub: SubscriptionRow, now: Date) =>
  env.DB.prepare(
    `UPDATE subscriptions
        SET check_failures = check_failures + 1,
            next_check_at = CASE WHEN next_check_at IS NOT NULL THEN ?3 END
      WHERE id = ?1 AND state_stamp = ?2`,
  )
    .bind(
      sub.id,
      sub.state_stamp,
      iso(now.getTime() + retryDelay(sub.check_failures + 1)),
    )
    .run();

export interface SubscriptionSync {
  subscription: SubscriptionRow;
  /** Mercado Pago no respondió, o su respuesta no se pudo aplicar. */
  error: boolean;
  /** Quedó al menos un correo en el outbox. */
  queued: boolean;
}

/**
 * Le pregunta a Mercado Pago por la suscripción y sus cobros, aplica lo que
 * responda y crea los pedidos que falten. `maxDeliveries` acota lo que hace una
 * ejecución del cron; lo que quede sale en la siguiente.
 */
export const syncSubscription = async (
  env: Env,
  sub: SubscriptionRow,
  now: Date,
  options: { known?: MpCharge; maxDeliveries?: number } = {},
): Promise<SubscriptionSync> => {
  const token = env.MP_ACCESS_TOKEN;
  if (!token || !sub.mp_preapproval_id) {
    return { subscription: sub, error: false, queued: false };
  }

  meterOf(env)?.http("mercado_pago");
  const [preapproval, search] = await Promise.all([
    getPreapproval(token, sub.mp_preapproval_id),
    fetchCharges(env, token, sub.mp_preapproval_id),
  ]);
  if (!preapproval.ok || !search.ok) {
    console.error("suscripcion_mp_no_consultada", {
      subscriptionId: sub.id,
      suscripcion: preapproval.ok ? "ok" : preapproval.error,
      cobros: search.ok ? "ok" : search.error,
    });
    await recordFailure(env, sub, now);
    return { subscription: sub, error: true, queued: false };
  }

  const at = now.toISOString();
  const stored = await loadCharges(env, sub.id);
  const charges = withKnown(search.data, options.known).map(parseCharge);
  const changed = charges.filter((charge) =>
    chargeChanged(stored.get(charge.id), charge),
  );
  if (changed.length > 0) {
    await env.DB.batch(
      changed.map((charge) => chargeStatement(env, sub.id, charge, at)),
    );
  }

  const isPaid = (charge: ParsedCharge) =>
    isPaidMpPayment(charge.payment_status ?? "", charge.payment_status_detail);
  const applied = await applyPreapproval(
    env,
    sub,
    preapproval.data,
    now,
    charges.some(isPaid),
  );
  if (!applied) return { subscription: sub, error: true, queued: false };

  const current = applied.subscription;
  const due = charges.filter(
    (charge): charge is ParsedCharge & { payment_id: string } => {
      const row = stored.get(charge.id);
      return (
        charge.payment_id !== null &&
        isPaid(charge) &&
        !row?.order_id &&
        !row?.issue
      );
    },
  );

  const limit = options.maxDeliveries ?? due.length;
  let queued = applied.queued;
  if (
    current.status === "cancelada" &&
    !current.activated_at &&
    !charges.some(isPaid) &&
    charges.some((charge) => charge.payment_status === "rejected") &&
    (await queueRejectionNotice(env, sub.id, now))
  ) {
    queued = true;
  }
  let pending = due.length > limit;
  let failed = false;
  for (const charge of due.slice(0, limit)) {
    const outcome = await settleCharge(env, token, current, charge, now);
    // También un cobro que solo abrió su alerta deja un correo pendiente.
    queued = true;
    if (outcome === "error") failed = true;
  }
  if (failed) pending = true;
  if (pending) {
    // El dinero ya entró: no espera a la revisión del día siguiente.
    await env.DB.prepare(
      `UPDATE subscriptions SET next_check_at = ?2
        WHERE id = ?1 AND (next_check_at IS NULL OR next_check_at > ?2)`,
    )
      .bind(sub.id, iso(now.getTime() + 15 * MINUTE))
      .run();
  }

  return { subscription: current, error: failed, queued };
};

/**
 * Cierra una suscripción que nadie autorizó en 48 horas. Primero en Mercado Pago:
 * si su enlace siguiera vivo, alguien podría autorizar un cobro que aquí ya no
 * existe.
 */
const closeAbandoned = async (env: Env, sub: SubscriptionRow, now: Date) => {
  if (!sub.mp_preapproval_id) {
    return applyPreapproval(env, sub, { id: null, status: "cancelled" }, now);
  }
  const token = env.MP_ACCESS_TOKEN;
  if (!token) return null;

  meterOf(env)?.http("mercado_pago");
  const result = await setPreapprovalStatus(
    token,
    sub.mp_preapproval_id,
    "cancelled",
  );
  if (!result.ok) {
    console.error("suscripcion_mp_no_cerrada", {
      subscriptionId: sub.id,
      error: result.error,
    });
    await recordFailure(env, sub, now);
    return null;
  }
  return applyPreapproval(env, sub, result.data, now);
};

const isAbandoned = (sub: SubscriptionRow, now: Date) =>
  sub.status === "pendiente" &&
  now.getTime() >= Date.parse(sub.created_at) + SUBSCRIPTION_PENDING_MS;

/** Las suscripciones a las que ya les toca consulta, para el lote del cron. */
export const dueSubscriptionsStatement = (
  env: Env,
  dueBy: string,
  limit: number,
) =>
  env.DB.prepare(
    `${SELECT_SUBSCRIPTION}
      WHERE s.next_check_at <= ?1 ORDER BY s.next_check_at LIMIT ?2`,
  ).bind(dueBy, limit);

/** La revisión de una suscripción en el cron. Los correos los envía él mismo. */
export const reconcileSubscription = async (
  env: Env,
  sub: SubscriptionRow,
  now: Date,
): Promise<{ error: boolean }> => {
  const sync = await syncSubscription(env, sub, now, { maxDeliveries: 1 });
  if (sync.error || !isAbandoned(sync.subscription, now)) {
    return { error: sync.error };
  }
  return {
    error: (await closeAbandoned(env, sync.subscription, now)) === null,
  };
};

// --- Cambios que pide una persona --------------------------------------------------

type StatusAction = "pausar" | "reanudar" | "cancelar";

const ACTIONS: Record<
  StatusAction,
  {
    from: readonly SubscriptionStatus[];
    to: SubscriptionStatus;
    mp: "paused" | "authorized" | "cancelled";
  }
> = {
  pausar: { from: ["activa"], to: "pausada", mp: "paused" },
  reanudar: { from: ["pausada"], to: "activa", mp: "authorized" },
  cancelar: {
    from: ["pendiente", "activa", "pausada"],
    to: "cancelada",
    mp: "cancelled",
  },
};

export type ChangeFailure =
  | { code: "accion_invalida"; estado: SubscriptionStatus }
  /** La suscripción cambió mientras tanto: hay que volver a mirarla. */
  | { code: "suscripcion_cambio" }
  | { code: "pasarela_no_disponible" }
  | { code: "catalogo_no_disponible" }
  | SubscriptionFailure;

type ChangeOutcome =
  { ok: true; subscription: SubscriptionRow; queued: boolean } | ChangeFailure;

/**
 * Pausa, reanuda o cancela. El orden importa: primero queda anotado quién lo
 * pidió, después se cambia en Mercado Pago y al final aquí. Si Mercado Pago no
 * responde, nada cambia aquí: decirle «cancelada» a alguien a quien le van a
 * seguir cobrando sería lo peor que puede pasar.
 */
const changeSubscriptionStatus = async (
  env: Env,
  sub: SubscriptionRow,
  action: StatusAction,
  by: "cliente" | "negocio",
  now: Date,
): Promise<ChangeOutcome> => {
  const { from, to, mp } = ACTIONS[action];
  if (!from.includes(sub.status)) {
    return { code: "accion_invalida", estado: sub.status };
  }
  const token = env.MP_ACCESS_TOKEN;
  if (sub.mp_preapproval_id && !token) {
    return { code: "pasarela_no_disponible" };
  }

  const claimed: SubscriptionRow = {
    ...sub,
    requested_status: to,
    requested_by: by,
    requested_at: now.toISOString(),
    state_stamp: newStamp(),
  };
  // Con la revisión vencida: si la respuesta de Mercado Pago se pierde, el cron
  // va a mirar en qué quedó en la siguiente pasada, no al otro día.
  const { meta } = await env.DB.prepare(
    `UPDATE subscriptions
        SET requested_status = ?3, requested_by = ?4, requested_at = ?5,
            state_stamp = ?6, next_check_at = ?5
      WHERE id = ?1 AND state_stamp = ?2`,
  )
    .bind(
      sub.id,
      sub.state_stamp,
      to,
      by,
      claimed.requested_at,
      claimed.state_stamp,
    )
    .run();
  if (meta.changes !== 1) return { code: "suscripcion_cambio" };

  let state: PreapprovalState = { id: null, status: mp };
  if (sub.mp_preapproval_id && token) {
    const result = await setPreapprovalStatus(token, sub.mp_preapproval_id, mp);
    if (!result.ok) {
      console.error("suscripcion_mp_no_cambiada", {
        subscriptionId: sub.id,
        accion: action,
        error: result.error,
      });
      // Un 4xx es que Mercado Pago no admite el cambio, casi siempre porque la
      // suscripción ya está en otro estado: se trae el suyo. Sin respuesta no se
      // sabe si lo hizo, así que la solicitud queda anotada y lo dirá la próxima
      // consulta.
      if (!result.status || result.status >= 500) {
        return { code: "pasarela_no_disponible" };
      }
      const sync = await syncSubscription(env, claimed, now);
      if (sync.error) return { code: "pasarela_no_disponible" };
      return sync.subscription.status === to
        ? { ok: true, subscription: sync.subscription, queued: sync.queued }
        : { code: "suscripcion_cambio" };
    }
    state = result.data;
  }

  const applied = await applyPreapproval(env, claimed, state, now);
  if (applied && applied.subscription.status === to) {
    return { ok: true, ...applied };
  }

  // El aviso de Mercado Pago pudo aplicarlo antes que esta respuesta.
  const current = await findSubscription(env, sub.id);
  if (current?.status === to) {
    return { ok: true, subscription: current, queued: true };
  }

  // Aceptó el cambio, pero su respuesta no lo muestra: se le pregunta otra vez.
  if (current?.mp_preapproval_id) {
    const sync = await syncSubscription(env, current, now);
    if (sync.subscription.status === to) {
      return {
        ok: true,
        subscription: sync.subscription,
        queued: sync.queued,
      };
    }
  }
  return { code: "suscripcion_cambio" };
};

/**
 * Cambia el café, la molienda o los datos de entrega de las próximas entregas. Lo
 * que ya se cobró no se toca: ese pedido ya existe. El café solo se cambia por
 * otro con el mismo cobro mensual, porque el cobro que autorizó el cliente en
 * Mercado Pago es por un monto fijo.
 */
const updateSubscription = async (
  env: Env,
  current: SubscriptionRow,
  change: SubscriptionUpdate,
  by: "cliente" | "negocio",
  now: Date,
): Promise<ChangeOutcome> => {
  const at = now.toISOString();
  let sub = current;

  for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt++) {
    if (attempt > 0) {
      const reloaded = await findSubscription(env, current.id);
      if (!reloaded) return { code: "suscripcion_cambio" };
      sub = reloaded;
    }
    if (sub.status !== "activa" && sub.status !== "pausada") {
      return { code: "accion_invalida", estado: sub.status };
    }

    const next = { ...sub, state_stamp: newStamp(), updated_at: at };
    const detail: Record<string, unknown> = {};

    if (change.productId && change.productId !== sub.product_id) {
      const catalog = await tryFetchCatalog(env.CATALOG_URL);
      if (!catalog) return { code: "catalogo_no_disponible" };
      const quote = quoteSubscription(catalog, {
        productId: change.productId,
        bags: sub.bags,
        expected: sub.amount,
      });
      if ("failure" in quote) return quote.failure;
      detail.cafe = { de: sub.product_name, a: quote.product.name };
      Object.assign(next, {
        product_id: quote.product.id,
        product_name: quote.product.name,
        product_brand: quote.product.brand,
        product_size: quote.product.size,
        list_price: quote.price.listPrice,
        unit_price: quote.price.unitPrice,
        subtotal: quote.price.subtotal,
        shipping: quote.price.shipping,
      });
    }
    if (change.grinding && change.grinding !== sub.grinding) {
      detail.molienda = { de: sub.grinding, a: change.grinding };
      next.grinding = change.grinding;
    }
    if (change.phone && change.phone !== sub.phone) {
      detail.celular = true;
      next.phone = change.phone;
    }
    if (change.delivery) {
      const { city, neighborhood, address } = change.delivery;
      const additional = change.delivery.additionalInfo ?? null;
      if (
        city !== sub.city ||
        neighborhood !== sub.neighborhood ||
        address !== sub.address ||
        additional !== sub.additional_info
      ) {
        detail.direccion = true;
        Object.assign(next, {
          city,
          neighborhood,
          address,
          additional_info: additional,
        });
      }
    }
    if (Object.keys(detail).length === 0) {
      return { ok: true, subscription: sub, queued: false };
    }

    const [updated] = await env.DB.batch([
      env.DB.prepare(
        `UPDATE subscriptions
            SET state_stamp = ?3, updated_at = ?4,
                product_id = ?5, product_name = ?6, product_brand = ?7, product_size = ?8,
                grinding = ?9, list_price = ?10, unit_price = ?11, subtotal = ?12, shipping = ?13,
                phone = ?14, city = ?15, neighborhood = ?16, address = ?17, additional_info = ?18
          WHERE id = ?1 AND state_stamp = ?2 AND status IN ('activa', 'pausada')`,
      ).bind(
        sub.id,
        sub.state_stamp,
        next.state_stamp,
        at,
        next.product_id,
        next.product_name,
        next.product_brand,
        next.product_size,
        next.grinding,
        next.list_price,
        next.unit_price,
        next.subtotal,
        next.shipping,
        next.phone,
        next.city,
        next.neighborhood,
        next.address,
        next.additional_info,
      ),
      ...eventStatements(env, {
        subscriptionId: sub.id,
        stamp: next.state_stamp,
        kind: "actualizada",
        actor: by,
        detail,
        visible: true,
        at,
      }),
    ]);
    if (updated.meta.changes === 1) {
      return { ok: true, subscription: next, queued: by === "negocio" };
    }
  }
  return { code: "suscripcion_cambio" };
};

/** Un cambio pedido desde la cuenta (`cliente`) o desde el panel (`negocio`). */
export const changeSubscription = (
  env: Env,
  sub: SubscriptionRow,
  change: SubscriptionChange,
  by: "cliente" | "negocio",
  now: Date,
): Promise<ChangeOutcome> =>
  change.accion === "actualizar"
    ? updateSubscription(env, sub, change, by, now)
    : changeSubscriptionStatus(env, sub, change.accion, by, now);

const UNAVAILABLE = ["pasarela_no_disponible", "catalogo_no_disponible"];

/** El código HTTP de un cambio que no se pudo hacer. */
export const changeFailureStatus = (failure: ChangeFailure) =>
  UNAVAILABLE.includes(failure.code) ? 503 : 409;

// --- Avisos ------------------------------------------------------------------------

const syncAndDeliver = async (
  env: Env,
  sub: SubscriptionRow,
  known?: MpCharge,
) => {
  const now = new Date();
  const sync = await syncSubscription(env, sub, now, { known });
  if (sync.queued) await deliverOutbox(env, now);
};

const findByPreapproval = (env: Env, preapprovalId: string) =>
  env.DB.prepare(`${SELECT_SUBSCRIPTION} WHERE s.mp_preapproval_id = ?1`)
    .bind(preapprovalId)
    .first<SubscriptionRow>();

/**
 * Un aviso sobre la autorización de cobro. Una que no es de la tienda (creada a
 * mano en Mercado Pago) no tiene suscripción aquí y se ignora. Tampoco importa
 * que llegue antes de guardar su número: el regreso del cliente o el cron la
 * encuentran después.
 */
export const handleSubscriptionNotice = async (
  env: Env,
  preapprovalId: string,
) => {
  const sub = await findByPreapproval(env, preapprovalId);
  if (sub) await syncAndDeliver(env, sub);
};

/** Un aviso sobre un cobro mensual: trae el cobro por su id y sincroniza. */
export const handleChargeNotice = async (env: Env, chargeId: string) => {
  if (!env.MP_ACCESS_TOKEN) return;

  const result = await getCharge(env.MP_ACCESS_TOKEN, chargeId);
  if (!result.ok) {
    console.error("cobro_suscripcion_no_consultado", {
      cobro: chargeId,
      error: result.error,
    });
    return;
  }
  const sub = await findByPreapproval(env, result.data.preapproval_id);
  if (sub) await syncAndDeliver(env, sub, result.data);
};

const SUBSCRIPTION_ID = /^SUS-\d{8}-\d{3,}$/;

/** El aviso de un pago cuya referencia es una suscripción y aún no tiene pedido. */
export const handleSubscriptionPayment = async (
  env: Env,
  reference: string,
) => {
  if (!SUBSCRIPTION_ID.test(reference)) return;
  const sub = await findSubscription(env, reference);
  if (sub) await syncAndDeliver(env, sub);
};
