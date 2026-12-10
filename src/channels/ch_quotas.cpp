// Quotas — multi-provider limits summary pushed by desk-hub (Fase 3).
// Layout style mirrors ch_forecast.cpp (rows with side bar and PANEL highlight).

#include "channel.h"
#include "display.h"
#include "theme.h"
#include "config.h"
#include "limits_core.h"
#include "quota_icons.h"
#include <time.h>

// "2H10M" / "45M" / "3D" for the reset countdown; "--" when unknown.
static void fmtReset(time_t reset, time_t now, char* buf, size_t n) {
    if (reset <= 0 || now < 1000000000L) { snprintf(buf, n, "--"); return; }
    long s = (long)(reset - now);
    if (s <= 0)        snprintf(buf, n, "NOW");
    else if (s < 3600) snprintf(buf, n, "%ldM", s / 60);
    else if (s < 86400) snprintf(buf, n, "%ldH%02ldM", s / 3600, (s % 3600) / 60);
    else               snprintf(buf, n, "%ldD", (s + 43200) / 86400);
}

struct QuotaRow {
    char   label[16]  = "";
    float  fiveLeft   = -1.0f;
    time_t fiveReset  = 0;
    float  weekLeft   = -1.0f;
    time_t weekReset  = 0;
    time_t lastOk     = 0;
    uint8_t  icon     = QuotaIcon::NONE;   // 16x16 glyph drawn at 2x on the left
    uint16_t tint     = Theme::MUTED;      // the source's colour (grey when stale)
};

// Returns up to 4 rows for providers with data.
static int collectRows(const ChannelCtx& ctx, QuotaRow rows[4]) {
    int n = 0;
    if (ctx.claude && ctx.claude->valid) {
        QuotaRow& r = rows[n++];
        strncpy(r.label, "CLAUDE", sizeof(r.label) - 1);
        r.icon = QuotaIcon::SPARK;  r.tint = Theme::CORAL;
        r.fiveLeft  = ctx.claude->sessionPct;
        r.fiveReset = ctx.claude->sessionReset;
        r.weekLeft  = ctx.claude->weeklyPct;
        r.weekReset = ctx.claude->weeklyReset;
        r.lastOk    = ctx.claude->lastOk;
    }
    if (ctx.codex && ctx.codex->valid && n < 4) {
        QuotaRow& r = rows[n++];
        strncpy(r.label, "CODEX", sizeof(r.label) - 1);
        r.icon = QuotaIcon::TERM;   r.tint = Theme::SKY;
        r.fiveLeft  = ctx.codex->primaryPct;
        r.fiveReset = ctx.codex->primaryReset;
        r.weekLeft  = ctx.codex->secondaryPct;
        r.weekReset = ctx.codex->secondaryReset;
        r.lastOk    = ctx.codex->lastOk;
    }
    if (ctx.agy && ctx.agy->valid) {
        for (int i = 0; i < ctx.agy->count && n < 4; i++) {
            const AgyFam& f = ctx.agy->fam[i];
            QuotaRow& r = rows[n++];
            if (strncasecmp(f.name, "AGY ", 4) == 0) {
                snprintf(r.label, sizeof(r.label), "%s", f.name);
            } else {
                snprintf(r.label, sizeof(r.label), "AGY %s", f.name);
            }
            bool gem = false;
            for (const char* q = f.name; *q && !gem; q++) gem = strncasecmp(q, "GEMINI", 6) == 0;
            r.icon = gem ? QuotaIcon::SPARKLE : QuotaIcon::BOT;
            r.tint = gem ? Theme::LILAC : Theme::MINT;
            r.fiveLeft  = f.fiveLeft;
            r.fiveReset = f.fiveReset;
            r.weekLeft  = f.weekLeft;
            r.weekReset = f.weekReset;
            r.lastOk    = ctx.agy->lastOk;
        }
    }
    return n;
}

// Find the index of the row with the lowest 5h remaining percentage.
static int findHighlight(const QuotaRow rows[], int count) {
    if (count <= 0) return -1;
    int best = -1;
    float minVal = 999.0f;
    for (int i = 0; i < count; i++) {
        if (rows[i].fiveLeft >= 0.0f && rows[i].fiveLeft < minVal) {
            minVal = rows[i].fiveLeft;
            best = i;
        }
    }
    if (best >= 0) return best;
    // Fallback if no 5h left reported: lowest week left
    for (int i = 0; i < count; i++) {
        if (rows[i].weekLeft >= 0.0f && rows[i].weekLeft < minVal) {
            minVal = rows[i].weekLeft;
            best = i;
        }
    }
    return best >= 0 ? best : 0;
}

bool chQuotasEnabled(const ChannelCtx& ctx) {
    if (!ctx.settings || !ctx.settings->showQuotas) return false;
    return (ctx.claude && ctx.claude->valid)
        || (ctx.codex && ctx.codex->valid)
        || (ctx.agy && ctx.agy->valid);
}

static uint16_t barColor(float pct) {
    if (pct < 0.0f) return Theme::PANEL2;
    if (pct > 50.0f) return Theme::SKY;
    if (pct >= 20.0f) return Theme::AMBER;
    return Theme::CORAL;
}

static constexpr int kTextX = 48;   // label, tags and bars start right of the icon

