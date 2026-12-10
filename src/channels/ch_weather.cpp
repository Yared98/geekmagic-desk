// Weather — design-true from WeatherNowScreen.
//
//   y=0..22    StatusBar [Weather | CITY]
//   y=32..118  big VT323-86 temp °  +  conditions PixelifySans-14
//   y=32..96   right stack: feels/hum/wind DMMono-11
//   y=128..220 3 mini day-card pills (today + 2)
//
// With the data-local files (/fonts/AF80.vlw, /gm/w.dimg, /gm/th.dimg) and a
// displayed temperature >= 0, the top block is the "gm" branch: AF80 digits, the 60x60 icon, the 30x30 thermometer and drop with
// feels and humidity, wind and UV at the bottom right. Without them, this is the
// design above. The branch is decided in chWeatherDraw; tick() calls it again
// when the branch flips (temperature crossing zero); a new code repaints regions.

#include <LittleFS.h>
#include "channel.h"
#include "display.h"
#include "theme.h"
#include "config.h"
#include "weather.h"
#include "weather_icons.h"
#include "clockfmt.h"
#include "dimg.h"
#include "home_clock_core.h"
#include <time.h>
#include <math.h>

static const WeatherData& s_w = Weather::snapshot();

// tick cache
static float   s_tickTemp = -999.f;
static uint8_t s_tickCode = 255;
static bool    s_tickDay  = true;
static int     s_tickHum  = -2;
static float   s_tickWind = -1.f;
static float   s_tickFeels = -999.f;
static float   s_tickUv   = -2.f;
static float   s_dayTmin[3] = {-999.f, -999.f, -999.f};
static float   s_dayTmax[3] = {-999.f, -999.f, -999.f};
static uint8_t s_dayCode[3] = {255, 255, 255};
static char    s_meta[16] = "";
static bool    s_gm      = false;   // the gm branch is on screen
static bool    s_gmFiles = false;   // AF80 and the icons for this code exist (draw only)

bool chWeatherEnabled(const ChannelCtx& ctx) {
    return ctx.settings && ctx.settings->showWeather && Weather::configured(*ctx.settings);
}

// Status-bar meta: STALE badge, else the next sun event ("SET 17:48").
static uint16_t metaFor(const Settings& s, char* buf, size_t n) {
    if (Weather::isStale(s)) {
        char d[8]; TimeUtil::shortDuration((long)(time(nullptr) - s_w.lastOk), d, sizeof(d));
        snprintf_P(buf, n, PSTR("STALE %s"), d);
        return Theme::AMBER;
    }
    time_t now = time(nullptr);
    const WeatherDay& today = s_w.forecast[0];
    const char* tag; time_t at;
    if (today.sunrise && now < today.sunrise)    { tag = "RISE"; at = today.sunrise; }
    else if (today.sunset && now < today.sunset) { tag = "SET";  at = today.sunset; }
    else                                         { tag = "RISE"; at = s_w.forecast[1].sunrise; }
    if (!at) { snprintf_P(buf, n, PSTR("OUT")); return Theme::MUTED; }
    char hm[10]; ClockFmt::hm(at, s.clock24h, hm, sizeof(hm));
    snprintf_P(buf, n, PSTR("%s %s"), tag, hm);
    return Theme::MUTED;
}

static void paintRightStack(bool f) {
    Display::useFont("DMMono-11");
    tft.setTextDatum(TR_DATUM);
    tft.setTextColor(Theme::MUTED, Theme::BG);
    char line[24];
    int ry = 36;
    if (s_w.feelsC > -900.0f) {
        snprintf_P(line, sizeof(line), PSTR("feels %.0f°"), Weather::toDisplay(s_w.feelsC, f));
        tft.drawString(line, SCREEN_W - 12, ry); ry += 18;
    }
    if (s_w.humidity >= 0) {
        snprintf_P(line, sizeof(line), PSTR("hum %d%%"), s_w.humidity);
        tft.drawString(line, SCREEN_W - 12, ry); ry += 18;
    }
    if (s_w.windKmh >= 0) {
        snprintf_P(line, sizeof(line), PSTR("wind %.0fkm"), s_w.windKmh);
        tft.drawString(line, SCREEN_W - 12, ry); ry += 18;
    }
    if (s_w.forecast[0].uvMax >= 0) {
        float uv = s_w.forecast[0].uvMax;
        tft.setTextColor(uv >= 8 ? Theme::CORAL : uv >= 6 ? Theme::AMBER : Theme::MUTED, Theme::BG);
        snprintf_P(line, sizeof(line), PSTR("uv %.0f"), uv);
        tft.drawString(line, SCREEN_W - 12, ry);
    }
}

