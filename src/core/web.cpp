// SmallTV web server.
//
// Static UI is served from LittleFS at /web/* (gzip-preferred). C++ side
// exposes a clean JSON API:
//   GET  /api/state    — live device state
//   GET  /api/settings — current settings (secrets masked as "***")
//   POST /api/settings — partial update; merges; optionally restarts
//   GET  /api/export   — raw config.json
//   POST /api/import   — replace config.json + restart
//   POST /api/factory-reset
//   POST /push         — attention card (see attention_json.h); GET lists, /push/clear removes
//   POST /hook         — trimmed agent hook event (desk-hub / glimmer-hook.sh)
//   POST /api/desk/state — Hub session list (<= 2 KB); GET reads current list
//   POST /api/channel  — show a channel / next
//   POST /mcp          — JSON-RPC: push_card, clear_card, list_cards, get_state, show/next_channel
//   POST /update       — OTA firmware + filesystem (ESP8266HTTPUpdateServer)
//   POST /api/pair/start — show a 4-digit code on the screen
//   POST /api/pair       — {"code":"1234"} → {"token":"…"} (see pair_core.h)
//
// Auth: the device token (settings.apiToken, generated on first boot) guards
// everything except GET /api/state, /status, the static UI and the pairing
// calls — as "Authorization: Bearer <token>" or HTTP Basic "desk:<token>"
// (Basic is what /update takes: curl -u desk:<token> -F firmware=@fw.bin).
// While the device is only on its own setup AP (not on a LAN) it is open, so
// a first install / filesystem flash over the AP still works.

#include "web.h"
#include "display.h"
#include "api.h"
#include "weather.h"
#include "vendor_status.h"
#include "attention.h"
#include "attention_json.h"
#include "sessions.h"
#include "pair_core.h"
#include "routine.h"
#include "pet_core.h"
#include "home_clock_core.h"
#include "limits_core.h"
#include "feeds.h"
#include "market.h"
#include <ESP8266HTTPUpdateServer.h>
#include <ESP8266WebServer.h>
#include <ESP8266WiFi.h>
#include <LittleFS.h>

static ESP8266WebServer        server(80);
static ESP8266HTTPUpdateServer updater;
static Settings*               pSettings = nullptr;

// Defined in src/main.cpp
extern uint32_t mainApprovalTtlS();
extern bool     mainAgentDoneCards();

// Defined in src/main.cpp
extern const char* mainActiveChannelName();
extern int         mainEnabledCount();
extern int         mainTotalCount();
extern void        mainTriggerRefresh();
extern const char* mainEnabledChannelName(int idx);
extern const ClaudeData* mainClaudeData();
extern const CodexData*  mainCodexData();
extern const AgyData*    mainAgyData();
extern bool        mainLimitsPut(JsonVariantConst d);
extern bool        mainHubSeen();
extern bool        mainNightFace();
extern void        mainNoteActivity();
extern uint32_t    mainHeapRefusals();
extern uint32_t    mainMinMaxBlock();
extern uint32_t    mainNextFetchInMs();
extern bool        mainShowChannel(const char* name);
extern void        mainNextChannel();
extern void        mainRefreshChannels();
extern void        mainSettingsChanged();
extern void        mainRoutineChanged();

// ── Helpers ─────────────────────────────────────────────────────────────────

static constexpr const char* kAuthUser = "desk";
static Pair::State s_pair;

// On its own setup AP only (not on any LAN).
static bool onSetupAp() {
    return (WiFi.getMode() & WIFI_AP) && WiFi.status() != WL_CONNECTED;
}

// Open only for a first install: on the setup AP with no saved Wi-Fi, so
// there's nothing to leak and nobody but someone next to the device can reach
// it. A configured device stranded on its AP (router down) still wants the
// token — its config holds the Wi-Fi password and account keys.
static bool setupOpen() {
    return onSetupAp() && (!pSettings || pSettings->wifiSSID.isEmpty());
}

// A settings token is never empty: generate one from the hardware RNG.
// Returns true when it had to (caller saves).
static bool ensureToken(Settings& s) {
    if (!s.apiToken.isEmpty()) return false;
    uint8_t b[16];
    for (int i = 0; i < 16; i += 4) { uint32_t r = RANDOM_REG32; memcpy(b + i, &r, 4); }
    char tok[33];
    Pair::tokenFromBytes(b, tok);
    s.apiToken = tok;
    return true;
}

static bool checkAuth() {
    if (setupOpen()) return true;
    if (!pSettings || pSettings->apiToken.isEmpty()) return false;
    const char* tok = pSettings->apiToken.c_str();
    if (server.hasHeader("Authorization") &&
        Pair::bearerOk(server.header("Authorization").c_str(), tok)) return true;
    return server.authenticate(kAuthUser, tok);
}

// Sends the 401 and returns true when the caller must stop.
static bool denied() {
    if (checkAuth()) return false;
    server.send(401, "application/json", "{\"error\":\"unauthorized\",\"pair\":\"/api/pair/start\"}");
    return true;
}

static const char* contentTypeFor(const String& path) {
    if (path.endsWith(".html") || path.endsWith(".html.gz")) return "text/html";
    if (path.endsWith(".css")  || path.endsWith(".css.gz"))  return "text/css";
    if (path.endsWith(".js")   || path.endsWith(".js.gz"))   return "application/javascript";
    if (path.endsWith(".json") || path.endsWith(".json.gz")) return "application/json";
    if (path.endsWith(".svg"))  return "image/svg+xml";
    if (path.endsWith(".ico"))  return "image/x-icon";
    if (path.endsWith(".png"))  return "image/png";
    return "application/octet-stream";
}

// Serve any file under /web/, preferring its .gz variant if present.
// Returns true if the URL was handled.
static bool serveStatic(const String& uri) {
    String path = (uri.startsWith("/pet/") && uri.endsWith(".bin") && uri.indexOf("..") < 0)
        ? uri
        : String("/web") + (uri == "/" ? String("/index.html") : uri);
    String gz = path + ".gz";

    bool useGz = LittleFS.exists(gz);
    String actual = useGz ? gz : path;
    if (!useGz && !LittleFS.exists(path)) return false;

    File f = LittleFS.open(actual, "r");
    if (!f) return false;
    // streamFile() auto-adds Content-Encoding: gzip when filename ends in .gz
    server.sendHeader("Cache-Control", "public, max-age=300");
    server.streamFile(f, contentTypeFor(path));
    f.close();
    return true;
}

// ── JSON API ────────────────────────────────────────────────────────────────

static String maskSecret(const String& s) {
    return s.isEmpty() ? String("") : String("***");
}

