import { Hono } from "hono";

import { customerAuth, type AccountSession } from "@/middleware/customerAuth";
import {
  subscriptionChangeSchema,
  subscriptionRequestSchema,
} from "@/schemas/subscription";
import { signSessionToken } from "@/services/accountAuth";
import { tryFetchCatalog } from "@/services/catalog";
import { deliverOutbox } from "@/services/outbox";
import {
  findAccountSubscription,
  findSubscriptionByKey,
  getAccountSubscription,
  listAccountSubscriptions,
  persistSubscription,
  quoteSubscription,
  subscriptionCheckoutUrl,
  type SubscriptionRow,
} from "@/services/subscriptions";
import {
  changeFailureStatus,
  changeSubscription,
  syncSubscription,
} from "@/services/subscriptionSync";
import type { Env } from "@/types/env";

/**
 * Suscripciones de una cuenta (`FMC-0049`, entrega 2). Todas exigen sesión, y
 * cada respuesta trae un token renovado, igual que el resto de `/account/*`.
 */
export const accountSubscriptions = new Hono<{
  Bindings: Env;
  Variables: { accountSession: AccountSession };
}>();

accountSubscriptions.use("*", customerAuth);

const invalidBody = (issues: { path: PropertyKey[]; message: string }[]) => ({
  error: "datos_invalidos",
  campos: issues.map((i) => ({ campo: i.path.join("."), mensaje: i.message })),
});

/**
 * El alta. Se guarda en `pendiente` y se responde con el enlace donde el cliente
 * escribe su tarjeta y autoriza el cobro, en la página de Mercado Pago. Si esta
 * no respondió, `autorizarUrl` va en `null` y la página lo pide otra vez con
 * `GET /account/subscriptions/:id`.
 */
accountSubscriptions.post("/", async (c) => {
  const body = await c.req.json().catch(() => null);
  if (body === null) return c.json({ error: "json_invalido" }, 400);

  const parsed = subscriptionRequestSchema.safeParse(body);
  if (!parsed.success) return c.json(invalidBody(parsed.error.issues), 400);

  const request = parsed.data;
  const { account } = c.get("accountSession");
  const now = new Date();

  const respond = async (sub: SubscriptionRow, created: boolean) => {
    const [token, autorizarUrl] = await Promise.all([
      signSessionToken(c.env, account.id, account.session_version, now),
      subscriptionCheckoutUrl(c.env, sub, now),
    ]);
    return c.json(
      {
        token,
        suscripcion: { id: sub.id, status: sub.status, amount: sub.amount },
        autorizarUrl,
        ...(created ? {} : { yaExistia: true }),
      },
      created ? 201 : 200,
    );
  };

  const existing = await findSubscriptionByKey(
    c.env,
    account.id,
    request.idempotencyKey,
  );
  if (existing) return respond(existing, false);

  // Antes de guardar: una suscripción que nadie podrá autorizar no se crea.
  if (!c.env.MP_ACCESS_TOKEN) {
    return c.json({ error: "pasarela_no_disponible" }, 503);
  }

  // Es un cobro automático que se repite: sin catálogo no se acepta el precio
  // del navegador.
  const catalog = await tryFetchCatalog(c.env.CATALOG_URL);
  if (!catalog) return c.json({ error: "catalogo_no_disponible" }, 503);

  const quote = quoteSubscription(catalog, {
    productId: request.productId,
    bags: request.bags,
    expected: request.declaredAmount,
  });
  if ("failure" in quote) {
    const { code, ...detail } = quote.failure;
    return c.json({ error: code, ...detail }, 409);
  }

  const sub = await persistSubscription(c.env, {
    accountId: account.id,
    request,
    product: quote.product,
    price: quote.price,
    now,
  });
  if (!sub) return c.json({ error: "limite_suscripciones" }, 409);

  return respond(sub, true);
});

accountSubscriptions.get("/", async (c) => {
  const { account } = c.get("accountSession");
  const [token, suscripciones] = await Promise.all([
    signSessionToken(c.env, account.id, account.session_version, new Date()),
    listAccountSubscriptions(c.env, account.id),
  ]);
  return c.json({ token, suscripciones });
});

/**
 * El detalle de una suscripción. Mientras siga `pendiente` le pregunta a Mercado
 * Pago: es lo que confirma el alta cuando el cliente vuelve a la tienda, llegue o
 * no el aviso.
 */
accountSubscriptions.get("/:id", async (c) => {
  const { account } = c.get("accountSession");
  const id = c.req.param("id");
  const now = new Date();

  let sub = await findAccountSubscription(c.env, account.id, id);
  if (!sub) return c.json({ error: "suscripcion_no_encontrada" }, 404);

  if (sub.status === "pendiente") {
    const sync = await syncSubscription(c.env, sub, now);
    sub = sync.subscription;
    if (sync.queued) c.executionCtx.waitUntil(deliverOutbox(c.env, now));
  }

  const [token, detail, autorizarUrl] = await Promise.all([
    signSessionToken(c.env, account.id, account.session_version, now),
    getAccountSubscription(c.env, account.id, id),
    subscriptionCheckoutUrl(c.env, sub, now),
  ]);
  if (!detail) return c.json({ error: "suscripcion_no_encontrada" }, 404);

  return c.json({
    token,
    suscripcion: detail.subscription,
    cobros: detail.charges,
    historial: detail.history,
    autorizarUrl,
  });
});

/** Pausar, reanudar, cancelar o cambiar lo que recibe y a dónde. */
accountSubscriptions.patch("/:id", async (c) => {
  const body = await c.req.json().catch(() => null);
  if (body === null) return c.json({ error: "json_invalido" }, 400);

  const parsed = subscriptionChangeSchema.safeParse(body);
  if (!parsed.success) return c.json(invalidBody(parsed.error.issues), 400);

  const { account } = c.get("accountSession");
  const id = c.req.param("id");
  const now = new Date();

  const sub = await findAccountSubscription(c.env, account.id, id);
  if (!sub) return c.json({ error: "suscripcion_no_encontrada" }, 404);

  const result = await changeSubscription(
    c.env,
    sub,
    parsed.data,
    "cliente",
    now,
  );
  if ("code" in result) {
    const { code, ...detail } = result;
    return c.json({ error: code, ...detail }, changeFailureStatus(result));
  }
  if (result.queued) c.executionCtx.waitUntil(deliverOutbox(c.env, now));

  const [token, detail] = await Promise.all([
    signSessionToken(c.env, account.id, account.session_version, now),
    getAccountSubscription(c.env, account.id, id),
  ]);
  if (!detail) return c.json({ error: "suscripcion_no_encontrada" }, 404);

  return c.json({
    token,
    suscripcion: detail.subscription,
    cobros: detail.charges,
    historial: detail.history,
  });
});