static void miniDay(int x, int y, int w, const WeatherDay& d, const char* label, bool fahrenheit) {
    tft.fillRect(x, y, w, 64, Theme::PANEL);
    tft.drawRect(x, y, w, 64, Theme::LINE);

    Display::useFont("Silkscreen-12");
    tft.setTextDatum(MC_DATUM);
    tft.setTextColor(Theme::MUTED, Theme::PANEL);
    tft.drawString(label, x + w/2, y + 10);

    if (d.tmax > -900.0f && d.tmin > -900.0f) {
        Display::useFont("VT323-32");
        float mx = Weather::toDisplay(d.tmax, fahrenheit);
        float mn = Weather::toDisplay(d.tmin, fahrenheit);
        char buf[16];
        snprintf_P(buf, sizeof(buf), PSTR("%.0f/%.0f"), mx, mn);
        tft.setTextColor(Theme::INK, Theme::PANEL);
        tft.drawString(buf, x + w/2, y + 30);
    }

    Display::useFont("DMMono-11");
    tft.setTextColor(Theme::MUTED, Theme::PANEL);
    tft.drawString(Weather::describe(d.code), x + w/2, y + 52);
}


// Displayed temperature rounded to a whole degree (the AF80 digits).
static int roundedTemp(bool f) {
    return (int)floorf(Weather::toDisplay(s_w.tempC, f) + 0.5f);
}

// Checks the files of the gm branch for this weather code. Runs from draw() only.
static bool gmFilesOk(uint8_t code) {
    if (!LittleFS.exists("/fonts/AF80.vlw")) return false;
    uint16_t w = 0, h = 0, n = 0;
    return Dimg::info("/gm/w.dimg", w, h, n) && n > HomeClock::owmFrame(code)
        && Dimg::info("/gm/th.dimg", w, h, n) && n >= 2;
}

// Temperature in AF80 (MUTED when stale), the degree sign and the 60x60 icon:
// the block x 10..161, y 32..97.
static void paintGmTop(bool f, bool stale) {
    char tb[8];
    snprintf(tb, sizeof(tb), "%d", roundedTemp(f));
    tft.fillRect(10, 32, 152, 66, Theme::BG);
    Display::useFont("AF80");
    tft.setTextDatum(TL_DATUM);
    tft.setTextColor(stale ? Theme::MUTED : Theme::INK, Theme::BG);
    tft.drawString(tb, 12, 38);
    const int tw = tft.textWidth(tb);
    Display::useFont("VT323-32");
    tft.setTextColor(Theme::SKY, Theme::BG);
    tft.drawString("\xC2\xB0", 12 + tw + 2, 42);

    int ix = 12 + tw + 22;
    if (ix < 100) ix = 100;
    if (ix + 60 > 162) return;
    Dimg::draw("/gm/w.dimg", ix, 36, HomeClock::owmFrame(s_w.code));
}

