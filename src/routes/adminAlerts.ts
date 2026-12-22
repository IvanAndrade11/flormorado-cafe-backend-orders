import { Hono } from "hono";

import { alertResolutionSchema } from "@/schemas/admin";
import {
  acknowledgeAlert,
  ALERT_STATES,
  listAlerts,
  resolveAlert,
  type AlertState,
} from "@/services/paymentAlerts";
import type { Env } from "@/types/env";

export const adminAlerts = new Hono<{ Bindings: Env }>();

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

adminAlerts.get("/", async (c) => {
  const limit = Math.min(
    Number(c.req.query("limit")) || DEFAULT_LIMIT,
    MAX_LIMIT,
  );
  const offset = Math.max(Number(c.req.query("offset")) || 0, 0);
  const state = (c.req.query("estado")?.trim() || "abiertas") as AlertState;
  if (!ALERT_STATES.includes(state)) {
    return c.json({ error: "estado_invalido" }, 400);
  }

  const { alerts, total, open, unseen } = await listAlerts(c.env, {
    state,
    limit,
    offset,
  });
  return c.json({ alertas: alerts, total, abiertas: open, sinVer: unseen });
});

adminAlerts.patch("/:id/acknowledge", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id)) return c.json({ error: "id_invalido" }, 400);

  const found = await acknowledgeAlert(c.env, id, new Date());
  if (!found) return c.json({ error: "alerta_no_encontrada" }, 404);

  return c.json({ ok: true });
});

adminAlerts.patch("/:id/resolve", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id)) return c.json({ error: "id_invalido" }, 400);

  const body = await c.req.json().catch(() => null);
  const parsed = alertResolutionSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: "datos_invalidos" }, 400);
  }

  const failure = await resolveAlert(c.env, id, parsed.data.nota, new Date());
  if (failure) {
    return c.json(
      { error: failure },
      failure === "alerta_no_encontrada" ? 404 : 409,
    );
  }

  return c.json({ ok: true });
});
