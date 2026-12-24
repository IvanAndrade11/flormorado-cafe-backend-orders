# ☕ Flormorado Café — Backend de Pedidos

> Servicio que recibe los pedidos del checkout de [flormoradocafe.com](https://flormoradocafe.com), los guarda junto con el registro del cliente, le indica cómo pagar y envía las confirmaciones. Desplegado en Cloudflare Workers.

---

## 📋 Tabla de contenido

- [Descripción del proyecto](#-descripción-del-proyecto)
- [Estado actual](#-estado-actual)
- [Tecnologías principales](#️-tecnologías-principales)
- [Arquitectura del proyecto](#️-arquitectura-del-proyecto)
- [Datos y consentimiento](#-datos-y-consentimiento)
- [Seguridad](#-seguridad)
- [Requisitos previos](#-requisitos-previos)
- [Instalación y configuración](#-instalación-y-configuración)
- [Variables de entorno](#-variables-de-entorno)
- [Scripts disponibles](#-scripts-disponibles)
- [Endpoints](#-endpoints)
- [Despliegue](#-despliegue)
- [Licencia](#-licencia)
- [Autor](#-autor)

---

## 🧾 Descripción del proyecto

El checkout del frontend recolectaba toda la información de un pedido (contacto, entrega y método de pago) pero no tenía a dónde enviarla: al confirmar, el pedido no se guardaba ni se notificaba a nadie. Este servicio cierra ese ciclo.

El negocio cobra de tres formas: **contraentrega**, **llave BRE-B** y, desde `FMC-0049`, **tarjeta, PSE o Transferencia con Bancolombia, con Mercado Pago**. Las dos primeras no tienen cobro en línea; la tercera se paga en la página de Mercado Pago, así que los datos de la tarjeta nunca pasan por este servicio. Lo que hace el servicio es:

- **Recibir y validar** el pedido. El total se recalcula con los precios del catálogo que publica la tienda en `/catalogo.json`, nunca con los que manda el navegador, y se rechazan productos agotados o carritos con precios viejos.
- **Guardarlo** en D1 antes de intentar cualquier notificación, para que un fallo de correo nunca signifique un pedido perdido.
- **Registrar al cliente** en una ficha por su documento, con su consentimiento vigente para recibir novedades.
- **Ligar el pedido a la cuenta del cliente**, si la tiene: una cuenta es un correo verificado con un código, sin contraseña.
- **Cobrar una suscripción mensual** (`FMC-0049`): el mismo café cada mes con 10 % menos y cobro automático en Mercado Pago. Cada cobro aprobado crea un pedido normal, ya pagado, y el cliente la pausa o la cancela cuando quiera desde su cuenta.
- **Indicar cómo pagar** por BRE-B: la llave y el titular de la empresa van en la respuesta y en el correo.
- **Cobrar con Mercado Pago** (`FMC-0049`, Checkout Pro vía Orders API): abre una sola orden de pago por pedido, confirma el pago por el webhook, el regreso del comprador o el cron, cancela a las 26 horas el pedido que nunca se pagó sin tocar uno con un PSE en curso, y lleva el rastro de los reembolsos, que se hacen a mano en Mercado Pago, como movimientos que no se editan. El cron de pagos revisa solo lo que le toca, con un calendario por pedido y un presupuesto que no pasa de los límites del plan gratuito. Los correos que dependen del pago salen por un outbox con reintentos, y el comprador que dejó su pedido sin pagar recibe un recordatorio con el enlace para volver a su pago. Detalle en [`docs/mercadoPago.md`](docs/mercadoPago.md).
- **Notificar** al cliente por correo y al negocio con un resumen cada hora, de 8am a 8pm.
- **Recibir mensajes de contacto** del formulario de la página de contacto, guardarlos y reenviarlos al correo del negocio, con el correo del cliente como `reply-to`.
- **Avisar de lo que no se arregla solo** (`FMC-0049`): un pago aprobado que no llegó a su pedido, un cambio en un pedido ya pagado, un reembolso que no cuadra o un cron de pagos detenido abren una alerta en el panel, y las críticas salen además por correo.
- **Exponer el panel de control** (`/admin/*`): pedidos, clientes, alertas y mensajes de contacto en JSON, protegidos por clave, para que el frontend los muestre en tablas.

---

## 🚦 Estado actual

El plan completo, con el avance por paso, vive en el [plan de trabajo](https://claude.ai/artifact/MsUsnwAystaxbEacBtdvfK).

| Fase | Alcance                                        | Estado                |
| ---- | ---------------------------------------------- | --------------------- |
| 1    | Andamiaje, tooling, CI y documentación         | ✅ Completa           |
| 2    | Núcleo del pedido y base de datos D1           | ✅ Completa           |
| 3    | Correo al cliente y resumen al negocio         | ✅ Completa           |
| 4    | Panel de control de pedidos (`FMC-0020`)       | ✅ Endpoints listos — la interfaz vive en el frontend |
| 5    | Conexión con el checkout del frontend          | ✅ PR en revisión     |
| 6    | Clientes y pago con BRE-B (`FMC-0017`)         | ✅ Completa — llave y QR definitivos (`FMC-0026`) |
| 7    | Canal de WhatsApp por la API de Meta (`FMC-0024`) | 🚫 Descartado — Meta no aprobó la verificación del negocio |
| 8    | Endurecimiento: límite de tasa, Turnstile y alertas (`FMC-0021`) | 🔨 En curso |

Pago con tarjeta, PSE o Bancolombia por Mercado Pago (`FMC-0049`): 🔨 en curso. La primera entrega, las compras sueltas, está en producción desde el 2026-12-22 con su flag apagado; la segunda, la suscripción mensual, tiene listos el backend y la tienda, y faltan las pruebas con Mercado Pago.

Fuera del plan por fases: el endpoint `POST /contact` (`FMC-0019`), que guarda y reenvía los mensajes del formulario de contacto del frontend al correo del negocio. ✅ Completo.

También fuera del plan por fases (`FMC-0030`): actualización de `zod`/`hono` por vulnerabilidades reportadas en `npm audit`, reducción de vulnerabilidades en dependencias de desarrollo, y la prueba de contrato cruzado con el frontend (ver [Scripts disponibles](#-scripts-disponibles) y [`docs/pruebas-cruzadas.md`](docs/pruebas-cruzadas.md)). ✅ Completo.

---

## 🛠️ Tecnologías principales

| Categoría          | Tecnología                                                     |
| ------------------ | -------------------------------------------------------------- |
| **Runtime**        | Cloudflare Workers                                             |
| **Framework HTTP** | Hono 4                                                         |
| **Lenguaje**       | TypeScript 5 (strict)                                          |
| **Validación**     | Zod 4                                                          |
| **Base de datos**  | Cloudflare D1 (SQLite), con migraciones versionadas            |
| **Catálogo**       | `/catalogo.json` que publica la tienda, validado en ejecución  |
| **Correo**         | Resend                                                         |
| **Formateo**       | Prettier                                                       |
| **Linter**         | ESLint 10 (flat config) + typescript-eslint                    |
| **Testing**        | Vitest                                                         |
| **CI/CD**          | GitHub Actions: 5 checks en cada PR y despliegue al mezclar a `main` |

---

## 🏗️ Arquitectura del proyecto

Servicio HTTP en capas separadas por responsabilidad, siguiendo la misma organización del frontend (barriles `index.ts`, tipos aparte, constantes en `utils`).

```
src/
├── index.ts          → app de Hono, CORS y crons (resumen y alertas cada hora; pagos cada 15 min)
├── middleware/        → adminAuth (clave del panel) y rateLimit (límite por IP)
├── routes/            → health, orders, contact, account, accountSubscriptions, admin*, webhooks
├── schemas/           → validación Zod del pedido, el contacto, la suscripción, el catálogo y el panel
├── services/          → orders (D1), customers, contactMessages, catalog, payments, resend, digest, alerts, turnstile, mercadoPago (API de Orders), mpOrders (pagos de pedidos), mpRefunds y refundMovements (reembolsos y sus movimientos), paymentAlerts (alertas de pagos), mpSchedule (calendario de conciliación), paymentsCron y cronBudget (cron de pagos y su presupuesto), outbox y paymentEmails (correos con reintento), paymentReminders (recordatorio al comprador), subscriptions (alta y consultas de una suscripción), subscriptionSync (su estado, sus cobros y sus cambios) y subscriptionEmails
├── templates/         → correo al cliente, aviso de contacto, resumen y avisos al negocio
├── types/             → bindings del Worker
└── utils/constants/   → ciudades, estados, reglas de precio y de la suscripción
migrations/            → esquema de D1, una migración por cambio
```

**Orden de las operaciones de un pedido:** validar → recalcular el total con el catálogo → guardar cliente, pedido y líneas en un solo lote → responder → notificar en segundo plano.

**Alias de rutas:** `@/*` → `src/*`, declarado en `tsconfig.json` y en `vitest.config.mts`. Si se cambia, hay que actualizar los dos.

---

## 🔏 Datos y consentimiento

La tabla `customers` guarda datos personales con fines comerciales, así que aplica la **Ley 1581 de 2012**: el consentimiento debe ser previo, expreso e informado, y hay que poder probarlo.

- **Ficha:** su llave es el documento (tipo y número), que llega en todos los pedidos y no cambia. Cada pedido actualiza la ficha con los datos más recientes; los celulares y correos anteriores se ven en el panel, sacados de los pedidos (`FMC-0053`).
- **Consentimiento vigente:** lo define el último pedido. Si el cliente vuelve a comprar sin marcar la casilla de novedades, deja de recibirlas. `marketing_updated_at` solo se mueve cuando ese valor cambia.
- **Prueba:** cada pedido guarda si el cliente marcó la casilla (`whatsapp_opt_in`) y qué versión del texto vio (`marketing_consent_version`).
- **Lo derivable no se guarda:** número de pedidos, total comprado, fechas de compra y los celulares y correos usados se calculan desde `orders`.

### Cuentas de cliente (`FMC-0053`)

La regla es separar **lo que se prueba** de **lo que se declara**. El celular y el documento los escribe el cliente, y cualquiera puede escribir los de otra persona; lo único que se prueba es el correo, con un código de 6 dígitos.

- **La cuenta es un correo verificado.** Se crea la primera vez que alguien verifica un código: no hay registro aparte ni contraseña. La ficha y la cuenta son cosas distintas: una cuenta puede comprar para varias fichas y una ficha puede tener varias cuentas.
- **Cómo se liga un pedido a una cuenta:** si se hizo con la sesión iniciada, a esa cuenta, aunque el correo escrito sea otro. Si no, a la cuenta cuyo correo coincide. Al verificar un correo, la cuenta reclama los pedidos de invitado hechos con él que no tenían dueño.
- **Cambio de correo:** desde la cuenta, con un código que llega al correo nuevo. Queda el historial de correos, se cierran las demás sesiones y el correo anterior recibe un aviso.
- **Riesgo aceptado:** quien reciba una dirección que antes fue de otra persona (un correo reciclado) reclama los pedidos de invitado sin dueño hechos con ella, pero nunca los que ya tenía una cuenta.
- **Supresión:** suprimir una ficha también anonimiza las cuentas que hicieron sus pedidos. Si la persona vuelve con el mismo correo, empieza con una cuenta nueva y vacía. Con una suscripción sin cancelar no se puede suprimir (`FMC-0049`): Mercado Pago le seguiría cobrando.
- **Novedades por WhatsApp, a mano (`FMC-0024`).** Meta no aprobó la verificación del negocio, así que no hay envío automático por la API. La casilla de novedades y el consentimiento siguen igual, pero las novedades las manda el negocio desde su celular con la app de WhatsApp, usando la lista de clientes del panel (filtro «Autorizadas»). Por eso el consentimiento sigue versionado y revocable desde el panel.
- **Columnas que ya nada usa:** `orders.bre_key` (la llave BRE-B que escribía el cliente, que el checkout dejó de pedir en `FMC-0025`; los pedidos anteriores la conservan), `orders.notify_whatsapp` (la casilla «confirmación también por WhatsApp», retirada) y `orders.whatsapp_status` (el estado del envío por la API). Siguen en la base porque quitar una columna no es aditivo; se borran en una migración posterior si hace falta.

---

## 🛡️ Seguridad

El endpoint queda expuesto en internet, así que esta capa evita que alguien lo use para mandar correos a nombre de Flormorado, llenar la base de datos de pedidos falsos o agotar las cuotas gratuitas.

| Amenaza | Defensa |
| ------- | ------- |
| Bots que crean pedidos o mensajes en serie | **Turnstile** (captcha de Cloudflare, gratis) en `/orders` y `/contact`; el servidor verifica el token con `siteverify` |
| Ráfagas desde una misma IP | **Límite de tasa** por IP: 10 pedidos, 5 mensajes de contacto y 30 llamadas al panel por minuto |
| Usar el checkout para llenar de correos el buzón de un tercero | Límite de 3 pedidos por minuto **por correo del cliente**, además del de IP |
| Abrir la cuenta de otra persona sabiendo su celular o su documento | La cuenta solo se abre con un código enviado a su correo; el celular y el documento no dan acceso a nada (`FMC-0053`) |
| Adivinar un código de 6 dígitos con peticiones simultáneas | Cada intento se gasta en una sola instrucción antes de comparar: 5 intentos por código, lleguen como lleguen (`FMC-0055`) |
| Adivinar un código pidiendo códigos nuevos sin fin | Máximo 3 códigos por correo cada 24 horas, o sea 15 intentos al día (`FMC-0056`). Un código cuyo correo no salió se borra en vez de quedar vivo para adivinarlo |
| Agotar la cuota de 100 correos diarios de Resend con códigos | Máximo 30 códigos de cuenta por día UTC entre todos los correos, el mismo día con que cuenta Resend: los pedidos, el resumen y las alertas siempre tienen cupo (`FMC-0056`) |
| Averiguar si un correo es cliente | `/account/login` y `/account/email` responden igual tenga o no cuenta ese correo; `correo_en_uso` solo lo ve quien ya recibió el código |
| Una sesión robada | El negocio la cierra con «Cerrar sesiones» en el panel, y cambiar el correo cierra las demás sesiones |
| Adivinar la clave del panel a fuerza bruta | Límite por IP antes de verificar la clave, y comparación en tiempo constante que tampoco filtra el largo |
| Cuerpos gigantes | Tope de 32 KB antes de leer el JSON |
| Datos personales en cachés | `Cache-Control: no-store` en `/admin/*` |
| Respuestas interpretadas por el navegador | Encabezados de `secureHeaders` de Hono (`nosniff`, `Referrer-Policy`, …) y errores en JSON sin detalles internos |
| Fallos de notificación que nadie ve | Aviso al negocio por correo (ver abajo) y marca en el panel |

**Turnstile es opcional por configuración.** Sin `TURNSTILE_SECRET_KEY` no se exige el token, y así el backend puede publicarse antes que el frontend (que se despliega a mano) sin rechazar los pedidos de la tienda que todavía no lo manda. Con el secreto puesto: token ausente, vencido o reutilizado responde `403` y queda en el log como `turnstile_rechazado`; si Cloudflare no responde (5xx o red) o el secreto está mal configurado, se deja pasar y se registra el error (perder una venta es peor que un rato sin verificar). Un token vale una sola vez, pero el frontend reintenta con el mismo cuando falla la red, así que la verificación se hace con la llave de idempotencia del pedido: Cloudflare devuelve el resultado original en vez de "token ya usado".

**Cloudflare exige que esa llave sea un UUID** y `verifyTurnstile` la convierte él mismo (`FMC-0055`). Las rutas de cuenta mandaban un texto que no lo era, Cloudflare respondía `400` y el código lo tomaba por una caída: de `FMC-0048` a `FMC-0055` el ingreso y el cambio de correo aceptaron cualquier token. Ahora la decisión sale del cuerpo de la respuesta y no del código HTTP.

**Los límites de tasa son una capa contra el abuso, no contabilidad exacta.** Cloudflare los cuenta por ubicación y de forma eventualmente consistente, y el código falla abierto si el binding falta o no responde. Las cifras son generosas porque muchos clientes comparten IP (datos móviles, oficinas). Van definidas en `wrangler.toml`; `period` solo admite 10 o 60 segundos.

**Dependencias.** `npm audit` se revisa periódicamente; las vulnerabilidades con parche disponible se resuelven con `npm update`/`npm audit fix` dentro del rango ya declarado en `package.json` (último paso, `FMC-0030`: `zod` por agotamiento de memoria validando colecciones sobredimensionadas, CVSS 7.5, y `hono` por un bypass de middleware en `serveStatic` que este servicio no usa). Lo que queda tras `npm audit fix` sin `--force` son vulnerabilidades moderadas en herramientas de desarrollo (cadena de ESLint/typescript-eslint), que nunca llegan al Worker desplegado.

**Alerta de notificaciones fallidas.** El cron de cada hora, además del resumen de pedidos, revisa pedidos y mensajes cuyo correo falló, o que llevan más de 30 minutos en `pendiente` —el envío corre en segundo plano y un Worker cortado deja el estado sin actualizar—, y manda **un solo correo** al negocio con la lista. Desde `FMC-0049` incluye también los avisos de Mercado Pago al negocio que el outbox dio por fallidos tras 5 intentos; una confirmación de pago que se está reintentando dice `reintentando: …` y no alerta hasta agotar los intentos. `failure_alerted` (migración `0007`) evita repetir el aviso y solo se marca cuando el correo salió: si el fallo es de Resend, el aviso se reintenta la hora siguiente. Las filas anteriores a la migración se dan por avisadas. En el panel, la lista de pedidos y la de mensajes marcan esos casos con «Notificación fallida».

---

## 📋 Requisitos previos

- **Node.js** 22 o superior
- **npm** 10 o superior
- Una cuenta de [Cloudflare](https://dash.cloudflare.com) (plan Free)

---

## ⚙️ Instalación y configuración

```bash
npm install
npx wrangler login
npx wrangler d1 migrations apply flormorado-orders --local
npm start
```

Queda escuchando en `http://localhost:8787`. Para probarlo junto con el frontend en local, `.dev.vars` debe incluir `ALLOWED_ORIGINS=http://localhost:3000`. El catálogo se lee de producción; para probar uno sin desplegar, `.dev.vars` puede llevar `CATALOG_URL=http://localhost:4321/catalogo.json` con la tienda corriendo en local.

---

## 🔐 Variables de entorno

Los **secretos** viven en el almacén de Cloudflare y se cargan con `npx wrangler secret put NOMBRE`. Las **variables** van en `wrangler.toml` a propósito: son públicas, y tenerlas en git deja rastro de cada cambio. Para desarrollo local, los secretos van en `.dev.vars` (ignorado por git).

| Nombre                     | Tipo     | Descripción                                             |
| -------------------------- | -------- | ------------------------------------------------------- |
| `DB`                       | Binding  | Base D1 `flormorado-orders`                             |
| `RESEND_API_KEY`           | Secreto  | API key de Resend                                       |
| `ORDERS_EMAIL_TO`          | Secreto  | Buzón de la empresa que recibe el resumen y los mensajes de `/contact` |
| `ORDERS_EMAIL_FROM`        | Variable | Remitente verificado (`info@flormoradocafe.com`)     |
| `ALLOWED_ORIGINS`          | Variable | Orígenes autorizados por CORS, separados por coma       |
| `BREB_KEY`                 | Variable | Llave BRE-B de la empresa                               |
| `BREB_HOLDER`              | Variable | Titular que el cliente verá al confirmar la transferencia |
| `CATALOG_URL`              | Variable | Catálogo que publica la tienda, contra el que se verifica cada pedido (`FMC-0054`) |
| `ADMIN_PASSWORD`           | Secreto  | Clave del panel de pedidos — fase 4                     |
| `TURNSTILE_SECRET_KEY`     | Secreto  | Secreto del widget de Turnstile — fase 8. Opcional: sin él no se exige el token |
| `CUSTOMER_SESSION_SECRET`  | Secreto  | Firma el token de sesión de cuentas de cliente (`FMC-0048`). No cambia en `FMC-0053`: las sesiones abiertas siguen sirviendo |
| `MP_ACCESS_TOKEN`          | Secreto  | Access token de Mercado Pago (`FMC-0049`). Opcional: sin él, pagar con Mercado Pago responde `503` y nada más cambia |
| `MP_WEBHOOK_SECRET`        | Secreto  | Clave secreta de los webhooks de Mercado Pago. Opcional: sin ella se ignoran los avisos y confirman el regreso del comprador y el cron |
| `STORE_BASE_URL`           | Variable | Origen de la tienda, a donde vuelve el comprador desde Mercado Pago o desde el recordatorio de pago. En local, `http://localhost:4321` en `.dev.vars` |
| `ORDER_IP_LIMITER`, `ORDER_EMAIL_LIMITER`, `CONTACT_IP_LIMITER`, `ADMIN_IP_LIMITER`, `ACCOUNT_IP_LIMITER`, `ACCOUNT_EMAIL_LIMITER` | Binding | Limitadores de tasa de `wrangler.toml` (`[[ratelimits]]`) — fase 8 y `FMC-0048` |

---

## 📜 Scripts disponibles

| Script                   | Descripción                                          |
| ------------------------ | ---------------------------------------------------- |
| `npm start`              | Servidor de desarrollo local con recarga             |
| `npm run build`          | Compila el bundle sin desplegar (lo que corre el CI) |
| `npm run deploy`         | Despliega el Worker a Cloudflare                     |
| `npm run lint`           | ESLint sobre `src/**/*.ts`                           |
| `npm run lint:fix`       | ESLint con `--fix`                                   |
| `npm run prettier`       | Formatea el código                                   |
| `npm run prettier:check` | Verifica el formato sin escribir                     |
| `npm test`               | Corre la suite de pruebas una vez                    |
| `npm run test:watch`     | Pruebas en modo watch                                |
| `npx tsc --noEmit`       | Verificación de tipos sin emitir archivos            |

Para correr un solo archivo de pruebas: `npx vitest run src/services/orders.test.ts`

`npm run test:contract` corre aparte la prueba de contrato que cruza este repo con el frontend — no la incluye `npm test`/CI, y necesita que `flormorado-cafe-frontend-react-app` esté clonado al lado de este. Detalles en [`docs/pruebas-cruzadas.md`](docs/pruebas-cruzadas.md).

---

## 🔌 Endpoints

| Método | Ruta      | Descripción                                                     |
| ------ | --------- | --------------------------------------------------------------- |
| `GET`  | `/health` | Verifica que el servicio está arriba. Abierto a cualquier origen |
| `POST` | `/orders` | Crea un pedido. Solo acepta llamadas desde los orígenes autorizados. Con `Authorization: Bearer <token>` de una cuenta, el pedido queda en esa cuenta; un token inválido se ignora y el pedido se crea igual |
| `GET`  | `/orders/:id/pago?llave=<idempotencyKey>` | Estado del pago de un pedido de Mercado Pago, para la página a la que vuelve el comprador: `{pedido, estado, estadoPago, total, pagoUrl, pagoVence}`. `estadoPago` es `aprobado`, `pendiente`, `rechazado` o `sin_pago`; `pagoUrl` trae el enlace de la misma orden para reintentar cuando aplica (`null` si Mercado Pago no respondió completo, porque el pedido podría estar pagado), y `pagoVence` hasta cuándo se puede empezar a pagar. Consulta a Mercado Pago mientras el pedido siga sin pagar. Con otra llave o un pedido de otro método responde `404` |
| `POST` | `/webhooks/mercadopago` | Avisos de Mercado Pago sobre órdenes (tópico `order`), pagos (`payment`) y suscripciones (`subscription_preapproval` y `subscription_authorized_payment`). Verifica la firma y responde siempre `200`; lo demás se consulta en segundo plano. Sin CORS: llama el servidor de Mercado Pago |
| `POST` | `/contact` | Guarda y reenvía un mensaje del formulario de contacto al correo del negocio. Devuelve `radicado` y `fecha`, que la Ley 1480 exige entregarle al cliente por cada PQR. Solo acepta llamadas desde los orígenes autorizados |
| `GET`  | `/admin/orders` | Lista pedidos (`limit`, `offset`, `status`, `reembolso` y `q`, que busca por número de pedido, documento, celular, correo o nombre completo). `reembolso` es la situación del reembolso de algún pago: `abierto`, `por_verificar`, `resuelto` o `excedido`, o `pendiente` para todos los que faltan por cerrar. `alertas=1` deja solo los que tienen alguna alerta abierta. Cada fila trae `refunds_pending` y `alerts_open`. Requiere `Authorization: Bearer <ADMIN_PASSWORD>` |
| `GET`  | `/admin/orders/:id` | Detalle de un pedido: productos, historial de estado y notificaciones; en Mercado Pago, además, `payments` (con su reembolso derivado), `refundMovements`, `refundHistory` y `alerts` (las abiertas) |
| `PATCH` | `/admin/orders/:id/status` | Cambia el estado del pedido, validando la transición según el método de pago |
| `POST` | `/admin/orders/:id/payments/:paymentId/movements` | Registra un movimiento de reembolso (`tipo`: `adeudado`, `declarado_mp`, `devuelto_fuera`, `condonado` o `intento_fallido`) o corrige uno (`corrige`). Lleva `version`, el `mp_state_stamp` del pedido. Devuelve `movimiento`, `situacion` y `saldo` |
| `GET`  | `/admin/alerts` | Lista las alertas de pagos (`estado`: `abiertas`, `cerradas` o `todas`; `limit`, `offset`). Devuelve `alertas`, `total`, `abiertas` y `sinVer` |
| `PATCH` | `/admin/alerts/:id/acknowledge` | Marca una alerta como vista, sin cerrarla |
| `PATCH` | `/admin/alerts/:id/resolve` | Cierra una alerta de evento con una `nota`. Las de condición las cierra el cron |
| `GET`  | `/admin/subscriptions` | Lista las suscripciones (`limit`, `offset`, `estado` = `pendiente`, `activa`, `pausada` o `cancelada`, y `q`, que busca por número, documento, celular, correo o nombre completo). Cada fila trae `deliveries` (entregas hechas) y `agotado` (su café está sin stock; `null` si no se pudo leer el catálogo) |
| `GET`  | `/admin/subscriptions/:id` | Detalle de una suscripción: `suscripcion`, `cobros` (con el pedido que creó cada uno) y `eventos` (qué cambió, cuándo y quién) |
| `PATCH` | `/admin/subscriptions/:id` | Cambia una suscripción a nombre del negocio, con el mismo cuerpo que la ruta de la cuenta. Devuelve el detalle |
| `GET`  | `/admin/customers` | Lista fichas con pedidos y total comprado calculados desde `orders` (`limit`, `offset`, `marketing` = `1` autorizadas o `0` de baja, y `q`, que busca por nombre completo, documento, y cualquier celular o correo usado en sus pedidos o en sus cuentas) |
| `GET`  | `/admin/customers/:id` | Detalle de una ficha: sus datos, su historial de pedidos con lo que respondió en la casilla de novedades (prueba del consentimiento), los `celulares` y `correos` que ha usado y las `cuentas` que hicieron sus pedidos, con sus correos anteriores |
| `PATCH` | `/admin/customers/:id/opt-out` | Da de baja las novedades de un cliente (Ley 1581) |
| `PATCH` | `/admin/customers/:id/suppress` | Atiende una solicitud de supresión: anonimiza la ficha y las cuentas que hicieron sus pedidos, y borra los mensajes de contacto de todos sus correos. Devuelve `mensajesBorrados` y `cuentasCerradas`. Los pedidos se conservan (soporte contable). Con una suscripción sin cancelar responde `409` |
| `PATCH` | `/admin/accounts/:id/close-sessions` | Cierra todas las sesiones de una cuenta y descarta sus códigos pendientes. La cuenta, la ficha y los pedidos no cambian |
| `GET`  | `/admin/contact-messages` | Lista los mensajes del formulario de contacto, los más recientes primero (`limit`, `offset`; devuelve `total`, `FMC-0055`) |
| `PATCH` | `/admin/contact-messages/:id/status` | Marca un mensaje como `atendido` o `nuevo` |
| `POST` | `/account/login` | Manda un código de 6 dígitos al correo dado, tenga o no cuenta. Responde lo mismo en los dos casos: `{enviado, codigosRestantes}`, y con `codigosRestantes` en 0 también `alcance` y `disponibleDesde` |
| `POST` | `/account/register` | Alias de `/account/login`, para la tienda anterior a `FMC-0053`; el `phone` que manda se ignora |
| `POST` | `/account/verify` | Verifica el código, crea la cuenta si no existía, reclama los pedidos de invitado de ese correo y devuelve el token de sesión (`Bearer`, 14 días) |
| `GET`  | `/account/me` | Correo de la cuenta y, para precargar el checkout, nombre, apellido, celular y ciudad de su último pedido. Requiere `Authorization: Bearer <token>`. Devuelve un token renovado |
| `GET`  | `/account/orders` | Historial de pedidos de la cuenta, con cómo va el pago de los de Mercado Pago sin pagar (`payment_state`) y el medio con que se pagaron los demás (`paid_method_type`, `paid_method_id`). Con `limit` (hasta 50) y `offset` va por partes; sin `limit` van todos. `total` trae cuántos son. Requiere `Authorization: Bearer <token>`. Devuelve un token renovado |
| `GET`  | `/account/orders/:id` | Detalle de un pedido de la cuenta: productos, desglose del total y dirección de entrega, y con qué llave y hasta cuándo se puede retomar su pago (`payment_key`, `payment_expires_at`). Requiere `Authorization: Bearer <token>`. Devuelve un token renovado |
| `POST` | `/account/subscriptions` | Crea una suscripción mensual y devuelve `{token, suscripcion, autorizarUrl}`; `autorizarUrl` es donde el cliente escribe su tarjeta (`null` si Mercado Pago no respondió). Con la misma llave de idempotencia devuelve la que ya creó, con `yaExistia: true`. Requiere `Authorization: Bearer <token>` |
| `GET`  | `/account/subscriptions` | Las suscripciones de la cuenta, sin las que nunca empezaron; una con la tarjeta rechazada sí sale, hasta que el cliente cree otra. Requiere `Authorization: Bearer <token>`. Devuelve un token renovado |
| `GET`  | `/account/subscriptions/:id` | Una suscripción con sus `cobros`, el pedido de cada uno y su `historial`: cuándo se activó, pausó, reanudó o canceló, y quién lo hizo. Mientras siga `pendiente` consulta a Mercado Pago y trae `autorizarUrl`. Requiere `Authorization: Bearer <token>`. Devuelve un token renovado |
| `PATCH` | `/account/subscriptions/:id` | `{accion: "pausar"}`, `"reanudar"` o `"cancelar"`; o `{accion: "actualizar"}` con lo que cambie entre `grinding`, `phone`, `delivery` y `productId` (solo por un café con el mismo cobro mensual). Requiere `Authorization: Bearer <token>`. Devuelve un token renovado |
| `POST` | `/account/email` | Pide el cambio de correo: manda un código al correo nuevo. Requiere `Authorization: Bearer <token>` |
| `POST` | `/account/email/verify` | Verifica el código del cambio, cambia el correo, cierra las demás sesiones, avisa al correo anterior y devuelve `{token, correo}`. Requiere `Authorization: Bearer <token>` |

`POST /orders`, `POST /contact`, `POST /account/login` (y su alias `/register`) y `POST /account/email` aceptan el encabezado opcional `X-Turnstile-Token` con el token del widget de Turnstile; se exige solo cuando existe `TURNSTILE_SECRET_KEY`. Ver [Seguridad](#-seguridad).

Respuestas de `POST /orders`:

| Código | Cuándo                                                                                   |
| ------ | ---------------------------------------------------------------------------------------- |
| `201`  | Pedido creado. Incluye `orderId`, `total` y, si paga por BRE-B, `instruccionesPago`; si paga con Mercado Pago, `pagoUrl` (`null` si la pasarela no respondió) |
| `200`  | La llave de idempotencia ya creó un pedido: se devuelve ese mismo, con `yaExistia: true` |
| `400`  | Datos inválidos, con el detalle por campo                                                |
| `403`  | Turnstile rechazó el token (o no llegó y es obligatorio): `verificacion_fallida`         |
| `409`  | Carrito desactualizado: producto agotado, inexistente o con precio distinto              |
| `413`  | El cuerpo pesa más de 32 KB                                                              |
| `429`  | Demasiadas peticiones desde la misma IP o para el mismo correo. Lleva `Retry-After: 60`  |
| `503`  | `pasarela_no_disponible` (Mercado Pago sin configurar), `catalogo_no_disponible` (Mercado Pago no cobra sin precios verificados) o `no_se_pudo_registrar` |

Respuestas de `POST /contact`:

| Código | Cuándo |
| ------ | ------ |
| `201`  | Mensaje guardado y reenviado al correo del negocio (`ORDERS_EMAIL_TO`), con el correo del cliente como `reply-to` |
| `400`  | Datos inválidos, con el detalle por campo |
| `403`  | Turnstile rechazó el token (o no llegó y es obligatorio) |
| `413` / `429` | Cuerpo de más de 32 KB / demasiadas peticiones desde la misma IP |
| `502`  | El mensaje ya quedó guardado, pero Resend no pudo enviarlo: se devuelve un error para que el frontend reintente. Un reintento con el mismo correo y texto reutiliza el mensaje guardado en vez de duplicarlo |

Respuestas de `/admin/*`:

| Código | Cuándo |
| ------ | ------ |
| `401`  | Falta el header `Authorization: Bearer <clave>` o la clave no coincide con `ADMIN_PASSWORD` |
| `429`  | Más de 30 peticiones por minuto desde la misma IP, antes de verificar la clave |
| `400`  | Datos inválidos |
| `404`  | El pedido, pago, movimiento, cliente, alerta o mensaje no existe |
| `409`  | `PATCH .../orders/:id/status` con una transición que no aplica al estado o método de pago actuales; la respuesta incluye `permitidos` con los estados válidos. Si otro cambio de estado llegó en medio, `permitidos` viene vacío y hay que recargar el pedido (`FMC-0055`) |
| `409`  | `POST .../movements`: el pedido cambió desde que se cargó (`pedido_cambio`), el movimiento devolvería de más (`saldo_proyectado_negativo`, con las cifras; se acepta con `confirmar: true`), o no aplica (`monto_supera_pago`, `correccion_negativa`, `correccion_invalida`, `sin_reembolso_abierto`, `pago_no_cobrado`) |
| `409`  | `PATCH .../customers/:id/suppress` con una suscripción sin cancelar (`suscripcion_activa`, con sus números en `suscripciones`) |
| `409` / `503` | `PATCH .../subscriptions/:id`: los mismos casos que la ruta de la cuenta |
| `409`  | `PATCH .../alerts/:id/resolve` con una alerta que cierra el cron (`alerta_de_condicion`) o que ya estaba cerrada (`alerta_cerrada`) |

Respuestas de `/account/*`:

| Código | Cuándo |
| ------ | ------ |
| `400`  | Datos inválidos, con el detalle por campo, o `/account/email` con el mismo correo que ya tiene la cuenta (`mismo_correo`) |
| `401`  | Una ruta con sesión sin `Authorization: Bearer <token>` válido (`no_autorizado`), o el código no coincidió (`codigo_incorrecto`, con `intentosRestantes`) |
| `403`  | Turnstile rechazó el token (o no llegó y es obligatorio) |
| `404`  | `/account/orders/:id` con un pedido que no existe o no es de esa cuenta (`pedido_no_encontrado`). `/account/login` nunca responde 404 |
| `404`  | `/account/subscriptions/:id` con una suscripción que no existe o no es de esa cuenta (`suscripcion_no_encontrada`) |
| `409`  | `/account/email/verify` con un correo que ya es de otra cuenta (`correo_en_uso`) |
| `409`  | Alta o cambio de una suscripción: `producto_inexistente`, `producto_agotado`, `producto_sin_suscripcion` o `monto_no_coincide` (con `actual`). En el alta, `limite_suscripciones`. En un cambio, `accion_invalida` (con `estado`) o `suscripcion_cambio`, que pide volver a cargarla |
| `503`  | Alta o cambio de una suscripción sin Mercado Pago (`pasarela_no_disponible`) o sin catálogo (`catalogo_no_disponible`). No se guardó ni cambió nada aquí |
| `410`  | El código ya no existe o venció (`codigo_no_encontrado` / `codigo_vencido`) |
| `429`  | Demasiadas peticiones desde la misma IP o para el mismo correo, demasiados intentos fallidos del código (`intentos_agotados`), o tope diario de códigos (`limite_diario`, con `alcance`: `correo` o `general`, y `disponibleDesde`) |
| `502`  | No se pudo enviar el código por correo |

---

## 🚀 Despliegue

El CI despliega solo: cada push a `main` corre los 5 checks y, si pasan, **aplica las migraciones pendientes de D1 y después publica el Worker**. Se hace desde GitHub Actions porque la red corporativa de la máquina de desarrollo bloquea la subida a Cloudflare.

- Si las migraciones fallan, el Worker no se publica y producción sigue con el código anterior.
- El token `CLOUDFLARE_API_TOKEN` necesita permiso de **D1: Edit** además de los de Workers.
- Cada migración debe ser **aditiva** (tablas nuevas, columnas que aceptan nulo): entre la migración y el deploy hay unos segundos en los que el código anterior corre contra el esquema nuevo.
- **Excepciones: `0012_customer_identity` (`FMC-0053`)** reconstruye `customers` con el documento como llave, y **`0014_mercado_pago` (`FMC-0049`)** reconstruye `orders` para sumar `mercado_pago` a su CHECK (y crea, aditivas, `mp_payments`, `refund_movements`, `mp_refund_history`, `outbox`, `cron_runs` y `alerts`). Las dos se autorizaron porque producción solo tenía datos de prueba, y antes de mezclar la `0014` se toma un marcador de D1 Time Travel. En la `0012`, un pedido con el código anterior falla en esos segundos; la `0014` sí aguanta, porque el código anterior no nombra ninguna columna que sale. No son un precedente: con datos reales, un cambio así se hace en dos pasos.
- **`FMC-0053` se mezcla aquí primero y la tienda se despliega después.** La tienda anterior funciona con este backend (`/register` es alias de `/login` y las respuestas conservan su forma), pero la nueva necesita el encabezado `Authorization` en `/orders` y las rutas de cambio de correo.
- **`FMC-0054` va al revés: primero se despliega la tienda y después se mezcla aquí.** Este backend lee el catálogo de `/catalogo.json`, que publica la tienda; si se mezcla antes, los pedidos entran sin precio verificado hasta el deploy de la tienda. Unos días después de confirmar que los pedidos entran con precio verificado, se borran el secreto `CONFIGCAT_SDK_KEY` y el flag `storeProducts` de ConfigCat.
- **`FMC-0049` se mezcla aquí primero, sin los secretos de Mercado Pago.** Así el pago con Mercado Pago queda apagado (`503`) aunque el código esté publicado, y la tienda anterior no lo ofrece. Después: secretos, webhook en «Tus integraciones» (eventos **Order** y **Pagos**), deploy de la tienda y encender su flag. El mismo merge suma el cron de pagos (`*/15 * * * *`) en `wrangler.toml`. Pasos en [`docs/mercadoPago.md`](docs/mercadoPago.md).
- **La suscripción (`FMC-0049`, segunda entrega) también se mezcla aquí primero.** La `0015_subscriptions` es aditiva: tres tablas nuevas y dos columnas vacías en `orders`. Usa los secretos que ya están; en «Tus integraciones» hay que sumar el evento **Planes y suscripciones**. Nadie puede suscribirse hasta que la tienda nueva se publique con su flag encendido y el catálogo marque los cafés con `suscripcion: true`.

---

## 📄 Licencia

ISC

---

## 👤 Autor

**Iván Andrade** — Colombia
