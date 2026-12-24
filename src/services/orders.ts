import type { Catalog } from "@/schemas/catalog";
import type { OrderRequest } from "@/schemas/order";
import {
  getOrderPayments,
  loadMoneyState,
  planRefunds,
  refundStatements,
} from "@/services/mpRefunds";
import { closingTime, nextAudit } from "@/services/mpSchedule";
import { listOrderAlerts } from "@/services/paymentAlerts";
import type { Env } from "@/types/env";
import {
  CANCELLED,
  computeTotals,
  EMAIL_AWAITING_PAYMENT,
  isPaidMpPayment,
  MP_PAYMENT_REFUNDED,
  nextStatuses,
  parseCopPrice,
  type OrderActor,
  type PaymentMethod,
  type PricedLine,
  type Totals,
} from "@/utils/constants";

export type PricingFailure =
  | { code: "producto_inexistente"; productId: string }
  | { code: "producto_agotado"; productId: string }
  | { code: "precio_desactualizado"; productId: string; actual: number }
  | { code: "total_no_coincide"; actual: number };

export interface PricedOrder {
  lines: PricedLine[];
  totals: Totals;
}

/**
 * Arma las líneas del pedido con los precios del catálogo, ignorando los que
 * mandó el navegador. Los precios del cliente solo se comparan: si difieren es
 * que su carrito quedó viejo (se guarda 14 días) y los precios cambiaron desde
 * entonces, y cobrarle otra cosa sin avisarle sería incorrecto.
 */
export const priceOrder = (
  request: OrderRequest,
  catalog: Catalog,
): PricedOrder | { failures: PricingFailure[] } => {
  const failures: PricingFailure[] = [];
  const lines: PricedLine[] = [];

  for (const item of request.items) {
    const product = catalog.products.find((p) => p.id === item.productId);

    if (!product) {
      failures.push({
        code: "producto_inexistente",
        productId: item.productId,
      });
      continue;
    }

    if (!product.stock) {
      failures.push({ code: "producto_agotado", productId: item.productId });
      continue;
    }

    const unitPrice = parseCopPrice(product.price);
    if (unitPrice !== item.unitPrice) {
      failures.push({
        code: "precio_desactualizado",
        productId: item.productId,
        actual: unitPrice,
      });
    }

    lines.push({
      productId: product.id,
      name: product.name,
      brand: product.brand,
      size: product.size,
      grinding: item.grinding,
      quantity: item.quantity,
      unitPrice,
      shippingPrice: product.shippingPrice,
    });
  }

  if (failures.length > 0) return { failures };

  const totals = computeTotals(lines);
  if (totals.total !== request.declaredTotal) {
    return { failures: [{ code: "total_no_coincide", actual: totals.total }] };
  }

  return { lines, totals };
};

/**
 * Camino degradado: el catálogo no cargó. Se acepta el pedido con lo que
 * mandó el navegador y se marca como no verificado, porque perder una venta es
 * peor que registrar un precio que alguien revisará antes de despachar.
 */
export const priceFromClient = (request: OrderRequest): PricedOrder => ({
  lines: request.items.map((item) => ({
    productId: item.productId,
    name: null,
    brand: null,
    size: null,
    grinding: item.grinding,
    quantity: item.quantity,
    unitPrice: item.unitPrice,
    shippingPrice: 0,
  })),
  totals: {
    subtotal: request.declaredTotal,
    shipping: 0,
    total: request.declaredTotal,
  },
});

const pad = (n: number, width: number) => String(n).padStart(width, "0");

// Colombia es UTC−5 y no usa horario de verano, así que un desplazamiento fijo
// alcanza. Sin esto, todo pedido que entra después de las 7pm queda numerado
// con la fecha del día siguiente, y el negocio lo ve como "pedido del 16"
// cuando llegó la tarde del 15. `created_at` se sigue guardando en UTC.
const COLOMBIA_OFFSET_MS = -5 * 60 * 60 * 1000;

/** Fecha calendario en Colombia, para el número de pedido: "20260915" */
export const colombianDayStamp = (now: Date): string => {
  const local = new Date(now.getTime() + COLOMBIA_OFFSET_MS);
  return `${local.getUTCFullYear()}${pad(local.getUTCMonth() + 1, 2)}${pad(local.getUTCDate(), 2)}`;
};

