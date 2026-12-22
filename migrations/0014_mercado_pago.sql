-- Migration number: 0014 	 2026-12-17T00:00:00.000Z
-- Pago con tarjeta, PSE o Transferencia con Bancolombia a través de Mercado
-- Pago (FMC-0049, entrega 1), con Checkout Pro vía Orders API.
--
-- Un pedido de Mercado Pago se guarda antes de pagarse, igual que uno de
-- BRE-B, y pasa a `pago_confirmado` cuando Mercado Pago confirma el pago. Para
-- eso `orders` necesita:
--
--   · `mercado_pago` en la CHECK de `payment_method`. SQLite no cambia una
--     CHECK con `ALTER TABLE`: hay que reconstruir la tabla.
--   · La orden de Mercado Pago del pedido (`mp_order_id`), su enlace de pago y
--     hasta cuándo se puede empezar a pagar (`mp_expires_at`). Un pedido tiene
--     una sola orden: el enlace se guarda y se reutiliza.
--   · El último estado que Mercado Pago reportó, con la fecha y la huella de
--     esa versión, para no aplicar una respuesta vieja.
--   · El calendario de conciliación: cuándo se vuelve a consultar el pedido y
--     por qué, y aparte la vigilancia posterior al cierre.
--   · `paid_at`: cuándo se confirmó aquí el pago. Un pedido de Mercado Pago sin
--     esta fecha no se prepara ni sale en el resumen.
--
-- Y estas tablas nuevas:
--
--   · `mp_payments`: cada pago que Mercado Pago reporta para un pedido, con el
--     estado de su reembolso. Un pedido puede tener varios intentos y, por error
--     del comprador, más de un pago aprobado; el reembolso va por pago.
--   · `refund_movements`: lo que se debe devolver y lo que se devolvió, como
--     movimientos que no se editan ni se borran.
--   · `mp_refund_history`: cada cambio en lo que reporta Mercado Pago y en el
--     estado del reembolso.
--   · `outbox`: los correos que un cambio deja pendientes, escritos en el mismo
--     lote que el cambio.
--   · `cron_runs`: lo que hizo y consumió cada ejecución del cron de pagos.
--   · `alerts`: las incidencias que el panel le muestra al negocio.
--
-- De paso salen `notify_whatsapp`, `whatsapp_status` y `bre_key`, que ningún
-- código lee ni escribe desde FMC-0024 y FMC-0025.
--
-- `order_status_history` suma `actor`: con Mercado Pago, además del negocio
-- cambian estados el webhook, el regreso del cliente y el cron, y el panel
-- tiene que poder decir quién hizo cada cambio.
--
-- Todo el dinero va en pesos enteros, y las columnas nuevas de dinero lo
-- exigen con `typeof(...) = 'integer'`: una columna INTEGER de SQLite guarda
-- sin quejarse un 45000.5 como REAL.
--
-- **Excepción documentada a la regla de migraciones aditivas**, como la 0012:
-- producción solo tiene pedidos de prueba y el dueño lo autorizó el
-- 2026-12-17, con un marcador de D1 Time Travel tomado antes del merge. El
-- código anterior sí aguanta los segundos entre esta migración y el despliegue:
-- lee los pedidos con `SELECT *`, su `INSERT` no nombra ninguna de las columnas
-- que salen y el historial toma `actor` por defecto.
--
-- El orden importa. Borrar `orders` con las tablas hijas en pie ejecutaría su
-- `ON DELETE CASCADE` y se llevaría las líneas y el historial de todos los
-- pedidos: `defer_foreign_keys` aplaza las comprobaciones, no las acciones.
-- Por eso las hijas se copian aparte y se borran primero, y se recrean al final
-- con los mismos `id`.
PRAGMA defer_foreign_keys = true;

-- --- Copia de las tablas hijas --------------------------------------------

CREATE TABLE order_items_backup AS SELECT * FROM order_items;
CREATE TABLE order_status_history_backup AS SELECT * FROM order_status_history;

DROP TABLE order_items;
DROP TABLE order_status_history;

-- --- Pedidos ---------------------------------------------------------------

