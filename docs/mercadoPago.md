# Mercado Pago (`FMC-0049`)

Pago con tarjeta (crédito, débito o prepago), PSE o Transferencia con Bancolombia
en las compras sueltas, con **Checkout Pro vía Orders API**. Se suma a contraentrega y BRE-B; no los reemplaza. La
segunda entrega del ticket es la [suscripción mensual](#suscripción-mensual), con cobro
automático.

## Por qué Orders y no Preferences

Mercado Pago ofrece Checkout Pro de dos formas. Su referencia marca la de
**Preferences** como «Legacy»: sigue soportada, pero las funciones nuevas solo
llegan a **Orders**, y para una integración nueva recomienda Orders. Se eligió
Orders el 2026-12-17, antes de mezclar nada, porque además resuelve en el origen
tres riesgos de este flujo:

- **Una sola orden por pedido.** La creación acepta `X-Idempotency-Key`: con la
  misma llave, Mercado Pago devuelve la orden que ya creó.
- **Vencimiento y estado del pago, por separado.** La orden tiene su propio
  vencimiento (`expiration_time`) y un estado distinto del de sus pagos, así que
  un PSE en curso no se confunde con un enlace vencido.
- **Reembolsos con estado** (`refunded`, `partially_refunded`), visibles al
  consultar la orden.

La versión con Preferences quedó como parche aparte, por si el sandbox mostrara
que Orders no sirve en Colombia.

## Cómo funciona

1. La tienda manda el pedido a `POST /orders` con `payment.method: "mercado_pago"`.
   El backend lo valida y lo cotiza como cualquier otro, lo guarda en `nuevo` con
   `email_status = 'espera_pago'` y abre su **orden** de Mercado Pago:
   - un solo ítem por el total, envío incluido;
   - `external_reference` = número de pedido;
   - sin efectivo ni cajero (`ticket`, `atm`), porque un pago que tarda días no
     cabe en la ventana del pedido;
   - vence a las 24 horas de creado el pedido (`expiration_time`, como duración);
   - `X-Idempotency-Key` sacada del número de pedido.
2. Responde `201` con `pagoUrl` (el `checkout_url`) y la tienda lleva al comprador a
   pagar allá. Los datos de la tarjeta o del banco se escriben en la página de
   Mercado Pago y nunca pasan por este servicio. Si Mercado Pago no respondió, `pagoUrl` viene `null`: el
   pedido ya está guardado y la tienda pide el enlace otra vez a
   `GET /orders/:id/pago`.
3. El pago se confirma por **cualquiera de tres vías**, y las tres hacen lo mismo:
   le piden a la API la orden **y los pagos del pedido**, y nunca le creen al aviso
   (ver «La orden y sus pagos»).
   - **Webhook** (`POST /webhooks/mercadopago`): avisos de órdenes y de pagos.
     Verifica la firma, responde 200 de inmediato y consulta en segundo plano.
   - **Regreso del comprador** (`GET /orders/:id/pago?llave=…`): la página
     `/checkout/pago` de la tienda la llama al volver de Mercado Pago.
   - **Cron de pagos** (cada 15 minutos, todo el día).
4. Con un pago aprobado —de este pedido, en pesos y por el total exacto— el pedido
   pasa de `nuevo` a `pago_confirmado` con actor `pasarela` (o `cron`), se guarda
   `paid_at` y la confirmación al cliente queda en el **outbox**, que la envía de
   inmediato. Todo eso va en un lote que exige que el pedido siga en `nuevo` y sin
   pagar: si llegan las tres vías a la vez, el estado cambia una vez y el correo
   queda encolado una vez.

Un pedido de Mercado Pago sin pagar **no sale en el resumen** al negocio ni en las
alertas: no hay nada que preparar. Entra al resumen cuando se paga.

### Una sola orden por pedido

Dos solicitudes a la vez (el `POST` y su reintento, dos pestañas, el regreso del
comprador) no pueden abrir dos órdenes:

- La llave de idempotencia sale del número de pedido, así que Mercado Pago
  devuelve la misma orden a todas.
- La orden se guarda solo si el pedido no tenía una (`WHERE mp_order_id IS NULL`).
  La solicitud que llega tarde devuelve el enlace de la que se guardó; el suyo
  nunca sale del Worker y nadie puede pagarlo. Si eso pasa queda en el registro
  como `orden_mp_descartada`.
- Con la orden guardada, el enlace se devuelve sin llamar a Mercado Pago. Nunca se
  abre una segunda, tampoco después de vencida la primera.

### Cierre de la orden

El mismo enlace acepta más de un pago: uno que no llega a la orden la deja en
`created`, y para Mercado Pago nadie ha pagado. Por eso, cuando el pedido se paga o se
cancela, el backend cierra la orden (`POST /v1/orders/{id}/cancel`) y el enlace deja
de cobrar. Un pago ya aprobado no se toca.

- Se decide en cada consulta (`shouldCloseMpOrder`): pedido pagado o cancelado y
  orden que todavía acepta pagos. Si el cierre falla, queda en el registro como
  `orden_mp_no_cerrada` y la consulta siguiente lo reintenta.
- El pedido no depende del cierre: se confirma o se cancela igual. Y si aun así entra
  un segundo pago, se registra como cobro doble o pago tardío.
- Un pago rechazado o en curso **no** cierra la orden: el comprador puede reintentar.

### Vencimiento del enlace y estado del pago

Son dos cosas distintas y se guardan por separado:

- **`mp_expires_at`**: hasta cuándo se puede _empezar_ un pago. Son las 24 horas
  del pedido. No se abre una orden si quedan menos de 30 minutos, porque PSE le da
  20 al comprador en el banco.
- **`mp_status`** y la tabla **`mp_payments`**: el estado real de la orden y de
  cada pago, como lo reporta Mercado Pago.

| Enlace               | Pagos                                    | Qué pasa                                                   |
| -------------------- | ---------------------------------------- | ---------------------------------------------------------- |
| Vigente              | Ninguno o rechazados                     | `nuevo`; la tienda ofrece pagar o reintentar (misma orden) |
| Vigente o vencido    | Uno en curso (PSE en el banco, revisión) | `nuevo`, «pago en proceso»; ni enlace nuevo ni cancelación |
| Cualquiera           | Uno aprobado                             | `pago_confirmado`                                          |
| 26 h desde el pedido | Ninguno, o todos rechazados              | El cron cancela (actor `cron`)                             |
| Cualquiera           | Uno en curso hace más de 48 h            | Aviso al negocio; el pedido no se cancela solo             |
| Pedido ya cancelado  | Uno aprobado tarde                       | Sigue cancelado; reembolso adeudado y aviso al negocio     |

**Nunca se cancela antes de las 26 horas** (24 de enlace y 2 de gracia, para un
pago que empezó justo antes de vencer y tarda en aparecer), aunque Mercado Pago
ya reporte la orden cerrada. Y solo sobre una consulta **confiable**: Mercado Pago
respondió por la orden y por los pagos, la respuesta se aplicó o era idéntica a lo guardado, no hay pago
aprobado ni en curso, y no hay nada que una persona tenga que mirar. La hora
programada nunca decide sola: quien cancela vuelve a comprobar las 26 horas
reales.

## Conciliación

### La orden y sus pagos

Un pago aprobado puede **no aparecer nunca en su orden**: pasó en el sandbox el
2026-12-21 en los dos pedidos pagados ese día. La orden seguía en `created`, y con
solo mirarla el cron habría cancelado un pedido pagado. Por eso cada consulta hace
dos peticiones a la vez y junta las respuestas (`parseSnapshot`,
`src/services/mpOrders.ts`):

- `GET /v1/orders/{id}`: el total, el vencimiento y si la orden sigue abierta;
- `GET /v1/payments/search?external_reference=FM-…`: los pagos del pedido, aparezcan
  o no en la orden, con lo reembolsado acumulado.

| Caso                                                    | Qué se hace                                                                                                                                                                                 |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| El mismo pago viene en las dos                          | Es uno solo, por su número de operación (`reference_id` en la orden, `id` en la búsqueda). Si la orden trae otro código, como en PSE, se emparejan por monto y situación. Manda la búsqueda |
| Pago aprobado que la orden no muestra                   | Confirma el pedido si es por el total exacto y en pesos, y queda en el registro como `pago_mp_fuera_de_la_orden`                                                                            |
| Pago aprobado por otro monto o en otra moneda           | No confirma: incidencia `monto_no_coincide`. Solo se acepta otro monto si la propia orden se da por pagada, porque la cubrieron varios pagos                                                |
| Segundo pago aprobado, esté o no en la orden            | Cobro doble: reembolso adeudado y aviso al negocio                                                                                                                                          |
| La búsqueda falla o viene incompleta                    | La consulta cuenta como fallida: se reintenta, no se cancela y `/pago` no ofrece el enlace. La excepción es una orden ya pagada, que alcanza para confirmar                                 |
| El pago aplicado desaparece de las dos y hay otro nuevo | Incidencia `pago_aplicado_cambio`, sin abrir un reembolso: no se sabe si es un cobro doble o el mismo pago                                                                                  |

Por lo mismo, en un pedido pagado `mp_status` puede quedarse en `created`: el
estado del pago está en `mp_payments`, no ahí. Y en `mp_payments` también quedan
los intentos rechazados.

### Montos en pesos enteros

Mercado Pago manda los montos como texto decimal en la orden y como número en los
pagos. `parsePesos` (`src/utils/money.ts`) los lee sin pasar por coma flotante:

- `"45000"` y `"45000.00"` son 45.000;
- `"45000.50"` **no se redondea**: la respuesta entera queda sin aplicar y el
  pedido con la incidencia `monto_invalido`, porque en COP no hay centavos y un
  monto así dice que algo cambió;
- un campo que no llegó **conserva lo guardado**. Antes un `refunded_amount`
  ausente se leía como 0 y borraba lo reembolsado. La excepción es un pago con
  estado `refunded` sin el campo: se toma reembolsado por su monto.

La `0014` lo exige también en la base: toda columna de dinero lleva
`CHECK (typeof(...) = 'integer')`.

### Respuestas antiguas

Las tres vías pueden consultar la misma orden a la vez, y una respuesta lenta
puede llegar después de otra más nueva. Cada pedido guarda la fecha de la
última respuesta aplicada (`mp_updated_at`, la más nueva entre el
`last_updated_date` de la orden y el `date_last_updated` de sus pagos, porque un
pago que no llega a la orden tampoco mueve la fecha de la orden) y una **huella**: un SHA-256 de lo financiero (estados y montos de la orden
y de sus pagos). La fecha sola no identifica una versión: dos respuestas pueden
tener la misma y datos distintos.

| La respuesta, frente a lo guardado | Qué se hace                                                     |
| ---------------------------------- | --------------------------------------------------------------- |
| Fecha más vieja                    | No se aplica                                                    |
| Fecha más nueva                    | Se aplica                                                       |
| Misma fecha y misma huella         | Se ignora; cuenta como consulta exitosa                         |
| Misma fecha y otra huella          | No se aplica; se guarda la huella vista y se vuelve a consultar |

Cerrar la orden le pone una fecha más nueva que la del pago, así que una búsqueda
atrasada ya no se reconoce por la fecha. Si en la primera hora después de confirmar la
respuesta no trae el pago aplicado, o lo trae sin aprobar, se toma por vieja
(`pagos_mp_busqueda_atrasada`); después de esa hora es la incidencia
`pago_aplicado_cambio`.

Una fecha ausente o ilegible cuenta como «misma fecha». Si dos consultas seguidas
traen la misma huella nueva, esa es la versión vigente y se aplica. Si a la
tercera sigue cambiando, queda la incidencia `respuesta_cambiante`.

### Versión del dinero

Toda escritura del dinero de un pedido —aplicar una orden, cancelarlo, abrir su
orden— va en un lote cuya primera instrucción cambia `orders.mp_state_stamp`
**solo si sigue siendo la que se leyó**, y las demás exigen la nueva. Si otra vía
escribió entre la lectura y el lote, el lote entero no escribe nada: ni pagos, ni
reembolsos, ni calendario. Las decisiones (qué pago gana, qué reembolso se abre,
cómo queda cada saldo) se toman en TypeScript con los pagos y movimientos leídos
en una sola consulta.

La cancelación del cron usa la versión que dejó su propia consulta, y además
exige que el pedido siga en `nuevo` y sin pagar: desde `pago_confirmado` también
se puede cancelar, y sin eso un pago confirmado por el webhook entre la consulta y
la cancelación terminaba cancelado.

### Calendario

Cada pedido de Mercado Pago lleva su próxima revisión (`mp_next_check_at`) y su
categoría (`mp_check_kind`). El cron solo toma lo vencido; nunca recorre todos los
pedidos.

| Categoría  | Cuándo                                                                                                                                  |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `en_curso` | Un pago que todavía puede aprobarse: cada 15 min la primera hora, después cada hora, sin variación                                      |
| `incierto` | La última consulta no sirvió (error, respuesta vieja o cambiante): a los 15, 30, 60 y 120 min ±20 %. Con una incidencia, cada 2 h ±20 % |
| `cierre`   | La hora exacta de cancelar (26 h), sin variación. También el pedido sin orden de Mercado Pago o con la orden cerrada                    |
| `rutina`   | Un pedido abierto sin novedades                                                                                                         |

**La rutina** cuenta el intervalo desde la revisión que de verdad ocurrió, con la
variación (±20 %) en el intervalo y no en la edad del pedido: 30 min, 1,5 h, 4 h y
de ahí cada 5 h, y nunca más de 6 h entre dos revisiones. Si la siguiente cayera
después del vencimiento, se reemplaza: por el cierre si queda a 6 h o menos, y si
no, por una última revisión a las 23 h 30 min. Así ninguna revisión de rutina cae
entre el vencimiento y el cierre.

Un pedido pagado o cancelado, sin pagos en curso ni incidencias, queda sin próxima
revisión. Vuelve a tenerla si llega un aviso del webhook o si su vigilancia
encuentra algo.

### Vigilancia posterior al cierre

Un pedido que llega a un estado final con orden de Mercado Pago recibe dos
revisiones más, aparte del calendario (`mp_audit_next_at`, `mp_audit_step`): a
+1 día y a +7 días, ±20 %. Sirven para ver reembolsos, contracargos o cambios
que no avisó nadie. Si una encuentra una incidencia, el pedido vuelve a
`incierto` y la incidencia queda en `mp_anomaly`; **el estado del pedido nunca se
revierte**. Cuando un reembolso queda resuelto, la vigilancia vuelve a empezar.

Incidencias que puede dejar una consulta (`mp_anomaly`): `monto_invalido`,
`monto_no_coincide` (la orden pagada no es por el total), `respuesta_cambiante`,
`reembolso_retrocede` (lo reembolsado bajó) y `pago_aplicado_cambio` (el pago que
confirmó el pedido dejó de estar aprobado, o ya no aparece). Cada una abre una
alerta en el panel (ver [Alertas](#alertas)).

### Correos: outbox

Cada correo que depende de un cambio se escribe en la tabla `outbox` **en el mismo
lote** que el cambio: no hay pago confirmado sin su correo pendiente, ni correo de
un cambio que no ocurrió.

- **Primer intento inmediato**, en segundo plano. Si falla o el Worker se corta, el
  cron de pagos lo reintenta a los 15 minutos, 30, 1 hora y 2 horas.
- **Cada fila se reclama** con un `UPDATE … RETURNING` antes de enviarse (estado
  `enviando`, bloqueada 5 minutos): dos ejecuciones a la vez nunca toman la misma.
- **La clave de la fila es la `Idempotency-Key` de Resend** (`confirmacion_pago/FM-…`).
  Resend la recuerda 24 horas y no reenvía lo que ya aceptó, así que un reintento
  después de un corte entre «Resend lo aceptó» y «lo anotamos» no duplica el correo.
- A los 5 intentos queda `fallido`. Si es la confirmación al cliente,
  `orders.email_status` pasa a `fallo: …` y entra en la alerta horaria como
  cualquier pedido; mientras se reintenta dice `reintentando: …` y no alerta. Si es
  un aviso al negocio, la alerta lo trae en su propia sección.

| Tipo                     | A quién | Cuándo                                                                              |
| ------------------------ | ------- | ----------------------------------------------------------------------------------- |
| `confirmacion_pago`      | Cliente | Al confirmarse el pago                                                              |
| `recordatorio_pago`      | Cliente | Una hora después del pedido, si sigue sin pagar (una vez por pedido)                |
| `reembolso_pendiente`    | Negocio | Cobro doble, o pago aprobado en un pedido cancelado                                 |
| `recordatorio_reembolso` | Negocio | Un reembolso lleva más de 3 días abierto (una vez por cada vez que se abre)         |
| `pago_atascado`          | Negocio | Un pago lleva más de 48 horas en curso (una vez por pedido)                         |
| `alerta_critica`         | Negocio | Se abre una alerta crítica (una vez por incidencia)                                 |
| `entrega_suscripcion`    | Cliente | Un cobro mensual creó su pedido                                                     |
| `evento_suscripcion`     | Cliente | Un cambio que toca el cobro o que no hizo él, o la tarjeta rechazada al suscribirse |

Los avisos de reembolso se arman al enviarse: el recordatorio dice lo que **falta**
por devolver, no lo que se debía al principio.

### Volver al pago

El comprador que cerró la página del pago puede retomarlo por dos caminos, y los dos
llevan a `/checkout/pago` con la `llave` del pedido. Nunca a Mercado Pago directamente:
esa página consulta antes de ofrecer pagar, así que no invita a pagar dos veces.

- **Desde su cuenta.** `GET /account/orders` trae `payment_state` (`sin_pago`,
  `rechazado` o `pendiente`; `null` si no es de Mercado Pago o ya no está en `nuevo`), y
  el detalle suma `payment_expires_at` y `payment_key`. La llave viene solo si hay algo
  que hacer con ella: pagar, o ver cómo va un pago en curso. Es el estado guardado, sin
  consultar a Mercado Pago. Quien compró como invitado también puede: al entrar con ese
  correo, la cuenta reclama el pedido. Ya pagado, trae `paid_method_type` y
  `paid_method_id`, los del pago aplicado, para que la cuenta diga con qué se pagó.
- **Desde el recordatorio** (`src/services/paymentReminders.ts`), que encola el cron de
  pagos con estas reglas:
  - Sale **una vez por pedido**, cuando cumple una hora y le quedan al menos dos para
    pagar, y solo de **8 a. m. a 7 p. m.** de Colombia. Uno de la noche sale en la
    mañana, y uno que falló al enviarse no se reintenta fuera de ese horario.
  - **Solo si Mercado Pago acaba de confirmar que no hay un pago.** El cron adelanta la
    revisión de esos pedidos (`advanceReminderChecks`) y los encola después de
    conciliarlos, con una consulta de menos de 30 minutos. Con Mercado Pago caído, espera.
  - No sale si hay un pago en curso o una incidencia, si la persona (el mismo documento)
    hizo después otro pedido que no se canceló, o si su ficha está suprimida. Se
    comprueba otra vez al enviarlo: si dejó de hacer falta, la fila queda `fallido` con
    «ya no hacía falta», y eso no alerta al negocio.
  - Hasta **20 al día**, porque comparten los 100 correos de Resend con las
    confirmaciones, y de último en la fila de correos.

## Reembolsos

Se hacen **a mano en el panel de Mercado Pago**. Aquí queda su rastro, por pago y
no por pedido, como **movimientos inmutables** (`refund_movements`). Es aparte del
estado del pedido: ese dice qué pasa con el café y este qué pasa con el dinero.

### Movimientos

| `kind`            | Qué es                                                                                          |
| ----------------- | ----------------------------------------------------------------------------------------------- |
| `adeudado`        | Lo que hay que devolver, con su motivo                                                          |
| `devuelto_fuera`  | Lo que el negocio devolvió por otro medio (una transferencia)                                   |
| `condonado`       | Lo que se acordó no devolver                                                                    |
| `declarado_mp`    | Lo que el negocio dice haber reembolsado en Mercado Pago, antes de que Mercado Pago lo confirme |
| `intento_fallido` | Constancia de un intento que no salió; no mueve dinero (monto 0)                                |

- Un movimiento **no se edita ni se borra** (triggers `movimiento_inmutable`). Un
  error se arregla con una **corrección**: un movimiento nuevo que apunta al
  original (`corrects_id`), con monto con signo. La base copia la clase del
  original, no deja corregir una corrección ni un `intento_fallido`, y no deja que
  el neto del original con todas sus correcciones baje de cero
  (`correccion_negativa`).
- **Lo reembolsado** no es un movimiento: es el acumulado que reporta Mercado Pago
  en cada pago (`mp_payments.refunded_amount`), y solo lo escribe una consulta.

### Saldo y estados

Todo se recalcula desde los movimientos en cada cambio (`computeRefund`,
`src/utils/refunds.ts`), así que nada se acumula sobre un valor viejo:

- **Saldo** = adeudado − reembolsado por Mercado Pago − devuelto fuera − condonado.
- **Saldo proyectado** = saldo − declarado sin confirmar.

Lo que confirma Mercado Pago se reparte entre las declaraciones **por tramos y en
orden**. Cada declaración guarda en `mp_baseline` lo reembolsado al registrarse:
lo confirmado entre la base de una declaración y la de la siguiente solo cubre
declaraciones que ya existían, la más antigua primero, y cada peso cubre una sola.
Lo confirmado antes de la primera declaración cuenta como reembolsado pero no
cubre ninguna. Ejemplo (en miles): Mercado Pago confirma 20; se declaran 30 (base
20); Mercado Pago confirma 10 más; se declaran 15 (base 30). La primera queda con
10 confirmados y 20 pendientes y la segunda con 15 pendientes. Si Mercado Pago
confirma 25 más, la primera queda cubierta y la segunda con 5 confirmados y 10
pendientes.

| Columna (`mp_payments`) | Valores                                                       | Qué dice                                          |
| ----------------------- | ------------------------------------------------------------- | ------------------------------------------------- |
| `refund_status`         | `pendiente`, `parcial`, `realizado` (`solicitado`, reservado) | Lo que Mercado Pago confirma frente a lo adeudado |
| `refund_case`           | `abierto`, `por_verificar`, `resuelto`, `excedido`            | La situación comercial, por el saldo              |

`excedido` es un saldo negativo (se devolvió de más); `por_verificar`, un saldo con
declaraciones sin confirmar. Cada cambio deja una fila en `mp_refund_history`.

### Cuándo se abre uno

El reembolso adeudado lo abre el sistema, una vez por motivo y por pago:

- entra un segundo pago aprobado en un pedido ya pagado (`pago_duplicado`);
- entra un pago aprobado en un pedido cancelado (`pedido_cancelado`);
- el negocio cancela un pedido ya pagado (`pedido_cancelado`).

Da igual si el negocio devuelve antes o después de cancelar. Al cancelar un pedido
cuyo pago Mercado Pago ya reembolsó del todo, el adeudado nace por lo reembolsado y
el caso queda `resuelto`: no hay que registrar nada, y la alerta
`reembolso_excedido` que hubiera abierto la devolución se cierra sola. Si solo se
devolvió una parte, queda abierto por el resto. Un reembolso sin cancelar el pedido
sí hay que registrarlo.

Y lo abre el negocio, por el total o por una parte, cuando lo pide el cliente
(`solicitud_cliente`).

Si después el negocio corrige lo adeudado, la corrección se respeta y no se vuelve
a abrir. Un reembolso que se vuelve a abrir después de resuelto estrena motivo y fecha,
y con ella su recordatorio. Uno abierto se verifica contra Mercado Pago cada 6 horas; uno
declarado, de inmediato, a la hora y después cada 6.

Mercado Pago permite reembolsar hasta 180 días después de aprobado el pago.

### Registrar un movimiento

`POST /admin/orders/:id/payments/:paymentId/movements` (`src/services/refundMovements.ts`).
Es un `POST` porque siempre agrega una fila.

| Cuerpo                                  | Nota        | Qué hace                                                                          |
| --------------------------------------- | ----------- | --------------------------------------------------------------------------------- |
| `{tipo: "adeudado", monto}`             | Opcional    | Abre un reembolso que pidió el cliente                                            |
| `{tipo: "declarado_mp", monto}`         | Opcional    | «Ya lo reembolsé en Mercado Pago». No cierra nada: se va a verificar de inmediato |
| `{tipo: "devuelto_fuera", monto, nota}` | Obligatoria | Devuelto por otro medio. La nota lleva el medio y el comprobante                  |
| `{tipo: "condonado", monto, nota}`      | Obligatoria | Se acordó no devolverlo. La nota dice por qué                                     |
| `{tipo: "intento_fallido", nota}`       | Obligatoria | Constancia, sin monto                                                             |
| `{corrige: <id>, monto, nota}`          | Obligatoria | Corrige un movimiento. El monto lleva signo y la clase sale del original          |

- **`version` va siempre:** es el `mp_state_stamp` del pedido que el panel tenía a la
  vista. Si cambió, no se escribe nada y responde `409 pedido_cambio`. Un doble clic no
  registra dos veces la misma devolución, y nadie decide sobre cifras que ya cambiaron.
- **Contra el doble conteo:** si el movimiento deja el **saldo proyectado** bajo cero,
  responde `409 saldo_proyectado_negativo` con las cifras de `antes` y `despues`. Por
  ejemplo, una transferencia por el mismo dinero que ya se declaró reembolsado en
  Mercado Pago. No bloquea: se corrige la declaración o se repite con `confirmar: true`.
  Como lo exige el servidor, no depende de que el panel lo muestre. Un movimiento que
  acerca el saldo a cero no pide confirmación.
- **La nota no lleva el número completo de una cuenta:** el de la transferencia o los
  últimos 4 dígitos. Los movimientos son soporte contable y la supresión no los toca.
- Otros `409`: `monto_supera_pago` (con `maximo`), `correccion_negativa` (con `neto`),
  `correccion_invalida`, `sin_reembolso_abierto` (un intento fallido sin nada abierto) y
  `pago_no_cobrado`.

### Lo que puede hacer el negocio

- Un pedido de Mercado Pago en `nuevo` solo se puede **cancelar**: el pago lo
  confirma únicamente la pasarela (`nextStatuses`). Desde `pago_confirmado` sigue
  el flujo normal, igual que BRE-B. Al cancelar uno con orden, el pedido queda en
  `incierto` para volver a consultarlo de inmediato, por si entraba un pago.
- `GET /admin/orders/:id` trae `payments` (los pagos, con su reembolso derivado),
  `refundMovements` y `refundHistory`.
- `GET /admin/orders?reembolso=abierto` (o `por_verificar`, `resuelto`,
  `excedido`) lista los pedidos con un reembolso en esa situación, y
  `reembolso=pendiente` reúne los que faltan por cerrar (abiertos, por verificar o
  excedidos). Cada fila trae `refunds_pending`, que cuenta esos mismos.

### Otros casos

- **Orden por otro monto o en otra moneda.** No confirma el pedido, queda la
  incidencia `monto_no_coincide` y el pedido se trata como «en proceso» para que
  el cron no lo cancele. No debería ocurrir: la orden lleva el total exacto.
- **Catálogo caído.** Con BRE-B o contraentrega el pedido entra con el precio del
  navegador y una persona lo revisa; con Mercado Pago se responde
  `503 catalogo_no_disponible`, porque un cobro automático no puede usar un precio
  que nadie verificó.

## Suscripción mensual

La segunda entrega del ticket: el mismo café cada mes, con cobro automático a una
tarjeta de crédito. Va por la API de suscripciones de Mercado Pago (`/preapproval`), no
por Orders. En Colombia solo acepta **tarjeta de crédito** (o el saldo en Mercado Pago,
si el cliente entra con su cuenta); no hay PSE ni Bancolombia.

| Qué          | Cómo                                                                                                                                  |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| Qué se vende | Un café del catálogo con `suscripcion: true`, 1 o 2 bolsas al mes                                                                     |
| Precio       | 10 % menos que el catálogo del día del alta, más el envío con la regla de siempre. Queda congelado: un cambio del catálogo no lo toca |
| Regalo       | En la primera entrega. Es un texto en los correos y en el resumen; el negocio lo empaca a mano                                        |
| Quién puede  | Solo con cuenta (correo verificado). Hasta 5 suscripciones sin cancelar por cuenta                                                    |
| Permanencia  | Ninguna. Se pausa, se reanuda y se cancela desde la cuenta o desde el panel                                                           |

El 10 % y las bolsas son constantes (`src/utils/constants/subscriptions.ts`) que tienen
que coincidir con las de la tienda y con los términos publicados. Cambiarlas solo afecta
a las suscripciones nuevas, porque cada una guarda su precio.

### El alta

1. La tienda manda `POST /account/subscriptions` con el café, la molienda, las bolsas,
   los datos de entrega, el **correo con que va a pagar en Mercado Pago** y el cobro
   mensual que el cliente vio (`declaredAmount`). Si no coincide con el catálogo responde
   `409 monto_no_coincide`, con el valor de hoy (`actual`).
2. Se guarda en `pendiente` y se crea su autorización de cobro en Mercado Pago, que
   devuelve un enlace. Sin `MP_ACCESS_TOKEN` o sin catálogo responde `503` **antes** de
   guardar.
3. El cliente escribe su tarjeta y autoriza en la página de Mercado Pago, y vuelve a
   `/cuenta/suscripciones?suscripcion=SUS-…`. La página pide
   `GET /account/subscriptions/:id`, que consulta a Mercado Pago mientras siga `pendiente`.
4. Ya autorizada pasa a `activa`. Como el primer cobro cae enseguida, el alta y la primera
   entrega van en **un solo correo** (`entrega_suscripcion`, con la bienvenida). El de
   activación espera 30 minutos (`SUBSCRIPTION_WELCOME_WAIT_MS`) y solo sale aparte si el
   cobro tarda más, lo rechazan o el cliente la pausa antes. El que salga es el acuse de
   recibo del art. 50 (lit. d) de la Ley 1480: lleva el plazo de entrega, el precio con
   impuestos, el envío y la forma de pago, y no puede salir después del día siguiente.

**El correo de pago tiene que ser el de la cuenta de Mercado Pago con que se paga**, o el
que escriba allá: si no coinciden, Mercado Pago rechaza el pago. Por eso se pide aparte y
puede ser distinto del de la cuenta de la tienda.

**Una sola autorización por suscripción.** Dos vivas serían dos cobros al mes. Se guarda
solo si no había otra (`WHERE mp_preapproval_id IS NULL`), y la que pierde la carrera se
cancela sin que nadie haya visto su enlace. Hace falta porque la documentación de
Mercado Pago no dice que esta creación respete `X-Idempotency-Key`; se manda de todas
formas.

**Sin autorizar en 48 horas se cierra sola** (`sin_completar`), primero en Mercado Pago
y después aquí: si el enlace siguiera vivo, alguien podría autorizar un cobro que aquí ya
no existe. Se borra la copia de los datos personales, porque no hubo contrato ni cobro, y
no se le escribe a nadie.

**Si la tarjeta se rechaza en el primer cobro, Mercado Pago la cancela en ese momento**, y
según su documentación una cancelada no se puede reactivar. Aquí queda igual que la
anterior, `sin_completar` y sin datos personales, y la página del cliente le explica el
rechazo y le ofrece suscribirse de nuevo. Sale en su lista hasta que cree otra. Los reintentos (`recycling`) solo son de los
meses siguientes, aunque ese primer cobro también se quede en `recycling`.

Ahí sí se le escribe, **un correo por cuenta cada 6 horas** (`queueRejectionNotice`), con
el enlace al formulario y el mismo café ya elegido. La página de Mercado Pago le sigue
ofreciendo «otro medio de pago» que nunca funciona, y sin el correo se queda ahí. No lleva
nombre ni dirección, que ya se borraron, y no sale si el cliente ya creó otra.

### Cada mes

Mercado Pago cobra solo. El Worker se entera por el aviso, por el regreso del cliente o
por el cron, y las tres vías hacen lo mismo (`syncSubscription`,
`src/services/subscriptionSync.ts`): piden la autorización (`GET /preapproval/{id}`) y
**todos** sus cobros (`GET /authorized_payments/search`), y por cada cobro aprobado sin
pedido consultan su pago (`GET /v1/payments/{id}`) y crean la entrega.

**La entrega es un pedido normal**, que nace en `pago_confirmado` con lo que la
suscripción tenga en ese momento. Sale en el panel, en el resumen, en el historial de la
cuenta y en los reembolsos como cualquier otro, con dos columnas más: `subscription_id` y
`subscription_delivery` (qué entrega es, sin contar las canceladas: la 1 lleva el
regalo).

- **Un cobro no puede crear dos pedidos.** La llave del pedido sale del número del cobro
  y su `mp_order_id` es el número del **pago**, los dos únicos. Pedido, línea, pago, cobro
  y correo van en un solo lote.
- **No tiene orden de Mercado Pago.** Para que los reembolsos, la vigilancia y las
  incidencias pasen por las mismas reglas, `syncDelivery` (`mpOrders.ts`) consulta el pago
  y arma la orden que tendría: cerrada y por el total.
- **La ficha del cliente se crea si no existe, pero nunca se actualiza.** Nadie escribió
  ese pedido hoy: si lo hiciera, cada cobro apagaría la autorización de novedades y
  devolvería un celular viejo.
- **Un cobro rechazado no crea nada.** Mercado Pago lo reintenta por su cuenta
  (`recycling`), y el que se apruebe crea el pedido.

| Un cobro aprobado…                             | Qué pasa                                                                            |
| ---------------------------------------------- | ----------------------------------------------------------------------------------- |
| por el monto de la suscripción                 | Crea su pedido, aunque esté pausada: el dinero entró                                |
| con fecha posterior a la cancelación           | Crea su pedido **y** abre la alerta `cobro_suscripcion`: se entrega o se devuelve   |
| por otro monto o en otra moneda                | No crea pedido; alerta `cobro_suscripcion` (`monto_no_coincide`)                    |
| de una suscripción con los datos ya suprimidos | No crea pedido; alerta `cobro_suscripcion` (`suscripcion_suprimida`)                |
| cuyo pago no se pudo leer                      | Se reintenta en 15 minutos; a los 30, alerta `cobro_sin_pedido`, que se cierra sola |

### Cambios

`PATCH /account/subscriptions/:id` (el cliente) y `PATCH /admin/subscriptions/:id` (el
negocio) hacen lo mismo y dejan quién lo hizo.

- **`pausar`, `reanudar`, `cancelar`.** Primero se anota quién lo pidió
  (`requested_by`), después se cambia en Mercado Pago y al final aquí. **Si Mercado Pago
  no responde, aquí no cambia nada** y se contesta `503`: decirle «cancelada» a alguien a
  quien le van a seguir cobrando es lo peor que puede pasar. Como a veces sí lo hizo y se
  perdió la respuesta, el cron pregunta en su siguiente ejecución, y el cambio queda a
  nombre de quien lo pidió. Sin una solicitud de la última hora, el cambio es de la
  `pasarela`.
- **`actualizar`**: molienda, celular y dirección, siempre. El café, solo por otro con el
  **mismo cobro mensual** (`409 monto_no_coincide` si no): lo que el cliente autorizó es un
  monto fijo. Cambiar las bolsas o el precio es una suscripción nueva. No toca lo ya
  cobrado: ese pedido ya existe.
- Cancelar no se puede deshacer. Según su documentación, Mercado Pago cancela sola la que
  pasa 90 días pausada.
- **El correo al cliente (`evento_suscripcion`) sale solo si el cambio toca el cobro o no
  lo hizo él.** Todos salen del cupo de 100 al día de Resend:

  | Cambio                              | Lo hizo el cliente           | Lo hizo el negocio o Mercado Pago |
  | ----------------------------------- | ---------------------------- | --------------------------------- |
  | Activar                             | Con el de la primera entrega | —                                 |
  | Cancelar                            | Correo                       | Correo                            |
  | Tarjeta rechazada al suscribirse    | —                            | Correo, uno por cuenta cada 6 h   |
  | Pausar o reanudar                   | Correo, con límite           | Correo, con límite                |
  | Café, molienda, celular o dirección | Sin correo                   | Correo, con límite                |

  Por qué, y cómo funciona el límite:
  - Lo que el cliente cambia de su entrega ya lo vio en pantalla, y el correo de esa
    entrega trae el café, la molienda y la dirección antes de despacharla.
  - **El límite** (`SUBSCRIPTION_NOTICE_GAP_HOURS`, 6 horas, por suscripción): el primero
    sale de inmediato y los que sigan se juntan en uno, que sale al cumplirse el plazo y
    dice en qué quedó. Pausar y reanudar van juntos; los cambios de la entrega, aparte.
  - Cancelar pasa una sola vez por suscripción, así que sale siempre y de inmediato, y
    quita los que estuvieran esperando.

- Todo cambio queda en `subscription_events`, lleve correo o no. De una dirección o un
  celular nuevos solo guarda que cambiaron, nunca el dato.
- Toda escritura exige la versión que se leyó (`state_stamp`), igual que el dinero de un
  pedido, y una respuesta más vieja que la última aplicada no cambia nada. Una cancelada
  no revive.

### Calendario de la suscripción

Cada una lleva su próxima consulta (`next_check_at`, `planSubscriptionCheck` en
`mpSchedule.ts`). Los avisos cubren casi todo; esto es para el que se pierda.

| Suscripción      | Cuándo se consulta                                                                  |
| ---------------- | ----------------------------------------------------------------------------------- |
| Pendiente        | A los 30 minutos y cada 6 h, y a las 48 h exactas para cerrarla                     |
| Activa           | Una vez al día (±20 %). Si hay cobro, una hora después de su fecha y luego cada 6 h |
| Pausada          | Una vez al día                                                                      |
| Cancelada        | A +1 y +7 días, por un cobro que ya iba en camino                                   |
| Consulta fallida | A los 15, 30, 60 y 120 minutos                                                      |

### En el panel y en el resumen

- `GET /admin/subscriptions` (`q`, `estado`, `limit`, `offset`) y su detalle, con los
  cobros y el historial. `agotado` dice si su café está sin stock: **el cobro sigue**, así
  que hay que pausarla o reponer antes de despachar. Es `null` si no se pudo leer el
  catálogo.
- El resumen marca los pedidos de suscripción con su número de entrega, recuerda el
  regalo en la primera y trae las suscripciones nuevas y las canceladas, haya o no pedidos.
- **Suprimir a un cliente con una suscripción sin cancelar responde
  `409 suscripcion_activa`**, con sus números. Se cancela primero; si no, Mercado Pago le
  seguiría cobrando a alguien que aquí ya no existe. Al suprimir, la copia de los datos en
  sus suscripciones canceladas también se borra.

### Probar la suscripción en local

Con la vendedora y la compradora de prueba, igual que las compras sueltas:

1. Aplica la migración: `npx wrangler d1 migrations apply flormorado-orders --local`.
2. El correo de Mercado Pago del formulario tiene que ser **el de la compradora de
   prueba** (`test_user_…@testuser.com`), y se paga con una tarjeta de crédito de prueba a
   nombre de `APRO`. El formulario llega con el correo de la cuenta de la tienda: hay que
   cambiarlo. Con uno real, Mercado Pago responde `400 Both payer and collector must be
real or test users` y no hay enlace para autorizar (visto el 2026-12-24).
3. En local Mercado Pago no devuelve a la tienda: exige una dirección `https`, así que se
   le manda la suya. Abre tú `http://localhost:4321/cuenta/suscripciones`.
4. El café tiene que tener `suscripcion: true` en el catálogo que lee el backend. Antes de
   publicarlo, `.dev.vars` lleva `CATALOG_URL=http://localhost:4321/catalogo.json`.

Para que el cron la revise ya, adelanta su consulta y dispáralo:

```bash
npx wrangler d1 execute flormorado-orders --local --command "UPDATE subscriptions SET next_check_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = 'SUS-…'"
```

```bash
curl "http://localhost:8787/cdn-cgi/local/scheduled?cron=*/15+*+*+*+*"
```

### Pendiente de confirmar de la suscripción

La documentación de Mercado Pago no lo dice, o lo dice a medias (leída el 2026-12-23):

- [x] **Cuándo cae el primer cobro** después de autorizar: de inmediato (sandbox,
      2026-12-24, `SUS-20261224-002`). La página de Mercado Pago ya dice «Pagaste», y el
      siguiente queda para el mismo día del mes que viene.
- [ ] **Si aparece un cobro mínimo de validación** («Recurring payment validation»), que se
      reembolsa solo. Si llegara como un cobro mensual más, abriría la alerta
      `monto_no_coincide`; habría que reconocerlo y dejarlo pasar. En el sandbox no
      apareció (2026-12-24): falta verlo con una tarjeta real.
- [ ] Si `X-Idempotency-Key` evita una segunda autorización.
- [ ] El monto mínimo en pesos.
- [x] Si el pago mensual trae nuestra referencia (`external_reference`): sí, el número de
      la suscripción, tanto en el cobro como en el pago (sandbox, 2026-12-24).
- [x] La comisión: la misma de la tarjeta en compras sueltas. De $42.200 descontó $2.606 de
      comisión y llegaron $38.786 después de retenciones (sandbox, 2026-12-24).
- [x] Si reanudar cobra de inmediato o espera a la fecha siguiente: **espera**, si se
      reanuda antes de esa fecha. Pausada y reanudada el mismo día del primer cobro, no
      hubo otro y el siguiente siguió para el 24 de enero (sandbox, 2026-12-24).
- [ ] Qué pasa al reanudar **después** de la fecha en que tocaba cobrar: si cobra ese mes
      de inmediato o espera al siguiente. No se puede adelantar en pruebas.
- [x] Cancelar desde la cuenta: Mercado Pago la deja en `cancelled` en el momento y no hay
      más cobros. Sigue devolviendo la fecha del cobro que ya no hará, por eso aquí se
      borra (`next_payment_date`). El pedido ya pagado sigue su curso (sandbox, 2026-12-24).
- [x] El alta en un solo correo: con `SUS-20261224-003` solo se envió el de la primera
      entrega, `FM-20261224-002` (sandbox, 2026-12-24).
- [x] Un rechazo en el primer cobro (`OTHE`): `SUS-20261224-004` quedó cancelada en Mercado
      Pago y aquí, sin pedido, sin cobro y sin correo (sandbox, 2026-12-24).
- [x] «Elegir otro medio de pago» en la página del rechazo: **ya no deja pagar**. Con dos
      tarjetas `APRO` respondió «No pudimos procesar tu pago», sin crear otro pago ni otro
      cobro. El cliente tiene que suscribirse de nuevo (sandbox, 2026-12-24).
- [ ] Qué se ve al autorizar con un correo distinto del que se escribió en la tienda.
- [x] Un reembolso de una entrega, hecho en el panel de Mercado Pago: el pedido cancelado
      quedó con su devolución resuelta y la suscripción siguió activa, con la misma fecha
      de cobro. El **cobro** de la suscripción sigue en `approved` en Mercado Pago: la
      devolución solo aparece en el **pago**, y de ahí la leen la cuenta y el panel
      (`SUS-20261224-006`, sandbox, 2026-12-24).
- [ ] **La renovación del mes siguiente.** No se puede adelantar en pruebas: se comprueba
      con el primer cobro real.

## Alertas

Lo que no se arregla solo queda en la tabla `alerts`, para el panel
(`src/services/paymentAlerts.ts`; las reglas, en `src/utils/constants/alerts.ts`).
Las **críticas** salen además por correo al negocio, una vez por incidencia, y pasan
primero en el outbox.

| `kind`                      | Gravedad     | Clase     | Cuándo se abre                                                                                                                       | `ref`       |
| --------------------------- | ------------ | --------- | ------------------------------------------------------------------------------------------------------------------------------------ | ----------- |
| `pago_sin_reflejar`         | Crítica      | Condición | Un pago aprobado lleva más de 30 min guardado sin pagar el pedido ni quedar por devolver                                             | Pago        |
| `pago_sin_orden`            | Crítica      | Evento    | Llega un pago aprobado para un pedido que nunca mostró su enlace                                                                     | Pago        |
| `cambio_en_pedido_cerrado`  | Según cambio | Evento    | Aparece una incidencia (`mp_anomaly`) en un pedido pagado o cancelado. Es crítica si es `pago_aplicado_cambio` (posible contracargo) | Pedido      |
| `incidencia_mp`             | Aviso        | Condición | Un pedido sin pagar tiene una incidencia: otro monto, centavos o respuestas que cambian                                              | Pedido      |
| `pedido_sin_conciliar`      | Aviso        | Condición | Un pedido sin pagar lleva más de 8 h sin una consulta exitosa, o había perdido su próxima revisión                                   | Pedido      |
| `reembolso_excedido`        | Aviso        | Condición | Se devolvió más de lo adeudado. También cuando se reembolsa en Mercado Pago sin registrar lo adeudado ni cancelar el pedido          | Pago        |
| `reembolso_sin_confirmar`   | Aviso        | Condición | Una declaración de hace más de 24 h sigue sin reflejarse en Mercado Pago                                                             | Pago        |
| `cobro_suscripcion`         | Crítica      | Evento    | Un cobro mensual aprobado que una persona tiene que mirar: otro monto, posterior a la cancelación, o de alguien suprimido            | Cobro       |
| `cobro_sin_pedido`          | Crítica      | Condición | Un cobro mensual aprobado lleva más de 30 min sin crear su pedido                                                                    | Cobro       |
| `suscripcion_sin_conciliar` | Aviso        | Condición | Una suscripción sin cancelar lleva más de 60 h sin una consulta exitosa                                                              | Suscripción |
| `cron_detenido`             | Crítica      | Condición | La última ejecución del cron de pagos tiene más de 45 min                                                                            | —           |
| `cron_acumulacion`          | Aviso        | Condición | Más de 12 vencidos en dos ejecuciones seguidas                                                                                       | —           |
| `cron_atraso_creciente`     | Aviso        | Condición | El más antiguo de una categoría lleva más de 1 h de atraso, y el atraso creció en 3 ejecuciones seguidas                             | Categoría   |
| `cron_errores_mp`           | Aviso        | Condición | Tres ejecuciones seguidas con errores de Mercado Pago, entre las que sí lo consultaron                                               | —           |
| `cron_sobre_umbral`         | Aviso        | Condición | Una ejecución pasó de 40 consultas a D1 o de 40 peticiones externas                                                                  | —           |

Los umbrales son un punto de partida, no límites de Mercado Pago: están como
constantes al principio de `paymentAlerts.ts` y se ajustan con lo que muestre
`cron_runs`.

### Quién las cierra

- **Condición:** el cron de pagos, tras **dos evaluaciones limpias seguidas**. A mano no
  se puede (`409 alerta_de_condicion`): seguiría siendo cierta y se abriría otra vez.
- **Evento:** solo una persona, con una nota. Algo ya pasó, y no hay una condición que
  desaparezca. Mientras siga abierta, un `cambio_en_pedido_cerrado` mantiene el pedido
  en consulta; al cerrarla deja de consultarse, aunque la incidencia siga igual.

Cada evaluación da uno de tres resultados, y por eso «dos limpias» no es lo mismo que
«dos ejecuciones»:

| Resultado   | Qué pasa con una alerta abierta        | Ejemplo                                                                                                                |
| ----------- | -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Presente    | Se actualiza y la cuenta vuelve a cero | La condición sigue                                                                                                     |
| Ausente     | Suma una evaluación limpia             | Se leyó y ya no está                                                                                                   |
| Sin evaluar | Queda como estaba                      | Falló la lectura, no alcanzó el presupuesto, o no hubo consultas a Mercado Pago con qué saber si ya volvió a responder |

Un error de Mercado Pago nunca da por superada una alerta de un pedido o de un pago:
esas se leen de lo guardado, que solo cambia con una consulta que salió bien.

**Si reaparece, es otra incidencia**, con su propia fila y su correo: la llave única
(`kind` + `ref`) solo cubre las abiertas. Cada fila guarda `first_detected_at`,
`last_detected_at`, `acknowledged_at` (el negocio la vio; no la cierra), `resolved_at`,
`resolved_by` (`sistema` o `negocio`) y la nota.

### El cron no puede avisar de que se detuvo

De eso se encarga el cron de cada hora (`checkPaymentsCron`): si la última fila de
`cron_runs` tiene más de 45 minutos, abre `cron_detenido` y envía el correo él mismo,
porque quien vacía el outbox es justo el que no está corriendo. Cubre también al que
arranca y muere antes de registrarse. Como el horario corre de 8 a. m. a 8 p. m., una
caída de noche se avisa a las 8 de la mañana. En local el cron no corre solo, así que
esta alerta aparece si se dispara el horario a mano.

### Rutas

- `GET /admin/alerts?estado=abiertas|cerradas|todas&limit=&offset=` → `{alertas, total,
abiertas, sinVer}`. Por defecto, las abiertas, con las críticas primero. `abiertas` y
  `sinVer` no dependen del filtro.
- `PATCH /admin/alerts/:id/acknowledge` la marca como vista.
- `PATCH /admin/alerts/:id/resolve` con `{nota}` cierra una de evento.
- `GET /admin/orders?alertas=1` lista los pedidos con alguna abierta; cada fila trae
  `alerts_open`, y el detalle del pedido, `alerts`.

## Configuración

| Qué                 | Dónde                                               | Notas                                                                                                                           |
| ------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `MP_ACCESS_TOKEN`   | Secreto (`npx wrangler secret put MP_ACCESS_TOKEN`) | Access token de **producción** de la aplicación. Sin él, `mercado_pago` responde `503 pasarela_no_disponible` y nada más cambia |
| `MP_WEBHOOK_SECRET` | Secreto                                             | «Tus integraciones» → tu aplicación → Webhooks → clave secreta. Sin él, los avisos se ignoran y confirman el regreso y el cron  |
| `STORE_BASE_URL`    | Variable en `wrangler.toml`                         | Origen de la tienda, para las URLs de regreso y el enlace del recordatorio                                                      |
| Cron de pagos       | `crons` en `wrangler.toml`                          | `*/15 * * * *`. `src/index.ts` lo distingue del resumen por ese texto: si se cambia en uno, se cambia en el otro                |

**Webhook.** En «Tus integraciones» → Webhooks → modo productivo:

- URL: `https://flormorado-cafe-backend-orders.flormoradocafecol.workers.dev/webhooks/mercadopago`
- Eventos: **Order (Mercado Pago)** y **Pagos**. El de pagos (`payment`) hace falta
  porque un pago que no llega a la orden no la cambia, y sin él se confirmaría solo
  al volver el comprador o al pasar el cron.
- Para la suscripción, además **Planes y suscripciones**: trae los tópicos
  `subscription_preapproval` (su estado) y `subscription_authorized_payment` (cada cobro
  mensual). Sin él todo funciona, pero más tarde: lo encuentra el cron.

La orden **no** lleva `config.online.callback_url`: los avisos llegan por el webhook
del panel, que sí van firmados. La documentación nombra el tópico `order` en una
página y `orders_v2` en otra, y el webhook acepta los dos.

**Firma.** `x-signature` trae `ts=…,v1=…`. El `v1` es un HMAC-SHA256, en
hexadecimal, de `id:<data.id>;request-id:<x-request-id>;ts:<ts>;`, firmado con
`MP_WEBHOOK_SECRET`. El `data.id` sale de la URL del aviso, no del cuerpo, y va en
minúscula (los ids de orden son alfanuméricos; los de pago, numéricos). Un valor que no llegó se quita de
la plantilla con su etiqueta. Un aviso con la firma mala se registra como
`webhook_mp_ignorado` y se responde 200 igual: un error haría que Mercado Pago lo
reintentara cada 15 minutos sin fin, y el cron recupera el pago de todos modos.

## Límites del plan gratuito y presupuesto del cron

En el plan gratuito una invocación admite **50 consultas a D1** (un `batch` cuenta
como una) y **50 peticiones externas**, entre Mercado Pago **y Resend**. Por eso
los pagos tienen su propio trigger: no comparten el cupo con el resumen y las
alertas, que siguen en el de cada hora. Medir no basta, porque el contador
avisaría tarde, así que el cron (`src/services/paymentsCron.ts`) **reserva antes
de gastar** (`src/services/cronBudget.ts`):

- **Umbral preventivo de 40**, en D1 y en peticiones externas. El margen hasta 50
  absorbe una estimación que se quede corta; pasar de 40 queda en el registro
  como `cron_pagos_sobre_umbral` y abre una alerta en la ejecución siguiente.
- **Admisión.** Cada unidad de trabajo (conciliar un pedido, y cancelarlo si toca)
  arranca solo si cabe entera bajo 40: lo consumido, más su costo estimado, más
  las reservas de lo que falta (recordatorios, alertas, el outbox con 3 correos como
  mínimo y el cierre). El correo de una alerta crítica usa uno de esos tres, el primero.
- **Costo estimado** de cada tipo de operación: el mayor entre un valor
  conservador y el máximo observado en los últimos 7 días (`cron_runs.costs`), y
  sube en la misma ejecución si una unidad costó más.
- **Suscripciones:** hasta 5 por ejecución (`MAX_SUBSCRIPTIONS`), después de los pedidos y
  con lugar reservado para al menos una, así que un día con muchos pedidos no las deja sin
  turno. Cada una crea a lo más un pedido por ejecución; si debe más, sigue en la próxima.
- **Topes:** 25 peticiones a Mercado Pago (`MAX_MP_REQUESTS`) y 16 pedidos
  (`MAX_RECONCILE_ITEMS`) por ejecución. Cada pedido gasta dos y aparta una más por si
  hay que cerrar su orden: son 12 pedidos, u 8 si hubiera que cerrarlas todas.
- **El consumo se cuenta, no se supone.** El `env` del cron envuelve la base: cada
  llamada y cada lote suma, también las del outbox. Las peticiones externas las
  cuenta quien llama, justo antes de `fetch`.

**Reparto entre categorías.** Lo vencido se lee en una consulta, hasta 16 por
categoría, y un pedido cuenta en su categoría más urgente. Primera pasada, por
turnos: `en_curso` hasta 4, `incierto` 2, `cierre` 2, reembolsos 2 y rutina 2 (con
la vigilancia, por fecha). Segunda pasada: lo que lleva más de 2 horas vencido, el
más viejo primero, y después el resto por prioridad. Dentro de cada categoría, el
que venció primero. El outbox corre siempre.

**Registro (`cron_runs`).** Cada ejecución deja lo que consumió (consultas,
sentencias, peticiones a Mercado Pago y a Resend), los errores, el costo máximo
por operación, el consumo por paso, y por categoría lo vencido, lo procesado y lo
postergado con su razón (`presupuesto_d1`, `presupuesto_http`, `tope_registros`,
`tope_mp`). Al terminar guarda también cuántos quedaron vencidos por categoría y
el atraso del más antiguo: de ahí salen las alertas del cron. Se guardan 30 días.

```bash
npx wrangler d1 execute flormorado-orders --local --command "SELECT started_at, d1_queries, mp_requests, resend_requests, items, backlog FROM cron_runs ORDER BY id DESC LIMIT 5"
```

Lo que no cabe espera 15 minutos. El webhook y el regreso del comprador confirman
casi todos los pagos antes de que el cron los mire.

## Pruebas en local (sandbox)

Mercado Pago no tiene un servidor de pruebas aparte: se prueba con **cuentas de
prueba** (una vendedora y una compradora de Colombia), contra la API real y con
dinero falso.

1. En `.dev.vars`:
   - `MP_ACCESS_TOKEN`: el **Access Token** de las credenciales de producción de
     **la vendedora de prueba** (unos 70 caracteres). No la Public Key, que también
     empieza por `APP_USR-` pero es un UUID (44 caracteres): con ella Mercado Pago
     responde `403 PA_UNAUTHORIZED_RESULT_FROM_POLICIES`.
   - `STORE_BASE_URL=http://localhost:4321`.
   - `ALLOWED_ORIGINS=http://localhost:4321` (o el puerto en que corra la tienda).
2. `npm start` aquí y la tienda apuntando a `http://localhost:8787`.
3. Compra con Mercado Pago y paga como la compradora de prueba. El **nombre del
   titular** de la tarjeta de prueba decide el resultado: `APRO` aprueba y
   `OTHE` lo rechaza. `CONT` lo deja pendiente, en revisión. Con la sesión de la
   vendedora la página deja agregar la tarjeta, pero el botón «Pagar» no se habilita
   y no dice por qué: sería pagarse a sí misma. Con otra sesión abierta puede salir
   «Una de las partes con la que intentas hacer el pago es de prueba». Todas las
   ventanas de incógnito comparten la sesión: ciérralas todas y entra solo con la
   compradora.
4. **Volver a la tienda.** En local la orden no lleva URLs de regreso (Mercado Pago
   no acepta las que no son https), así que abre tú
   `http://localhost:4321/checkout/pago` en la misma pestaña, y la página consulta
   la orden.
5. **El webhook no llega a localhost.** No hace falta: el regreso y el cron
   confirman igual. Para disparar el cron de pagos, con `npm start` corriendo, abre
   `http://localhost:8787/cdn-cgi/local/scheduled?cron=*/15+*+*+*+*`. Sin `?cron=`
   corre el del resumen. El webhook se prueba en producción con «Simular
   notificación» de «Tus integraciones».

**Probar con URLs de regreso.** En local la orden va sin ellas, y en producción sí
las lleva, así que hay cosas que solo se ven con ellas. Para probarlas, cambia por un
rato `STORE_BASE_URL=https://flormoradocafe.com` en `.dev.vars`, reinicia `npm start` y
crea un pedido nuevo. Al terminar, Mercado Pago te lleva a la tienda publicada; el
estado del pedido consúltalo en local, con `GET /orders/:id/pago`. Después devuelve el
valor a `http://localhost:4321`.

Para probar el vencimiento sin esperar 26 horas, corre hacia atrás las fechas del
pedido en tu D1 local. El cron solo toma lo que tiene la revisión vencida, así que
también hay que dejarle el cierre en el pasado:

```bash
npx wrangler d1 execute flormorado-orders --local --command "UPDATE orders SET created_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-27 hours'), mp_expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-3 hours'), mp_next_check_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 hours'), mp_check_kind = 'cierre' WHERE id = 'FM-…'"
```

Para que el cron revise ya un pedido cerrado (por ejemplo, después de reembolsarlo
en Mercado Pago), adelanta su vigilancia:

```bash
npx wrangler d1 execute flormorado-orders --local --command "UPDATE orders SET mp_audit_next_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = 'FM-…'"
```

Para probar el recordatorio de pago sin esperar una hora, corre la fecha del pedido y
dispara el cron de pagos, entre 8 a. m. y 7 p. m.:

```bash
npx wrangler d1 execute flormorado-orders --local --command "UPDATE orders SET created_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-65 minutes') WHERE id = 'FM-…'"
```

Para ver los correos pendientes:

```bash
npx wrangler d1 execute flormorado-orders --local --command "SELECT kind, ref, status, attempts, last_error FROM outbox ORDER BY id DESC LIMIT 10"
```

## Pruebas funcionales pendientes

Se hacen con el frontend de la Tanda B, antes de mezclar. Las hace Iván. Para ver la
opción en local hay que crear el flag `mercadoPagoEnabled` en ConfigCat y encenderlo
solo en el ambiente de desarrollo.

- [x] **Contraentrega y BRE-B siguen igual.** Un pedido de cada uno desde la tienda,
      con su correo y en el resumen. Es la más importante: la `0014` reconstruye
      `orders`, y desde que se aplicó en local (2026-12-18) solo se han creado pedidos de
      Mercado Pago. El 2026-12-22, `FM-20261222-003` (contraentrega) y `-004` (BRE-B)
      quedaron guardados con sus líneas, su total y su correo enviado, y salieron en el
      resumen.
- [x] **El flag.** Apagado, el checkout solo ofrece contraentrega y BRE-B. Apagarlo con
      «Mercado Pago» ya elegido obliga a elegir otra opción (2026-12-22).
- [x] **Pago aprobado desde la tienda** (`APRO`). Al realizar el pedido, el carrito queda
      vacío y se abre Mercado Pago. Después, `/checkout/pago` en la misma pestaña muestra
      la confirmación completa. El backend confirmó `FM-20261222-005` con un solo correo.
- [x] **Pago rechazado, pendiente y abandonado** (`OTHE`, `CONT` y volver sin pagar).
      `/checkout/pago` ofrece pagar en el primero y en el tercero, nunca en el segundo.
      Con `OTHE`, `FM-20261222-006` salía «en proceso»; corregido el 2026-12-22 (ver
      `waiting_retry` en la lista siguiente) y pagado después con `APRO` desde «Intentar
      de nuevo», en la misma orden y con un solo correo. Con `CONT`, `-008` queda «en
      proceso», sin enlace. El abandonado, `-009`, ofreció pagar y se canceló solo al
      pasarle las 26 horas.
- [x] **Un rechazo con URLs de regreso**, como en producción (`OTHE`, ver «Probar con URLs
      de regreso»). `FM-20261222-007` (2026-12-22) quedó igual que sin ellas, en
      `waiting_retry`, y `/checkout/pago` dice «Tu pago no se aprobó». La orden nace con
      `retries.allowed: false`, pero tras el rechazo pasa a `true`. Se pagó después
      con `APRO` en la misma orden: `pago_confirmado`, con un solo correo.
- [x] **Volver al pago desde la cuenta.** Un pedido sin pagar dice «Falta el pago» en
      «Mis pedidos», y su detalle tiene «Continuar con el pago». Uno en proceso (`-008`)
      dice «Pago en proceso» y su botón solo deja ver cómo va. Al pagarlo, el botón
      desaparece. `FM-20261222-007` se pagó así.
- [ ] **El medio usado, en la cuenta.** Un pedido pagado (`-006`) dice «Tarjeta de
      crédito» en vez de «Tarjeta, PSE o Bancolombia», en la lista y en el detalle; uno
      sin pagar sigue con el texto general. Falta verlo con un PSE y un Bancolombia
      aprobados.
- [x] **El recordatorio por correo.** Un pedido con un número de documento que no tenga
      otro más nuevo, sin pagar. Para no esperar la hora, córrele la fecha y dispara el
      cron de pagos (ver «Para probar el recordatorio»). Llega un correo, su botón abre
      `/checkout/pago`, y una segunda ejecución del cron no manda otro. Probado con
      `FM-20261222-009` (2026-12-22).
- [x] **Mercado Pago apagado en el backend.** Sin `MP_ACCESS_TOKEN`, la tienda pide elegir
      otro método, conserva el carrito y no crea ningún pedido (2026-12-22).
- [x] **Estados desde el panel.** `FM-20261222-003` y `-004` llegaron hasta «Entregado»,
      con cada paso en el historial (2026-12-22).
- [x] **Cancelar desde el panel un pedido de Mercado Pago sin pagar.** Su `pagoUrl` debe
      dejar de cobrar. `FM-20261222-001` y `-002` se cancelaron bien aquí, pero tenían una
      transferencia de Bancolombia en curso y Mercado Pago no cerró su orden (ver la lista
      siguiente). Con `-010`, en el que nadie intentó pagar, Mercado Pago cerró la orden
      medio segundo después y su enlace quedó vencido. **La página de pago que ya estaba
      abierta sigue mostrando los medios al recargarla, pero no cobra:** con `-011`, pagar
      desde ella con `APRO` respondió «Lo que querías pagar ya no se encuentra disponible»
      y no quedó ningún pago.
- [x] **Cancelar desde el panel uno ya pagado.** `FM-20261222-005` quedó con sus $225.000
      por devolver y sin aviso, porque lo canceló el negocio. Se devolvió en Mercado Pago,
      se declaró en el panel y quedó resuelto cuando Mercado Pago lo confirmó.
- [ ] **Bancolombia y PSE**, un pedido nuevo para cada uno, de lunes a viernes entre 7:00
      y 18:00. Hasta el 2026-12-22 ninguno se ha podido completar en el sandbox (ver la
      lista siguiente).
- [x] **Registrar cada movimiento de reembolso desde el panel:** adeudado, declarado,
      devuelto fuera, condonado, intento fallido y una corrección. En `FM-20261221-002`
      (2026-12-22): $20.000 adeudados, $8.000 por fuera (corregidos desde $5.000), $2.000
      condonados y $10.000 declarados, con saldo de $10.000 y en `por_verificar`.
- [x] **La advertencia de doble conteo.** Con esos $10.000 declarados y sin confirmar,
      declarar $1.000 más avisó que se devolvía de más, y al cancelar no quedó registrado.
- [x] **Alertas en el panel** (2026-12-22): verlas, marcarlas como vistas y cerrar una de
      evento con su nota. La `reembolso_excedido` de `FM-20261221-003` se cerró sola en
      dos ejecuciones del cron, después de registrar sus $25.000 como adeudados.

## Pendiente de confirmar en el sandbox

Lo primero, antes que todo lo demás:

- [x] **Que la API de Orders cree la orden en Colombia** (2026-12-18). Con el
      cuerpo que arma `buildOrderRequest` y el token de una vendedora de prueba
      respondió `created`, con `country_code: COL`, `currency: COP` y un
      `checkout_url`. Las órdenes de prueba empiezan por `ORDTST`.
- [x] **Que la página de pago ofrezca PSE y tarjetas** (2026-12-18). Ofrece
      tarjetas guardadas, «Nueva tarjeta» (crédito, débito o prepaga), PSE y
      **«Transferencia con Bancolombia»**. No aparecen efectivo ni cajero, así que
      `not_allowed_types` funciona. Orders queda confirmado; el parche de
      Preferences ya no hace falta.
- [x] **«Transferencia con Bancolombia» se deja** (decisión del negocio,
      2026-12-18): como PSE, el cliente la autoriza en su banco, y no es el caso
      de Efecty, que puede tardar días.
- [ ] **«Transferencia con Bancolombia» no se ha podido completar: falla la página de su
      sandbox.** El 2026-12-22 (martes, dentro de su horario: lunes a viernes, de 7:00 a
      18:00, según la
      [documentación del Botón Bancolombia](https://www.mercadopago.com.co/developers/es/docs/checkout-api-payments/integration-configuration/bancolombia-button))
      se intentó con `FM-20261222-001`, sin URLs de regreso, y con `FM-20261222-002`, con
      ellas. Las dos veces Mercado Pago creó el pago y abrió la página de Bancolombia, que
      mostró «¡Discúlpanos, ocurrió un error!». **No es por la URL de regreso:** en los dos
      pagos Mercado Pago le pasó a Bancolombia una suya (`callback_url`). Volver a
      intentarlo otro día, o con una compra real pequeña en producción antes de ofrecerlo.
- [x] **El `id` y el tipo de esa transferencia, y cómo se reporta en curso**
      (2026-12-22): `boton_bancolombia`, de tipo `bank_transfer`, en
      `pending`/`pending_waiting_transfer`, y la orden pasa a `action_required`. El
      backend lo da por `pendiente` y no entrega el enlace, aunque la página del banco
      haya fallado. Con ese tipo, los avisos la nombran «transferencia bancaria (<id>)».
- [ ] **Cuándo vence esa transferencia sin autorizar.** La misma página dice que a los 12
      minutos queda rechazada, pero la de `FM-20261222-001` seguía pendiente a los 76 y no
      trae `date_of_expiration`. Importa porque, mientras siga pendiente,
      `/checkout/pago` no deja intentar de nuevo y el cron no cancela el pedido: solo
      avisa al negocio a las 48 horas. **Cancelar el pedido tampoco cierra su orden:** la de
      `-002` siguió en `action_required` al cancelarlo y tras el reintento del cron, y la de
      `-001` al cancelarlo. Si esa transferencia llegara a aprobarse, el dinero queda por
      devolver y se avisa al negocio, como cualquier pago en un pedido cancelado.

Después:

- [x] **La firma del webhook valida, y el tópico es `order`** (2026-12-22 y 2026-12-23, en
      producción). Con «Simular notificación», un id de orden en mayúsculas se rechazó y el
      mismo en minúsculas pasó, así que hay que simular con uno en minúsculas. En la compra
      real, con el id en mayúsculas, la firma validó. Un id con guiones se descarta antes
      de mirar la firma, y responde 200 igual.
- [x] Que `expiration_time` acepte una duración en horas y minutos: `PT23H59M`
      se acepta y vuelve igual (2026-12-18).
- [ ] Que la orden venza a la hora esperada, y en qué estado queda (`canceled` o
      `expired`).
- [x] Que `total_amount` y `unit_price` en pesos sin decimales (`"45000"`) se
      acepten (2026-12-18).
- [x] Que una misma `X-Idempotency-Key` devuelva la misma orden (2026-12-18):
      dos creaciones con la misma llave trajeron el mismo `id`.
- [ ] **Un pago aprobado puede no llegar a la orden** (2026-12-21). Pasó en los cuatro
      pedidos pagados ese día: `FM-20261221-001` (rechazo con `CONT` y reintento con
      `APRO`), `-002` y `-003` (`APRO` al primer intento) y `-006` (dos rechazos y
      `APRO`, con URLs de regreso). La orden siguió en
      `created`, sin `transactions` y con el mismo `last_updated_date`; en
      `FM-20261218-001` cambió en el mismo segundo del pago, con las mismas
      credenciales. La diferencia que se ve: solo el pago que sí llegó lleva en
      `point_of_interaction.references` un `ORDER_MP` con el id de la orden. **El
      backend ya no depende de eso** (ver «La orden y sus pagos»): `-001` y `-002`
      quedaron en `pago_confirmado`, con un correo cada uno, aunque su orden sigue en
      `created`. **En la primera compra real no pasó** (2026-12-23, `FM-20261223-001`): la
      orden quedó en `processed`/`accredited`. Falta saber la causa, y si en producción
      ocurre alguna vez (`pago_mp_fuera_de_la_orden`).
- [x] **Tras un rechazo que sí llega a la orden, queda en `action_required` con el detalle
      `waiting_retry`** (2026-12-22, `FM-20261222-006`), no en `failed`, y con
      `retries: { allowed: true, max_attempts: 20 }`. La documentación lo llama «reintento
      automático», pero solo en Checkout API y sin decir quién reintenta; en los cinco
      minutos siguientes no apareció otro pago. El backend lo trata como rechazado. Ese día
      los pagos con tarjeta y con Bancolombia sí llegaron a su orden, a diferencia del
      anterior.
- [x] **`capture_mode` no es la causa** (2026-12-21). Hasta ese día se mandaba
      `automatic`; la referencia de Mercado Pago dice que en Checkout Pro siempre es
      `automatic_async`. `FM-20261221-003` se pagó con el valor nuevo y, cinco
      minutos después, su orden seguía en `created`. Se deja el documentado.
- [x] **Una tarjeta puede quedar pendiente** (2026-12-21). Con `automatic` los pagos
      se creaban con `binary_mode: true` (se aprueban o se rechazan) y `CONT`
      terminaba rechazado. Con `automatic_async` llegan con `binary_mode: false`, y
      `CONT` (`FM-20261221-004`) quedó en `in_process`/`pending_contingency`, con
      `date_of_expiration` a tres días. La búsqueda lo muestra; la orden no, y sigue en
      `created`. El backend lo trata como un PSE en curso: no ofrece otro enlace, no
      cancela y avisa al negocio a las 48 horas.
- [ ] En qué estado queda un pago con tarjeta en revisión cuando pasa su
      `date_of_expiration`. Si termina rechazado o cancelado, el cron cancela el
      pedido en la revisión siguiente.
- [x] **Un pago rechazado se puede reintentar aunque la orden lleve URLs de
      regreso** (2026-12-21). Mercado Pago la devuelve con
      `config.online.retries.allowed: false`, que no pedimos, pero no cierra la orden:
      `FM-20261221-006` tuvo dos rechazos con `OTHE` y después aprobó con `APRO`, todo
      en la misma orden.
- [x] **Pedido abandonado y pago tardío** (2026-12-21), con las fechas de
      `FM-20261221-005` corridas 27 horas. El cron lo canceló sin pagos registrados.
      Después se pagó con `APRO` en el mismo enlace: cancelar aquí no cierra la orden en
      Mercado Pago, que aceptó el pago porque para ella no habían pasado las 24 horas.
      La vigilancia lo encontró: el pedido siguió `cancelado`, sin `paid_at` ni
      confirmación al cliente, con $52.000 adeudados (`pedido_cancelado`) y un solo
      correo de reembolso pendiente al negocio.
- [x] **El mismo enlace acepta más de un pago** (2026-12-21). Con el pago de
      `FM-20261221-005` ya reembolsado, su enlace cobró otra vez (196774909852). Como la
      orden sigue en `created`, para Mercado Pago nadie ha pagado: un pedido pagado
      podría cobrarse dos veces desde un enlace que quedó abierto.
- [x] **Cerrar la orden evita el segundo cobro** (2026-12-21).
      `POST /v1/orders/{id}/cancel` deja en `canceled` una orden en `created`, y su
      enlace responde «No se puede continuar con este pago». La de `FM-20261221-005` se
      cerró con un pago aprobado que no le había llegado (196774909852), y el pago
      siguió aprobado por $52.000, sin reembolsos.
- [x] **Un pago cuya orden ya está cerrada se puede reembolsar desde el panel**
      (2026-12-21). La operación 196774909852, el segundo cobro de `FM-20261221-005`,
      quedó registrada como $52.000 por devolver, con un solo correo al negocio. Se
      reembolsó entera con la orden en `canceled` y el cron siguiente dejó la deuda en
      cero. Es el caso de todo pedido pagado desde que se cierra la orden.
- [x] **El cron cierra la orden de un pedido ya pagado** (2026-12-21). La de
      `FM-20261221-006`, pagada antes de este cambio, pasó a `canceled` en su revisión de
      rutina.
- [ ] **PSE no se ha podido probar: el sandbox no entrega la página del banco**
      (2026-12-21). En `FM-20261221-005`, al escoger el banco, Mercado Pago mostró
      «No pudimos procesar tu pago» y no registró ningún pago. Por la API directa
      falla también, con el cuerpo de su documentación, URL de regreso `https` y tres
      bancos (`1051`, `1007`, `1009`): ninguno entregó la URL del banco, y los que
      terminaron quedaron en `processing_error`. Con `localhost` como regreso falla de
      inmediato, y sin URL la API no lo acepta. Otro equipo
      [reportó lo mismo](https://github.com/PurosBrothers/Kit-Pagos-Colombia---Tesis/pull/155)
      en octubre de 2026 y le funcionó con otra aplicación de la misma vendedora de
      prueba. Probarlo así, o con una compra real pequeña en producción antes de
      ofrecerlo.
- [ ] **Cómo reporta PSE un pago pendiente**, en la orden (`action_required`/
      `waiting_transfer` o `processing`) y en la búsqueda de pagos (`pending` o
      `in_process`), y qué pasa a los 20 minutos. Mientras aparezca en cualquiera de
      las dos, el cron no cancela; hay que ver que aparezca. En la orden, el
      `reference_id` de PSE llegó con un código que no es el número de operación.
- [ ] Si un pago con PSE se puede reembolsar y cómo queda la orden.
- [ ] Si la compradora necesita cuenta de Mercado Pago para pagar, y el monto
      mínimo en COP.
- [x] **`auto_return` devuelve al comprador** a `/checkout/pago` con el pago aprobado
      (2026-12-21, `FM-20261221-006`). Mercado Pago conserva `pedido` y `llave` y agrega
      los suyos (`status`, `payment_id`, `external_reference`…). La página no debe
      creerles, porque cualquiera los puede escribir: el estado sale de
      `GET /orders/:id/pago`.
- [x] Que `api.mercadopago.com` pase por Netskope desde `wrangler dev`: el Worker
      local crea la orden y la consulta sin problema (2026-12-18).
- [x] **Cómo se reporta un reembolso parcial** (2026-12-21). Se devolvieron $20.000 de
      los $52.000 de `FM-20261221-003` desde el panel de la vendedora. En la búsqueda,
      el pago sigue en `approved` con detalle `partially_refunded`,
      `transaction_amount_refunded: 20000` y un `date_last_updated` nuevo. La orden no
      muestra nada y sigue en `created`: lo reembolsado se lee solo de la búsqueda. El
      pedido siguió en `pago_confirmado` y el pago quedó `realizado` / `excedido`,
      porque nadie había registrado que se debía.
- [x] **Cómo se reporta un reembolso total** (2026-12-21). El pago de
      `FM-20261221-005` pasó a `refunded`, con `transaction_amount_refunded: 52000`, y el
      caso, de `abierto` a `resuelto`.
- [x] **Dos reembolsos parciales del mismo pago llegan acumulados** (2026-12-21). A los
      $20.000 de `FM-20261221-003` se sumaron otros $5.000: el pago quedó con
      `transaction_amount_refunded: 25000` y dos entradas en `refunds`, y la base guardó
      $25.000, no la suma de las dos lecturas. El pedido siguió en `pago_confirmado`.
- [ ] **Contracargos y reclamos.** Qué estado toma el pago y la orden ante un
      contracargo o un reclamo, y si llega un aviso del webhook. Hoy aparece
      como `pago_aplicado_cambio`, con una alerta crítica.
- [ ] **Avisos de pagos.** Que Mercado Pago mande el tópico `payment` para un pago de
      Checkout Pro con Orders, llegue o no a la orden. La firma de ese tópico sí valida
      (2026-12-22): el 2026-12-23 llegó uno de otra operación de la cuenta, que no trae el
      número de un pedido, y se ignoró sin error.
- [x] **Una compra real con tarjeta y su reembolso** (2026-12-23, `FM-20261223-001`, Visa
      crédito, $52.000). El aviso de la orden la confirmó una sola vez, con un solo correo, y
      el del reembolso la dejó devuelta por el total. Descontaron lo mismo que en el sandbox:
      $2.990 de comisión, $780 de retención en la fuente y $215 de ICA, para un neto de
      $48.014 (cifras redondeadas). **El reembolso total devolvió también la comisión y las retenciones.** Como el
      pedido no se canceló antes, abrió `reembolso_excedido`, que se cerró sola al
      registrar lo adeudado.
- [x] **Qué fecha se mueve** (2026-12-21). El `last_updated_date` de la orden no cambia
      con un pago ni con un reembolso que no le llegan; el `date_last_updated` del pago
      sí. Por eso la fecha de la respuesta es la más nueva de las dos.