/** Número legible por el que el cliente pregunta: FM-20260915-001 */
export const buildOrderId = async (db: D1Database, now: Date) => {
  const prefix = `FM-${colombianDayStamp(now)}-`;

  const row = await db
    .prepare("SELECT COUNT(*) AS n FROM orders WHERE id LIKE ?1")
    .bind(`${prefix}%`)
    .first<{ n: number }>();

  return `${prefix}${pad((row?.n ?? 0) + 1, 3)}`;
};

export interface PersistArgs {
  orderId: string;
  request: OrderRequest;
  priced: PricedOrder;
  pricesVerified: boolean;
  /** La cuenta de la sesión iniciada, si el pedido llegó con un token válido. */
  accountId: number | null;
  now: Date;
}

export const persistOrder = async (env: Env, args: PersistArgs) => {
  const { orderId, request, priced, pricesVerified, accountId, now } = args;
  const { contact, delivery, payment } = request;
  const timestamp = now.toISOString();
  const isMercadoPago = payment.method === "mercado_pago";

  // La ficha es del documento (FMC-0053) y sus datos los define el último
  // pedido, consentimiento incluido: sin la casilla marcada, deja de recibir
  // novedades. La fecha del consentimiento solo se mueve cuando el valor
  // cambia. Los celulares y correos anteriores quedan en `orders`.
  const upsertCustomer = env.DB.prepare(
    `INSERT INTO customers (
       document_type, document_number, phone, name, surname, email, city,
       whatsapp_marketing, marketing_updated_at, created_at, updated_at
     ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?9,?9)
     ON CONFLICT (document_type, document_number) DO UPDATE SET
       phone = excluded.phone,
       name = excluded.name,
       surname = excluded.surname,
       email = excluded.email,
       city = excluded.city,
       marketing_updated_at = CASE
         WHEN customers.whatsapp_marketing <> excluded.whatsapp_marketing
         THEN excluded.marketing_updated_at
         ELSE customers.marketing_updated_at
       END,
       whatsapp_marketing = excluded.whatsapp_marketing,
       updated_at = excluded.updated_at`,
  ).bind(
    payment.documentType,
    payment.documentNumber,
    contact.phone,
    contact.name,
    contact.surname,
    contact.email,
    delivery.city,
    contact.whatsappOptIn ? 1 : 0,
    timestamp,
  );

  // La ficha se busca por documento dentro del mismo lote: el upsert de arriba
  // ya corrió cuando llega esta instrucción. La cuenta es la de la sesión, y
  // sin sesión la del correo escrito, si es el de una cuenta.
  //
  // Cuidado al agregar o quitar una columna: los `?N` son posicionales y van en
  // orden salvo `customer_id` y `account_id`, que llevan subconsulta, así que
  // hay que renumerar todo lo que venga después y dejar tantos `?N` como
  // valores tenga el `.bind(...)`. Las pruebas no ejecutan este SQL (no hay
  // binding de D1), así que un descuadre solo se ve en producción: así se
  // rompió en FMC-0025.
  const insertOrder = env.DB.prepare(
    `INSERT INTO orders (
       id, created_at, status, idempotency_key,
       customer_name, customer_surname, email, phone, whatsapp_opt_in,
       city, neighborhood, address, additional_info,
       document_type, document_number, payment_method,
       subtotal, shipping, total, prices_verified,
       customer_id, account_id,
       marketing_consent_version, privacy_policy_version, terms_version,
       email_status, mp_next_check_at, mp_check_kind
     ) VALUES (
       ?1,?2,'nuevo',?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,
       (SELECT id FROM customers WHERE document_type = ?13 AND document_number = ?14),
       COALESCE(?20, (SELECT id FROM accounts WHERE email = lower(?6))),
       ?21, ?22, ?23, ?24, ?25, ?26
     )`,
  ).bind(
    orderId,
    timestamp,
    request.idempotencyKey,
    contact.name,
    contact.surname,
    contact.email,
    contact.phone,
    contact.whatsappOptIn ? 1 : 0,
    delivery.city,
    delivery.neighborhood,
    delivery.address,
    delivery.additionalInfo ?? null,
    payment.documentType,
    payment.documentNumber,
    payment.method,
    priced.totals.subtotal,
    priced.totals.shipping,
    priced.totals.total,
    pricesVerified ? 1 : 0,
    accountId,
    contact.marketingConsentVersion ?? null,
    contact.privacyPolicyVersion ?? null,
    contact.termsVersion ?? null,
    // Con Mercado Pago la confirmación sale al aprobarse el pago, no ahora.
    isMercadoPago ? EMAIL_AWAITING_PAYMENT : "pendiente",
    // Un pedido de Mercado Pago nace con su cierre programado: si nunca se
    // abre la orden (Mercado Pago no respondió), nadie pudo pagarlo y el cron
    // lo cancela a las 26 horas. Al abrirse la orden pasa a revisión de rutina.
    isMercadoPago ? new Date(closingTime(timestamp)).toISOString() : null,
    isMercadoPago ? "cierre" : null,
  );

  const insertItems = priced.lines.map((line) =>
    env.DB.prepare(
      `INSERT INTO order_items (order_id, product_id, name, brand, grinding, size, unit_price, quantity)
       VALUES (?1,?2,?3,?4,?5,?6,?7,?8)`,
    ).bind(
      orderId,
      line.productId,
      line.name ?? line.productId,
      line.brand,
      line.grinding,
      line.size,
      line.unitPrice,
      line.quantity,
    ),
  );

  // Un solo batch: D1 lo ejecuta como transacción, así que cliente, pedido y
  // líneas entran juntos o no entra ninguno.
  await env.DB.batch([upsertCustomer, insertOrder, ...insertItems]);
};

