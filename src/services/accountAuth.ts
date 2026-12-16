import type { Env } from "@/types/env";
import { toHex } from "@/utils/security";

const CODE_TTL_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 5;
const SESSION_TTL_DAYS = 14;
const DAY_MS = 24 * 60 * 60 * 1000;

// Topes diarios de códigos (FMC-0056). Por correo: 3 en 24 horas, o sea 15
// intentos de adivinar al día. En total: 30 por día UTC, el mismo día con que
// Resend cuenta su cuota de 100 correos, para dejar el resto a los pedidos.
export const DAILY_CODES_PER_EMAIL = 3;
export const DAILY_CODES_TOTAL = 30;

const encoder = new TextEncoder();

const sha256Hex = async (text: string): Promise<string> =>
  toHex(
    new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text))),
  );

/** Código de 6 dígitos, siempre con ceros a la izquierda si hace falta. */
const randomCode = (): string =>
  String(crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000).padStart(
    6,
    "0",
  );

export type DailyLimitScope = "correo" | "general";

export interface DailyLimit {
  scope: DailyLimitScope;
  /** Desde cuándo se puede pedir otro código. */
  availableAt: string;
}

export type ReservedCode =
  { ok: true; id: number; code: string } | ({ ok: false } & DailyLimit);

/** Cuántos códigos más admite hoy ese correo, con el tope general ya descontado. */
export interface CodeQuota {
  remaining: number;
  limit?: DailyLimit;
}

/**
 * Para quién es un código: el de ingreso se busca por el correo al que llegó,
 * porque la cuenta de un correo nuevo todavía no existe; el de cambio de
 * correo, por la cuenta que lo pidió, que lleva sesión iniciada.
 */
export type CodeTarget =
  | { purpose: "ingreso"; email: string }
  | { purpose: "cambio_correo"; accountId: number };

const targetFilter = (target: CodeTarget) =>
  target.purpose === "ingreso"
    ? { sql: "purpose = 'ingreso' AND email = ?1", value: target.email }
    : {
        sql: "purpose = 'cambio_correo' AND account_id = ?1",
        value: target.accountId,
      };

const startOfUtcDay = (now: Date) =>
  new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));

const windows = (now: Date) => ({
  emailSince: new Date(now.getTime() - DAY_MS).toISOString(),
  totalSince: startOfUtcDay(now).toISOString(),
});

/** Lo que llevan hoy el correo y el sitio entero, y cuándo se libera cada tope. */
export const readCodeQuota = async (
  env: Env,
  email: string,
  now: Date,
): Promise<CodeQuota> => {
  const { emailSince, totalSince } = windows(now);
  const row = await env.DB.prepare(
    `SELECT
       (SELECT COUNT(*) FROM account_login_codes
         WHERE email = ?1 AND created_at > ?2) AS por_correo,
       (SELECT MIN(created_at) FROM account_login_codes
         WHERE email = ?1 AND created_at > ?2) AS primero,
       (SELECT COUNT(*) FROM account_login_codes
         WHERE created_at >= ?3) AS total`,
  )
    .bind(email, emailSince, totalSince)
    .first<{ por_correo: number; primero: string | null; total: number }>();

  const perEmail = row?.por_correo ?? 0;
  const total = row?.total ?? 0;
  const remaining = Math.max(
    Math.min(DAILY_CODES_PER_EMAIL - perEmail, DAILY_CODES_TOTAL - total),
    0,
  );
  if (remaining > 0) return { remaining };

  // Si se agotaron los dos, manda el que se libera más tarde.
  const emailFreedAt =
    perEmail >= DAILY_CODES_PER_EMAIL && row?.primero
      ? new Date(new Date(row.primero).getTime() + DAY_MS).toISOString()
      : null;
  const totalFreedAt =
    total >= DAILY_CODES_TOTAL
      ? new Date(startOfUtcDay(now).getTime() + DAY_MS).toISOString()
      : null;

  const limit: DailyLimit =
    emailFreedAt && (!totalFreedAt || emailFreedAt >= totalFreedAt)
      ? { scope: "correo", availableAt: emailFreedAt }
      : { scope: "general", availableAt: totalFreedAt ?? emailFreedAt ?? "" };

  return { remaining: 0, limit };
};

