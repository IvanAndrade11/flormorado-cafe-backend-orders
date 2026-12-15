-- Migration number: 0011 	 2026-12-10T00:00:00.000Z
-- Cuentas de cliente: login sin contraseña por código de 6 dígitos al correo,
-- más historial de pedidos (FMC-0048).
--
-- La identidad operativa sigue siendo el celular (ver 0004); esto añade una
-- identidad de cuenta encima, por correo. `email` en `customers` nunca ha
-- sido única -- se sobrescribe con cada pedido -- así que no se puede exigir
-- unicidad sobre la columna entera sin arriesgar la migración contra datos de
-- invitado ya existentes. El índice único es parcial: solo exige unicidad
-- entre cuentas ya verificadas, nunca entre los correos sueltos de pedidos de
-- invitado.
ALTER TABLE customers ADD COLUMN email_verified_at TEXT;

CREATE UNIQUE INDEX idx_customers_email_verified ON customers (email)
  WHERE email_verified_at IS NOT NULL;

-- Permite invalidar todos los tokens de sesión de una cuenta a la vez (p. ej.
-- "cerrar sesión en todos los dispositivos"), algo que un JWT firmado no
-- puede hacer por sí solo. El JWT lleva este número en su payload; si no
-- coincide con el de la fila, el token ya no sirve.
ALTER TABLE customers ADD COLUMN session_version INTEGER NOT NULL DEFAULT 0;

-- Códigos de verificación de un solo uso. Vida corta por diseño: expiran a
-- los 10 minutos y se consumen (o se descartan) mucho antes de que valga la
-- pena conservarlos.
CREATE TABLE customer_login_codes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_id INTEGER NOT NULL REFERENCES customers (id),

  -- El correo al que se mandó este código, no el de `customers`: si el
  -- cliente cambia de correo a mitad de un intento, el código viejo no debe
  -- quedar validando un correo distinto del que de verdad lo recibió.
  email TEXT NOT NULL,
  -- Nunca en texto plano.
  code_hash TEXT NOT NULL,

  attempt_count INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  created_at TEXT NOT NULL
);

-- Para encontrar el código vigente de un cliente al verificar.
CREATE INDEX idx_login_codes_customer_id ON customer_login_codes (customer_id);
-- Para el límite de "no pedir otro código antes de N segundos" por correo.
CREATE INDEX idx_login_codes_email_created_at ON customer_login_codes (email, created_at);