/** Deja rastro de si el correo al cliente salió, para que el panel lo muestre. */
export const recordEmailStatus = (env: Env, orderId: string, status: string) =>
  env.DB.prepare("UPDATE orders SET email_status = ?2 WHERE id = ?1")
    .bind(orderId, status.slice(0, 200))
    .run();

export const findByIdempotencyKey = (env: Env, key: string) =>
  env.DB.prepare(
    "SELECT id, total, prices_verified, payment_method FROM orders WHERE idempotency_key = ?1",
  )
    .bind(key)
    .first<{
      id: string;
      total: number;
      prices_verified: number;
      payment_method: string;
    }>();

// --- Panel de control (fase 4) ---------------------------------------------

export interface OrderListItem {
  id: string;
  created_at: string;
  customer_name: string;
  customer_surname: string;
  city: string;
  total: number;
  payment_method: string;
  status: string;
  // Para que el panel marque en la lista los pedidos cuya notificación falló.
  email_status: string;
  // Pagos de Mercado Pago con un reembolso sin cerrar (abierto, por verificar
  // o excedido), para marcarlos en la lista.
  refunds_pending: number;
  // Alertas abiertas del pedido o de sus pagos.
  alerts_open: number;
  // La suscripción que lo creó, para marcarlo en la lista.
  subscription_id: string | null;
}

export interface ListOrdersArgs {
  limit: number;
  offset: number;
  q?: string;
  status?: string;
  // `abierto`, `por_verificar`, `resuelto` o `excedido`: pedidos con algún
  // pago en esa situación de reembolso. `pendiente` reúne los que siguen sin
  // cerrar, sea cual sea su situación.
  refund?: string;
  // Solo los pedidos con alguna alerta abierta.
  withAlerts?: boolean;
}

// Los reembolsos que todavía piden algo del negocio.
const REFUND_UNSETTLED = "('abierto', 'por_verificar', 'excedido')";

// Las alertas abiertas de un pedido: también las de sus pagos, que llevan el
// número del pedido en el detalle.
const OPEN_ALERTS = `FROM alerts a
  WHERE a.resolved_at IS NULL AND json_extract(a.detail, '$.pedido') = orders.id`;

