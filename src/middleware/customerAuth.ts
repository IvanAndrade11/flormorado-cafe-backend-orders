import type { MiddlewareHandler } from "hono";

import { verifySessionToken } from "@/services/accountAuth";
import type { Env } from "@/types/env";

export interface CustomerSession {
  customerId: number;
}

/**
 * Protege /account/me y /account/orders. A diferencia de `adminAuth`, cada
 * cliente tiene su propio token -- no una clave compartida -- firmado con
 * `CUSTOMER_SESSION_SECRET` y comparado también contra `session_version` de
 * su fila en `customers`, así "cerrar sesión en todos los dispositivos"
 * invalida tokens que todavía no vencieron.
 */
export const customerAuth: MiddlewareHandler<{
  Bindings: Env;
  Variables: { customerSession: CustomerSession };
}> = async (c, next) => {
  c.header("Cache-Control", "no-store");

  const header = c.req.header("Authorization") ?? "";
  const [scheme, token] = header.split(" ");

  if (scheme !== "Bearer" || !token) {
    return c.json({ error: "no_autorizado" }, 401);
  }

  const result = await verifySessionToken(c.env, token, new Date());
  if ("code" in result) {
    return c.json({ error: "no_autorizado" }, 401);
  }

  const row = await c.env.DB.prepare(
    "SELECT session_version FROM customers WHERE id = ?1",
  )
    .bind(result.sub)
    .first<{ session_version: number }>();

  if (!row || row.session_version !== result.sv) {
    return c.json({ error: "no_autorizado" }, 401);
  }

  c.set("customerSession", { customerId: result.sub });
  await next();
};
