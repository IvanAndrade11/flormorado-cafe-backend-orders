import { Hono, type Context } from "hono";

import { customerAuth, type AccountSession } from "@/middleware/customerAuth";
import { clientIp, tooManyRequests, withinLimit } from "@/middleware/rateLimit";
import {
  emailChangeRequestSchema,
  emailChangeVerifySchema,
  loginRequestSchema,
  verifyRequestSchema,
} from "@/schemas/account";
import {
  confirmLoginCode,
  discardLoginCode,
  reserveLoginCode,
  signSessionToken,
  verifyLoginCode,
  type CodeQuota,
  type CodeTarget,
  type DailyLimit,
  type VerifyCodeFailure,
} from "@/services/accountAuth";
import {
  changeAccountEmail,
  emailTakenByAnotherAccount,
  findOrCreateAccount,
  getAccountOrderDetail,
  getAccountProfile,
  listAccountOrders,
} from "@/services/accounts";
import { sendEmail } from "@/services/resend";
import { verifyTurnstile } from "@/services/turnstile";
import {
  emailChangedHtml,
  emailChangedSubject,
} from "@/templates/accountEmailChanged";
import {
  verificationCodeHtml,
  verificationCodeSubject,
} from "@/templates/accountVerificationCode";
import type { Env } from "@/types/env";

type AccountEnv = {
  Bindings: Env;
  Variables: { accountSession: AccountSession };
};

export const account = new Hono<AccountEnv>();

const invalidBody = (issues: { path: PropertyKey[]; message: string }[]) => ({
  error: "datos_invalidos",
  campos: issues.map((i) => ({ campo: i.path.join("."), mensaje: i.message })),
});

type SendCodeResult =
  | { kind: "enviado"; quota: CodeQuota }
  | { kind: "limite_diario"; limit: DailyLimit }
  | { kind: "no_se_pudo_enviar" };

const sendCode = async (
  env: Env,
  target: CodeTarget,
  email: string,
  now: Date,
): Promise<SendCodeResult> => {
  const reserved = await reserveLoginCode(env, target, email, now);
  if (!reserved.ok) {
    return {
      kind: "limite_diario",
      limit: { scope: reserved.scope, availableAt: reserved.availableAt },
    };
  }

  const sent = await sendEmail({
    apiKey: env.RESEND_API_KEY,
    from: env.ORDERS_EMAIL_FROM,
    to: email,
    subject: verificationCodeSubject(target.purpose),
    html: verificationCodeHtml(reserved.code, target.purpose),
  });
  if (!sent.ok) {
    await discardLoginCode(env, reserved.id);
    return { kind: "no_se_pudo_enviar" };
  }

  const quota = await confirmLoginCode(env, target, reserved.id, email, now);
  return { kind: "enviado", quota };
};

const dailyLimitBody = (limit: DailyLimit) => ({
  error: "limite_diario",
  alcance: limit.scope,
  disponibleDesde: limit.availableAt,
});

// El frontend apaga «Pedir otro código» con `codigosRestantes` en 0, y con el
// tope ya alcanzado sabe desde cuándo podrá pedir otro (FMC-0056).
const sentCodeBody = ({ remaining, limit }: CodeQuota) => ({
  enviado: true,
  codigosRestantes: remaining,
  ...(limit
    ? { alcance: limit.scope, disponibleDesde: limit.availableAt }
    : {}),
});

const sendCodeResponse = (c: Context, result: SendCodeResult) => {
  if (result.kind === "limite_diario") {
    return c.json(dailyLimitBody(result.limit), 429);
  }
  if (result.kind === "no_se_pudo_enviar") {
    return c.json({ error: "no_se_pudo_enviar" }, 502);
  }
  return c.json(sentCodeBody(result.quota));
};

const codeFailureStatus = (failure: VerifyCodeFailure["code"]) =>
  failure === "intentos_agotados"
    ? 429
    : failure === "codigo_incorrecto"
      ? 401
      : 410;

// `intentosRestantes` le deja al frontend apagar «Entrar» con el último fallo,
// sin esperar a que un sexto intento le responda `intentos_agotados`.
const codeFailureBody = (failure: VerifyCodeFailure) =>
  failure.code === "codigo_incorrecto"
    ? { error: failure.code, intentosRestantes: failure.remaining }
    : { error: failure.code };

// Cualquier correo recibe su código y nunca se responde 404: la cuenta se crea
// al verificar, así que el registro ya no pide celular y desde fuera no se
// puede saber si un correo tiene cuenta (FMC-0053).
const requestLoginCode = async (c: Context<AccountEnv>) => {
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

  const result = await sendCode(
    c.env,
    { purpose: "ingreso", email },
    email,
    new Date(),
  );
  return sendCodeResponse(c, result);
};

account.post("/login", requestLoginCode);
// Alias para la tienda anterior, que primero pedía el celular: el celular ya
// no identifica a nadie y Zod lo descarta.
account.post("/register", requestLoginCode);

