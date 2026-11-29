# reTerminal E1002 hardware

Facts the firmware relies on. The "Verified" column says where a fact comes from:
`esptool` = read from a real unit, `schematic` = schematic V1.2, `code` = Seeed_GFX /
GxEPD2 / SenseCraft_HMI sources, `wiki` = Seeed wiki, `unit` = tested on a real unit with the
F0 test firmware (`docs/F0-TEST.md`), `—` = not verified on a unit yet.

## The device

| Property | Value | Verified |
|---|---|---|
| Chip | ESP32-S3 (QFN56) rev v0.2, dual core 240 MHz | esptool |
| PSRAM | 8 MB, octal (OPI), 3.3 V (ESP32-S3R8) | esptool + Espressif datasheet |
| Flash | 32 MB, Winbond W25Q256JV (ID `ef4019`), quad, 3.3 V | esptool + schematic |
| Crystal | 40 MHz | esptool |
| USB-UART | CH340 (`1A86:7523`); shows up as a serial port (`/dev/ttyUSB*`, `/dev/cu.wchusbserial*`, `COMx`) | OS |
| Board revision | v1.1 = ETA6003 charger, v1.2 = SY6974B PMIC on I²C1; check with the F0 I²C scan | schematic |

## Measurements on a reference unit (F0 test firmware, over the serial console)

| Test | Result |
|---|---|
| info | ESP32-S3 rev 2, 240 MHz, flash 32 MB, PSRAM 8192 kB (7997 kB free), SDK v5.5.5 |
| battery (on USB) | 4128 mV, ~92 % |
| SHT40 | 23.8 °C, 39.5 % RH, CRC OK |
| RTC PCF8563 | runs, `VL=0` (time valid even without a CR1220, the battery stayed connected); CLKOUT was on (`0x0D = 0x90`) → switch it off before sleep |
| I²C0 | `0x44`, `0x51` |
| I²C1 (39/40) | **nothing** on that unit → no SY6974B PMIC, board v1.0/v1.1 (ETA6003) |
| USB via the CH340 RX line | with USB: GPIO44 HIGH ✔ |
| test pattern, SeeedFull init | power on 175 ms, transfer of 192 kB 161 ms, **refresh 22.8 s** at 23.8 °C, power off 150 ms |
| LED, buzzer | work |

## Firmware – using the device

| Action | How |
|---|---|
| Wi-Fi and server setup | by itself on first boot; otherwise **hold KEY1 + KEY2 (middle + left) for 3 s** at boot, after a wake-up by button or during pairing |
| Pairing | the display shows a 6-digit code → web app "Add display" |
| Wrong server URL | after 3 responses that are not an inkhub server (404, HTML) it goes back to setup with an explanation |
| Revoked device | the server returns 401 → the device deletes its token and starts pairing |
| Server unreachable | sleep 60 s, 120 s, … max 1 h; after 3 attempts an "offline since HH:MM" badge |

The setup portal is a Wi-Fi access point named `eink-XXXX` (last 4 hex digits of the MAC) with a
QR code on the display. It has no password, so finish setup promptly (see `SECURITY.md`).

### Verified on a reference unit (firmware 0.1.0 against a development server)

| Test | Result |
|---|---|
| first boot without settings | portal `eink-XXXX`, QR code, save, restart ✔ |
| wrong URL (some other server, 404) | back to setup with an explanation after 3 attempts ✔ |
| `https://` on an http server (TLS error) | back to setup after 6 attempts ✔ |
| pairing by code | 202 → confirm → 200, token in NVS, first frame (3.7 kB) on the display ✔ |
| telemetry | battery 4132 mV/94 %, USB, 24.4 °C, 39.6 %, RSSI −65, no errors ✔ |
| USB mode, push from the server | page change → frame in ~1 s, on the display after 23 s ✔ |
| restart without content change | sync in 8 s **without a panel refresh** ✔ |
| buttons on USB | middle next, left previous, green refresh; frame 2–3 s after the press ✔ |
| server outage during long-poll | retry with backoff, recovers without intervention ✔ |
| USB unplugged | detected via the CH340 RX line, the server switched to sleep (20 min) ✔ |
| wake-up by button on battery | middle → event → next page → sleep ✔ |
| Wi-Fi after flashing (no cache) | 5–8 s |
| awake time without change on battery (target < 4 s), sleep current | **not measured yet** |

