#pragma once
// Work routine state and pure rules — focus/pomodoro, timer, note, meeting
// mode and date countdown. Pure (no Arduino) so everything is host-tested.
#include <stdint.h>
#include <stddef.h>
#include <stdio.h>
#include <string.h>
#include "text_core.h"

namespace Routine {

enum Mode : uint8_t {
    M_OFF = 0,
    M_FOCUS,
    M_BREAK,
    M_TIMER,
};

enum Event : uint8_t {
    EV_NONE = 0,
    EV_ENDED,
    EV_NEXT_PHASE,
};

static constexpr int    kMinMinutes   = 1;
static constexpr int    kMaxMinutes   = 180;
static constexpr int    kDefaultFocus = 25;
static constexpr int    kShortBreak   = 5;
static constexpr int    kLongBreak    = 15;
static constexpr size_t kLabelCap     = 16;   // <= 15 chars + NUL
static constexpr size_t kNoteCap      = 40;   // <= 39 chars + NUL

struct Countdown {
    char     label[kLabelCap] = "";
    uint32_t at               = 0;            // epoch (0 = none)
};

struct State {
    Mode      mode             = M_OFF;
    uint32_t  startedAt        = 0;
    uint32_t  endsAt           = 0;
    char      label[kLabelCap] = "";
    bool      cycle            = false;
    uint8_t   round            = 0;           // completed focus rounds in cycle
    uint8_t   focusMin         = kDefaultFocus;
    uint8_t   shortBreakMin    = kShortBreak;
    uint8_t   longBreakMin     = kLongBreak;
    char      note[kNoteCap]   = "";          // <= 39 chars ("" = none)
    bool      meeting          = false;
    Countdown countdown;
};

inline void copyStr(char* dst, size_t cap, const char* src) { Text::copy(dst, cap, src); }

inline int clampMinutes(int minutes) {
    if (minutes < kMinMinutes) return kMinMinutes;
    if (minutes > kMaxMinutes) return kMaxMinutes;
    return minutes;
}

inline const char* modeName(Mode m) {
    switch (m) {
        case M_FOCUS: return "focus";
        case M_BREAK: return "break";
        case M_TIMER: return "timer";
        default:      return "off";
    }
}

inline bool parseMode(const char* s, Mode& out) {
    if (!s || !*s) return false;
    if (!strcmp(s, "off"))   { out = M_OFF;   return true; }
    if (!strcmp(s, "focus")) { out = M_FOCUS; return true; }
    if (!strcmp(s, "break")) { out = M_BREAK; return true; }
    if (!strcmp(s, "timer")) { out = M_TIMER; return true; }
    return false;
}

inline void stop(State& s) {
    s.mode      = M_OFF;
    s.startedAt = 0;
    s.endsAt    = 0;
    s.label[0]  = '\0';
    s.cycle     = false;
    s.round     = 0;
}

inline void start(State& s, Mode mode, int minutes, const char* label,
                  bool cycle, uint32_t now, int breakMin = 0) {
    if (mode == M_OFF) { stop(s); return; }
    int m = clampMinutes(minutes);
    s.mode      = mode;
    s.startedAt = now;
    s.endsAt    = now + (uint32_t)m * 60UL;
    copyStr(s.label, sizeof(s.label), label);
    s.cycle     = (mode == M_FOCUS || mode == M_BREAK) ? cycle : false;
    s.round     = 0;
    s.focusMin  = (mode == M_FOCUS) ? (uint8_t)m : (uint8_t)kDefaultFocus;
    if (breakMin > 0) {
        int bm = clampMinutes(breakMin);
        s.shortBreakMin = (uint8_t)bm;
        s.longBreakMin  = (uint8_t)clampMinutes(bm * 3);
    } else {
        s.shortBreakMin = kShortBreak;
        s.longBreakMin  = kLongBreak;
    }
}

inline Event tick(State& s, uint32_t now) {
    if (s.mode == M_OFF || now < s.endsAt) return EV_NONE;
    if (!s.cycle) {
        stop(s);
        return EV_ENDED;
    }
    if (s.mode == M_FOCUS) {
        s.round++;
        uint32_t bMin = (s.round % 4 == 0) ? s.longBreakMin : s.shortBreakMin;
        s.mode      = M_BREAK;
        s.startedAt = now;
        s.endsAt    = now + bMin * 60UL;
        return EV_NEXT_PHASE;
    }
    if (s.mode == M_BREAK) {
        s.mode      = M_FOCUS;
        s.startedAt = now;
        s.endsAt    = now + (uint32_t)s.focusMin * 60UL;
        return EV_NEXT_PHASE;
    }
    stop(s);
    return EV_ENDED;
}

inline uint32_t remaining(const State& s, uint32_t now) {
    if (s.mode == M_OFF || now >= s.endsAt) return 0;
    return s.endsAt - now;
}

inline uint8_t progress(const State& s, uint32_t now) {
    if (s.mode == M_OFF || s.endsAt <= s.startedAt) return 0;
    if (now <= s.startedAt) return 0;
    if (now >= s.endsAt)    return 100;
    uint32_t total   = s.endsAt - s.startedAt;
    uint32_t elapsed = now - s.startedAt;
    return (uint8_t)((uint64_t)elapsed * 100ULL / total);
}

// 1..4 index within the 4-focus Pomodoro cycle for UI ("2/4").
inline uint8_t displayRound(const State& s) {
    if (s.mode == M_BREAK && s.round > 0) return (uint8_t)(((s.round - 1) % 4) + 1);
    return (uint8_t)((s.round % 4) + 1);
}

inline void setNote(State& s, const char* text) {
    copyStr(s.note, sizeof(s.note), text);
}

inline void setMeeting(State& s, bool on) {
    s.meeting = on;
}

inline void setCountdown(State& s, const char* label, uint32_t at) {
    if (at == 0) {
        s.countdown.label[0] = '\0';
        s.countdown.at = 0;
    } else {
        copyStr(s.countdown.label, sizeof(s.countdown.label), label);
        s.countdown.at = at;
    }
}

inline long floorDay(int64_t sec) {
    return (long)(sec >= 0 ? sec / 86400 : (sec - 86399) / 86400);
}

inline long daysLeft(uint32_t at, uint32_t now, int tzOffsetMin) {
    if (at == 0 || now == 0) return -1;
    int64_t off = (int64_t)tzOffsetMin * 60;
    return floorDay((int64_t)at + off) - floorDay((int64_t)now + off);
}

inline long daysLeft(const State& s, uint32_t now, int tzOffsetMin) {
    return daysLeft(s.countdown.at, now, tzOffsetMin);
}

inline void countdownText(long days, char* buf, size_t n) {
    if (!n) return;
    if (days <= 0)      snprintf(buf, n, "TODAY");
    else if (days == 1) snprintf(buf, n, "TOMORROW");
    else                snprintf(buf, n, "%ld DAYS", days);
}

}  // namespace Routine
