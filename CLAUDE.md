# glimmer — collaboration notes for Claude Code

> **Este fork (geekmagic-desk):** a direção do projeto está em
> [`docs/PLANO.md`](docs/PLANO.md). Mudança principal: os dados (sessões,
> limites, apps) vêm de um Hub no computador (`hub/`), e o aparelho não guarda
> cookies nem tokens de conta. Upstream: remoto `upstream` (Avinava/glimmer).
> As notas abaixo são do glimmer e continuam valendo para o firmware.
>
> **Fase 1 (feita):** nome `desk` (`desk.local`, AP `desk-setup`,
> `FW_VERSION` `*-desk`). Token do aparelho (`settings.apiToken`, gerado no
> primeiro boot, nunca vazio) protege tudo menos `GET /api/state`, `/status`,
> a página e o pareamento: `Authorization: Bearer <token>` ou Basic
> `desk:<token>` (o `/update` só aceita Basic: `curl -u desk:<token> -F
> firmware=@…`). Pareamento: `POST /api/pair/start` mostra 4 dígitos na tela,
> `POST /api/pair {"code"}` devolve o token; regras em `src/data/pair_core.h`
> (testadas no `native`). O pareamento funciona na rede local e no AP; tudo
> aberto sem token só no AP de configuração **sem Wi-Fi salvo** (primeira
> instalação). Para regravar o filesystem sem cair no AP, embutir o
> `config.json` exportado (com `api_token`) como na receita abaixo, agora
> com `-u desk:<token>` em todos os `curl`.
>
> **Fase 2 (firmware):** tabela de agentes em `attention_core.h` (`claude`,
> `codex`, `agy`, `gemini`, `opencode`, `other`), evento `Error` no `/hook` e
> `Stop` com "your turn" escondido por 60 s para todo agente exceto o Claude.
> `POST`/`GET /api/desk/state` (token obrigatório, ≤ 2 KB, até 12 sessões em
> `src/data/sessions_core.h`) alimenta o canal `Sessions` (`ch_sessions.cpp`,
> até 6 linhas por página trocando a cada 5 s, desligado se vazio, sem notícia
> há 5 min ou na tela de noite).
>
> **Fase 5 (feita):** rotina de trabalho em `src/data/routine_core.h` (puro,
> testado no `native`) e `src/data/routine.{h,cpp}`: foco/pomodoro (`Focus`
> assume a rotação enquanto `mode != off`, aviso `sys:routine` de 15 s ao fim
> de cada fase, fila de atenção sempre interrompe), timer (1–180 min), recado
> (`Note` na rotação + rodapé âmbar em `Clock`/`Home`), modo reunião
> (`mainMeetingMode()` esconde `project`, `body`/detalhe e `tool` nos cartões e
> listas de agentes) e contagem regressiva (`Countdown` quando `at` está no
> futuro). Endpoints autenticados `GET/POST /api/desk/routine`, `POST
> /api/desk/{note,meeting,countdown}` (corpo ≤ 512 B); `note`, `meeting` e
> `countdown` persistem no `config.json`.

Hard-won facts from building this firmware, so future sessions don't re-walk
the same dead ends. Repo layout, house rules and CI: `AGENTS.md`. The
agent-facing card/MCP contract: `docs/AGENTS-GLIMMER.md`. Keep this tight.

## Hardware & build

- **Target**: GeekMagic SmallTV-Ultra — ESP8266 @ 160 MHz, 4 MB flash
  (`eagle.flash.4m1m.ld`, 1 MB LittleFS), ST7789 240×240. Backlight GPIO5 is
  **active-low PWM** (`analogWrite 0` = full bright). USB-C is power only.
- **No PSRAM, ~30 KB free heap** at idle. Never allocate a full 240×240 16bpp
  framebuffer (~115 KB). Literals in flash: `snprintf_P`/`PSTR`/`F()`.
- **Build**: `pio run -e nodemcuv2` (firmware), `pio run -e nodemcuv2 -t buildfs`
  (LittleFS image, `data/` → `/`), `pio test -e native` (host tests).
  Version: `-D FW_VERSION` in `platformio.ini`.
- **mDNS** `glimmer.local`; setup AP `glimmer-setup` (open) at `192.168.4.1`.
- **LittleFS files**: `/config.json` (settings), `/usage.bin` (history ring),
  `/weather.json` (last-good weather), `/fonts/*.vlw`, `/web/*`. A filesystem
  flash replaces all of them.