// `q` busca por número de pedido y también por los datos con los que un cliente
// suele preguntar: documento, celular, correo o nombre completo.
const ORDER_FILTERS = `(?1 IS NULL
    OR id LIKE ?1
    OR document_number LIKE ?1
    OR phone LIKE ?1
    OR email LIKE ?1
    OR (customer_name || ' ' || customer_surname) LIKE ?1)
  AND (?2 IS NULL OR status = ?2)
  AND (?3 IS NULL OR EXISTS (
    SELECT 1 FROM mp_payments p
     WHERE p.order_id = orders.id
       AND (p.refund_case = ?3
            OR (?3 = 'pendiente' AND p.refund_case IN ${REFUND_UNSETTLED}))))
  AND (?4 = 0 OR EXISTS (SELECT 1 ${OPEN_ALERTS}))`;

/**
 * `q` y `status` viajan siempre como parámetros, presentes o no: es más
 * simple que armar el `WHERE` a mano según qué filtros llegaron, y evita
 * cualquier duda sobre si un valor termina interpolado en el SQL.
 */
export const listOrders = async (
  env: Env,
  args: ListOrdersArgs,
): Promise<{ orders: OrderListItem[]; total: number }> => {
  const q = args.q ? `%${args.q}%` : null;
  const status = args.status ?? null;
  const refund = args.refund ?? null;
  const withAlerts = args.withAlerts ? 1 : 0;

  const [rows, countRow] = await Promise.all([
    env.DB.prepare(
      `SELECT id, created_at, customer_name, customer_surname, city, total, payment_method, status,
              email_status, subscription_id,
              (SELECT COUNT(*) FROM mp_payments p
                WHERE p.order_id = orders.id
                  AND p.refund_case IN ${REFUND_UNSETTLED}) AS refunds_pending,
              (SELECT COUNT(*) ${OPEN_ALERTS}) AS alerts_open
       FROM orders
       WHERE ${ORDER_FILTERS}
       ORDER BY created_at DESC, id DESC
       LIMIT ?5 OFFSET ?6`,
    )
      .bind(q, status, refund, withAlerts, args.limit, args.offset)
      .all<OrderListItem>(),
    env.DB.prepare(`SELECT COUNT(*) AS n FROM orders WHERE ${ORDER_FILTERS}`)
      .bind(q, status, refund, withAlerts)
      .first<{ n: number }>(),
  ]);

  return { orders: rows.results, total: countRow?.n ?? 0 };
};

export interface OrderRow {
  id: string;
  created_at: string;
  status: string;
  customer_name: string;
  customer_surname: string;
  email: string;
  phone: string;
  whatsapp_opt_in: number;
  city: string;
  neighborhood: string;
  address: string;
  additional_info: string | null;
  document_type: string;
  document_number: string;
  payment_method: string;
  subtotal: number;
  shipping: number;
  total: number;
  email_status: string;
  prices_verified: number;
  customer_id: number | null;
  marketing_consent_version: string | null;
  privacy_policy_version: string | null;
  terms_version: string | null;
  // Mercado Pago (`migrations/0014`); vacíos en los demás métodos de pago.
  mp_order_id: string | null;
  mp_checkout_url: string | null;
  mp_expires_at: string | null;
  mp_status: string | null;
  mp_status_detail: string | null;
  paid_at: string | null;
  // Conciliación (`FMC-0049`): cuándo respondió bien Mercado Pago por última
  // vez, qué toca revisar y cuándo, y si hay algo que una persona tiene que
  // mirar. Las huellas son internas y el panel no las usa.
  mp_last_successful_check_at: string | null;
  mp_failures: number;
  mp_in_progress_since: string | null;
  mp_anomaly: string | null;
  mp_anomaly_at: string | null;
  mp_next_check_at: string | null;
  mp_check_kind: string | null;
  mp_audit_next_at: string | null;
  mp_audit_step: number;
  // La versión del dinero: el panel la devuelve al registrar un movimiento de
  // reembolso, para que no se decida sobre cifras que ya cambiaron.
  mp_state_stamp: string | null;
  // La suscripción que creó el pedido y qué entrega es (`migrations/0015`).
  subscription_id: string | null;
  subscription_delivery: number | null;
}

