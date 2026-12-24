import type { Env } from "@/types/env";

/**
 * Presupuesto del cron de pagos (`FMC-0049`). En el plan gratuito una
 * invocación admite 50 consultas a D1 (un lote cuenta como una) y 50
 * peticiones externas, entre Mercado Pago **y Resend**. Medir no basta: el
 * contador avisaría tarde. Por eso:
 *
 *   · cada unidad de trabajo arranca solo si cabe entera bajo el umbral
 *     preventivo (40), con lo consumido, su costo estimado y las reservas de
 *     los pasos que faltan;
 *   · el costo estimado de cada tipo de operación es el mayor entre un valor
 *     conservador y el máximo observado en los últimos 7 días, y sube en la
 *     misma ejecución si una unidad cuesta más;
 *   · el margen entre 40 y 50 absorbe una estimación que falle, y pasar de 40
 *     abre una alerta (`cron_sobre_umbral`).
 */
export const D1_PREVENTIVE = 40;
export const D1_LIMIT = 50;
export const HTTP_PREVENTIVE = 40;
export const HTTP_LIMIT = 50;

/**
 * Peticiones a Mercado Pago por ejecución; el resto del cupo externo es de
 * Resend. Cada pedido gasta dos (la orden y la búsqueda de sus pagos) y aparta
 * una más por si hay que cerrar la orden, que casi nunca se usa: alcanza para 12
 * pedidos, o para 8 si hubiera que cerrarlas todas.
 */
export const MAX_MP_REQUESTS = 25;

export interface Cost {
  d1: number;
  mercado_pago: number;
  resend: number;
}

export const NO_COST: Cost = { d1: 0, mercado_pago: 0, resend: 0 };

const addCost = (a: Cost, b: Cost): Cost => ({
  d1: a.d1 + b.d1,
  mercado_pago: a.mercado_pago + b.mercado_pago,
  resend: a.resend + b.resend,
});

const maxCost = (a: Cost, b: Cost): Cost => ({
  d1: Math.max(a.d1, b.d1),
  mercado_pago: Math.max(a.mercado_pago, b.mercado_pago),
  resend: Math.max(a.resend, b.resend),
});

export const scaleCost = (cost: Cost, times: number): Cost => ({
  d1: cost.d1 * times,
  mercado_pago: cost.mercado_pago * times,
  resend: cost.resend * times,
});

export const sumCosts = (...costs: Cost[]) => costs.reduce(addCost, NO_COST);

/** Lo que de verdad consumió una ejecución, contado en cada llamada. */
export class CronMeter {
  d1Queries = 0;
  d1Statements = 0;
  mercadoPago = 0;
  resend = 0;

  used(): Cost {
    return {
      d1: this.d1Queries,
      mercado_pago: this.mercadoPago,
      resend: this.resend,
    };
  }

  http(target: "mercado_pago" | "resend") {
    if (target === "mercado_pago") this.mercadoPago++;
    else this.resend++;
  }
}

const meters = new WeakMap<object, CronMeter>();

/** El contador de esta ejecución, si `env` es el del cron; fuera de él, nada. */
export const meterOf = (env: Env): CronMeter | undefined => meters.get(env);

/**
 * Un `env` igual al del Worker cuya base de datos cuenta cada llamada: las del
 * cron, las del outbox y las de las alertas, sin que cada una tenga que
 * acordarse. Las peticiones externas las cuenta quien llama con `meterOf`,
 * porque `fetch` es global y lo comparten otras peticiones del mismo isolate.
 */