static void sourceJson(JsonObject o, const FetchPolicy::State& p, bool valid, const char* err) {
    o["valid"]     = valid;
    o["last_ok"]   = (uint32_t)p.lastOk;
    o["code"]      = p.lastCode;
    o["fails"]     = p.fails;
    o["auth_bad"]  = p.authLatched;
    o["blocked"]   = FetchPolicy::blocked(p);
    o["backoff_s"] = p.waitS;
    o["err"]       = err;
}

static void handleApiState() {
    JsonDocument d;
    d["fw"]                  = FW_VERSION;
    d["wifi"]                = WiFi.status() == WL_CONNECTED ? "connected" : "ap";
    d["ip"]                  = WiFi.status() == WL_CONNECTED
                                 ? WiFi.localIP().toString() : WiFi.softAPIP().toString();
    d["ssid"]                = WiFi.SSID();
    d["rssi"]                = WiFi.RSSI();
    d["uptime_s"]            = (uint32_t)(millis() / 1000);
    d["heap"]                = ESP.getFreeHeap();
    d["maxblk"]              = ESP.getMaxFreeBlockSize();
    d["cpu_mhz"]             = ESP.getCpuFreqMHz();
    d["min_maxblk"]          = mainMinMaxBlock();
    d["heap_refusals"]       = mainHeapRefusals();
    d["reset_reason"]        = ESP.getResetReason();
    d["build"]               = __DATE__ " " __TIME__;
    d["active_channel"]      = mainActiveChannelName();
    d["night_face"]          = mainNightFace();
    d["next_fetch_s"]        = mainNextFetchInMs() / 1000;
    d["weather_configured"]  = pSettings && Weather::configured(*pSettings);
    // Hub pairing state: false = the device has heard nothing from desk-hub yet.
    d["hub_seen"]            = mainHubSeen();
    // Per-source fetch health (weather only; limits come from the Hub).
    JsonObject src = d["sources"].to<JsonObject>();
    const WeatherData& w = Weather::snapshot();
    sourceJson(src["weather"].to<JsonObject>(), Weather::policy(), w.valid, w.err);
    if (pSettings && pSettings->showStatus) {
        JsonObject vs = d["vendor_status"].to<JsonObject>();
        const char* names[VendorStatus::COUNT] = {"claude", "openai"};
        for (int i = 0; i < VendorStatus::COUNT; i++) {
            const VendorStatus::Info& in = VendorStatus::get((VendorStatus::Vendor)i);
            JsonObject o = vs[names[i]].to<JsonObject>();
            o["level"]       = VendorStatus::levelName(in.level);
            o["description"] = in.description;
            o["last_ok"]     = (uint32_t)in.lastOk;
        }
    }
    String out; serializeJson(d, out);
    server.send(200, "application/json", out);
}

static void handleApiGetSettings() {
    if (denied()) return;
    if (!pSettings) { server.send(500, "application/json", "{\"error\":\"no settings\"}"); return; }
    Settings& s = *pSettings;
    JsonDocument d;
    d["wifiSSID"]      = s.wifiSSID;
    d["wifiPass"]      = maskSecret(s.wifiPass);
    d["codexModelLabel"]  = s.codexModelLabel;
    d["apiToken"]      = maskSecret(s.apiToken);
    d["refreshMin"]    = s.refreshMin;
    d["channelSec"]    = s.channelSec;
    d["brightness"]    = s.brightness;
    d["tzMinutes"]     = s.tzMinutes;
    d["showClaude"]    = s.showClaude;
    d["showCodex"]     = s.showCodex;
    d["showWeather"]   = s.showWeather;
    d["showHome"]      = s.showHome;
    d["showClock"]     = s.showClock;
    d["showForecast"]  = s.showForecast;
    d["showAiDash"]    = s.showAiDash;
    d["showQuotas"]    = s.showQuotas;
    d["showInfo"]      = s.showInfo;
    d["showTrend"]     = s.showTrend;
    d["showSpend"]     = s.showSpend;
    d["showWorkers"]   = s.showWorkers;
    d["showPc"]        = s.showPc;
    d["showAgenda"]    = s.showAgenda;
    d["showMarket"]    = s.showMarket;
    d["marketSymbols"] = s.marketSymbols;
    d["showPet"]       = s.showPet;
    d["homeStyle"]   = s.homeStyle;
    d["homeBar1"]    = s.homeBar1;
    d["homeBar2"]    = s.homeBar2;
    d["petOnAlerts"]   = s.petOnAlerts;
    d["petKind"]       = s.petKind;
    d["showStatus"]    = s.showStatus;
    d["autoRotate"]    = s.autoRotate;
    d["claudeWeeklyHero"] = s.claudeWeeklyHero;
    d["codexWeeklyHero"]  = s.codexWeeklyHero;
    d["clock24h"]      = s.clock24h;
    d["invertDisplay"] = s.invertDisplay;
    d["nightMode"]     = s.nightMode;
    d["nightStartMin"] = s.nightStartMin;
    d["nightEndMin"]   = s.nightEndMin;
    d["nightBright"]   = s.nightBright;
    d["weatherLat"]    = s.weatherLat;
    d["weatherLon"]    = s.weatherLon;
    d["useFahrenheit"] = s.useFahrenheit;
    d["userName"]      = s.userName;
    d["pinApprovals"]   = s.pinApprovals;
    d["flashApprovals"] = s.flashApprovals;
    d["approvalTtlMin"] = s.approvalTtlMin;
    d["agentDoneCards"] = s.agentDoneCards;
    d["agentNightShow"] = s.agentNightShow;
    d["routineNote"]    = s.routineNote;
    d["meetingMode"]    = s.meetingMode;
    d["countdownLabel"] = s.countdownLabel;
    d["countdownAt"]    = s.countdownAt;
    String out; serializeJson(d, out);
    server.send(200, "application/json", out);
}

