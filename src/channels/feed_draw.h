#pragma once
// Text helpers shared by the Hub feed screens (Today, Workers, PC, Agenda).
#include "text_core.h"
#include <time.h>
#include "display.h"
#include "feeds_core.h"

// Local calendar day "2026-12-04", or "" while the clock is not synced.
static inline void feedYmd(time_t now, char* out, size_t cap) {
    out[0] = '\0';
    if (!Feeds::clockOk(now)) return;
    struct tm tm;
    localtime_r(&now, &tm);
    snprintf(out, cap, "%04d-%02d-%02d", tm.tm_year + 1900, tm.tm_mon + 1, tm.tm_mday);
}

// Local "10:00" for an epoch.
static inline void feedHm(time_t t, char* out, size_t cap) {
    struct tm tm;
    localtime_r(&t, &tm);
    snprintf(out, cap, "%02d:%02d", tm.tm_hour, tm.tm_min);
}

// Truncate with "..." until it fits maxW in the current font.
static inline void feedFit(char* s, size_t cap, int maxW) {
    if (tft.textWidth(s) <= maxW) return;
    size_t n = strlen(s);
    while (n > 1) {
        n = Text::dropLast(s, n);
        char t[48];
        snprintf(t, sizeof(t), "%s...", s);
        if (tft.textWidth(t) <= maxW) {
            snprintf(s, cap, "%s", t);
            return;
        }
    }
}

static inline void feedUpper(char* s) {
    Text::upper(s);
}
