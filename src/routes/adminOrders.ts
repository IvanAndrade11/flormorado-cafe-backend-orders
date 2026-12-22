import { Hono } from "hono";

import { orderStatusUpdateSchema, refundMovementSchema } from "@/schemas/admin";
import {
  closeCancelledMpOrder,
  verifyDeclaredRefund,
} from "@/services/mpOrders";
import {
  getOrderDetail,
  listOrders,
  updateOrderStatus,
} from "@/services/orders";
import { registerRefundMovement } from "@/services/refundMovements";
import type { Env } from "@/types/env";
import { CANCELLED } from "@/utils/constants";

export const adminOrders = new Hono<{ Bindings: Env }>();

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

adminOrders.get("/", async (c) => {
  const limit = Math.min(
    Number(c.req.query("limit")) || DEFAULT_LIMIT,
    MAX_LIMIT,
  );
  const offset = Math.max(Number(c.req.query("offset")) || 0, 0);
  const q = c.req.query("q")?.trim() || undefined;
  const status = c.req.query("status")?.trim() || undefined;
  const refund = c.req.query("reembolso")?.trim() || undefined;
  const withAlerts = c.req.query("alertas") === "1";

  const { orders, total } = await listOrders(c.env, {
    limit,
    offset,
    q,
    status,
    refund,
    withAlerts,
  });

  return c.json({ pedidos: orders, total });
});

adminOrders.get("/:id", async (c) => {
  const detail = await getOrderDetail(c.env, c.req.param("id"));
  if (!detail) return c.json({ error: "pedido_no_encontrado" }, 404);

  return c.json(detail);
});

adminOrders.patch("/:id/status", async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = orderStatusUpdateSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: "datos_invalidos" }, 400);
  }

  const result = await updateOrderStatus(
    c.env,
    c.req.param("id"),
    parsed.data.status,
    new Date(),
  );

  if ("code" in result) {
    const httpStatus = result.code === "pedido_no_encontrado" ? 404 : 409;
    return c.json(
      {
        error: result.code,
        ...("permitidos" in result ? { permitidos: result.permitidos } : {}),
      },
      httpStatus,
    );
  }

  // El enlace de pago sigue abierto en Mercado Pago aunque el pedido ya no.
  if (parsed.data.status === CANCELLED) {
    c.executionCtx.waitUntil(closeCancelledMpOrder(c.env, c.req.param("id")));
  }

  return c.json({ ok: true });
});

const NOT_FOUND = [
  "pedido_no_encontrado",
  "pago_no_encontrado",
  "movimiento_no_encontrado",
];

// Un movimiento de reembolso, o la corrección de uno. Es un POST porque siempre
// agrega una fila: un movimiento no se edita ni se borra.
adminOrders.post("/:id/payments/:paymentId/movements", async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = refundMovementSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: "datos_invalidos" }, 400);
  }

  const orderId = c.req.param("id");
  const result = await registerRefundMovement(
    c.env,
    orderId,
    c.req.param("paymentId"),
    parsed.data,
    new Date(),
  );

  if ("code" in result) {
    const { code, ...detail } = result;
    return c.json(
      { error: code, ...detail },
      NOT_FOUND.includes(code) ? 404 : 409,
    );
  }

  // El negocio dice que ya lo reembolsó en Mercado Pago: se va a mirar de una vez.
  if (result.verificar) {
    c.executionCtx.waitUntil(verifyDeclaredRefund(c.env, orderId));
  }

  return c.json(
    {
      ok: true,
      movimiento: result.movimiento,
      situacion: result.situacion,
      saldo: result.saldo,
    },
    201,
  );
});
