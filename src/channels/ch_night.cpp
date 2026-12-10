// Night face — shown alone (no rotation) during the night window when the
// night mode is "clock" or "dark". Low-contrast time + date, nothing else, so
// a desk display at night reads the time without lighting the room.
//
//   y=64..150  VT323-86 HH:MM, digits INK_DIM, colon MUTED
//   y=72..133  AF80 HH:MM instead, when /fonts/AF80.vlw is there (checked in draw)
//   y=172      date (+ AM/PM in 12-hour mode), MUTED

#include "channel.h"
#include "display.h"
#include "theme.h"
#include "config.h"
#include "clockfmt.h"
#include "home_clock_core.h"
#include <LittleFS.h>
#include <string.h>
#include <time.h>

extern bool mainNightFace();

static int s_hh = -1, s_mm = -1, s_day = -1;
static bool s_af80 = false;   // set in draw(), never per tick

// Clock band: AF80 is 61 px tall, VT323-86 is 86.
static int clockY() { return s_af80 ? 72 : 64; }
static int clockH() { return s_af80 ? 61 : 86; }

bool chNightEnabled(const ChannelCtx&) {
    return mainNightFace();
}

static void geom(int& hhX, int& colonX, int& mmX, int& digitW) {
    Display::useFont(s_af80 ? "AF80" : "VT323-86");
    digitW = tft.textWidth("0");
    int colonW = tft.textWidth(":");
    hhX = (SCREEN_W - (digitW * 4 + colonW)) / 2;
    colonX = hhX + digitW * 2;
    mmX = colonX + colonW;
}

static void paintTime(int hh, int mm, bool h24, bool hoursToo) {
    int hhX, colonX, mmX, dw;
    geom(hhX, colonX, mmX, dw);
    const int y = clockY();
    tft.setTextDatum(TL_DATUM);
    char b[4];
    if (hoursToo) {
        tft.fillRect(hhX, y, dw * 2, clockH(), Theme::BG);
        ClockFmt::hourField(hh, h24, b, sizeof(b));
        const char* hs = b;
        int hx = hhX;
        if (s_af80) {
            // AF80 has no space: a 12 h hour without the pad sits at the right of its slot.
            while (*hs == ' ') hs++;
            hx = hhX + dw * (2 - (int)strlen(hs));
        }
        tft.setTextColor(Theme::INK_DIM, Theme::BG);
        tft.drawString(hs, hx, y);
        tft.setTextColor(Theme::MUTED, Theme::BG);
        tft.drawString(":", colonX, y);
    }
    tft.fillRect(mmX, y, dw * 2, clockH(), Theme::BG);
    snprintf(b, sizeof(b), "%02d", mm);
    tft.setTextColor(Theme::INK_DIM, Theme::BG);
    tft.drawString(b, mmX, y);
}

static void paintDate(const struct tm& tmv, bool h24) {
    char date[24];
    strftime(date, sizeof(date), "%a %b %d", &tmv);
    for (char* p = date; *p; p++) if (*p >= 'a' && *p <= 'z') *p -= 32;
    if (!h24) strncat(date, tmv.tm_hour < 12 ? "  AM" : "  PM", sizeof(date) - strlen(date) - 1);
    tft.fillRect(0, 164, SCREEN_W, 18, Theme::BG);
    Display::useFont("DMMono-11");
    tft.setTextDatum(TC_DATUM);
    tft.setTextColor(Theme::MUTED, Theme::BG);
    tft.drawString(date, SCREEN_W / 2, 168);
}

void chNightDraw(const ChannelCtx& ctx) {
    Display::clear();
    s_af80 = LittleFS.exists("/fonts/AF80.vlw");
    time_t now = time(nullptr);
    struct tm tmv; localtime_r(&now, &tmv);
    const bool h24 = ctx.settings->clock24h;
    paintTime(tmv.tm_hour, tmv.tm_min, h24, true);
    paintDate(tmv, h24);
    s_hh = tmv.tm_hour; s_mm = tmv.tm_min; s_day = tmv.tm_yday;
}

void chNightTick(const ChannelCtx& ctx) {
    time_t now = time(nullptr);
    struct tm tmv; localtime_r(&now, &tmv);
    if (tmv.tm_min == s_mm) return;
    const bool h24 = ctx.settings->clock24h;
    paintTime(tmv.tm_hour, tmv.tm_min, h24, tmv.tm_hour != s_hh);
    if (tmv.tm_yday != s_day || tmv.tm_hour != s_hh) paintDate(tmv, h24);
    s_hh = tmv.tm_hour; s_mm = tmv.tm_min; s_day = tmv.tm_yday;
}