static void applyIfPresent(Settings& s, JsonDocument& d) {
    // Strings — only apply if key is present AND value is not "***" (the mask).
    auto applyStr = [&](const char* k, String& dst) {
        if (!d[k].is<const char*>()) return;
        const char* v = d[k].as<const char*>();
        if (v && strcmp(v, "***") != 0) dst = v;
    };
    applyStr("wifiSSID",      s.wifiSSID);
    applyStr("wifiPass",      s.wifiPass);
    applyStr("codexModelLabel",  s.codexModelLabel);
    applyStr("apiToken",      s.apiToken);
    applyStr("userName",      s.userName);

    auto applyU32 = [&](const char* k, uint32_t& dst, uint32_t lo, uint32_t hi) {
        if (d[k].is<int>() || d[k].is<unsigned int>()) {
            int v = d[k].as<int>();
            if (v < (int)lo) v = lo; if (v > (int)hi) v = hi;
            dst = v;
        }
    };
    auto applyU8 = [&](const char* k, uint8_t& dst, int lo, int hi) {
        if (d[k].is<int>() || d[k].is<unsigned int>()) {
            int v = d[k].as<int>();
            if (v < lo) v = lo; if (v > hi) v = hi;
            dst = (uint8_t)v;
        }
    };
    auto applyU16 = [&](const char* k, uint16_t& dst, int lo, int hi) {
        if (d[k].is<int>() || d[k].is<unsigned int>()) {
            int v = d[k].as<int>();
            if (v < lo) v = lo; if (v > hi) v = hi;
            dst = (uint16_t)v;
        }
    };
    auto applyI16 = [&](const char* k, int16_t& dst, int lo, int hi) {
        if (d[k].is<int>()) {
            int v = d[k].as<int>();
            if (v < lo) v = lo; if (v > hi) v = hi;
            dst = (int16_t)v;
        }
    };
    auto applyBool = [&](const char* k, bool& dst) {
        if (d[k].is<bool>()) dst = d[k].as<bool>();
    };
    auto applyFloat = [&](const char* k, float& dst) {
        if (d[k].is<float>() || d[k].is<int>() || d[k].is<double>()) dst = d[k].as<float>();
    };

    applyU32("refreshMin",  s.refreshMin,  1, 60);
    applyU32("channelSec",  s.channelSec,  3, 60);
    applyU8 ("brightness",  s.brightness,  5, 100);
    applyI16("tzMinutes",   s.tzMinutes,  -720, 840);
    applyU8 ("nightMode",   s.nightMode,   0, 3);
    applyU16("nightStartMin", s.nightStartMin, 0, 1439);
    applyU16("nightEndMin",   s.nightEndMin,   0, 1439);
    applyU16("approvalTtlMin", s.approvalTtlMin, 5, 240);
    applyBool("pinApprovals",   s.pinApprovals);
    applyBool("flashApprovals", s.flashApprovals);
    applyBool("agentDoneCards", s.agentDoneCards);
    applyBool("agentNightShow", s.agentNightShow);
    applyU8 ("nightBright", s.nightBright, 1, 100);
    applyBool("showClaude",   s.showClaude);
    applyBool("showCodex",    s.showCodex);
    applyBool("showWeather",  s.showWeather);
    applyBool("showHome",     s.showHome);
    applyBool("showClock",    s.showClock);
    applyBool("showForecast", s.showForecast);
    applyBool("showAiDash",   s.showAiDash);
    applyBool("showQuotas",   s.showQuotas);
    applyBool("showInfo",     s.showInfo);
    applyBool("showTrend",    s.showTrend);
    applyBool("showSpend",    s.showSpend);
    applyBool("showWorkers",  s.showWorkers);
    applyBool("showPc",       s.showPc);
    applyBool("showAgenda",   s.showAgenda);
    applyBool("showMarket",   s.showMarket);
    applyBool("showPet",      s.showPet);
    if (d["homeStyle"].is<int>()) s.homeStyle = HomeClock::clampStyle(d["homeStyle"].as<int>());
    if (d["homeBar1"].is<int>())  s.homeBar1  = HomeClock::clampBar(d["homeBar1"].as<int>());
    if (d["homeBar2"].is<int>())  s.homeBar2  = HomeClock::clampBar(d["homeBar2"].as<int>());
    applyBool("petOnAlerts",  s.petOnAlerts);
    if (d["petKind"].is<int>()) s.petKind = Pet::clampKind(d["petKind"].as<int>());
    applyBool("showStatus",   s.showStatus);
    applyBool("autoRotate",   s.autoRotate);
    applyBool("claudeWeeklyHero", s.claudeWeeklyHero);
    applyBool("codexWeeklyHero",  s.codexWeeklyHero);
    applyBool("clock24h",     s.clock24h);
    applyBool("invertDisplay",s.invertDisplay);
    applyBool("useFahrenheit", s.useFahrenheit);
    applyFloat("weatherLat", s.weatherLat);
    applyFloat("weatherLon", s.weatherLon);
    if (d["routineNote"].is<const char*>()) {
        char buf[Routine::kNoteCap];
        Routine::copyStr(buf, sizeof(buf), d["routineNote"].as<const char*>());
        s.routineNote = buf;
    }
    applyBool("meetingMode", s.meetingMode);
    if (d["marketSymbols"].is<const char*>()) {
        // Trocar a lista apaga as cotações guardadas (a tela some até o próximo envio).
        char buf[Market::kListMax + 1];
        Market::normalizeList(d["marketSymbols"].as<const char*>(), buf, sizeof(buf));
        if (s.marketSymbols != buf) {
            s.marketSymbols = buf;
            MarketStore::clear();
        }
    }
    if (d["countdownLabel"].is<const char*>()) {
        char buf[Routine::kLabelCap];
        Routine::copyStr(buf, sizeof(buf), d["countdownLabel"].as<const char*>());
        s.countdownLabel = buf;
    }
    if (d["countdownAt"].is<uint32_t>() || d["countdownAt"].is<int>() || d["countdownAt"].is<int64_t>()) {
        int64_t v = d["countdownAt"].as<int64_t>();
        s.countdownAt = v > 0 ? (uint32_t)v : 0;
        if (s.countdownAt == 0) s.countdownLabel = "";
    }
}

static void handleApiPostSettings() {
    if (denied()) return;
    if (!pSettings) { server.send(500, "application/json", "{\"error\":\"no settings\"}"); return; }
    JsonDocument d;
    if (deserializeJson(d, server.arg("plain"))) {
        server.send(400, "application/json", "{\"error\":\"bad json\"}");
        return;
    }
    applyIfPresent(*pSettings, d);
    ensureToken(*pSettings);              // blanked = rotate to a new one
    if (!Storage::save(*pSettings)) {
        server.send(507, "application/json", "{\"error\":\"save failed\"}");
        return;
    }

    bool restart = d["_restart"] | false;
    // Apply runtime-mutable settings immediately so the user sees the effect.
    if (!restart) mainSettingsChanged();
    server.send(200, "application/json", restart ? "{\"ok\":true,\"restart\":true}" : "{\"ok\":true}");
    if (restart) { delay(300); ESP.restart(); }
}

static void handleApiExport() {
    if (denied()) return;
    File f = LittleFS.open("/config.json", "r");
    if (!f) {
        // No saved config — synthesize from current
        handleApiGetSettings();
        return;
    }
    server.sendHeader("Content-Disposition", "attachment; filename=desk-config.json");
    server.streamFile(f, "application/json");
    f.close();
}