## Flashing (OTA over HTTP)

`POST /update`, form field exactly `firmware` or `filesystem`
(`ESP8266HTTPUpdateServer`). Firmware flash keeps the filesystem; filesystem
flash replaces it. `pio run -e ota` (espota) does **not** work — no ArduinoOTA.

Committed code: o CI publica a release `latest` deste fork em
`https://github.com/Yared98/geekmagic-desk/releases/download/latest/{firmware,littlefs,bridge}.bin`
(nunca as do Avinava/glimmer: gravam o glimmer). O `littlefs.bin` publicado
leva `{"wifi_from_sdk": true}` como `config.json`. Build locally only for
uncommitted changes. Passo a passo para quem não desenvolve: `FLASHING.md`.

**Firmware only** (no `data/` changes): just
`curl -F "firmware=@firmware.bin" http://<ip>/update`.

**Firmware + filesystem, preferred: bake the config in (no AP).** The device
keeps its config and never drops to the setup AP.

```bash
IP=<device-ip>; S=$(mktemp -d)            # scratch dir — will hold secrets
curl -sf -o "$S/cfg.json" http://$IP/api/export
jq -e '.wifi_ssid' "$S/cfg.json"          # raw config.json (snake_case keys);
                                          # camelCase/"***" = no config file, stop
cp -R data "$S/fs" && cp "$S/cfg.json" "$S/fs/config.json"
pio run -e nodemcuv2
PLATFORMIO_DATA_DIR="$S/fs" pio run -e nodemcuv2 -t buildfs
curl -F "firmware=@.pio/build/nodemcuv2/firmware.bin"   http://$IP/update
# wait for it to come back (curl --max-time poll on /api/state), then:
curl -F "filesystem=@.pio/build/nodemcuv2/littlefs.bin" http://$IP/update
trash "$S"                                # delete the secrets copy
pio run -e nodemcuv2 -t buildfs           # rebuild the normal (config-free) image
```

`PLATFORMIO_DATA_DIR` must be absolute. Usage history and the weather cache
are still lost (they live on the FS); history refills over 7 days.

**Fallback: restore via the setup AP.** Flash `littlefs.bin` as-is; the
device reboots into `glimmer-setup`. Join it, then:

```bash
curl -X POST -H 'Content-Type: application/json' \
     --data-binary @/tmp/glimmer-config-backup.json http://192.168.4.1/api/import
```

It reboots onto normal Wi-Fi. `/api/export` returns the raw config **with
secrets** (Wi-Fi password, keys) and is not auth-gated — treat backups as
secrets.

## VLW smooth fonts — the critical gotchas

1. **Path**: `Display::useFont(name)` calls `tft.loadFont("fonts/<name>",
   LittleFS)`; TFT_eSPI prepends `/` and appends `.vlw` → `/fonts/<name>.vlw`.
2. **Filesystem**: one-arg `tft.loadFont(name)` defaults to SPIFFS — a silent
   fail here. Always pass `LittleFS`.
3. **Silent failure**: a missing file prints to Serial and returns; later
   `drawString` uses the last loaded font, or GLCD 5×7. This ate days.
4. **Glyphs** (145 per font, fase 7): ASCII 0x20–0x7E, `°`, `·` and the
   Portuguese/Spanish set `ACCENTS` in `tools/genfonts.py` (same list in
   `Text::kAccents`, `src/data/text_core.h`, and `hub/lib/text.mjs`; tests
   check they match). Header ascent/descent are computed from ASCII only, so
   capitals like `Ã` overflow the line box by a few px instead of moving every
   layout. A missing glyph draws a **box**, so all outside text goes through
   `Text::copy` (via `Attention::copyStr`, `Routine::copyStr`,
   `Feeds::textCopy`): keeps the glyph set, folds the rest, never splits a
   UTF-8 sequence. Truncate with `Text::dropLast`, upper-case with
   `Text::upper`. Caps are bytes (an accent takes 2). The generator only
   writes the shipped fonts (`--all` for the rest). Encode `·` as
   `"\xC2\xB7"` in C.
5. **Heap**: `Api::tlsGetStream` calls `Display::releaseFont()` (frees ~2–5
   KB) before every TLS handshake (~25 KB peak). Keep that.
6. **Shipped** (`data/fonts/`): DMMono-11/14 (14 = texto da Home), PixelifySans-14/22, Silkscreen-12/16,
   VT323-32/44/64/86. The generator's matrix has more (DMMono-9/10,
   DMMono-13, Silkscreen-10, VT323-110) — don't ship unused ones (1 MB FS).

