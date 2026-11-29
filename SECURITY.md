# Security policy

## Reporting a vulnerability

Please do **not** open a public issue for security problems. Use GitHub's
**private vulnerability reporting** (Security tab → "Report a vulnerability")
on this repository. Include steps to reproduce and the affected version or
commit. This is a hobby project maintained in spare time, so there is no
guaranteed response time, but reports are taken seriously.

## Supported versions

Only the latest commit on `main` is supported. There are no backported fixes.

## Deployment checklist

- Run the server behind a reverse proxy with HTTPS (the bundled `nginx.conf`
  is a starting point). Never expose the Node.js port directly.
- Set a strong `ADMIN_PASSWORD` (and `MEMBER_PASSWORD` if you use it), or use
  `AUTH_MODE=proxy` behind a forward-auth proxy such as Authelia, Authentik or
  oauth2-proxy. In proxy mode the server must be reachable **only** through
  that proxy, otherwise anyone can forge the user header.
- Generate secrets with `openssl rand -hex 32` and keep `.env` out of git.
- Keep `NODE_ENV=production`; the `DEV_*` variables are ignored there.

## Known limitations

- **OTA images are not signed** and the firmware does not enable Secure Boot.
  The device verifies TLS (CA bundle) and the SHA-256 announced by the server,
  so whoever controls the server or an admin account can push firmware to all
  paired devices. Protect the admin account accordingly.
- **The setup Wi-Fi access point has no password.** While a device is in
  setup mode (first boot, or when it cannot reach its server), someone nearby
  could connect to it and point it at another server. Finish setup promptly.
- **Voice notes** (optional) are sent to the configured speech-to-text
  provider and stored on the server together with their transcripts until you
  delete the data directory.
- **Custom data sources** may reach hosts on your LAN by design (link-local
  and cloud-metadata addresses are always blocked). Only admins can create
  them.