static void handleApiImport() {
    if (denied()) return;
    // Body is a full config.json. Validate it parses, then atomically replace
    // the file (tmp + rename) and restart.
    if (!Storage::importRaw(server.arg("plain"))) {
        server.send(400, "application/json", "{\"error\":\"bad json or fs write\"}");
        return;
    }
    server.send(200, "application/json", "{\"ok\":true,\"restart\":true}");
    delay(300);
    ESP.restart();
}

static void handleFactoryReset() {
    if (denied()) return;
    Storage::factoryReset();
    server.send(200, "application/json", "{\"ok\":true}");
    delay(200);
    ESP.restart();
}

static void handleReboot() {
    if (denied()) return;
    server.send(200, "application/json", "{\"ok\":true,\"restart\":true}");
    delay(300);
    ESP.restart();
}

// ── /push and /mcp (unchanged contract) ─────────────────────────────────────

// Build an attention item from a /push body or MCP push_card arguments and
// queue it. Returns the item id written into idOut (for the reply).
static int pushFrom(JsonVariantConst d, char* idOut, size_t n) {
    static uint32_t s_seq = 0;
    Attention::Item it;
    Attention::fromJson(d, AttentionQueue::now(), mainApprovalTtlS(), ++s_seq, it);
    snprintf(idOut, n, "%s", it.id);
    return AttentionQueue::put(it);
}

static void sendJson(int code, JsonDocument& d) {
    String out; serializeJson(d, out);
    server.send(code, "application/json", out);
}

static void handlePush() {
    if (denied()) return;
    JsonDocument doc;
    if (deserializeJson(doc, server.arg("plain"))) {
        server.send(400, "application/json", "{\"error\":\"bad json\"}");
        return;
    }
    char id[24];
    int slot = pushFrom(doc.as<JsonVariantConst>(), id, sizeof(id));
    JsonDocument r;
    r["ok"] = slot >= 0;
    r["id"] = id;
    if (slot < 0) r["error"] = "queue full of more important cards";
    sendJson(slot >= 0 ? 200 : 409, r);
}

// GET /push — the active queue, most important first.
static void handlePushList() {
    if (denied()) return;
    JsonDocument r;
    JsonArray a = r["cards"].to<JsonArray>();
    const Attention::Queue& q = AttentionQueue::get();
    int ord[Attention::kMax], n = Attention::ordered(q, ord);
    uint32_t now = AttentionQueue::now();
    for (int i = 0; i < n; i++) Attention::toJson(q.items[ord[i]], now, a.add<JsonObject>());
    sendJson(200, r);
}

// POST /push/clear — {"id": "..."} | {"all": true}
static void handlePushClear() {
    if (denied()) return;
    JsonDocument d;
    if (deserializeJson(d, server.arg("plain"))) {
        server.send(400, "application/json", "{\"error\":\"bad json\"}");
        return;
    }
    JsonDocument r;
    if (d["all"] | false) r["cleared"] = AttentionQueue::clearAll();
    else                  r["cleared"] = AttentionQueue::clear(d["id"] | "") ? 1 : 0;
    sendJson(200, r);
}

// POST /hook?agent=claude|codex|agy|gemini|opencode — a TRIMMED agent hook
// event, sent by desk-hub or tools/agents/glimmer-hook.sh: {event, type,
// session, cwd, tool, detail, message}. Never post raw hook JSON here — a
// PostToolUse event carries the whole tool output, far beyond this device's
// RAM. Always answers 200 {} so a hook can never block or decide anything.
static void handleHook() {
    if (denied()) return;
    JsonDocument d;
    if (server.arg("plain").length() > 2048 || deserializeJson(d, server.arg("plain"))) {
        server.send(200, "application/json", "{}");
        return;
    }
    mainNoteActivity();                  // any agent event counts for the pet
    Attention::HookEvent e;
    e.event   = d["event"]   | "";
    e.type    = d["type"]    | "";
    e.session = d["session"] | "";
    e.cwd     = d["cwd"]     | "";
    e.tool    = d["tool"]    | "";
    e.detail  = d["detail"]  | "";
    e.message = d["message"] | "";
    e.elapsedS = (uint32_t)(d["elapsed_s"] | 0UL);
    Attention::Agent agent = Attention::agentFrom(server.arg("agent").c_str());
    Attention::Item it, extra;
    switch (Attention::fromHook(agent, e, mainAgentDoneCards(), mainApprovalTtlS(),
                                AttentionQueue::now(), it, &extra)) {
        case Attention::HOOK_UPSERT:
            if (extra.used) AttentionQueue::put(extra);
            AttentionQueue::put(it);
            break;
        case Attention::HOOK_CLEAR:  AttentionQueue::clear(it.id); break;
        default: break;
    }
    server.send(200, "application/json", "{}");
}

static void handleDeskStatePost() {
    if (denied()) return;
    const String& body = server.arg("plain");
    if (body.length() > 2048) {
        server.send(413, "application/json", F("{\"error\":\"body too large\"}"));
        return;
    }
    JsonDocument d;
    bool wasVis = SessionsStore::visible();
    if (deserializeJson(d, body) || !SessionsStore::putJson(d.as<JsonVariantConst>())) {
        server.send(400, "application/json", F("{\"error\":\"bad json\"}"));
        return;
    }
    if (SessionsStore::visible() != wasVis) mainRefreshChannels();
    // A session that is working or waiting on the user counts as activity.
    const Sessions::List& sl = SessionsStore::get();
    for (int i = 0; i < sl.count; i++) {
        if (sl.items[i].state == Sessions::S_WORKING || sl.items[i].state == Sessions::S_NEEDS_YOU) {
            mainNoteActivity();
            break;
        }
    }
    char resp[32];
    snprintf_P(resp, sizeof(resp), PSTR("{\"ok\":true,\"n\":%u}"),
               (unsigned)SessionsStore::get().count);
    server.send(200, "application/json", resp);
}

static void handleDeskStateGet() {
    if (denied()) return;
    JsonDocument r;
    Sessions::toJson(SessionsStore::get(), AttentionQueue::now(), r.to<JsonObject>());
    sendJson(200, r);
}

