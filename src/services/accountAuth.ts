import type { Env } from "@/types/env";
import { toHex } from "@/utils/security";

const CODE_TTL_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 5;
const SESSION_TTL_DAYS = 14;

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

export interface IssuedCode {
  code: string;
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

/**
 * Manda un código nuevo e invalida cualquiera anterior para el mismo destino:
 * así nunca hay dos códigos "vigentes" a la vez, y verificar no tiene que
 * adivinar cuál de varios intentos es el correcto.
 */
export const issueLoginCode = async (
  env: Env,
  target: CodeTarget,
  email: string,
  now: Date,
): Promise<IssuedCode> => {
  const code = randomCode();
  const codeHash = await sha256Hex(code);
  const timestamp = now.toISOString();
  const expiresAt = new Date(now.getTime() + CODE_TTL_MS).toISOString();
  const filter = targetFilter(target);
  const accountId =
    target.purpose === "cambio_correo" ? target.accountId : null;

  await env.DB.batch([
    env.DB.prepare(
      `UPDATE account_login_codes SET consumed_at = ?2
       WHERE ${filter.sql} AND consumed_at IS NULL`,
    ).bind(filter.value, timestamp),
    env.DB.prepare(
      `INSERT INTO account_login_codes
         (purpose, account_id, email, code_hash, attempt_count, expires_at, created_at)
       VALUES (?1,?2,?3,?4,0,?5,?6)`,
    ).bind(target.purpose, accountId, email, codeHash, expiresAt, timestamp),
  ]);

  return { code };
};

export type VerifyCodeFailure =
  | { code: "codigo_no_encontrado" }
  | { code: "codigo_vencido" }
  | { code: "intentos_agotados" }
  | { code: "codigo_incorrecto" };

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
     WHERE id = ?1 AND attempt_count < ?2`,
  )
    .bind(pending.id, MAX_ATTEMPTS)
    .run();
  if (spent.meta.changes === 0) return { code: "intentos_agotados" };

  const submittedHash = await sha256Hex(submitted);
  if (submittedHash !== pending.code_hash) {
    return { code: "codigo_incorrecto" };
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
