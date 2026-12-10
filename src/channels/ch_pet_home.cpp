// Home with the Pet (homeStyle 1) — the Home-style dashboard with the
// selected Pet sprite. chHomeDraw/chHomeTick hand over to petHomeDraw/petHomeTick
// when homeStyle is 1; there is no enabled-predicate (Home's is showHome). Follows
// channel.h's partial-redraw discipline: tick() never calls Display::clear()/fillScreen().
//
//   y=8..52    VT323-44 HH:MM (left)        | y=6..102   Pet 3x (right, 96x96)
//   y=56..68   date "FRI DEC 04"            | y=104      floor shadow
//   y=74..104  temp VT323-32 + icon/cond    |
//   y=110      dots divider
//   y=116..131 CL meter row
//   y=135..150 CX (or AG) meter row
//   y=154      dots divider
//   y=160..188 TODAY + Nh LEFT + 24-hour strip
//   y=200..216 footer (note / rain / PET HOME | IP)

#include <LittleFS.h>
#include <ESP8266WiFi.h>
#include <time.h>
#include "channel.h"
#include "display.h"
#include "theme.h"
#include "config.h"
#include "storage.h"
#include "weather.h"
#include "weather_icons.h"
#include "clockfmt.h"
#include "chrome.h"
#include "routine.h"
#include "pet_core.h"
#include "pet_astro.h"
#include "dimg.h"
#include "home_clock_core.h"

extern uint32_t mainIdleS();

