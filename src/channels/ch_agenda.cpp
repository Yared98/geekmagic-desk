// Agenda — next meeting from the Hub's .ics link (POST /api/desk/agenda).
// Design: aba "Agenda" of tools/screen-sim/index.html.
//
//   statusBar  Agenda | NEXT (LILAC) or NOW (CORAL while it runs)
//   y 44       TITLE                 Silkscreen-16, centred (MEETING in meeting mode)
//   y 68       10:00 - 10:30         DMMono-11 muted
//   y 98       IN                    Silkscreen-12 muted (not started yet)
//   y 140      15M / 1H05            VT323-86, AMBER at 5 min or less
//   y 128      NOW                   VT323-86 CORAL (running)
//   y 176      ENDS IN 12M           Silkscreen-12 (running)
//   y 200      ruler of the next 2 h, the meeting as a block
//   y 216      NOW ... +2H           DMMono-11 muted
//
// Shown while the meeting has not ended and starts within 24 h. The device
// works out "in" and "ends in" from start/end each minute; the content is
// repainted only when one of those strings or the ruler moved.

#include "channel.h"
#include "display.h"
#include "theme.h"
#include "config.h"
#include "layout.h"
#include "feeds.h"
#include "feed_draw.h"

extern bool mainNightFace();
extern bool mainMeetingMode();

struct AgCache {
    bool     ongoing = false;
    bool     meet = false;
    char     title[Feeds::kTitleCap] = "";
    char     times[20] = "";
    char     big[12] = "";
    char     ends[24] = "";
    int      x0 = -1, w = -1;
    uint32_t inS = 0;
    bool     soon = false;
};
static AgCache s_c;
static bool    s_drawn = false;

bool chAgendaEnabled(const ChannelCtx& ctx) {
    if (!ctx.settings || !ctx.settings->showAgenda || mainNightFace()) return false;
    return Feeds::agendaShows(FeedStore::agenda(), time(nullptr));
}

static void compute(const Feeds::Agenda& a, time_t now, AgCache& c) {
    c.meet = mainMeetingMode();
    c.ongoing = Feeds::agendaOngoing(a, now);
    snprintf(c.title, sizeof(c.title), "%s", c.meet ? "MEETING" : (a.title[0] ? a.title : "EVENT"));
    feedUpper(c.title);

    char h1[8], h2[8];
    feedHm(a.start, h1, sizeof(h1));
    feedHm(a.end, h2, sizeof(h2));
    snprintf(c.times, sizeof(c.times), "%s - %s", h1, h2);

    const uint32_t startsIn = Feeds::agendaStartsInS(a, now);
    const uint32_t endsIn = Feeds::agendaEndsInS(a, now);
    c.inS = startsIn;
    c.soon = !c.ongoing && startsIn <= 300;
    Feeds::fmtDur(startsIn + 59, c.big, sizeof(c.big));            // rounds up to the minute
    char e[12];
    Feeds::fmtDur(endsIn + 59, e, sizeof(e));
    snprintf(c.ends, sizeof(c.ends), "ENDS IN %s", e);

    // Ruler: the meeting as a block on the next 2 h (remaining part while running).
    int x0, x1;
    if (c.ongoing) {
        x0 = Feeds::kRulerX0;
        x1 = Feeds::rulerX(endsIn);
    } else {
        x0 = Feeds::rulerX(startsIn);
        x1 = Feeds::rulerX(startsIn + (uint32_t)(a.end - a.start));
    }
    int w = x1 - x0;
    if (w < 4) w = 4;
    if (x0 + w > Feeds::kRulerX0 + Feeds::kRulerW) w = Feeds::kRulerX0 + Feeds::kRulerW - x0;
    c.x0 = x0;
    c.w = w;
}

static bool same(const AgCache& a, const AgCache& b) {
    return a.ongoing == b.ongoing && a.meet == b.meet && a.soon == b.soon && a.x0 == b.x0 && a.w == b.w
        && !strcmp(a.title, b.title) && !strcmp(a.times, b.times) && !strcmp(a.big, b.big)
        && !strcmp(a.ends, b.ends);
}

static void paintAll(const AgCache& c) {
    Display::statusBar("Agenda", c.ongoing ? "NOW" : "NEXT", c.ongoing ? Theme::CORAL : Theme::LILAC);
    tft.fillRect(0, Layout::CONTENT_TOP, SCREEN_W, Layout::CONTENT_BOTTOM - Layout::CONTENT_TOP, Theme::BG);

    char title[Feeds::kTitleCap];
    snprintf(title, sizeof(title), "%s", c.title);
    Display::useFont("Silkscreen-16");
    feedFit(title, sizeof(title), 216);
    tft.setTextDatum(TC_DATUM);
    tft.setTextColor(Theme::INK, Theme::BG);
    tft.drawString(title, SCREEN_W / 2, 44);

    Display::useFont("DMMono-11");
    tft.setTextColor(Theme::MUTED, Theme::BG);
    tft.drawString(c.times, SCREEN_W / 2, 68);

    if (c.ongoing) {
        Display::useFont("VT323-86");
        tft.setTextDatum(MC_DATUM);
        tft.setTextColor(Theme::CORAL, Theme::BG);
        tft.drawString("NOW", SCREEN_W / 2, 128);
        Display::useFont("Silkscreen-12");
        tft.setTextColor(Theme::INK_DIM, Theme::BG);
        tft.drawString(c.ends, SCREEN_W / 2, 176);
    } else {
        Display::useFont("Silkscreen-12");
        tft.setTextDatum(MC_DATUM);
        tft.setTextColor(Theme::MUTED, Theme::BG);
        tft.drawString("IN", SCREEN_W / 2, 98);
        Display::useFont("VT323-86");
        tft.setTextColor(c.soon ? Theme::AMBER : Theme::INK, Theme::BG);
        tft.drawString(c.big, SCREEN_W / 2, 140);
    }

    tft.fillRect(Feeds::kRulerX0, 204, Feeds::kRulerW, 4, Theme::PANEL2);
    tft.fillRect(c.x0, 200, c.w, 12, c.ongoing ? Theme::CORAL : Theme::LILAC);
    Display::useFont("DMMono-11");
    tft.setTextDatum(TL_DATUM);
    tft.setTextColor(Theme::MUTED, Theme::BG);
    tft.drawString("NOW", 16, 216);
    tft.setTextDatum(TR_DATUM);
    tft.drawString("+2H", 224, 216);
}

void chAgendaDraw(const ChannelCtx&) {
    Display::clear();
    compute(FeedStore::agenda(), time(nullptr), s_c);
    paintAll(s_c);
    s_drawn = true;
}

void chAgendaTick(const ChannelCtx&) {
    if (!s_drawn) return;
    AgCache c;
    compute(FeedStore::agenda(), time(nullptr), c);
    if (same(c, s_c)) return;
    s_c = c;
    paintAll(c);
}