**VLW format** (verified against TFT_eSPI `Smooth_font.cpp`, big-endian):
header 24 B — u32 glyphCount, version (=11), fontSize, reserved, ascent,
descent. Per glyph 28 B, sorted by codepoint — u32 codepoint, height, width,
xAdvance, i32 dY (baseline→top, +up), i32 dX, u32 reserved. Then each
glyph's w×h grayscale bytes. Runbook: `.claude/skills/regenerate-fonts.md`.

## Display polarity / panel quirks

- `tft.invertDisplay(true)` is required; off = cream/washed colours. Exposed
  as `settings.invertDisplay` in case a panel revision differs.
- Theme `BG = 0x0000`: the design's `#0E0D12` reads cyan-grey on this panel.

## Channels & PARTIAL REDRAW DISCIPLINE

- `channel.h`: `Channel { name, enabled, draw, tick }`; `kChannels[]` in
  `main.cpp` registers them (order = rotation order). `recomputeActive()` runs
  every rotation tick, so settings toggles apply within one slide.
- `draw(ctx)` — full repaint on activation, may `Display::clear()`.
- `tick(ctx)` — 5 Hz while active. **Never** `Display::clear()` /
  `tft.fillScreen()`. File-static caches with sentinels (`-1`, `-2.f`) +
  per-region `paintX()` helpers that clear only their band; `draw()` seeds the
  cache. References: `ch_clock.cpp`, `ch_home.cpp`.
- **No animated transitions** — rotation is an instant cut.
- Indicator strip (y=230, 2 px): slide progress in the channel colour; solid
  amber (approval) / sky (question) on every screen while an agent waits.
- System screens (`drawSplash`, `drawConnecting`, `drawOtaProgress`) follow the
  same discipline; call `Display::resetSystemScreens()` from non-system entry
  points so the next one repaints its chrome.

## Fetch scheduler & heap gate

- No blocking "refresh all". `main.cpp` job table: weather, status-claude,
  status-openai. At most one job per loop pass, starts ≥ 3 s apart. The
  device fetches no account data: Claude/Codex/agy limits are pushed by
  desk-hub (`POST /api/desk/limits`, `src/data/limits_core.h`).
- A TLS job starts only when `ESP.getMaxFreeBlockSize() >= Api::kTlsFloor`
  (20 000); otherwise deferred 5 s and counted in `heap_refusals` — never an
  upstream failure. Weather is plain HTTP and skips the gate.
- `FetchPolicy::State` (`fetch_policy.h`): backoff 60→120→240→300 s,
  `Retry-After` honoured (≤ 6 h), credential latched bad only after **two**
  consecutive JSON 401/403. Errors surface only after 3 failures or a latched
  credential; until then stale data stays up.
- A job triggers a full redraw only when the data's *shape* changes
  (loading → valid → error); value changes are `tick()`'s job.
- Bodies are streamed into a filtered ArduinoJson parse (`tlsGetStream`) —
  never `getString()`.
- Hub limits: the body is validated as a whole (a bad piece refuses it, nothing
  applied); a provider absent from the body keeps what the device has. Numbers
  in the JSON can be integers: check with `isNumber()`, not `is<float>()`
  (ArduinoJson 7 is false for `39`).

## Credential states (`src/data/cred_state.h`)

- Since fase 3 the device holds no account keys. Claude/Codex `cred` is
  `NOT_SET` until a Hub push arrives, then `OK`; the other states in
  `cred_state.h` are no longer produced for them (kept for the helpers and
  their tests).
- `Setup` ("PAIR THE HUB", `desk-hub pair`) shows only when nothing has come
  from the Hub since boot (`mainHubSeen()`), 2 min after boot.
- Quotas channel (`ch_quotas.cpp`): rows for each provider with data, `showQuotas`.
  Each row starts with a 16x16 icon at 2x (`src/ui/quota_icons.cpp`, drawn
  first in the simulator's Quotas tab) in the source's colour, grey when stale.

## Stale data & night modes

- `Api::isStale`: Hub data older than 1 h (`Limits::kStaleS`) → dimmed hero
  + amber `STALE 1H` meta, never a takeover.
- `nightMode` 0 none, 1 dim, 2 clock (Night face only, no rotation), 3 dark
  (backlight off). Window = minutes past midnight; start == end disables.
- On the night face only these cards show (and wake a dark panel): `urgent`,
  a user's error card (agent `other`, not `sys:*`), and approvals/questions if
  `agentNightShow`. Others only light the strip (unseen in dark mode).

## Attention queue (agents, push, device notices)

- One queue (`attention_core.h`, 5 slots) behind `POST /push`, `GET /push`,
  `/push/clear`, `/hook`, MCP `push_card`/`clear_card`/`list_cards`, and the
  device's own `sys:*` notices. Upsert by id updates in place (no new
  interrupt unless the kind escalates); kind order = priority; a full queue
  never evicts an approval/input for something less important (push → 409).
