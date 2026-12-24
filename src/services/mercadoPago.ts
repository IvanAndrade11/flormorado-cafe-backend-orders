import { safeEqual, toHex } from "@/utils/security";

const API = "https://api.mercadopago.com";

// Un pedido no puede quedarse esperando a la pasarela: pasado este tiempo se
// responde sin enlace de pago y el comprador lo pide otra vez desde la tienda.
const TIMEOUT_MS = 8000;

export type MpResult<T> =
  { ok: true; data: T } | { ok: false; error: string; status?: number };

/**
 * Un pago dentro de una orden. Los montos llegan como texto decimal y los
 * estados se dejan como texto: si Mercado Pago suma uno, no debe romper la
 * lectura.
 */
export interface MpOrderPayment {
  id: string;
  /**
   * El número de operación (el `id` del mismo pago en la API de pagos) si son
   * solo dígitos. Con PSE puede venir otro código, que allá no existe.
   */
  reference_id?: string;
  status: string;
  status_detail?: string;
  amount?: string;
  paid_amount?: string;
  refunded_amount?: string;
  payment_method?: { id?: string; type?: string };
}

/**
 * Orden de Checkout Pro (Orders API). `status` es el de la orden completa:
 * `created`, `action_required`, `processing`, `processed`, `failed`,
 * `canceled`, `expired` o `refunded`; cada pago lleva el suyo.
 */
export interface MpOrder {
  id: string;
  status: string;
  status_detail?: string;
  external_reference?: string;
  total_amount: string;
  total_paid_amount?: string;
  currency?: string;
  checkout_url?: string;
  // Cuándo cambió la orden por última vez en Mercado Pago. Sirve para no
  // aplicar una respuesta más vieja que lo guardado, pero no identifica una
  // versión: dos respuestas con la misma fecha pueden traer datos distintos.
  last_updated_date?: string;
  transactions?: { payments?: MpOrderPayment[] };
}

/**
 * Un pago visto por la API de pagos, con sus nombres y no los de Orders. Los
 * montos llegan como número y `transaction_amount_refunded` es el acumulado
 * reembolsado.
 */
export interface MpPayment {
  id: number;
  status: string;
  status_detail?: string | null;
  external_reference?: string | null;
  currency_id?: string | null;
  transaction_amount?: number;
  transaction_amount_refunded?: number;
  date_last_updated?: string | null;
  payment_type_id?: string | null;
  payment_method_id?: string | null;
}

export interface MpOrderRequest {
  type: "online";
  processing_mode: "manual";
  // El único valor que documenta Mercado Pago para Checkout Pro.
  capture_mode: "automatic_async";
  external_reference: string;
  description: string;
  total_amount: string;
  // Duración ISO 8601 (`PT23H59M`): Mercado Pago cierra la orden pasado ese
  // tiempo.
  expiration_time: string;
  payer: { email: string; first_name: string; last_name: string };
  items: {
    external_code: string;
    title: string;
    quantity: number;
    unit_price: string;
  }[];
  config: {
    statement_descriptor: string;
    payment_method: { not_allowed_types: string[] };
    online?: {
      success_url: string;
      failure_url: string;
      pending_url: string;
      auto_return: "approved";
    };
  };
}

/**
 * Llama a la API de Mercado Pago. Nunca lanza, igual que `sendEmail`: el
 * pedido ya está guardado cuando se llama, y una caída de la pasarela no
 * puede convertirse en un error que el cliente vea como pedido perdido.
 */