CREATE TABLE orders_new (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'nuevo',

  -- La genera el navegador y la reenvía en cada reintento. En un pedido de
  -- Mercado Pago es además la credencial con la que el comprador consulta su
  -- pago al volver a la tienda.
  idempotency_key TEXT NOT NULL UNIQUE,

  customer_name TEXT NOT NULL,
  customer_surname TEXT NOT NULL,
  email TEXT NOT NULL,
  phone TEXT NOT NULL,
  whatsapp_opt_in INTEGER NOT NULL DEFAULT 0,

  city TEXT NOT NULL,
  neighborhood TEXT NOT NULL,
  address TEXT NOT NULL,
  additional_info TEXT,

  document_type TEXT NOT NULL,
  document_number TEXT NOT NULL,
  payment_method TEXT NOT NULL,

  subtotal INTEGER NOT NULL,
  shipping INTEGER NOT NULL,
  total INTEGER NOT NULL,

  -- En un pedido de Mercado Pago empieza en `espera_pago`: la confirmación
  -- sale cuando se aprueba el pago, no al crearlo.
  email_status TEXT NOT NULL DEFAULT 'pendiente',
  prices_verified INTEGER NOT NULL DEFAULT 1,
  digest_sent INTEGER NOT NULL DEFAULT 0,
  customer_id INTEGER REFERENCES customers (id),
  marketing_consent_version TEXT,
  failure_alerted INTEGER NOT NULL DEFAULT 0,
  privacy_policy_version TEXT,
  terms_version TEXT,
  account_id INTEGER REFERENCES accounts (id),

  -- Mercado Pago; vacíos en los demás métodos de pago.
  mp_order_id TEXT,
  mp_checkout_url TEXT,
  mp_expires_at TEXT,
  mp_status TEXT,
  mp_status_detail TEXT,
  paid_at TEXT,

  -- Versión del estado del dinero del pedido. Cambia con cada escritura que
  -- toca sus pagos o reembolsos, y cada escritura exige la versión que leyó:
  -- dos consultas a Mercado Pago, o una consulta y una cancelación, no se
  -- pisan.
  mp_state_stamp TEXT,
  -- `last_updated_date` de la última respuesta aplicada y la huella de lo
  -- financiero que traía. Una respuesta más vieja no se aplica; con la misma
  -- fecha y otros datos, se vuelve a consultar (`mp_seen_fingerprint` guarda
  -- lo visto sin aplicar y `mp_conflicts` cuántas veces seguidas pasó).
  mp_updated_at TEXT,
  mp_fingerprint TEXT,
  mp_seen_fingerprint TEXT,
  mp_conflicts INTEGER NOT NULL DEFAULT 0,
  -- Consultas seguidas que no sirvieron: Mercado Pago no respondió o la
  -- respuesta no se pudo aplicar. Alarga la espera del siguiente intento.
  mp_failures INTEGER NOT NULL DEFAULT 0,
  -- La última consulta que terminó bien, aplicada o idéntica a lo guardado.
  mp_last_successful_check_at TEXT,
  -- Desde cuándo hay un pago en curso: manda el calendario de pagos en curso.
  mp_in_progress_since TEXT,
  -- Algo que no cuadra y que una persona tiene que mirar (`monto_invalido`,
  -- `monto_no_coincide`, `respuesta_cambiante`, `reembolso_retrocede`,
  -- `pago_aplicado_cambio`). Lo lee el módulo de alertas.
  mp_anomaly TEXT,
  mp_anomaly_at TEXT,

  -- Próxima conciliación y su categoría. Todo pedido sin pagar ni cancelar
  -- tiene una; uno cerrado no, salvo que haya un pago en curso o una
  -- incidencia.
  mp_next_check_at TEXT,
  mp_check_kind TEXT,
  -- Vigilancia posterior al cierre, aparte de la conciliación: revisiones a
  -- +1 día y a +7 días. `mp_audit_step` dice cuál toca (1 o 2; 3 = hechas).
  mp_audit_next_at TEXT,
  mp_audit_step INTEGER NOT NULL DEFAULT 0,

  CHECK (status IN ('nuevo', 'pago_confirmado', 'en_preparacion', 'por_entregar', 'entregado', 'cancelado')),
  CHECK (payment_method IN ('cash_on_delivery', 'bre_b', 'mercado_pago')),
  CHECK (subtotal >= 0 AND shipping >= 0 AND total >= 0),
  CHECK (typeof(subtotal) = 'integer' AND typeof(shipping) = 'integer' AND typeof(total) = 'integer'),
  CHECK (mp_check_kind IN ('en_curso', 'incierto', 'cierre', 'rutina')),
  CHECK ((mp_next_check_at IS NULL) = (mp_check_kind IS NULL)),
  CHECK (mp_audit_step IN (0, 1, 2, 3))
);

