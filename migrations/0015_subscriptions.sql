-- Migration number: 0015 	 2026-12-24T00:00:00.000Z
-- Suscripción mensual con cobro automático en Mercado Pago (FMC-0049, entrega
-- 2). Es aditiva: tres tablas nuevas y dos columnas vacías en `orders`.
--
--   · `subscriptions`: qué recibe el cliente cada mes, a dónde y por cuánto. Es
--     una copia de lo que aceptó, con el precio congelado: un cambio en el
--     catálogo no le cambia el cobro.
--   · `subscription_charges`: cada cobro mensual que reporta Mercado Pago, con el
--     pedido que creó. Un cobro aprobado crea un pedido normal, ya pagado, así
--     que el panel, el resumen, los reembolsos y el historial del cliente lo
--     tratan como a cualquier otro.
--   · `subscription_events`: qué cambió, cuándo y quién lo hizo. De ahí salen
--     las constancias que recibe el cliente y lo que ve el negocio en su
--     resumen.
--
-- Un pedido de suscripción no tiene orden de Mercado Pago (la Orders API no
-- interviene en estos cobros): su `mp_order_id` es el número del pago. El índice
-- único de esa columna impide que un mismo cobro cree dos pedidos.

CREATE TABLE subscriptions (
  -- `SUS-AAAAMMDD-NNN`. Es también la referencia externa en Mercado Pago.
  id TEXT PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts (id),
  status TEXT NOT NULL DEFAULT 'pendiente',
  -- Quién la terminó. `sin_completar`: nunca se autorizó el cobro.
  cancelled_by TEXT,

  -- La genera el navegador y la reenvía en cada reintento.
  idempotency_key TEXT NOT NULL UNIQUE,

  product_id TEXT NOT NULL,
  product_name TEXT NOT NULL,
  product_brand TEXT,
  product_size TEXT,
  grinding TEXT NOT NULL,
  bags INTEGER NOT NULL,

  -- `unit_price` ya trae el descuento; `list_price` es el del catálogo ese día.
  -- `amount` es lo que se cobra cada mes, envío incluido.
  list_price INTEGER NOT NULL,
  discount_percent INTEGER NOT NULL,
  unit_price INTEGER NOT NULL,
  subtotal INTEGER NOT NULL,
  shipping INTEGER NOT NULL,
  amount INTEGER NOT NULL,

  -- El correo no se copia: es siempre el vigente de la cuenta.
  customer_name TEXT NOT NULL,
  customer_surname TEXT NOT NULL,
  phone TEXT NOT NULL,
  document_type TEXT NOT NULL,
  document_number TEXT NOT NULL,
  city TEXT NOT NULL,
  neighborhood TEXT NOT NULL,
  address TEXT NOT NULL,
  additional_info TEXT,

  -- El correo con que paga en Mercado Pago, que puede ser otro: si no coincide
  -- con el de quien autoriza, Mercado Pago rechaza el pago.
  payer_email TEXT NOT NULL,

  terms_version TEXT NOT NULL,
  privacy_policy_version TEXT NOT NULL,

  -- Mercado Pago: la autorización del cobro (`preapproval`), su enlace y la
  -- fecha de la última versión aplicada, para no aplicar una más vieja.
  mp_preapproval_id TEXT,
  mp_checkout_url TEXT,
  mp_updated_at TEXT,
  next_payment_date TEXT,

  -- Un cambio pedido a Mercado Pago que todavía no se confirma, y quién lo
  -- pidió. El aviso de Mercado Pago puede llegar antes que su respuesta: sin
  -- esto, una cancelación del cliente quedaría como hecha por la pasarela.
  requested_status TEXT,
  requested_by TEXT,
  requested_at TEXT,

  -- Cambia con cada escritura, y cada escritura exige la que leyó.
  state_stamp TEXT NOT NULL,

  -- Próxima consulta a Mercado Pago; vacía cuando ya no hace falta.
  next_check_at TEXT,
  check_failures INTEGER NOT NULL DEFAULT 0,
  last_successful_check_at TEXT,

  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  activated_at TEXT,
  cancelled_at TEXT,
  -- Se borró la copia de los datos personales.
  suppressed_at TEXT,

  CHECK (status IN ('pendiente', 'activa', 'pausada', 'cancelada')),
  CHECK (cancelled_by IN ('cliente', 'negocio', 'pasarela', 'sin_completar')),
  CHECK ((status = 'cancelada') = (cancelled_by IS NOT NULL)),
  CHECK (requested_status IN ('activa', 'pausada', 'cancelada')),
  CHECK (requested_by IN ('cliente', 'negocio')),
  CHECK (bags > 0),
  CHECK (typeof(list_price) = 'integer' AND typeof(unit_price) = 'integer'
         AND typeof(subtotal) = 'integer' AND typeof(shipping) = 'integer'
         AND typeof(amount) = 'integer'),
  CHECK (unit_price > 0 AND shipping >= 0),
  CHECK (subtotal = unit_price * bags AND amount = subtotal + shipping)
);

