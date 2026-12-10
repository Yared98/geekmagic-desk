// PC — CPU, memory and GPU of the computer, sent by the Hub every 15 s
// (POST /api/desk/pc). Design: aba "PC" of tools/screen-sim/index.html.
//
//   statusBar  PC | GPU 42C          (temperature only when the GPU reports it)
//   y 34       CPU                   Silkscreen-12 muted
//   y 84       28%                   VT323-86, centred
//   y 134      MEM   29.8/63G        Silkscreen-12 label, DMMono-11 right
//              pixelBar at y+16 (9 segments, colour by load)
//   y 164      GPU   41%             only when the GPU is reported
//   y 194      VRAM  2.4/12G         only when the GPU is reported
//
// Hidden when the data is older than 60 s (PC off or Hub down). tick() repaints
// only the number or bar that changed.

#include "channel.h"
#include "display.h"
#include "theme.h"
#include "config.h"
#include "layout.h"
#include "feeds.h"

extern bool mainNightFace();

static constexpr int kRowY[3] = {134, 164, 194};

struct PcCache {
    bool valid = false;
    int  cpu = -1;
    int  memPct = -1, gpuPct = -1, vramPct = -1;
    char memTxt[16] = "", gpuTxt[8] = "", vramTxt[16] = "";
    bool gpu = false;
    char meta[12] = "";
};
static PcCache s_c;

static uint16_t colorFor(int pct) {
    return pct >= 85 ? Theme::CORAL : pct >= 60 ? Theme::AMBER : Theme::MINT;
}

bool chPcEnabled(const ChannelCtx& ctx) {
    if (!ctx.settings || !ctx.settings->showPc || mainNightFace()) return false;
    time_t now = time(nullptr);
    const Feeds::Pc& p = FeedStore::pc();
    return Feeds::pcShows(p, Feeds::ageS(p.at, now, p.recvMs, millis()));
}

// What the screen shows, computed from the stored reading.
static void values(const Feeds::Pc& p, PcCache& v) {
    v.valid = p.valid;
    v.cpu = p.cpu;
    v.gpu = p.gpu;
    v.memPct = Feeds::pctOf(p.memUsed, p.memTotal);
    char a[12], b[12];
    Feeds::fmtGb(p.memUsed, a, sizeof(a));
    snprintf_P(v.memTxt, sizeof(v.memTxt), PSTR("%s/%luG"), a, (unsigned long)(p.memTotal + 0.5f));
    v.gpuPct = p.gpu ? p.gpuUtil : -1;
    snprintf_P(v.gpuTxt, sizeof(v.gpuTxt), PSTR("%d%%"), p.gpuUtil);
    v.vramPct = p.gpu ? Feeds::pctOf(p.vramUsed, p.vramTotal) : -1;
    Feeds::fmtGb(p.vramUsed, b, sizeof(b));
    snprintf_P(v.vramTxt, sizeof(v.vramTxt), PSTR("%s/%luG"), b, (unsigned long)(p.vramTotal + 0.5f));
    if (!p.gpu)           v.meta[0] = '\0';
    else if (p.gpuTemp >= 0) snprintf_P(v.meta, sizeof(v.meta), PSTR("GPU %d\xC2\xB0""C"), p.gpuTemp);
    else                  snprintf_P(v.meta, sizeof(v.meta), PSTR("GPU"));
}

static void paintCpu(int cpu) {
    tft.fillRect(0, 50, SCREEN_W, 72, Theme::BG);
    char buf[8];
    snprintf_P(buf, sizeof(buf), PSTR("%d%%"), cpu);
    Display::useFont("VT323-86");
    tft.setTextDatum(MC_DATUM);
    tft.setTextColor(Theme::INK, Theme::BG);
    tft.drawString(buf, SCREEN_W / 2, 84);
}

static void paintRow(int y, const char* label, int pct, const char* val) {
    tft.fillRect(0, y - 2, SCREEN_W, 26, Theme::BG);
    Display::useFont("Silkscreen-12");
    tft.setTextDatum(TL_DATUM);
    tft.setTextColor(Theme::INK_DIM, Theme::BG);
    tft.drawString(label, 16, y);
    Display::useFont("DMMono-11");
    tft.setTextDatum(TR_DATUM);
    tft.setTextColor(Theme::INK, Theme::BG);
    tft.drawString(val, 224, y);
    Display::pixelBar(16, y + 16, 208, 6, pct < 0 ? 0 : pct, colorFor(pct < 0 ? 0 : pct));
}

// Repaints every element whose value differs from the cache.
static void paintChanged(const PcCache& v, bool force) {
    if (force || v.cpu != s_c.cpu) paintCpu(v.cpu);
    int row = 0;
    if (force || v.memPct != s_c.memPct || strcmp(v.memTxt, s_c.memTxt))
        paintRow(kRowY[row], "MEM", v.memPct, v.memTxt);
    row++;
    if (v.gpu) {
        if (force || v.gpuPct != s_c.gpuPct || !s_c.gpu)
            paintRow(kRowY[row], "GPU", v.gpuPct, v.gpuTxt);
        row++;
        if (force || v.vramPct != s_c.vramPct || strcmp(v.vramTxt, s_c.vramTxt) || !s_c.gpu)
            paintRow(kRowY[row], "VRAM", v.vramPct, v.vramTxt);
    } else if (s_c.gpu) {
        tft.fillRect(0, kRowY[1] - 2, SCREEN_W, 58, Theme::BG);   // GPU and VRAM rows gone
    }
    s_c = v;
}

static void paintMeta(const char* meta) {
    if (!strcmp(meta, s_c.meta)) return;
    snprintf(s_c.meta, sizeof(s_c.meta), "%s", meta);
    Display::statusMeta(s_c.meta, Theme::MINT);
}

void chPcDraw(const ChannelCtx&) {
    Display::clear();
    PcCache v;
    values(FeedStore::pc(), v);
    Display::statusBar("PC", v.meta, Theme::MINT);
    Display::useFont("Silkscreen-12");
    tft.setTextDatum(TC_DATUM);
    tft.setTextColor(Theme::MUTED, Theme::BG);
    tft.drawString("CPU", SCREEN_W / 2, 34);
    s_c = PcCache();
    paintChanged(v, true);
}

void chPcTick(const ChannelCtx&) {
    PcCache v;
    values(FeedStore::pc(), v);
    paintMeta(v.meta);
    paintChanged(v, false);
}
