// Workers — delegated jobs (agy, agy2, opencode...) read from their logs by the
// Hub (POST /api/desk/workers). Design: aba "Workers" of tools/screen-sim/index.html.
//
//   statusBar  Workers | N RUNNING
//   row i      y = 30 + 49 i (up to 4 rows; more → pages every 5 s)
//              dot (state colour) · name Silkscreen-16 · state word DMMono-11
//              · "acct · 18M" right. Hairline between rows.
//   RUNNING SKY, DONE MINT, FAILED CORAL, STALLED AMBER.
//
// Each row keeps its own cache: tick() repaints only the row whose text moved
// (a running job's time changes once a minute).

#include "channel.h"
#include "display.h"
#include "theme.h"
#include "config.h"
#include "layout.h"
#include "feeds.h"
#include "feed_draw.h"

extern bool mainNightFace();

static constexpr int      kRowTop  = 30;
static constexpr int      kRowStep = 49;
static constexpr int      kRowH    = 45;
static constexpr uint32_t kPageMs  = 5000UL;

struct RowCache {
    bool     used = false;
    bool     line = false;
    uint16_t color = 0;
    char     name[Feeds::kNameCap] = "";
    char     word[12] = "";
    char     right[24] = "";
};

static RowCache s_rows[Feeds::kJobsPerPage];
static char     s_meta[16] = "";
static int      s_page = 0;
static uint32_t s_pageMs = 0;

static uint16_t stateColor(Feeds::JobSt st) {
    switch (st) {
        case Feeds::J_RUNNING: return Theme::SKY;
        case Feeds::J_DONE:    return Theme::MINT;
        case Feeds::J_FAILED:  return Theme::CORAL;
        default:               return Theme::AMBER;   // stalled
    }
}

bool chWorkersEnabled(const ChannelCtx& ctx) {
    if (!ctx.settings || !ctx.settings->showWorkers || mainNightFace()) return false;
    time_t now = time(nullptr);
    const Feeds::Workers& w = FeedStore::workers();
    return Feeds::workersShows(w, Feeds::ageS(w.at, now, w.recvMs, millis()));
}

static void clearRow(int slot) {
    if (!s_rows[slot].used) return;
    tft.fillRect(0, kRowTop + slot * kRowStep, SCREEN_W, Layout::CONTENT_BOTTOM - (kRowTop + slot * kRowStep), Theme::BG);
    s_rows[slot] = RowCache();
}

static void paintRow(int slot, const Feeds::Job& job, uint32_t elapsed, bool hasLine) {
    RowCache n;
    n.used = true;
    n.line = hasLine;
    n.color = stateColor(job.st);
    snprintf_P(n.name, sizeof(n.name), PSTR("%s"), job.name);
    snprintf_P(n.word, sizeof(n.word), PSTR("%s"), Feeds::jobWord(job.st));
    char dur[12];
    Feeds::fmtDur(elapsed, dur, sizeof(dur));
    if (job.acct[0]) snprintf_P(n.right, sizeof(n.right), PSTR("%s \xC2\xB7 %s"), job.acct, dur);
    else             snprintf_P(n.right, sizeof(n.right), PSTR("%s"), dur);

    RowCache& c = s_rows[slot];
    if (c.used && c.line == n.line && c.color == n.color && !strcmp(c.name, n.name)
        && !strcmp(c.word, n.word) && !strcmp(c.right, n.right)) {
        return;
    }

    int y = kRowTop + slot * kRowStep;
    int h = Layout::CONTENT_BOTTOM - y < kRowH ? Layout::CONTENT_BOTTOM - y : kRowH;
    tft.fillRect(0, y, SCREEN_W, h, Theme::BG);
    tft.fillRect(12, y + 8, 6, 6, n.color);

    char name[Feeds::kNameCap];
    snprintf(name, sizeof(name), "%s", n.name);
    Display::useFont("Silkscreen-16");
    feedFit(name, sizeof(name), 202);
    tft.setTextDatum(TL_DATUM);
    tft.setTextColor(Theme::INK, Theme::BG);
    tft.drawString(name, 26, y + 4);

    Display::useFont("DMMono-11");
    tft.setTextColor(n.color, Theme::BG);
    tft.drawString(n.word, 26, y + 24);
    tft.setTextDatum(TR_DATUM);
    tft.setTextColor(Theme::MUTED, Theme::BG);
    tft.drawString(n.right, 228, y + 24);

    if (hasLine) tft.drawFastHLine(12, y + 44, 216, Theme::LINE);
    c = n;
}

static void paintRows(const Feeds::Workers& w, time_t now) {
    const int pages = Feeds::pageCount(w.n, Feeds::kJobsPerPage);
    if (s_page >= pages) s_page = 0;
    const int start = s_page * Feeds::kJobsPerPage;
    int shown = w.n - start;
    if (shown > Feeds::kJobsPerPage) shown = Feeds::kJobsPerPage;
    if (shown < 0) shown = 0;
    const uint32_t age = Feeds::ageS(w.at, now, w.recvMs, millis());

    for (int i = 0; i < Feeds::kJobsPerPage; i++) {
        if (i < shown) {
            const Feeds::Job& j = w.jobs[start + i];
            paintRow(i, j, Feeds::jobElapsedS(j, age), i + 1 < shown);
        } else {
            clearRow(i);
        }
    }
}

static void setMeta(int running) {
    char meta[16];
    snprintf_P(meta, sizeof(meta), PSTR("%d RUNNING"), running);
    if (!strcmp(meta, s_meta)) return;
    snprintf(s_meta, sizeof(s_meta), "%s", meta);
    Display::statusMeta(s_meta, Theme::SKY);
}

void chWorkersDraw(const ChannelCtx& ctx) {
    Display::clear();
    const Feeds::Workers& w = FeedStore::workers();
    for (int i = 0; i < Feeds::kJobsPerPage; i++) s_rows[i] = RowCache();
    s_page = 0;
    s_pageMs = ctx.now_ms;
    char meta[16];
    snprintf_P(meta, sizeof(meta), PSTR("%d RUNNING"), Feeds::runningCount(w));
    snprintf(s_meta, sizeof(s_meta), "%s", meta);
    Display::statusBar("Workers", s_meta, Theme::SKY);
    paintRows(w, time(nullptr));
}

void chWorkersTick(const ChannelCtx& ctx) {
    const Feeds::Workers& w = FeedStore::workers();
    if (!w.n) return;
    const int pages = Feeds::pageCount(w.n, Feeds::kJobsPerPage);
    if (pages > 1 && ctx.now_ms - s_pageMs >= kPageMs) {
        s_page = (s_page + 1) % pages;
        s_pageMs = ctx.now_ms;
    } else if (pages <= 1) {
        s_page = 0;
    }
    setMeta(Feeds::runningCount(w));
    paintRows(w, time(nullptr));
}
