#pragma once
#include <Arduino.h>
#include <ArduinoJson.h>

// All persisted settings. Loaded from /config.json on LittleFS, fall back to defaults.
struct Settings {
    String   wifiSSID;
    String   wifiPass;
    // Só leitura, não é salvo: config.json montado para migrar um aparelho de
    // fábrica pede para usar a rede salva na área do SDK (main.cpp, importSdkWifi).
    bool     wifiFromSdk = false;
    String   codexModelLabel;  // user-set status bar label, e.g. "GPT-5"
    uint32_t refreshMin    = 5;
    uint32_t channelSec    = 8;
    uint8_t  brightness    = 80;     // 0-100
    int16_t  tzMinutes     = 0;      // signed offset from UTC in minutes, -720..+840.
                                     // Allows 30/45-minute timezones (India +330, Nepal +345).
    bool     showClaude    = true;
    bool     showCodex     = true;
    bool     showHome      = true;
    bool     showClock     = true;
    bool     showForecast  = true;
    bool     showAiDash    = true;
    bool     showQuotas    = true;
    bool     showInfo      = true;
    bool     showTrend     = true;
    bool     showSpend     = true;   // Today: tokens today (Hub feed)
    bool     showWorkers   = true;   // Workers: delegated jobs (Hub feed)
    bool     showPc        = true;   // PC: CPU / memory / GPU (Hub feed)
    bool     showAgenda    = true;   // Agenda: next meeting (Hub feed)
    bool     showMarket    = true;   // Market: configurable quotes (Hub feed, needs desk-hub)
    bool     showPet       = true;   // Pet: idle sprite after 5 min without agent activity
    uint8_t  homeStyle     = 0;      // Home: 0 metrics, 1 pet, 2 clock (HomeClock::Style)
    uint8_t  homeBar1      = 1;      // Home Relógio bar 1 source (HomeClock::Bar, 0 = off)
    uint8_t  homeBar2      = 2;      // Home Relógio bar 2 source
    bool     petOnAlerts   = true;   // Show selected pet on "Your turn" (K_INPUT) cards
    uint8_t  petKind       = 0;      // Pet::Kind — 0 default, 3 dev, 4 astronaut
    bool     showStatus    = false;  // vendor status pages (2 extra TLS calls / 15 min)
    bool     autoRotate    = true;
    bool     claudeWeeklyHero = false;
    bool     codexWeeklyHero  = false;
    bool     clock24h      = true;
    // Display polarity for this panel — keep true for SmallTV-Ultra ST7789.
    bool     invertDisplay = true;

    // Night window (local minutes past midnight; start == end disables).
    uint8_t  nightMode     = 0;      // Night::Mode — 0 none, 1 dim, 2 clock, 3 dark
    uint16_t nightStartMin = 22 * 60;
    uint16_t nightEndMin   = 7 * 60;
    uint8_t  nightBright   = 15;

    // Weather (Open-Meteo, no key needed)
    float    weatherLat    = 0.0f;
    float    weatherLon    = 0.0f;
    bool     showWeather   = true;
    bool     useFahrenheit = false;

    // Personalization
    String   userName;                // shown on the greeting splash + clock

    // Agents (push / MCP / hooks)
    bool     pinApprovals   = true;  // approvals/questions hold the screen until answered
    bool     flashApprovals = true;  // ...and the frame + backlight blink for the first 3 min
    uint16_t approvalTtlMin = 30;    // safety expiry when no clearing hook event arrives
    bool     agentDoneCards = false; // short "DONE" card when an agent finishes
    bool     agentNightShow = false; // at night: false = strip only, true = interrupt

    // Push API auth (also used for MCP)
    String   apiToken;                // bearer token for /push and /mcp

    // Work routine (persisted fields; active focus/timer resets on reboot)
    String   routineNote;             // <= 39 chars ("" = none)
    bool     meetingMode    = false;  // hide project/detail/tool on agent screens
    String   countdownLabel;          // <= 15 chars
    uint32_t countdownAt    = 0;      // epoch seconds (0 = none)

    // Market quotes: "PETR4,USD-BRL,AAPL" (<= 6 symbols, <= 80 bytes, "" = off)
    String   marketSymbols;
};

namespace Storage {
    void     begin();           // mounts LittleFS
    Settings load();
    bool     save(const Settings& s);
    // Validate a full config.json body and atomically replace the stored one.
    bool     importRaw(const String& json);
    void     factoryReset();

    // POSIX TZ string for the fixed offset ("UTC-5:30" for +05:30) and apply it.
    void     applyTimezone(const Settings& s);
}