namespace {

constexpr int kSpriteX = 136;
constexpr int kSpriteY = 6;      // + bob
constexpr int kScale   = 3;
constexpr int kSpriteW = Pet::kW * kScale;   // 96
constexpr int kSpriteH = Pet::kH * kScale;   // 96

// Pet sprite cache (one 256-byte 2bpp frame in RAM).
uint8_t s_frame[Pet::kFrameBytes];
int8_t  s_loaded = -1;
int8_t  s_art    = 0;
uint8_t s_kind   = Pet::PET_DEFAULT;
uint8_t s_frames = Pet::kFrames;

// Partial-redraw state cache.
int      s_hh = -1, s_mm = -1, s_dayHour = -1;
float    s_tempC = -999.f;
uint8_t  s_code = 255;
float    s_cl = -2.f, s_sec = -2.f;
bool     s_secIsAgy = false;
int      s_frameIdx = -1;
uint8_t  s_bob = 0xFF;
Pet::Mood s_mood = Pet::P_IDLE;
char     s_lastNote[Routine::kNoteCap] = "";
char     s_lastRain[32] = "";

bool checkArt(uint8_t kind) {
    if (s_kind != kind) { s_kind = kind; s_art = 0; s_loaded = -1; }
    if (s_art != 0) return s_art > 0;
    s_art = -1;
    const char* path = Pet::petPath(kind);
    if (!LittleFS.exists(path)) return false;
    File f = LittleFS.open(path, "r");
    if (!f) return false;
    uint8_t hdr[Pet::kHeaderLen];
    size_t fsz = (size_t)f.size();
    bool ok = f.read(hdr, sizeof(hdr)) == (int)sizeof(hdr)
           && Pet::petHeaderOk(hdr, fsz, Pet::kW, Pet::kH, hdr[6]);
    f.close();
    if (ok) s_frames = hdr[6];
    s_art = ok ? 1 : -1;
    return ok;
}

bool loadFrame(uint8_t kind, int idx) {
    if (s_kind == kind && s_loaded == idx) return true;
    s_loaded = -1;
    File f = LittleFS.open(Pet::petPath(kind), "r");
    if (!f) return false;
    bool ok = f.seek(Pet::kHeaderLen + (size_t)idx * Pet::kFrameBytes)
           && f.read(s_frame, Pet::kFrameBytes) == (int)Pet::kFrameBytes;
    f.close();
    if (ok) s_loaded = (int8_t)idx;
    return ok;
}

// The loaded frame (s_frame) with its top-left corner at (x0, y0), each pixel
// drawn as a scale x scale block.
void paintFrameAt(uint8_t kind, int x0, int y0, int scale) {
    for (int y = 0; y < Pet::kH; y++) {
        int x = 0;
        while (x < Pet::kW) {
            uint8_t idx = Pet::petPixel(s_frame, Pet::kW, x, y);
            int run = 1;
            while (x + run < Pet::kW && Pet::petPixel(s_frame, Pet::kW, x + run, y) == idx) run++;
            uint16_t c = Pet::petColor(kind, idx, Theme::BG, Theme::LILAC, Theme::INK);
            tft.fillRect(x0 + x * scale, y0 + y * scale, run * scale, scale, c);
            x += run;
        }
    }
}

void paintSprite(uint8_t kind, int bob) {
    paintFrameAt(kind, kSpriteX, kSpriteY + bob, kScale);
}

void paintPetBody(uint8_t kind, int frame, int bob) {
    if (kind == Pet::PET_ASTRO) {   // the astronaut: one frame, no bob
        PetAstro::drawIn(kSpriteX, kSpriteY, kSpriteW, kSpriteH, Theme::BG);
        return;
    }
    if (checkArt(kind) && loadFrame(kind, frame)) {
        paintSprite(kind, bob);
    } else {
        tft.fillRect(kSpriteX, kSpriteY, kSpriteW, kSpriteH + 4, Theme::BG);
        Display::useFont("Silkscreen-16");
        tft.setTextDatum(MC_DATUM);
        tft.setTextColor(Theme::INK_DIM, Theme::BG);
        tft.drawString("PET", kSpriteX + kSpriteW / 2, kSpriteY + kSpriteH / 2);
    }
}

void paintClock(int hh, int mm, bool h24) {
    tft.fillRect(8, 8, 124, 44, Theme::BG);
    char hBuf[4], mBuf[4];
    ClockFmt::hourField(hh, h24, hBuf, sizeof(hBuf));
    snprintf_P(mBuf, sizeof(mBuf), PSTR("%02d"), mm);

    Display::useFont("VT323-44");
    int dw = tft.textWidth("0");
    int cw = tft.textWidth(":");
    tft.setTextDatum(TL_DATUM);
    tft.setTextColor(Theme::INK, Theme::BG);
    tft.drawString(hBuf, 8, 8);
    tft.setTextColor(Theme::CORAL, Theme::BG);
    tft.drawString(":", 8 + dw * 2, 8);
    tft.setTextColor(Theme::AMBER, Theme::BG);
    tft.drawString(mBuf, 8 + dw * 2 + cw, 8);
}

void paintDate(const struct tm& tm) {
    static const char* kDays[] = {"SUN","MON","TUE","WED","THU","FRI","SAT"};
    static const char* kMons[] = {"JAN","FEB","MAR","APR","MAY","JUN","JUL","AUG","SEP","OCT","NOV","DEC"};
    tft.fillRect(8, 56, 124, 14, Theme::BG);
    char buf[20];
    snprintf_P(buf, sizeof(buf), PSTR("%s %s %02d"), kDays[tm.tm_wday % 7], kMons[tm.tm_mon % 12], tm.tm_mday);
    Display::useFont("DMMono-11");
    tft.setTextDatum(TL_DATUM);
    tft.setTextColor(Theme::MUTED, Theme::BG);
    tft.drawString(buf, 10, 56);
}

void paintWeather(const WeatherData* w, bool useF) {
    tft.fillRect(8, 72, 126, 34, Theme::BG);
    char tBuf[8];
    if (w && w->valid)
        snprintf_P(tBuf, sizeof(tBuf), PSTR("%.0f\xC2\xB0"), Weather::toDisplay(w->tempC, useF));
    else
        snprintf_P(tBuf, sizeof(tBuf), PSTR("--\xC2\xB0"));

    Display::useFont("VT323-32");
    tft.setTextDatum(TL_DATUM);
    tft.setTextColor(Theme::INK, Theme::BG);
    tft.drawString(tBuf, 10, 74);

    if (w && w->valid) {
        // The 30x30 data-local icon when it is there, else the 2x design icon.
        if (!Dimg::draw("/gm/w30.dimg", 65, 75, HomeClock::owmFrame(w->code))) WeatherIcon::draw(64, 74, w->code, Theme::SKY, 2, !w->isDay);
        Display::useFont("DMMono-11");
        tft.setTextDatum(TL_DATUM);
        tft.setTextColor(Theme::INK_DIM, Theme::BG);
        tft.drawString(Weather::describe(w->code), 90, 82);
    }
}

void paintMeter(int y, const char* tag, uint16_t tagColor, float pct, const char* val) {
    tft.fillRect(0, y, SCREEN_W, 16, Theme::BG);
    Display::useFont("Silkscreen-12");
    tft.setTextDatum(TL_DATUM);
    tft.setTextColor(tagColor, Theme::BG);
    tft.drawString(tag, 10, y);

    float clamped = pct < 0 ? 0 : pct;
    uint16_t barColor = pct < 0 ? Theme::MUTED : Display::usageColor(clamped);
    Display::pixelBar(40, y + 3, 150, 7, clamped, barColor);

    Display::useFont("DMMono-11");
    tft.setTextDatum(TR_DATUM);
    tft.setTextColor(barColor, Theme::BG);
    tft.drawString(val, SCREEN_W - 10, y);
}

float agyMinLeft(const ChannelCtx& ctx) {
    if (!ctx.agy || !ctx.agy->valid) return -1.f;
    float best = -1.f;
    for (int i = 0; i < ctx.agy->count; i++) {
        float v = ctx.agy->fam[i].fiveLeft;
        if (v >= 0 && (best < 0 || v < best)) best = v;
    }
    return best;
}

int minLeftPct(const ChannelCtx& ctx) {
    int best = -1;
    auto consider = [&](float v) {
        if (v < 0) return;
        int p = (int)(v + 0.5f);
        if (best < 0 || p < best) best = p;
    };
    if (ctx.claude && ctx.claude->valid) consider(ctx.claude->sessionPct);
    float agy = agyMinLeft(ctx);
    if (agy >= 0) consider(agy);
    return best;
}

void paintCL(const ChannelCtx& ctx, float pct) {
    if (!ctx.claude || !ctx.claude->valid || pct < 0) {
        tft.fillRect(0, 116, SCREEN_W, 16, Theme::BG);
        return;
    }
    char buf[8];
    snprintf_P(buf, sizeof(buf), PSTR("%.0f%%"), pct);
    paintMeter(116, "CL", Theme::CORAL, pct, buf);
}

void paintSecondMeter(bool useAgy, float pct) {
    if (pct < 0) {
        tft.fillRect(0, 135, SCREEN_W, 16, Theme::BG);
        return;
    }
    char buf[8];
    snprintf_P(buf, sizeof(buf), PSTR("%.0f%%"), pct);
    paintMeter(135, useAgy ? "AG" : "CX", useAgy ? Theme::MINT : Theme::LILAC, pct, buf);
}

void paintHourStrip(int curHour) {
    int stripX = 10, stripY = 186, stripW = SCREEN_W - 20;
    tft.fillRect(stripX, stripY - 10, stripW, 12, Theme::BG);
    tft.drawFastHLine(stripX, stripY, stripW, Theme::LINE);
    for (int h = 0; h < 24; h++) {
        int tx = stripX + (stripW * h) / 24;
        uint16_t c = (h == curHour) ? Theme::CORAL
                   : (h % 6 == 0)   ? Theme::INK_DIM
                                    : Theme::LINE;
        int th = (h == curHour) ? 6 : (h % 6 == 0 ? 3 : 2);
        tft.drawFastVLine(tx, stripY - th, th, c);
    }
    int curX = stripX + (stripW * curHour) / 24;
    tft.fillRect(curX - 1, stripY - 8, 3, 3, Theme::AMBER);

    char leftBuf[12];
    snprintf_P(leftBuf, sizeof(leftBuf), PSTR("%dh LEFT"), 23 - curHour);
    tft.fillRect(SCREEN_W - 80, 158, 76, 14, Theme::BG);
    Display::useFont("DMMono-11");
    tft.setTextDatum(TR_DATUM);
    tft.setTextColor(Theme::INK_DIM, Theme::BG);
    tft.drawString(leftBuf, SCREEN_W - 10, 160);
}

void paintFooter(const ChannelCtx& ctx) {
    const char* note = RoutineState::get().note;
    tft.fillRect(0, 198, SCREEN_W, 18, Theme::BG);
    if (note[0]) {
        Display::useFont("DMMono-11");
        char buf[48];
        Routine::copyStr(buf, sizeof(buf), note);
        tft.setTextDatum(TL_DATUM);
        tft.setTextColor(Theme::AMBER, Theme::BG);
        tft.drawString(buf, 10, 200);
        s_lastRain[0] = '\0';
    } else {
        char rain[32] = "";
        Weather::rainHint(*ctx.settings, rain, sizeof(rain));
        Display::useFont("DMMono-11");
        tft.setTextDatum(TL_DATUM);
        tft.setTextColor(rain[0] ? Theme::SKY : Theme::MUTED, Theme::BG);
        tft.drawString(rain[0] ? rain : "PET HOME", 10, 200);
        snprintf(s_lastRain, sizeof(s_lastRain), "%s", rain);

        tft.setTextDatum(TR_DATUM);
        tft.setTextColor(Theme::MUTED, Theme::BG);
        tft.drawString(WiFi.localIP().toString(), SCREEN_W - 10, 200);
    }
    Routine::copyStr(s_lastNote, sizeof(s_lastNote), note);
}

}  // namespace

