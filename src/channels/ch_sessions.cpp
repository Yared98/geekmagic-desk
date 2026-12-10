// Sessions — active coding-agent sessions pushed by desk-hub (/api/desk/state).
//
//        SESSIONS · 4          Silkscreen-12 muted (or "SESSIONS · 8 · 1/2")
//   ■ project     claude · 2m  6×6 state square, DMMono-11 ink + muted right
//   (up to 6 rows × 28 px from y=40; > 6 pages every 5 s; hidden when empty,
//    stale >= 5 min, or on the night face)

#include "text_core.h"
#include "channel.h"
#include "display.h"
#include "theme.h"
#include "config.h"
#include "layout.h"
#include "sessions.h"
#include "attention.h"
#include "timeutil.h"

extern bool mainNightFace();
extern bool mainMeetingMode();   // meeting mode: no project names on screen

static constexpr int      kPerPage = 6;
static constexpr int      kRowTop  = 40;
static constexpr int      kRowH    = 28;
static constexpr uint32_t kPageMs  = 5000UL;

struct RowCache {
    bool     used = false;
    bool     line = false;
    uint16_t dot  = 0;
    char     proj[16]  = "";
    char     right[24] = "";
};

static char     s_hdr[28] = "";
static RowCache s_rows[kPerPage];
static uint32_t s_rev    = 0;
static uint32_t s_min    = 0xFFFFFFFF;
static uint32_t s_pageMs = 0;
static int      s_page   = 0;
static bool     s_meet   = false;

bool chSessionsEnabled(const ChannelCtx&) {
    return !mainNightFace() && SessionsStore::visible();
}

static void fitText(char* s, size_t cap, int maxW) {
    if (tft.textWidth(s) <= maxW) return;
    size_t n = strlen(s);
    while (n > 1) {
        n = Text::dropLast(s, n);
        char t[32];
        snprintf_P(t, sizeof(t), PSTR("%s..."), s);
        if (tft.textWidth(t) <= maxW) {
            snprintf_P(s, cap, PSTR("%s"), t);
            return;
        }
    }
}

static void paintHeader(const char* hdr) {
    if (!strcmp(hdr, s_hdr)) return;
    tft.fillRect(0, 6, SCREEN_W, 20, Theme::BG);
    Display::useFont("Silkscreen-12");
    tft.setTextDatum(TC_DATUM);
    tft.setTextColor(Theme::MUTED, Theme::BG);
    tft.drawString(hdr, SCREEN_W / 2, 10);
    snprintf_P(s_hdr, sizeof(s_hdr), PSTR("%s"), hdr);
}

static void paintRow(int slot, const Sessions::Item& it, uint32_t ageS, bool hasLine) {
    char age[8];
    TimeUtil::shortDuration((long)ageS, age, sizeof(age));
    for (char* p = age; *p; p++) if (*p >= 'A' && *p <= 'Z') *p += 32;

    char right[24];
    snprintf_P(right, sizeof(right), PSTR("%s \xC2\xB7 %s"),
               Attention::agentName(it.agent), age);

    char proj[16];
    snprintf_P(proj, sizeof(proj), PSTR("%s"), (!mainMeetingMode() && it.project[0]) ? it.project : "-");
    uint16_t dot = Sessions::stateColor(it.state);

    RowCache& c = s_rows[slot];
    if (c.used && c.line == hasLine && c.dot == dot &&
        !strcmp(c.proj, proj) && !strcmp(c.right, right)) {
        return;
    }

    int y = kRowTop + slot * kRowH;
    tft.fillRect(0, y, SCREEN_W, kRowH, Theme::BG);
    tft.fillRect(14, y + 8, 6, 6, dot);

    Display::useFont("DMMono-11");
    int rw = tft.textWidth(right);
    tft.setTextDatum(TR_DATUM);
    tft.setTextColor(Theme::MUTED, Theme::BG);
    tft.drawString(right, SCREEN_W - 14, y + 4);

    char fitProj[20];
    snprintf_P(fitProj, sizeof(fitProj), PSTR("%s"), proj);
    int maxW = (SCREEN_W - 14) - rw - 8 - 28;
    if (maxW < 24) maxW = 24;
    fitText(fitProj, sizeof(fitProj), maxW);
    tft.setTextDatum(TL_DATUM);
    tft.setTextColor(Theme::INK, Theme::BG);
    tft.drawString(fitProj, 28, y + 4);

    if (hasLine) tft.drawFastHLine(14, y + 24, SCREEN_W - 28, Theme::LINE);

    c.used = true;
    c.line = hasLine;
    c.dot  = dot;
    snprintf_P(c.proj,  sizeof(c.proj),  PSTR("%s"), proj);
    snprintf_P(c.right, sizeof(c.right), PSTR("%s"), right);
}

static void clearRow(int slot) {
    if (!s_rows[slot].used) return;
    tft.fillRect(0, kRowTop + slot * kRowH, SCREEN_W, kRowH, Theme::BG);
    s_rows[slot] = RowCache();
}

static void paintSessions(uint32_t nowMs) {
    const Sessions::List& l = SessionsStore::get();
    uint32_t now = AttentionQueue::now();
    int n = l.count;
    int pages = n > 0 ? (n + kPerPage - 1) / kPerPage : 1;
    if (s_page >= pages) { s_page = 0; s_pageMs = nowMs; }

    char hdr[28];
    if (pages > 1) {
        snprintf_P(hdr, sizeof(hdr), PSTR("SESSIONS \xC2\xB7 %d \xC2\xB7 %d/%d"),
                   n, s_page + 1, pages);
    } else {
        snprintf_P(hdr, sizeof(hdr), PSTR("SESSIONS \xC2\xB7 %d"), n);
    }
    paintHeader(hdr);

    int start = s_page * kPerPage;
    int shown = n - start;
    if (shown < 0) shown = 0;
    if (shown > kPerPage) shown = kPerPage;

    for (int i = 0; i < kPerPage; i++) {
        if (i < shown) {
            const Sessions::Item& it = l.items[start + i];
            paintRow(i, it, Sessions::itemAgeS(l, it, now), i + 1 < shown);
        } else {
            clearRow(i);
        }
    }

    s_rev = SessionsStore::revision();
    s_min = now / 60;
    s_meet = mainMeetingMode();
}

void chSessionsDraw(const ChannelCtx& ctx) {
    Display::clear();
    s_hdr[0] = '\0';
    for (int i = 0; i < kPerPage; i++) s_rows[i] = RowCache();
    s_page   = 0;
    s_pageMs = ctx.now_ms;
    paintSessions(ctx.now_ms);
}

void chSessionsTick(const ChannelCtx& ctx) {
    const Sessions::List& l = SessionsStore::get();
    if (!l.count) return;
    uint32_t now = AttentionQueue::now();
    int pages = (l.count + kPerPage - 1) / kPerPage;
    bool pageTurn = false;
    if (pages > 1 && ctx.now_ms - s_pageMs >= kPageMs) {
        s_page = (s_page + 1) % pages;
        s_pageMs = ctx.now_ms;
        pageTurn = true;
    } else if (pages <= 1 && s_page != 0) {
        s_page = 0;
        pageTurn = true;
    }
    if (!pageTurn && SessionsStore::revision() == s_rev && now / 60 == s_min
        && mainMeetingMode() == s_meet) return;
    paintSessions(ctx.now_ms);
}