Serial log (115200 baud): prefixes `[main] [wifi] [pair] [api] [frame] [epd] [key] [stay] [sleep]`,
errors as `ERROR` (the last 5 go into telemetry).

## Pins

| Function | GPIO | Note | Verified |
|---|---|---|---|
| ePaper SCK / MOSI | 7 / 9 | shared with SD | code + schematic |
| ePaper CS / DC / RST / BUSY | 10 / 11 / 12 / 13 | BUSY **active LOW** (LOW = busy) | code + schematic |
| SD CS / MISO / EN / DET | 14 / 8 / 16 / 15 | DET = LOW with a card inserted | schematic |
| KEY0 right green / KEY1 middle / KEY2 left | 3 / 4 / 5 | active-low, wake-up ext1 `ANY_LOW` | schematic + wiki |
| LED | 6 | inverted (LOW = on) | schematic |
| Buzzer | 45 | strapping pin, do not use during boot | schematic |
| Battery ADC | 1 | TPS22916 → divider 10k/10k → ×2 | schematic + code |
| Battery enable | 21 | HIGH, wait ≥ 10 ms, measure, LOW | schematic + wiki |
| I²C0 SDA / SCL | 19 / 20 | SHT40 `0x44`, PCF8563T `0x51` (INT only on a test point) | schematic |
| I²C1 SDA / SCL | 39 / 40 | PMIC SY6974B `0x6B` (board v1.2 only) | schematic + code |
| PDM mic CLK / DATA / PWR_EN | 42 / 41 / 38 | voice note (0.3.0): PWR_EN HIGH only while recording, otherwise LOW; polarity and signal level **not verified** | schematic |
| UART1 | 17 / 18 | broken out, unused | schematic |
| Debug UART TX / RX | 43 / 44 | via CH340; this is **UART0** = `Serial` in Arduino (not `Serial1`) | schematic |
| Touch | 47 / 48 | unused | schematic |

## USB power detection

On schematic V1.2 there is **no GPIO** for VBUS or the charging state (CHRG/STAT goes to the red
LED, `/INT` to a test point). The options:

- **board v1.2 (SY6974B):** via I²C1 (39/40), address `0x6B`, register `REG08`,
  `bus_stat = (reg08 >> 5) & 0x07`; "No input" = no USB. This is how Seeed does it in
  `SenseCraft_HMI/src/boards/common/pmic_sy6974.cpp`, treating the PMIC as optional.
- **board v1.0/v1.1 (ETA6003):** no I²C. A fallback heuristic (battery voltage above ~4.15 V and
  rising) is unreliable and is not used for decisions.

**Units without the PMIC** (nothing answers on I²C1) use a detection that needs no extra pin: the
CH340 is powered from USB VBUS and its TXD (= ESP32 RX, GPIO44) idles HIGH. Without USB the CH340
has no power and GPIO44 with a pull-down reads LOW. Measurement: disable UART0, `INPUT_PULLDOWN`,
20 samples. The firmware uses the PMIC when it answers and the CH340 line otherwise (`usbPresent()`
in `firmware/src/app/hw.cpp`), so power mode `auto` works on both board revisions.

## Panel GDEP073E01 (Spectra 6, ED2208 controller)

**Native color codes** (Seeed_GFX `TFT_Drivers/ED2208_Defines.h`, the same in GxEPD2
`GxEPD2_730c_GDEP073E01.cpp`):

| Color | Code |
|---|---|
| black | `0x0` |
| white | `0x1` |
| yellow | `0x2` |
| red | `0x3` |
| (orange, Spectra 6 does not have it) | `0x4` |
| blue | `0x5` |
| green | `0x6` |

