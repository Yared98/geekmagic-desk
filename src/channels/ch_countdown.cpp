// Countdown — days remaining until a future target epoch.
//
// Enabled in channel rotation whenever countdown.at is in the future.
// Displays the label and VT323 hero text ("12 DAYS", "TOMORROW", "TODAY").

#include "text_core.h"
#include "channel.h"
#include "display.h"
#include "theme.h"
#include "config.h"
#include "layout.h"
#include "routine.h"
#include <time.h>

extern bool mainNightFace();

static long     s_lastDays = -999999L;
static uint32_t s_lastAt   = 0;
static char     s_lastLabel[Routine::kLabelCap] = "";

bool chCountdownEnabled(const ChannelCtx&) {
    time_t now = time(nullptr);
    const Routine::State& st = RoutineState::get();
    return !mainNightFace() && now > 1000000000L
        && st.countdown.at > 0 && (uint32_t)now < st.countdown.at;
}

static void paintCountdownBody(const ChannelCtx& ctx) {
    time_t now = time(nullptr);
    const Routine::State& st = RoutineState::get();
    int tz = ctx.settings ? ctx.settings->tzMinutes : 0;
    long days = Routine::daysLeft(st, (uint32_t)now, tz);

    tft.fillRect(0, Layout::CONTENT_TOP, SCREEN_W,
                 Layout::CONTENT_BOTTOM - Layout::CONTENT_TOP, Theme::BG);

    if (st.countdown.label[0]) {
        char lbl[Routine::kLabelCap];
        Routine::copyStr(lbl, sizeof(lbl), st.countdown.label);
        Text::upper(lbl);
        Display::useFont("Silkscreen-12");
        tft.setTextDatum(TC_DATUM);
        tft.setTextColor(Theme::SKY, Theme::BG);
        tft.drawString(lbl, SCREEN_W / 2, 48);
    }

    char hero[20];
    Routine::countdownText(days, hero, sizeof(hero));
    Display::useFont("VT323-64");
    const char* fn = tft.textWidth(hero) <= 216 ? "VT323-64" : "VT323-44";
    Display::useFont(fn);
    int y = strcmp(fn, "VT323-44") == 0 ? 94 : 84;
    tft.setTextDatum(TC_DATUM);
    tft.setTextColor(days <= 0 ? Theme::MINT : Theme::INK, Theme::BG);
    tft.drawString(hero, SCREEN_W / 2, y);

    time_t localTarget = (time_t)((int64_t)st.countdown.at + (int64_t)tz * 60);
    struct tm tmv;
    gmtime_r(&localTarget, &tmv);
    char dateBuf[20];
    strftime(dateBuf, sizeof(dateBuf), "%b %d, %Y", &tmv);
    for (char* p = dateBuf; *p; p++) if (*p >= 'a' && *p <= 'z') *p -= 32;
    Display::useFont("DMMono-11");
    tft.setTextDatum(TC_DATUM);
    tft.setTextColor(Theme::MUTED, Theme::BG);
    tft.drawString(dateBuf, SCREEN_W / 2, 170);

    s_lastDays = days;
    s_lastAt   = st.countdown.at;
    Routine::copyStr(s_lastLabel, sizeof(s_lastLabel), st.countdown.label);
}

void chCountdownDraw(const ChannelCtx& ctx) {
    Display::clear();
    Display::statusBar("Countdown", "", Theme::SKY);
    paintCountdownBody(ctx);
}

void chCountdownTick(const ChannelCtx& ctx) {
    time_t now = time(nullptr);
    if (now < 1000000000L) return;
    const Routine::State& st = RoutineState::get();
    if (!st.countdown.at) return;
    int tz = ctx.settings ? ctx.settings->tzMinutes : 0;
    long days = Routine::daysLeft(st, (uint32_t)now, tz);
    if (days != s_lastDays || st.countdown.at != s_lastAt ||
        strcmp(st.countdown.label, s_lastLabel) != 0) {
        paintCountdownBody(ctx);
    }
}
