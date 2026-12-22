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
  findMpOrder,
  findMpOrderByKey,
  finishSync,
  freshMpOrder,
  paymentExpiresAt,
  paymentUrl,
  storedPaymentState,
  syncOrderPayment,
} from "@/services/mpOrders";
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
// respuesta, instrucciones o enlace de pago incluidos: puede que la primera
// nunca le haya llegado.
const alreadyCreated = async (env: Env, order: ExistingOrder, now: Date) => {
  const mpOrder =
    order.payment_method === "mercado_pago"
      ? await findMpOrder(env, order.id)
      : null;

  return {
    orderId: order.id,
    total: order.total,
    preciosVerificados: order.prices_verified === 1,
    yaExistia: true,
    instruccionesPago: breBInstructions(env, order.payment_method),
    ...(mpOrder ? { pagoUrl: await paymentUrl(env, mpOrder, now) } : {}),
  };
};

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
  if (existing)
    return c.json(await alreadyCreated(c.env, existing, new Date()));

  // Sin token no hay pasarela: se rechaza antes de guardar nada, para no dejar
  // un pedido que nadie podrá pagar.
  const viaMercadoPago = request.payment.method === "mercado_pago";
  if (viaMercadoPago && !c.env.MP_ACCESS_TOKEN) {
    return c.json({ error: "pasarela_no_disponible" }, 503);
  }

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
      // Un cobro automático no puede tomar el camino degradado: con BRE-B o
      // contraentrega una persona revisa el monto antes de despachar, pero
      // Mercado Pago cobraría el precio del navegador sin que nadie lo mire.
      if (viaMercadoPago) {
        return c.json({ error: "catalogo_no_disponible" }, 503);
      }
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

      // Con Mercado Pago no hay correo todavía: sale cuando se aprueba el
      // pago. Si la pasarela no responde, el pedido queda guardado y la
      // tienda pide el enlace otra vez desde /checkout/pago.
      if (viaMercadoPago) {
        const pagoUrl = await paymentUrl(
          c.env,
          freshMpOrder({
            id: orderId,
            created_at: now.toISOString(),
            idempotency_key: request.idempotencyKey,
            customer_name: request.contact.name,
            customer_surname: request.contact.surname,
            email: request.contact.email,
            phone: request.contact.phone,
            total: priced.totals.total,
          }),
          now,
        );

        return c.json(
          {
            orderId,
            total: priced.totals.total,
            preciosVerificados: pricesVerified,
            pagoUrl,
          },
          201,
        );
      }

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
      if (raced) return c.json(await alreadyCreated(c.env, raced, now));
    }
  }

  return c.json({ error: "no_se_pudo_registrar" }, 503);
});

/**
 * Estado del pago de un pedido de Mercado Pago, para la página a la que vuelve
 * el comprador. La llave de idempotencia hace de credencial, y la respuesta no
 * lleva datos personales. Consulta a Mercado Pago mientras el pedido siga sin
 * pagar —así se confirma aunque el webhook no llegue— y, si se puede volver a
 * intentar, devuelve el enlace de la misma orden y hasta cuándo sirve. Si
 * Mercado Pago no respondió completo, no hay enlace: el pedido podría estar
 * pagado, y ofrecerlo invitaría a pagar dos veces.
 */
orders.get("/:id/pago", async (c) => {
  const key = c.req.query("llave") ?? "";
  const id = c.req.param("id");
  const found = key ? await findMpOrderByKey(c.env, id, key) : null;
  if (!found) return c.json({ error: "pedido_no_encontrado" }, 404);

  const now = new Date();
  let order = found;
  let state = storedPaymentState(order);
  let verified = true;

  if (order.status === "nuevo" && !order.paid_at) {
    const sync = await syncOrderPayment(c.env, order, "pasarela", now);
    state = sync.state;
    verified = sync.trusted;
    if (sync.queued) {
      c.executionCtx.waitUntil(finishSync(c.env, order, sync, now));
    }
    // La orden pudo cambiar el pedido, aquí o por otra vía a la vez.
    if (sync.reached) {
      order = (await findMpOrderByKey(c.env, id, key)) ?? order;
      if (order.paid_at) state = "aprobado";
    }
  }

  const retry = verified && (state === "sin_pago" || state === "rechazado");
  const payable = order.status === "nuevo" && !order.paid_at;

  return c.json({
    pedido: order.id,
    estado: order.status,
    estadoPago: state,
    total: order.total,
    pagoUrl: retry ? await paymentUrl(c.env, order, now) : null,
    pagoVence: payable ? paymentExpiresAt(order) : null,
  });
});