- `/hook` takes the **trimmed** event from `tools/agents/glimmer-hook.sh`,
  never raw hook JSON (PostToolUse carries whole tool output; bodies > 2 KB
  are ignored). It always answers 200 so a hook can't block an agent.
- Items can be **hidden until `showAfter`**: Codex has no idle event, so its
  `Stop` queues a "your turn" card visible only after 60 s (`kCodexIdleS`);
  `UserPromptSubmit` clears it first if the user replies. Use
  `ordered(q, ord, now)` / `countWaiting(q, now)` for anything on screen.
- `Attention` channel = the full-screen card (holds ≤ 30 s, or until answered
  for approvals/inputs when `pinApprovals`; several holders cycle every 6 s).
  `Agents` channel = the list (≤ 3 rows; more → 2 rows + "+ N more").
- Card layout (`ch_attention.cpp`): centred `■ AGENT · project`, one VT323
  focal word/value (64, steps to 44), one muted detail line, kind-coloured
  status (`NEEDS YOU · 2M` / `WAITING · 2M`), queue dots or a time-left
  hairline.
- Enums are `K_*` / `SHOW_*` — `INPUT` is an Arduino macro.
- Keep `docs/AGENTS-GLIMMER.md` in sync with `attention_json.h`,
  `attention_core.h` and the MCP schema in `web.cpp`.

## Settings round-trip — four files

1. `src/core/storage.h` — field + default in `Settings`.
2. `src/core/storage.cpp` — `doc["snake_key"] | default` on load,
   `doc["snake_key"] = s.field` on save. Renaming a key needs a load-time
   fallback (see `tz_min`, `night_mode`).
3. `src/core/web.cpp` — `handleApiGetSettings` + `applyIfPresent` (camelCase).
   Runtime values are applied by `mainSettingsChanged()` after `Storage::save`.
4. `data/web/index.html` — input with `x-model="settings.fieldName"`.

## pixelBar

9 discrete segments with 1-px BG gaps, each fully lit or empty — **no partial
fills** (92% and 99% bars used to look like they crossed). Segment i lights
when `pct > i * 11.11`, so anything ≥ 89% is full.

## Common pitfalls

- **clangd noise** (missing `Arduino.h`, `uint16_t`…): no PlatformIO context.
  `pio run` is the truth.
- **Filesystem flash wipes config** unless baked in (see Flashing).
- **`ESP.restart()` doesn't reset the Wi-Fi RF** — after it the connect fails
  and the device strands in AP mode. Wi-Fi recovery is in-place, STA retries
  forever. At boot: 2 × 30 s attempts, then the setup AP, which retries the
  saved network every 180 s.
- **`Auth -1` / `Auth -2`** from a fetch = BearSSL handshake failed under heap
  pressure, not a bad key. Check `/api/state` `maxblk` / `heap_refusals`.
- **No sleep loops** in build/flash scripts; for "wait for the device" a short
  poll with `curl --max-time` is fine.

## Hub feeds: Today, Workers, PC, Agenda (phase 6)

- Pure rules and parsers in `src/data/feeds_core.h` (host-tested); RAM-only
  store in `src/data/feeds.{h,cpp}`. Contract: `docs/FASE6-TELAS.md` §1.
- Channels `ch_spend.cpp` (Today), `ch_workers.cpp`, `ch_pc.cpp`,
  `ch_agenda.cpp`. `feed_draw.h` holds the device-only helpers (local time
  via `localtime_r`, which the native build lacks, so the core takes the day
  as a string).
- Visibility lives in the core: Today = the device's own day and < 12 h old
  (STALE > 2 h); Workers < 10 min; PC <= 60 s; Agenda until `end`, starting
  within 24 h. Channel signature bits 16-19.
- Workers keep one cache per row; a running job's time is `s + age(at)`. PC
  compares per element. Agenda repaints its content only when a cached string
  or the ruler moved (once a minute).
