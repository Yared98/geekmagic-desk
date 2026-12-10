#pragma once
// Coding-agent sessions pushed by desk-hub (POST /api/desk/state).
// Pure (ArduinoJson + attention_core.h only) so it is host-tested.
#include <stdint.h>
#include <string.h>
#include <ArduinoJson.h>
#include "attention_core.h"

namespace Sessions {

constexpr int      kMax    = 12;
constexpr uint32_t kStaleS = 5UL * 60UL;   // 5 min without news hides the channel

enum State : uint8_t {
    S_NEEDS_YOU = 0,
    S_YOUR_TURN,
    S_ERROR,
    S_WORKING,
    S_IDLE,
    S_DONE,
    STATE_COUNT
};

struct Item {
    Attention::Agent agent = Attention::AGENT_OTHER;
    char             project[16] = "";
    State            state = S_IDLE;
    char             tool[16] = "";
    uint32_t         ageS = 0;
};

struct List {
    Item     items[kMax];
    uint8_t  count = 0;
    uint32_t receivedAt = 0;
    bool     received = false;
};

inline const char* stateName(State s) {
    static const char* const k[STATE_COUNT] = {
        "needs_you", "your_turn", "error", "working", "idle", "done"
    };
    return s < STATE_COUNT ? k[s] : "idle";
}

inline bool stateFrom(const char* s, State& out) {
    if (!s || !*s) return false;
    for (int i = 0; i < STATE_COUNT; i++) {
        if (!strcmp(s, stateName((State)i))) { out = (State)i; return true; }
    }
    return false;
}

// RGB565 state colours matching Theme::{AMBER, SKY, CORAL, MINT, MUTED}.
inline uint16_t stateColor(State s) {
    switch (s) {
        case S_NEEDS_YOU: return 0xFE88;  // Theme::AMBER
        case S_YOUR_TURN: return 0x55BF;  // Theme::SKY
        case S_ERROR:     return 0xFA89;  // Theme::CORAL
        case S_WORKING:   return 0x8F2E;  // Theme::MINT
        default:          return 0x8BF2;  // Theme::MUTED (idle, done)
    }
}

inline uint32_t elapsedS(const List& l, uint32_t now) {
    return l.received && now >= l.receivedAt ? now - l.receivedAt : 0;
}

inline bool isStale(const List& l, uint32_t now) {
    return !l.received || elapsedS(l, now) >= kStaleS;
}

// Channel is enabled only when non-empty and updated within the last 5 minutes.
inline bool visible(const List& l, uint32_t now) {
    return l.count > 0 && !isStale(l, now);
}

inline uint32_t itemAgeS(const List& l, const Item& it, uint32_t now) {
    return it.ageS + elapsedS(l, now);
}

// Parse {"sessions":[{"agent","project","state","tool","age_s"}, ...]}.
// Unknown states are skipped; valid entries beyond kMax are dropped.
// Returns false if the root is not an object with a "sessions" array.
inline bool fromJson(JsonVariantConst d, uint32_t now, List& out) {
    if (!d.is<JsonObjectConst>()) return false;
    JsonVariantConst sv = d["sessions"];
    if (!sv.is<JsonArrayConst>()) return false;
    out = List();
    out.receivedAt = now;
    out.received = true;
    for (JsonVariantConst el : sv.as<JsonArrayConst>()) {
        if (out.count >= kMax) break;
        if (!el.is<JsonObjectConst>()) continue;
        State st;
        if (!stateFrom(el["state"] | "", st)) continue;
        Item& it = out.items[out.count++];
        it.agent = Attention::agentFrom(el["agent"] | "");
        Attention::copyStr(it.project, sizeof(it.project), el["project"] | "");
        it.state = st;
        Attention::copyStr(it.tool, sizeof(it.tool), el["tool"] | "");
        long age = el["age_s"] | 0L;
        it.ageS = age > 0 ? (uint32_t)age : 0;
    }
    return true;
}

inline void toJson(const List& l, uint32_t now, JsonObject root) {
    JsonArray a = root["sessions"].to<JsonArray>();
    for (int i = 0; i < l.count; i++) {
        const Item& it = l.items[i];
        JsonObject o = a.add<JsonObject>();
        o["agent"]   = Attention::agentName(it.agent);
        o["project"] = it.project;
        o["state"]   = stateName(it.state);
        o["tool"]    = it.tool;
        o["age_s"]   = itemAgeS(l, it, now);
    }
    root["stale"] = isStale(l, now);
    if (l.received) root["updated_ago_s"] = elapsedS(l, now);
}

}  // namespace Sessions
