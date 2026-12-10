#pragma once
// Market quotes: the configurable list of up to six assets (tela Market,
// docs/COTACAO.md). Pure (ArduinoJson, feeds_core.h, text_core.h only) so the
// rules are host-tested in `native`.
//
//   Settings marketSymbols   "PETR4,USD-BRL,BTC,AAPL" (normalizeList, <= 80 B)
//   POST /api/desk/market    {"at":E,"q":[{"s","p","c","cs"}, ...]}  (<= 512 B)
//   GET  /api/desk/market    {"symbols","at","age_s","q"}  (q empty when no data)
//
// Hub strings (`s`, `p`, `cs`) are text from outside: they go through
// Text::copy, so the fonts only ever see glyphs they carry.
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <time.h>
#include <ArduinoJson.h>
#include "text_core.h"
#include "feeds_core.h"

namespace Market {

constexpr int      kMax        = 6;             // assets on the list and on screen
constexpr size_t   kListMax    = 80;            // bytes of the joined list
constexpr size_t   kSymbolMax  = 12;            // [A-Z0-9.-]{1,12} as typed
constexpr size_t   kLabelCap   = 8;             // s: 1-7 bytes + NUL
constexpr size_t   kPriceCap   = 11;            // p: <= 10 bytes + NUL
constexpr size_t   kChgCap     = 8;             // cs: <= 7 bytes + NUL
constexpr size_t   kBodyMax    = 512;
constexpr uint32_t kStaleS     = 3600UL;        // STALE 1H after one hour
constexpr uint32_t kHideS      = 12UL * 3600UL; // hidden when older than 12 h
constexpr int      kRowsTop    = 30;            // first row (under the header)
constexpr int      kRowsBottom = 226;           // rows end here (safe area)
constexpr int      kLabelX     = 12;
constexpr int      kPriceX     = 178;           // right-aligned price (4-6 rows)
constexpr int      kChangeX    = 228;           // right-aligned change

inline bool isListSep(char ch) {
    return ch == ',' || ch == ' ' || ch == '\t' || ch == '\r' || ch == '\n' || ch == '\v' || ch == '\f';
}

// [A-Z0-9.-], 1..12 characters, after upper-casing.
inline bool validSymbol(const char* s, size_t len) {
    if (len == 0 || len > kSymbolMax) return false;
    for (size_t i = 0; i < len; i++) {
        const char ch = s[i];
        const bool ok = (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch == '.' || ch == '-';
        if (!ok) return false;
    }
    return true;
}

// The same rule as the Hub (hub/lib/apps/market.mjs, normalizeMarketSymbols):
// upper case, comma or space separated, invalid and repeated tokens dropped,
// at most kMax kept, stop before the joined text would exceed kListMax bytes.
// `out` gets "" when nothing is valid; cap must be at least kListMax + 1.
inline void normalizeList(const char* raw, char* out, size_t cap) {
    if (cap == 0) return;
    out[0] = '\0';
    if (!raw || cap < kListMax + 1) return;

    char toks[kMax][kSymbolMax + 1];
    int count = 0;
    size_t used = 0;
    const char* p = raw;
    while (*p && count < kMax) {
        while (*p && isListSep(*p)) p++;
        if (!*p) break;
        const char* start = p;
        while (*p && !isListSep(*p)) p++;
        const size_t len = (size_t)(p - start);
        if (len > kSymbolMax) continue;

        char up[kSymbolMax + 1];
        for (size_t i = 0; i < len; i++) {
            char ch = start[i];
            up[i] = (ch >= 'a' && ch <= 'z') ? (char)(ch - 'a' + 'A') : ch;
        }
        up[len] = '\0';
        if (!validSymbol(up, len)) continue;

        bool dup = false;
        for (int i = 0; i < count; i++) {
            if (!strcmp(toks[i], up)) { dup = true; break; }
        }
        if (dup) continue;

        const size_t add = (count > 0 ? 1 : 0) + len;
        if (used + add > kListMax) break;
        memcpy(toks[count], up, len + 1);
        count++;
        used += add;
    }

    out[0] = '\0';
    for (int i = 0; i < count; i++) {
        if (i > 0) strncat(out, ",", cap - strlen(out) - 1);
        strncat(out, toks[i], cap - strlen(out) - 1);
    }
}

// ── Quotes from POST /api/desk/market ───────────────────────────────────────

struct Item {
    char  s[kLabelCap] = "";
    char  p[kPriceCap] = "";      // "" = no price yet (the screen shows --)
    float c = 0;                  // change in %, sets the colour
    char  cs[kChgCap] = "";
};

struct Quotes {
    bool     valid = false;
    time_t   at = 0;              // Hub epoch of the reading
    uint32_t recvMs = 0;         // millis() when it arrived
    uint8_t  n = 0;
    Item     q[kMax];
};

// A text field: absent or null is fine (returns true); present must be a
// string no longer than maxBytes.
inline bool textFits(JsonVariantConst v, size_t maxBytes) {
    if (v.isNull()) return true;
    if (!v.is<const char*>()) return false;
    return strlen(v.as<const char*>()) <= maxBytes;
}

// Whole body or nothing: a bad item refuses it (the device keeps what it had).
// Items beyond kMax are ignored, like the other Hub feeds.
inline bool parseQuotes(JsonVariantConst d, Quotes& out) {
    if (!d.is<JsonObjectConst>()) return false;
    Quotes r;
    if (!Feeds::readEpoch(d["at"], r.at)) return false;
    JsonVariantConst qv = d["q"];
    if (!qv.is<JsonArrayConst>()) return false;
    for (JsonVariantConst el : qv.as<JsonArrayConst>()) {
        if (!el.is<JsonObjectConst>()) return false;
        if (r.n >= kMax) break;
        JsonVariantConst sv = el["s"], pv = el["p"], cv = el["cs"], nv = el["c"];
        if (!sv.is<const char*>()) return false;
        const size_t sl = strlen(sv.as<const char*>());
        if (sl < 1 || sl > 7) return false;
        if (!textFits(pv, 10) || !textFits(cv, 7)) return false;

        Item& it = r.q[r.n++];
        Text::copy(it.s, sizeof(it.s), sv.as<const char*>());
        if (pv.is<const char*>()) Text::copy(it.p, sizeof(it.p), pv.as<const char*>());
        if (cv.is<const char*>()) Text::copy(it.cs, sizeof(it.cs), cv.as<const char*>());
        double c = 0;
        if (!Feeds::numOr(nv, 0, c)) return false;   // absent = 0; a string is refused
        it.c = (float)c;
    }
    r.valid = true;
    out = r;
    return true;
}

// ── Screen rules ────────────────────────────────────────────────────────────

inline uint32_t ageOf(const Quotes& q, time_t now, uint32_t nowMs) {
    return Feeds::ageS(q.at, now, q.recvMs, nowMs);
}

// Shown with data younger than 12 h.
inline bool quotesShow(const Quotes& q, uint32_t ageS) {
    return q.valid && q.n > 0 && ageS < kHideS;
}

inline bool stale(uint32_t ageS) { return ageS > kStaleS; }

// Header meta: "5M AGO", or "STALE 1H" (amber) past one hour.
inline void ageLabel(uint32_t ageS, char* out, size_t cap) {
    if (stale(ageS)) snprintf(out, cap, "STALE %luH", (unsigned long)(ageS / 3600UL));
    else             snprintf(out, cap, "%luM AGO", (unsigned long)(ageS / 60UL));
}

// 3 items: 64 px rows and VT323-44 prices; 4 to 6 items: 32 px and VT323-32.
inline int rowH(int n) { return n <= 3 ? 64 : 32; }
inline bool bigPrice(int n) { return n <= 3; }

// +1 MINT (>= +0.05), -1 CORAL (<= -0.05), 0 MUTED.
inline int changeBand(float c) { return c >= 0.05f ? 1 : (c <= -0.05f ? -1 : 0); }

// ── GET /api/desk/market (what the device holds, plus age_s) ────────────────
// The caller adds "symbols" (the list in settings). Nothing received: no
// at/age_s/q keys at all.
inline void quotesToJson(const Quotes& q, time_t now, uint32_t nowMs, JsonObject o) {
    if (!q.valid) return;
    o["at"] = (uint32_t)q.at;
    o["age_s"] = ageOf(q, now, nowMs);
    JsonArray a = o["q"].to<JsonArray>();
    for (int i = 0; i < q.n; i++) {
        JsonObject it = a.add<JsonObject>();
        it["s"]  = q.q[i].s;
        it["p"]  = q.q[i].p;
        it["c"]  = q.q[i].c;
        it["cs"] = q.q[i].cs;
    }
}

}  // namespace Market