CREATE UNIQUE INDEX idx_subscriptions_mp_preapproval_id
  ON subscriptions (mp_preapproval_id) WHERE mp_preapproval_id IS NOT NULL;
CREATE INDEX idx_subscriptions_account_id ON subscriptions (account_id);
CREATE INDEX idx_subscriptions_created_at ON subscriptions (created_at DESC);
CREATE INDEX idx_subscriptions_next_check ON subscriptions (next_check_at)
  WHERE next_check_at IS NOT NULL;

-- Sin `ON DELETE CASCADE`, igual que `mp_payments`: un cobro no se puede ir con
-- su suscripción ni con su pedido.
CREATE TABLE subscription_charges (
  -- El id del cobro mensual en Mercado Pago (`authorized_payment`).
  id TEXT PRIMARY KEY,
  subscription_id TEXT NOT NULL REFERENCES subscriptions (id),

  -- `scheduled`, `processed`, `recycling` (reintentando) o `cancelled`. Como
  -- texto: un estado nuevo de Mercado Pago no debe romper la lectura.
  status TEXT NOT NULL,
  amount INTEGER NOT NULL,
  debit_date TEXT,
  retry_attempt INTEGER NOT NULL DEFAULT 0,
  -- El último pago del cobro. Cada reintento puede ser un pago distinto.
  payment_id TEXT,
  payment_status TEXT,
  payment_status_detail TEXT,

  order_id TEXT REFERENCES orders (id),
  -- Por qué un cobro aprobado necesita que una persona lo mire.
  issue TEXT,

  mp_updated_at TEXT,
  first_seen_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,

  CHECK (typeof(amount) = 'integer' AND amount >= 0),
  CHECK (issue IN ('monto_no_coincide', 'suscripcion_suprimida', 'suscripcion_cancelada'))
);

CREATE INDEX idx_subscription_charges_subscription_id
  ON subscription_charges (subscription_id);
-- Los aprobados sin pedido: el cron los busca en cada ejecución.
CREATE INDEX idx_subscription_charges_unfulfilled
  ON subscription_charges (updated_at) WHERE order_id IS NULL AND issue IS NULL;
CREATE UNIQUE INDEX idx_subscription_charges_order_id
  ON subscription_charges (order_id) WHERE order_id IS NOT NULL;

CREATE TABLE subscription_events (
  -- Un UUID: el correo de constancia lo usa como referencia.
  id TEXT PRIMARY KEY,
  subscription_id TEXT NOT NULL REFERENCES subscriptions (id),
  kind TEXT NOT NULL,
  actor TEXT NOT NULL,
  -- JSON con lo que cambió. Nunca un dato personal: de una dirección nueva solo
  -- se anota que cambió, para que suprimir los datos no dependa de esta tabla.
  detail TEXT,
  created_at TEXT NOT NULL,
  -- El resumen al negocio lleva las altas y las cancelaciones.
  digest_sent INTEGER NOT NULL DEFAULT 1,

  CHECK (kind IN ('activada', 'pausada', 'reanudada', 'cancelada', 'actualizada')),
  CHECK (actor IN ('negocio', 'pasarela', 'cron', 'cliente')),
  CHECK (digest_sent IN (0, 1))
);

CREATE INDEX idx_subscription_events_subscription_id
  ON subscription_events (subscription_id);
CREATE INDEX idx_subscription_events_digest ON subscription_events (created_at)
  WHERE digest_sent = 0;

-- La suscripción que creó el pedido y qué entrega es, contando desde 1 y sin las
-- canceladas: la primera lleva el regalo de bienvenida.
ALTER TABLE orders ADD COLUMN subscription_id TEXT REFERENCES subscriptions (id);
ALTER TABLE orders ADD COLUMN subscription_delivery INTEGER;

CREATE INDEX idx_orders_subscription_id ON orders (subscription_id)
  WHERE subscription_id IS NOT NULL;
