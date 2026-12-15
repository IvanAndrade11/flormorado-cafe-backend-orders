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
 * Manda un código nuevo e invalida cualquiera anterior para el mismo correo:
 * así nunca hay dos códigos "vigentes" a la vez, y verificar no tiene que
 * adivinar cuál de varios intentos es el correcto.
 */
export const issueLoginCode = async (
  env: Env,
  customerId: number,
  email: string,
  now: Date,
): Promise<IssuedCode> => {
  const code = randomCode();
  const codeHash = await sha256Hex(code);
  const timestamp = now.toISOString();
  const expiresAt = new Date(now.getTime() + CODE_TTL_MS).toISOString();

  await env.DB.batch([
    env.DB.prepare(
      `UPDATE customer_login_codes SET consumed_at = ?2
       WHERE email = ?1 AND consumed_at IS NULL`,
    ).bind(email, timestamp),
    env.DB.prepare(
      `INSERT INTO customer_login_codes
         (customer_id, email, code_hash, attempt_count, expires_at, created_at)
       VALUES (?1,?2,?3,0,?4,?5)`,
    ).bind(customerId, email, codeHash, expiresAt, timestamp),
  ]);

  return { code };
};

export type VerifyCodeFailure =
  | { code: "codigo_no_encontrado" }
  | { code: "codigo_vencido" }
  | { code: "intentos_agotados" }
  | { code: "codigo_incorrecto" };

/**
 * Solo existe un código vigente por correo (`issueLoginCode` invalida el
 * anterior al emitir uno nuevo), así que no hay que decidir cuál de varios
 * intentos pendientes verificar.
 */
export const verifyLoginCode = async (
  env: Env,
  email: string,
  submitted: string,
  now: Date,
): Promise<{ customerId: number } | VerifyCodeFailure> => {
  const pending = await env.DB.prepare(
    `SELECT id, customer_id, code_hash, attempt_count, expires_at
     FROM customer_login_codes
     WHERE email = ?1 AND consumed_at IS NULL
     ORDER BY created_at DESC LIMIT 1`,
  )
    .bind(email)
    .first<{
      id: number;
      customer_id: number;
      code_hash: string;
      attempt_count: number;
      expires_at: string;
    }>();

  if (!pending) return { code: "codigo_no_encontrado" };
  if (new Date(pending.expires_at).getTime() < now.getTime()) {
    return { code: "codigo_vencido" };
  }
  if (pending.attempt_count >= MAX_ATTEMPTS) {
    return { code: "intentos_agotados" };
  }

  const submittedHash = await sha256Hex(submitted);
  if (submittedHash !== pending.code_hash) {
    await env.DB.prepare(
      "UPDATE customer_login_codes SET attempt_count = attempt_count + 1 WHERE id = ?1",
    )
      .bind(pending.id)
      .run();
    return { code: "codigo_incorrecto" };
  }

  await env.DB.prepare(
    "UPDATE customer_login_codes SET consumed_at = ?2 WHERE id = ?1",
  )
    .bind(pending.id, now.toISOString())
    .run();

  return { customerId: pending.customer_id };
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
 * es `session_version` de `customers`: compararlo contra la fila en cada
 * petición es lo que permite invalidar todos los tokens de una cuenta a la
 * vez ("cerrar sesión en todos los dispositivos"), algo que la firma por sí
 * sola no puede hacer.
 */
export const signSessionToken = async (
  env: Env,
  customerId: number,
  sessionVersion: number,
  now: Date,
): Promise<string> => {
  const payload: SessionPayload = {
    sub: customerId,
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
