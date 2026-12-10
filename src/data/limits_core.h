#pragma once
// Usage limits pushed by desk-hub: POST /api/desk/limits (see docs/FASE3.md §1).
// Pure (ArduinoJson + usage_types.h only) so it is host-tested.
//
//   {"claude":{"at":E,"five":{"left":39,"reset":E},"week":{...}},
//    "codex": {... same ...},
//    "agy":   {"at":E,"fam":[{"name":"GEMINI","five":{...},"week":{...}}, ...]}}
//
// Every key is optional; a provider that is absent leaves what the device
// already holds alone. `left` is % REMAINING (0..100). `reset` 0/absent = none.
// A window that is absent stays -1. The body is validated as a whole: any
// malformed piece (bad type, `left` outside 0..100) refuses it, nothing applied.
#include <stdint.h>
#include <string.h>
#include <time.h>
#include <ArduinoJson.h>
#include "usage_types.h"

namespace Limits {

constexpr size_t kMaxBody = 1024;            // POST body cap (bytes)
constexpr long   kStaleS  = 60L * 60L;       // Hub data older than this is stale
constexpr long   kFiveWinSec = 5L * 3600L;
constexpr long   kWeekWinSec = 7L * 86400L;
constexpr int    kNameLen = 10;              // agy family name, ASCII

inline bool clockOk(time_t now) { return now > 1000000000L; }

// Hub data is stale once `now - lastOk` passes an hour (replaces the old
// 3 × refresh-interval rule for these providers). False while the clock is
// unsynced or nothing was ever received.
inline bool isStale(time_t lastOk, time_t now) {
    if (lastOk <= 0 || !clockOk(now)) return false;
    return (long)(now - lastOk) > kStaleS;
}

inline uint32_t ageS(time_t lastOk, time_t now) {
    return (lastOk > 0 && now > lastOk) ? (uint32_t)(now - lastOk) : 0;
}

// ── Parsing ─────────────────────────────────────────────────────────────────

struct Win {
    float  left  = -1.0f;                    // -1 = not reported
    time_t reset = 0;
    bool   has() const { return left >= 0.0f; }
};

struct Prov {
    bool   present = false;                  // key was in the body
    time_t at = 0;                           // 0 = not given
    Win    five, week;
    bool   any() const { return five.has() || week.has(); }
};

struct Parsed {
    Prov    claude, codex;
    bool    agyPresent = false;
    time_t  agyAt = 0;
    AgyFam  fam[AgyData::kMax];
    uint8_t nFam = 0;
};

// ArduinoJson 7: is<float>() is false for integer literals (39), so a number
// is either an integer or a floating value.
inline bool isNumber(JsonVariantConst v) {
    return v.is<double>() || v.is<int64_t>();
}

// null/absent → leaves `w` untouched and returns true. Returns false when the
// value is present but malformed.
inline bool parseWin(JsonVariantConst v, Win& w) {
    if (v.isNull()) return true;
    if (!v.is<JsonObjectConst>()) return false;
    JsonVariantConst l = v["left"];
    if (l.isNull()) return true;             // window not reported
    if (!isNumber(l)) return false;          // must be a number
    float f = l.as<float>();
    if (!(f >= 0.0f && f <= 100.0f)) return false;
    w.left = f;
    JsonVariantConst r = v["reset"];
    if (r.isNull()) return true;
    if (!isNumber(r)) return false;
    double d = r.as<double>();
    w.reset = d >= 1.0 ? (d > 2147483647.0 ? (time_t)2147483647L : (time_t)d) : 0;
    return true;
}

inline bool parseAt(JsonVariantConst v, time_t& at) {
    if (v.isNull()) return true;
    if (!isNumber(v)) return false;
    double d = v.as<double>();
    at = d >= 1.0 ? (d > 2147483647.0 ? (time_t)2147483647L : (time_t)d) : 0;
    return true;
}

inline bool parseProv(JsonVariantConst v, Prov& p) {
    if (v.isNull()) return true;             // same as absent
    if (!v.is<JsonObjectConst>()) return false;
    p.present = true;
    return parseAt(v["at"], p.at) && parseWin(v["five"], p.five) && parseWin(v["week"], p.week);
}

// ASCII only, upper-cased, trimmed, at most kNameLen characters.
inline void cleanName(const char* src, char* dst, size_t cap) {
    size_t n = 0, lim = cap - 1 < (size_t)kNameLen ? cap - 1 : (size_t)kNameLen;
    for (; src && *src && n < lim; src++) {
        unsigned char c = (unsigned char)*src;
        if (c < 0x20 || c > 0x7E) continue;
        if (c >= 'a' && c <= 'z') c -= 32;
        if (c == ' ' && n == 0) continue;
        dst[n++] = (char)c;
    }
    while (n && dst[n - 1] == ' ') n--;
    dst[n] = '\0';
}

inline bool parseAgy(JsonVariantConst v, Parsed& out) {
    if (v.isNull()) return true;
    if (!v.is<JsonObjectConst>()) return false;
    out.agyPresent = true;
    if (!parseAt(v["at"], out.agyAt)) return false;
    JsonVariantConst fam = v["fam"];
    if (fam.isNull()) return true;
    if (!fam.is<JsonArrayConst>()) return false;
    for (JsonVariantConst el : fam.as<JsonArrayConst>()) {
        if (!el.is<JsonObjectConst>()) return false;
        AgyFam f;
        Win five, week;
        if (!parseWin(el["five"], five) || !parseWin(el["week"], week)) return false;
        cleanName(el["name"] | "", f.name, sizeof(f.name));
        if (!f.name[0] || (!five.has() && !week.has())) continue;   // nothing to show
        if (out.nFam >= AgyData::kMax) continue;                    // more than 3: cut
        f.fiveLeft = five.left;  f.fiveReset = five.reset;
        f.weekLeft = week.left;  f.weekReset = week.reset;
        out.fam[out.nFam++] = f;
    }
    return true;
}

// false → body refused (nothing parsed is to be applied).
inline bool parse(JsonVariantConst d, Parsed& out) {
    out = Parsed();
    if (!d.is<JsonObjectConst>()) return false;
    return parseProv(d["claude"], out.claude)
        && parseProv(d["codex"],  out.codex)
        && parseAgy (d["agy"],    out);
}

// ── Applying ────────────────────────────────────────────────────────────────

// The Hub's reading time. Missing → when it arrived; a reading from the
// future (PC clock ahead of the device's) is clamped to now so it can still
// go stale later.
inline time_t resolveAt(time_t at, time_t now) {
    if (at <= 0) return now;
    if (clockOk(now) && at > now) return now;
    return at;
}

struct Result {
    bool ok = false;                         // body accepted
    bool claude = false, codex = false, agy = false;           // replaced
    bool freshClaude = false, freshCodex = false;              // newer reading than before
};

// Parse `d` and, only when the whole body is valid, replace the data of every
// provider present in it that carries at least one window.
//   Claude: sessionPct = five.left, weeklyPct = week.left.
//   Codex:  primary = five (18000 s), secondary = week (604800 s).
inline Result put(JsonVariantConst d, time_t now, ClaudeData& cl, CodexData& cx, AgyData& agy) {
    Result r;
    Parsed p;
    if (!parse(d, p)) return r;
    r.ok = true;

    if (p.claude.present && p.claude.any()) {
        time_t at = resolveAt(p.claude.at, now);
        r.freshClaude = !cl.valid || at > cl.lastOk;
        ClaudeData n;
        n.sessionPct = p.claude.five.left;  n.sessionReset = p.claude.five.reset;
        n.weeklyPct  = p.claude.week.left;  n.weeklyReset  = p.claude.week.reset;
        n.valid = true; n.cred = Cred::OK; n.lastOk = at;
        cl = n;
        r.claude = true;
    }
    if (p.codex.present && p.codex.any()) {
        time_t at = resolveAt(p.codex.at, now);
        r.freshCodex = !cx.valid || at > cx.lastOk;
        CodexData n;
        n.primaryPct   = p.codex.five.left;  n.primaryReset   = p.codex.five.reset;
        n.primaryWinSec = kFiveWinSec;
        n.secondaryPct = p.codex.week.left;  n.secondaryReset = p.codex.week.reset;
        n.secondaryWinSec = kWeekWinSec;
        n.valid = true; n.cred = Cred::OK; n.lastOk = at;
        cx = n;
        r.codex = true;
    }
    if (p.agyPresent && p.nFam > 0) {
        AgyData n;
        for (int i = 0; i < p.nFam; i++) n.fam[i] = p.fam[i];
        n.count = p.nFam;
        n.valid = true;
        n.lastOk = resolveAt(p.agyAt, now);
        agy = n;
        r.agy = true;
    }
    return r;
}

// ── GET /api/desk/limits ────────────────────────────────────────────────────

inline void winJson(JsonObject o, const char* key, float left, time_t reset) {
    if (left < 0.0f) return;
    JsonObject w = o[key].to<JsonObject>();
    w["left"]  = (int)(left + 0.5f);
    w["reset"] = (uint32_t)(reset > 0 ? reset : 0);
}

// Same shape as the POST body, plus "age_s" per provider; providers without
// data are left out.
inline void toJson(const ClaudeData& cl, const CodexData& cx, const AgyData& agy,
                   time_t now, JsonObject root) {
    if (cl.valid) {
        JsonObject o = root["claude"].to<JsonObject>();
        o["at"] = (uint32_t)cl.lastOk;
        o["age_s"] = ageS(cl.lastOk, now);
        winJson(o, "five", cl.sessionPct, cl.sessionReset);
        winJson(o, "week", cl.weeklyPct,  cl.weeklyReset);
    }
    if (cx.valid) {
        JsonObject o = root["codex"].to<JsonObject>();
        o["at"] = (uint32_t)cx.lastOk;
        o["age_s"] = ageS(cx.lastOk, now);
        winJson(o, "five", cx.primaryPct,   cx.primaryReset);
        winJson(o, "week", cx.secondaryPct, cx.secondaryReset);
    }
    if (agy.valid) {
        JsonObject o = root["agy"].to<JsonObject>();
        o["at"] = (uint32_t)agy.lastOk;
        o["age_s"] = ageS(agy.lastOk, now);
        JsonArray fa = o["fam"].to<JsonArray>();
        for (int i = 0; i < agy.count; i++) {
            const AgyFam& f = agy.fam[i];
            JsonObject fo = fa.add<JsonObject>();
            fo["name"] = f.name;
            winJson(fo, "five", f.fiveLeft, f.fiveReset);
            winJson(fo, "week", f.weekLeft, f.weekReset);
        }
    }
}

}  // namespace Limits
