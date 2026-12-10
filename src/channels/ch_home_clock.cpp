// Home Relógio (homeStyle 2): the clock Home with temperature and humidity,
// the weather icon, the sessions tag, seconds, the date and two limit bars.
// chHomeDraw/chHomeTick hand over to homeClockDraw/homeClockTick (ch_home.cpp).
// Layout from tools/screen-sim scr-relogio (240x240):
//
//   y 6..24    humidity tag (MINT) after the temperature (Silkscreen-16 AMBER, x 8)
//   y 28..51   condition (PixelifySans-22 INK), cut to 166 px
//   y 0..59    weather icon 60x60 at x 178 (/gm/w.dimg, frame HomeClock::owmFrame, else the 16x16 cloud at 3x)
//   y 52..131  clock: HH INK, ':' INK_DIM, MM AMBER. AF80 at y 64 if /fonts/AF80.vlw,
//              else VT323-86 at y 56
//   y 66..85   sessions tag at x 178: WAIT n (AMBER), WORK n (MINT) or IDLE (INK_DIM)
//   y 92..129  seconds centred on x 206: AF40 if /fonts/AF40.vlw, else VT323-44
//   y 132..153 date dd/mm/yyyy (PixelifySans-22 INK) and the weekday (MINT)
//   y 176/202  two bars: icon at x 6, tag at x 26, capsule 46..116, value at x 122
//   x 162 y 156  astronaut (/gm/astro.dimg), one frame per tick; without it the pet
//              at 2x in the corner, resting frame, drawn once
//
// Partial-redraw discipline (channel.h): draw() clears and fills every band;
// tick() repaints only the bands whose value changed, each one cleared in its
// own rectangle first. Font and file checks happen in draw(), not per tick.

#include <LittleFS.h>
#include <string.h>
#include <time.h>
#include "channel.h"
#include "display.h"
#include "theme.h"
#include "storage.h"
#include "weather.h"
#include "weather_icons.h"
#include "quota_icons.h"
#include "clockfmt.h"
#include "sessions.h"
#include "attention.h"
#include "api.h"
#include "text_core.h"
#include "home_clock_core.h"
#include "pet_core.h"
#include "dimg.h"

extern void petSpriteAt(uint8_t kind, int frame, int x, int y, int scale);   // ch_pet_home.cpp

