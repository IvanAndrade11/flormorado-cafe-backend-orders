-- Migration number: 0012 	 2026-12-15T00:00:00.000Z
-- Identidad de cliente (FMC-0053): la cuenta se ancla en el correo verificado
-- y la ficha del negocio en el documento.
--
-- Hasta aquí la cuenta (FMC-0048) vivía en la fila de `customers`, cuya llave
-- era el celular. El celular, igual que la cédula, es un dato que el cliente
-- escribe y no prueba nada: con el de otra persona se abría su cuenta. Lo
-- único que sí probamos es el correo, con un código. Así que se separan:
--
--   · `accounts`: la identidad. Un correo verificado, con historial de los
--     anteriores en `account_emails`. Un pedido se liga a la cuenta al crearse
--     (`orders.account_id`), y el historial de la cuenta sale de ahí.
--   · `customers`: la ficha del negocio, armada con lo que el cliente declara
--     en cada pedido. Su llave pasa a ser el documento, que es obligatorio en
--     todos los pedidos y es la llave natural de la factura y de una solicitud
--     de supresión. Los celulares y correos usados se derivan de `orders`.
--
-- **Excepción documentada a la regla de migraciones aditivas:** reconstruye
-- `customers`. Producción solo tiene datos de prueba del negocio y el dueño lo
-- autorizó. En los segundos entre esta migración y el despliegue, el código
-- anterior falla contra la tabla nueva; se acepta por la misma razón.
--
-- D1 siempre tiene las llaves foráneas encendidas. `defer_foreign_keys` las
-- comprueba al final de la transacción, y aun así el orden de abajo evita
-- dejar violaciones pendientes: `orders.customer_id` se vacía antes de borrar
-- la tabla vieja y se vuelve a llenar después de renombrar la nueva.
PRAGMA defer_foreign_keys = true;

-- --- Cuentas ---------------------------------------------------------------

CREATE TABLE accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  -- En minúscula y solo correos ya verificados con código. Una cuenta
  -- suprimida queda con el centinela `suprimido-<id>`, que libera el correo.
  email TEXT NOT NULL UNIQUE,
  -- Va en el token de sesión: subirlo cierra todas las sesiones de la cuenta.
  session_version INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  suppressed_at TEXT,

  CHECK (email = lower(email))
);

-- Historial de correos verificados. El vigente es el que no tiene `replaced_at`.
CREATE TABLE account_emails (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL REFERENCES accounts (id),
  email TEXT NOT NULL,
  verified_at TEXT NOT NULL,
  replaced_at TEXT
);

CREATE INDEX idx_account_emails_account_id ON account_emails (account_id);

-- Reemplaza a `customer_login_codes`. `account_id` es NULL en un código de
-- ingreso, porque la cuenta de un correo nuevo todavía no existe cuando se
-- pide; un cambio de correo, en cambio, siempre es de una cuenta.
CREATE TABLE account_login_codes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  purpose TEXT NOT NULL,
  account_id INTEGER REFERENCES accounts (id),
  -- El correo al que se mandó el código: el de ingreso, o el correo nuevo en
  -- un cambio de correo.
  email TEXT NOT NULL,
  -- Nunca en texto plano.
  code_hash TEXT NOT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  created_at TEXT NOT NULL,

  CHECK (purpose IN ('ingreso', 'cambio_correo')),
  CHECK (purpose = 'ingreso' OR account_id IS NOT NULL)
);

CREATE INDEX idx_account_login_codes_email ON account_login_codes (email, purpose);
CREATE INDEX idx_account_login_codes_account_id ON account_login_codes (account_id);

-- Las cuentas que ya existen pasan con el mismo `id`, para que los tokens de
-- sesión vigentes (`sub`) sigan sirviendo. `OR IGNORE` y el orden por fecha
-- resuelven el caso, posible en la 0011, de dos fichas con el mismo correo
-- en distinta capitalización: se queda la que verificó primero.
INSERT OR IGNORE INTO accounts (id, email, session_version, created_at, updated_at)
SELECT id, lower(email), session_version, email_verified_at, updated_at
FROM customers
WHERE email_verified_at IS NOT NULL AND suppressed_at IS NULL
ORDER BY email_verified_at;

INSERT INTO account_emails (account_id, email, verified_at)
SELECT id, email, created_at FROM accounts;

-- Sus códigos duraban 10 minutos: no hay nada que valga la pena migrar.
DROP TABLE customer_login_codes;

-- --- Ficha por documento ----------------------------------------------------

CREATE TABLE customers_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  document_type TEXT NOT NULL,
  document_number TEXT NOT NULL,

  -- Datos del último pedido: si el cliente cambia de celular, de correo o de
  -- dirección, manda lo más reciente. Los anteriores se derivan de `orders`.
  phone TEXT NOT NULL,
  name TEXT NOT NULL,
  surname TEXT NOT NULL,
  email TEXT NOT NULL,
  city TEXT NOT NULL,

  -- Mismo significado que en la 0004.
  whatsapp_marketing INTEGER NOT NULL DEFAULT 0,
  marketing_updated_at TEXT NOT NULL,

  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  suppressed_at TEXT,

  UNIQUE (document_type, document_number),
  CHECK (whatsapp_marketing IN (0, 1))
);