export interface OrderItemRow {
  id: number;
  order_id: string;
  product_id: string;
  name: string;
  brand: string | null;
  grinding: string | null;
  size: string | null;
  unit_price: number;
  quantity: number;
}

export interface OrderStatusHistoryRow {
  id: number;
  order_id: string;
  from_status: string;
  to_status: string;
  changed_at: string;
  actor: OrderActor;
}

export const getOrderDetail = async (env: Env, id: string) => {
  const order = await env.DB.prepare("SELECT * FROM orders WHERE id = ?1")
    .bind(id)
    .first<OrderRow>();

  if (!order) return null;

  const isMercadoPago = order.payment_method === "mercado_pago";
  const [items, history, mercadoPago, alerts] = await Promise.all([
    env.DB.prepare("SELECT * FROM order_items WHERE order_id = ?1 ORDER BY id")
      .bind(id)
      .all<OrderItemRow>(),
    env.DB.prepare(
      "SELECT * FROM order_status_history WHERE order_id = ?1 ORDER BY changed_at",
    )
      .bind(id)
      .all<OrderStatusHistoryRow>(),
    // Solo los pedidos de Mercado Pago tienen pagos que mostrar.
    isMercadoPago
      ? getOrderPayments(env, id)
      : Promise.resolve({ payments: [], movements: [], refundHistory: [] }),
    isMercadoPago ? listOrderAlerts(env, id) : Promise.resolve([]),
  ]);

  return {
    order,
    items: items.results,
    history: history.results,
    payments: mercadoPago.payments,
    refundMovements: mercadoPago.movements,
    refundHistory: mercadoPago.refundHistory,
    alerts,
  };
};

export type StatusUpdateFailure =
  | { code: "pedido_no_encontrado" }
  | { code: "transicion_invalida"; permitidos: string[] };

export interface StatusUpdateOptions {
  actor?: OrderActor;
  /**
   * Solo si el pedido sigue en `nuevo` y sin pagar. Es lo que exige el cron al
   * cancelar por vencimiento: desde `pago_confirmado` también se puede
   * cancelar, y sin esto un pago confirmado por otra vía entre la consulta y
   * la cancelación terminaría cancelado.
   */
  expectUnpaid?: boolean;
  /**
   * Solo si el dinero del pedido sigue en esta versión: la que dejó la
   * consulta a Mercado Pago sobre la que se decidió cancelar.
   */
  expectStamp?: string | null;
}

interface CurrentOrder {
  status: string;
  payment_method: string;
  paid_at: string | null;
  created_at: string;
  mp_order_id: string | null;
  mp_state_stamp: string | null;
  mp_audit_step: number;
}

/**
 * Valida la transición contra el flujo del método de pago del pedido —nunca
 * la que mande el panel— y deja rastro en `order_status_history` en el mismo
 * lote que el cambio de estado.
 *
 * Cancelar un pedido de Mercado Pago también toca su dinero, y eso va en el
 * mismo lote: cada pago cobrado queda con reembolso adeudado, recalculado
 * desde sus movimientos, y la versión del dinero cambia. El lote exige la
 * versión que se leyó, así que si una consulta a Mercado Pago aplicó algo en
 * medio, no cancela y la ruta responde 409 para que el panel recargue.
 */
