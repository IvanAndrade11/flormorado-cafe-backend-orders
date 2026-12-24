import { Hono } from "hono";

import {
  getCustomerDetail,
  listCustomers,
  optOutCustomer,
  suppressCustomer,
} from "@/services/customers";
import type { Env } from "@/types/env";

export const adminCustomers = new Hono<{ Bindings: Env }>();

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

adminCustomers.get("/", async (c) => {
  const limit = Math.min(
    Number(c.req.query("limit")) || DEFAULT_LIMIT,
    MAX_LIMIT,
  );
  const offset = Math.max(Number(c.req.query("offset")) || 0, 0);
  const q = c.req.query("q")?.trim() || undefined;
  const marketingParam = c.req.query("marketing");
  const marketing =
    marketingParam === "1" ? 1 : marketingParam === "0" ? 0 : undefined;

  const { customers, total } = await listCustomers(c.env, {
    limit,
    offset,
    q,
    marketing,
  });

  return c.json({ clientes: customers, total });
});

adminCustomers.get("/:id", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id)) return c.json({ error: "id_invalido" }, 400);

  const detail = await getCustomerDetail(c.env, id);
  if (!detail) return c.json({ error: "cliente_no_encontrado" }, 404);

  // `celulares`, `correos` y `cuentas` llegaron con FMC-0053; un panel anterior
  // solo lee `cliente` e `historial`.
  return c.json({
    cliente: detail.customer,
    historial: detail.history,
    celulares: detail.phones,
    correos: detail.emails,
    cuentas: detail.accounts,
  });
});

adminCustomers.patch("/:id/opt-out", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id)) return c.json({ error: "id_invalido" }, 400);

  const updated = await optOutCustomer(c.env, id, new Date());
  if (!updated) return c.json({ error: "cliente_no_encontrado" }, 404);

  return c.json({ ok: true });
});

// `PATCH` y no `DELETE` por dos razones: `adminCors` solo habilita GET y PATCH,
// y lo que ocurre no es un borrado sino una anonimización — los pedidos se
// conservan por el deber contable. Ver `suppressCustomer`.
adminCustomers.patch("/:id/suppress", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id)) return c.json({ error: "id_invalido" }, 400);

  const outcome = await suppressCustomer(c.env, id, new Date());
  if (outcome.code === "cliente_no_encontrado") {
    return c.json({ error: "cliente_no_encontrado" }, 404);
  }
  if (outcome.code === "suscripcion_activa") {
    return c.json(
      { error: outcome.code, suscripciones: outcome.suscripciones },
      409,
    );
  }

  return c.json({
    ok: true,
    yaEstaba: outcome.code === "ya_suprimido",
    mensajesBorrados:
      outcome.code === "suprimido" ? outcome.mensajesBorrados : 0,
    cuentasCerradas: outcome.code === "suprimido" ? outcome.cuentasCerradas : 0,
  });
});