namespace {

constexpr uint8_t kIconThermo = 0xFE;   // bar icons that are not QuotaIcon ids
constexpr uint8_t kIconDrop   = 0xFD;

// 16x16 thermometer and drop, row bitmasks (MSB = leftmost), from tools/screen-sim.
const uint16_t kThermo[16] = {
    0x0000, 0x0300, 0x0480, 0x0480, 0x0480, 0x0480, 0x0480, 0x0480,
    0x0780, 0x0FC0, 0x1FE0, 0x1FE0, 0x1FE0, 0x0FC0, 0x0780, 0x0000,
};
const uint16_t kDrop[16] = {
    0x0000, 0x0100, 0x0100, 0x0380, 0x0380, 0x07C0, 0x07C0, 0x0FE0,
    0x0FE0, 0x1FF0, 0x1FF0, 0x1FF0, 0x0FE0, 0x07C0, 0x0000, 0x0000,
};

const char* const kAstroPath = "/gm/astro.dimg";

// One bar as last painted; tick() compares these to decide what to repaint.
struct BarRow {
    uint8_t  src   = 0xFF;      // HomeClock::Bar; 0xFF = never painted
    bool     ok    = false;     // a reading is there
    bool     stale = false;     // Hub data older than an hour
    float    pct   = -1.f;      // fill, 0..100
    uint8_t  icon  = QuotaIcon::NONE;
    uint16_t color = 0;         // icon, tag fill and capsule colour
    uint16_t vcol  = 0;         // value colour
    char     val[12] = "";
};

struct Cache {
    int    hh = -1, mm = -1, sec = -1;
    char   date[24] = "";       // "dd/mm/yyyy DOW"
    char   temp[12] = "";
    char   hum[12] = "";
    bool   wStale = false;
    int    code = -1;           // WMO code * 2 + night, -1 = no weather
    int    sesW = -1, sesN = -1;
    BarRow bar[2];
};

Cache    s_c;
bool     s_hasAF80 = false;
bool     s_hasAF40 = false;
bool     s_astro   = false;     // the astronaut file is there
uint16_t s_astroFrames = 0;
uint16_t s_astroF = 0;

bool isPctSrc(uint8_t src) {
    return src >= HomeClock::BAR_CLAUDE_5H && src <= HomeClock::BAR_AGY_WEEK;
}

// ── Painting ───────────────────────────────────────────────────────────────

// Temperature (or "--") and the humidity tag; the band is y 0..27, x 0..175.
void paintTop(const char* temp, const char* hum, bool stale) {
    tft.fillRect(0, 0, 176, 28, Theme::BG);
    Display::useFont("Silkscreen-16");
    tft.setTextDatum(TL_DATUM);
    tft.setTextColor(stale ? Theme::MUTED : Theme::AMBER, Theme::BG);
    tft.drawString(temp, 8, 8);
    if (!hum[0]) return;
    const int px = 8 + tft.textWidth(temp) + 10;
    Display::useFont("Silkscreen-12");
    const int pw = tft.textWidth(hum) + 10;
    tft.fillRect(px, 6, pw, 18, Theme::MINT);
    tft.setTextColor(Theme::BG, Theme::MINT);
    tft.drawString(hum, px + 5, 9);
}

// Condition, cut from the end until it fits 166 px.
void paintCond(const char* text) {
    tft.fillRect(0, 28, 176, 24, Theme::BG);
    char c[24];
    snprintf(c, sizeof(c), "%s", text);
    Display::useFont("PixelifySans-22");
    size_t n = strlen(c);
    while (n > 0 && tft.textWidth(c) > 166) n = Text::dropLast(c, n);
    tft.setTextDatum(TL_DATUM);
    tft.setTextColor(Theme::INK, Theme::BG);
    tft.drawString(c, 8, 30);
}

void paintIcon(const WeatherData& w) {
    tft.fillRect(178, 0, 60, 60, Theme::BG);
    if (!w.valid) return;
    if (Dimg::draw("/gm/w.dimg", 178, 0, HomeClock::owmFrame(w.code))) return;
    WeatherIcon::draw(184, 2, w.code, Theme::INK, 3, !w.isDay);
}

void paintClock(int hh, int mm, bool h24) {
    const char* big = s_hasAF80 ? "AF80" : "VT323-86";
    const int cy = s_hasAF80 ? 64 : 56;
    tft.fillRect(0, 52, 176, 80, Theme::BG);

    char hb[4];
    ClockFmt::hourField(hh, h24, hb, sizeof(hb));
    const char* hs = hb;
    while (*hs == ' ') hs++;                 // 12 h pads with a space
    char mb[4];
    snprintf(mb, sizeof(mb), "%02d", mm);

    Display::useFont(big);
    tft.setTextDatum(TL_DATUM);
    int x = 4;
    tft.setTextColor(Theme::INK, Theme::BG);
    tft.drawString(hs, x, cy);
    x += tft.textWidth(hs);
    tft.setTextColor(Theme::INK_DIM, Theme::BG);
    tft.drawString(":", x, cy);
    x += tft.textWidth(":");
    tft.setTextColor(Theme::AMBER, Theme::BG);
    tft.drawString(mb, x, cy);
}

void paintSeconds(int sec) {
    tft.fillRect(176, 92, 64, 38, Theme::BG);
    char b[4];
    snprintf(b, sizeof(b), "%02d", sec);
    Display::useFont(s_hasAF40 ? "AF40" : "VT323-44");
    tft.setTextDatum(TC_DATUM);
    tft.setTextColor(Theme::INK, Theme::BG);
    tft.drawString(b, 206, 94);
}

void paintDate(const char* day, const char* dow) {
    tft.fillRect(0, 132, 240, 24, Theme::BG);
    Display::useFont("PixelifySans-22");
    tft.setTextDatum(TL_DATUM);
    tft.setTextColor(Theme::INK, Theme::BG);
    tft.drawString(day, 8, 132);
    const int x = 8 + tft.textWidth(day) + tft.textWidth(" ");
    tft.setTextColor(Theme::MINT, Theme::BG);
    tft.drawString(dow, x, 132);
}

void paintSession(int working, int waiting) {
    char t[16];
    uint16_t col;
    if (waiting) {
        snprintf(t, sizeof(t), "WAIT %d", waiting);
        col = Theme::AMBER;
    } else if (working) {
        snprintf(t, sizeof(t), "WORK %d", working);
        col = Theme::MINT;
    } else {
        snprintf(t, sizeof(t), "IDLE");
        col = Theme::INK_DIM;
    }
    tft.fillRect(178, 66, 56, 20, col);
    Display::useFont("Silkscreen-12");
    tft.setTextDatum(TC_DATUM);
    tft.setTextColor(Theme::BG, col);
    tft.drawString(t, 206, 70);
}

// Pill bar: a 1-px frame with rounded corners and a fill inside it, as the
// simulator's capsule().
void capsule(int x, int y, int w, int h, float pct, uint16_t color) {
    tft.drawFastHLine(x + 2, y, w - 4, Theme::INK);
    tft.drawFastHLine(x + 2, y + h - 1, w - 4, Theme::INK);
    tft.drawFastVLine(x, y + 2, h - 4, Theme::INK);
    tft.drawFastVLine(x + w - 1, y + 2, h - 4, Theme::INK);
    tft.fillRect(x + 1, y + 1, 1, 1, Theme::INK);
    tft.fillRect(x + w - 2, y + 1, 1, 1, Theme::INK);
    tft.fillRect(x + 1, y + h - 2, 1, 1, Theme::INK);
    tft.fillRect(x + w - 2, y + h - 2, 1, 1, Theme::INK);
    float p = pct < 0.f ? 0.f : (pct > 100.f ? 100.f : pct);
    const int fw = (int)((w - 6) * p / 100.f + 0.5f);
    if (fw > 0) tft.fillRect(x + 3, y + 3, fw, h - 6, color);
}

void paintBar(int i, const BarRow& r) {
    const int y = 176 + i * 26;
    tft.fillRect(0, y, 160, 16, Theme::BG);
    if (r.src == HomeClock::BAR_OFF) return;

    if (r.icon == kIconThermo)    Display::drawGlyph16(kThermo, 6, y + 1, r.color);
    else if (r.icon == kIconDrop) Display::drawGlyph16(kDrop, 6, y + 1, r.color);
    else                          QuotaIcon::draw(6, y + 1, r.icon, r.color, 1);

    const char* tag = HomeClock::barTag(r.src);
    if (tag[0]) {
        Display::useFont("Silkscreen-12");
        tft.setTextDatum(TL_DATUM);
        tft.setTextColor(Theme::MUTED, Theme::BG);
        tft.drawString(tag, 26, y + 3);
    }
    capsule(46, y + 2, 70, 14, r.ok ? r.pct : 0.f, r.color);

    Display::useFont("DMMono-14");
    tft.setTextDatum(TL_DATUM);
    tft.setTextColor(r.vcol, Theme::BG);
    tft.drawString(r.val, 122, y + 1);
}

// ── Data ───────────────────────────────────────────────────────────────────

void sessionCounts(int& working, int& waiting) {
    working = 0;
    waiting = 0;
    const Sessions::List& l = SessionsStore::get();
    if (Sessions::isStale(l, AttentionQueue::now())) return;
    for (int i = 0; i < l.count; i++) {
        if (l.items[i].state == Sessions::S_WORKING)         working++;
        // "Your turn" waits on you too: same count as an approval.
        else if (l.items[i].state == Sessions::S_NEEDS_YOU
              || l.items[i].state == Sessions::S_YOUR_TURN)  waiting++;
    }
}

// One bar's source, value and colours. Missing data is "--" and an empty fill.
void readBar(const ChannelCtx& ctx, uint8_t src, BarRow& r) {
    r = BarRow();
    r.src = src;
    const WeatherData& w = Weather::snapshot();
    switch (src) {
        case HomeClock::BAR_CLAUDE_5H:
        case HomeClock::BAR_CLAUDE_WEEK:
            r.color = Theme::CORAL;
            r.icon  = QuotaIcon::SPARK;
            if (ctx.claude && ctx.claude->valid) {
                const float v = src == HomeClock::BAR_CLAUDE_5H ? ctx.claude->sessionPct
                                                                : ctx.claude->weeklyPct;
                if (v >= 0) { r.ok = true; r.pct = v; }
                r.stale = Api::isStale(ctx.claude->lastOk);
            }
            break;

        case HomeClock::BAR_CODEX_5H:
        case HomeClock::BAR_CODEX_WEEK:
            r.color = Theme::LILAC;
            r.icon  = QuotaIcon::TERM;
            if (ctx.codex && ctx.codex->valid) {
                // The weekly row only counts when it is a real window, not an extra model limit.
                const float v = src == HomeClock::BAR_CODEX_5H ? ctx.codex->primaryPct
                              : ctx.codex->secondaryTag[0] == '\0' ? ctx.codex->secondaryPct
                              : -1.f;
                if (v >= 0) { r.ok = true; r.pct = v; }
                r.stale = Api::isStale(ctx.codex->lastOk);
            }
            break;

        case HomeClock::BAR_AGY_5H:
        case HomeClock::BAR_AGY_WEEK:
            r.color = Attention::agentColor(Attention::AGENT_AGY);
            r.icon  = QuotaIcon::SPARKLE;
            if (ctx.agy && ctx.agy->valid) {
                float v[AgyData::kMax];
                for (int i = 0; i < AgyData::kMax; i++) {
                    v[i] = i < ctx.agy->count
                         ? (src == HomeClock::BAR_AGY_5H ? ctx.agy->fam[i].fiveLeft
                                                         : ctx.agy->fam[i].weekLeft)
                         : -1.f;
                }
                const float m = HomeClock::minLeft(v, AgyData::kMax);
                if (m >= 0) { r.ok = true; r.pct = m; }
                r.stale = Api::isStale(ctx.agy->lastOk);
            }
            break;

        case HomeClock::BAR_TEMP:
            r.color = Theme::AMBER;
            r.icon  = kIconThermo;
            if (w.valid) {
                r.ok  = true;
                r.pct = HomeClock::tempFill(w.tempC);
                snprintf(r.val, sizeof(r.val), "%.0f\xC2\xB0" "%c",
                         Weather::toDisplay(w.tempC, ctx.settings->useFahrenheit),
                         ctx.settings->useFahrenheit ? 'F' : 'C');
            }
            r.stale = Weather::isStale(*ctx.settings);
            break;

        case HomeClock::BAR_HUMIDITY:
            r.color = Theme::SKY;
            r.icon  = kIconDrop;
            if (w.valid && w.humidity >= 0) { r.ok = true; r.pct = (float)w.humidity; }
            r.stale = Weather::isStale(*ctx.settings);
            break;

        default:
            return;   // off: nothing to read
    }

    if (src != HomeClock::BAR_TEMP) {
        if (r.ok) snprintf(r.val, sizeof(r.val), "%d%%", (int)(r.pct + 0.5f));
        else      snprintf(r.val, sizeof(r.val), "--");
    } else if (!r.ok) {
        snprintf(r.val, sizeof(r.val), "--");
    }

    if (!r.ok || r.stale)                       r.vcol = Theme::MUTED;
    else if (isPctSrc(src) && r.pct < 20.f)     r.vcol = Theme::CORAL;
    else                                        r.vcol = Theme::INK;
}

bool sameBar(const BarRow& a, const BarRow& b) {
    return a.src == b.src && a.ok == b.ok && a.stale == b.stale && a.pct == b.pct
        && a.icon == b.icon && a.color == b.color && a.vcol == b.vcol
        && !strcmp(a.val, b.val);
}

// Repaints every band whose value moved since the last call.
void refresh(const ChannelCtx& ctx) {
    const Settings& s = *ctx.settings;
    static const char* kDays[] = {"SUN","MON","TUE","WED","THU","FRI","SAT"};
    time_t now = time(nullptr);
    struct tm t;
    localtime_r(&now, &t);

    if (t.tm_hour != s_c.hh || t.tm_min != s_c.mm) {
        paintClock(t.tm_hour, t.tm_min, s.clock24h);
        s_c.hh = t.tm_hour;
        s_c.mm = t.tm_min;
    }

    char dpart[16], dow[8], key[24];
    snprintf(dpart, sizeof(dpart), "%02d/%02d/%04d", t.tm_mday, t.tm_mon + 1, t.tm_year + 1900);
    snprintf(dow, sizeof(dow), "%s", kDays[t.tm_wday % 7]);
    snprintf(key, sizeof(key), "%s %s", dpart, dow);
    if (strcmp(key, s_c.date) != 0) {
        paintDate(dpart, dow);
        snprintf(s_c.date, sizeof(s_c.date), "%s", key);
    }

    if (t.tm_sec != s_c.sec) {
        paintSeconds(t.tm_sec);
        s_c.sec = t.tm_sec;
    }

    const WeatherData& w = Weather::snapshot();
    char temp[12] = "--";
    char hum[12] = "";
    if (w.valid) snprintf(temp, sizeof(temp), "%.0f\xC2\xB0" "%c",
                          Weather::toDisplay(w.tempC, s.useFahrenheit), s.useFahrenheit ? 'F' : 'C');
    if (w.valid && w.humidity >= 0) snprintf(hum, sizeof(hum), "%d%%", w.humidity);
    const bool wStale = Weather::isStale(s);
    if (strcmp(temp, s_c.temp) || strcmp(hum, s_c.hum) || wStale != s_c.wStale) {
        paintTop(temp, hum, wStale);
        snprintf(s_c.temp, sizeof(s_c.temp), "%s", temp);
        snprintf(s_c.hum, sizeof(s_c.hum), "%s", hum);
        s_c.wStale = wStale;
    }

    const int code = w.valid ? w.code * 2 + (w.isDay ? 0 : 1) : -1;
    if (code != s_c.code) {
        paintIcon(w);
        paintCond(w.valid ? Weather::describe(w.code) : "--");
        s_c.code = code;
    }

    int working = 0, waiting = 0;
    sessionCounts(working, waiting);
    if (working != s_c.sesW || waiting != s_c.sesN) {
        paintSession(working, waiting);
        s_c.sesW = working;
        s_c.sesN = waiting;
    }

    for (int i = 0; i < 2; i++) {
        const uint8_t src = HomeClock::clampBar(i == 0 ? s.homeBar1 : s.homeBar2);
        BarRow r;
        readBar(ctx, src, r);
        if (!sameBar(r, s_c.bar[i])) {
            paintBar(i, r);
            s_c.bar[i] = r;
        }
    }
}

// Next astronaut frame; runs at 5 Hz.
void stepAstro() {
    if (!s_astro) return;
    s_astroF = (uint16_t)((s_astroF + 1) % s_astroFrames);
    Dimg::draw(kAstroPath, 162, 156, s_astroF);
}

}  // namespace

void homeClockDraw(const ChannelCtx& ctx) {
    Display::clear();
    s_c = Cache();

    s_hasAF80 = LittleFS.exists("/fonts/AF80.vlw");
    s_hasAF40 = LittleFS.exists("/fonts/AF40.vlw");
    uint16_t w = 0, h = 0, frames = 0;
    s_astro = Dimg::info(kAstroPath, w, h, frames) && frames > 0;
    s_astroFrames = s_astro ? frames : 0;
    s_astroF = 0;

    refresh(ctx);
    if (s_astro) {
        Dimg::draw(kAstroPath, 162, 156, 0);
    } else {
        const uint8_t kind = Pet::clampKind(ctx.settings->petKind);
        petSpriteAt(kind, Pet::F_IDLE, 172, 162, 2);
    }
}

void homeClockTick(const ChannelCtx& ctx) {
    if (time(nullptr) < 1000000000L) return;
    refresh(ctx);
    stepAstro();
}