INSERT INTO orders_new (
  id, created_at, status, idempotency_key,
  customer_name, customer_surname, email, phone, whatsapp_opt_in,
  city, neighborhood, address, additional_info,
  document_type, document_number, payment_method,
  subtotal, shipping, total,
  email_status, prices_verified, digest_sent, customer_id,
  marketing_consent_version, failure_alerted, privacy_policy_version,
  terms_version, account_id
)
SELECT
  id, created_at, status, idempotency_key,
  customer_name, customer_surname, email, phone, whatsapp_opt_in,
  city, neighborhood, address, additional_info,
  document_type, document_number, payment_method,
  subtotal, shipping, total,
  email_status, prices_verified, digest_sent, customer_id,
  marketing_consent_version, failure_alerted, privacy_policy_version,
  terms_version, account_id
FROM orders;

DROP TABLE orders;
ALTER TABLE orders_new RENAME TO orders;

CREATE INDEX idx_orders_created_at ON orders (created_at DESC);
CREATE INDEX idx_orders_status ON orders (status);
CREATE INDEX idx_orders_digest_pending ON orders (digest_sent) WHERE digest_sent = 0;
CREATE INDEX idx_orders_customer_id ON orders (customer_id);
CREATE INDEX idx_orders_account_id ON orders (account_id);

-- Una orden de Mercado Pago es de un solo pedido.
CREATE UNIQUE INDEX idx_orders_mp_order_id ON orders (mp_order_id)
  WHERE mp_order_id IS NOT NULL;

-- El cron solo lee lo que ya toca revisar: estos índices dejan fuera los
-- pedidos sin revisión pendiente, que son casi todos.
CREATE INDEX idx_orders_mp_next_check ON orders (mp_check_kind, mp_next_check_at)
  WHERE mp_next_check_at IS NOT NULL;
CREATE INDEX idx_orders_mp_audit ON orders (mp_audit_next_at)
  WHERE mp_audit_next_at IS NOT NULL;

-- --- Líneas del pedido -----------------------------------------------------

CREATE TABLE order_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id TEXT NOT NULL REFERENCES orders (id) ON DELETE CASCADE,

  product_id TEXT NOT NULL,
  name TEXT NOT NULL,
  brand TEXT,
  grinding TEXT,
  size TEXT,

  unit_price INTEGER NOT NULL,
  quantity INTEGER NOT NULL,

  CHECK (quantity > 0),
  CHECK (unit_price >= 0)
);

INSERT INTO order_items (
  id, order_id, product_id, name, brand, grinding, size, unit_price, quantity
)
SELECT id, order_id, product_id, name, brand, grinding, size, unit_price, quantity
FROM order_items_backup;

CREATE INDEX idx_order_items_order_id ON order_items (order_id);

-- --- Historial de estados --------------------------------------------------

CREATE TABLE order_status_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id TEXT NOT NULL REFERENCES orders (id) ON DELETE CASCADE,

  from_status TEXT NOT NULL,
  to_status TEXT NOT NULL,
  changed_at TEXT NOT NULL,

  -- Quién hizo el cambio: el negocio desde el panel, la pasarela (el webhook
  -- o el regreso del comprador), el cron, o el cliente. Todo lo anterior a
  -- esta migración lo hizo el negocio.
  actor TEXT NOT NULL DEFAULT 'negocio',

  CHECK (actor IN ('negocio', 'pasarela', 'cron', 'cliente'))
);

INSERT INTO order_status_history (id, order_id, from_status, to_status, changed_at)
SELECT id, order_id, from_status, to_status, changed_at
FROM order_status_history_backup;

CREATE INDEX idx_order_status_history_order_id ON order_status_history (order_id);

DROP TABLE order_items_backup;
DROP TABLE order_status_history_backup;

-- --- Pagos de Mercado Pago -------------------------------------------------

