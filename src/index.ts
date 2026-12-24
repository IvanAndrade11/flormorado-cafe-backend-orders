import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import { secureHeaders } from "hono/secure-headers";

import { adminAuth } from "@/middleware/adminAuth";
import { rateLimitByIp } from "@/middleware/rateLimit";
import {
  account,
  accountSubscriptions,
  adminAccounts,
  adminAlerts,
  adminContactMessages,
  adminCustomers,
  adminOrders,
  adminSubscriptions,
  contact,
  health,
  orders,
  webhooks,
} from "@/routes";
import { sendFailureAlerts } from "@/services/alerts";
import { sendPendingDigest } from "@/services/digest";
import { checkPaymentsCron } from "@/services/paymentAlerts";
import { runPaymentsCron } from "@/services/paymentsCron";
import type { Env } from "@/types/env";

// Tiene que coincidir con el segundo de `crons` en `wrangler.toml`.
const PAYMENTS_CRON = "*/15 * * * *";

export const app = new Hono<{ Bindings: Env }>();

// El middleware de Hono entrega un Context genérico, así que `c.env` no viene
// tipado con nuestro Env y hay que afirmarlo.
const parseAllowedOrigins = (env: Env): string[] =>
  (env.ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((value: string) => value.trim())
    .filter(Boolean);

// Solo la tienda puede llamar a estos endpoints desde un navegador. `/health`
// queda abierto a propósito: no expone datos y sirve para verificar el
// servicio desde cualquier parte. `Authorization` es el token opcional de la
// cuenta con que el checkout liga el pedido a la sesión (FMC-0053). GET es la
// consulta del pago de Mercado Pago al volver a la tienda (FMC-0049).
const storeCors = cors({
  origin: (origin, c) => {
    const allowed = parseAllowedOrigins(c.env as Env);
    return allowed.includes(origin) ? origin : null;
  },
  allowMethods: ["GET", "POST", "OPTIONS"],
  allowHeaders: ["Content-Type", "X-Turnstile-Token", "Authorization"],
  maxAge: 86400,
});

// El panel vive en el mismo origen que la tienda (una ruta más del SPA), así
// que reutiliza ALLOWED_ORIGINS. A diferencia de storeCors necesita PATCH, y el
// header Authorization es la clave del panel. POST es solo para registrar un
// movimiento de reembolso (FMC-0049).
const adminCors = cors({
  origin: (origin, c) => {
    const allowed = parseAllowedOrigins(c.env as Env);
    return allowed.includes(origin) ? origin : null;
  },
  allowMethods: ["GET", "POST", "PATCH", "OPTIONS"],
  allowHeaders: ["Content-Type", "Authorization"],
  maxAge: 86400,
});

// Cuentas de cliente (FMC-0048): a diferencia de storeCors necesita GET
// (perfil, historial) además de POST, y el header Authorization para el
// token de sesión. PATCH es solo para cambiar una suscripción (FMC-0049).
const accountCors = cors({
  origin: (origin, c) => {
    const allowed = parseAllowedOrigins(c.env as Env);
    return allowed.includes(origin) ? origin : null;
  },
  allowMethods: ["GET", "POST", "PATCH", "OPTIONS"],
  allowHeaders: ["Content-Type", "Authorization", "X-Turnstile-Token"],
  maxAge: 86400,
});

// Todo es JSON para una API: estos encabezados solo cierran vías que un
// navegador podría abrir si algún día una respuesta se interpretara como HTML.
app.use("*", secureHeaders());

// Un pedido con 50 líneas ocupa unos pocos KB; este tope corta cuerpos
// gigantes antes de leerlos y parsearlos.
const smallJsonBody = bodyLimit({
  maxSize: 32 * 1024,
  onError: (c) => c.json({ error: "cuerpo_demasiado_grande" }, 413),
});

// Los límites de tasa se montan después de CORS —para que un 429 también lleve
// los encabezados que el navegador necesita para leerlo— y antes de tocar el
// cuerpo o la base de datos.
app.use("/orders/*", storeCors);
app.use(
  "/orders/*",
  rateLimitByIp((env) => env.ORDER_IP_LIMITER, "orders"),
);
app.use("/orders/*", smallJsonBody);

app.use("/contact/*", storeCors);
app.use(
  "/contact/*",
  rateLimitByIp((env) => env.CONTACT_IP_LIMITER, "contact"),
);
app.use("/contact/*", smallJsonBody);

app.use("/admin/*", adminCors);
// Antes de verificar la clave, para que adivinarla a fuerza bruta tenga techo.
app.use(
  "/admin/*",
  rateLimitByIp((env) => env.ADMIN_IP_LIMITER, "admin"),
);
app.use("/admin/*", adminAuth);

app.use("/account/*", accountCors);
app.use(
  "/account/*",
  rateLimitByIp((env) => env.ACCOUNT_IP_LIMITER, "account"),
);
app.use("/account/*", smallJsonBody);

// Los avisos de Mercado Pago llegan de servidor a servidor: sin CORS ni
// límite por IP, que podría descartar avisos legítimos. Los protege la firma.
app.use("/webhooks/*", smallJsonBody);

app.route("/health", health);
app.route("/orders", orders);
app.route("/contact", contact);
app.route("/admin/orders", adminOrders);
app.route("/admin/customers", adminCustomers);
app.route("/admin/contact-messages", adminContactMessages);
app.route("/admin/accounts", adminAccounts);
app.route("/admin/alerts", adminAlerts);
app.route("/admin/subscriptions", adminSubscriptions);
app.route("/account/subscriptions", accountSubscriptions);
app.route("/account", account);
app.route("/webhooks", webhooks);

// Sin esto, un error no controlado devuelve el texto por defecto de Hono. Se
// registra solo el mensaje —nunca el cuerpo de la petición, que trae datos
// personales— y el cliente recibe un JSON genérico sin detalles internos.
app.onError((error, c) => {
  console.error("error_no_controlado", {
    path: new URL(c.req.url).pathname,
    message: error.message,
  });
  return c.json({ error: "error_interno" }, 500);
});

app.notFound((c) => c.json({ error: "no_encontrado" }, 404));

export default {
  fetch: app.fetch,

  // Cron `0 13-23,0-1 * * *` (UTC) = cada hora de 8am a 8pm en Colombia.
  // Manda un resumen solo si hay pedidos que el negocio no ha visto, y un aviso
  // aparte si alguna notificación falló. Además revisa los pagos de Mercado
  // Pago que no llegaron por otra vía (FMC-0049), en su propio trigger: el
  // presupuesto de cada invocación está en `cronBudget.ts`.
  scheduled: async (
    controller: ScheduledController,
    env: Env,
    ctx: ExecutionContext,
  ) => {
    // Pagos de Mercado Pago y correos pendientes, cada 15 minutos todo el día:
    // un PSE o un webhook llegan a cualquier hora. Va en su propio trigger para
    // tener su propio cupo de consultas por invocación.
    if (controller.cron === PAYMENTS_CRON) {
      ctx.waitUntil(runPaymentsCron(env));
      return;
    }

    ctx.waitUntil(sendPendingDigest(env));
    ctx.waitUntil(sendFailureAlerts(env));
    // El cron de pagos no puede avisar de que él mismo se detuvo.
    ctx.waitUntil(checkPaymentsCron(env));
  },
} satisfies ExportedHandler<Env>;
