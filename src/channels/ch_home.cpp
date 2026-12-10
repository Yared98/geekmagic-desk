// Home — the dashboard (setting showHome). Three layouts, chosen by homeStyle:
//   0: this file (metrics, sessions, next meeting, one quote).
//   1: the Home with the pet, ch_pet_home.cpp (petHomeDraw/Tick).
//   2: the clock Home, ch_home_clock.cpp (homeClockDraw/Tick).
//
// Layout without the pet (240x240). Fixed bands; an empty band stays empty.
//   y 4..60     HH INK, ':' CORAL, MM AMBER (VT323-64) at x 8
//   y 8         temperature VT323-32 INK, right edge x 232
//   y 64        date DMMono-14 MUTED at x 8; condition DMMono-14 INK_DIM,
//               right edge x 232 (same row, fitted to what the date leaves)
//   y 80        dotted divider
//   y 86/104/122  up to 3 limit rows (CL CORAL, CX LILAC, AG agy colour)
//   y 142       dotted divider
//   y 148       sessions: dot WORKING / dot NEEDS YOU, or NO ACTIVE SESSIONS
//   y 164       next meeting: HH:MM NOW title ... IN 12M
//   y 180       one quote, rotating every 5 s
//   y 196       TODAY, Nh LEFT, and a compact 24 h strip (x 120..232)
//   y 216       footer: routine note (AMBER) > rain hint (SKY) > HOME (MUTED); IP right
//
// Every element has its own cache. draw() and tick() call the same update
// functions: each one paints only when its own text changed. tick() never
// calls Display::clear() or fillScreen (channel.h's PARTIAL REDRAW DISCIPLINE).
// Font switches cost ~50 ms, so nothing switches font unless it paints.

#include "text_core.h"
#include "home_clock_core.h"
#include "channel.h"
#include "display.h"
#include "theme.h"
#include "config.h"
#include "weather.h"
#include "clockfmt.h"
#include "routine.h"
#include "sessions.h"
#include "attention.h"
#include "market.h"
#include "feeds.h"
#include "feed_draw.h"
#include <ESP8266WiFi.h>
#include <time.h>

extern bool mainMeetingMode();
extern void petHomeDraw(const ChannelCtx&);   // ch_pet_home.cpp
extern void petHomeTick(const ChannelCtx&);
extern void homeClockDraw(const ChannelCtx&); // ch_home_clock.cpp
extern void homeClockTick(const ChannelCtx&);

