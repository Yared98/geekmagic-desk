// Pet — an idle companion (fase 6, docs/FASE6-PET.md). Shown after five
// minutes without agent activity, never on the night face. Design: aba "Pet"
// of tools/screen-sim/index.html (bloco scr-pet).
//
//   y 12..108  sprite 32x32 drawn at 3x, breathing 2 px (pet_core.h)
//   y 118      shadow on the floor
//   y 136..214 plaquinha: hour in VT323-44, one row with CLAUDE and AGY
//              quotas (% remaining in the 5 h window; CORAL below 20%)
//
// The sprite is read one frame at a time from /pet/pet.bin (LittleFS) into a
// static 256-byte buffer, reloaded only when the frame changes. Nothing is
// allocated per frame. A missing or bad file shows the plaquinha and "PET".

#include <LittleFS.h>
#include <time.h>
#include "channel.h"
#include "display.h"
#include "storage.h"
#include "theme.h"
#include "config.h"
#include "pet_core.h"
#include "pet_astro.h"
#include "home_clock_core.h"

extern bool     mainNightFace();
extern uint32_t mainIdleS();

namespace {

constexpr int kSpriteX = 72;
constexpr int kSpriteY = 12;     // + bob
constexpr int kScale   = 3;
constexpr int kSpriteW = Pet::kW * kScale;   // 96
constexpr int kSpriteH = Pet::kH * kScale;   // 96

// Frame cache: one 2-bit frame in RAM, plus the file's validity.
uint8_t  s_frame[Pet::kFrameBytes];
int8_t   s_loaded = -1;      // frame index in s_frame, -1 = none
int8_t   s_art    = 0;       // 0 = not checked, 1 = valid file, -1 = missing or bad
uint8_t  s_kind   = Pet::PET_DEFAULT;
uint8_t  s_frames = Pet::kFrames;
bool     s_af40   = false;   // the plaquinha hour uses AF40 (set in draw)

// What is on screen, to repaint only what changed.
struct PetState {
    int      frame = -1;
    uint8_t  bob   = 0xFF;
    Pet::Mood mood = Pet::P_IDLE;
    int      minute = -1;
    char     quota[24] = "";
    bool     zShown = false;
};
PetState s_st;

// Reads the header once and checks the file size; the file is small enough
// that opening it per frame change is cheap.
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

// Loads frame `idx` into s_frame. Returns false if the file cannot be read.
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

// Lowest 5 h remaining % across Claude and the AGY families; -1 without data.
int minLeftPct(const ChannelCtx& ctx) {
    int best = -1;
    auto consider = [&](float v) {
        if (v < 0) return;
        int p = (int)(v + 0.5f);
        if (best < 0 || p < best) best = p;
    };
    if (ctx.claude && ctx.claude->valid) consider(ctx.claude->sessionPct);
    if (ctx.agy && ctx.agy->valid) {
        for (int i = 0; i < ctx.agy->count; i++) consider(ctx.agy->fam[i].fiveLeft);
    }
    return best;
}

// "CLAUDE 47%  AGY 12%" in the quota row; "--" without data.
void quotaText(const ChannelCtx& ctx, char* out, size_t n) {
    int claude = -1, agy = -1;
    if (ctx.claude && ctx.claude->valid && ctx.claude->sessionPct >= 0)
        claude = (int)(ctx.claude->sessionPct + 0.5f);
    if (ctx.agy && ctx.agy->valid) {
        for (int i = 0; i < ctx.agy->count; i++) {
            float v = ctx.agy->fam[i].fiveLeft;
            if (v >= 0) {
                int p = (int)(v + 0.5f);
                if (agy < 0 || p < agy) agy = p;
            }
        }
    }
    char a[8], b[8];
    if (claude >= 0) snprintf_P(a, sizeof(a), PSTR("%d%%"), claude); else snprintf_P(a, sizeof(a), PSTR("--"));
    if (agy >= 0)    snprintf_P(b, sizeof(b), PSTR("%d%%"), agy);    else snprintf_P(b, sizeof(b), PSTR("--"));
    snprintf_P(out, n, PSTR("%s|%s"), a, b);   // parsed again by paintQuota
}

// Repaints the clock band (inside the plaquinha, below its top rule).
void paintClock(time_t now) {
    tft.fillRect(40, 140, 160, 46, Theme::PANEL);
    char buf[8] = "--:--";
    if (now > 1000000000L) {
        struct tm tm; localtime_r(&now, &tm);
        snprintf_P(buf, sizeof(buf), PSTR("%02d:%02d"), tm.tm_hour, tm.tm_min);
    }
    Display::useFont(s_af40 && HomeClock::afGlyphsOnly(buf) ? "AF40" : "VT323-44");
    tft.setTextDatum(MC_DATUM);
    tft.setTextColor(Theme::INK, Theme::PANEL);
    tft.drawString(buf, 120, 164);
}

// One quota entry: a dot, its name and its value (CORAL below 20%).
void paintQuotaItem(int x, uint16_t dotColor, const char* name, const char* val) {
    tft.fillCircle(x + 3, 192, 3, dotColor);
    Display::useFont("DMMono-11");
    tft.setTextDatum(TL_DATUM);
    tft.setTextColor(Theme::MUTED, Theme::PANEL);
    tft.drawString(name, x + 10, 189);
    bool low = val[0] >= '0' && val[0] <= '9' && atoi(val) < Pet::kTiredPct;
    tft.setTextDatum(TR_DATUM);
    tft.setTextColor(low ? Theme::CORAL : (val[0] == '-' ? Theme::MUTED : Theme::INK), Theme::PANEL);
    tft.drawString(val, x + 70, 189);
}

void paintQuota(const char* text) {
    tft.fillRect(40, 184, 160, 16, Theme::PANEL);
    char a[8] = "--", b[8] = "--";
    const char* bar = strchr(text, '|');
    if (bar) {
        size_t na = (size_t)(bar - text);
        if (na < sizeof(a)) { memcpy(a, text, na); a[na] = '\0'; }
        snprintf(b, sizeof(b), "%s", bar + 1);
    }
    paintQuotaItem(44, Theme::CORAL, "CLAUDE", a);
    paintQuotaItem(128, Theme::MINT, "AGY", b);
}

// Plaquinha frame: panel, top rule, the two vertical dividers, the quota row.
void paintPlaque(uint8_t kind) {
    tft.fillRect(30, 136, 180, 78, Theme::PANEL);
    tft.fillRect(30, 136, 180, 2, Pet::petColor(kind, 2, Theme::BG, Theme::LILAC, Theme::INK));
    tft.drawFastVLine(60, 214, 6, Theme::LINE);
    tft.drawFastVLine(180, 214, 6, Theme::LINE);
}

// Shadow on the floor, under the sprite.
void paintShadow() {
    tft.fillRect(84, 118, 72, 4, Theme::PANEL2);
    tft.fillRect(92, 122, 56, 2, Theme::PANEL);
}

// Draws the frame at 3x, merging equal pixels into runs. Index 0 paints the
// background, so the whole sprite rectangle gets repainted.
void paintSprite(uint8_t kind, int bob) {
    int y0 = kSpriteY + bob;
    for (int y = 0; y < Pet::kH; y++) {
        int x = 0;
        while (x < Pet::kW) {
            uint8_t idx = Pet::petPixel(s_frame, Pet::kW, x, y);
            int run = 1;
            while (x + run < Pet::kW && Pet::petPixel(s_frame, Pet::kW, x + run, y) == idx) run++;
            uint16_t c = Pet::petColor(kind, idx, Theme::BG, Theme::LILAC, Theme::INK);
            tft.fillRect(kSpriteX + x * kScale, y0 + y * kScale, run * kScale, kScale, c);
            x += run;
        }
    }
}

// The astronaut: one frame of /gm/astro.dimg centred in the sprite area, no bob.
void paintAstro() {
    PetAstro::drawIn(kSpriteX, kSpriteY, kSpriteW, kSpriteH, Theme::BG);
}

// Sprite area, or the fallback text when the file is missing or invalid.
void paintBody(uint8_t kind, int frame, int bob) {
    if (kind == Pet::PET_ASTRO) { paintAstro(); return; }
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

// "z" and "Z" over the head while asleep, as in the simulator.
void paintZ(bool on) {
    if (on) {
        Display::useFont("Silkscreen-12");
        tft.setTextDatum(TL_DATUM);
        tft.setTextColor(Theme::MUTED, Theme::BG);
        tft.drawString("z", 172, 34);
        Display::useFont("Silkscreen-16");
        tft.setTextColor(Theme::INK_DIM, Theme::BG);
        tft.drawString("Z", 182, 18);
    } else {
        tft.fillRect(168, 10, 72, 34, Theme::BG);
    }
    s_st.zShown = on;
}

}  // namespace

bool chPetEnabled(const ChannelCtx& ctx) {
    if (!ctx.settings || !ctx.settings->showPet) return false;
    return Pet::petShows(true, mainNightFace(), mainIdleS());
}

void chPetDraw(const ChannelCtx& ctx) {
    Display::clear();
    PetAstro::refresh();
    s_af40 = LittleFS.exists("/fonts/AF40.vlw");
    const uint8_t raw = ctx.settings ? Pet::clampKind(ctx.settings->petKind) : (uint8_t)Pet::PET_DEFAULT;
    const uint8_t kind = Pet::drawKind(raw, PetAstro::ready());
    const bool astro = kind == Pet::PET_ASTRO;
    uint32_t ms = ctx.now_ms;
    // The astronaut has no mood and no bob: one frame per tick.
    Pet::Mood mood = astro ? Pet::P_IDLE : Pet::petMood(mainIdleS(), minLeftPct(ctx));
    if (!astro) checkArt(kind);
    int frame = astro ? (int)PetAstro::frame() : Pet::petFrame(mood, ms, s_frames);
    uint8_t bob = astro ? 0 : Pet::petBob(mood, ms);

    paintShadow();
    paintBody(kind, frame, bob);
    paintPlaque(kind);
    time_t now = time(nullptr);
    paintClock(now);
    char q[24];
    quotaText(ctx, q, sizeof(q));
    paintQuota(q);
    paintZ(mood == Pet::P_SLEEP);

    s_st.frame = frame;
    s_st.bob = bob;
    s_st.mood = mood;
    struct tm tm; localtime_r(&now, &tm);
    s_st.minute = tm.tm_min;
    snprintf(s_st.quota, sizeof(s_st.quota), "%s", q);
}

void chPetTick(const ChannelCtx& ctx) {
    const uint8_t raw = ctx.settings ? Pet::clampKind(ctx.settings->petKind) : (uint8_t)Pet::PET_DEFAULT;
    const uint8_t kind = Pet::drawKind(raw, PetAstro::ready());
    const bool astro = kind == Pet::PET_ASTRO;
    uint32_t ms = ctx.now_ms;
    if (astro) PetAstro::advance();
    Pet::Mood mood = astro ? Pet::P_IDLE : Pet::petMood(mainIdleS(), minLeftPct(ctx));
    if (!astro) checkArt(kind);
    int frame = astro ? (int)PetAstro::frame() : Pet::petFrame(mood, ms, s_frames);
    uint8_t bob = astro ? 0 : Pet::petBob(mood, ms);

    // The sprite moves by 2 px when the bob changes: erase the band the old
    // position uncovered, then repaint the sprite at its new place.
    if (kind != s_kind || frame != s_st.frame || bob != s_st.bob || mood != s_st.mood) {
        int oldY = kSpriteY + s_st.bob;
        int newY = kSpriteY + bob;
        if (bob != s_st.bob && s_st.bob != 0xFF) {
            if (newY > oldY)      tft.fillRect(kSpriteX, oldY, kSpriteW, newY - oldY, Theme::BG);
            else if (newY < oldY) tft.fillRect(kSpriteX, newY + kSpriteH, kSpriteW, oldY - newY, Theme::BG);
        }
        bool kindChanged = (kind != s_kind);
        paintBody(kind, frame, bob);
        if (kindChanged) {
            tft.fillRect(30, 136, 180, 2, Pet::petColor(kind, 2, Theme::BG, Theme::LILAC, Theme::INK));
        }
        s_st.frame = frame;
        s_st.bob = bob;
    }
    if (mood != s_st.mood) {
        paintZ(mood == Pet::P_SLEEP);
        s_st.mood = mood;
    }

    time_t now = time(nullptr);
    struct tm tm; localtime_r(&now, &tm);
    if (tm.tm_min != s_st.minute) {
        paintClock(now);
        s_st.minute = tm.tm_min;
    }

    char q[24];
    quotaText(ctx, q, sizeof(q));
    if (strcmp(q, s_st.quota)) {
        paintQuota(q);
        snprintf(s_st.quota, sizeof(s_st.quota), "%s", q);
    }
}