static void handleMcp() {
    if (denied()) return;
    JsonDocument req;
    if (deserializeJson(req, server.arg("plain"))) {
        server.send(400, "application/json", "{\"error\":\"bad json\"}");
        return;
    }
    const char* method = req["method"] | "";
    auto id            = req["id"];

    JsonDocument resp;
    resp["jsonrpc"] = "2.0";
    resp["id"]      = id;

    if (strcmp(method, "initialize") == 0) {
        JsonObject r = resp["result"].to<JsonObject>();
        r["protocolVersion"] = "2024-11-05";
        JsonObject si = r["serverInfo"].to<JsonObject>();
        si["name"] = "smalltv"; si["version"] = FW_VERSION;
        r["capabilities"]["tools"] = JsonObject();
    }
    else if (strcmp(method, "tools/list") == 0) {
        JsonArray tools = resp["result"]["tools"].to<JsonArray>();

        // push_card
        JsonObject t1 = tools.add<JsonObject>();
        t1["name"] = "push_card";
        t1["description"] = F(
            "Show a card on the user's desk display. Use kind=approval when you are "
            "blocked waiting for the user to approve something, kind=input when you need an "
            "answer, progress for long work (re-send the same id to update it), success/error "
            "when a task finishes. Keep it short; never include secrets or file contents.");
        JsonObject s1 = t1["inputSchema"].to<JsonObject>();
        s1["type"] = "object";
        JsonObject p1 = s1["properties"].to<JsonObject>();
        auto prop = [&](const char* k, const char* type, const __FlashStringHelper* desc) {
            p1[k]["type"] = type; p1[k]["description"] = desc;
        };
        prop("title",    "string",  F("Headline, <= 27 chars, e.g. 'TESTS PASSED'"));
        prop("value",    "string",  F("Optional big value, <= 15 chars, e.g. '142/142'"));
        prop("body",     "string",  F("Optional detail line, <= 39 chars"));
        prop("kind",     "string",  F("approval | input | error | warning | success | progress | info"));
        prop("id",       "string",  F("Stable id: re-send it to update the card in place, or to clear it"));
        prop("agent",    "string",  F("claude | codex | agy | gemini | opencode | other (tag on the card)"));
        prop("project",  "string",  F("Repo / project name, <= 15 chars"));
        prop("progress", "integer", F("0-100, draws a progress bar"));
        prop("ttl_s",    "integer", F("Seconds until it disappears; 0 = until cleared (max 86400)"));
        prop("display",  "string",  F("interrupt (default: takes the screen briefly) | queue (only listed)"));
        prop("urgent",   "boolean", F("May wake a dark screen at night. Use sparingly."));
        s1["required"].to<JsonArray>().add("title");

        // clear_card
        JsonObject tc = tools.add<JsonObject>();
        tc["name"] = "clear_card";
        tc["description"] = F("Remove a card you pushed (by id), or all cards with all=true.");
        JsonObject sc = tc["inputSchema"].to<JsonObject>();
        sc["type"] = "object";
        sc["properties"]["id"]["type"]  = "string";
        sc["properties"]["all"]["type"] = "boolean";

        // list_cards
        JsonObject tl = tools.add<JsonObject>();
        tl["name"] = "list_cards";
        tl["description"] = F("List the cards currently on the display, most important first.");
        tl["inputSchema"]["type"] = "object";

        // get_state
        JsonObject t2 = tools.add<JsonObject>();
        t2["name"] = "get_state";
        t2["description"] = F("Return the device's current state (active channel, usage, uptime, heap, wifi)");
        t2["inputSchema"]["type"] = "object";

        // show_channel
        JsonObject t3 = tools.add<JsonObject>();
        t3["name"] = "show_channel";
        t3["description"] = F("Switch the screen to a channel by name (see enabled_channels in get_state)");
        JsonObject s3 = t3["inputSchema"].to<JsonObject>();
        s3["type"] = "object";
        s3["properties"]["name"]["type"] = "string";
        s3["properties"]["name"]["description"] = F("Channel name, e.g. Sessions, Claude, Codex, Weather, Trend");
        s3["required"].to<JsonArray>().add("name");

        // next_channel
        JsonObject t4 = tools.add<JsonObject>();
        t4["name"] = "next_channel";
        t4["description"] = F("Advance the screen to the next enabled channel");
        t4["inputSchema"]["type"] = "object";
    }
    else if (strcmp(method, "tools/call") == 0) {
        const char* name = req["params"]["name"] | "";
        JsonObject args  = req["params"]["arguments"].as<JsonObject>();
        if (strcmp(name, "push_card") == 0) {
            char id[24];
            int slot = pushFrom(args, id, sizeof(id));
            char msg[64];
            if (slot >= 0) snprintf(msg, sizeof(msg), "Card shown (id %s)", id);
            else           snprintf(msg, sizeof(msg), "Not shown: queue full of more important cards");
            resp["result"]["content"][0]["type"] = "text";
            resp["result"]["content"][0]["text"] = msg;
            if (slot < 0) resp["result"]["isError"] = true;
        } else if (strcmp(name, "clear_card") == 0) {
            int n = (args["all"] | false) ? AttentionQueue::clearAll()
                                          : (AttentionQueue::clear(args["id"] | "") ? 1 : 0);
            char msg[32]; snprintf(msg, sizeof(msg), "Cleared %d", n);
            resp["result"]["content"][0]["type"] = "text";
            resp["result"]["content"][0]["text"] = msg;
        } else if (strcmp(name, "list_cards") == 0) {
            JsonDocument list;
            JsonArray a = list.to<JsonArray>();
            const Attention::Queue& q = AttentionQueue::get();
            int ord[Attention::kMax], n = Attention::ordered(q, ord);
            uint32_t now = AttentionQueue::now();
            for (int i = 0; i < n; i++) Attention::toJson(q.items[ord[i]], now, a.add<JsonObject>());
            String txt; serializeJson(list, txt);
            resp["result"]["content"][0]["type"] = "text";
            resp["result"]["content"][0]["text"] = txt;
        } else if (strcmp(name, "get_state") == 0) {
            JsonObject st = resp["result"]["content"][0]["json"].to<JsonObject>();
            st["fw"]              = FW_VERSION;
            st["uptime_s"]        = (uint32_t)(millis() / 1000);
            st["heap"]            = ESP.getFreeHeap();
            st["maxblk"]          = ESP.getMaxFreeBlockSize();
            st["wifi"]            = WiFi.status() == WL_CONNECTED ? "connected" : "ap";
            st["rssi"]            = WiFi.RSSI();
            st["active_channel"]  = mainActiveChannelName();
            st["total_channels"]  = mainTotalCount();
            st["brightness"]      = pSettings->brightness;
            JsonArray ec = st["enabled_channels"].to<JsonArray>();
            for (int i = 0; i < mainEnabledCount(); i++) {
                const char* n = mainEnabledChannelName(i);
                if (n) ec.add(n);
            }
            const ClaudeData* cd = mainClaudeData();
            if (cd && cd->valid) {
                JsonArray ma = st["claude_models"].to<JsonArray>();
                for (int i = 0; i < 3; i++) {
                    if (cd->models[i].label[0]) {
                        JsonObject m = ma.add<JsonObject>();
                        m["label"] = cd->models[i].label;
                        m["pct"]   = (int)cd->models[i].pct;
                    }
                }
            }
            resp["result"]["content"][0]["type"] = "json";
        } else if (strcmp(name, "show_channel") == 0) {
            const char* ch = args["name"] | "";
            bool ok = mainShowChannel(ch);
            resp["result"]["content"][0]["type"] = "text";
            resp["result"]["content"][0]["text"] = ok ? "Switched" : "No enabled channel with that name";
            if (!ok) resp["result"]["isError"] = true;
        } else if (strcmp(name, "next_channel") == 0) {
            mainNextChannel();
            resp["result"]["content"][0]["type"] = "text";
            resp["result"]["content"][0]["text"] = mainActiveChannelName();
        } else {
            resp["error"]["code"]    = -32602;
            resp["error"]["message"] = "Unknown tool";
        }
    }
    else {
        resp["error"]["code"]    = -32601;
        resp["error"]["message"] = "Method not found";
    }

    String out; serializeJson(resp, out);
    server.send(200, "application/json", out);
}