**Pixel order:** 2 px per byte, **left pixel in the high nibble**, row by row from the top left
corner, 400 B per row, 192 000 B in total. The controller does not rotate or mirror
(`EPD_HORIZONTAL_MIRROR` is off in Setup521). An `.eif` frame of format 1 is therefore exactly this
buffer and the firmware sends it after command `0x10` without conversion (check with the F0 test
pattern).

**SPI:** 10 MHz, mode 0 (Seeed). The datasheet allows a min. cycle of 50 ns → 20 MHz ceiling.

**Sequence (Seeed `ED2208_Init.h`, full init):**

```
reset: RST LOW 20 ms, HIGH 10 ms
AA 49 55 20 08 09 18     01 3F 00 32 2A 0E 2A     00 5F 69
03 00 54 00 44           05 40 1F 1F 2C           06 6F 1F 16 25
08 6F 1F 1F 22           13 00 04                 30 02
41 00   50 3F   60 02 00   61 03 20 01 E0   82 1E   84 01   86 00
E3 2F   E0 00   E6 00
04 (power on) → wait for BUSY
10 + 192000 B of data
12 00 (refresh) → wait for BUSY        (the datasheet says parameter 01, the libraries send 00)
02 00 (power off) → wait for BUSY
07 A5 (deep sleep, GxEPD2 hibernate; Seeed does not send it) → wake-up only by HW reset
```

GxEPD2 uses a shorter init (`01 3F`, `06 6F 1F 17 49`, `30 08`, without 13/41/82/86/E0/E6).
The server can select either one per device (`panel.init`, see `docs/PROTOCOL.md`).

**Timing and temperature:** full refresh 15–22 s (Good Display), GxEPD2 assumes 15 s. Operation
0–50 °C, storage −25 to +60 °C. **The datasheet gives no minimum interval between refreshes**
→ default `min_refresh_s = 180`, configurable. The datasheet recommends refreshing at least once
every 24 h (otherwise ghosting) and storing the panel with a white image → a nightly cleaning
refresh makes sense.

## Sleep and battery

- Wake-up from deep sleep: ext1 `ANY_LOW` on GPIO 3, 4, 5 + timer. Before sleep
  `rtc_gpio_pullup_en`, `rtc_gpio_pulldown_dis` (wiki), SD EN (16) LOW, VBAT_EN (21) LOW,
  MIC PWR (38) LOW, panel `07 A5`. The wiki states ≈ 14 µA. **Not verified.**
- Battery: `analogReadMilliVolts(1) × 2`; 4.2 V full, 3.3 V empty, LiPo 2000 mAh.

### Battery and brownout (firmware 0.3.1)

- **Measurement:** VBAT_EN (21) stays HIGH while awake (the 10k/10k divider draws ~0.2 mA,
  negligible against ~100 mA while awake), LOW with `gpio_hold` before sleep. Resting voltage right
  after boot (16 reads), then the `vbat` task (priority 2, core 1, 3 kB stack) reads a batch of
  8 samples every 20 ms. ADC1 (GPIO1) does not clash with Wi-Fi (only ADC2 does), the panel uses SPI
  and waits for BUSY with `delay(5)`, so measuring during a refresh does not disturb the driver. Only
  this task reads the ADC.
- **What the measurement misses:** short Wi-Fi TX peaks (a few ms) are smoothed by the average of
  3 batches (60 ms) and the divider may have a filter capacitor – the real minimum is likely lower.
  The values are comparable with each other (wear trend), not absolute.
- **Brownout detector:** pioarduino 55.03.312 (ESP-IDF 5.5) has `CONFIG_ESP_BROWNOUT_DET=y`,
  `CONFIG_ESP_BROWNOUT_DET_LVL_SEL_7` = **lowest level** (around 2.4–2.5 V on the chip supply for
  the ESP32-S3 according to ESP-IDF) in sdkconfig. It is left as is: it lives in the
  bootloader/sdkconfig and changing it would need flashing over USB; a higher threshold would also
  restart earlier, not less often. A brownout reset reports `esp_reset_reason() = ESP_RST_BROWNOUT`
  (`brownout`).
