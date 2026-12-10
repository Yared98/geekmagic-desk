// Today — tokens spent today per agent, from the Hub (POST /api/desk/spend).
// Design: aba "Gasto do dia" of tools/screen-sim/index.html.
//
//   statusBar  Today | TOKENS            (STALE in amber after 2 h)
//   y 70       VT323-86 fresh total      (MC, centred)
//   y 112      NEW TOKENS · N SESSIONS   DMMono-11 muted
//   y 128      stacked bar, one segment per source in the agent colour
//   y 148+     one row per source: dot, LABEL, fresh tokens right
//   y 214      CACHE READ 49M            DMMono-11 muted
//
// Hidden on the night face, when the data is not today's, or 12 h old.

#include "channel.h"
#include "display.h"
#include "theme.h"
#include "config.h"
#include "layout.h"
#include "feeds.h"
#include "feed_draw.h"


extern bool mainNightFace();

static uint32_t s_sig = 0;       // content of the data on screen (see spendSig)
static bool     s_stale = false;

// Cheap content signature: the Hub resends the same reading every 5 min, and
// that must not repaint (and blink) the screen.
static uint32_t spendSig(const Feeds::Spend& s) {
    uint32_t h = 2166136261UL;
    auto mix = [&h](uint32_t v) { h = (h ^ v) * 16777619UL; };
    mix(s.n);
    for (int i = 0; i < s.n; i++) {
        mix(s.src[i].agent); mix(s.src[i].fresh); mix(s.src[i].cacheR); mix(s.src[i].sessions);
    }
    return h;
}

static uint32_t spendAge(const Feeds::Spend& s, time_t now) {
    return Feeds::ageS(s.at, now, s.recvMs, millis());
}

bool chSpendEnabled(const ChannelCtx& ctx) {
    if (!ctx.settings || !ctx.settings->showSpend || mainNightFace()) return false;
    time_t now = time(nullptr);
    char today[12];
    feedYmd(now, today, sizeof(today));
    const Feeds::Spend& s = FeedStore::spend();
    return Feeds::spendShows(s, today, spendAge(s, now));
}

static void paintAll(const Feeds::Spend& s, bool stale) {
    Display::statusBar("Today", stale ? "STALE" : "TOKENS", Theme::CORAL,
                       stale ? Theme::AMBER : Theme::MUTED);
    tft.fillRect(0, Layout::CONTENT_TOP, SCREEN_W, Layout::CONTENT_BOTTOM - Layout::CONTENT_TOP, Theme::BG);

    const uint32_t fresh = s.fresh();
    char buf[24];

    Display::useFont("VT323-86");
    tft.setTextDatum(MC_DATUM);
    tft.setTextColor(Theme::INK, Theme::BG);
    Feeds::fmtTokens(fresh, buf, sizeof(buf));
    tft.drawString(buf, SCREEN_W / 2, 70);

    char sub[40];
    snprintf_P(sub, sizeof(sub), PSTR("NEW TOKENS \xC2\xB7 %lu SESSIONS"), (unsigned long)s.sessions());
    Display::useFont("DMMono-11");
    tft.setTextColor(Theme::MUTED, Theme::BG);
    tft.drawString(sub, SCREEN_W / 2, 112);

    // Stacked bar: each source's share of the fresh total.
    tft.fillRect(16, 128, 208, 8, Theme::PANEL);
    int x = 16;
    for (int i = 0; i < s.n && fresh > 0; i++) {
        int w = (int)((uint64_t)s.src[i].fresh * 208 / fresh);
        if (w > 0) tft.fillRect(x, 128, w, 8, Attention::agentInfo(s.src[i].agent).color);
        x += w;
    }

    for (int i = 0; i < s.n; i++) {
        const Feeds::SpendSrc& src = s.src[i];
        const Attention::AgentInfo& ai = Attention::agentInfo(src.agent);
        int y = 148 + i * 22;
        tft.fillRect(16, y + 3, 6, 6, ai.color);
        Display::useFont("Silkscreen-12");
        tft.setTextDatum(TL_DATUM);
        tft.setTextColor(Theme::INK_DIM, Theme::BG);
        tft.drawString(ai.label[0] ? ai.label : "OTHER", 30, y);
        Feeds::fmtTokens(src.fresh, buf, sizeof(buf));
        Display::useFont("DMMono-11");
        tft.setTextDatum(TR_DATUM);
        tft.setTextColor(Theme::INK, Theme::BG);
        tft.drawString(buf, SCREEN_W - 16, y + 2);
    }

    Feeds::fmtTokens(s.cacheR(), buf, sizeof(buf));
    char cache[32];
    snprintf_P(cache, sizeof(cache), PSTR("CACHE READ %s"), buf);
    Display::useFont("DMMono-11");
    tft.setTextDatum(MC_DATUM);
    tft.setTextColor(Theme::MUTED, Theme::BG);
    tft.drawString(cache, SCREEN_W / 2, 214);
}

void chSpendDraw(const ChannelCtx&) {
    Display::clear();
    const Feeds::Spend& s = FeedStore::spend();
    s_stale = Feeds::spendStale(spendAge(s, time(nullptr)));
    s_sig = spendSig(s);
    paintAll(s, s_stale);
}

// Repaints only when the numbers changed or the data crossed the 2 h STALE line.
void chSpendTick(const ChannelCtx&) {
    const Feeds::Spend& s = FeedStore::spend();
    bool stale = Feeds::spendStale(spendAge(s, time(nullptr)));
    uint32_t sig = spendSig(s);
    if (sig == s_sig && stale == s_stale) return;
    s_sig = sig;
    s_stale = stale;
    paintAll(s, stale);
}