// Right column of the gm branch: thermometer and drop (30x30) with the feels and
// humidity values; wind and UV at the bottom right. Clears x 164..239, y 30..129.
static void paintGmRight(bool f) {
    tft.fillRect(164, 30, 76, 100, Theme::BG);
    Dimg::draw("/gm/th.dimg", 166, 32, 0);   // termômetro
    Dimg::draw("/gm/th.dimg", 166, 66, 1);   // gota

    char line[24];
    tft.setTextDatum(TL_DATUM);
    if (s_w.feelsC > -900.0f) {
        snprintf(line, sizeof(line), "%.0f\xC2\xB0", Weather::toDisplay(s_w.feelsC, f));
        Display::useFont("DMMono-14");
        tft.setTextColor(Theme::INK, Theme::BG);
        tft.drawString(line, 200, 33);
        Display::useFont("DMMono-11");
        tft.setTextColor(Theme::MUTED, Theme::BG);
        tft.drawString("feels", 200, 50);
    }
    if (s_w.humidity >= 0) {
        snprintf(line, sizeof(line), "%d%%", s_w.humidity);
        Display::useFont("DMMono-14");
        tft.setTextColor(Theme::INK, Theme::BG);
        tft.drawString(line, 200, 67);
        Display::useFont("DMMono-11");
        tft.setTextColor(Theme::MUTED, Theme::BG);
        tft.drawString("hum", 200, 84);
    }

    Display::useFont("DMMono-11");
    tft.setTextDatum(TR_DATUM);
    if (s_w.windKmh >= 0) {
        snprintf(line, sizeof(line), "wind %.0fkm", s_w.windKmh);
        tft.setTextColor(Theme::MUTED, Theme::BG);
        tft.drawString(line, 228, 100);
    }
    if (s_w.forecast[0].uvMax >= 0) {
        float uv = s_w.forecast[0].uvMax;
        tft.setTextColor(uv >= 8 ? Theme::CORAL : uv >= 6 ? Theme::AMBER : Theme::MUTED, Theme::BG);
        snprintf(line, sizeof(line), "uv %.0f", uv);
        tft.drawString(line, 228, 116);
    }
}

static void paintTemp(bool f, bool stale) {
    char tBuf[8];
    snprintf_P(tBuf, sizeof(tBuf), PSTR("%.0f"), Weather::toDisplay(s_w.tempC, f));
    tft.fillRect(10, 32, 120, 82, Theme::BG);
    Display::useFont("VT323-86");
    tft.setTextDatum(TL_DATUM);
    tft.setTextColor(stale ? Theme::MUTED : Theme::INK, Theme::BG);
    tft.drawString(tBuf, 12, 32);
    int tW = tft.textWidth(tBuf);
    Display::useFont("VT323-32");
    tft.setTextColor(Theme::SKY, Theme::BG);
    tft.drawString("°", 12 + tW + 2, 42);
}

// Condition line: with the icon in the design, plain text (x 12) in the gm branch.
static void paintCondition(bool gm) {
    tft.fillRect(10, 116, 160, 18, Theme::BG);
    if (gm) {
        Display::useFont("PixelifySans-14");
        tft.setTextDatum(TL_DATUM);
        tft.setTextColor(Theme::INK_DIM, Theme::BG);
        tft.drawString(Weather::describe(s_w.code), 12, 116);
        return;
    }
    WeatherIcon::draw(12, 117, s_w.code, Theme::SKY, 1, !s_w.isDay);
    Display::useFont("PixelifySans-14");
    tft.setTextDatum(TL_DATUM);
    tft.setTextColor(Theme::INK_DIM, Theme::BG);
    tft.drawString(Weather::describe(s_w.code), 32, 118);
}

void chWeatherDraw(const ChannelCtx& ctx) {
    Display::clear();
    uint16_t mc = metaFor(*ctx.settings, s_meta, sizeof(s_meta));
    Display::statusBar("Weather", s_meta, Theme::SKY, mc);

    if (!s_w.valid) {
        Display::useFont("Silkscreen-16");
        tft.setTextDatum(MC_DATUM);
        tft.setTextColor(Theme::MUTED, Theme::BG);
        tft.drawString(s_w.err[0] ? s_w.err : "fetching...", SCREEN_W/2, 110);
        return;
    }

    bool f = ctx.settings && ctx.settings->useFahrenheit;
    bool stale = Weather::isStale(*ctx.settings);
    s_gmFiles = gmFilesOk(s_w.code);
    s_gm = s_gmFiles && roundedTemp(f) >= 0;
    if (s_gm) {
        paintGmTop(f, stale);
        paintGmRight(f);
        paintCondition(true);
    } else {
        paintTemp(f, stale);
        paintCondition(false);
        paintRightStack(f);
    }

    Display::dotsDivider(12, 140, SCREEN_W - 24);

    // 3 mini day cards
    const int gap = 4;
    int cw = (SCREEN_W - 24 - gap * 2) / 3;
    int y  = 150;
    const char* labels[3] = { "TODAY", "+1", "+2" };
    for (int i = 0; i < 3; i++) {
        miniDay(12 + i * (cw + gap), y, cw, s_w.forecast[i], labels[i], f);
        s_dayTmin[i] = s_w.forecast[i].tmin;
        s_dayTmax[i] = s_w.forecast[i].tmax;
        s_dayCode[i] = s_w.forecast[i].code;
    }

    // Seed cache for tick()
    s_tickTemp  = stale ? -998.f : s_w.tempC;    // stale ↔ live repaints the temp
    s_tickFeels = s_w.feelsC;
    s_tickHum   = s_w.humidity;
    s_tickWind  = s_w.windKmh;
    s_tickUv    = s_w.forecast[0].uvMax;
    s_tickCode  = s_w.code;
    s_tickDay   = s_w.isDay;
}

