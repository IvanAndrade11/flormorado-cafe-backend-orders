import { Hono } from "hono";

import { closeAccountSessions } from "@/services/accounts";
import type { Env } from "@/types/env";

export const adminAccounts = new Hono<{ Bindings: Env }>();

// Para cuando un cliente cree que alguien entró a su cuenta: lo saca de todos
// los dispositivos sin tocar la cuenta, la ficha ni los pedidos.
adminAccounts.patch("/:id/close-sessions", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id)) return c.json({ error: "id_invalido" }, 400);

  const closed = await closeAccountSessions(c.env, id, new Date());
  if (!closed) return c.json({ error: "cuenta_no_encontrada" }, 404);

  return c.json({ ok: true });
});
