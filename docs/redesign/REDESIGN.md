# Web app and PWA redesign — implementation spec

Status: design approved for implementation (2026-11-09). Scope: `apps/web` and a few small server
changes listed in chapter 5. Firmware, rendering and protocol do not change, except for 5.3 and 5.4.

- **Design screens** (`*.dc.html`, names in the headings of chapter 4) are not part of the repo;
  the app in `apps/web` is now the reference implementation.
- **Tokens:** `apps/web/src/styles/tokens.css` (moved from `docs/redesign/tokens.css` in phase R0).

## 0. For Claude Code: how to work with this

1. Read `CLAUDE.md` first (its rules and pitfalls apply here too), then this whole document and the
   screen you are going to work on.
2. **Do not copy the markup from `.dc.html` 1:1.** It is a specification. Build React components
   from it with CSS classes on top of the tokens. No hex values in components (exception: panel
   colors from `@inkhub/render-core`).
3. Data in the designs (events, names, times) is illustrative. Always use the real API (`api*.ts`).
   **UI texts (headings, buttons, descriptions, messages) are final** unless they are obviously data.
4. Work in the phases of chapter 6. Each phase ends in a working, tested state and a commit (rule
   from `CLAUDE.md`). Delete the old code and CSS that a phase replaces in that same phase.
5. If the design and an existing feature disagree (the design left something out), the feature
   wins: find its place in the new structure.
6. Before claiming "done", check in the browser (`.claude/launch.json`: `inkhub-server` +
   `inkhub-web`) at widths 1440 and 390 px, in light and dark mode, and compare with the design screen.
7. In phase R0 add this line to `CLAUDE.md`: "Web app (`apps/web`): look, components and texts
   follow `docs/redesign/REDESIGN.md`; tokens in `apps/web/src/styles/tokens.css`."

## 1. Goals — less friction

1. **The display at the center.** Home shows what is on the display right now, what comes next and
   when a change takes effect. Before, this was split across the Send, Board and Devices tabs.
2. **One primary action per screen** (black button). Everything else is quiet.
3. **No `confirm()` or `alert()`.** Normal actions run right away and a toast offers "Undo" (6 s).
   A confirmation dialog only for an irreversible step (deleting a page with versions, a source,
   firmware) — screen *States*, item 9.
4. **Keyboard everywhere:** ⌘K / Ctrl+K palette, `N` send, `C` new page, `/` search,
   `E` mark a note as done, `⌘↵` send/publish, `Esc` close, `G D|S|P|Z` navigation. Shortcuts do
   not react while focus is in a field.
5. **State always as a word + dot**, never just a color, and with the time it will change.
6. **Saves by itself** (schedule, buttons, settings). No "Save playlist / Discard".
   Exception: custom data sources (test before saving).
7. **"As on the panel" preview** wherever something is sent or published.
8. **Mobile = the same app**, different layout: actions within thumb reach, bottom sheets, swipes.

## 2. Information architecture

| Before | After the redesign |
|---|---|
| **Send** tab | **Send to display** dialog (`N`, button on Home, palette, share target) |
| **Board** tab | panel on **Home** + history ("History" drawer) + voice notes in the list |
| **Devices** tab | **Home** (state, preview, messages), **Schedule** (playlist, rules, quiet hours), **Device** (buttons, battery, power, sound, firmware, pairing) |
| **Pages** tab | **Pages** + **New page** dialog + editor |
| **Settings** tab | **Data sources** (calendars, custom sources, Hermes, quick messages); display settings go to **Device** and **Schedule** |

**Navigation:** side panel 232 px (desktop) / bottom bar with 4 items Home, Pages, Schedule,
Device (mobile < 640 px; Data sources on mobile via Device and the palette).

**Routing (hash, `apps/web/src/router.ts`):** `#/` Home · `#/pages` · `#/pages/<id>` editor ·
`#/schedule` · `#/device` · `#/sources` · `#/sources/<id>`. Send dialog: `#/?send=1` (so a link
and the browser Back button work).

