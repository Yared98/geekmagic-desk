#include "storage.h"
#include "pet_core.h"
#include "routine_core.h"
#include "market_core.h"
#include "home_clock_core.h"
#include <LittleFS.h>
#include <time.h>

static const char* CFG_PATH = "/config.json";

void Storage::begin() {
    LittleFS.begin();
}

Settings Storage::load() {
    Settings s;
    File f = LittleFS.open(CFG_PATH, "r");
    if (!f) return s;
    JsonDocument doc;
    auto err = deserializeJson(doc, f);
    f.close();
    if (err) return s;
    s.wifiSSID      = doc["wifi_ssid"]      | "";
    s.wifiPass      = doc["wifi_pass"]      | "";
    s.wifiFromSdk   = doc["wifi_from_sdk"]  | false;
    s.codexModelLabel  = doc["codex_model"]    | "";
    s.refreshMin    = doc["refresh_min"]    | 5;
    s.channelSec    = doc["channel_sec"]    | 8;
    s.brightness    = doc["brightness"]     | 80;
    // Timezone: `tz_min` is authoritative. Configs written before it carried an
    // ambiguous pair (tz_minutes == 0 meant "use the hour-only tz_offset"), so
    // UTC could never be chosen; translate that once on load.
    if (!doc["tz_min"].isNull()) {
        s.tzMinutes = doc["tz_min"] | 0;
    } else {
        int16_t legacyMin = doc["tz_minutes"] | 0;
        int8_t  legacyHr  = doc["tz_offset"]  | 0;
        s.tzMinutes = legacyMin != 0 ? legacyMin : (int16_t)(legacyHr * 60);
    }
    s.showClaude    = doc["show_claude"]    | true;
    s.showCodex     = doc["show_codex"]     | true;
    s.showHome      = doc["show_home"]      | true;
    s.showClock     = doc["show_clock"]     | true;
    s.showForecast  = doc["show_forecast"]  | true;
    s.showAiDash    = doc["show_aidash"]    | true;
    s.showQuotas    = doc["show_quotas"]    | true;
    s.showInfo      = doc["show_info"]      | true;
    s.showTrend     = doc["show_trend"]     | true;
    s.showSpend     = doc["show_spend"]     | true;
    s.showWorkers   = doc["show_workers"]   | true;
    s.showPc        = doc["show_pc"]        | true;
    s.showAgenda    = doc["show_agenda"]    | true;
    s.showMarket    = doc["show_market"]    | true;
    s.showPet       = doc["show_pet"]       | true;
    // homeStyle replaces home_pet (and show_pet_home before it). Old configs
    // that had the PetHome screen on come back as Home with the pet (the
    // PetHome screen was a Home variant).
    if (!doc["home_style"].isNull()) {
        s.homeStyle = HomeClock::clampStyle(doc["home_style"] | 0);
    } else {
        bool pet;
        if (doc["home_pet"].isNull() && (doc["show_pet_home"] | false)) {
            pet = true;
            s.showHome = true;
        } else {
            pet = doc["home_pet"] | false;
        }
        s.homeStyle = pet ? HomeClock::STYLE_PET : HomeClock::STYLE_INFO;
    }
    s.homeBar1 = HomeClock::clampBar(doc["home_bar1"] | 1);
    s.homeBar2 = HomeClock::clampBar(doc["home_bar2"] | 2);
    s.petOnAlerts   = doc["pet_on_alerts"]  | true;
    s.petKind       = Pet::clampKind(doc["pet_kind"] | 0);
    s.showStatus    = doc["show_status"]    | false;
    s.autoRotate    = doc["auto_rotate"]    | true;
    s.claudeWeeklyHero = doc["claude_weekly_hero"] | false;
    s.codexWeeklyHero  = doc["codex_weekly_hero"]  | false;
    s.clock24h      = doc["clock_24h"]      | true;
    s.invertDisplay = doc["invert_display"] | true;
    // Night: minute-precision window + mode. Older configs stored whole hours
    // and an on/off dim flag; translate those once on load.
    if (!doc["night_mode"].isNull()) {
        s.nightMode     = doc["night_mode"]      | 0;
        s.nightStartMin = doc["night_start_min"] | 22 * 60;
        s.nightEndMin   = doc["night_end_min"]   | 7 * 60;
    } else {
        s.nightMode     = (doc["night_dim"] | false) ? 1 : 0;
        s.nightStartMin = (uint16_t)((doc["night_start"] | 22) * 60);
        s.nightEndMin   = (uint16_t)((doc["night_end"]   | 7)  * 60);
    }
    s.nightBright   = doc["night_bright"]   | 15;
    s.weatherLat    = doc["weather_lat"]    | 0.0f;
    s.weatherLon    = doc["weather_lon"]    | 0.0f;
    s.showWeather   = doc["show_weather"]   | true;
    s.useFahrenheit = doc["fahrenheit"]     | false;
    s.userName      = doc["user_name"]      | "";
    s.apiToken      = doc["api_token"]      | "";
    s.pinApprovals   = doc["pin_approvals"]    | true;
    s.flashApprovals = doc["flash_approvals"]  | true;
    s.approvalTtlMin = doc["approval_ttl_min"] | 30;
    s.agentDoneCards = doc["agent_done_cards"] | false;
    s.agentNightShow = doc["agent_night_show"] | false;
    {
        char nbuf[Routine::kNoteCap];
        Routine::copyStr(nbuf, sizeof(nbuf), doc["routine_note"] | "");
        s.routineNote = nbuf;
    }
    s.meetingMode = doc["meeting_mode"] | false;
    s.countdownAt = doc["countdown_at"] | 0U;
    {
        char mbuf[Market::kListMax + 1];
        Market::normalizeList(doc["market_symbols"] | "", mbuf, sizeof(mbuf));
        s.marketSymbols = mbuf;
    }
    if (s.countdownAt > 0) {
        char lbuf[Routine::kLabelCap];
        Routine::copyStr(lbuf, sizeof(lbuf), doc["countdown_label"] | "");
        s.countdownLabel = lbuf;
    }
    return s;
}

