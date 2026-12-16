import type { MiddlewareHandler } from "hono";

import { accountFromAuthorization, type Account } from "@/services/accounts";
import type { Env } from "@/types/env";

export interface AccountSession {
  account: Account;
}

/**
 * Protege las rutas de `/account/*` que necesitan sesión. A diferencia de
 * `adminAuth`, cada cliente tiene su propio token -- no una clave compartida --
 * firmado con `CUSTOMER_SESSION_SECRET` y comparado también contra
 * `session_version` de su fila en `accounts`, así subir ese número invalida
 * tokens que todavía no vencieron.
 */
export const customerAuth: MiddlewareHandler<{
  Bindings: Env;
  Variables: { accountSession: AccountSession };
}> = async (c, next) => {
  c.header("Cache-Control", "no-store");

  const account = await accountFromAuthorization(
    c.env,
    c.req.header("Authorization"),
    new Date(),
  );
  if (!account) return c.json({ error: "no_autorizado" }, 401);

  c.set("accountSession", { account });
  await next();
};