- DONE card: hook events carry `elapsed_s`; `Item.done` turns the card SKY;
  `elapsed_s >= 600` plays a short confetti burst in `ch_attention.cpp`, once
  per card, then the card is repainted to restore its text.

## Pet (fase 6, idle sprite)

- `src/data/pet_core.h` (pure, tested in `native`) and `src/channels/ch_pet.cpp`,
  channel `Pet`, first in `kChannels[]`, signature bit 20. Shown after 5 min
  without agent activity (`mainIdleS()`), never on the night face.
- Activity: `mainNoteActivity()` runs on every valid `/hook` event and on
  `/api/desk/state` when a session is `working` or `needs_you`. Boot counts.
- Art: `data/pet/pet.bin` is generated, never hand-edited. Run `py tools/genpet.py`
  after changing `FRAMES` in the `scr-pet` block of `tools/screen-sim/index.html`.
  The sprite is read one frame at a time from LittleFS into a 256-byte buffer.
- Setting `showPet` (default `true`), label "Pet when idle" in the web UI.
- Desenho da Home: `homeStyle` (`home_style`, "Home style" na web): 0 Info (faixas
  de `docs/HOME.md` §2), 1 Pet (`petHomeDraw`/`petHomeTick`, `ch_pet_home.cpp`),
  2 Relógio (`homeClockDraw`/`homeClockTick`, `ch_home_clock.cpp`, `docs/HOME.md`
  §4, barras em `homeBar1`/`homeBar2`). Sem `home_style` no config, vem de
  `home_pet` (e da migração antiga de `show_pet_home`). Bits 23-24 da assinatura.
- Pets: só o padrão (lilás, `pet.bin`), o Dev (`dev.bin`) e o astronauta
  (`data-local`). Os valores 1 e 2 de `pet_kind` eram de pets removidos (arte
  de terceiros) e viram o padrão; não reaproveitar esses números nem pôr
  personagem de terceiros no repositório.
- Arquivos de uso pessoal (fontes AF80/AF40, ícones e astronauta da GeekMagic):
  `tools/genlocal.py` gera `data-local/` (no `.gitignore`, não redistribuir), que
  a gravação copia por cima de `data/`. Imagens `.dimg` (paleta + quadros) são
  lidas linha a linha por `src/ui/dimg.cpp`; o simulador lê os mesmos arquivos.
  Todo uso tem que funcionar sem eles (checar `LittleFS.exists` no `draw()`).
  O LittleFS tem 125 blocos de 8 KB e cada arquivo gasta blocos inteiros (cada
  pasta, dois): ícones vão num arquivo só com um quadro cada (`/gm/w.dimg`,
  `/gm/w30.dimg` por `HomeClock::owmFrame`, `/gm/th.dimg`). Com `data-local`
  sobram ~19 blocos; conferir o `buildfs` (`File system is full` não falha o build).
- Aparelho com firmware de fábrica (Ultra-V9.x, layout 4m3m): o nosso firmware
  não cabe no `/update` dele. Migrar pela ponte, `tools/bridge/README.md`.

## Market (cotações, fase 7)

- Lista de até 6 ativos em `settings.marketSymbols` (`market_symbols` no
  `config.json`, normalizada por `Market::normalizeList`, mesma regra do Hub).
  Trocar a lista apaga as cotações (`MarketStore::clear()`).
- Dados só em RAM (`src/data/market.{h,cpp}`) via `POST`/`GET /api/desk/market`.
  Regras puras em `src/data/market_core.h` (testes no `native`). Texto do Hub
  passa por `Text::copy`; `s` 1–7 bytes, `p` ≤ 10, `cs` ≤ 7.
- `ch_market.cpp`, logo depois de Agenda; bit 22 da assinatura. Cabeçalho y=8,
  linhas de 64 px (até 3 itens) ou 32 px (4–6). `tick()` repinta só a linha que
  mudou e o cabeçalho quando o texto muda (uma vez por minuto).
- Contrato, fontes e formatação: `docs/COTACAO.md`. Hub: `hub/lib/apps/market.mjs`.

## Where the design lives

The visual design (palette, type, layouts) is in the
`/tmp/smalltv-design/smalltv/project/screens.jsx` archive — not in this repo.
Tokens are mirrored in `src/core/theme.h` (RGB565) and `data/fonts/*.vlw`
(design-spec pixel sizes).
