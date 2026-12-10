#pragma once
// Hub feeds for the four work screens: Today (token spend), Workers (delegated
// jobs), PC (CPU / memory / GPU) and Agenda (next meeting). Pure (ArduinoJson,
// attention_core.h and time.h only) so the rules are host-tested.
// Contract: docs/FASE6-TELAS.md §1. Every body is capped at kBodyMax (the
// caller answers 413); a bad value refuses the whole body (400).
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <time.h>
#include <ArduinoJson.h>
#include "attention_core.h"

namespace Feeds {

constexpr size_t   kBodyMax       = 512;
constexpr uint32_t kSpendStaleS   = 2UL * 3600UL;    // Today: STALE after 2 h
constexpr uint32_t kSpendHideS    = 12UL * 3600UL;   // Today: hidden after 12 h
constexpr uint32_t kWorkersStaleS = 10UL * 60UL;     // Workers: hidden after 10 min
constexpr uint32_t kPcStaleS      = 60UL;            // PC: hidden after 60 s
constexpr uint32_t kAgendaSpanS   = 24UL * 3600UL;   // Agenda: starts within 24 h
constexpr uint32_t kRulerS        = 2UL * 3600UL;    // Agenda ruler: next 2 h
constexpr int      kRulerX0       = 16;
constexpr int      kRulerW        = 208;
constexpr int      kSpendMax      = 3;
constexpr int      kJobsMax       = 6;
constexpr int      kJobsPerPage   = 4;
constexpr int      kNameCap       = 17;          // 16 chars + NUL
constexpr int      kAcctCap       = 5;           // 4 chars + NUL
constexpr int      kTitleCap      = 41;          // 40 chars + NUL
constexpr double   kCountMax      = 1e9;         // token counts are clamped here

inline bool clockOk(time_t now) { return now > 1000000000L; }

// Seconds since the Hub stamped the payload (`at`). With a synced clock:
// now - at (0 when `at` is ahead of the device). Without one: whole seconds
// since the body arrived (recvMs, millis()).
inline uint32_t ageS(time_t at, time_t now, uint32_t recvMs, uint32_t nowMs) {
    if (clockOk(now) && at > 0) return at >= now ? 0 : (uint32_t)(now - at);
    return (uint32_t)((nowMs - recvMs) / 1000UL);
}

// ── Formatting ──────────────────────────────────────────────────────────────

// 999 / 340K / 1.2M (the M step starts at 999.5K so it never reads "1000K").
inline void fmtTokens(uint32_t n, char* out, size_t cap) {
    if (n < 1000) {
        snprintf(out, cap, "%lu", (unsigned long)n);
    } else if (n < 999500UL) {
        snprintf(out, cap, "%luK", (unsigned long)((n + 500) / 1000));
    } else {
        unsigned long tenths = (unsigned long)((n + 50000UL) / 100000UL);
        snprintf(out, cap, "%lu.%luM", tenths / 10, tenths % 10);
    }
}

// Minutes as "18M", from an hour as "1H05". Floors; callers add 59 s to round up.
inline void fmtDur(uint32_t secs, char* out, size_t cap) {
    uint32_t m = secs / 60;
    if (m < 60) snprintf(out, cap, "%luM", (unsigned long)m);
    else        snprintf(out, cap, "%luH%02lu", (unsigned long)(m / 60), (unsigned long)(m % 60));
}

// Gigabytes with one decimal: 29.8 → "29.8", 2.45 → "2.5".
inline void fmtGb(float gb, char* out, size_t cap) {
    unsigned long t = gb > 0.0f ? (unsigned long)(gb * 10.0f + 0.5f) : 0;
    snprintf(out, cap, "%lu.%lu", t / 10, t % 10);
}

// ── Parsing helpers ─────────────────────────────────────────────────────────

// Absent / null → def. A present value must be a number, else false.
inline bool numOr(JsonVariantConst v, double def, double& out) {
    if (v.isNull()) { out = def; return true; }
    if (!(v.is<double>() || v.is<int64_t>())) return false;
    out = v.as<double>();
    return true;
}

// Token-style count: absent → 0, negative → 0, huge → kCountMax.
inline bool readCount(JsonVariantConst v, uint32_t& out) {
    double d = 0;
    if (!numOr(v, 0, d)) return false;
    if (d < 0) d = 0;
    if (d > kCountMax) d = kCountMax;
    out = (uint32_t)d;
    return true;
}

// Epoch from a JSON number: anything below 1 (absent) → 0.
inline bool readEpoch(JsonVariantConst v, time_t& out) {
    double d = 0;
    if (!numOr(v, 0, d)) return false;
    out = d >= 1.0 ? (d > 2147483647.0 ? (time_t)2147483647L : (time_t)d) : 0;
    return true;
}

// Hub text: clean UTF-8 copy with the glyphs the fonts carry (text_core.h).
inline void textCopy(char* dst, size_t cap, const char* src) { Text::copy(dst, cap, src); }

inline int pageCount(int n, int perPage) { return n > 0 ? (n + perPage - 1) / perPage : 1; }

// ── Today: tokens spent today per agent (POST /api/desk/spend) ──────────────

struct SpendSrc {
    Attention::Agent agent = Attention::AGENT_OTHER;
    uint32_t fresh    = 0;     // in + out + cache_w
    uint32_t cacheR   = 0;     // cache reads (shown apart)
    uint32_t sessions = 0;
};

struct Spend {
    bool     valid = false;
    time_t   at = 0;           // Hub epoch of the reading
    uint32_t recvMs = 0;       // millis() when it arrived
    char     date[11] = "";    // Hub's local day, YYYY-MM-DD
    SpendSrc src[kSpendMax];
    uint8_t  n = 0;