**Keep (pitfalls):**
- Share target: `sw.js` redirects to `/#send?shared=1` → after the redesign open Home with the Send
  dialog and the text/photo prefilled. Redirect the old hash `#send`.
- Return from Google OAuth `#calendar/…` → data sources; `CalendarSettings` reads the hash when the
  module loads (pitfall in `CLAUDE.md`), keep that behavior in the new place.
- Redirect the old hashes `#board`, `#devices`, `#pages/<id>`, `#settings/<section>` to the new ones.

**Several displays:** a "Displays" list in the side panel, the selected display is remembered
(`localStorage`). Home, Schedule and Device refer to the selected display.

## 3. Visual system

Source: the `System.dc.html` screen and `tokens.css`.

- **Font:** Geist + Geist Mono (already loaded in `index.html`, add weight 800). Numbers in values
  and tables use `font-variant-numeric: tabular-nums`.
- **Icons:** `lucide-react` (tree-shaken), stroke 1.8, size 16–20. Names are in `System.dc.html`.
  **No emoji** (the old editor toolbar had them, `✕`, `▾` …).
- **Panel colors:** element color pickers and swatches take their values from `@inkhub/render-core`
  (ideal = editor, perceived = previews). Never from UI tokens.
- **Accessibility:** native `button`/`a`/`input`+`label`; `role="radiogroup"`/`switch` for custom
  controls; visible focus (`--focus`); text contrast ≥ 4.5:1; touch targets ≥ 44 px on mobile;
  `prefers-reduced-motion`.

### Components (`apps/web/src/ui/`)

| Component | Note |
|---|---|
| `AppShell`, `Sidebar`, `TabBar` | side panel / bottom bar, account menu with theme Light/Dark/System |
| `Button` | `primary` (ink), `secondary` (outline), `ghost`, `danger`; sizes `sm` 30 / `md` 40 / `lg` 54; optional shortcut `kbd` on the right; `SplitButton` |
| `IconButton` | required `aria-label` |
| `Field`, `SearchField` | label above the field, `kbd` hint on the right, error state below the field |
| `Segmented`, `ChoiceChips`, `Switch`, `PaletteSwatches` | radio semantics, arrow keys |
| `StatusPill` | tones `live`, `warn`, `info`, `danger`, `neutral`; dot + text |
| `DeliverySteps` | Sent → (Waiting for device) → Shown HH:MM → Done (from `statusLabel`) |
| `Card`, `Section` | border without shadow, hover shadow only on clickable ones |
| `Menu` | dropdown menu, arrow keys, shortcuts on the right, separator, `danger` item |
| `Dialog` | focus trap, `Esc`, `⌘↵` runs the primary action, `aria-modal`, scrim |
| `Sheet` | bottom sheet on mobile (handle, swipe down closes, safe-area) |
| `Toast` | toast queue at the bottom center, action "Undo" or "Try again", 6 s, `role="status"` |
| `Kbd`, `Skeleton`, `EmptyState` | |
| `DeviceFrame` | display frame; sizes `hero` / `card` / `thumb`; content = PNG from the server, `image-rendering: pixelated`; toggle "As on the panel / Ideal colors" (`palette=perceived|ideal`) |
| `CommandPalette` | chapter 4.10 |

## 4. Screens

Every screen has the states from `States.dc.html`: loading (skeleton), empty, error, offline.

### 4.1 Shell and side panel — `Main.dc.html` (left column)
- Items with a count (Pages) and a dot on error (Data sources: some `calendarSources` or
  `customSources` has `status === 'error'`).
- The "Search or command ⌘K" button opens the palette.
- "Displays": thumbnail, name, `online · USB` / `asleep · battery 64 %` / `offline`.
- Account: name from `/api/auth/me`, theme, log out.

