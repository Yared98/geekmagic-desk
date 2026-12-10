// Market — the configurable quotes list (POST /api/desk/market, docs/COTACAO.md §3).
// Design: aba "Market" de tools/screen-sim/index.html.
//
//   y 8        MARKET (Silkscreen-12, muted) at x 12; right: 5M AGO (muted) or
//              STALE 1H (amber), DMMono-11
//   y 30..226  one row per asset, a thin LINE between rows
//                3 items: 64 px rows, price VT323-44
//                4-6:     32 px rows, price VT323-32
//              label  Silkscreen-12 INK at x 12, centred vertically
//              price  right-aligned at x 170 ("--" muted without a price)
//              change right-aligned at x 228, DMMono-11: MINT >= +0.05,
//                     CORAL <= -0.05, muted otherwise
//
// Shown with data younger than 12 h. tick() repaints only the rows whose
// text or colour changed, and the header when its text changes (once a minute);
// it never clears the screen.

#include "channel.h"
#include "display.h"
#include "theme.h"
#include "config.h"
#include "layout.h"
#include "market.h"

extern bool mainNightFace();

struct MarketCache {
    bool            drawn = false;
    int             n = -1;
    char            head[16] = "";
    bool            stale = false;
    Market::Item    it[Market::kMax];
};
static MarketCache s_c;

static uint32_t ageNow(const Market::Quotes& q) {
    return Market::ageOf(q, time(nullptr), millis());
}

bool chMarketEnabled(const ChannelCtx& ctx) {
    if (!ctx.settings || !ctx.settings->showMarket || mainNightFace()) return false;
    const Market::Quotes& q = MarketStore::quotes();
    return Market::quotesShow(q, ageNow(q));
}

static bool sameRow(const Market::Item& a, const Market::Item& b) {
    return !strcmp(a.s, b.s) && !strcmp(a.p, b.p) && !strcmp(a.cs, b.cs)
        && Market::changeBand(a.c) == Market::changeBand(b.c);
}

static void paintRow(int i, const Market::Item& r, int n, bool last) {
    const int h = Market::rowH(n);
    const int y0 = Market::kRowsTop + i * h;
    const int yc = y0 + h / 2;
    tft.fillRect(0, y0, SCREEN_W, h, Theme::BG);

    // Tall rows (<= 3 items): label and change on top, the big price below on
    // the left, so a 9-char price never runs into the label.
    const bool big = Market::bigPrice(n);
    const bool hasPrice = r.p[0] != '\0';
    const int band = Market::changeBand(r.c);

    Display::useFont("Silkscreen-12");
    tft.setTextDatum(big ? TL_DATUM : ML_DATUM);
    tft.setTextColor(Theme::INK, Theme::BG);
    tft.drawString(r.s, Market::kLabelX, big ? y0 + 6 : yc);

    Display::useFont(big ? "VT323-44" : "VT323-32");
    tft.setTextDatum(big ? TL_DATUM : MR_DATUM);
    tft.setTextColor(hasPrice ? Theme::INK : Theme::MUTED, Theme::BG);
    tft.drawString(hasPrice ? r.p : "--", big ? Market::kLabelX : Market::kPriceX, big ? y0 + 20 : yc);

    if (hasPrice && r.cs[0]) {
        Display::useFont("DMMono-11");
        tft.setTextDatum(big ? TR_DATUM : MR_DATUM);
        tft.setTextColor(band > 0 ? Theme::MINT : band < 0 ? Theme::CORAL : Theme::MUTED, Theme::BG);
        tft.drawString(r.cs, Market::kChangeX, big ? y0 + 6 : yc);
    }

    if (!last) tft.fillRect(Market::kLabelX, y0 + h - 1, SCREEN_W - 2 * Market::kLabelX, 1, Theme::LINE);
}

// Content area and every row (no Display::clear: safe from tick()).
static void paintBody(const Market::Quotes& q) {
    const int n = q.n;
    tft.fillRect(0, Market::kRowsTop, SCREEN_W, Market::kRowsBottom - Market::kRowsTop, Theme::BG);
    for (int i = 0; i < n; i++) paintRow(i, q.q[i], n, i == n - 1);
    s_c.n = n;
    for (int i = 0; i < n; i++) s_c.it[i] = q.q[i];
}

// Right side of the header only, and only when its text or colour moved.
static void paintHeadIfChanged(const Market::Quotes& q) {
    const uint32_t age = ageNow(q);
    char head[16];
    Market::ageLabel(age, head, sizeof(head));
    const bool st = Market::stale(age);
    if (!strcmp(head, s_c.head) && st == s_c.stale) return;
    snprintf(s_c.head, sizeof(s_c.head), "%s", head);
    s_c.stale = st;
    tft.fillRect(120, 4, SCREEN_W - 120, 18, Theme::BG);
    Display::useFont("DMMono-11");
    tft.setTextDatum(TR_DATUM);
    tft.setTextColor(st ? Theme::AMBER : Theme::MUTED, Theme::BG);
    tft.drawString(s_c.head, Market::kChangeX, 8);
}

void chMarketDraw(const ChannelCtx&) {
    Display::clear();
    const Market::Quotes& q = MarketStore::quotes();
    Display::useFont("Silkscreen-12");
    tft.setTextDatum(TL_DATUM);
    tft.setTextColor(Theme::MUTED, Theme::BG);
    tft.drawString("MARKET", Market::kLabelX, 8);
    s_c = MarketCache();
    s_c.drawn = true;
    paintBody(q);
    s_c.head[0] = '\0';
    paintHeadIfChanged(q);
}

void chMarketTick(const ChannelCtx&) {
    if (!s_c.drawn) return;
    const Market::Quotes& q = MarketStore::quotes();
    if (q.n == 0) return;
    if (q.n != s_c.n) {
        paintBody(q);
    } else {
        for (int i = 0; i < q.n; i++) {
            if (sameRow(q.q[i], s_c.it[i])) continue;
            paintRow(i, q.q[i], q.n, i == q.n - 1);
            s_c.it[i] = q.q[i];
        }
    }
    paintHeadIfChanged(q);
}
