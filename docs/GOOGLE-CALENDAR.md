# Calendar on the display: ICS URL and Google Calendar

The Calendar widget takes events from two kinds of sources:

| Source | When to use | What you need |
|---|---|---|
| **ICS URL** | right away, no Google Cloud project; also iCloud, Outlook, Nextcloud | `SECRETS_KEY` in `.env` |
| **Google Calendar (OAuth)** | fast updates (within 5 min), several accounts, choice of calendars | `SECRETS_KEY`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` |

The server syncs both kinds every 5 minutes into a local cache; the display never waits for Google.
ICS URLs and Google refresh tokens are secrets: they are stored encrypted (AES-256-GCM) and never
sent back to the browser. Only admins can add and change sources.

## 0. Secrets vault key (required for both sources)

```bash
openssl rand -hex 32
```

Put the result (64 hex characters) into `.env` on the server as `SECRETS_KEY=…` and restart the
container. Keep a copy of the key in a password manager: if it is lost or changed, the stored ICS
URLs and Google tokens cannot be read and have to be added/connected again.

---

## 1. ICS URL from Google Calendar (no Google Cloud)

1. Open <https://calendar.google.com> on a computer (the mobile app cannot do this).
2. Gear icon at the top right → **Settings**.
3. On the left, under **Settings for my calendars**, click the calendar (e.g. your name or "Family").
4. Scroll to **Integrate calendar** and copy **Secret address in iCal format**
   (`https://calendar.google.com/calendar/ical/…/private-…/basic.ics`).
   *Not* "Public address" – that only works for a public calendar.
5. In the inkhub web app: **Data sources → Add source → ICS**, enter a name, the URL and a palette
   color, and click **Test**. The events show up right away.

Pitfalls:

- **The secret address is a password.** Whoever has it sees the whole calendar. If it leaks, click
  **Reset** in the same place (the old address stops working) and put the new one into inkhub
  (edit the source → URL).
- **Google updates the ICS export with a delay** (often several hours). inkhub asks every 5 minutes,
  but a new event appears in the export only later. If you want changes right away, use the Google
  OAuth connector (section 2).
- Private events are in the secret address with their full title; the widget has an option to
  **Hide titles of private events**.
- ICS cannot reliably tell declined invitations apart (it does not say who "me" is) – OAuth hides them.

Other calendars:

- **iCloud:** Calendar → share calendar → **Public Calendar** → copy the `webcal://…` link (inkhub
  turns it into `https://`). Note that public means available to anyone with the link.
- **Outlook.com / Microsoft 365:** Settings → Calendar → Shared calendars →
  **Publish a calendar** → "Can view all details" → the **ICS** link.
- **Nextcloud / Radicale on your LAN or VPN:** private addresses (192.168.x.x, 10.x, VPN ranges) are
  allowed. Only link-local addresses and the cloud metadata server (`169.254.169.254`) are blocked.

Limits: response at most 5 MB, timeout 20 s, at most 5 redirects (each one is checked again).

---

## 2. Google Calendar via OAuth (Google Cloud project)

The app has **read-only** access and asks for two narrow scopes:

- `https://www.googleapis.com/auth/calendar.calendarlist.readonly` – list of calendars
  (own, shared, subscribed),
- `https://www.googleapis.com/auth/calendar.events.readonly` – events.

(Checked against Google's "Choose Google Calendar API scopes" documentation, 11/2026. The broader
`calendar.readonly` is not needed.)

### 2.1 Project and API

1. <https://console.cloud.google.com> → sign in with your Google account.
2. Project picker at the top → **New project** → a name such as `inkhub` → **Create**.
   Make sure this project is selected.
3. **APIs & Services → Library** → search for **Google Calendar API** → **Enable**.

### 2.2 Consent screen (Google Auth Platform)

Google renamed "OAuth consent screen" to **Google Auth Platform** (left menu: Branding, Audience,
Data Access, Clients). If you see the old screen, the steps are the same, only named differently.

1. **APIs & Services → OAuth consent screen** (or **Google Auth Platform**) → **Get started**.
2. **App information:** App name `inkhub`, User support email = your e-mail.
3. **Audience:** **External**. (Internal is only for a Google Workspace organization – it does not
   work with a regular Gmail account.)
4. **Contact information:** your e-mail → **Finish** → **Create**.
5. **Branding → Authorized domains:** add your domain (e.g. `example.com` for
   `inkhub.example.com`) → **Save**.
6. **Data Access → Add or remove scopes:** type `calendar` into the filter and check exactly
   `.../auth/calendar.calendarlist.readonly` and `.../auth/calendar.events.readonly`
   → **Update** → **Save**. Google lists them as "sensitive scopes" (that is fine, see pitfalls).