### 4.2 Home — `Main.dc.html`
- **Header:** display name, `StatusPill` (Online · changes show right away / Asleep · wakes up in
  N min / Offline since HH:MM), actions Refresh display (`api.refresh`), Show page (menu of
  published pages → `showPage`), **Send message** (`N`).
- **On the display:** `DeviceFrame hero` from `/api/devices/:id/frame.png?which=shown&palette=…`,
  page name and reason (`targetPage.reason`: from the playlist / by rule / manually / …).
- **Coming up:** the next 3 changes (Now, HH:MM, HH:MM) + link "Edit schedule".
  Needs the new endpoint 5.1. Until it exists, hide the section.
- **Board:**
  - field "Write a note and press Enter" (`boardAdd`), quick messages as chips (`quickMessages`);
  - row: sender initial/icon, text, `sender · time · on display|waiting`;
    hover actions: "Keep only this one" (`boardOnly`), **Done** (`E`);
  - **Done / Mark all as done = optimistic + "Undo" toast**: the item disappears right away, the
    `boardArchive` / `boardClear` call goes out only after 6 s if the user did not undo (no server change);
  - voice notes (`api-voice`) right in the list with "play 0:06";
  - footer: "Double-press the green button to mark all as done", History link (drawer with `boardHistory`).
- **Sent messages:** the last 2–3 (`messages`) with a thumbnail, `DeliverySteps`, actions
  Download / Cancel / Again; "All" opens a drawer with the full history.
- **Status tiles:** Power (%, USB/battery, V, sparkline from `api-battery.history`),
  In the room (°C, humidity), Wi-Fi (word by RSSI: ≥ −60 excellent, ≥ −70 good, ≥ −80 weak,
  otherwise very weak; + dBm, last contact), Firmware (version, up to date/update pending).
  A click leads to Device.

### 4.3 Send to display dialog — `Composer.dc.html` (clickable on the canvas) and `Mobile-Send.dc.html`
- Modes **Board note / Full screen / Photo** (segment in the header, remembers the last one). The
  logic from `Send.tsx` (`useServerPreview`, `toDuration`, share target) moves here.
- Text with a counter `n / 600`, quick messages as chips.
- Full screen: **Look** as 4 visual cards (Plain, Important, Notice, Reminder), text and background
  color (panel swatches), **How long** as chips, **When** Now / Schedule (+ `datetime-local`),
  Sound (+ play a sample).
- Photo: pick a file, **drag and drop and paste from the clipboard**; Fit, Dithering as chips,
  Caption. Pan/zoom of the crop only after 5.3, until then hide the slider.