// ── Hub limits (/api/desk/limits, docs/FASE3.md §1) ─────────────────────────

// POST: the Hub's readings. Body <= 1 KB (413), invalid JSON or values (400),
// otherwise {"ok":true}. Only the providers present in the body are replaced.
static void handleDeskLimitsPost() {
    if (denied()) return;
    const String& body = server.arg("plain");
    if (body.length() > Limits::kMaxBody) {
        server.send(413, "application/json", F("{\"error\":\"body too large\"}"));
        return;
    }
    JsonDocument d;
    if (deserializeJson(d, body) || !mainLimitsPut(d.as<JsonVariantConst>())) {
        server.send(400, "application/json", F("{\"error\":\"bad limits\"}"));
        return;
    }
    server.send(200, "application/json", F("{\"ok\":true}"));
}

// GET: what the device holds, same shape as the POST plus "age_s" per provider.
static void handleDeskLimitsGet() {
    if (denied()) return;
    JsonDocument r;
    Limits::toJson(*mainClaudeData(), *mainCodexData(), *mainAgyData(),
                   time(nullptr), r.to<JsonObject>());
    sendJson(200, r);
}

// ── Work routine (/api/desk/*) ──────────────────────────────────────────────

static void sendRoutineState() {
    const Routine::State& st = RoutineState::get();
    uint32_t rnow = RoutineState::now();
    time_t clk = time(nullptr);
    int tz = pSettings ? pSettings->tzMinutes : 0;

    JsonDocument r;
    r["ok"]          = true;
    r["mode"]        = Routine::modeName(st.mode);
    r["started_at"]  = st.startedAt;
    r["ends_at"]     = st.endsAt;
    r["remaining_s"] = Routine::remaining(st, rnow);
    r["progress"]    = Routine::progress(st, rnow);
    r["label"]       = st.label;
    r["cycle"]       = st.cycle;
    r["round"]       = st.round;
    r["note"]        = st.note;
    r["meeting"]     = st.meeting;
    JsonObject cd    = r["countdown"].to<JsonObject>();
    cd["label"]      = st.countdown.label;
    cd["at"]         = st.countdown.at;
    cd["days_left"]  = (st.countdown.at > 0 && clk > 1000000000L)
                         ? Routine::daysLeft(st, (uint32_t)clk, tz) : -1;

    char out[384];
    serializeJson(r, out, sizeof(out));
    server.send(200, "application/json", out);
}

static bool parseDeskBody(JsonDocument& d) {
    const String& raw = server.arg("plain");
    if (raw.length() > 512) {
        server.send(413, "application/json", F("{\"error\":\"body too large\"}"));
        return false;
    }
    if (deserializeJson(d, raw) || !d.is<JsonObject>()) {
        server.send(400, "application/json", F("{\"error\":\"bad json\"}"));
        return false;
    }
    return true;
}

static bool persistRoutineSettings() {
    if (!pSettings) return true;
    RoutineState::syncToSettings(*pSettings);
    if (!Storage::save(*pSettings)) {
        server.send(507, "application/json", F("{\"error\":\"save failed\"}"));
        return false;
    }
    return true;
}

static void handleDeskGetRoutine() {
    if (denied()) return;
    sendRoutineState();
}

static void handleDeskPostRoutine() {
    if (denied()) return;
    JsonDocument d;
    if (!parseDeskBody(d)) return;
    Routine::Mode mode;
    if (!Routine::parseMode(d["mode"] | "", mode)) {
        server.send(400, "application/json", F("{\"error\":\"bad mode\"}"));
        return;
    }
    Routine::State& st = RoutineState::get();
    AttentionQueue::clear("sys:routine");
    if (mode == Routine::M_OFF) {
        Routine::stop(st);
    } else {
        int defMin = (mode == Routine::M_FOCUS) ? Routine::kDefaultFocus
                   : (mode == Routine::M_BREAK) ? Routine::kShortBreak : 10;
        int minutes  = d["minutes"].is<int>() ? d["minutes"].as<int>() : defMin;
        int breakMin = d["break_min"] | 0;
        bool cycle   = d["cycle"] | false;
        Routine::start(st, mode, minutes, d["label"] | "", cycle, RoutineState::now(), breakMin);
    }
    mainRoutineChanged();
    sendRoutineState();
}

static void handleDeskPostNote() {
    if (denied()) return;
    JsonDocument d;
    if (!parseDeskBody(d)) return;
    if (!d["text"].is<const char*>() && !d["text"].is<nullptr_t>()) {
        server.send(400, "application/json", F("{\"error\":\"missing text\"}"));
        return;
    }
    Routine::setNote(RoutineState::get(), d["text"] | "");
    if (!persistRoutineSettings()) return;
    mainRoutineChanged();
    sendRoutineState();
}

static void handleDeskPostMeeting() {
    if (denied()) return;
    JsonDocument d;
    if (!parseDeskBody(d)) return;
    if (!d["on"].is<bool>()) {
        server.send(400, "application/json", F("{\"error\":\"missing bool on\"}"));
        return;
    }
    Routine::setMeeting(RoutineState::get(), d["on"].as<bool>());
    if (!persistRoutineSettings()) return;
    mainRoutineChanged();
    sendRoutineState();
}

static void handleDeskPostCountdown() {
    if (denied()) return;
    JsonDocument d;
    if (!parseDeskBody(d)) return;
    if (!d["at"].is<uint32_t>() && !d["at"].is<int>() && !d["at"].is<int64_t>()) {
        server.send(400, "application/json", F("{\"error\":\"missing epoch at\"}"));
        return;
    }
    int64_t at = d["at"].as<int64_t>();
    Routine::setCountdown(RoutineState::get(), d["label"] | "", at > 0 ? (uint32_t)at : 0);
    if (!persistRoutineSettings()) return;
    mainRoutineChanged();
    sendRoutineState();
}