### 2.3 OAuth client

1. **Clients** (or **APIs & Services → Credentials → Create credentials → OAuth client ID**).
2. Application type: **Web application**, name `inkhub-server`.
3. **Authorized JavaScript origins:** nothing needed.
4. **Authorized redirect URIs:** exactly
   `https://inkhub.example.com/api/connectors/google/callback` (your `SERVICE_URL`)
   (no trailing slash; it must match character by character, otherwise Google returns
   `redirect_uri_mismatch`).
5. **Create** → copy the **Client ID** and **Client secret** (the secret is not shown in full again
   later – if you lose it, add a new secret in the client details).

### 2.4 Switch to "In production" (important)

**Audience → Publishing status → Publish app → Confirm.** The status must be **In production**.

While the app is in **Testing**, Google issues refresh tokens valid for only **7 days** – after a
week the display would stop showing the calendar with the state "Needs reconnecting". You **do not
need to start verification** for family use; Google may offer it, you can ignore it.

### 2.5 `.env` on the server

```env
SECRETS_KEY=<64 hex from section 0>
GOOGLE_CLIENT_ID=<…>.apps.googleusercontent.com
GOOGLE_CLIENT_SECRET=<…>
# only if the redirect differs from <SERVICE_URL>/api/connectors/google/callback
# GOOGLE_REDIRECT_URI=https://inkhub.example.com/api/connectors/google/callback
```

Restart the container (`docker compose up -d eink-server`).

### 2.6 Connecting an account

1. inkhub web app (as admin) → **Data sources → Add source → Google calendar**.
2. Pick the account. You will see **"Google hasn't verified this app"** → **Advanced** →
   **Go to inkhub (unsafe)**. That is expected: the app is yours and not verified by Google.
3. On the consent screen **check both boxes** (calendar list and events). Without them inkhub
   refuses the connection and explains why.
4. Back in inkhub, pick the calendars (only the primary one is on by default), give them a short
   name and a palette color (inkhub suggests the closest one to the color in Google Calendar).

Another family member: the same steps, they just pick their own Google account (an inkhub admin must
be logged in at the time, e.g. on the family member's computer, which signs in to Google first). Each
account has its own source and its own selection of calendars. Connecting the same account again
only refreshes the token.

### 2.7 Google OAuth pitfalls

- **Testing = 7 days.** A refresh token from an app in Testing expires after 7 days
  (Google OAuth 2.0 documentation, "Refresh token expiration"). Always **In production**.
- An **unverified app** with sensitive scopes shows a warning (Advanced → Continue) and has a limit
  of **100 new users** over the whole life of the project. Enough for a family.
- **6 months of inactivity:** a refresh token expires when it has not been used for 6 months. inkhub
  uses it every 5 minutes, so this only happens if the server is off for a long time.
- **100 refresh tokens** per Google account and OAuth client; another connection silently invalidates
  the oldest token. No need to "connect again just in case".
- Removing access manually at <https://myaccount.google.com/permissions> invalidates the token.
- When Google revokes the token, the source goes to **"Needs reconnecting"**, the widget keeps
  showing the last stored events marked **"old data · date time"** and the server sends a
  notification. Fix: Data sources → the source → **Reconnect**.
- If Google returns no refresh token (it happens when the app already has consent), remove its access
  at <https://myaccount.google.com/permissions> and connect again. inkhub sends `prompt=consent`, so
  this should not happen.
- Deleting the source in inkhub also revokes the token at Google.

### 2.8 How it works (for maintainers)

- Authorization Code flow on the server with PKCE (S256) and a one-time `state` (valid for 10 min,
  bound to the admin who started connecting), `access_type=offline`, `prompt=consent`.
- The callback `GET /api/connectors/google/callback` requires login: Google redirects the browser,
  which sends the `session` cookie (SameSite=Lax on a GET navigation), so nginx and any proxy in
  front need no changes.
- `calendarList.list` once an hour; new calendars are added switched off, vanished ones are deleted.
- `events.list` for each enabled calendar: full sync once a day (window today to +35 days,
  `singleEvents=true`, `orderBy=startTime`, `timeZone` = `TZ_DISPLAY`), incremental in between via
  `syncToken` (Google does not allow combining `syncToken` with `timeMin`/`timeMax`/`orderBy`). On
  `410 Gone` the calendar's cache is dropped and a full sync follows.
- Cancelled events and events you declined (`attendees[self].responseStatus=declined`) are not shown.
  `visibility=private|confidential` = private.
- Push notifications (`events.watch`) are not used: they need a public HTTPS webhook with a verified
  domain and channel renewal; 5-minute polling is enough.