void chWeatherTick(const ChannelCtx& ctx) {
    if (!s_w.valid) return;
    bool f = ctx.settings && ctx.settings->useFahrenheit;

    // Meta (sun event / stale badge) moves at most once a minute.
    static int s_metaMin = -1;
    time_t now = time(nullptr);
    if (now / 60 != s_metaMin) {
        s_metaMin = now / 60;
        char m[16]; uint16_t mc = metaFor(*ctx.settings, m, sizeof(m));
        if (strcmp(m, s_meta) != 0) {
            Display::statusMeta(m, Theme::SKY, mc);
            strncpy(s_meta, m, sizeof(s_meta) - 1);
        }
    }

    // The layout flips (temperature crossing zero): the only case that redraws
    // the whole screen from tick(). Rare by nature, never 5 Hz.
    const bool gmNow = s_gmFiles && roundedTemp(f) >= 0;
    if (gmNow != s_gm) {
        chWeatherDraw(ctx);
        return;
    }

    bool stale = Weather::isStale(*ctx.settings);
    float tempKey = stale ? -998.f : s_w.tempC;
    const bool codeMoved = s_w.code != s_tickCode || s_w.isDay != s_tickDay;
    // In the gm branch the icon sits in the temperature block: a new code repaints it.
    if (fabsf(tempKey - s_tickTemp) > 0.4f || (s_gm && codeMoved)) {
        if (s_gm) paintGmTop(f, stale);
        else      paintTemp(f, stale);
        s_tickTemp = tempKey;
    }
    if (codeMoved) {
        paintCondition(s_gm);
        s_tickCode = s_w.code;
        s_tickDay  = s_w.isDay;
    }

    // Right stack — repaint whole block if any value changed (cheap, small)
    if (fabsf(s_w.feelsC - s_tickFeels) > 0.4f || s_w.humidity != s_tickHum
        || fabsf(s_w.windKmh - s_tickWind) > 0.4f
        || fabsf(s_w.forecast[0].uvMax - s_tickUv) > 0.4f) {
        if (s_gm) {
            paintGmRight(f);
        } else {
            tft.fillRect(SCREEN_W - 100, 32, 92, 78, Theme::BG);
            paintRightStack(f);
        }
        s_tickFeels = s_w.feelsC;
        s_tickHum   = s_w.humidity;
        s_tickWind  = s_w.windKmh;
        s_tickUv    = s_w.forecast[0].uvMax;
    }

    // Forecast cards — repaint any day whose data changed
    const int gap = 4;
    int cw = (SCREEN_W - 24 - gap * 2) / 3;
    const char* labels[3] = { "TODAY", "+1", "+2" };
    for (int i = 0; i < 3; i++) {
        if (s_w.forecast[i].tmin != s_dayTmin[i] ||
            s_w.forecast[i].tmax != s_dayTmax[i] ||
            s_w.forecast[i].code != s_dayCode[i]) {
            miniDay(12 + i * (cw + gap), 150, cw, s_w.forecast[i], labels[i], f);
            s_dayTmin[i] = s_w.forecast[i].tmin;
            s_dayTmax[i] = s_w.forecast[i].tmax;
            s_dayCode[i] = s_w.forecast[i].code;
        }
    }
}
