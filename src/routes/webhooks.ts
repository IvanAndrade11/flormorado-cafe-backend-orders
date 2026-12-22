import { Hono } from "hono";

import { verifyWebhookSignature } from "@/services/mercadoPago";
import { handleOrderNotice, handlePaymentNotice } from "@/services/mpOrders";
import type { Env } from "@/types/env";

export const webhooks = new Hono<{ Bindings: Env }>();

// La documentación de Orders nombra el tópico `order` en una página y
// `orders_v2` en otra; los dos llevan a lo mismo, porque del aviso solo se usa
// el id y la orden se le pide a la API.
const ORDER_TOPICS = new Set(["order", "orders_v2"]);

// Los ids de orden son alfanuméricos (`ORD01…`) y los de pago, numéricos;
// cualquier otra cosa no se interpola en la URL de la API.
const ORDER_ID = /^[A-Za-z0-9]{1,64}$/;
const PAYMENT_ID = /^[0-9]{1,20}$/;

/**
 * Qué hacer con un aviso, o `null` si no interesa. El de pagos hace falta
 * porque un pago aprobado puede no llegar a su orden, y entonces la orden no
 * cambia ni avisa.
 */
const noticeHandler = (type: string | undefined, id: string | undefined) => {
  if (!type || !id) return null;
  if (ORDER_TOPICS.has(type) && ORDER_ID.test(id)) return handleOrderNotice;
  if (type === "payment" && PAYMENT_ID.test(id)) return handlePaymentNotice;
  return null;
};

/**
 * Avisos de Mercado Pago sobre las órdenes de Checkout Pro y sus pagos. Siempre
 * responde 200, también a un aviso que no se reconoce o cuya firma falla: un
 * error haría que Mercado Pago lo reintentara cada 15 minutos sin fin, y lo que
 * el aviso anuncia lo recupera el cron de todos modos. Del aviso solo se usa el
 * id; lo demás se le pregunta a la API.
 */
webhooks.post("/mercadopago", async (c) => {
  const body = (await c.req.json().catch(() => null)) as {
    type?: string;
  } | null;
  const type = c.req.query("type") ?? body?.type;
  const dataId = c.req.query("data.id");

  const handle = noticeHandler(type, dataId);
  if (!handle || !dataId) return c.json({ ok: true });

  const secret = c.env.MP_WEBHOOK_SECRET;
  const signed =
    !!secret &&
    (await verifyWebhookSignature({
      secret,
      signature: c.req.header("x-signature"),
      requestId: c.req.header("x-request-id"),
      dataId,
    }));

  if (!signed) {
    console.warn("webhook_mp_ignorado", {
      motivo: secret ? "firma_invalida" : "sin_secreto",
    });
    return c.json({ ok: true });
  }

  // Mercado Pago espera la respuesta 22 segundos como mucho: se contesta de
  // inmediato y lo demás se consulta en segundo plano.
  c.executionCtx.waitUntil(handle(c.env, dataId));
  return c.json({ ok: true });
});
