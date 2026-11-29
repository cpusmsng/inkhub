# F0 – hardware tests

The test firmware `firmware/src/f0test` checks everything the main firmware relies on: panel
colors and pixel order, refresh timing, deep sleep and wake-up by buttons, battery, SHT4x, RTC,
buzzer, LED and USB detection via the PMIC. Results go into [`HARDWARE.md`](HARDWARE.md).

> Flashing the test firmware overwrites SenseCraft. **Back up the stock firmware first** and check
> the backup with `verify-flash`: `HARDWARE.md`, section "Back up the stock firmware first". The
> way back is in "Going back to SenseCraft".

## Flashing and serial console

```bash
cd firmware
python -m platformio run -e f0test -t upload --upload-port <SERIAL_PORT>
python -m platformio device monitor -p <SERIAL_PORT> -b 115200
```

On Windows, set `PLATFORMIO_CORE_DIR` to a short path first (`HARDWARE.md`, section PlatformIO).

Type a command letter in the console and press Enter. `h` prints the menu.

## Tests and what to watch

| Command | Test | What to note / photograph |
|---|---|---|
| `1` | test pattern | **photo** of the whole screen + macro detail of the middle part; line `[epd] ... refresh=` |
| `v`, then `1` | second init (Short) | photo; which variant has better colors |
| `2` | calibration page, 6 areas | **photo in daylight**, no flash, straight on, with white paper in the frame |
| `3` | all white | leftovers of the previous image (ghosting) |
| `b` | battery | mV on battery and on USB |
| `t` | SHT4x | temperature and humidity |
| `r` | RTC | time, `VL` (without a CR1220 it will be 1) |
| `p` | PMIC | **with and without USB** (on battery the console does not work – see below) |
| `s` | I²C scan | addresses on both buses |
| `k` | buttons for 20 s | each button with a short, long and double press |
| `z`, `l` | buzzer, LED | hear / see |
| `d60` | deep sleep 60 s | after wake-up `[wake] timer` |
| `d0` + KEY0 / KEY1 / KEY2 | wake-up by button | `[wake] button: KEYx`, beep, blink |
| `a30` | sleep loop 30 s | for measuring current with a multimeter; cancel with any character within 3 s after wake-up |

### Test pattern (`1`)

```
y   0–299   ┌ black ┬ white ┬ yellow ┬ red ┬ blue ┬ green ┐   red square top left,
            └───────┴───────┴────────┴─────┴──────┴───────┘   blue bottom right
y 300–389   ||  ||  ||  (2 px reference)          ////////////  1 px diagonals
            |   |   |   (1 px lines below them)   ////////////
y 390–479   50 % checkerboards: black/white, red/yellow, blue/white, green/white, black/yellow
```

- **Colors:** the bars from the left must be black, white, yellow, red, blue, green. A different
  order = different native codes than Seeed_GFX says.
- **Orientation:** red square top left, blue bottom right. Otherwise the image is rotated or mirrored.
- **Pixel order:** the 1 px lines must line up with the **left** edge of the 2 px lines above them
  and the diagonals must be smooth. If the 1 px lines sit under the right edge and the diagonals are
  jagged, the nibbles are swapped. You need a macro photo or a magnifier for this.

### PMIC without USB

Without USB the serial console does not work (the CH340 is powered from USB), so the LED shows the
result in the sleep loop `a30`: after each wake-up **1 long** blink = USB, **3 short** = battery,
**5 fast** = the PMIC does not answer. Steps: `a30`, unplug the cable, wait for the wake-up (or
press a button), watch the LED; plug the cable in, repeat. If `p` with USB prints
"SY6974B not responding", the board is v1.0/v1.1 and USB is detected via the CH340 RX line instead
(`HARDWARE.md`, USB power detection).

### Measuring current (optional)

Multimeter in series with the battery (JST connector on the board), `a30`, unplug USB. Note the
current in sleep and during a wake-up. The wiki target is ≈ 14 µA in sleep.