- **Why a worn battery shuts the device down:** 3.3 V for the chip comes through a regulator from
  the cell; at a current peak (Wi-Fi TX ~300 mA, refresh) the cell voltage drops by I × R_internal.
  A healthy LiPo has ~0.1–0.2 Ω (a drop of ~0.1 V), an old one 0.5–1 Ω or more (0.3–0.5 V). When the
  cell voltage under load falls below ~3.3 V + the regulator dropout, the 3.3 V rail sags and the
  chip restarts (brownout), or the cell protection circuit cuts off → after plugging in USB this is
  `power_on` with `prev_state: awake`.
- **Not verified on a unit:** whether RTC memory survives a brownout (the `source` field in the
  report shows it), the real height of the peaks, the cell protection circuit (DW01 or another,
  cut-off threshold).

## PlatformIO

- Platform `pioarduino` **55.03.312-1** (Arduino-ESP32 3.3.12, ESP-IDF 5.5.5):
  `https://github.com/pioarduino/platform-espressif32/releases/download/55.03.312-1/platform-espressif32.zip`
- `board = esp32-s3-devkitc-1`, `board_build.arduino.memory_type = qio_opi`,
  `board_upload.flash_size = 32MB`, own partition table for 32 MB, `-DBOARD_HAS_PSRAM`.
  **Not** `esp32-s3-devkitc-1-n32r8v` (that one is `opi_opi`, octal flash, does not match).
- **Windows: 260-character path limit.** The `esp32-arduino-libs` package has longer paths and does
  not unpack under `~/.platformio` (`FileNotFoundError ... pkg-installing-...`). Fix: a short
  PlatformIO directory, e.g. set `PLATFORMIO_CORE_DIR` to `<PIO_CORE_DIR>` (such as a folder in the
  drive root) before every `platformio` command, or enable Long Paths in Windows.
- Seeed's stock firmware has `DIO`, 80 MHz in its header. inkhub uses `qio` (the W25Q256JV flash
  supports QIO); if boot fails, switch to `board_build.flash_mode = dio`.
- The CH340 returns corrupted data at 921600 baud ("Corrupt data, expected 0x1000 bytes"). Use
  **460800** (`upload_speed` in `platformio.ini`).

## Back up the stock firmware first

Flashing inkhub overwrites Seeed's SenseCraft HMI firmware. Before the first flash, read the
**whole 32 MB flash** into a file and keep it **outside the repository** (the `.gitignore` already
ignores `stock-*.bin`). It also contains NVS with your SenseCraft Wi-Fi and pairing, so treat it as
private.

Install esptool (`pip install esptool`), connect the device over USB-C
and find its serial port (`<SERIAL_PORT>`, e.g. `/dev/ttyUSB0` on Linux, `/dev/cu.wchusbserial…`
on macOS, `COM5` on Windows). Then:

```bash
# read the whole flash (0x2000000 = 32 MB); takes a few minutes
python -m esptool --chip esp32s3 --port <SERIAL_PORT> --baud 460800 read-flash 0 0x2000000 stock-e1002.bin
# check that the file matches the chip
python -m esptool --chip esp32s3 --port <SERIAL_PORT> --baud 460800 verify-flash 0 stock-e1002.bin
# keep a checksum next to the backup
sha256sum stock-e1002.bin > stock-e1002.bin.sha256
```

`verify-flash` must report "digest matched". Older esptool versions spell the commands
`read_flash` / `verify_flash` / `write_flash`. Do not go above 460800 baud (see PlatformIO above).
Copy the backup somewhere safe (a second disk or your backup system).

### Going back to SenseCraft

1. Connect the device over USB-C; there is no need to switch off the power switch.
2. Write the whole backup back:

   ```bash
   python -m esptool --chip esp32s3 --port <SERIAL_PORT> --baud 460800 write-flash 0 stock-e1002.bin
   ```

3. The device restarts into SenseCraft HMI with the original Wi-Fi and pairing (they are in NVS in
   the backup). If that does not work, Seeed's web flasher on the SenseCraft HMI device page
   (Device → Firmware) installs the current stock firmware from scratch; then pair the device in
   SenseCraft again.
