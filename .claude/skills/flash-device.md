---
name: flash-device
description: Use this skill to flash geekmagic-desk onto a GeekMagic SmallTV-Ultra — a stock device (Ultra-V9.x, through the migration bridge), a device already running the desk (firmware update), or one running upstream glimmer. Detects the device state, downloads the release images, flashes step by step and verifies each step. Trigger phrases — "flash my SmallTV", "flash the desk", "install geekmagic-desk", "update the desk firmware", "gravar o desk", "atualizar o firmware".
---

# Flash geekmagic-desk — guided

The source of truth is `FLASHING.md` in this repo; read it first and follow
it. This skill adds how to check each step and what never to do. Talk to the
user in their language, and confirm with them before every flash.

## Never

- Never use the images from `Avinava/glimmer/releases`: they install glimmer,
  not the desk. Images: `https://github.com/Yared98/geekmagic-desk/releases/download/latest/{firmware,littlefs,bridge}.bin`
  (or a local build, `FLASHING.md` "Compilar").
- Never flash `littlefs.bin` onto the stock firmware: it stops booting and
  only a UART flash recovers it. On a stock device, `bridge.bin` always goes first.
- Never flash through the device's own AP (`GIFTV`, `desk-bridge`,
  `desk-setup`) when the home LAN works: uploads stall over the AP.
- Never call the stock firmware's `/set?reset=1`.
- Never print, log or commit the Wi-Fi password, the device token or an
  `/api/export` file. Keep them in a temporary folder and delete it at the end.

## 1. Find out what the device runs

Ask for the IP (on the device screen, or the router) and check:

```bash
curl -s --max-time 4 http://<ip>/api/state   # desk: {"fw":"…-desk",…}; glimmer: "fw" without -desk
curl -s --max-time 4 http://<ip>/v.json      # stock: {"m":"SmallTV-Ultra","v":"Ultra-V9.0.xx"}
curl -s --max-time 4 http://<ip>/info        # bridge: {"bridge":1,…}
```

- `-desk` firmware → **update** (step 2).
- Stock → **first install** (step 3).
- Bridge already running → continue step 3 from the `littlefs.bin` upload.
- Upstream glimmer → `FLASHING.md`, "O aparelho roda o glimmer original".
- Nothing answers → the device is not on the LAN. Check its screen: `GIFTV`
  (stock, `FLASHING.md` step 1), `desk-bridge` or `desk-setup` (join it from
  a phone and open `http://192.168.4.1/`).

## 2. Update a desk

Only `firmware.bin` unless the user asks for the filesystem. It needs the
device token: the user pairs the browser (page → code on the screen) and
copies the token from the **Agents** tab, or uploads through the **Device**
tab themselves. With the token:

```bash
curl -u desk:<token> -F "firmware=@firmware.bin" http://<ip>/update
# poll until it answers with the new version
curl -s --max-time 2 http://<ip>/api/state
```

Before a filesystem flash, tell the user it wipes the config and the token
(page and Hub must pair again), or use the baked-config recipe in `CLAUDE.md`.

## 3. First install on a stock device

Confirm the device shows its home-LAN IP (stock firmware on the home Wi-Fi).
Then, one upload at a time, checking after each:

1. `curl -F "firmware=@bridge.bin" http://<ip>/update` → expect
   `Update Success`. Poll `curl -s --max-time 2 http://<ip>/info` (up to ~2 min)
   until `"bridge":1`, `"connected":true`.
   - `"src":"none"` or no answer after 2 min: the bridge opened the
     `desk-bridge` AP. The user joins it from a phone, opens
     `http://192.168.4.1/` and types the Wi-Fi there.
2. `curl -F "filesystem=@littlefs.bin" http://<ip>/update` → poll `/info` again.
3. `curl -F "firmware=@firmware.bin" http://<ip>/update` → poll `/api/state`
   until `"fw":"…-desk"` and `"wifi":"connected"`.

If the stock `/update` refuses `bridge.bin`, stop and report the message; do
not try other files.

## 4. After flashing

Point the user to `docs/COMECE-AQUI.md`: pair the browser, set the city and
the screens, install the Hub (`node hub/desk-hub.mjs pair <ip>`,
`install all`). Report what was flashed, the version from `/api/state`, and
anything left undone.
