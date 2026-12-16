import type { Env } from "@/types/env";
import { uuidFromText } from "@/utils/security";

const SITEVERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

// Errores de Cloudflare que no dependen de lo que hizo el visitante sino de
// cómo está configurado el servicio o de una falla de su lado. Rechazar por
// ellos dejaría sin poder comprar a todo el mundo.
const SERVICE_ERRORS = new Set([
  "missing-input-secret",
  "invalid-input-secret",
  "internal-error",
  "bad-request",
]);

export type TurnstileResult =
  { ok: true } | { ok: false; reason: "falta_token" | "rechazado" };

interface SiteverifyResponse {
  success: boolean;
  action?: string;
  "error-codes"?: string[];
}

export interface VerifyArgs {
  /** Token que generó el widget en el navegador, o `undefined` si no llegó. */
  token: string | undefined;
  ip: string | undefined;
  /**
   * Un token solo se valida una vez, pero el frontend reintenta con el mismo
   * cuando la red falla. Con la misma llave de idempotencia, Cloudflare
   * devuelve el resultado original en vez de "token ya usado". Puede ser
   * cualquier texto: aquí se convierte en el UUID que exige Cloudflare.
   */
  idempotencyKey: string;
  /** Debe coincidir con el `action` del widget: un token del checkout no sirve en contacto. */
  action: "checkout" | "contact" | "account";
}

/**
 * Verifica el token de Turnstile contra Cloudflare.
 *
 * Solo se exige cuando `TURNSTILE_SECRET_KEY` existe. Así el backend puede
 * desplegarse antes que el frontend (se publican por separado) sin rechazar
 * los pedidos de la tienda que todavía no manda token.
 *
 * Falla abierto si Cloudflare no responde o el problema es de configuración:
 * el límite de tasa sigue protegiendo, y perder una venta es peor que dejar
 * pasar tráfico sin verificar durante una caída. Un token ausente, vencido,
 * reutilizado o inválido sí se rechaza.
 *
 * Se decide por el cuerpo y no por el código HTTP (FMC-0055): Cloudflare
 * responde 400 tanto a un secreto mal configurado como a una petición mal
 * armada, y tratar todo 4xx como caída dejó pasar cualquier token en las rutas
 * de cuenta desde FMC-0048, que mandaban una llave que no era un UUID.
 */
export const verifyTurnstile = async (
  env: Env,
  args: VerifyArgs,
): Promise<TurnstileResult> => {
  if (!env.TURNSTILE_SECRET_KEY) return { ok: true };

  if (!args.token) return { ok: false, reason: "falta_token" };

  let body: SiteverifyResponse;
  try {
    const response = await fetch(SITEVERIFY, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        secret: env.TURNSTILE_SECRET_KEY,
        response: args.token,
        idempotency_key: await uuidFromText(args.idempotencyKey),
        ...(args.ip ? { remoteip: args.ip } : {}),
      }),
    });

    if (response.status >= 500) {
      console.error("turnstile_no_disponible", { status: response.status });
      return { ok: true };
    }

    body = (await response.json()) as SiteverifyResponse;
  } catch (error) {
    console.error("turnstile_no_disponible", {
      message: error instanceof Error ? error.message : String(error),
    });
    return { ok: true };
  }

  const errors = body["error-codes"] ?? [];

  if (!body.success) {
    if (errors.some((code) => SERVICE_ERRORS.has(code))) {
      console.error("turnstile_mal_configurado", { errors });
      return { ok: true };
    }
    console.warn("turnstile_rechazado", { action: args.action, errors });
    return { ok: false, reason: "rechazado" };
  }

  if (body.action && body.action !== args.action) {
    console.warn("turnstile_rechazado", {
      action: args.action,
      errors: [`accion_${body.action}`],
    });
    return { ok: false, reason: "rechazado" };
  }

  return { ok: true };
};
