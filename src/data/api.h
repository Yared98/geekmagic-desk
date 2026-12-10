#pragma once
#include <Arduino.h>
#include <ESP8266HTTPClient.h>
#include <functional>
#include <time.h>
#include "storage.h"
#include "usage_types.h"
#include "fetch_policy.h"

// Claude / Codex / agy limits no longer come from this device: desk-hub reads
// them on the PC and pushes them (POST /api/desk/limits, limits_core.h). What
// is left here is the shared TLS GET (weather-free status pages use it), the
// staleness rule for Hub data and the "which allowance next" advice.
namespace Api {
    // The Codex percentage to show as the hero/summary metric: the 5-hour
    // window unless there are two *real* rate-limit windows and the user
    // promoted the second (weekly) one via codexWeeklyHero.
    inline float codexHeroPct(const Settings& s, const CodexData& d) {
        bool realSecondary = d.secondaryPct >= 0 && d.secondaryTag[0] == '\0';
        return (realSecondary && s.codexWeeklyHero) ? d.secondaryPct : d.primaryPct;
    }
    inline float claudeHeroPct(const Settings& s, const ClaudeData& d) {
        return s.claudeWeeklyHero ? d.weeklyPct : d.sessionPct;
    }

    // Hub data is stale once it is older than an hour (Limits::kStaleS). Stale
    // data stays on screen, dimmed, with a STALE badge.
    bool isStale(time_t lastOk);
    // Writes "STALE 1H" into buf when stale, "" otherwise.
    void staleText(time_t lastOk, char* buf, size_t n);

    // Which weekly allowance to spend next, for the AI dashboard:
    //   "USE CLAUDE · RESETS 20H" — resets within 48 h with ≥ 25% unused
    //   "MOST ROOM: CODEX 80%"    — otherwise the one with more left
    // "" unless both providers have data.
    void adviceText(const ClaudeData& cl, const CodexData& cx, char* buf, size_t n);

    // Helpers for displaying countdowns.
    String formatCountdown(time_t t);

    struct TlsResult {
        int  code = 0;          // HTTP code, negative = transport error
        bool parsed = false;    // what onBody returned (200 only)
        long retryAfter = -1;   // Retry-After in seconds, -1 when absent
        bool markup = false;    // a 401/403 answered with HTML (edge challenge)
    };

    // Shared TLS GET that streams the body into `onBody` (called only on 200).
    TlsResult tlsGetStream(const char* url,
                           const std::function<void(HTTPClient&)>& addHeaders,
                           const std::function<bool(Stream&)>& onBody);

    // Minimum contiguous heap block a TLS handshake needs. The scheduler
    // refuses to start a TLS job below this (refusals don't count as failures).
    constexpr uint32_t kTlsFloor = 20000;
}
