import { Hono } from "hono";

import { clientIp, tooManyRequests, withinLimit } from "@/middleware/rateLimit";
import { orderRequestSchema } from "@/schemas/order";
import { accountFromAuthorization } from "@/services/accounts";
import {
  CatalogShapeError,
  CatalogUnavailableError,
  fetchCatalog,
} from "@/services/catalog";
import {
  buildOrderId,
  findByIdempotencyKey,
  persistOrder,
  priceFromClient,
  priceOrder,
  recordEmailStatus,
  type PricedOrder,
} from "@/services/orders";
import { breBInstructions } from "@/services/payments";
import { sendEmail } from "@/services/resend";
import { verifyTurnstile } from "@/services/turnstile";
import {
  confirmationHtml,
  confirmationSubject,
} from "@/templates/orderConfirmation";
import type { Env } from "@/types/env";

export const orders = new Hono<{ Bindings: Env }>();

const ORDER_ID_ATTEMPTS = 5;

const isUniqueViolation = (error: unknown) =>
  error instanceof Error && /UNIQUE constraint failed/i.test(error.message);

type ExistingOrder = NonNullable<
  Awaited<ReturnType<typeof findByIdempotencyKey>>
>;

// Un reintento del navegador recibe exactamente lo mismo que la primera
// respuesta, instrucciones de pago incluidas: puede que la primera nunca le
// haya llegado.
const alreadyCreated = (env: Env, order: ExistingOrder) => ({
  orderId: order.id,
  total: order.total,
  preciosVerificados: order.prices_verified === 1,
  yaExistia: true,
  instruccionesPago: breBInstructions(env, order.payment_method),
});

orders.post("/", async (c) => {
  const body = await c.req.json().catch(() => null);
  if (body === null) {
    return c.json({ error: "json_invalido" }, 400);
  }

  const parsed = orderRequestSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      {
        error: "datos_invalidos",
        campos: parsed.error.issues.map((i) => ({
          campo: i.path.join("."),
          mensaje: i.message,
        })),
      },
      400,
    );
  }

  const request = parsed.data;

  // Si el navegador reintenta por un fallo de red, devolvemos el pedido que ya
  // se creó en lugar de crear uno nuevo.
  const existing = await findByIdempotencyKey(c.env, request.idempotencyKey);
  if (existing) return c.json(alreadyCreated(c.env, existing));

  // Turnstile va después de la búsqueda anterior: un reintento de un pedido ya
  // creado no necesita volver a demostrar nada, y su token ya se gastó.
  const human = await verifyTurnstile(c.env, {
    token: c.req.header("X-Turnstile-Token"),
    ip: clientIp(c),
    idempotencyKey: request.idempotencyKey,
    action: "checkout",
  });
  if (!human.ok) {
    return c.json({ error: "verificacion_fallida", motivo: human.reason }, 403);
  }

  // Cada pedido manda un correo a la dirección que escribió el cliente. Sin
  // este tope, el checkout serviría para llenar de correos el buzón de un
  // tercero a nombre de Flormorado, aunque cada petición cambie de IP.
  const emailAllowed = await withinLimit(
    c.env.ORDER_EMAIL_LIMITER,
    `email:${request.contact.email.toLowerCase()}`,
  );
  if (!emailAllowed) return tooManyRequests(c);

  let priced: PricedOrder;
  let pricesVerified = true;

  try {
    const catalog = await fetchCatalog(c.env.CATALOG_URL);
    const result = priceOrder(request, catalog);

    if ("failures" in result) {
      // El carrito se guarda 14 días, así que lo más probable es que los
      // precios hayan cambiado desde que lo armó. El frontend debe pedirle que
      // lo revise en vez de cobrarle un monto que no aceptó.
      return c.json(
        { error: "carrito_desactualizado", fallas: result.failures },
        409,
      );
    }

    priced = result;
  } catch (error) {
    if (
      error instanceof CatalogUnavailableError ||
      error instanceof CatalogShapeError
    ) {
      priced = priceFromClient(request);
      pricesVerified = false;
    } else {
      throw error;
    }
  }

  const now = new Date();
  const paymentInstructions = breBInstructions(c.env, request.payment.method);

  // Con la sesión iniciada el pedido es de la cuenta aunque el correo escrito
  // sea otro (FMC-0053). Un token inválido, vencido o que no se pudo comprobar
  // solo deja el pedido sin sesión: nunca se rechaza una venta por eso.
  const sessionAccount = await accountFromAuthorization(
    c.env,
    c.req.header("Authorization"),
    now,
  ).catch(() => null);

  // El número sale de contar los pedidos del día, así que varios pedidos
  // simultáneos chocan por el mismo; cada reintento cuenta de nuevo (FMC-0055).
  for (let attempt = 0; attempt < ORDER_ID_ATTEMPTS; attempt++) {
    const orderId = await buildOrderId(c.env.DB, now);

    try {
      await persistOrder(c.env, {
        orderId,
        request,
        priced,
        pricesVerified,
        accountId: sessionAccount?.id ?? null,
        now,
      });

      // El correo sale en segundo plano: el pedido ya está guardado, así que
      // hacer esperar al cliente por Resend solo aumentaría la probabilidad de
      // que cierre la pestaña antes de ver su confirmación.
      c.executionCtx.waitUntil(
        (async () => {
          const sent = await sendEmail({
            apiKey: c.env.RESEND_API_KEY,
            from: c.env.ORDERS_EMAIL_FROM,
            to: request.contact.email,
            subject: confirmationSubject(orderId),
            html: confirmationHtml({
              orderId,
              request,
              lines: priced.lines,
              totals: priced.totals,
              paymentInstructions,
            }),
          });

          await recordEmailStatus(
            c.env,
            orderId,
            sent.ok ? "enviado" : `fallo: ${sent.error}`,
          );
        })(),
      );

      return c.json(
        {
          orderId,
          total: priced.totals.total,
          preciosVerificados: pricesVerified,
          instruccionesPago: paymentInstructions,
        },
        201,
      );
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;

      // O dos pedidos simultáneos pelearon por el mismo número consecutivo
      // —reintentamos— o el navegador mandó dos veces la misma llave y ganó la
      // otra petición, en cuyo caso devolvemos ese pedido.
      const raced = await findByIdempotencyKey(c.env, request.idempotencyKey);
      if (raced) return c.json(alreadyCreated(c.env, raced));
    }
  }

  return c.json({ error: "no_se_pudo_registrar" }, 503);
});