static void paintRow(int i, const QuotaRow& r, bool isHighlight, time_t now) {
    int rowH = 48;
    int top = 32;
    int y = top + i * rowH;
    bool stale = Limits::isStale(r.lastOk, now);

    // Row background and accent strip
    tft.fillRect(0, y, SCREEN_W, rowH - 4, isHighlight ? Theme::PANEL : Theme::BG);
    tft.fillRect(0, y, 2, rowH - 4, isHighlight ? Theme::CORAL : Theme::LINE);

    // Source icon: 16x16 at 2x, in the source's colour
    QuotaIcon::draw(8, y + 6, r.icon, stale ? Theme::INK_DIM : r.tint, 2);

    // Label (Silkscreen-12)
    Display::useFont("Silkscreen-12");
    tft.setTextDatum(TL_DATUM);
    tft.setTextColor(stale ? Theme::INK_DIM : (isHighlight ? Theme::INK : Theme::INK_DIM),
                     isHighlight ? Theme::PANEL : Theme::BG);
    tft.drawString(r.label, kTextX, y + 3);

    // Reset string / STALE badge (top right)
    Display::useFont("DMMono-11");
    tft.setTextDatum(TR_DATUM);
    if (stale) {
        tft.setTextColor(Theme::INK_DIM, isHighlight ? Theme::PANEL : Theme::BG);
        tft.drawString("STALE", SCREEN_W - 10, y + 4);
    } else {
        char rst[16], cd[12];
        fmtReset(r.fiveReset, now, cd, sizeof(cd));
        snprintf(rst, sizeof(rst), "5H %s", cd);
        tft.setTextColor(Theme::MUTED, isHighlight ? Theme::PANEL : Theme::BG);
        tft.drawString(rst, SCREEN_W - 10, y + 4);
    }

    // 5H Bar
    int barY1 = y + 18;
    Display::useFont("DMMono-11");
    tft.setTextDatum(TL_DATUM);
    tft.setTextColor(Theme::MUTED, isHighlight ? Theme::PANEL : Theme::BG);
    tft.drawString("5H", kTextX, barY1);

    int barX = kTextX + 20, barW = 126, barH = 5;
    uint16_t c1 = stale ? Theme::INK_DIM : barColor(r.fiveLeft);
    Display::pixelBar(barX, barY1 + 3, barW, barH, r.fiveLeft < 0 ? 0 : r.fiveLeft, c1);

    char val1[8];
    if (r.fiveLeft >= 0) snprintf(val1, sizeof(val1), "%.0f%%", r.fiveLeft);
    else                 snprintf(val1, sizeof(val1), "--");
    tft.setTextDatum(TR_DATUM);
    tft.setTextColor(stale ? Theme::INK_DIM : (r.fiveLeft >= 0 ? c1 : Theme::MUTED),
                     isHighlight ? Theme::PANEL : Theme::BG);
    tft.drawString(val1, SCREEN_W - 10, barY1);

    // WK Bar
    int barY2 = y + 31;
    Display::useFont("DMMono-11");
    tft.setTextDatum(TL_DATUM);
    tft.setTextColor(Theme::MUTED, isHighlight ? Theme::PANEL : Theme::BG);
    tft.drawString("WK", kTextX, barY2);

    uint16_t c2 = stale ? Theme::INK_DIM : barColor(r.weekLeft);
    Display::pixelBar(barX, barY2 + 3, barW, barH, r.weekLeft < 0 ? 0 : r.weekLeft, c2);

    char val2[8];
    if (r.weekLeft >= 0) snprintf(val2, sizeof(val2), "%.0f%%", r.weekLeft);
    else                 snprintf(val2, sizeof(val2), "--");
    tft.setTextDatum(TR_DATUM);
    tft.setTextColor(stale ? Theme::INK_DIM : (r.weekLeft >= 0 ? c2 : Theme::MUTED),
                     isHighlight ? Theme::PANEL : Theme::BG);
    tft.drawString(val2, SCREEN_W - 10, barY2);
}

// Tick cache state
static QuotaRow s_cachedRows[4];
static int      s_cachedCount = -1;
static int      s_cachedHighlight = -1;

void chQuotasDraw(const ChannelCtx& ctx) {
    Display::clear();
    Display::statusBar("Quotas", "HUB", Theme::SKY);

    QuotaRow rows[4];
    int count = collectRows(ctx, rows);
    int hl = findHighlight(rows, count);
    time_t now = time(nullptr);

    for (int i = 0; i < count; i++) {
        paintRow(i, rows[i], i == hl, now);
        s_cachedRows[i] = rows[i];
    }
    s_cachedCount = count;
    s_cachedHighlight = hl;
}

void chQuotasTick(const ChannelCtx& ctx) {
    QuotaRow rows[4];
    int count = collectRows(ctx, rows);
    int hl = findHighlight(rows, count);
    time_t now = time(nullptr);

    // Wall-clock minute tick for countdown updates
    struct tm tm; localtime_r(&now, &tm);
    static int s_cdMin = -1;
    bool minTick = (tm.tm_min != s_cdMin);

    if (count != s_cachedCount || hl != s_cachedHighlight) {
        tft.fillRect(0, 32, SCREEN_W, 192, Theme::BG);
        for (int i = 0; i < count; i++) {
            paintRow(i, rows[i], i == hl, now);
            s_cachedRows[i] = rows[i];
        }
        s_cachedCount = count;
        s_cachedHighlight = hl;
    } else {
        for (int i = 0; i < count; i++) {
            bool dirty = (rows[i].fiveLeft != s_cachedRows[i].fiveLeft)
                      || (rows[i].weekLeft != s_cachedRows[i].weekLeft)
                      || (rows[i].fiveReset != s_cachedRows[i].fiveReset)
                      || (Limits::isStale(rows[i].lastOk, now) != Limits::isStale(s_cachedRows[i].lastOk, now))
                      || (minTick && rows[i].fiveReset > 0);
            if (dirty) {
                paintRow(i, rows[i], i == hl, now);
                s_cachedRows[i] = rows[i];
            }
        }
    }
    s_cdMin = tm.tm_min;
}