namespace {

constexpr int      kLeft     = 8;
constexpr int      kRight    = 232;
constexpr int      kColX     = 140;           // right column: temp and condition
constexpr int      kClockY   = 4;
constexpr int      kTempY    = 8;
constexpr int      kCondX0   = 104;           // condition starts after the date
constexpr int      kDateY    = 64;
constexpr int      kDivA     = 80;
constexpr int      kLimBandY = 84;
constexpr int      kLimBandH = 56;
constexpr int      kLimTop   = 86;            // rows at 86, 104, 122
constexpr int      kLimPitch = 18;
constexpr int      kLimMax   = 3;
constexpr int      kDivB     = 142;
constexpr int      kSesY     = 148;
constexpr int      kMeetY    = 164;
constexpr int      kMarketY  = 180;
constexpr int      kTodayY   = 196;
constexpr int      kStripX   = 128;
constexpr int      kStripW   = 104;
constexpr int      kStripBase = 208;
constexpr int      kFootY    = 215;
// The body text: DMMono-14 has the same 15 px line box as the 16 px rows.
const char* const  kText     = "DMMono-14";
constexpr uint32_t kRotateMs = 5000UL;
constexpr uint32_t kSoonS    = 15UL * 60UL;  // "IN" turns amber at 15 min

struct HomeCache {
    int      hh = -1, mm = -1;
    char     date[24] = "";
    char     temp[12] = "";
    char     cond[24] = "";
    int      limN = -1;
    char     limTag[kLimMax][3] = {};
    char     limVal[kLimMax][8] = {};
    uint16_t limCol[kLimMax] = {};
    int      sesW = -1, sesN = -1;
    char     meet[120] = "";
    char     mkt[120] = "";
    int      hour = -1;
    char     foot[120] = "";
};
HomeCache s_c;

// Clock geometry, measured once with VT323-64.
bool s_geomReady = false;
int  s_digitW = 0, s_colonX = 0, s_mmX = 0;

void clockGeom() {
    if (s_geomReady) return;
    Display::useFont("VT323-64");
    s_digitW = tft.textWidth("0");
    s_colonX = kLeft + s_digitW * 2;
    s_mmX    = s_colonX + tft.textWidth(":");
    s_geomReady = true;
}

// Truncate with "..." until it fits maxW (the font must already be loaded).
void fitText(char* s, size_t cap, int maxW) {
    if (tft.textWidth(s) <= maxW) return;
    size_t n = strlen(s);
    while (n > 1) {
        n = Text::dropLast(s, n);
        char t[48];
        snprintf_P(t, sizeof(t), PSTR("%s..."), s);
        if (tft.textWidth(t) <= maxW) { snprintf_P(s, cap, PSTR("%s"), t); return; }
    }
}

// ── Clock ──

void paintHH(int hh, bool h24) {
    clockGeom();
    char b[4]; ClockFmt::hourField(hh, h24, b, sizeof(b));
    tft.fillRect(kLeft, kClockY, s_digitW * 2, 56, Theme::BG);
    Display::useFont("VT323-64");
    tft.setTextDatum(TL_DATUM);
    tft.setTextColor(Theme::INK, Theme::BG);
    tft.drawString(b, kLeft, kClockY);
}

void paintMM(int mm) {
    clockGeom();
    char b[4]; snprintf_P(b, sizeof(b), PSTR("%02d"), mm);
    tft.fillRect(s_mmX, kClockY, s_digitW * 2, 56, Theme::BG);
    Display::useFont("VT323-64");
    tft.setTextDatum(TL_DATUM);
    tft.setTextColor(Theme::AMBER, Theme::BG);
    tft.drawString(b, s_mmX, kClockY);
}

void updateClock(bool h24, int hh, int mm) {
    if (hh != s_c.hh) { paintHH(hh, h24); s_c.hh = hh; }
    if (mm != s_c.mm) { paintMM(mm);      s_c.mm = mm; }
}

// ── Date, temperature, condition ──

void updateDate(const struct tm& tm) {
    static const char* kDays[] = {"SUN","MON","TUE","WED","THU","FRI","SAT"};
    static const char* kMons[] = {"JAN","FEB","MAR","APR","MAY","JUN","JUL","AUG","SEP","OCT","NOV","DEC"};
    char buf[24];
    snprintf_P(buf, sizeof(buf), PSTR("%s %s %02d"), kDays[tm.tm_wday % 7], kMons[tm.tm_mon % 12], tm.tm_mday);
    if (!strcmp(buf, s_c.date)) return;
    tft.fillRect(kLeft, kDateY, kCondX0 - kLeft, 15, Theme::BG);
    Display::useFont(kText);
    tft.setTextDatum(TL_DATUM);
    tft.setTextColor(Theme::MUTED, Theme::BG);
    tft.drawString(buf, kLeft, kDateY);
    snprintf_P(s_c.date, sizeof(s_c.date), PSTR("%s"), buf);
}

void updateTemp(const WeatherData* w, bool f) {
    char t[12];
    if (w && w->valid) snprintf_P(t, sizeof(t), PSTR("%.0f\xC2\xB0"), Weather::toDisplay(w->tempC, f));
    else               snprintf_P(t, sizeof(t), PSTR("--\xC2\xB0"));
    if (!strcmp(t, s_c.temp)) return;
    tft.fillRect(kColX, kTempY, kRight - kColX + 1, 34, Theme::BG);
    Display::useFont("VT323-32");
    tft.setTextDatum(TR_DATUM);
    tft.setTextColor(Theme::INK, Theme::BG);
    tft.drawString(t, kRight, kTempY);
    snprintf_P(s_c.temp, sizeof(s_c.temp), PSTR("%s"), t);
}

void updateCond(const WeatherData* w) {
    char c[24] = "--";
    if (w && w->valid) snprintf_P(c, sizeof(c), PSTR("%s"), Weather::describe(w->code));
    if (!strcmp(c, s_c.cond)) return;
    tft.fillRect(kCondX0, kDateY, kRight - kCondX0 + 1, 15, Theme::BG);
    Display::useFont(kText);
    fitText(c, sizeof(c), kRight - kCondX0 + 1);
    tft.setTextDatum(TR_DATUM);
    tft.setTextColor(Theme::INK_DIM, Theme::BG);
    tft.drawString(c, kRight, kDateY);
    snprintf_P(s_c.cond, sizeof(s_c.cond), PSTR("%s"), c);
}

// ── Limits: CL, CX, AG (only the assistants that have a reading) ──

struct Lim {
    const char* tag;
    uint16_t    color;
    float       pct;
};

float agyMinLeft(const ChannelCtx& ctx) {
    if (!ctx.agy || !ctx.agy->valid) return -1.f;
    float best = -1.f;
    for (int i = 0; i < ctx.agy->count; i++) {
        float v = ctx.agy->fam[i].fiveLeft;
        if (v >= 0 && (best < 0 || v < best)) best = v;
    }
    return best;
}

int collectLims(const ChannelCtx& ctx, Lim* out) {
    int n = 0;
    if (ctx.claude && ctx.claude->valid) {
        float cl = Api::claudeHeroPct(*ctx.settings, *ctx.claude);
        if (cl >= 0) out[n++] = { "CL", Theme::CORAL, cl };
    }
    if (ctx.codex && ctx.codex->valid) {
        float cx = Api::codexHeroPct(*ctx.settings, *ctx.codex);
        if (cx >= 0 && n < kLimMax) out[n++] = { "CX", Theme::LILAC, cx };
    }
    float agy = agyMinLeft(ctx);
    if (agy >= 0 && n < kLimMax) out[n++] = { "AG", Attention::agentColor(Attention::AGENT_AGY), agy };
    return n;
}

void paintLimRow(int slot, const Lim& r, const char* val, uint16_t barColor) {
    const int y = kLimTop + slot * kLimPitch;
    tft.fillRect(0, y, SCREEN_W, 16, Theme::BG);
    Display::useFont("Silkscreen-12");
    tft.setTextDatum(TL_DATUM);
    tft.setTextColor(r.color, Theme::BG);
    tft.drawString(r.tag, kLeft, y);
    Display::pixelBar(44, y + 3, 144, 7, r.pct, barColor);
    Display::useFont(kText);
    tft.setTextDatum(TR_DATUM);
    tft.setTextColor(barColor, Theme::BG);
    tft.drawString(val, kRight, y);
}

void updateLimits(const ChannelCtx& ctx) {
    Lim r[kLimMax];
    const int n = collectLims(ctx, r);

    bool sameSet = (n == s_c.limN);
    for (int i = 0; sameSet && i < n; i++) {
        if (strcmp(r[i].tag, s_c.limTag[i])) sameSet = false;
    }

    if (!sameSet) {
        // The set of assistants changed: repaint the whole band.
        tft.fillRect(0, kLimBandY, SCREEN_W, kLimBandH, Theme::BG);
        s_c.limN = n;
        for (int i = 0; i < n; i++) {
            char val[8];
            snprintf_P(val, sizeof(val), PSTR("%.0f%%"), r[i].pct);
            const uint16_t bar = Display::usageColor(r[i].pct);
            paintLimRow(i, r[i], val, bar);
            snprintf_P(s_c.limTag[i], sizeof(s_c.limTag[i]), PSTR("%s"), r[i].tag);
            snprintf_P(s_c.limVal[i], sizeof(s_c.limVal[i]), PSTR("%s"), val);
            s_c.limCol[i] = bar;
        }
        return;
    }

    for (int i = 0; i < n; i++) {
        char val[8];
        snprintf_P(val, sizeof(val), PSTR("%.0f%%"), r[i].pct);
        const uint16_t bar = Display::usageColor(r[i].pct);
        if (!strcmp(val, s_c.limVal[i]) && bar == s_c.limCol[i]) continue;
        paintLimRow(i, r[i], val, bar);
        snprintf_P(s_c.limVal[i], sizeof(s_c.limVal[i]), PSTR("%s"), val);
        s_c.limCol[i] = bar;
    }
}

// ── Sessions: dot WORKING / dot NEEDS YOU, or NO ACTIVE SESSIONS ──

void sesSegment(int& x, uint16_t dot, int count, const char* word) {
    tft.fillRect(x, kSesY + 5, 6, 6, dot);
    char t[24];
    snprintf_P(t, sizeof(t), PSTR("%d %s"), count, word);
    Display::useFont(kText);
    tft.setTextDatum(TL_DATUM);
    tft.setTextColor(Theme::INK, Theme::BG);
    tft.drawString(t, x + 10, kSesY);
    x += 10 + tft.textWidth(t) + 14;
}

void updateSessions() {
    const Sessions::List& l = SessionsStore::get();
    const uint32_t now = AttentionQueue::now();
    int w = 0, n = 0;
    if (!Sessions::isStale(l, now)) {
        for (int i = 0; i < l.count; i++) {
            if (l.items[i].state == Sessions::S_WORKING)         w++;
            // "Your turn" also waits on you: same group as an approval.
            else if (l.items[i].state == Sessions::S_NEEDS_YOU
                  || l.items[i].state == Sessions::S_YOUR_TURN)  n++;
        }
    }
    if (w == s_c.sesW && n == s_c.sesN) return;
    s_c.sesW = w;
    s_c.sesN = n;

    tft.fillRect(0, kSesY - 2, SCREEN_W, 16, Theme::BG);
    if (w == 0 && n == 0) {
        Display::useFont(kText);
        tft.setTextDatum(TL_DATUM);
        tft.setTextColor(Theme::MUTED, Theme::BG);
        tft.drawString("NO ACTIVE SESSIONS", kLeft, kSesY);
        return;
    }
    int x = kLeft;
    if (w) sesSegment(x, Sessions::stateColor(Sessions::S_WORKING),     w, "WORKING");
    if (n) sesSegment(x, Sessions::stateColor(Sessions::S_NEEDS_YOU),   n, "NEEDS YOU");
}

// ── Next meeting (the Agenda feed) ──

void updateMeeting(time_t now) {
    const Feeds::Agenda& a = FeedStore::agenda();
    const bool show = Feeds::agendaShows(a, now);
    bool ongoing = false, soon = false;
    char hm[8] = "", title[Feeds::kTitleCap] = "", in[12] = "";
    if (show) {
        ongoing = Feeds::agendaOngoing(a, now);
        feedHm(a.start, hm, sizeof(hm));
        snprintf_P(title, sizeof(title), PSTR("%s"),
                   mainMeetingMode() ? "MEETING" : (a.title[0] ? a.title : "EVENT"));
        if (!ongoing) {
            const uint32_t s = Feeds::agendaStartsInS(a, now);
            Feeds::fmtDur(s + 59, in, sizeof(in));
            soon = s <= kSoonS;
        }
    }
    char key[120];
    snprintf_P(key, sizeof(key), PSTR("%d|%d|%d|%s|%s|%s"),
               show ? 1 : 0, ongoing ? 1 : 0, soon ? 1 : 0, hm, title, in);
    if (!strcmp(key, s_c.meet)) return;
    snprintf_P(s_c.meet, sizeof(s_c.meet), PSTR("%s"), key);

    tft.fillRect(0, kMeetY - 2, SCREEN_W, 16, Theme::BG);
    if (!show) return;

    Display::useFont(kText);
    tft.setTextDatum(TL_DATUM);
    tft.setTextColor(Theme::INK, Theme::BG);
    tft.drawString(hm, kLeft, kMeetY);
    int x = kLeft + tft.textWidth(hm) + 6;

    if (ongoing) {
        tft.setTextColor(Theme::MINT, Theme::BG);
        tft.drawString("NOW", x, kMeetY);
        x += tft.textWidth("NOW") + 6;
    }

    int maxX = kRight;
    if (!ongoing) {
        char lead[16];
        snprintf_P(lead, sizeof(lead), PSTR("IN %s"), in);
        const int lw = tft.textWidth(lead);
        tft.setTextDatum(TR_DATUM);
        tft.setTextColor(soon ? Theme::AMBER : Theme::MUTED, Theme::BG);
        tft.drawString(lead, kRight, kMeetY);
        maxX = kRight - lw - 8;
    }

    char t[Feeds::kTitleCap];
    snprintf_P(t, sizeof(t), PSTR("%s"), title);
    fitText(t, sizeof(t), maxX - x);
    tft.setTextDatum(TL_DATUM);
    tft.setTextColor(Theme::INK, Theme::BG);
    tft.drawString(t, x, kMeetY);
}

// ── Market: one quote at a time, rotating every 5 s ──

void updateMarket(const ChannelCtx& ctx) {
    const Market::Quotes& q = MarketStore::quotes();
    const bool show = q.n > 0 && Market::quotesShow(q, Market::ageOf(q, time(nullptr), ctx.now_ms));
    char key[120] = "";
    Market::Item it;
    int band = 0;
    if (show) {
        const int idx = (int)((ctx.now_ms / kRotateMs) % q.n);
        it = q.q[idx];
        band = Market::changeBand(it.c);
        snprintf_P(key, sizeof(key), PSTR("%d|%s|%s|%s|%d"), idx, it.s, it.p, it.cs, band);
    }
    if (!strcmp(key, s_c.mkt)) return;
    snprintf_P(s_c.mkt, sizeof(s_c.mkt), PSTR("%s"), key);

    tft.fillRect(0, kMarketY - 2, SCREEN_W, 16, Theme::BG);
    if (!show) return;

    Display::useFont("Silkscreen-12");
    tft.setTextDatum(TL_DATUM);
    tft.setTextColor(Theme::INK, Theme::BG);
    tft.drawString(it.s, kLeft, kMarketY);
    int x = kLeft + tft.textWidth(it.s) + 8;

    const bool hasPrice = it.p[0] != '\0';
    Display::useFont(kText);
    tft.setTextColor(hasPrice ? Theme::INK_DIM : Theme::MUTED, Theme::BG);
    tft.drawString(hasPrice ? it.p : "--", x, kMarketY);
    x += tft.textWidth(hasPrice ? it.p : "--") + 8;

    if (it.cs[0]) {
        tft.setTextColor(band > 0 ? Theme::MINT : band < 0 ? Theme::CORAL : Theme::MUTED, Theme::BG);
        tft.drawString(it.cs, x, kMarketY);
    }
}

// ── TODAY + Nh LEFT + compact 24 h strip ──

void paintToday(int hour) {
    tft.fillRect(0, kTodayY - 2, SCREEN_W, 16, Theme::BG);
    Display::useFont("Silkscreen-12");
    tft.setTextDatum(TL_DATUM);
    tft.setTextColor(Theme::MUTED, Theme::BG);
    tft.drawString("TODAY", kLeft, kTodayY);

    char left[12];
    snprintf_P(left, sizeof(left), PSTR("%dh LEFT"), 23 - hour);
    Display::useFont(kText);
    tft.setTextColor(Theme::INK_DIM, Theme::BG);
    tft.drawString(left, 56, kTodayY);

    tft.drawFastHLine(kStripX, kStripBase, kStripW, Theme::LINE);
    for (int h = 0; h < 24; h++) {
        const int tx = kStripX + (kStripW * h) / 24;
        const uint16_t c = (h == hour) ? Theme::AMBER
                         : (h % 6 == 0) ? Theme::INK_DIM
                                        : Theme::LINE;
        const int th = (h == hour) ? 8 : (h % 6 == 0 ? 3 : 2);
        tft.drawFastVLine(tx, kStripBase - th + 1, th, c);
    }
}

void updateToday(int hour) {
    if (hour == s_c.hour) return;
    s_c.hour = hour;
    paintToday(hour);
}

// ── Footer: routine note > rain hint > HOME, IP on the right ──

void updateFooter(const ChannelCtx& ctx) {
    const char* note = RoutineState::get().note;
    char text[48] = "";
    int kind;                                   // 0 note, 1 rain, 2 HOME
    if (note[0]) {
        kind = 0;
        Routine::copyStr(text, sizeof(text), note);
    } else {
        char rain[32] = "";
        Weather::rainHint(*ctx.settings, rain, sizeof(rain));
        if (rain[0]) { kind = 1; snprintf_P(text, sizeof(text), PSTR("%s"), rain); }
        else         { kind = 2; snprintf_P(text, sizeof(text), PSTR("HOME")); }
    }
    char key[120];
    snprintf_P(key, sizeof(key), PSTR("%d|%s"), kind, text);
    if (!strcmp(key, s_c.foot)) return;
    snprintf_P(s_c.foot, sizeof(s_c.foot), PSTR("%s"), key);

    tft.fillRect(0, kFootY - 2, SCREEN_W, 16, Theme::BG);
    Display::useFont(kText);
    int ipW = 0;
    if (kind == 2) {
        // The IP only on the plain HOME footer: a note or rain hint gets the row.
        const String ip = WiFi.localIP().toString();
        tft.setTextDatum(TR_DATUM);
        tft.setTextColor(Theme::MUTED, Theme::BG);
        tft.drawString(ip.c_str(), kRight, kFootY);
        ipW = tft.textWidth(ip.c_str()) + 12;
    }

    fitText(text, sizeof(text), kRight - ipW - kLeft);
    const uint16_t c = kind == 0 ? Theme::AMBER : kind == 1 ? Theme::SKY : Theme::MUTED;
    tft.setTextDatum(TL_DATUM);
    tft.setTextColor(c, Theme::BG);
    tft.drawString(text, kLeft, kFootY);
}

// Every row, in draw order. Each one paints only when its own text moved.
void updateAll(const ChannelCtx& ctx, time_t now, const struct tm& tmv) {
    const bool h24 = ctx.settings->clock24h;
    const bool f = ctx.settings->useFahrenheit;
    const WeatherData* w = &Weather::snapshot();
    updateClock(h24, tmv.tm_hour, tmv.tm_min);
    updateTemp(w, f);
    updateCond(w);
    updateDate(tmv);
    updateLimits(ctx);
    updateSessions();
    updateMeeting(now);
    updateMarket(ctx);
    updateToday(tmv.tm_hour);
    updateFooter(ctx);
}

}  // namespace