const request = async <T>(
  token: string,
  method: "GET" | "POST" | "PUT",
  path: string,
  options: { body?: unknown; idempotencyKey?: string } = {},
): Promise<MpResult<T>> => {
  try {
    const response = await fetch(`${API}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(options.body === undefined
          ? {}
          : { "Content-Type": "application/json" }),
        ...(options.idempotencyKey
          ? { "X-Idempotency-Key": options.idempotencyKey }
          : {}),
      },
      body:
        options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });

    if (!response.ok) {
      // Solo el mensaje: el cuerpo de un error puede repetir datos del pedido.
      const detail = (await response.json().catch(() => null)) as {
        message?: string;
      } | null;
      return {
        ok: false,
        status: response.status,
        error:
          `mercado_pago ${response.status}: ${detail?.message ?? response.statusText}`.slice(
            0,
            200,
          ),
      };
    }

    return { ok: true, data: (await response.json()) as T };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "fallo de red",
    };
  }
};

/**
 * Crea la orden de Checkout Pro. Con la misma `idempotencyKey`, Mercado Pago
 * devuelve la orden que ya creó en vez de abrir otra: dos solicitudes
 * simultáneas del mismo pedido terminan en la misma orden.
 */
export const createOrder = (
  token: string,
  body: MpOrderRequest,
  idempotencyKey: string,
) => request<MpOrder>(token, "POST", "/v1/orders", { body, idempotencyKey });

export const getOrder = (token: string, id: string) =>
  request<MpOrder>(token, "GET", `/v1/orders/${encodeURIComponent(id)}`);

/** Cierra una orden que aún acepta pagos: su enlace deja de cobrar. */
export const cancelOrder = (token: string, id: string) =>
  request<MpOrder>(
    token,
    "POST",
    `/v1/orders/${encodeURIComponent(id)}/cancel`,
    { idempotencyKey: `cerrar-${id}` },
  );

export const getPayment = (token: string, id: string) =>
  request<MpPayment>(token, "GET", `/v1/payments/${encodeURIComponent(id)}`);

// Muy por encima de los intentos que hace un comprador en un pedido.
const SEARCH_LIMIT = 50;

/**
 * Todos los pagos de un pedido, buscados por su número, aparezcan o no en la
 * orden. Una lista incompleta es un error y no una respuesta: con ella se
 * podría dar por no pagado un pedido que sí se pagó.
 */
export const searchPayments = async (
  token: string,
  reference: string,
): Promise<MpResult<MpPayment[]>> => {
  const query = new URLSearchParams({
    external_reference: reference,
    sort: "date_created",
    criteria: "desc",
    limit: String(SEARCH_LIMIT),
  });
  const result = await request<{
    results?: MpPayment[];
    paging?: { total?: number };
  }>(token, "GET", `/v1/payments/search?${query}`);
  if (!result.ok) return result;

  const { results, paging } = result.data;
  if (!Array.isArray(results) || (paging?.total ?? 0) > results.length) {
    return { ok: false, error: "búsqueda de pagos incompleta" };
  }
  return {
    ok: true,
    data: results.filter((payment) => payment.external_reference === reference),
  };
};

// --- Suscripciones -------------------------------------------------------------

/**
 * La autorización de cobro mensual de una suscripción (`preapproval`). `status`
 * es `pending`, `authorized`, `paused` o `cancelled`.
 */
export interface MpPreapproval {
  id: string;
  status: string;
  external_reference?: string | null;
  init_point?: string | null;
  next_payment_date?: string | null;
  last_modified?: string | null;
}

export interface MpPreapprovalRequest {
  reason: string;
  external_reference: string;
  payer_email: string;
  back_url: string;
  // Sin tarjeta todavía: el cliente la escribe en la página de Mercado Pago.
  status: "pending";
  auto_recurring: {
    frequency: 1;
    frequency_type: "months";
    transaction_amount: number;
    currency_id: "COP";
  };
}

/**
 * Un cobro mensual (`authorized_payment`). Su `status` dice cómo va el cobro y el
 * de `payment`, si el dinero entró: un cobro que se reintenta trae cada vez el
 * último pago.
 */
export interface MpCharge {
  id: number | string;
  preapproval_id: string;
  status: string;
  transaction_amount?: string | number;
  currency_id?: string | null;
  debit_date?: string | null;
  last_modified?: string | null;
  retry_attempt?: number | null;
  payment?: {
    id?: number | string | null;
    status?: string | null;
    status_detail?: string | null;
  } | null;
}

export const createPreapproval = (
  token: string,
  body: MpPreapprovalRequest,
  idempotencyKey: string,
) =>
  request<MpPreapproval>(token, "POST", "/preapproval", {
    body,
    idempotencyKey,
  });

export const getPreapproval = (token: string, id: string) =>
  request<MpPreapproval>(
    token,
    "GET",
    `/preapproval/${encodeURIComponent(id)}`,
  );

/** Pausa, reanuda o cancela el cobro mensual. Cancelar no se puede deshacer. */
export const setPreapprovalStatus = (
  token: string,
  id: string,
  status: "authorized" | "paused" | "cancelled",
) =>
  request<MpPreapproval>(
    token,
    "PUT",
    `/preapproval/${encodeURIComponent(id)}`,
    { body: { status } },
  );

export const getCharge = (token: string, id: string) =>
  request<MpCharge>(
    token,
    "GET",
    `/authorized_payments/${encodeURIComponent(id)}`,
  );

// El máximo que admite Mercado Pago en esta búsqueda.
const CHARGES_PAGE = 15;

/**
 * Una parte de los cobros de una suscripción, desde `offset`. `received` cuenta lo
 * que vino en la respuesta y `total`, cuántos cobros hay.
 */
export const searchCharges = async (
  token: string,
  preapprovalId: string,
  offset: number,
): Promise<
  MpResult<{ charges: MpCharge[]; received: number; total: number }>
> => {
  const query = new URLSearchParams({
    preapproval_id: preapprovalId,
    offset: String(offset),
    limit: String(CHARGES_PAGE),
  });
  const result = await request<{
    results?: MpCharge[];
    paging?: { total?: number };
  }>(token, "GET", `/authorized_payments/search?${query}`);
  if (!result.ok) return result;

  const { results, paging } = result.data;
  if (!Array.isArray(results)) {
    return { ok: false, error: "búsqueda de cobros incompleta" };
  }
  return {
    ok: true,
    data: {
      // Un cobro de otra suscripción nunca crea un pedido en esta.
      charges: results.filter(
        (charge) => charge.preapproval_id === preapprovalId,
      ),
      received: results.length,
      total: paging?.total ?? offset + results.length,
    },
  };
};

const encoder = new TextEncoder();

export interface WebhookSignature {
  secret: string;
  /** Encabezado `x-signature`: `ts=…,v1=…`. */
  signature: string | undefined;
  /** Encabezado `x-request-id`. */
  requestId: string | undefined;
  /** `data.id` de la URL del aviso, no del cuerpo. */
  dataId: string | undefined;
}

/**
 * Comprueba que un aviso lo firmó Mercado Pago con la clave secreta de la
 * aplicación. La plantilla es la que publica Mercado Pago:
 * `id:<data.id>;request-id:<x-request-id>;ts:<ts>;`, con el id en minúsculas
 * (los de las órdenes son alfanuméricos), y un valor que no llegó se quita con
 * su etiqueta. El resultado es un HMAC-SHA256 en hexadecimal.
 *
 * No se rechaza un `ts` viejo: repetir un aviso legítimo solo vuelve a
 * consultar la orden, y esa consulta es idempotente.
 */
export const verifyWebhookSignature = async ({
  secret,
  signature,
  requestId,
  dataId,
}: WebhookSignature): Promise<boolean> => {
  if (!signature) return false;

  const parts = new Map(
    signature.split(",").map((part) => {
      const index = part.indexOf("=");
      return [part.slice(0, index).trim(), part.slice(index + 1).trim()];
    }),
  );
  const ts = parts.get("ts");
  const v1 = parts.get("v1");
  if (!ts || !v1) return false;

  const manifest = [
    dataId ? `id:${dataId.toLowerCase()};` : "",
    requestId ? `request-id:${requestId};` : "",
    `ts:${ts};`,
  ].join("");

  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const digest = await crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode(manifest),
  );

  return safeEqual(toHex(new Uint8Array(digest)), v1.toLowerCase());
};