/**
 * Guarda un código nuevo si el correo y el sitio todavía tienen cupo hoy. Los
 * dos topes se comprueban en la misma instrucción que inserta, así que una
 * ráfaga de peticiones simultáneas no puede pasarse de ninguno.
 *
 * El código anterior sigue vivo hasta `confirmLoginCode`: si este correo no
 * sale, el cliente conserva el que ya tenía.
 */
export const reserveLoginCode = async (
  env: Env,
  target: CodeTarget,
  email: string,
  now: Date,
): Promise<ReservedCode> => {
  const code = randomCode();
  const codeHash = await sha256Hex(code);
  const timestamp = now.toISOString();
  const expiresAt = new Date(now.getTime() + CODE_TTL_MS).toISOString();
  const accountId =
    target.purpose === "cambio_correo" ? target.accountId : null;
  const { emailSince, totalSince } = windows(now);

  const inserted = await env.DB.prepare(
    `INSERT INTO account_login_codes
       (purpose, account_id, email, code_hash, attempt_count, expires_at, created_at)
     SELECT ?1,?2,?3,?4,0,?5,?6
      WHERE (SELECT COUNT(*) FROM account_login_codes
              WHERE email = ?3 AND created_at > ?7) < ?8
        AND (SELECT COUNT(*) FROM account_login_codes
              WHERE created_at >= ?9) < ?10
     RETURNING id`,
  )
    .bind(
      target.purpose,
      accountId,
      email,
      codeHash,
      expiresAt,
      timestamp,
      emailSince,
      DAILY_CODES_PER_EMAIL,
      totalSince,
      DAILY_CODES_TOTAL,
    )
    .first<{ id: number }>();

  if (inserted) return { ok: true, id: inserted.id, code };

  // Sin `limit`, otro pedido liberó cupo entre las dos consultas: puede reintentar ya.
  const { limit } = await readCodeQuota(env, email, now);
  return {
    ok: false,
    ...(limit ?? { scope: "general", availableAt: timestamp }),
  };
};

/**
 * El correo salió: el código nuevo pasa a ser el único vigente para ese
 * destino. Solo invalida los anteriores (`id` menor), así que dos pedidos
 * simultáneos dejan vivo el más reciente y no se anulan entre sí.
 */
export const confirmLoginCode = async (
  env: Env,
  target: CodeTarget,
  id: number,
  email: string,
  now: Date,
): Promise<CodeQuota> => {
  const filter = targetFilter(target);
  await env.DB.prepare(
    `UPDATE account_login_codes SET consumed_at = ?2
     WHERE ${filter.sql} AND consumed_at IS NULL AND id < ?3`,
  )
    .bind(filter.value, now.toISOString(), id)
    .run();

  return readCodeQuota(env, email, now);
};

/**
 * El correo no salió: el código se borra en vez de quedar vivo 10 minutos sin
 * que nadie lo haya recibido, donde solo serviría para adivinarlo. Tampoco
 * cuenta para el tope: el cliente no recibió nada.
 */
export const discardLoginCode = async (env: Env, id: number) => {
  await env.DB.prepare("DELETE FROM account_login_codes WHERE id = ?1")
    .bind(id)
    .run();
};

export type VerifyCodeFailure =
  | { code: "codigo_no_encontrado" }
  | { code: "codigo_vencido" }
  | { code: "intentos_agotados" }
  | { code: "codigo_incorrecto"; remaining: number };

/**
 * Solo existe un código vigente por destino (`issueLoginCode` invalida el
 * anterior al emitir uno nuevo), así que no hay que decidir cuál de varios
 * intentos pendientes verificar. Devuelve el correo al que llegó el código,
 * que en un cambio de correo es el correo nuevo.
 */