-- Sin `ON DELETE CASCADE` a propósito: un pago con dinero de por medio no se
-- puede ir con el pedido.
CREATE TABLE mp_payments (
  -- El id de la transacción en Mercado Pago.
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders (id),
  -- La orden de Mercado Pago que la contiene.
  mp_order_id TEXT NOT NULL,

  status TEXT NOT NULL,
  status_detail TEXT,
  amount INTEGER NOT NULL,
  -- Lo reembolsado **acumulado** que reporta Mercado Pago para este pago,
  -- nunca el monto de un aviso suelto.
  refunded_amount INTEGER NOT NULL DEFAULT 0,
  -- `credit_card`, `debit_card`, `bank_transfer` (PSE)…
  method_type TEXT,
  method_id TEXT,

  -- 1 en el pago que pagó el pedido. Cualquier otro pago aprobado del mismo
  -- pedido es dinero que hay que devolver.
  applied INTEGER NOT NULL DEFAULT 0,

  -- Reembolso. Todo lo que sigue se deriva de `refund_movements` y de
  -- `refunded_amount`, y se recalcula entero en cada cambio: nunca se suma ni
  -- se resta sobre el valor anterior.
  --
  -- Por qué se abrió (el primer movimiento `adeudado`).
  refund_reason TEXT,
  refund_opened_at TEXT,
  -- Lo que confirma Mercado Pago frente a lo adeudado: `pendiente` (nada),
  -- `parcial` o `realizado`. `solicitado` queda para cuando los reembolsos se
  -- pidan por la API. Vacío si no hay reembolso.
  refund_status TEXT,
  -- La situación comercial: `abierto` (falta dinero por devolver),
  -- `por_verificar` (el negocio declaró un reembolso en Mercado Pago que aún no
  -- se refleja), `resuelto` (saldo en cero) o `excedido` (se devolvió de más).
  refund_case TEXT,
  -- Lo adeudado, lo devuelto por fuera y lo condonado, netos de correcciones.
  refund_owed INTEGER NOT NULL DEFAULT 0,
  refund_external INTEGER NOT NULL DEFAULT 0,
  refund_condoned INTEGER NOT NULL DEFAULT 0,
  -- Lo declarado en Mercado Pago que Mercado Pago todavía no confirma.
  refund_declared_pending INTEGER NOT NULL DEFAULT 0,
  -- adeudado − reembolsado por Mercado Pago − devuelto por fuera − condonado.
  refund_balance INTEGER NOT NULL DEFAULT 0,
  refund_updated_at TEXT,
  -- Próxima verificación con Mercado Pago y la última que se hizo.
  refund_next_check_at TEXT,
  refund_verified_at TEXT,

  -- Cuándo lo vimos por primera vez: un pago que sigue en curso mucho después
  -- se avisa al negocio.
  first_seen_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,

  CHECK (applied IN (0, 1)),
  CHECK (amount >= 0 AND refunded_amount >= 0),
  CHECK (typeof(amount) = 'integer' AND typeof(refunded_amount) = 'integer'),
  CHECK (typeof(refund_owed) = 'integer' AND typeof(refund_external) = 'integer'
         AND typeof(refund_condoned) = 'integer' AND typeof(refund_declared_pending) = 'integer'
         AND typeof(refund_balance) = 'integer'),
  CHECK (refund_status IN ('pendiente', 'parcial', 'realizado', 'solicitado')),
  CHECK (refund_case IN ('abierto', 'por_verificar', 'resuelto', 'excedido')),
  CHECK (refund_reason IN ('pedido_cancelado', 'pago_duplicado', 'solicitud_cliente'))
);

CREATE INDEX idx_mp_payments_order_id ON mp_payments (order_id);
CREATE INDEX idx_mp_payments_refund_case ON mp_payments (refund_case)
  WHERE refund_case IS NOT NULL;
CREATE INDEX idx_mp_payments_refund_check ON mp_payments (refund_next_check_at)
  WHERE refund_next_check_at IS NOT NULL;

-- Un pedido se paga una sola vez, aunque dos vías lo confirmen a la vez.
CREATE UNIQUE INDEX idx_mp_payments_applied ON mp_payments (order_id)
  WHERE applied = 1;

-- --- Movimientos de reembolso ----------------------------------------------

