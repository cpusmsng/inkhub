# Contributing to inkhub

Thanks for your interest! inkhub is a hobby project, so forks, bug reports and pull requests are
all welcome. Security problems: please report them privately, see [`SECURITY.md`](SECURITY.md).

## Setup

Requirements: Node.js 22+, corepack (ships with Node), git. For the firmware also Python 3 and
PlatformIO (`pip install platformio`).

```bash
git clone https://github.com/cpusmsng/inkhub.git && cd inkhub
corepack pnpm install
corepack pnpm -r run build      # packages are consumed from dist/, build them before server tests
```

Run it locally:

```bash
corepack pnpm dev:server                 # http://localhost:3000, uses apps/server/dev.env
corepack pnpm --filter @inkhub/web dev   # http://localhost:5173, proxies /api to :3000
corepack pnpm sim pair --server http://localhost:3000   # simulated device, frames in tools/device-sim/out/
```

`apps/server/dev.env` logs everyone in as an admin (`DEV_AUTH_USER`) and accepts
`Authorization: Bearer dev-ext-token` on the ext API. Remove `DEV_AUTH_USER` to try the real login
(`dev-admin` / `dev-member`). Data goes to `apps/server/data-dev/`.

## Tests

```bash
corepack pnpm -r test            # all packages (vitest)
corepack pnpm -r run typecheck
corepack pnpm --filter @inkhub/server exec vitest run savings   # one file / pattern
python -m unittest discover -s integrations/hermes-plugin/eink/tests   # Hermes plugin
cd firmware && python -m platformio test -e native       # firmware logic (needs gcc/g++)
```

Server tests build the app in memory with `buildTestApp` (`apps/server/src/test/auth.ts`), which
prepares the sessions `admin-session` and `user-session`; send `cookie: session=admin-session`.

### Golden images

`packages/render-core/src/golden.test.ts` renders reference scenes and compares them pixel by
pixel with the PNGs in `packages/render-core/golden/`. When you change rendering on purpose:

```bash
corepack pnpm --filter @inkhub/render-core golden:update
git diff --stat packages/render-core/golden/
```

**Open the changed PNGs and look at them** before committing; a passing test only means the output
matches what you saved. A new golden scene is created on its first run (the test fails once and
asks you to look at it).

## Code style

- English everywhere: UI texts, texts on the display, comments, logs, docs, test names. US
  spelling, sentence case for UI labels ("Battery saver").
- TypeScript strict, ES modules, zod for anything that crosses a boundary (HTTP, DB JSON, files).
- Keep comments short and about *why*. Follow the style of the file you are editing.
- Web app: components and tokens per [`docs/redesign/REDESIGN.md`](docs/redesign/REDESIGN.md); no
  hex colors in components, no `confirm()`/`alert()`.
- Do not rename device protocol names (`/api/device/v1`, `.eif`, `eink.*` webhook events,
  `X-Eink-Signature`, `eink-fw/<version>`); existing devices depend on them.
- Small commits with clear messages; each one should build and pass the tests.
- Secrets only in `.env`; document new variables in `.env.example` and `docker-compose.yml`.
- Don't claim something "works on the display" unless you checked it on a device; say "verified in
  the simulator" otherwise.

[`CLAUDE.md`](CLAUDE.md) lists the architecture and the known pitfalls; it is worth reading even
if you don't use Claude Code.

## How to add a page component (element type)

A component is an element type in the scene model. Composite components are *expanded* into basic
elements (text, rect, line, ellipse, polygon, image) before rendering, so they get the same crisp
rendering and dithering as everything else.

1. **Schema** – `packages/protocol/src/scene.ts`: define `MyProps = z.object({…})` with defaults
   and `MyElement = z.object({ ...base, type: z.literal('my'), props: MyProps.default(MyProps.parse({})) })`,
   then add it to the `Element` discriminated union. Old pages must still parse, so give every new
   prop a default.
2. **Renderer** – `packages/render-core/src/components.ts` (or `widgets.ts` for household
   widgets): write `expandMy(el, data | vars, …): ElementInput[]` that returns basic elements, and
   call it from `expandWidgets` in `widgets.ts`. Add the type to the list of expanded types in
   `passesFor` (`render.ts`; the compiler reports a missing case). Use `warnBox` for missing data
   instead of throwing.
3. **Pitfalls that make it silently stale:**
   - It reads bindings (`{{ … }}`)? Add it to `usesBindings` in `components.ts`, otherwise the
     server does not compute `vars` for the page.
   - It changes with time (like a clock)? Add it to `TIME_ELEMENT_TYPES` and `timeKey` in
     `packages/render-core/src/datetime.ts`, otherwise the cached frame is never refreshed.
   - Its content depends on the device? Use `dataFor(page, device)` / `dataKey(page, device)`
     (see `buttons`).
