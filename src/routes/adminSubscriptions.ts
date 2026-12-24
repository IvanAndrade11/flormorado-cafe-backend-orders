import { Hono } from "hono";

import type { Catalog } from "@/schemas/catalog";
import { subscriptionChangeSchema } from "@/schemas/subscription";
import { tryFetchCatalog } from "@/services/catalog";
import { deliverOutbox } from "@/services/outbox";
import {
  findSubscription,
  getSubscriptionDetail,
  listSubscriptions,
} from "@/services/subscriptions";
import {
  changeFailureStatus,
  changeSubscription,
} from "@/services/subscriptionSync";
import type { Env } from "@/types/env";
import {
  SUBSCRIPTION_STATUSES,
  type SubscriptionStatus,
} from "@/utils/constants";

export const adminSubscriptions = new Hono<{ Bindings: Env }>();

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

/**
 * Si el café de la suscripción está agotado: el cobro sigue, así que el negocio
 * tiene que enterarse antes de que toque despachar. `null` si no se pudo leer el
 * catálogo.
 */
const outOfStock = (catalog: Catalog | null, productId: string) =>
  catalog &&
  !catalog.products.some(({ id, stock }) => id === productId && stock);

adminSubscriptions.get("/", async (c) => {
  const limit = Math.min(
    Number(c.req.query("limit")) || DEFAULT_LIMIT,
    MAX_LIMIT,
  );
  const offset = Math.max(Number(c.req.query("offset")) || 0, 0);
  const q = c.req.query("q")?.trim() || undefined;
  const status = c.req.query("estado")?.trim() || undefined;
  if (status && !SUBSCRIPTION_STATUSES.includes(status as SubscriptionStatus)) {
    return c.json({ error: "estado_invalido" }, 400);
  }

  const [{ subscriptions, total }, catalog] = await Promise.all([
    listSubscriptions(c.env, { limit, offset, q, status }),
    tryFetchCatalog(c.env.CATALOG_URL),
  ]);

  return c.json({
    suscripciones: subscriptions.map((item) => ({
      ...item,
      agotado: outOfStock(catalog, item.product_id),
    })),
    total,
  });
});

const loadDetail = async (env: Env, id: string) => {
  const [detail, catalog] = await Promise.all([
    getSubscriptionDetail(env, id),
    tryFetchCatalog(env.CATALOG_URL),
  ]);
  return (
    detail && {
      suscripcion: {
        ...detail.subscription,
        agotado: outOfStock(catalog, detail.subscription.product_id),
      },
      cobros: detail.charges,
      eventos: detail.events,
    }
  );
};

adminSubscriptions.get("/:id", async (c) => {
  const detail = await loadDetail(c.env, c.req.param("id"));
  if (!detail) return c.json({ error: "suscripcion_no_encontrada" }, 404);

  return c.json(detail);
});

/** Lo mismo que puede hacer el cliente desde su cuenta, a nombre del negocio. */
adminSubscriptions.patch("/:id", async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = subscriptionChangeSchema.safeParse(body);
  if (!parsed.success) return c.json({ error: "datos_invalidos" }, 400);

  const id = c.req.param("id");
  const now = new Date();
  const sub = await findSubscription(c.env, id);
  if (!sub) return c.json({ error: "suscripcion_no_encontrada" }, 404);

  const result = await changeSubscription(
    c.env,
    sub,
    parsed.data,
    "negocio",
    now,
  );
  if ("code" in result) {
    const { code, ...detail } = result;
    return c.json({ error: code, ...detail }, changeFailureStatus(result));
  }
  if (result.queued) c.executionCtx.waitUntil(deliverOutbox(c.env, now));

  return c.json(await loadDetail(c.env, id));
});
