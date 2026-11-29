# Disclaimer

This document clarifies, and does not limit, the warranty disclaimer and
limitation of liability in the MIT license ([LICENSE](LICENSE)). By using
inkhub you accept both.

1. Hardware and firmware. This project includes custom firmware for the
   Seeed Studio reTerminal E1002 and similar ESP32-S3 devices. Flashing
   custom firmware, changing partition tables, using OTA updates or the web
   flasher may erase data, make a device unusable ("brick" it), shorten
   battery or display life, or void the manufacturer's warranty. You do this
   entirely at your own risk. Always keep a backup of the original firmware.

2. Batteries and power. Battery percentage, battery-health and power-saving
   features are estimates. They are not a safety system. Follow the
   manufacturer's instructions for charging and handling lithium batteries.

3. No affiliation. This project is an independent community project. It is
   not affiliated with, endorsed by, or supported by Seeed Studio, E Ink
   Holdings, Espressif, Garmin, OpenAI, Nous Research (Hermes), Google, or
   any other company whose products or services it can be used with. All
   product names and trademarks belong to their respective owners.

4. Third-party services and unofficial APIs. Optional connectors talk to
   third-party services. The Garmin connector uses unofficial, undocumented
   endpoints that may change or stop working at any time, and using them may
   be against the provider's terms of service; you are solely responsible
   for whether and how you use it with your own account. Optional voice notes
   are sent to a speech-to-text provider (OpenAI) that you configure with
   your own API key; review that provider's terms and privacy policy first.

5. Personal and children's data. The software can store family messages,
   calendars, activity data, voice recordings and a children's savings
   ledger. You are the data controller for any data you put into your own
   installation and you are responsible for securing it (passwords, HTTPS,
   backups, network exposure) and for complying with the laws that apply to
   you. The savings feature is a motivational toy ledger, not a bank or a
   financial record; do not rely on it for accounting.

6. Security. The software is provided without any security guarantee. Do not
   expose it to the internet without HTTPS, strong passwords and a reverse
   proxy you control. Report vulnerabilities privately as described in
   SECURITY.md.

Third-party fonts, icons and libraries bundled with or used by this project
keep their own licenses; see docs/LICENSES.md.
