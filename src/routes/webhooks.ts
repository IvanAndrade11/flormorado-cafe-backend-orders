import { Hono } from "hono";

import { verifyWebhookSignature } from "@/services/mercadoPago";
import { handleOrderNotice, handlePaymentNotice } from "@/services/mpOrders";
import {
  handleChargeNotice,
  handleSubscriptionNotice,
} from "@/services/subscriptionSync";
import type { Env } from "@/types/env";

export const webhooks = new Hono<{ Bindings: Env }>();

// La documentación de Orders nombra el tópico `order` en una página y
// `orders_v2` en otra; los dos llevan a lo mismo, porque del aviso solo se usa
// el id y la orden se le pide a la API.
const ORDER_TOPICS = new Set(["order", "orders_v2"]);

// Los ids de orden (`ORD01…`) y de suscripción son alfanuméricos, y los de pago
// y de cobro mensual, numéricos; cualquier otra cosa no se interpola en la URL
// de la API.
const TEXT_ID = /^[A-Za-z0-9]{1,64}$/;
const NUMERIC_ID = /^[0-9]{1,20}$/;

/**
 * Qué hacer con un aviso, o `null` si no interesa. El de pagos hace falta
 * porque un pago aprobado puede no llegar a su orden, y entonces la orden no
 * cambia ni avisa. Los dos de suscripciones son su estado y cada cobro mensual.
 */
const noticeHandler = (type: string | undefined, id: string | undefined) => {
  if (!type || !id) return null;
  if (ORDER_TOPICS.has(type) && TEXT_ID.test(id)) return handleOrderNotice;
  if (type === "payment" && NUMERIC_ID.test(id)) return handlePaymentNotice;
  if (type === "subscription_preapproval" && TEXT_ID.test(id)) {
    return handleSubscriptionNotice;
  }
  if (type === "subscription_authorized_payment" && NUMERIC_ID.test(id)) {
    return handleChargeNotice;
  }
  return null;
};

/**
 * Avisos de Mercado Pago sobre las órdenes de Checkout Pro, sus pagos y las
 * suscripciones. Siempre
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