-- Cada peso que se debe o se devuelve, como un movimiento:
--
--   · `adeudado`: abre el reembolso o fija cuánto se debe.
--   · `devuelto_fuera`: devuelto por otro medio (una transferencia).
--   · `condonado`: lo que ya no corresponde devolver, con su porqué.
--   · `declarado_mp`: lo que el negocio dice que reembolsó en Mercado Pago. No
--     descuenta del saldo: Mercado Pago lo confirma o no. `mp_baseline` es lo
--     reembolsado acumulado al registrarse, para repartir lo que Mercado Pago
--     confirme después entre las declaraciones, en orden.
--   · `intento_fallido`: un intento que no salió, sin monto.
--
-- Un movimiento no se edita ni se borra: un error se arregla con una
-- corrección, que lleva el mismo tipo que su original (`corrects_id`) y un
-- monto con signo. Los triggers de abajo lo exigen en la base.
CREATE TABLE refund_movements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  payment_id TEXT NOT NULL REFERENCES mp_payments (id),
  kind TEXT NOT NULL,
  amount INTEGER NOT NULL,
  corrects_id INTEGER REFERENCES refund_movements (id),
  mp_baseline INTEGER,
  -- En `adeudado`, el motivo (`pedido_cancelado`, `pago_duplicado`,
  -- `solicitud_cliente`); en los demás, opcional.
  reason TEXT,
  -- El medio y el comprobante; nunca el número completo de una cuenta.
  note TEXT,
  actor TEXT NOT NULL,
  created_at TEXT NOT NULL,

  CHECK (kind IN ('adeudado', 'devuelto_fuera', 'condonado', 'declarado_mp', 'intento_fallido')),
  CHECK (typeof(amount) = 'integer'),
  CHECK (corrects_id IS NOT NULL OR amount >= 0),
  CHECK (kind != 'intento_fallido' OR (amount = 0 AND corrects_id IS NULL)),
  CHECK ((kind = 'declarado_mp' AND corrects_id IS NULL) = (mp_baseline IS NOT NULL)),
  CHECK (mp_baseline IS NULL OR (typeof(mp_baseline) = 'integer' AND mp_baseline >= 0)),
  CHECK (kind != 'adeudado' OR corrects_id IS NOT NULL
         OR reason IN ('pedido_cancelado', 'pago_duplicado', 'solicitud_cliente')),
  CHECK (actor IN ('negocio', 'pasarela', 'cron', 'cliente'))
);

CREATE INDEX idx_refund_movements_payment_id ON refund_movements (payment_id);
CREATE INDEX idx_refund_movements_corrects_id ON refund_movements (corrects_id)
  WHERE corrects_id IS NOT NULL;

CREATE TRIGGER refund_movements_no_update
BEFORE UPDATE ON refund_movements
BEGIN
  SELECT RAISE(ABORT, 'movimiento_inmutable');
END;

CREATE TRIGGER refund_movements_no_delete
BEFORE DELETE ON refund_movements
BEGIN
  SELECT RAISE(ABORT, 'movimiento_inmutable');
END;

-- Una corrección apunta a un original del mismo pago y del mismo tipo (nunca a
-- otra corrección), y el neto del original con todas sus correcciones no puede
-- quedar negativo. D1 escribe de a una instrucción, así que dos correcciones a
-- la vez no pueden pasar juntas este control.
CREATE TRIGGER refund_movements_correction
BEFORE INSERT ON refund_movements
WHEN NEW.corrects_id IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'correccion_invalida')
   WHERE NOT EXISTS (
     SELECT 1 FROM refund_movements o
      WHERE o.id = NEW.corrects_id
        AND o.payment_id = NEW.payment_id
        AND o.corrects_id IS NULL
        AND o.kind = NEW.kind
        AND o.kind != 'intento_fallido');
  SELECT RAISE(ABORT, 'correccion_negativa')
   WHERE (SELECT amount FROM refund_movements WHERE id = NEW.corrects_id)
       + (SELECT COALESCE(SUM(amount), 0) FROM refund_movements WHERE corrects_id = NEW.corrects_id)
       + NEW.amount < 0;
END;

-- --- Historial del reembolso -----------------------------------------------

-- Cada cambio en lo que reporta Mercado Pago (`refunded_amount`) o en el
-- estado derivado del reembolso, con quién lo provocó. Los movimientos dicen
-- qué registró el negocio; esto dice cómo cambió la cuenta.
CREATE TABLE mp_refund_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  payment_id TEXT NOT NULL REFERENCES mp_payments (id),

  status_from TEXT,
  status_to TEXT,
  case_from TEXT,
  case_to TEXT,
  refunded_from INTEGER,
  refunded_to INTEGER,
  balance_from INTEGER,
  balance_to INTEGER,
  actor TEXT NOT NULL,
  changed_at TEXT NOT NULL,

  CHECK (actor IN ('negocio', 'pasarela', 'cron', 'cliente'))
);