bool chHomeEnabled(const ChannelCtx& ctx) {
    return ctx.settings && ctx.settings->showHome
        && time(nullptr) > 1000000000L;
}

void chHomeDraw(const ChannelCtx& ctx) {
    const uint8_t style = ctx.settings ? HomeClock::clampStyle(ctx.settings->homeStyle) : 0;
    if (style == HomeClock::STYLE_PET)   { petHomeDraw(ctx);   return; }
    if (style == HomeClock::STYLE_CLOCK) { homeClockDraw(ctx); return; }

    Display::clear();
    s_c = HomeCache();
    time_t now = time(nullptr);
    struct tm tmv; localtime_r(&now, &tmv);

    clockGeom();
    Display::useFont("VT323-64");
    tft.setTextDatum(TL_DATUM);
    tft.setTextColor(Theme::CORAL, Theme::BG);
    tft.drawString(":", s_colonX, kClockY);

    Display::dotsDivider(kLeft, kDivA, kRight - kLeft + 1);
    Display::dotsDivider(kLeft, kDivB, kRight - kLeft + 1);
    updateAll(ctx, now, tmv);
}

void chHomeTick(const ChannelCtx& ctx) {
    const uint8_t style = ctx.settings ? HomeClock::clampStyle(ctx.settings->homeStyle) : 0;
    if (style == HomeClock::STYLE_PET)   { petHomeTick(ctx);   return; }
    if (style == HomeClock::STYLE_CLOCK) { homeClockTick(ctx); return; }

    time_t now = time(nullptr);
    if (now < 1000000000L) return;
    struct tm tmv; localtime_r(&now, &tmv);
    updateAll(ctx, now, tmv);
}
