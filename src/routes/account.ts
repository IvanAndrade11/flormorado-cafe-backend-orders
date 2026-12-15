import { Hono } from "hono";

import { customerAuth, type CustomerSession } from "@/middleware/customerAuth";
import { clientIp, tooManyRequests, withinLimit } from "@/middleware/rateLimit";
import {
  loginRequestSchema,
  registerRequestSchema,
  verifyRequestSchema,
} from "@/schemas/account";
import {
  issueLoginCode,
  signSessionToken,
  verifyLoginCode,
} from "@/services/accountAuth";
import {
  emailVerifiedByAnotherCustomer,
  findOrCreateCustomerByPhone,
  findVerifiedCustomerByEmail,
  getAccountCustomerById,
  getCustomerOrderDetail,
  listCustomerOrders,
  markEmailVerified,
} from "@/services/customers";
import { sendEmail } from "@/services/resend";
import { verifyTurnstile } from "@/services/turnstile";
import {
  verificationCodeHtml,
  verificationCodeSubject,
} from "@/templates/accountVerificationCode";
import type { Env } from "@/types/env";

export const account = new Hono<{
  Bindings: Env;
  Variables: { customerSession: CustomerSession };
}>();

const invalidBody = (issues: { path: PropertyKey[]; message: string }[]) => ({
  error: "datos_invalidos",
  campos: issues.map((i) => ({ campo: i.path.join("."), mensaje: i.message })),
});

const sendCode = async (
  env: Env,
  customerId: number,
  email: string,
  now: Date,
) => {
  const { code } = await issueLoginCode(env, customerId, email, now);
  return sendEmail({
    apiKey: env.RESEND_API_KEY,
    from: env.ORDERS_EMAIL_FROM,
    to: email,
    subject: verificationCodeSubject(),
    html: verificationCodeHtml(code),
  });
};

account.post("/register", async (c) => {
  const body = await c.req.json().catch(() => null);
  if (body === null) return c.json({ error: "json_invalido" }, 400);

  const parsed = registerRequestSchema.safeParse(body);
  if (!parsed.success) return c.json(invalidBody(parsed.error.issues), 400);

  const { phone, email } = parsed.data;

  const human = await verifyTurnstile(c.env, {
    token: c.req.header("X-Turnstile-Token"),
    ip: clientIp(c),
    idempotencyKey: `register:${phone}:${email}`,
    action: "account",
  });
  if (!human.ok) {
    return c.json({ error: "verificacion_fallida", motivo: human.reason }, 403);
  }

  const emailAllowed = await withinLimit(
    c.env.ACCOUNT_EMAIL_LIMITER,
    `account-email:${email}`,
  );
  if (!emailAllowed) return tooManyRequests(c);

  const now = new Date();
  const customer = await findOrCreateCustomerByPhone(c.env, phone, email, now);

  // Si el celular ya tenía cuenta, esto solo decide si ESE correo en
  // particular es de otra cuenta -- no hay ambigüedad que resolver.
  if (await emailVerifiedByAnotherCustomer(c.env, email, customer.id)) {
    return c.json({ error: "correo_en_uso" }, 409);
  }

  const sent = await sendCode(c.env, customer.id, email, now);
  if (!sent.ok) return c.json({ error: "no_se_pudo_enviar" }, 502);

  return c.json({ enviado: true });
});

account.post("/login", async (c) => {
  const body = await c.req.json().catch(() => null);
  if (body === null) return c.json({ error: "json_invalido" }, 400);

  const parsed = loginRequestSchema.safeParse(body);
  if (!parsed.success) return c.json(invalidBody(parsed.error.issues), 400);

  const { email } = parsed.data;

  const human = await verifyTurnstile(c.env, {
    token: c.req.header("X-Turnstile-Token"),
    ip: clientIp(c),
    idempotencyKey: `login:${email}`,
    action: "account",
  });
  if (!human.ok) {
    return c.json({ error: "verificacion_fallida", motivo: human.reason }, 403);
  }

  const emailAllowed = await withinLimit(
    c.env.ACCOUNT_EMAIL_LIMITER,
    `account-email:${email}`,
  );
  if (!emailAllowed) return tooManyRequests(c);

  const customer = await findVerifiedCustomerByEmail(c.env, email);
  if (!customer) return c.json({ error: "cuenta_no_encontrada" }, 404);

  const sent = await sendCode(c.env, customer.id, email, new Date());
  if (!sent.ok) return c.json({ error: "no_se_pudo_enviar" }, 502);

  return c.json({ enviado: true });
});

account.post("/verify", async (c) => {
  const body = await c.req.json().catch(() => null);
  if (body === null) return c.json({ error: "json_invalido" }, 400);

  const parsed = verifyRequestSchema.safeParse(body);
  if (!parsed.success) return c.json(invalidBody(parsed.error.issues), 400);

  const { email, code } = parsed.data;
  const now = new Date();
  const result = await verifyLoginCode(c.env, email, code, now);

  if ("code" in result) {
    const status =
      result.code === "intentos_agotados"
        ? 429
        : result.code === "codigo_incorrecto"
          ? 401
          : 410;
    return c.json({ error: result.code }, status);
  }

  const customer = await getAccountCustomerById(c.env, result.customerId);
  if (!customer) return c.json({ error: "cuenta_no_encontrada" }, 404);

  if (!customer.email_verified_at) {
    await markEmailVerified(c.env, customer.id, email, now);
  }

  const token = await signSessionToken(
    c.env,
    customer.id,
    customer.session_version,
    now,
  );

  return c.json({ token });
});

// Cada petición autenticada devuelve un token nuevo (ventana deslizante de 14
// días): un cliente activo nunca se desconecta solo.
account.get("/me", customerAuth, async (c) => {
  const session = c.get("customerSession");
  const customer = await getAccountCustomerById(c.env, session.customerId);
  if (!customer) return c.json({ error: "cuenta_no_encontrada" }, 404);

  const now = new Date();
  const token = await signSessionToken(
    c.env,
    customer.id,
    customer.session_version,
    now,
  );

  return c.json({
    token,
    cliente: {
      correo: customer.email,
      celular: customer.phone,
      // Vacíos si todavía no ha comprado: los trae el último pedido. Solo
      // sirven para precargar el checkout, nunca como prueba de identidad.
      nombre: customer.name,
      apellido: customer.surname,
      ciudad: customer.city,
    },
  });
});

account.get("/orders", customerAuth, async (c) => {
  const session = c.get("customerSession");
  const customer = await getAccountCustomerById(c.env, session.customerId);
  if (!customer) return c.json({ error: "cuenta_no_encontrada" }, 404);

  const now = new Date();
  const [token, pedidos] = await Promise.all([
    signSessionToken(c.env, customer.id, customer.session_version, now),
    listCustomerOrders(c.env, customer.id),
  ]);

  return c.json({ token, pedidos });
});

// El detalle (productos, dirección, desglose) es más pesado que la fila de la
// lista, así que vive en su propia ruta y no en `/orders`.
account.get("/orders/:id", customerAuth, async (c) => {
  const session = c.get("customerSession");
  const customer = await getAccountCustomerById(c.env, session.customerId);
  if (!customer) return c.json({ error: "cuenta_no_encontrada" }, 404);

  const now = new Date();
  const [token, pedido] = await Promise.all([
    signSessionToken(c.env, customer.id, customer.session_version, now),
    getCustomerOrderDetail(c.env, customer.id, c.req.param("id")),
  ]);

  if (!pedido) return c.json({ error: "pedido_no_encontrado" }, 404);

  return c.json({ token, pedido });
});