export const verifyLoginCode = async (
  env: Env,
  target: CodeTarget,
  submitted: string,
  now: Date,
): Promise<{ email: string } | VerifyCodeFailure> => {
  const filter = targetFilter(target);
  const pending = await env.DB.prepare(
    `SELECT id, email, code_hash, expires_at
     FROM account_login_codes
     WHERE ${filter.sql} AND consumed_at IS NULL
     ORDER BY created_at DESC LIMIT 1`,
  )
    .bind(filter.value)
    .first<{
      id: number;
      email: string;
      code_hash: string;
      expires_at: string;
    }>();

  if (!pending) return { code: "codigo_no_encontrado" };
  if (new Date(pending.expires_at).getTime() < now.getTime()) {
    return { code: "codigo_vencido" };
  }

  // El intento se gasta antes de comparar y en una sola instrucción (FMC-0055):
  // leer, comparar y sumar por separado dejaba que muchas peticiones simultáneas
  // probaran más de MAX_ATTEMPTS códigos.
  const spent = await env.DB.prepare(
    `UPDATE account_login_codes SET attempt_count = attempt_count + 1
     WHERE id = ?1 AND attempt_count < ?2
     RETURNING attempt_count`,
  )
    .bind(pending.id, MAX_ATTEMPTS)
    .first<{ attempt_count: number }>();
  if (!spent) return { code: "intentos_agotados" };

  const submittedHash = await sha256Hex(submitted);
  if (submittedHash !== pending.code_hash) {
    return {
      code: "codigo_incorrecto",
      remaining: MAX_ATTEMPTS - spent.attempt_count,
    };
  }

  // Dos envíos simultáneos del código correcto: solo uno lo consume.
  const consumed = await env.DB.prepare(
    `UPDATE account_login_codes SET consumed_at = ?2
     WHERE id = ?1 AND consumed_at IS NULL`,
  )
    .bind(pending.id, now.toISOString())
    .run();
  if (consumed.meta.changes === 0) return { code: "codigo_no_encontrado" };

  return { email: pending.email };
};

export interface SessionPayload {
  sub: number;
  sv: number;
  exp: number;
}

const base64UrlEncode = (bytes: Uint8Array): string => {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
};

const base64UrlDecode = (text: string): Uint8Array => {
  const padded = text.replace(/-/g, "+").replace(/_/g, "/");
  const pad =
    padded.length % 4 === 0 ? "" : "=".repeat(4 - (padded.length % 4));
  const binary = atob(padded + pad);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
};

const importHmacKey = (secret: string) =>
  crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );

/**
 * Token de sesión mínimo (cuerpo.firma, no un JWT de la especificación —no lo
 * lee nadie más), firmado con HMAC vía Web Crypto, sin librerías nuevas. `sv`
 * es `session_version` de `accounts`: compararlo contra la fila en cada
 * petición es lo que permite invalidar todos los tokens de una cuenta a la
 * vez ("cerrar sesión en todos los dispositivos"), algo que la firma por sí
 * sola no puede hacer.
 */
export const signSessionToken = async (
  env: Env,
  accountId: number,
  sessionVersion: number,
  now: Date,
): Promise<string> => {
  const payload: SessionPayload = {
    sub: accountId,
    sv: sessionVersion,
    exp: Math.floor(now.getTime() / 1000) + SESSION_TTL_DAYS * 24 * 60 * 60,
  };
  const body = base64UrlEncode(encoder.encode(JSON.stringify(payload)));
  const key = await importHmacKey(env.CUSTOMER_SESSION_SECRET);
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(body));
  return `${body}.${base64UrlEncode(new Uint8Array(signature))}`;
};

export type SessionTokenFailure =
  { code: "token_invalido" } | { code: "token_vencido" };

export const verifySessionToken = async (
  env: Env,
  token: string,
  now: Date,
): Promise<SessionPayload | SessionTokenFailure> => {
  const [body, signature] = token.split(".");
  if (!body || !signature) return { code: "token_invalido" };

  const key = await importHmacKey(env.CUSTOMER_SESSION_SECRET);
  const valid = await crypto.subtle.verify(
    "HMAC",
    key,
    base64UrlDecode(signature),
    encoder.encode(body),
  );
  if (!valid) return { code: "token_invalido" };

  let payload: SessionPayload;
  try {
    payload = JSON.parse(new TextDecoder().decode(base64UrlDecode(body)));
  } catch {
    return { code: "token_invalido" };
  }

  if (payload.exp * 1000 < now.getTime()) return { code: "token_vencido" };

  return payload;
};
