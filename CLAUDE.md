# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

Flormorado Café — backend service that receives orders from the storefront checkout, persists them, and sends confirmation notifications. Runs on Cloudflare Workers. Spanish is the language used throughout documentation, comments, email copy, and admin panel UI.

The React storefront lives in a sibling directory, `../flormorado-cafe-frontend-react-app`, deployed separately to GitHub Pages at flormoradocafe.com. This service is what its checkout posts to. The two repos deliberately share conventions (scripts, CI shape, commit format, path aliases) so moving between them feels the same.

There is **no payment gateway** here, and adding one is not a gap to fill: the business's two payment methods are cash on delivery and BRE-B key transfer, neither of which involves an online charge.

## Commands

```bash
npm start                # local dev server at localhost:8787 (wrangler dev)
npm run build            # bundle without deploying — this is what CI runs
npm run deploy           # publish the Worker to Cloudflare
npm run prettier         # format src/**/*.{ts,json,md}
npm run prettier:check   # check formatting without writing
npm run lint             # ESLint over src/**/*.ts
npm run lint:fix         # ESLint with --fix
npm test                 # run the Vitest suite once
npm run test:watch       # Vitest in watch mode
npx tsc --noEmit         # type-check without emitting (no dedicated npm script)
npx wrangler login       # link the CLI to a Cloudflare account (once per machine)
```

To run a single test file, pass it to Vitest directly: `npx vitest run src/routes/health.test.ts`.

Tests live colocated with the source they cover (`health.ts` + `health.test.ts` in the same folder), matching the frontend's convention. Hono apps are runtime-agnostic, so routes are tested by calling `app.request(path)` directly — no Workers runtime needed for routing and handler logic.

`.github/workflows/ci.yml` runs `tsc --noEmit`, lint, format check, tests, and build on every PR to `main` and every push to `main` — treat a red CI check the same as a local failure. On pushes to `main` a second job, `deploy`, publishes the Worker with `cloudflare/wrangler-action` using the `CLOUDFLARE_API_TOKEN` repo secret. The checks job itself needs no credentials: `npm run build` is `wrangler deploy --dry-run`, which only bundles.

**The deploy job applies D1 migrations first, then publishes.** `d1 migrations apply flormorado-orders --remote` runs as its own step before the deploy step, so new code never goes live against a schema that lacks its columns — code that writes to a missing column fails every order. If the migration step fails, the deploy step doesn't run and production keeps the previous version. That requires the `CLOUDFLARE_API_TOKEN` to carry **D1: Edit**. Every migration must still be additive (new tables, nullable columns): for the seconds between the two steps, the old code runs against the new schema. **Excepción única y documentada:** `0012_customer_identity` (`FMC-0053`) reconstruye `customers`, autorizada porque producción solo tenía datos de prueba del negocio; en esos segundos el código anterior falla contra la tabla nueva. No es un precedente: con datos reales, un cambio así se hace en dos pasos.

**The same timing gap applies to the request contract.** This service deploys automatically on merge; the storefront deploys by hand (`npm run deploy` in the frontend repo). Any new field in `POST /orders` has to be optional here, or the storefront already in production starts getting 400s the moment this repo merges. `contact.marketingConsentVersion` and `contact.privacyPolicyVersion` are optional for exactly that reason.

**El correo admite hasta 100 caracteres en pedidos, cuentas y contacto (`FMC-0053`).** Pedidos y cuentas tenían 30, que no alcanzaba para un correo corporativo con dominio de país. Subir un tope no le cuesta nada a la tienda anterior, pero la nueva contra un backend anterior recibiría un 400 con un correo de más de 30: otra razón para mezclar este repo primero. Los dos lados cambian juntos, igual que el patrón del correo.

## Toolchain constraints

Three non-obvious decisions that will look like mistakes if the reasoning isn't recorded:

- **La prueba de contrato cruzado (`FMC-0030`) vive fuera de `npm test`.** `test/contract/orders.contract.test.ts` importa el `buildOrderPayload` real del frontend hermano para probar el contrato de `/orders` de punta a punta, en vez de la copia a mano que ya documenta este archivo (regex del celular, transiciones de estado). Corre aparte con `npm run test:contract` porque necesita el repo del frontend clonado al lado de este, algo que el CI (un solo `actions/checkout`) nunca tiene. Detalle completo y por qué hace falta una config de Vitest distinta (alias `@/*` contextual) en `docs/pruebas-cruzadas.md`.
- **No `@cloudflare/vitest-pool-workers`.** The pool would give tests real D1/KV bindings, but its newest version (0.22.0) still peers on `vitest@^4.1.0`, and installing vitest 4 crashes npm's dependency resolver on this toolchain (`Cannot read properties of null (reading 'edgesOut')` in arborist's `#loadPeerSet`, triggered by vitest 4's peer graph). Vitest 5 installs cleanly, so the project runs plain Vitest 5. Revisit when the pool supports vitest 5 — that is the point at which D1 integration tests become worth it. Until then, test query-layer logic directly rather than through a binding.
- **`vitest.config.mts`, not `.ts`.** The package is CommonJS (no `"type": "module"`, matching the frontend's CommonJS configs), so an ESM config file needs the `.mts` extension or Vite warns and will eventually fail. Don't rename it back.
- **ESLint 10 here, ESLint 9 in the frontend.** The frontend is held at 9.x only because `eslint-plugin-react` doesn't officially support 10 yet. This service has no React, and ESLint 9 is past end of support, so it runs 10. The divergence is intentional.

## Commit messages

Follow the frontend repo's convention, one line, no body:

```
:gitmoji: TICKET-ID: short lowercase description, no trailing period
```

- `TICKET-ID` continues the shared `FMC-XXXX` series across both repos, so traceability holds end to end. The frontend went up to `FMC-0013`; this repo starts at `FMC-0014`.
- Branch names match the ticket: `feature/FMC-0014`.
- Keep the description short and imperative.
- Pick the gitmoji by change type: `:sparkles:` new feature, `:bug:` bug fix, `:memo:` docs, `:package:` deps/config, `:building_construction:` architecture/structural change, `:boom:` breaking change, `:wrench:` tooling/config.
- Do not add a commit body — put longer explanation in the PR description instead.

## Environment

Secrets live in Cloudflare's secret store, loaded with `npx wrangler secret put NAME`, and never in the repository. For local development they go in `.dev.vars` at the root, which is gitignored along with `.wrangler/`.

`README.md` lists every binding, secret and variable with its purpose. Secrets in production: `CONFIGCAT_SDK_KEY`, `RESEND_API_KEY`, `ORDERS_EMAIL_TO`, `ADMIN_PASSWORD`, and (optional, `FMC-0021`) `TURNSTILE_SECRET_KEY`. For local work `.dev.vars` needs at least `CONFIGCAT_SDK_KEY` and `ALLOWED_ORIGINS=http://localhost:3000` (it overrides the `wrangler.toml` value); without `RESEND_API_KEY` orders still save and the email failure is recorded in `email_status`, which is a useful way to exercise that path.

**TLS interception on the primary dev machine.** That machine sits behind a Netskope corporate gateway (`ca.adldigitallab.goskope.com`) which re-signs HTTPS. macOS trusts that CA, so browsers and system `curl` work normally, but Node uses its own bundled CA store and rejects it — every wrangler command that talks to Cloudflare fails with `fetch failed` / `SELF_SIGNED_CERT_IN_CHAIN`, and wrangler's own error text misleadingly blames general connectivity. The fix is to point Node at the system keychain:

```bash
export NODE_OPTIONS=--use-system-ca
```

Node 22.15+ supports this flag. It works whether or not the VPN client is running, since the interception is done by a system-level agent rather than the VPN tunnel. Keep this in the shell profile, **not** in the repo or CI — CI has no such interception and the flag would be wrong there. Never "fix" this with `NODE_TLS_REJECT_UNAUTHORIZED=0`, which disables certificate verification for all of Node, not just Cloudflare.

**The same gateway blocks `*.workers.dev`,** under its "Technology; Development Tools" category, and serves a 32 KB HTML interstitial instead of the response. Two consequences worth knowing before you spend time debugging a phantom outage:

- `wrangler deploy` and `wrangler dev --remote` fail from that machine with `Received a malformed response from the API` — the HTML block page where JSON was expected. **Deploys therefore run from GitHub Actions** (`.github/workflows/ci.yml`), which is the real reason that job exists.
- The deployed service cannot be reached from that machine at all, so **verifying it has to happen from outside**: a device off the corporate network, or after clicking through the gateway's own justification prompt. A failed `curl` to the workers.dev URL says nothing about whether the Worker is healthy — check `wrangler d1 execute --remote` (the Cloudflare API is not blocked) or the Cloudflare dashboard instead.

What *is* reachable from that machine: `api.cloudflare.com` (so D1 queries, secrets and migrations all work), `cdn-global.configcat.com`, `api.resend.com`, npm and GitHub.

## Architecture

**Entry point** (`src/index.ts`): creates the Hono app and mounts route groups with `app.route(prefix, group)`. Each group is its own `Hono` instance exported from `src/routes/`, registered in that folder's `index.ts` barrel — import from the barrel (`@/routes`), not from the file, matching the frontend's barrel convention.

**Path alias**: `@/*` → `src/*`, declared in **both** `tsconfig.json` and `vitest.config.mts`. Keep them in sync — a change in one without the other breaks either the type check or the tests, and the failure message won't point at the alias.

**Folder layering** under `src/`: `middleware/` (`adminAuth`, `rateLimit`), `routes/` (HTTP endpoints), `schemas/` (Zod validation for the order request, the contact request, and the ConfigCat catalog), `services/` (D1 access in `orders.ts`, plus ConfigCat, Resend, the hourly digest, and BRE-B payment instructions), `templates/` (email HTML), `types/` (the Worker `Env`), `utils/constants/` (cities, order statuses, pricing rules). New folders are added when something first needs them, not pre-created empty.

`docs/` holds what the code can't say for itself: `configCat/` has the real shape of each remote flag, and `legal/` (`FMC-0028`) holds the compliance plan, the list of processors with their DPAs, and what to do about a security incident. `legal/encargados.md` has to stay in step with section 5 of the public policy in the storefront — a processor the customer hasn't been told about is a transfer they never authorized — and `legal/incidentes.md` is what the policy promises when it says an incident gets reported to the SIC.

**Order of operations for a new order** (the rule most worth preserving): validate → recalculate the total from the ConfigCat catalog → **persist customer, order and line items in one `DB.batch`** → respond to the client → notify in `waitUntil`. Persistence comes before every notification so a failure in Resend can never produce a lost order. Never trust a price or total sent by the browser; its prices are only compared, to detect a stale cart (409).

**WhatsApp is manual (`FMC-0024`).** The Meta business verification was not approved, so there is no automatic WhatsApp: no webhook, no API secrets, no «confirmación también por WhatsApp» checkbox (`payment.notifyByWhatsApp` is no longer in the schema) and no `whatsapp_status` in alerts or the panel. Do not rebuild them without a new decision. What stays is the marketing consent below: the business sends its news by hand from its phone with the WhatsApp app, using the customer list in the panel, so the consent still has to be recorded, proven and revocable. The columns `orders.notify_whatsapp` and `orders.whatsapp_status` (and `orders.bre_key`, the customer's own BRE-B key that the checkout stopped asking for in `FMC-0025`) remain in the database on purpose and no code reads or writes them (dropping a column is not additive); remove them in two steps if ever needed. A storefront that still sends `payment.notifyByWhatsApp` or `payment.breKey` keeps working because Zod strips unknown keys; the reverse is not true, so **merge this repo before the storefront is redeployed** or an order paid with BRE-B from the new storefront gets a 400.

**Fichas de cliente y consentimiento** (`migrations/0004`; por documento desde `FMC-0053`, `migrations/0012`). `customers` es la ficha del negocio y su llave es el **documento** (`document_type` + `document_number`): llega en todos los pedidos, porque es obligatorio, es estable, y es la llave natural de la factura y de una solicitud de supresión. Hasta `FMC-0053` la llave era el celular, y eso partía la ficha cada vez que alguien cambiaba de número. La ficha se actualiza con cada pedido en el mismo lote —D1 ejecuta un lote como transacción, así que si falla el pedido (por ejemplo, una carrera de idempotencia) también se deshace la ficha—, y el pedido encuentra su `customer_id` con una subconsulta sobre el documento y no con un `RETURNING`, porque las instrucciones de un lote no ven los resultados de las otras. Reglas de negocio confirmadas por el dueño, que el SQL codifica:
- El último pedido define el contacto (celular, correo, nombre, ciudad) y el consentimiento de novedades por WhatsApp. Un pedido con la casilla sin marcar apaga las novedades.
- `marketing_updated_at` solo se mueve cuando el valor del consentimiento cambia (el `CASE` del upsert lee la fila anterior). `updated_at` se mueve con cada pedido.
- La prueba del consentimiento bajo la Ley 1581 vive en `orders`: `whatsapp_opt_in`, más `marketing_consent_version` (la versión del texto que vio el cliente), más `created_at`. No se agrega en otro sitio.
- Lo derivable sale de `orders` y nunca se guarda en `customers`: número de pedidos, total, fechas de compra y, desde `FMC-0053`, **los celulares y correos que la ficha ha usado**, que el panel muestra con su primera y última vez.
- Un celular ya no es único: dos fichas pueden compartirlo (una familia, o una persona con dos documentos). `idx_customers_phone` es un índice simple, para buscar.

**Proof of the general authorization** (`migrations/0008`, `FMC-0028`). The marketing checkbox was always provable; the general one was not — the checkout only showed a link to the policy and stored nothing, so a customer claiming they never authorized anything could not be answered. `orders.privacy_policy_version` and `contact_messages.privacy_policy_version` close that, holding the version of the policy that was published when the order or message came in. Acceptance stays **implicit**: Decree 1377 (art. 7) accepts an unambiguous act, and pressing «Realizar pedido» with the notice in view is one, so there is no checkbox to tick and the stored version is the whole of the proof.

That makes one rule load-bearing: **the version only proves something while the text of that version can be retrieved.** The archive is git history, which holds only if `DATA_POLICY.version` in the storefront goes up with every substantive change to the policy. Edit the wording without bumping it and every row pointing at that version now claims the customer saw text they never saw. Rows stay `NULL` when the order came from a storefront that doesn't send the field yet — the window between this repo merging and the storefront being deployed by hand. Leave them empty; backfilling would manufacture proof that does not exist.

**Supresión de datos** (`migrations/0009`, `suppressCustomer`, `FMC-0028`). La Ley 1581 obliga a resolver una solicitud de supresión en quince días hábiles, y lo que se borra no es todo. El diseño sale del esquema y de la ley, no de una preferencia:

- **La ficha se anonimiza en su sitio**, con valores centinela, en vez de borrarse. `orders.customer_id` referencia a `customers` y sus columnas personales son `NOT NULL`: borrar la fila dejaría pedidos apuntando al vacío. El documento y el celular quedan en `suprimido-<id>`, que no choca con la llave única del documento.
- **Los pedidos no se tocan.** Son soporte contable y la ley permite negar la supresión cuando hay deber legal de conservar — lo que significa que **el pedido conserva el nombre, el correo, el celular y la dirección del cliente**. El panel lo dice con esas palabras, y la política también: si al negocio le preguntan «¿borraron todo?», la respuesta tiene que ser exacta.
- **Los mensajes de contacto sí se borran**, de **todos** los correos de la persona: el de la ficha, los de sus pedidos y los de sus cuentas, vigentes o anteriores. Ahí no hay deber de conservación.
- `suppressed_at` es la constancia de que se atendió, y hace la operación idempotente: repetirla no vuelve a escribir, porque esa fecha es la de la solicitud, no la del último clic.
- La ruta es `PATCH /:id/suppress` y no `DELETE`: `adminCors` solo habilita `GET` y `PATCH`, y lo que ocurre no es un borrado.
- Efecto secundario buscado: como cambia el documento, que es la llave, si esa persona vuelve a comprar el upsert le crea una ficha nueva. Compra nueva, autorización nueva.
- **Las cuentas ligadas también se anonimizan** (`FMC-0053`): las que hicieron pedidos de la ficha quedan con el correo `suprimido-<id>`, `suppressed_at`, su historial de correos borrado, `session_version` arriba y los códigos pendientes descartados. La cuenta es un dato personal más, y una sesión abierta seguiría mostrando los pedidos de alguien que pidió ser olvidado. El panel lista esas cuentas antes de confirmar, porque una cuenta puede haber comprado también para otra ficha. Si la persona vuelve con el mismo correo, se le crea una cuenta nueva y vacía: los pedidos de una ficha suprimida no se reclaman.

**Cuentas de cliente (`/account/*`, `FMC-0048`; identidad por correo desde `FMC-0053`).** La regla de fondo: **se separa lo que se prueba de lo que se declara.** El celular y el documento los escribe el cliente, y cualquiera puede escribir los de otra persona; lo único que de verdad probamos es el correo, con un código. Así que la **cuenta** (`accounts`) es solo eso, un correo verificado, y la **ficha** (`customers`) es el registro del negocio, armado con lo que se declara en cada pedido. `FMC-0048` colgó la cuenta de la ficha por celular, y con el celular de otra persona se abría su cuenta y se veían sus pedidos y direcciones; la Fase 0 de `FMC-0049` lo tapaba con un `409`, pero dejaba partido el historial al cambiar de celular y sin forma de cambiar el correo. `FMC-0053` lo rehízo así:

- **Ingreso sin contraseña, sin registro aparte.** `/account/login` manda un código de 6 dígitos a **cualquier** correo y responde igual tenga o no cuenta: desde fuera no se puede saber si un correo es cliente. `/account/verify` crea la cuenta si no existía (`ON CONFLICT (email) DO NOTHING`, así dos verificaciones simultáneas terminan en la misma). `/account/register` quedó como alias de `/login` para la tienda anterior, y Zod descarta el `phone` que todavía manda. Los códigos viven en `account_login_codes` (SHA-256, 10 minutos, 5 intentos) con un `purpose`, `ingreso` o `cambio_correo`; uno nuevo invalida el anterior del mismo destino.
- **Sesión.** Token propio firmado con `CUSTOMER_SESSION_SECRET` (`{sub, sv, exp}`, 14 días que se renuevan en cada petición). `customerAuth` compara el `sv` con `accounts.session_version`, así que subir ese número cierra todas las sesiones de la cuenta. La 0012 copió las cuentas existentes **con el mismo `id`**, para que los tokens vigentes siguieran sirviendo.
- **El pedido se liga a la cuenta al crearse** (`orders.account_id`). Si llega con `Authorization: Bearer` válido, es de la cuenta de la sesión **aunque el correo escrito sea otro**; si no, de la cuenta cuyo correo coincide con el escrito. Un token inválido, vencido o que no se pudo comprobar se ignora: nunca se rechaza una venta por eso, y por lo mismo el encabezado va fuera de la llave de idempotencia. `storeCors` admite `Authorization` por esto.
- **Una cuenta reclama los pedidos de invitado de su correo** al verificar (y al estrenar correo): los que tienen `account_id` vacío y ese correo, salvo los de una ficha suprimida. **Riesgo aceptado:** quien reciba una dirección que antes fue de otra persona —un correo reciclado por el proveedor— reclama los pedidos de invitado sin dueño hechos con ella, pero nunca los que ya tenía una cuenta.
- **El historial y el perfil van por `account_id`.** `/account/me` toma nombre, celular y ciudad del último pedido de la cuenta, solo para precargar el checkout; nunca son prueba de nada.
- **Cambio de correo** (`POST /account/email` y `POST /account/email/verify`, con sesión). El código va al correo nuevo, que es lo que hay que probar. La primera ruta no dice si ese correo ya es de otra cuenta, por la misma razón que `/login`: eso lo sabe solo quien recibe el código, y la segunda responde `409 correo_en_uso`. Al verificar, un solo lote cierra el registro vigente de `account_emails`, abre el nuevo, sube `session_version` —lo que cierra las demás sesiones— y reclama los pedidos de invitado del correo nuevo. La sesión que hizo el cambio recibe un token nuevo y el correo anterior recibe un aviso (`templates/accountEmailChanged.ts`), que es lo que le cuenta a su dueño si el cambio no fue suyo.
- **El negocio puede cerrar las sesiones de una cuenta** (`PATCH /admin/accounts/:id/close-sessions`): sube `session_version` y descarta los códigos pendientes, sin tocar la cuenta, la ficha ni los pedidos. Reemplazó a «Restablecer acceso» de la Fase 0, que ya no tiene sentido: no hay celular que alguien pueda ocupar.

**Estatuto del Consumidor** (`FMC-0029`). Dos obligaciones de la Ley 1480 de 2011, reformada por la Ley 2439 de 2024, que viven en este repo y que no son cosméticas:

- **`DELIVERY_WINDOW`** (`src/utils/constants/orders.ts`) es el plazo de entrega prometido. El art. 50 obliga a informarlo antes de cerrar la compra y el correo de confirmación hace de acuse de recibo, así que también lo lleva. Si no se informara, la ley impone 30 días calendario. Tiene que coincidir con la constante del mismo nombre en la tienda y con los términos publicados: incumplirlo deja al cliente terminar el contrato y exigir la devolución en 15 días calendario.
- **`POST /contact` devuelve `radicado` y `fecha`** (`contactTicket`, derivado del `id` de la fila para que no pueda desincronizarse). El art. 50 lit. g, reformado en 2024, exige que de cada PQR le quede al consumidor constancia con número, fecha y hora, y un mecanismo de seguimiento.

`orders.terms_version` (`migrations/0010`) guarda qué versión de los términos regía al comprar, con el mismo criterio que `privacy_policy_version` pero por otra norma: los términos son el contrato, y una cláusula que el cliente nunca aceptó es difícil de hacer valer.

**BRE-B payment instructions.** `BREB_KEY` and `BREB_HOLDER` are `[vars]` in `wrangler.toml`, deliberately not secrets and not ConfigCat: they are shown to every customer anyway, and keeping them in git leaves a trail if someone swaps the key to redirect payments. `breBInstructions` (`src/services/payments.ts`) is the single source for both the `instruccionesPago` field of the response and the confirmation email, so the two can't disagree. The holder name matters: the customer's bank shows the recipient's (masked) name before confirming, and the email tells them what to check it against.

**Formulario de contacto (`/contact`, `FMC-0019`; guardado en D1 desde `FMC-0020`).** El mensaje se guarda en `contact_messages` **antes** de intentar el correo — mismo criterio que un pedido — para que el panel pueda mostrarlo y hacerle seguimiento aunque Resend falle o nadie mire el correo. Aun así `routes/contact.ts` sigue esperando el resultado de Resend antes de responder (a diferencia de `routes/orders.ts`, que notifica en `waitUntil`), y devuelve `502` si falla para que el frontend reintente. Como el mensaje ya quedó guardado en el primer intento, un reintento no debe crear una segunda fila: `findRecentDuplicate` (`src/services/contactMessages.ts`) busca un mensaje con el mismo correo y texto en los últimos 5 minutos y lo reutiliza en vez de insertar uno nuevo — no hay una llave de idempotencia explícita como en `/orders` porque el contrato del formulario de contacto no cambió. Reutiliza `ORDERS_EMAIL_TO` — el mismo buzón que recibe el resumen de pedidos — en vez de una variable nueva. El correo del cliente va como `reply-to`, no en el cuerpo del mensaje, para que el negocio responda con un solo clic sin tener que copiarlo.

**Panel de control (`/admin/*`, `FMC-0020`).** Expone en JSON lo que antes el plan preveía como HTML generado por el Worker: la interfaz vive en el frontend React (sitio estático en GitHub Pages), así que este servicio solo valida, consulta y escribe. Un solo usuario (el negocio), así que la autenticación es deliberadamente simple: `src/middleware/adminAuth.ts` exige `Authorization: Bearer <ADMIN_PASSWORD>` en tiempo constante, sin login, sesiones ni expiración — la clave *es* el token, y nunca viaja al frontend. `adminCors` (en `src/index.ts`, junto a `storeCors`) reutiliza `ALLOWED_ORIGINS` porque el panel es una ruta más del mismo sitio, pero a diferencia de `storeCors` permite `GET`/`PATCH` y el header `Authorization`. El límite de intentos de clave llegó en la Fase 8 (ver abajo).

La búsqueda `q` de `GET /admin/orders` cubre número de pedido, documento, celular, correo y nombre completo con un solo `LIKE` sobre esas columnas (`ORDER_FILTERS` en `src/services/orders.ts`): es lo que un cliente suele dar cuando pregunta por su pedido. `GET /admin/customers` reutiliza la misma idea (`CUSTOMER_FILTERS` en `src/services/customers.ts`): `q` sobre nombre completo y documento, y sobre **cualquier** celular o correo que la ficha haya usado en sus pedidos o en sus cuentas (`EXISTS` sobre `orders` y `account_emails`, `FMC-0053`), más `marketing=1|0`, y con el mismo tope de 50 filas por defecto (200 máximo) que pedidos. `GET /admin/customers/:id` devuelve el historial de pedidos del cliente incluyendo `whatsapp_opt_in` y `marketing_consent_version` de cada uno — la prueba de consentimiento de la Ley 1581 vive en `orders`, así que el panel la lee de ahí y nunca de `customers` —, y además `celulares` y `correos` (derivados de `orders`) y `cuentas`, las que hicieron pedidos de la ficha, con sus correos anteriores. Una ficha suprimida devuelve esas tres listas vacías: el panel no vuelve a mostrar lo que se suprimió, aunque los pedidos lo conserven.

Las transiciones de estado (`nextStatuses` en `src/utils/constants/orders.ts`) dependen del método de pago del pedido, nunca de lo que mande el panel: `updateOrderStatus` (`src/services/orders.ts`) vuelve a consultar el pedido, calcula qué estados son válidos desde ahí y rechaza con `409` cualquier otro, dejando rastro en `order_status_history` (`migrations/0006`) solo cuando la transición aplica.

**Endurecimiento (Fase 8, `FMC-0021`).** Todo lo que sigue son capas contra el abuso, y la regla que las une es **fallar abierto**: perder una venta es peor que dejar pasar tráfico sin contar, y la protección real de los datos no depende de ellas.

- **Límites de tasa** (`src/middleware/rateLimit.ts`, bindings `[[ratelimits]]` de `wrangler.toml`): por IP en `/orders` (10/min), `/contact` (5/min) y `/admin/*` (30/min, antes de verificar la clave), y por correo del cliente en `/orders` (3/min, dentro de la ruta porque necesita el cuerpo ya parseado). Los bindings son **opcionales en `Env`**: sin ellos —pruebas, `wrangler dev` sin configurar— el servicio funciona igual. Cloudflare los cuenta por ubicación y de forma eventualmente consistente, y `period` solo admite 10 o 60. Se montan **después de `storeCors`/`adminCors`** para que el `429` lleve las cabeceras CORS y el navegador pueda leerlo. Las cifras son generosas porque muchos clientes comparten IP (datos móviles). No se usó D1 para contar: cada petición rechazada gastaría una escritura de la cuota diaria, así que el propio límite serviría para agotarla.
- **Turnstile** (`src/services/turnstile.ts`, encabezado `X-Turnstile-Token`): se exige solo si existe `TURNSTILE_SECRET_KEY`, para que el backend pueda desplegarse antes que el frontend sin rechazar la tienda vigente. En `/orders` se verifica **después** de buscar la llave de idempotencia (un reintento de un pedido ya creado no lo necesita) y con `idempotency_key` = la llave del pedido, porque el frontend reintenta con el mismo token y un token vale una sola vez. En `/contact`, que no tiene llave, se deriva un UUID de `token|correo|mensaje` (`uuidFromText`): repetir el mismo token con otro mensaje se rechaza. **No** se deriva solo del token: eso dejaría reutilizarlo durante sus 5 minutos de vida. Token ausente/inválido/vencido → `403`; Cloudflare caído o secreto mal configurado → pasa y se registra.
- **`/contact` no reenvía un duplicado ya enviado**: si `findRecentDuplicate` encuentra el mismo mensaje con `email_status = 'enviado'`, responde `201` sin llamar a Resend. Antes, repetir la misma petición reenviaba el correo al negocio cada vez.
- **Comparaciones de secretos** con `safeEqual` (`src/utils/security.ts`): reduce ambos lados a SHA-256 antes de comparar, así ni el tiempo ni el largo filtran nada. Lo usan la clave del panel y el `verify_token` del webhook; antes ambos usaban `===` o filtraban el largo. `adminAuth` rechaza si `ADMIN_PASSWORD` no está configurada, y marca `Cache-Control: no-store`.
- **Cuerpo máximo de 32 KB** (`bodyLimit`) en `/orders` y `/contact`, `secureHeaders()` global, y `onError`/`notFound` que responden JSON genérico: el log lleva ruta y mensaje, nunca el cuerpo, que trae datos personales.
- **Alerta de notificaciones fallidas** (`src/services/alerts.ts`, `migrations/0007`): el cron llama a `sendFailureAlerts` junto a `sendPendingDigest`. Considera fallido lo que dice `fallo…` o lleva más de 30 minutos en `pendiente`. `failure_alerted` solo se marca **después** de que el aviso salió; si Resend es lo que falla, el aviso se reintenta cada hora. La migración marca como avisado todo lo anterior para que el primer correo no traiga el historial de pruebas. `GET /admin/orders` devuelve `email_status` para que el panel marque la fila.