// ── Hub feeds: Today, Workers, PC, Agenda (docs/FASE6-TELAS.md §1) ──────────
// POST replaces that screen's data: body <= 512 B (413), bad JSON or value
// (400), else {"ok":true}. GET gives what the device holds plus age_s.

static void feedOk() { server.send(200, "application/json", F("{\"ok\":true}")); }

static void feedBad(const char* what) {
    char e[40];
    snprintf_P(e, sizeof(e), PSTR("{\"error\":\"bad %s\"}"), what);
    server.send(400, "application/json", e);
}

static void handleDeskSpendPost() {
    if (denied()) return;
    JsonDocument d;
    if (!parseDeskBody(d)) return;
    if (!FeedStore::putSpend(d.as<JsonVariantConst>())) { feedBad("spend"); return; }
    mainRefreshChannels();
    feedOk();
}

static void handleDeskSpendGet() {
    if (denied()) return;
    JsonDocument r;
    Feeds::spendToJson(FeedStore::spend(), time(nullptr), millis(), r.to<JsonObject>());
    sendJson(200, r);
}

static void handleDeskWorkersPost() {
    if (denied()) return;
    JsonDocument d;
    if (!parseDeskBody(d)) return;
    if (!FeedStore::putWorkers(d.as<JsonVariantConst>())) { feedBad("workers"); return; }
    mainRefreshChannels();
    feedOk();
}

static void handleDeskWorkersGet() {
    if (denied()) return;
    JsonDocument r;
    Feeds::workersToJson(FeedStore::workers(), time(nullptr), millis(), r.to<JsonObject>());
    sendJson(200, r);
}

static void handleDeskPcPost() {
    if (denied()) return;
    JsonDocument d;
    if (!parseDeskBody(d)) return;
    if (!FeedStore::putPc(d.as<JsonVariantConst>())) { feedBad("pc"); return; }
    mainRefreshChannels();
    feedOk();
}

static void handleDeskPcGet() {
    if (denied()) return;
    JsonDocument r;
    Feeds::pcToJson(FeedStore::pc(), time(nullptr), millis(), r.to<JsonObject>());
    sendJson(200, r);
}

static void handleDeskAgendaPost() {
    if (denied()) return;
    JsonDocument d;
    if (!parseDeskBody(d)) return;
    if (!FeedStore::putAgenda(d.as<JsonVariantConst>())) { feedBad("agenda"); return; }
    mainRefreshChannels();
    feedOk();
}

static void handleDeskAgendaGet() {
    if (denied()) return;
    JsonDocument r;
    Feeds::agendaToJson(FeedStore::agenda(), r.to<JsonObject>());
    sendJson(200, r);
}

// Market: the list lives in settings (marketSymbols); the quotes are RAM only.
static void handleDeskMarketPost() {
    if (denied()) return;
    JsonDocument d;
    if (!parseDeskBody(d)) return;
    if (!MarketStore::put(d.as<JsonVariantConst>())) { feedBad("market"); return; }
    mainRefreshChannels();
    feedOk();
}

static void handleDeskMarketGet() {
    if (denied()) return;
    JsonDocument r;
    JsonObject o = r.to<JsonObject>();
    o["symbols"] = pSettings ? pSettings->marketSymbols.c_str() : "";
    Market::quotesToJson(MarketStore::quotes(), time(nullptr), millis(), o);
    sendJson(200, r);
}

// ── Pairing ─────────────────────────────────────────────────────────────────

static constexpr const char* kPairCard = "sys:pair";
static bool s_apCodeShown = false;          // code drawn over the AP setup screen

static void pairCard(const char* title, const char* value, const char* body,
                     Attention::Kind kind, uint32_t holdS) {
    Attention::Item it;
    Attention::copyStr(it.id,    sizeof(it.id),    kPairCard);
    Attention::copyStr(it.title, sizeof(it.title), title);
    Attention::copyStr(it.value, sizeof(it.value), value);
    Attention::copyStr(it.body,  sizeof(it.body),  body);
    it.kind = kind;
    it.urgent = true;                       // shows on the night face too
    uint32_t now = AttentionQueue::now();
    it.created = now;
    it.expires = now + holdS;
    it.interruptUntil = now + holdS;
    AttentionQueue::put(it);
}

static void sendRetry(int code, const char* err, uint32_t retryS) {
    char buf[80];
    snprintf_P(buf, sizeof(buf), PSTR("{\"error\":\"%s\",\"retry_s\":%lu}"), err, (unsigned long)retryS);
    server.send(code, "application/json", buf);
}

// POST /api/pair/start — puts a fresh code on the screen (or keeps the one
// already showing, so a double click doesn't change it under the user).
static void handlePairStart() {
    uint32_t now = AttentionQueue::now();
    if (!Pair::active(s_pair, now)) {
        switch (Pair::start(s_pair, now, RANDOM_REG32)) {
            case Pair::START_LOCKED:
                sendRetry(429, "locked", Pair::lockLeft(s_pair, now)); return;
            case Pair::START_TOO_SOON:
                sendRetry(429, "too soon", Pair::kStartGapS - (now - s_pair.lastStart)); return;
            case Pair::START_OK: break;
        }
        if (onSetupAp()) {
            // Cards aren't drawn in AP mode: put the code on the splash instead;
            // Web::loop() brings the setup screen back when it's done.
            char line[24];
            snprintf_P(line, sizeof(line), PSTR("PAIR CODE %s"), s_pair.code);
            Display::drawSplash(line);
            s_apCodeShown = true;
        } else {
            // K_INFO: result-style card, the value is the big focal text
            // (K_INPUT cards show the title there and drop the value).
            pairCard("PAIR CODE", s_pair.code, "type it in the browser",
                     Attention::K_INFO, Pair::kCodeTtlS);
        }
        // Also on the serial port: whoever holds that can reflash the device
        // anyway, and it lets a wired setup pair without looking at the screen.
        Serial.printf_P(PSTR("[pair] code %s\n"), s_pair.code);
    }
    char buf[48];
    snprintf_P(buf, sizeof(buf), PSTR("{\"ok\":true,\"ttl_s\":%lu}"), (unsigned long)(s_pair.expires - now));
    server.send(200, "application/json", buf);
}