export const updateOrderStatus = async (
  env: Env,
  id: string,
  to: string,
  now: Date,
  options: StatusUpdateOptions = {},
): Promise<StatusUpdateFailure | { ok: true }> => {
  const actor = options.actor ?? "negocio";
  const current = await env.DB.prepare(
    `SELECT status, payment_method, paid_at, created_at, mp_order_id,
            mp_state_stamp, mp_audit_step
       FROM orders WHERE id = ?1`,
  )
    .bind(id)
    .first<CurrentOrder>();

  if (!current) return { code: "pedido_no_encontrado" };

  const allowed = nextStatuses(
    current.payment_method as PaymentMethod,
    current.status,
  );
  if (!allowed.includes(to)) {
    return { code: "transicion_invalida", permitidos: allowed };
  }
  if (
    (options.expectUnpaid &&
      (current.status !== "nuevo" || current.paid_at !== null)) ||
    (options.expectStamp !== undefined &&
      options.expectStamp !== current.mp_state_stamp)
  ) {
    return { code: "transicion_invalida", permitidos: [] };
  }

  const timestamp = now.toISOString();
  const moneyChange =
    to === CANCELLED && current.payment_method === "mercado_pago";

  if (!moneyChange) {
    // Las dos instrucciones exigen que el pedido siga en el estado que se leyó
    // (FMC-0055): si otro cambio llegó en medio, ninguna aplica y no se pisa.
    const [, updated] = await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO order_status_history (order_id, from_status, to_status, changed_at, actor)
         SELECT ?1, ?2, ?3, ?4, ?5
          WHERE EXISTS (SELECT 1 FROM orders WHERE id = ?1 AND status = ?2)`,
      ).bind(id, current.status, to, timestamp, actor),
      env.DB.prepare(
        "UPDATE orders SET status = ?3 WHERE id = ?1 AND status = ?2",
      ).bind(id, current.status, to),
    ]);
    return updated.meta.changes === 0
      ? { code: "transicion_invalida", permitidos: [] }
      : { ok: true };
  }

  // Cancelar un pedido que Mercado Pago ya cobró deja sus pagos con reembolso
  // adeudado: el dinero no puede quedarse sin rastro. Si el negocio lo devolvió
  // antes de cancelar, la deuda nace saldada en vez de figurar como dinero
  // devuelto de más.
  const money = await loadMoneyState(env, id);
  const refunds = planRefunds({
    payments: money.payments.map((payment) => ({
      id: payment.id,
      amount: payment.amount,
      refunded: payment.refunded_amount,
      paid: isPaidMpPayment(payment.status, payment.status_detail),
      returned: MP_PAYMENT_REFUNDED.includes(payment.status),
    })),
    stored: money.payments,
    movements: money.movements,
    reasonFor: () => "pedido_cancelado",
    now,
  });

  // Quién cancela decide qué sigue. El negocio puede cancelar justo cuando
  // entraba un pago, así que se vuelve a mirar la orden de inmediato. El cron
  // cancela después de una consulta confiable: ya no hay nada que conciliar, y
  // queda la vigilancia posterior al cierre.
  const recheck = actor !== "cron" && current.mp_order_id !== null;
  const audit =
    !recheck && current.mp_order_id !== null && current.mp_audit_step === 0
      ? nextAudit(0, now.getTime())
      : null;

  const stamp = crypto.randomUUID();
  const statements: D1PreparedStatement[] = [
    env.DB.prepare(
      `INSERT INTO order_status_history (order_id, from_status, to_status, changed_at, actor)
       SELECT ?1, ?2, ?3, ?4, ?5
        WHERE EXISTS (
          SELECT 1 FROM orders
           WHERE id = ?1 AND status = ?2 AND mp_state_stamp IS ?6
             AND (?7 = 0 OR paid_at IS NULL))`,
    ).bind(
      id,
      current.status,
      to,
      timestamp,
      actor,
      current.mp_state_stamp,
      options.expectUnpaid ? 1 : 0,
    ),
    env.DB.prepare(
      `UPDATE orders
          SET status = ?3, mp_state_stamp = ?5,
              mp_next_check_at = ?6, mp_check_kind = ?7,
              mp_audit_next_at = COALESCE(?8, mp_audit_next_at),
              mp_audit_step = COALESCE(?9, mp_audit_step)
        WHERE id = ?1 AND status = ?2 AND mp_state_stamp IS ?4
          AND (?10 = 0 OR paid_at IS NULL)`,
    ).bind(
      id,
      current.status,
      to,
      current.mp_state_stamp,
      stamp,
      recheck ? timestamp : null,
      recheck ? "incierto" : null,
      audit?.at ? new Date(audit.at).toISOString() : null,
      audit?.step ?? null,
      options.expectUnpaid ? 1 : 0,
    ),
    ...refundStatements(env, {
      orderId: id,
      stamp,
      plan: refunds,
      actor,
      now,
      verified: false,
    }),
  ];

  const [, updated] = await env.DB.batch(statements);
  if (updated.meta.changes === 0) {
    return { code: "transicion_invalida", permitidos: [] };
  }

  return { ok: true };
};
