// Focus — Pomodoro / break / timer screen.
//
// Active whenever RoutineState::get().mode != M_OFF; replaces normal channel
// rotation (like Night), while the Attention queue still interrupts.
// Partial redraw: tick() repaints the remaining-time band only when the second
// changes, and the 9-segment pixelBar only when progress % changes.

#include "channel.h"
#include "display.h"
#include "theme.h"
#include "config.h"
#include "layout.h"
#include "routine.h"
#include "home_clock_core.h"
#include <LittleFS.h>
#include <string.h>

static constexpr int kTimeY = 50;
static constexpr int kTimeH = 86;

static bool s_af80 = false;   // set in draw(), never per tick

static Routine::Mode s_lastMode  = Routine::M_OFF;
static uint32_t      s_lastRem   = 0xFFFFFFFF;
static uint8_t       s_lastPct   = 255;
static uint8_t       s_lastRound = 255;
static bool          s_lastCycle = false;
static char          s_lastLabel[Routine::kLabelCap] = "";

static const char* modeTitle(Routine::Mode m) {
    switch (m) {
        case Routine::M_BREAK: return "BREAK";
        case Routine::M_TIMER: return "TIMER";
        default:               return "FOCUS";
    }
}

static uint16_t modeColor(Routine::Mode m) {
    switch (m) {
        case Routine::M_BREAK: return Theme::MINT;
        case Routine::M_TIMER: return Theme::SKY;
        default:               return Theme::CORAL;
    }
}

bool chFocusEnabled(const ChannelCtx&) {
    return RoutineState::get().mode != Routine::M_OFF;
}

static void paintStatusBar(Routine::Mode m) {
    using namespace Layout;
    uint16_t accent = modeColor(m);
    tft.fillRect(0, STATUS_TOP, SCREEN_W, STATUS_BOTTOM, Theme::BG);
    Display::useFont("Silkscreen-12");
    tft.setTextDatum(MC_DATUM);
    tft.setTextColor(accent, Theme::BG);
    tft.drawString(modeTitle(m), SCREEN_W / 2, STATUS_BOTTOM / 2);
    tft.drawFastHLine(0, STATUS_BOTTOM, SCREEN_W, accent);
}

static void paintTime(uint32_t rem) {
    char buf[12];
    snprintf_P(buf, sizeof(buf), PSTR("%02lu:%02lu"),
               (unsigned long)(rem / 60), (unsigned long)(rem % 60));
    // AF80 when the file is there, the text is only its glyphs and it fits; else as before.
    const char* fn = nullptr;
    if (s_af80 && HomeClock::afGlyphsOnly(buf)) {
        Display::useFont("AF80");
        if (tft.textWidth(buf) <= (SCREEN_W - 20)) fn = "AF80";
    }
    if (!fn) {
        Display::useFont("VT323-86");
        fn = tft.textWidth(buf) <= (SCREEN_W - 20) ? "VT323-86" : "VT323-64";
    }
    Display::useFont(fn);
    int dy = strcmp(fn, "VT323-64") == 0 ? 10 : 0;

    tft.fillRect(8, kTimeY, SCREEN_W - 16, kTimeH, Theme::BG);
    tft.setTextDatum(TC_DATUM);
    tft.setTextColor(Theme::INK, Theme::BG);
    tft.drawString(buf, SCREEN_W / 2, kTimeY + dy);
}

static void paintMeta(const Routine::State& st) {
    char line[32] = "";
    uint8_t r = Routine::displayRound(st);
    if (st.label[0] && st.cycle) {
        snprintf_P(line, sizeof(line), PSTR("%s \xC2\xB7 %u/4"), st.label, (unsigned)r);
    } else if (st.label[0]) {
        snprintf_P(line, sizeof(line), PSTR("%s"), st.label);
    } else if (st.cycle) {
        snprintf_P(line, sizeof(line), PSTR("%u/4"), (unsigned)r);
    }
    tft.fillRect(0, 146, SCREEN_W, 20, Theme::BG);
    if (line[0]) {
        Display::useFont("DMMono-11");
        tft.setTextDatum(TC_DATUM);
        tft.setTextColor(Theme::INK_DIM, Theme::BG);
        tft.drawString(line, SCREEN_W / 2, 150);
    }
}

static void paintBar(uint8_t pct, Routine::Mode m) {
    Display::pixelBar(16, 178, SCREEN_W - 32, 10, (float)pct, modeColor(m));
}

static void paintAll(const Routine::State& st, uint32_t now) {
    uint32_t rem = Routine::remaining(st, now);
    uint8_t  pct = Routine::progress(st, now);
    paintStatusBar(st.mode);
    paintMeta(st);
    paintBar(pct, st.mode);
    paintTime(rem);   // keep VT323 loaded for 1 Hz tick()

    s_lastMode  = st.mode;
    s_lastRem   = rem;
    s_lastPct   = pct;
    s_lastRound = Routine::displayRound(st);
    s_lastCycle = st.cycle;
    Routine::copyStr(s_lastLabel, sizeof(s_lastLabel), st.label);
}

void chFocusDraw(const ChannelCtx&) {
    Display::clear();
    s_af80 = LittleFS.exists("/fonts/AF80.vlw");
    const Routine::State& st = RoutineState::get();
    if (st.mode == Routine::M_OFF) return;
    paintAll(st, RoutineState::now());
}

void chFocusTick(const ChannelCtx&) {
    const Routine::State& st = RoutineState::get();
    if (st.mode == Routine::M_OFF) return;
    uint32_t now = RoutineState::now();

    if (st.mode != s_lastMode || st.cycle != s_lastCycle ||
        Routine::displayRound(st) != s_lastRound || strcmp(st.label, s_lastLabel) != 0) {
        tft.fillRect(0, Layout::CONTENT_TOP, SCREEN_W,
                     Layout::CONTENT_BOTTOM - Layout::CONTENT_TOP, Theme::BG);
        paintAll(st, now);
        return;
    }

    uint32_t rem = Routine::remaining(st, now);
    uint8_t  pct = Routine::progress(st, now);
    if (pct != s_lastPct) {
        paintBar(pct, st.mode);
        s_lastPct = pct;
    }
    if (rem != s_lastRem) {
        paintTime(rem);
        s_lastRem = rem;
    }
}