// POST /api/pair {"code":"1234"} → {"ok":true,"token":"…"}
static void handlePair() {
    JsonDocument d;
    if (deserializeJson(d, server.arg("plain"))) {
        server.send(400, "application/json", "{\"error\":\"bad json\"}");
        return;
    }
    uint32_t now = AttentionQueue::now();
    Pair::Verify v = Pair::verify(s_pair, now, d["code"] | "");
    if (v == Pair::V_OK && pSettings) {
        pairCard("PAIRED", "OK", "this browser can change settings",
                 Attention::K_SUCCESS, 5);
        Serial.println(F("[pair] paired"));
        JsonDocument r;
        r["ok"] = true;
        r["token"] = pSettings->apiToken;
        sendJson(200, r);
        return;
    }
    if (!Pair::active(s_pair, now)) AttentionQueue::clear(kPairCard);   // burnt, expired or locked
    switch (v) {
        case Pair::V_BAD:
            server.send(403, "application/json", "{\"error\":\"wrong code\"}"); return;
        case Pair::V_LOCKED:
            sendRetry(429, "locked", Pair::lockLeft(s_pair, now)); return;
        default:
            server.send(410, "application/json", "{\"error\":\"no code on the screen, ask for a new one\"}");
    }
}

// /update takes HTTP Basic only: desk:<token> on a LAN, nothing on the setup AP.
static void syncUpdaterAuth() {
    static int8_t s_open = -1;
    static String s_tok;
    bool open = setupOpen();
    const String& tok = pSettings ? pSettings->apiToken : s_tok;
    if (s_open == (int8_t)open && s_tok == tok) return;
    s_open = open;
    s_tok = tok;
    if (open) updater.updateCredentials(emptyString, emptyString);
    else      updater.updateCredentials(kAuthUser, tok);
}

// ── Public API ──────────────────────────────────────────────────────────────

void Web::begin(Settings& settings) {
    pSettings = &settings;
    if (ensureToken(settings)) {
        Storage::save(settings);
        Serial.println(F("[pair] new device token generated"));
    }
    updater.setup(&server);                                     // POST /update OTA
    syncUpdaterAuth();
    // OTA progress UI — Update callback fires repeatedly during flash write.
    // We only repaint when integer-% changes (≤100 paints per flash, cheap).
    Update.onProgress([](size_t cur, size_t total) {
        if (!total) return;
        uint8_t pct = (uint8_t)((cur * 100UL) / total);
        Display::drawOtaProgress(pct);
    });

    // JSON API
    server.on("/api/state",          HTTP_GET,  handleApiState);
    server.on("/api/settings",       HTTP_GET,  handleApiGetSettings);
    server.on("/api/settings",       HTTP_POST, handleApiPostSettings);
    server.on("/api/export",         HTTP_GET,  handleApiExport);
    server.on("/api/import",         HTTP_POST, handleApiImport);
    server.on("/api/factory-reset",  HTTP_POST, handleFactoryReset);
    server.on("/api/reboot",         HTTP_POST, handleReboot);
    server.on("/api/pair/start",     HTTP_POST, handlePairStart);
    server.on("/api/pair",           HTTP_POST, handlePair);
    server.on("/api/desk/state",     HTTP_POST, handleDeskStatePost);
    server.on("/api/desk/state",     HTTP_GET,  handleDeskStateGet);
    server.on("/api/desk/limits",    HTTP_POST, handleDeskLimitsPost);
    server.on("/api/desk/limits",    HTTP_GET,  handleDeskLimitsGet);
    server.on("/api/desk/routine",   HTTP_GET,  handleDeskGetRoutine);
    server.on("/api/desk/routine",   HTTP_POST, handleDeskPostRoutine);
    server.on("/api/desk/note",      HTTP_POST, handleDeskPostNote);
    server.on("/api/desk/meeting",   HTTP_POST, handleDeskPostMeeting);
    server.on("/api/desk/countdown", HTTP_POST, handleDeskPostCountdown);
    server.on("/api/desk/spend",     HTTP_POST, handleDeskSpendPost);
    server.on("/api/desk/spend",     HTTP_GET,  handleDeskSpendGet);
    server.on("/api/desk/workers",   HTTP_POST, handleDeskWorkersPost);
    server.on("/api/desk/workers",   HTTP_GET,  handleDeskWorkersGet);
    server.on("/api/desk/pc",        HTTP_POST, handleDeskPcPost);
    server.on("/api/desk/pc",        HTTP_GET,  handleDeskPcGet);
    server.on("/api/desk/agenda",    HTTP_POST, handleDeskAgendaPost);
    server.on("/api/desk/agenda",    HTTP_GET,  handleDeskAgendaGet);
    server.on("/api/desk/market",    HTTP_POST, handleDeskMarketPost);
    server.on("/api/desk/market",    HTTP_GET,  handleDeskMarketGet);
    server.on("/api/refresh",        HTTP_POST, []() {
        if (denied()) return;
        mainTriggerRefresh();
        server.send(200, "application/json", "{\"ok\":true}");
    });

    // Manual channel switching: {"name":"Claude"} or {"action":"next"}
    server.on("/api/channel",        HTTP_POST, []() {
        if (denied()) return;
        JsonDocument d;
        if (deserializeJson(d, server.arg("plain"))) {
            server.send(400, "application/json", "{\"error\":\"bad json\"}");
            return;
        }
        if (strcmp(d["action"] | "", "next") == 0) mainNextChannel();
        else if (!mainShowChannel(d["name"] | "")) {
            server.send(404, "application/json", "{\"error\":\"no enabled channel with that name\"}");
            return;
        }
        String out = String("{\"ok\":true,\"active\":\"") + mainActiveChannelName() + "\"}";
        server.send(200, "application/json", out);
    });

    // Legacy + event endpoints
    server.on("/push",               HTTP_POST, handlePush);
    server.on("/push",               HTTP_GET,  handlePushList);
    server.on("/push/clear",         HTTP_POST, handlePushClear);
    server.on("/hook",               HTTP_POST, handleHook);
    server.on("/mcp",                HTTP_POST, handleMcp);

    // Backwards-compat status (used by some scripts)
    server.on("/status",             HTTP_GET,  handleApiState);

    // Static file serving — fallback for everything else
    server.onNotFound([]() {
        if (!serveStatic(server.uri())) {
            server.send(404, "text/plain", "Not found");
        }
    });

    server.collectHeaders("Authorization");
    server.begin();
}

void Web::loop() {
    syncUpdaterAuth();                       // AP ↔ LAN, or a rotated token
    server.handleClient();
    if (s_apCodeShown && !Pair::active(s_pair, AttentionQueue::now())) {
        s_apCodeShown = false;
        if (onSetupAp()) Display::drawSetupMode(SETUP_AP_SSID, WiFi.softAPIP().toString().c_str());
    }
}