account.post("/verify", async (c) => {
  const body = await c.req.json().catch(() => null);
  if (body === null) return c.json({ error: "json_invalido" }, 400);

  const parsed = verifyRequestSchema.safeParse(body);
  if (!parsed.success) return c.json(invalidBody(parsed.error.issues), 400);

  const { email, code } = parsed.data;
  const now = new Date();
  const result = await verifyLoginCode(
    c.env,
    { purpose: "ingreso", email },
    code,
    now,
  );

  if ("code" in result) {
    return c.json(codeFailureBody(result), codeFailureStatus(result.code));
  }

  const found = await findOrCreateAccount(c.env, result.email, now);
  const token = await signSessionToken(
    c.env,
    found.id,
    found.session_version,
    now,
  );

  return c.json({ token });
});

// Cada petición autenticada devuelve un token nuevo (ventana deslizante de 14
// días): un cliente activo nunca se desconecta solo.
account.get("/me", customerAuth, async (c) => {
  const { account: current } = c.get("accountSession");

  const now = new Date();
  const [token, perfil] = await Promise.all([
    signSessionToken(c.env, current.id, current.session_version, now),
    getAccountProfile(c.env, current.id),
  ]);

  return c.json({ token, cliente: { correo: current.email, ...perfil } });
});

const MAX_ORDERS_PAGE = 50;

// Pagina solo si se lo piden: la tienda anterior no manda `limit` ni tiene cómo
// pedir el resto, y con un tope por defecto perdería de vista los pedidos viejos.
account.get("/orders", customerAuth, async (c) => {
  const { account: current } = c.get("accountSession");
  const requested = parseInt(c.req.query("limit") ?? "", 10);
  const limit = requested > 0 ? Math.min(requested, MAX_ORDERS_PAGE) : null;
  const offset = Math.max(parseInt(c.req.query("offset") ?? "", 10) || 0, 0);

  const now = new Date();
  const [token, { orders, total }] = await Promise.all([
    signSessionToken(c.env, current.id, current.session_version, now),
    listAccountOrders(c.env, current.id, { limit, offset }),
  ]);

  return c.json({ token, pedidos: orders, total });
});

// El detalle (productos, dirección, desglose) es más pesado que la fila de la
// lista, así que vive en su propia ruta y no en `/orders`.
account.get("/orders/:id", customerAuth, async (c) => {
  const { account: current } = c.get("accountSession");

  const now = new Date();
  const [token, pedido] = await Promise.all([
    signSessionToken(c.env, current.id, current.session_version, now),
    getAccountOrderDetail(c.env, current.id, c.req.param("id"), now),
  ]);

  if (!pedido) return c.json({ error: "pedido_no_encontrado" }, 404);

  return c.json({ token, pedido });
});

// Primer paso del cambio de correo: el código va al correo nuevo, que es lo
// que hay que probar. No se dice aquí si ese correo ya es de otra cuenta, por
// la misma razón que `/login`; eso lo sabe solo quien recibe el código.
account.post("/email", customerAuth, async (c) => {
  const body = await c.req.json().catch(() => null);
  if (body === null) return c.json({ error: "json_invalido" }, 400);

  const parsed = emailChangeRequestSchema.safeParse(body);
  if (!parsed.success) return c.json(invalidBody(parsed.error.issues), 400);

  const { account: current } = c.get("accountSession");
  const { email } = parsed.data;
  if (email === current.email) return c.json({ error: "mismo_correo" }, 400);

  const human = await verifyTurnstile(c.env, {
    token: c.req.header("X-Turnstile-Token"),
    ip: clientIp(c),
    idempotencyKey: `email-change:${current.id}:${email}`,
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

  const result = await sendCode(
    c.env,
    { purpose: "cambio_correo", accountId: current.id },
    email,
    new Date(),
  );
  return sendCodeResponse(c, result);
});

account.post("/email/verify", customerAuth, async (c) => {
  const body = await c.req.json().catch(() => null);
  if (body === null) return c.json({ error: "json_invalido" }, 400);

  const parsed = emailChangeVerifySchema.safeParse(body);
  if (!parsed.success) return c.json(invalidBody(parsed.error.issues), 400);

  const { account: current } = c.get("accountSession");
  const now = new Date();
  const result = await verifyLoginCode(
    c.env,
    { purpose: "cambio_correo", accountId: current.id },
    parsed.data.code,
    now,
  );

  if ("code" in result) {
    return c.json(codeFailureBody(result), codeFailureStatus(result.code));
  }

  if (await emailTakenByAnotherAccount(c.env, result.email, current.id)) {
    return c.json({ error: "correo_en_uso" }, 409);
  }

  const changed = await changeAccountEmail(c.env, current, result.email, now);
  if (changed.code === "correo_en_uso") {
    return c.json({ error: "correo_en_uso" }, 409);
  }

  // Al correo anterior, en segundo plano: el cambio ya quedó hecho, y si no lo
  // pidió su dueño este aviso es lo que le cuenta que alguien entró.
  c.executionCtx.waitUntil(
    sendEmail({
      apiKey: c.env.RESEND_API_KEY,
      from: c.env.ORDERS_EMAIL_FROM,
      to: current.email,
      subject: emailChangedSubject(),
      html: emailChangedHtml(changed.account.email),
    }).then((sent) => {
      if (!sent.ok) {
        console.error("aviso_cambio_correo_fallido", { error: sent.error });
      }
    }),
  );

  // La sesión que hizo el cambio sigue abierta con un token nuevo; las demás
  // quedaron cerradas al subir `session_version`.
  const token = await signSessionToken(
    c.env,
    changed.account.id,
    changed.account.session_version,
    now,
  );

  return c.json({ token, correo: changed.account.email });
});