// One frame of the pet at (x, y), scale x scale per pixel. Shares the sprite
// cache with the Home with the pet; draws nothing when the art is missing.
// Used by the Home Relógio (ch_home_clock.cpp).
void petSpriteAt(uint8_t kind, int frame, int x, int y, int scale) {
    kind = Pet::drawKind(kind, PetAstro::ready());
    if (kind == Pet::PET_ASTRO) {   // the Home Relógio draws its own astronaut; here, its box
        PetAstro::drawIn(x, y, Pet::kW * scale, Pet::kH * scale, Theme::BG);
        return;
    }
    if (!checkArt(kind) || !loadFrame(kind, frame)) return;
    paintFrameAt(kind, x, y, scale);
}

void petHomeDraw(const ChannelCtx& ctx) {
    Display::clear();
    PetAstro::refresh();
    const uint8_t raw = ctx.settings ? Pet::clampKind(ctx.settings->petKind) : (uint8_t)Pet::PET_DEFAULT;
    const uint8_t kind = Pet::drawKind(raw, PetAstro::ready());
    const bool astro = kind == Pet::PET_ASTRO;
    bool h24 = ctx.settings ? ctx.settings->clock24h : true;
    bool useF = ctx.settings ? ctx.settings->useFahrenheit : false;

    time_t now = time(nullptr);
    struct tm tm; localtime_r(&now, &tm);

    paintClock(tm.tm_hour, tm.tm_min, h24);
    paintDate(tm);
    const WeatherData* w = &Weather::snapshot();
    paintWeather(w, useF);

    // Floor shadow under the pet sprite
    tft.fillRect(kSpriteX + 12, 104, kSpriteW - 24, 3, Theme::PANEL2);

    Pet::Mood mood = astro ? Pet::P_IDLE : Pet::petMood(mainIdleS(), minLeftPct(ctx));
    if (!astro) checkArt(kind);
    int frame = astro ? (int)PetAstro::frame() : Pet::petFrame(mood, ctx.now_ms, s_frames);
    uint8_t bob = astro ? 0 : Pet::petBob(mood, ctx.now_ms);
    paintPetBody(kind, frame, bob);

    Display::dotsDivider(10, 110, SCREEN_W - 20);
    float cl = (ctx.claude && ctx.claude->valid) ? Api::claudeHeroPct(*ctx.settings, *ctx.claude) : -1.f;
    paintCL(ctx, cl);

    float agy = agyMinLeft(ctx);
    bool useAgy = (agy >= 0) && !(ctx.codex && ctx.codex->valid);
    float sec = useAgy ? agy : ((ctx.codex && ctx.codex->valid) ? Api::codexHeroPct(*ctx.settings, *ctx.codex) : -1.f);
    paintSecondMeter(useAgy, sec);

    Display::dotsDivider(10, 154, SCREEN_W - 20);
    Display::useFont("Silkscreen-12");
    tft.setTextDatum(TL_DATUM);
    tft.setTextColor(Theme::INK_DIM, Theme::BG);
    tft.drawString("TODAY", 10, 160);
    paintHourStrip(tm.tm_hour);
    paintFooter(ctx);

    s_hh = tm.tm_hour;
    s_mm = tm.tm_min;
    s_dayHour = tm.tm_hour;
    s_tempC = (w && w->valid) ? w->tempC : -999.f;
    s_code = (w && w->valid) ? w->code : 255;
    s_cl = cl;
    s_sec = sec;
    s_secIsAgy = useAgy;
    s_frameIdx = frame;
    s_bob = bob;
    s_mood = mood;
}