export const meteredEnv = (env: Env, meter: CronMeter): Env => {
  const originals = new WeakMap<object, D1PreparedStatement>();

  const wrapStatement = (real: D1PreparedStatement): D1PreparedStatement => {
    const proxy = new Proxy(real, {
      get(target, property) {
        if (property === "bind") {
          return (...values: unknown[]) =>
            wrapStatement(target.bind(...values));
        }
        if (
          property === "first" ||
          property === "run" ||
          property === "all" ||
          property === "raw"
        ) {
          return (...args: unknown[]) => {
            meter.d1Queries++;
            meter.d1Statements++;
            return (
              target[property] as (...rest: unknown[]) => Promise<unknown>
            ).apply(target, args);
          };
        }
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    originals.set(proxy, real);
    return proxy;
  };

  const db = new Proxy(env.DB, {
    get(target, property) {
      if (property === "prepare") {
        return (query: string) => wrapStatement(target.prepare(query));
      }
      if (property === "batch") {
        return (statements: D1PreparedStatement[]) => {
          meter.d1Queries++;
          meter.d1Statements += statements.length;
          return target.batch(
            statements.map(
              (statement) => originals.get(statement) ?? statement,
            ),
          );
        };
      }
      if (property === "exec") {
        return (query: string) => {
          meter.d1Queries++;
          meter.d1Statements++;
          return target.exec(query);
        };
      }
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  const wrapped: Env = { ...env, DB: db };
  meters.set(wrapped, meter);
  return wrapped;
};

/** Tipos de operación del cron, cada uno con su costo estimado. */
export type Operation =
  | "conciliar"
  | "cancelar"
  | "cerrar_orden"
  | "cerrar_sin_orden"
  | "suscripcion"
  | "recordatorios"
  | "correo"
  | "alertas"
  | "cierre_ejecucion";

// Valores conservadores para la primera ejecución y para cuando no hay datos
// de los últimos 7 días: lo que cuesta cada operación según el código, más
// una consulta de margen.
//   · conciliar: leer pagos y movimientos, y el lote que aplica la orden; en
//     Mercado Pago, la orden y la búsqueda de sus pagos.
//   · cancelar: leer el pedido con su dinero, y el lote que lo cancela.
//   · cerrar_orden: cerrar en Mercado Pago la orden que ya no debe cobrar.
//   · suscripcion: leer sus cobros, guardar los que cambiaron, aplicar su estado
//     y crear a lo más un pedido (su número, su lote y la próxima revisión); en
//     Mercado Pago, la autorización, sus cobros, y el pago o el cierre.
//   · correo: renderizar desde la base y el envío a Resend (el reclamo y el
//     lote final del outbox se reservan aparte, en `OUTBOX_FIXED_D1`).
//   · alertas: leer con qué evaluarlas y anotar el resultado. Su correo, si
//     una es crítica, usa los que el outbox tiene siempre apartados.
//   · cierre_ejecucion: lo pendiente al terminar y el registro de la ejecución.
export const DEFAULT_COSTS: Record<Operation, Cost> = {
  conciliar: { d1: 3, mercado_pago: 2, resend: 0 },
  cancelar: { d1: 3, mercado_pago: 0, resend: 0 },
  cerrar_orden: { d1: 0, mercado_pago: 1, resend: 0 },
  cerrar_sin_orden: { d1: 3, mercado_pago: 0, resend: 0 },
  suscripcion: { d1: 6, mercado_pago: 3, resend: 0 },
  recordatorios: { d1: 2, mercado_pago: 0, resend: 0 },
  correo: { d1: 2, mercado_pago: 0, resend: 1 },
  alertas: { d1: 3, mercado_pago: 0, resend: 0 },
  cierre_ejecucion: { d1: 3, mercado_pago: 0, resend: 0 },
};

/** Consultas fijas del outbox por ejecución: reclamar filas y anotar el resultado. */
export const OUTBOX_FIXED_D1 = 2;

/** Correos que el outbox puede enviar siempre, por más ocupado que esté el cron. */
export const OUTBOX_MIN_EMAILS = 3;

export type Deferral =
  "tope_registros" | "tope_mp" | "presupuesto_d1" | "presupuesto_http";

export class CronBudget {
  readonly estimates: Record<Operation, Cost>;
  readonly observed: Partial<Record<Operation, Cost>> = {};

  constructor(
    readonly meter: CronMeter,
    estimates: Partial<Record<Operation, Cost>> = {},
  ) {
    this.estimates = { ...DEFAULT_COSTS };
    for (const [operation, cost] of Object.entries(estimates) as [
      Operation,
      Cost,
    ][]) {
      if (operation in DEFAULT_COSTS) {
        this.estimates[operation] = maxCost(DEFAULT_COSTS[operation], cost);
      }
    }
  }

  /**
   * Si una unidad que cuesta `cost` cabe entera, dejando `reserve` para lo que
   * falta. Devuelve por qué no, si no cabe.
   */
  fits(cost: Cost, reserve: Cost = NO_COST): Deferral | null {
    const used = this.meter.used();
    if (
      used.mercado_pago + cost.mercado_pago + reserve.mercado_pago >
      MAX_MP_REQUESTS
    ) {
      return "tope_mp";
    }
    if (used.d1 + cost.d1 + reserve.d1 > D1_PREVENTIVE) return "presupuesto_d1";
    const http = (value: Cost) => value.mercado_pago + value.resend;
    if (http(used) + http(cost) + http(reserve) > HTTP_PREVENTIVE) {
      return "presupuesto_http";
    }
    return null;
  }

  /**
   * Para los pasos que ya tenían su reserva (recordatorios, outbox y cierre):
   * corren aunque lo anterior haya costado más de lo estimado, mientras no se
   * llegue al límite duro.
   */
  fitsLimit(cost: Cost, reserve: Cost = NO_COST): boolean {
    const used = this.meter.used();
    const http = (value: Cost) => value.mercado_pago + value.resend;
    return (
      used.d1 + cost.d1 + reserve.d1 < D1_LIMIT &&
      http(used) + http(cost) + http(reserve) < HTTP_LIMIT
    );
  }

  /** Corre una operación y anota lo que costó de verdad. */
  async run<T>(operation: Operation, work: () => Promise<T>): Promise<T> {
    const before = this.meter.used();
    try {
      return await work();
    } finally {
      const after = this.meter.used();
      this.record(operation, {
        d1: after.d1 - before.d1,
        mercado_pago: after.mercado_pago - before.mercado_pago,
        resend: after.resend - before.resend,
      });
    }
  }

  record(operation: Operation, cost: Cost) {
    this.observed[operation] = maxCost(
      this.observed[operation] ?? NO_COST,
      cost,
    );
    this.estimates[operation] = maxCost(this.estimates[operation], cost);
  }
}

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

/** El costo máximo de cada operación en los últimos 7 días, de `cron_runs`. */
export const loadObservedCosts = async (
  env: Env,
  now: Date,
): Promise<Partial<Record<Operation, Cost>>> => {
  const { results } = await env.DB.prepare(
    `SELECT j.key AS operation,
            MAX(json_extract(j.value, '$.d1')) AS d1,
            MAX(json_extract(j.value, '$.mercado_pago')) AS mercado_pago,
            MAX(json_extract(j.value, '$.resend')) AS resend
       FROM cron_runs, json_each(cron_runs.costs) AS j
      WHERE cron_runs.started_at >= ?1
      GROUP BY j.key`,
  )
    .bind(new Date(now.getTime() - SEVEN_DAYS_MS).toISOString())
    .all<{
      operation: string;
      d1: number | null;
      mercado_pago: number | null;
      resend: number | null;
    }>();

  const costs: Partial<Record<Operation, Cost>> = {};
  for (const row of results) {
    if (row.operation in DEFAULT_COSTS) {
      costs[row.operation as Operation] = {
        d1: row.d1 ?? 0,
        mercado_pago: row.mercado_pago ?? 0,
        resend: row.resend ?? 0,
      };
    }
  }
  return costs;
};