static bool writeAtomic(const std::function<size_t(File&)>& writer) {
    File f = LittleFS.open("/config.tmp", "w");
    if (!f) return false;
    size_t n = writer(f);
    f.close();
    if (n == 0) { LittleFS.remove("/config.tmp"); return false; }
    LittleFS.remove(CFG_PATH);
    return LittleFS.rename("/config.tmp", CFG_PATH);
}

bool Storage::save(const Settings& s) {
    JsonDocument doc;
    doc["wifi_ssid"]    = s.wifiSSID;
    doc["wifi_pass"]    = s.wifiPass;
    doc["codex_model"]  = s.codexModelLabel;
    doc["refresh_min"]  = s.refreshMin;
    doc["channel_sec"]  = s.channelSec;
    doc["brightness"]   = s.brightness;
    doc["tz_min"]       = s.tzMinutes;
    doc["show_claude"]   = s.showClaude;
    doc["show_codex"]    = s.showCodex;
    doc["show_home"]     = s.showHome;
    doc["show_clock"]    = s.showClock;
    doc["show_forecast"] = s.showForecast;
    doc["show_aidash"]   = s.showAiDash;
    doc["show_quotas"]   = s.showQuotas;
    doc["show_info"]     = s.showInfo;
    doc["show_trend"]    = s.showTrend;
    doc["show_spend"]    = s.showSpend;
    doc["show_workers"]  = s.showWorkers;
    doc["show_pc"]       = s.showPc;
    doc["show_agenda"]   = s.showAgenda;
    doc["show_market"]   = s.showMarket;
    doc["show_pet"]      = s.showPet;
    doc["home_style"]  = s.homeStyle;
    doc["home_bar1"]   = s.homeBar1;
    doc["home_bar2"]   = s.homeBar2;
    doc["pet_on_alerts"] = s.petOnAlerts;
    doc["pet_kind"]      = s.petKind;
    doc["show_status"]   = s.showStatus;
    doc["auto_rotate"]   = s.autoRotate;
    doc["claude_weekly_hero"] = s.claudeWeeklyHero;
    doc["codex_weekly_hero"]  = s.codexWeeklyHero;
    doc["clock_24h"]     = s.clock24h;
    doc["invert_display"]= s.invertDisplay;
    doc["night_mode"]      = s.nightMode;
    doc["night_start_min"] = s.nightStartMin;
    doc["night_end_min"]   = s.nightEndMin;
    doc["night_bright"] = s.nightBright;
    doc["weather_lat"]  = s.weatherLat;
    doc["weather_lon"]  = s.weatherLon;
    doc["show_weather"] = s.showWeather;
    doc["fahrenheit"]   = s.useFahrenheit;
    doc["user_name"]    = s.userName;
    doc["api_token"]    = s.apiToken;
    doc["pin_approvals"]    = s.pinApprovals;
    doc["flash_approvals"]  = s.flashApprovals;
    doc["approval_ttl_min"] = s.approvalTtlMin;
    doc["agent_done_cards"] = s.agentDoneCards;
    doc["agent_night_show"] = s.agentNightShow;
    doc["routine_note"]     = s.routineNote;
    doc["meeting_mode"]     = s.meetingMode;
    doc["countdown_label"]  = s.countdownLabel;
    doc["countdown_at"]     = s.countdownAt;
    doc["market_symbols"]   = s.marketSymbols;
    return writeAtomic([&](File& f) { return serializeJson(doc, f); });
}

bool Storage::importRaw(const String& json) {
    JsonDocument d;
    if (deserializeJson(d, json) || !d.is<JsonObject>()) return false;
    return writeAtomic([&](File& f) { return f.print(json); });
}

void Storage::factoryReset() {
    LittleFS.remove(CFG_PATH);
}

void Storage::applyTimezone(const Settings& s) {
    // POSIX expresses the offset as "time to ADD to local to get UTC", so a
    // zone east of UTC is written with a NEGATIVE offset.
    int posixMin = -(int)s.tzMinutes;
    int posixH   = posixMin / 60;
    int posixM   = posixMin % 60; if (posixM < 0) posixM = -posixM;
    char tz[16];
    snprintf(tz, sizeof(tz), "UTC%+d:%02d", posixH, posixM);
    setenv("TZ", tz, 1);
    tzset();
}