void petHomeTick(const ChannelCtx& ctx) {
    const uint8_t raw = ctx.settings ? Pet::clampKind(ctx.settings->petKind) : (uint8_t)Pet::PET_DEFAULT;
    const uint8_t kind = Pet::drawKind(raw, PetAstro::ready());
    const bool astro = kind == Pet::PET_ASTRO;
    if (astro) PetAstro::advance();
    bool h24 = ctx.settings ? ctx.settings->clock24h : true;
    bool useF = ctx.settings ? ctx.settings->useFahrenheit : false;

    time_t now = time(nullptr);
    struct tm tm; localtime_r(&now, &tm);

    if (tm.tm_hour != s_hh || tm.tm_min != s_mm) {
        paintClock(tm.tm_hour, tm.tm_min, h24);
        if (tm.tm_hour != s_dayHour) {
            paintDate(tm);
            paintHourStrip(tm.tm_hour);
            s_dayHour = tm.tm_hour;
        }
        s_hh = tm.tm_hour;
        s_mm = tm.tm_min;
    }

    const WeatherData* w = &Weather::snapshot();
    float curTemp = (w && w->valid) ? w->tempC : -999.f;
    uint8_t curCode = (w && w->valid) ? w->code : 255;
    if (curTemp != s_tempC || curCode != s_code) {
        paintWeather(w, useF);
        s_tempC = curTemp;
        s_code = curCode;
    }

    Pet::Mood mood = astro ? Pet::P_IDLE : Pet::petMood(mainIdleS(), minLeftPct(ctx));
    if (!astro) checkArt(kind);
    int frame = astro ? (int)PetAstro::frame() : Pet::petFrame(mood, ctx.now_ms, s_frames);
    uint8_t bob = astro ? 0 : Pet::petBob(mood, ctx.now_ms);
    if (kind != s_kind || frame != s_frameIdx || bob != s_bob || mood != s_mood) {
        int oldY = kSpriteY + s_bob;
        int newY = kSpriteY + bob;
        if (bob != s_bob && s_bob != 0xFF) {
            if (newY > oldY)      tft.fillRect(kSpriteX, oldY, kSpriteW, newY - oldY, Theme::BG);
            else if (newY < oldY) tft.fillRect(kSpriteX, newY + kSpriteH, kSpriteW, oldY - newY, Theme::BG);
        }
        paintPetBody(kind, frame, bob);
        s_frameIdx = frame;
        s_bob = bob;
        s_mood = mood;
    }

    float cl = (ctx.claude && ctx.claude->valid) ? Api::claudeHeroPct(*ctx.settings, *ctx.claude) : -1.f;
    if (cl != s_cl) {
        paintCL(ctx, cl);
        s_cl = cl;
    }

    float agy = agyMinLeft(ctx);
    bool useAgy = (agy >= 0) && !(ctx.codex && ctx.codex->valid);
    float sec = useAgy ? agy : ((ctx.codex && ctx.codex->valid) ? Api::codexHeroPct(*ctx.settings, *ctx.codex) : -1.f);
    if (sec != s_sec || useAgy != s_secIsAgy) {
        paintSecondMeter(useAgy, sec);
        s_sec = sec;
        s_secIsAgy = useAgy;
    }

    char rain[32] = "";
    Weather::rainHint(*ctx.settings, rain, sizeof(rain));
    if (strcmp(RoutineState::get().note, s_lastNote) != 0 || strcmp(rain, s_lastRain) != 0) {
        paintFooter(ctx);
    }
}