    uint32_t fresh() const    { uint32_t t = 0; for (int i = 0; i < n; i++) t += src[i].fresh; return t; }
    uint32_t cacheR() const   { uint32_t t = 0; for (int i = 0; i < n; i++) t += src[i].cacheR; return t; }
    uint32_t sessions() const { uint32_t t = 0; for (int i = 0; i < n; i++) t += src[i].sessions; return t; }
};

// {"date","at","src":[{"agent","in","out","cache_w","cache_r","sessions","models"?}]}
// Up to kSpendMax sources are kept. `models` is ignored.
inline bool parseSpend(JsonVariantConst d, Spend& out) {
    if (!d.is<JsonObjectConst>()) return false;
    JsonVariantConst date = d["date"];
    if (!date.is<const char*>()) return false;
    Spend s;
    textCopy(s.date, sizeof(s.date), date.as<const char*>());
    if (!readEpoch(d["at"], s.at)) return false;
    JsonVariantConst sv = d["src"];
    if (!sv.is<JsonArrayConst>()) return false;
    for (JsonVariantConst el : sv.as<JsonArrayConst>()) {
        if (!el.is<JsonObjectConst>()) return false;
        if (s.n >= kSpendMax) break;
        uint32_t in = 0, outT = 0, cw = 0, cr = 0, ses = 0;
        if (!readCount(el["in"], in) || !readCount(el["out"], outT) || !readCount(el["cache_w"], cw)
            || !readCount(el["cache_r"], cr) || !readCount(el["sessions"], ses)) return false;
        SpendSrc& f = s.src[s.n++];
        f.agent    = Attention::agentFrom(el["agent"] | "");
        f.fresh    = in + outT + cw;          // each ≤ 1e9, so no overflow
        f.cacheR   = cr;
        f.sessions = ses;
    }
    s.valid = true;
    out = s;
    return true;
}

// Shown only for the device's own day and at most 12 h old.
inline bool spendShows(const Spend& s, const char* today, uint32_t ageSecs) {
    return s.valid && today[0] && !strcmp(s.date, today) && ageSecs < kSpendHideS;
}
inline bool spendStale(uint32_t ageSecs) { return ageSecs > kSpendStaleS; }

// ── Workers: delegated jobs (POST /api/desk/workers) ────────────────────────

enum JobSt : uint8_t { J_RUNNING = 0, J_DONE, J_FAILED, J_STALLED };

struct Job {
    char     name[kNameCap] = "";
    char     acct[kAcctCap] = "";
    JobSt    st = J_RUNNING;
    uint32_t s = 0;            // seconds the job had run at `at`
};

struct Workers {
    bool     valid = false;
    time_t   at = 0;
    uint32_t recvMs = 0;
    Job      jobs[kJobsMax];
    uint8_t  n = 0;
};

inline bool jobStFrom(const char* s, JobSt& out) {
    if (!strcmp(s, "running")) { out = J_RUNNING; return true; }
    if (!strcmp(s, "done"))    { out = J_DONE;    return true; }
    if (!strcmp(s, "failed"))  { out = J_FAILED;  return true; }
    if (!strcmp(s, "stalled")) { out = J_STALLED; return true; }
    return false;
}
inline const char* jobStName(JobSt st) {
    static const char* const k[] = {"running", "done", "failed", "stalled"};
    return k[st <= J_STALLED ? st : J_RUNNING];
}
inline const char* jobWord(JobSt st) {
    static const char* const k[] = {"RUNNING", "DONE", "FAILED", "STALLED"};
    return k[st <= J_STALLED ? st : J_RUNNING];
}

// {"at":E,"jobs":[{"name","acct","st","s"}, ...]}; up to kJobsMax kept.
inline bool parseWorkers(JsonVariantConst d, Workers& out) {
    if (!d.is<JsonObjectConst>()) return false;
    Workers w;
    if (!readEpoch(d["at"], w.at)) return false;
    JsonVariantConst jv = d["jobs"];
    if (!jv.is<JsonArrayConst>()) return false;
    for (JsonVariantConst el : jv.as<JsonArrayConst>()) {
        if (!el.is<JsonObjectConst>()) return false;
        if (w.n >= kJobsMax) break;
        JsonVariantConst nm = el["name"], st = el["st"];
        JobSt js;
        if (!nm.is<const char*>() || !st.is<const char*>() || !jobStFrom(st.as<const char*>(), js)) return false;
        Job& j = w.jobs[w.n++];
        textCopy(j.name, sizeof(j.name), nm.as<const char*>());
        textCopy(j.acct, sizeof(j.acct), el["acct"] | "");
        j.st = js;
        if (!readCount(el["s"], j.s)) return false;
    }
    w.valid = true;
    out = w;
    return true;
}

inline bool workersShows(const Workers& w, uint32_t ageSecs) {
    return w.valid && w.n > 0 && ageSecs < kWorkersStaleS;
}
// A running job's time moves on between reports: s + (now - at).
inline uint32_t jobElapsedS(const Job& j, uint32_t ageSecs) {
    return j.st == J_RUNNING ? j.s + ageSecs : j.s;
}
inline int runningCount(const Workers& w) {
    int n = 0;
    for (int i = 0; i < w.n; i++) n += (w.jobs[i].st == J_RUNNING);
    return n;
}

// ── PC: CPU, memory, GPU (POST /api/desk/pc) ────────────────────────────────

struct Pc {
    bool     valid = false;
    time_t   at = 0;
    uint32_t recvMs = 0;
    int      cpu = 0;                  // %
    float    memUsed = 0, memTotal = 0;
    bool     gpu = false;
    int      gpuUtil = 0;              // %
    float    vramUsed = 0, vramTotal = 0;
    int      gpuTemp = -1;             // °C, -1 = unknown
};

// {"cpu":28,"mem":{"used_gb","total_gb"},"gpu":{"util","mem_used_gb","mem_total_gb","temp_c"}|null,"at"}
inline bool parsePc(JsonVariantConst d, Pc& out) {
    if (!d.is<JsonObjectConst>()) return false;
    double cpu = -1, mu = -1, mt = -1;
    if (!numOr(d["cpu"], -1, cpu) || cpu < 0 || cpu > 100) return false;
    JsonVariantConst m = d["mem"];
    if (!m.is<JsonObjectConst>()) return false;
    if (!numOr(m["used_gb"], -1, mu) || !numOr(m["total_gb"], -1, mt) || mu < 0 || mt <= 0) return false;
    Pc p;
    if (!readEpoch(d["at"], p.at)) return false;
    p.cpu = (int)cpu;
    p.memUsed = (float)mu;
    p.memTotal = (float)mt;
    JsonVariantConst g = d["gpu"];
    if (!g.isNull()) {
        if (!g.is<JsonObjectConst>()) return false;
        double util = -1, gu = -1, gt = -1, temp = -1;
        if (!numOr(g["util"], -1, util) || util < 0 || util > 100) return false;
        if (!numOr(g["mem_used_gb"], -1, gu) || gu < 0) return false;
        if (!numOr(g["mem_total_gb"], -1, gt) || gt <= 0) return false;
        if (!numOr(g["temp_c"], -1, temp)) return false;
        p.gpu = true;
        p.gpuUtil = (int)util;
        p.vramUsed = (float)gu;
        p.vramTotal = (float)gt;
        p.gpuTemp = temp >= 0 ? (int)temp : -1;
    }
    p.valid = true;
    out = p;
    return true;
}

// Used / total as a whole percentage, 0..100.
inline int pctOf(float used, float total) {
    if (total <= 0.0f) return 0;
    int p = (int)(used * 100.0f / total + 0.5f);
    return p < 0 ? 0 : p > 100 ? 100 : p;
}

inline bool pcShows(const Pc& p, uint32_t ageSecs) { return p.valid && ageSecs <= kPcStaleS; }

// ── Agenda: next meeting (POST /api/desk/agenda) ────────────────────────────

struct Agenda {
    bool   valid = false;
    time_t start = 0, end = 0;
    char   title[kTitleCap] = "";
};

// {"title","start","end"} or {"none":true}. `none` is set for the clear form.
// end must come after start. `in_s`, `ongoing` and `at` are not needed: the
// device works both out from start and end every minute.
inline bool parseAgenda(JsonVariantConst d, Agenda& out, bool& none) {
    none = false;
    if (!d.is<JsonObjectConst>()) return false;
    if ((d["none"] | false)) {
        none = true;
        out = Agenda();
        return true;
    }
    JsonVariantConst t = d["title"];
    if (!t.is<const char*>()) return false;
    Agenda a;
    if (!readEpoch(d["start"], a.start) || !readEpoch(d["end"], a.end)) return false;
    if (a.start <= 0 || a.end <= a.start) return false;
    textCopy(a.title, sizeof(a.title), t.as<const char*>());
    a.valid = true;
    out = a;
    return true;
}

// Shown while it has not ended and starts within 24 h (or already running).
inline bool agendaShows(const Agenda& a, time_t now) {
    return clockOk(now) && a.valid && now < a.end && a.start - now <= (time_t)kAgendaSpanS;
}
inline bool agendaOngoing(const Agenda& a, time_t now) { return a.start <= now && now < a.end; }
inline uint32_t agendaStartsInS(const Agenda& a, time_t now) { return a.start > now ? (uint32_t)(a.start - now) : 0; }
inline uint32_t agendaEndsInS(const Agenda& a, time_t now)   { return a.end > now ? (uint32_t)(a.end - now) : 0; }

// x on the 2-hour ruler for an offset (clamped to 0..2 h).
inline int rulerX(uint32_t offsetS) {
    if (offsetS > kRulerS) offsetS = kRulerS;
    return kRulerX0 + (int)((uint64_t)offsetS * kRulerW / kRulerS);
}

// ── GET /api/desk/* ─────────────────────────────────────────────────────────
// What the device holds plus age_s. Nothing received → an empty object.

inline void spendToJson(const Spend& s, time_t now, uint32_t nowMs, JsonObject o) {
    if (!s.valid) return;
    o["date"] = s.date;
    o["at"] = (uint32_t)s.at;
    o["age_s"] = ageS(s.at, now, s.recvMs, nowMs);
    JsonArray a = o["src"].to<JsonArray>();
    for (int i = 0; i < s.n; i++) {
        JsonObject so = a.add<JsonObject>();
        so["agent"]    = Attention::agentName(s.src[i].agent);
        so["fresh"]    = s.src[i].fresh;
        so["cache_r"]  = s.src[i].cacheR;
        so["sessions"] = s.src[i].sessions;
    }
}

inline void workersToJson(const Workers& w, time_t now, uint32_t nowMs, JsonObject o) {
    if (!w.valid) return;
    o["at"] = (uint32_t)w.at;
    o["age_s"] = ageS(w.at, now, w.recvMs, nowMs);
    JsonArray a = o["jobs"].to<JsonArray>();
    for (int i = 0; i < w.n; i++) {
        JsonObject jo = a.add<JsonObject>();
        jo["name"] = w.jobs[i].name;
        jo["acct"] = w.jobs[i].acct;
        jo["st"]   = jobStName(w.jobs[i].st);
        jo["s"]    = w.jobs[i].s;
    }
}

inline void pcToJson(const Pc& p, time_t now, uint32_t nowMs, JsonObject o) {
    if (!p.valid) return;
    o["at"] = (uint32_t)p.at;
    o["age_s"] = ageS(p.at, now, p.recvMs, nowMs);
    o["cpu"] = p.cpu;
    JsonObject m = o["mem"].to<JsonObject>();
    m["used_gb"] = p.memUsed;
    m["total_gb"] = p.memTotal;
    if (!p.gpu) { o["gpu"] = nullptr; return; }
    JsonObject g = o["gpu"].to<JsonObject>();
    g["util"] = p.gpuUtil;
    g["mem_used_gb"] = p.vramUsed;
    g["mem_total_gb"] = p.vramTotal;
    if (p.gpuTemp >= 0) g["temp_c"] = p.gpuTemp;
}

inline void agendaToJson(const Agenda& a, JsonObject o) {
    if (!a.valid) return;
    o["title"] = a.title;
    o["start"] = (uint32_t)a.start;
    o["end"] = (uint32_t)a.end;
}

}  // namespace Feeds