4. **Tests** – unit tests next to the code (`components.test.ts`) and, for visual changes, a scene in
   `golden.test.ts` (then `golden:update` and look at the PNG).
5. **Editor** – `apps/web/src/editor/`:
   - `model.ts`: label in `ELEMENT_LABEL` and default size/props in `createElement`;
   - `ElementsPanel.tsx`: icon and category so it shows up in the Elements tab;
   - `Canvas.tsx`: add the type to `SNAPSHOT_TYPES` (the canvas shows a server-rendered snapshot)
     and to `BOUND_TYPES` if it uses bindings;
   - inspector: a section in `F6Inspector.tsx` (`F6_TYPES`, `F6Section`) or `Inspector.tsx`.
6. Build (`corepack pnpm -r run build`), run the tests, try it in the editor and check the server
   preview ("As on the panel").

## How to add a page template

Page templates are JSON files in `packages/render-core/assets/page-templates/`, loaded by the
server at start (`apps/server/src/services/page-templates.ts`) and shown in the New page dialog.

1. Design the page in the editor and export it (Pages → ⋯ → Export JSON).
2. Create `NN-my-template.json` (the number sets the order):

   ```json
   {
     "id": "my-template",
     "name": "My template",
     "description": "One sentence about what it shows.",
     "needs": ["Connect a calendar in Data sources."],
     "page": { "name": "My template", "background": "white", "elements": [ … ], "sources": { … } }
   }
   ```

   `id` is lowercase letters, digits and `-`; `needs` lists what the user has to set up (shown in
   the gallery). Keep sample texts in English and avoid personal data.
3. Restart the dev server and create a page from it. The template preview is rendered by the server
   (`/api/page-templates/:id/preview.png`).

## How to add a connector

A connector is a server-side integration that logs in to a service and supplies data for widgets
and bindings. Garmin Connect is the reference implementation.

1. **Service** – `apps/server/src/services/connectors/<name>.ts`: a class with `start()`/`stop()`
   (periodic sync), `data()` (the cached data, synchronous – rendering never waits for the network),
   `status()`/`view()` for the UI, and login/config methods. Look at `garmin.ts` and
   `garmin-client.ts`.
   - Store credentials and tokens only in the secrets vault (`services/secrets.ts`, needs
     `SECRETS_KEY`), never in plain DB columns or logs. If tokens rotate on refresh, save them
     immediately.
   - Outgoing HTTP to user-configurable hosts must go through `safeFetch`
     (`services/net-guard.ts`).
   - On lost login call the `onReauth` callback so the server sends the `connector.reauth` webhook.
2. **Wiring** – `apps/server/src/app.ts`: create the connector, start it, and pass it to
   `ConnectorRegistry`.
3. **Catalog** – `apps/server/src/services/connectors/index.ts`: add a `CatalogEntry` in
   `catalog()` (id, name, category, description, what it `provides`, status, web section).
4. **Routes** – `apps/server/src/routes/connectors.ts`: admin-only endpoints (`preHandler: admin`)
   for login, sync and settings; log connects with `audit(...)`.
5. **Data for pages** – if pages should bind to it, add a data source type to `DataSource` in
   `packages/protocol/src/scene.ts`, compute its values in `apps/server/src/services/vars.ts` (the
   `switch (src.type)`), and add a label in `SOURCE_LABEL` in `apps/web/src/editor/DataPanel.tsx`.
   To feed an existing widget (like Steps), extend that widget's data in `render-core` instead.
6. **Web app** – the connector's settings page in `apps/web/src/views/Connectors.tsx`.
7. **Tests** – mock the remote API with an injected `fetch` (see `apps/server/src/garmin.test.ts`)
   and never call the real service in tests.
8. Document any new environment variable in `.env.example` and `docker-compose.yml`, and mention
   unofficial APIs or terms-of-service concerns in the description.

## How to add a custom data source template

Custom sources need no code from users, but you can ship ready-made templates: add an entry to
`SOURCE_TEMPLATES` in `apps/server/src/services/source-templates.ts` (URL, method, auth type,
transform script). The transform script runs in QuickJS (`services/sandbox.ts`) with a 500 ms time
limit and gets `function transform(response, ctx)`. Prefer public APIs that need no key, or use
`auth` so the user enters their own token.

## Pull requests

- Describe what changed and how you tested it (tests, simulator, real device).
- Include screenshots for UI changes and the changed golden PNGs for rendering changes.
- Database changes: append a new migration to the array in `apps/server/src/db/migrations.ts`
  (never edit or reorder existing ones).
- Firmware changes: bump `FW_VERSION` in `firmware/src/app/version.h` when the behavior changes, and
  mention whether it was tested on hardware.