- **Live preview** on the right (desktop) / below the text (mobile), 400 ms delay as before.
- Footer: **one sentence about what will happen** ("Takes over the display right away until someone
  confirms it with the green button, then the playlist comes back."), Cancel, primary button with
  `⌘↵` (text: Add to board / Send to display / Schedule).
- After sending: the dialog closes, toast "Sent · {display_eta.text}", the message shows up in
  "Sent messages" with its progress.
- An unfinished text is remembered (`localStorage`) in case the dialog is closed.
- Mobile: full-height `Sheet`, options as dropdown chips (Important ▾, Until confirmed ▾,
  Now ▾, Ding ▾), button at the bottom.

### 4.4 Pages — `Pages.dc.html`, `Mobile-Pages.dc.html`
- Header: Import (JSON), **New page** (`C`).
- Filters: search (`/`), All · In schedule · Unpublished changes · Drafts; color toggle for previews.
- Card: preview (`/api/pages/:id/preview.png?source=draft&palette=…`), name, **state**:
  - On the display now · version N (`device.targetPage.id === page.id`),
  - In schedule · version N (the page is in the playlist or in a rule),
  - Unpublished changes · display has vN (`draftChanged`) + small **Publish** button
    (`publishPage(id, false)`),
  - Draft · not on the display yet (`!published`),
  - system page (Board) with an explanation of when it is shown.
- On hover: **Show now** (`showPageNow`) and a **⋯** menu: Edit ↵, Set time in schedule…
  (opens Schedule with a prefilled rule), Duplicate ⌘D, Export JSON, Remove from schedule
  (`patchPage {unpublish}`), Delete ⌫ (confirmation, admin only, not the system page). A click on the
  card = editor.
- Below the grid "Start from a template" (opens dialog 4.5 with the selected template), "My widgets (n)".
- Mobile: list with a Show button, long press/⋯ opens an action `Sheet` (Publish and show now,
  Edit texts, Set time in schedule, Duplicate). The full editor only from tablet width.

### 4.5 New page — `NewPage.dc.html`
- Name (focused right away), orientation Landscape / Portrait.
- Templates as cards (`pageTemplates`, previews `/api/page-templates/:id/preview.png`), on the right
  a large preview of the selected one, description and **"what it needs"** from `needs` with state
  (e.g. calendar connected ✓ / "Connect a calendar" link to Data sources).
- "More: Photo album, My widgets, Import JSON".
- `↵` = Create and edit. The page starts as a draft.

### 4.6 Editor — `Editor.dc.html`
The Konva canvas, `store.ts`, `snap.ts`, shortcuts and logic stay. The layout and look change:
- **Top bar:** ← Pages / name (rename by double-click), save state ("Saved · draft differs from
  version 7 on the display"), Undo/Redo, Versions (popover), Server preview,
  **Publish ⌘↵** as a `SplitButton` (second option: Publish and show now ⌘⇧↵).
- **Left panel 264 px**, tabs **Elements / Layers / Data**:
  - Elements: search (`/`), categories Basic, Time, Data, Household, Codes (+ My widgets),
    tiles 3 per row with icon and name (`ELEMENT_LABEL`). Click = add to the center, drag = add at
    the drop point. Replaces the old `ed-tools` toolbar with emoji.
  - Layers = `Layers.tsx`, Data = `DataPanel.tsx` (moved from the right panel).
- **Canvas:** dotted desk, info at the top left (800 × 480 · landscape, ideal colors),
  **context bar above the selection** (type, main option of the type, accent, Data, ⋯ = context
  menu), floating bar at the bottom (− 100 % +, Fit, Grid, Snapping, As on the panel),
  guides and distances (`--guide`), selection size below it.
- **Check before publishing** (chip at the bottom left): warnings the renderer reports (text that
  does not fit, widget without data…). Find out what render-core already reports (it reports the
  widget name for text that does not fit) and expose it via preview/publish; a click selects the
  affected element.
- **Inspector 300 px:** header with type icon, name, lock/hide; sections Layout
  (X, Y, W, H compact + alignment), the type section (the existing `Inspector`, `F6Inspector`,
  `WeatherInspector` restyled), **Show only if** (expression + `checkExpression`, "True now"),
  at the bottom "Save as my widget".

### 4.7 Schedule — `Schedule.dc.html`
- **Weekly timeline** (Mon–Sun × 0–24 h): rules (`device.rules`) as colored blocks,
  quiet hours (`quietStart`–`quietEnd`) hatched, the rest = playlist. A "now" line.
- Dragging in an empty spot creates a rule (snapping to 15 min), dragging the edges changes the
  time, dragging a block moves it. A click opens a **popover**: name, days, from–to, page (with
  thumbnail), enabled, Delete, Done. **Saves by itself** (`updateDevice({ rules })`, debounce 600 ms).
- Overlapping rules: the order in the array applies (as before). A rule list with drag reordering
  is in the "List" toggle next to the week.
- **Playlist:** Rotation Manual / On wake-up / By time (`rotation`), items with a handle (drag to
  reorder), duration, "Now · 7 min left" and the time of the next ones (with `time`), add a page.
  Saves by itself.
- **Quiet hours** (switch + times), **On battery** (summary, link to Device),
  **Board takes precedence** over the schedule (`boardFirst`, switch with an explanation).
- Rule colors: blue, yellow, green, … assigned by page (stable).

### 4.8 Device — `Device.dc.html`
- Header: thumbnail, name (inline rename, `updateDevice {name}`), state, Beep (`testSound`),
  Add display (pairing dialog, `States` item 2).
- Anchor tabs: Buttons, Battery, Power, Sound, Firmware.
- **Buttons:** illustration of the top edge (Left, Middle, Green), a 3 × 3 matrix (Short press,
  Double press, Hold); cell = button with an action menu (`ACTION_LABELS`), for "Show page…" a
  thumbnail of the page; blue dot = differs from `DEFAULT_BUTTON_MAP`; Restore defaults;
  saves by itself. `voice` only for Hold.
- **Battery and restarts:** mV chart (period 24 h / 7 days / 30 days) with restart marks,
  verdict (`BatteryHealth`), 4 numbers (drop under load, restarts with reason, brownouts),
  CSV in the ⋯ menu.
- **Power:** 3 radio cards with an explanation (`powerMode`), battery interval as a segment
  (`syncIntervalS`), advanced (`panelInit`, `cleanOnRefresh`, `minRefreshS`) in `details`.
- **Sound:** choice + play in the browser + play on the display.
- **Firmware:** version and state, OTA target (logic of `OtaEditor` / `Firmware.tsx` simplified:
  "Update automatically" = target the newest uploaded version; version list in an expandable part),
  `.bin` upload by drag and drop, link to the web flasher. Admin only.

### 4.9 Data sources — `Sources.dc.html`
- List on the left by group: **Calendars** (`calendarSources`), **Weather and warnings**
  (informational: weather is set in the widget, warnings by region), **Custom sources**
  (`customSources`), **Integrations** (Hermes webhooks, Quick messages). Each row has a status dot
  and one sentence of state.
- "Add source ▾": Google calendar (`/api/connectors/google/start`), ICS, HTTP/JSON/XML,
  Webhook, From template.
- Custom source detail: header (name, kind, "Used by N pages" with links),
  **error bar** with an explanation and "Try now" (`syncSource`), tabs **Request**
  (HTTP settings or webhook URL + token + curl), **Transform** (script on the left, result with
  fields on the right; a field can be copied as a binding), **History** (recent errors, payload).
  Test → `testSource`. Saving is explicit, then a "Saved" indicator.
- Hermes: webhook URL + test (`saveSettings`, `testWebhook`). Quick messages: list, add,
  delete (with an Undo toast), reorder by dragging.

### 4.10 Command palette — `Palette.dc.html`
- ⌘K / Ctrl+K anywhere. Groups Actions, Pages, Settings. **Search ignores accents and case**,
  match highlighting, ↑↓ ↵ Esc, Tab = more options, `>` = commands only.
- Actions at least: Send message, Add note, Refresh display, Show page X, Publish the current page
  (in the editor), New page, Go to …, Switch theme, Quiet hours on/off.
- A registry of actions in one module; screens add their own to it.

### 4.11 States and first run — `States.dc.html`
Implement all 9: logged out, first display (pairing, 6 code fields, auto-submit), display asleep
on battery (when it wakes up, what is waiting), offline (since when, last telemetry, what to try),
empty board, loading skeleton, editor without connection (changes in the browser, saved after
reconnecting), mobile offline (queue of outgoing messages — phase R7), confirmation of an
irreversible action (the only kind of confirmation in the app).

### 4.12 Mobile — `Mobile-Home.dc.html`, `Mobile-Send.dc.html`, `Mobile-Pages.dc.html`
- < 640 px: bottom bar (Home, Pages, Schedule, Device), no side panel.
- Home: display at full width, "Send message" 54 px, a row Photo / Page / Refresh,
  board with **swipe left = Done** (threshold 80 px, Undo toast).
- Schedule on mobile: list of the day's rules (day in the top bar), editing in a `Sheet`.
- `safe-area-inset-*` everywhere near the edges.

## 5. Server changes (minimum)

1. **`GET /api/devices/:id/upcoming?hours=12`** → `{ items: [{ at, until, pageId, pageName,
   reason: 'playlist' | 'rule' | 'quiet' | 'board' | 'message' }] }`. Computed only through
   `services/schedule.ts` (no duplicated logic in the client), including DST and rules across
   midnight. Tests in `vitest` like the others.
2. **Undoing "done"** for a note is handled by the client by sending later (no server change).
3. *(R7)* **Photo crop:** `ImageSpec.crop?: { x: number; y: number; zoom: number }`
   (center 0–1, zoom ≥ 1) in the protocol, renderer and preview + golden test.
4. *(optional)* `ScheduleRule.name?: string` (max 60). Without it the UI shows an automatic name
   "Mon–Fri 06:00–08:30".

## 6. Phases

One phase = one series of small commits, ending with build, tests and a visual check.

| Phase | Content | Done when |
|---|---|---|
| **R0 Foundations** | `tokens.css`, `lucide-react`, `ui/` components, `AppShell` + navigation + new routing (redirects of old hashes), `Toast`, `Dialog`, `Sheet`, `CommandPalette` skeleton. Old screens temporarily inside the new shell. | The whole app works in the new shell, light/dark mode, mobile bar. |
| **R1 Home + Send** | 4.2, 4.3, server 5.1. Delete `Send.tsx`, `Board.tsx`, `DeviceStrip.tsx` after moving the logic. | Everything from the Send and Board tabs can be done from Home; the share target works. |
| **R2 Pages** | 4.4, 4.5 (replaces `TemplateGallery.tsx` and the cards in `Pages.tsx`). | |
| **R3 Schedule** | 4.7 (replaces `PlaylistEditor`, `RulesEditor`, quiet hours from `DeviceConfig`/`Settings`). | A rule can be created by dragging and saves by itself. |
| **R4 Device + Data sources** | 4.8, 4.9 (dissolves `Settings.tsx`, `DeviceConfig.tsx`, `SourcesSettings.tsx`, `CalendarSettings.tsx` into the new places). | The Settings tab no longer exists. |
| **R5 Editor** | 4.6 (no change to the canvas logic). | No emoji, context bar, check before publishing. |
| **R6 Mobile + states + palette** | 4.10 complete, 4.11 (except the queue), 4.12. Accessibility pass. | Checklist 7 passes at 390 px. |
| **R7 Optional** | photo crop (5.3), offline queue in IndexedDB + notice, "Play the day" in Schedule, `ScheduleRule.name`. | |

## 7. Checklist for every phase

- [ ] Matches the design screen (spacing ± 2 px, typography, texts).
- [ ] No hex value in a component (except panel colors from `render-core`).
- [ ] Light and dark mode, 1440 and 390 px without horizontal scrolling.
- [ ] Every action works with the keyboard, focus is visible, `Esc` closes, `⌘↵` confirms.
- [ ] No `confirm()`, `alert()`, emoji icons.
- [ ] Loading, empty, error and offline states.
- [ ] `corepack pnpm -r run build` and `corepack pnpm -r test` pass; golden tests do not change.
- [ ] Replaced code and CSS removed (`styles.css`, `f5.css`, `editor.css`, `battery.css`).
- [ ] Nothing "works on the display" without checking on the display (rule from `CLAUDE.md`).

## 8. Terminology

| Use | Do not use |
|---|---|
| Publish, published, unpublished changes | Deploy, Release |
| Schedule (playlist + rules + quiet hours) | Plan, Timetable |
| Note (on the board), Done / Mark as done | Ack, Archive |
| Message (full screen), Photo | Alert |
| Show now | Switch |
| Display (the physical thing in texts), Device (the settings screen) | Screen, Panel (in UI texts) |
| Data sources | Settings |