CREATE INDEX idx_mp_refund_history_payment_id ON mp_refund_history (payment_id);

-- --- Correos pendientes ----------------------------------------------------

-- `kind` no lleva CHECK a propósito: la suscripción (entrega 2) suma tipos, y
-- cambiar una CHECK obligaría a reconstruir la tabla.
CREATE TABLE outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  -- El pedido o el pago del que trata el correo; el contenido se arma al
  -- enviarlo, desde lo guardado.
  ref TEXT NOT NULL,
  -- Un correo por clave, por más veces que se pida. Es también la
  -- `Idempotency-Key` de Resend, que no reenvía lo que ya aceptó.
  dedupe_key TEXT NOT NULL UNIQUE,

  status TEXT NOT NULL DEFAULT 'pendiente',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT NOT NULL,
  -- Mientras se envía, nadie más lo toma hasta esta hora.
  locked_until TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  sent_at TEXT,
  failure_alerted INTEGER NOT NULL DEFAULT 0,

  CHECK (status IN ('pendiente', 'enviando', 'enviado', 'fallido'))
);

CREATE INDEX idx_outbox_due ON outbox (next_attempt_at)
  WHERE status IN ('pendiente', 'enviando');

-- --- Ejecuciones del cron de pagos -----------------------------------------

-- Una fila por ejecución, con lo que consumió de verdad y lo que dejó
-- pendiente. Sirve para ajustar los cupos con datos, para estimar el costo de
-- cada operación (el máximo de los últimos 7 días) y para las alertas de
-- acumulación y de errores seguidos. Se guardan 30 días.
CREATE TABLE cron_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at TEXT NOT NULL,
  finished_at TEXT NOT NULL,
  -- Llamadas a D1 (un lote cuenta como una) y sentencias en total.
  d1_queries INTEGER NOT NULL,
  d1_statements INTEGER NOT NULL,
  mp_requests INTEGER NOT NULL,
  resend_requests INTEGER NOT NULL,
  mp_errors INTEGER NOT NULL,
  items INTEGER NOT NULL,
  -- JSON: consumo por paso, costo máximo por tipo de operación, y por
  -- categoría lo vencido, el atraso del más antiguo y lo postergado (con la
  -- razón). `errors`: los pasos que fallaron.
  steps TEXT NOT NULL,
  costs TEXT NOT NULL,
  backlog TEXT NOT NULL,
  errors TEXT
);

CREATE INDEX idx_cron_runs_started_at ON cron_runs (started_at);

-- --- Alertas ---------------------------------------------------------------

-- Incidencias para el panel. Una alerta de condición la abre y la cierra el
-- cron (tras dos evaluaciones limpias seguidas); una de evento la cierra una
-- persona, con una nota. Si una condición reaparece después de cerrada, es
-- una incidencia nueva: por eso la llave única solo cubre las abiertas.
CREATE TABLE alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  -- El pedido o el pago; vacío en las alertas generales del cron.
  ref TEXT NOT NULL DEFAULT '',
  severity TEXT NOT NULL,
  class TEXT NOT NULL,
  -- JSON con el último detalle visto.
  detail TEXT,

  first_detected_at TEXT NOT NULL,
  last_detected_at TEXT NOT NULL,
  last_evaluated_at TEXT,
  -- Evaluaciones exitosas seguidas sin la condición. «Sin evaluar» no suma ni
  -- reinicia.
  clean_evaluations INTEGER NOT NULL DEFAULT 0,
  acknowledged_at TEXT,
  resolved_at TEXT,
  resolved_by TEXT,
  resolution_note TEXT,
  -- Las críticas salen además por correo, una vez por incidencia.
  email_sent_at TEXT,

  CHECK (severity IN ('aviso', 'critica')),
  CHECK (class IN ('condicion', 'evento')),
  CHECK (resolved_by IN ('sistema', 'negocio'))
);

CREATE UNIQUE INDEX idx_alerts_open ON alerts (kind, ref)
  WHERE resolved_at IS NULL;
CREATE INDEX idx_alerts_first_detected ON alerts (first_detected_at DESC);
