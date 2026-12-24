// Alertas de pagos (`migrations/0014`, tabla `alerts`). De **condición**: las
// abre y las cierra el cron, según lo que encuentra guardado. De **evento**: algo
// que pasó y no se deshace solo, así que las cierra una persona con una nota.

export const ALERT_KINDS = {
  // El dinero de un pedido.
  pago_sin_reflejar: { severity: "critica", class: "condicion" },
  pago_sin_orden: { severity: "critica", class: "evento" },
  cambio_en_pedido_cerrado: { severity: "aviso", class: "evento" },
  incidencia_mp: { severity: "aviso", class: "condicion" },
  pedido_sin_conciliar: { severity: "aviso", class: "condicion" },
  reembolso_excedido: { severity: "aviso", class: "condicion" },
  reembolso_sin_confirmar: { severity: "aviso", class: "condicion" },
  // Una suscripción (`FMC-0049`, entrega 2).
  cobro_suscripcion: { severity: "critica", class: "evento" },
  cobro_sin_pedido: { severity: "critica", class: "condicion" },
  suscripcion_sin_conciliar: { severity: "aviso", class: "condicion" },
  // El cron de pagos.
  cron_detenido: { severity: "critica", class: "condicion" },
  cron_acumulacion: { severity: "aviso", class: "condicion" },
  cron_atraso_creciente: { severity: "aviso", class: "condicion" },
  cron_errores_mp: { severity: "aviso", class: "condicion" },
  cron_sobre_umbral: { severity: "aviso", class: "condicion" },
} as const satisfies Record<
  string,
  { severity: AlertSeverity; class: AlertClass }
>;

export type AlertSeverity = "aviso" | "critica";
export type AlertClass = "condicion" | "evento";
export type AlertKind = keyof typeof ALERT_KINDS;

/** Incidencias que, en un pedido cerrado, no pueden esperar a que abran el panel. */
export const CRITICAL_ANOMALIES: readonly string[] = ["pago_aplicado_cambio"];