-- Las fichas suprimidas pasan tal cual, con el documento centinela, y
-- conservan sus pedidos: armarlas de nuevo desde `orders` resucitaría los
-- datos que se suprimieron.
INSERT INTO customers_new (
  id, document_type, document_number, phone, name, surname, email, city,
  whatsapp_marketing, marketing_updated_at, created_at, updated_at, suppressed_at
)
SELECT id, '(suprimido)', 'suprimido-' || id, 'suprimido-' || id,
       '(suprimido)', '(suprimido)', '(suprimido)', '(suprimido)',
       0, marketing_updated_at, created_at, updated_at, suppressed_at
FROM customers
WHERE suppressed_at IS NOT NULL;

-- Las demás se arman desde los pedidos y no desde las fichas, porque un mismo
-- celular pudo usarse con documentos distintos: una ficha por documento, con
-- los datos de su pedido más reciente. Las fichas sin pedidos, que solo creaba
-- el registro de la 0011, no pasan; su cuenta sí.
--
-- El consentimiento sigue la regla del upsert de `persistOrder`: lo define el
-- último pedido y su fecha es la del primer pedido desde el último cambio de
-- valor. Una baja hecha desde el panel después de ese pedido no está en
-- `orders`, así que se toma de la ficha vieja: una revocación nunca se pierde.
INSERT INTO customers_new (
  document_type, document_number, phone, name, surname, email, city,
  whatsapp_marketing, marketing_updated_at, created_at, updated_at
)
WITH eligible AS (
  SELECT o.id, o.created_at, o.document_type, o.document_number, o.phone,
         o.customer_name, o.customer_surname, o.email, o.city, o.whatsapp_opt_in,
         c.whatsapp_marketing AS old_marketing,
         c.marketing_updated_at AS old_marketing_at
  FROM orders o
  LEFT JOIN customers c ON c.id = o.customer_id
  WHERE c.suppressed_at IS NULL
),
ranked AS (
  SELECT eligible.*,
         ROW_NUMBER() OVER (
           PARTITION BY document_type, document_number
           ORDER BY created_at DESC, id DESC
         ) AS rn
  FROM eligible
),
latest AS (
  SELECT ranked.*,
         (old_marketing = 0 AND old_marketing_at > created_at) AS revoked_after
  FROM ranked
  WHERE rn = 1
)
SELECT l.document_type, l.document_number, l.phone, l.customer_name,
       l.customer_surname, l.email, l.city,
       CASE WHEN l.revoked_after THEN 0 ELSE l.whatsapp_opt_in END,
       CASE WHEN l.revoked_after THEN l.old_marketing_at ELSE COALESCE(
         (SELECT MIN(e.created_at) FROM eligible e
           WHERE e.document_type = l.document_type
             AND e.document_number = l.document_number
             AND e.created_at > (
               SELECT MAX(d.created_at) FROM eligible d
                WHERE d.document_type = l.document_type
                  AND d.document_number = l.document_number
                  AND d.whatsapp_opt_in <> l.whatsapp_opt_in
             )),
         (SELECT MIN(f.created_at) FROM eligible f
           WHERE f.document_type = l.document_type
             AND f.document_number = l.document_number)
       ) END,
       (SELECT MIN(f.created_at) FROM eligible f
         WHERE f.document_type = l.document_type
           AND f.document_number = l.document_number),
       l.created_at
FROM latest l
ORDER BY l.created_at;

-- A qué ficha nueva va cada pedido: la de su propio documento, o la suprimida
-- si su ficha vieja lo estaba (esa conservó su `id`).
CREATE TABLE order_customer_map AS
SELECT o.id AS order_id,
       CASE
         WHEN c.suppressed_at IS NOT NULL THEN c.id
         ELSE (SELECT n.id FROM customers_new n
                WHERE n.document_type = o.document_type
                  AND n.document_number = o.document_number)
       END AS customer_id
FROM orders o
LEFT JOIN customers c ON c.id = o.customer_id;

UPDATE orders SET customer_id = NULL;

DROP TABLE customers;
ALTER TABLE customers_new RENAME TO customers;

UPDATE orders
   SET customer_id = (SELECT m.customer_id FROM order_customer_map m
                       WHERE m.order_id = orders.id);

DROP TABLE order_customer_map;

-- Para la lista de envío de novedades, igual que en la 0004, y para buscar
-- por celular ahora que ya no es la llave.
CREATE INDEX idx_customers_marketing ON customers (whatsapp_marketing)
  WHERE whatsapp_marketing = 1;
CREATE INDEX idx_customers_phone ON customers (phone);

-- --- Pedido ligado a la cuenta ----------------------------------------------

-- Se fija al crear el pedido: la cuenta de la sesión iniciada, o la del correo
-- escrito si no había sesión. Una cuenta nueva reclama los pedidos de invitado
-- hechos con su correo.
ALTER TABLE orders ADD COLUMN account_id INTEGER REFERENCES accounts (id);

CREATE INDEX idx_orders_account_id ON orders (account_id);

-- Los pedidos de una ficha suprimida no se ligan a ninguna cuenta: quien vuelva
-- con ese correo empieza de cero, igual que su ficha.
UPDATE orders
   SET account_id = (SELECT a.id FROM accounts a WHERE a.email = lower(orders.email))
 WHERE customer_id NOT IN (SELECT id FROM customers WHERE suppressed_at IS NOT NULL);
