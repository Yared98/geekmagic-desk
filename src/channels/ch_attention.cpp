// Attention — what agents (and the device) want the user to see now.
//
// Two channels share the queue in src/data/attention.{h,cpp}:
//
//   Attention  the interrupt card. Takes the screen when a card arrives (up to
//              30 s, or a legacy push's whole duration) and — with
//              pinApprovals — for as long as an agent is blocked on an
//              approval or a question. Several holders cycle every 6 s.
//
//      (layouts below, next to paintCard)
//
//   Agents     the queue as a list (status bar "Agents" / "3 ACTIVE"), in
//              rotation while there is anything in it.

#include "text_core.h"
#include "channel.h"
#include "display.h"
#include "theme.h"
#include "config.h"
#include "layout.h"
#include "attention.h"
#include "timeutil.h"
#include "pet_core.h"
#include "pet_astro.h"
#include <LittleFS.h>

using namespace Attention;

extern bool mainNightFace();
extern bool mainPinApprovals();
extern bool mainFlashApprovals();
extern void mainSetFlashDim(bool dim);
extern bool mainAgentNightShow();
extern bool mainMeetingMode();

uint16_t kindColor(Kind k) {
    switch (k) {
        case K_APPROVAL: return Theme::AMBER;
        case K_ERROR:    return Theme::CORAL;
        case K_INPUT:    return Theme::SKY;
        case K_PROGRESS: return Theme::LILAC;
        case K_WARNING:  return Theme::AMBER;
        case K_SUCCESS:  return Theme::MINT;
        default:         return Theme::INK;
    }
}

// A hook's end-of-turn DONE card is SKY; a DONE pushed through /push keeps MINT.
static uint16_t itemColor(const Item& it) {
    return (it.kind == K_SUCCESS && it.done) ? Theme::SKY : kindColor(it.kind);
}

// At night (night face up) only these get through: anything urgent, a user's
// red card (as before), and — if the user chose so — agents waiting on them.
static bool allowedAtNight(const Item& it) {
    if (it.urgent) return true;
    if (it.kind == K_ERROR && it.agent == AGENT_OTHER && strncmp(it.id, "sys:", 4)) return true;
    return mainAgentNightShow() && waitsOnUser(it.kind);
}

// Slots that currently hold the screen, in display order.
static int holders(int out[kMax]) {
    const Queue& q = AttentionQueue::get();
    uint32_t now = AttentionQueue::now();
    int ord[kMax], n = ordered(q, ord, now), m = 0;
    bool night = mainNightFace();
    for (int i = 0; i < n; i++) {
        const Item& it = q.items[ord[i]];
        if (!holdsScreen(it, now, mainPinApprovals())) continue;
        if (night && !allowedAtNight(it)) continue;
        out[m++] = ord[i];
    }
    return m;
}

bool chAttentionEnabled(const ChannelCtx&) {
    int h[kMax];
    return holders(h) > 0;
}

// ── card ────────────────────────────────────────────────────────────────────
//
// One focal element per card, centred, three type sizes at most:
//
//   y 44   ■ CLAUDE · glimmer          agent square + project, DMMono-11 muted
//   y 78   Bash / 142/142 / 64%        focal, VT323-64 (44 when it won't fit)
//   y 140  pio run -e nodemcuv2…       one detail line, DMMono-11 muted
//   y 176  NEEDS YOU · 2M              status, Silkscreen-12 in the kind colour
//   y 200  ● ○                         queue dots / time-left hairline
//
// (Result cards swap the last two: kind-coloured title at 146, detail at 166.)

static char     s_shownId[24] = "";
static uint32_t s_shownRev = 0;
static bool     s_shownMeet = false;
static uint32_t s_cycleMs = 0;
static int      s_cycleIdx = 0;
static int      s_lastDrain = -1;
static char     s_status[24] = "";

// Pet sprite cache for "Your turn" (K_INPUT) cards, drawn at 2x (64x64).
static uint8_t  s_petBuf[Pet::kFrameBytes];
static int8_t   s_petLoaded = -1;
static int8_t   s_petArt    = 0;
static uint8_t  s_petKind   = Pet::PET_DEFAULT;
static uint8_t  s_petFrames = Pet::kFrames;
static int      s_petFrame  = -1;

static bool checkPetArt(uint8_t kind) {
    if (s_petKind != kind) { s_petKind = kind; s_petArt = 0; s_petLoaded = -1; }
    if (s_petArt != 0) return s_petArt > 0;
    s_petArt = -1;
    const char* path = Pet::petPath(kind);
    if (!LittleFS.exists(path)) return false;
    File f = LittleFS.open(path, "r");
    if (!f) return false;
    uint8_t hdr[Pet::kHeaderLen];
    size_t fsz = (size_t)f.size();
    bool ok = f.read(hdr, sizeof(hdr)) == (int)sizeof(hdr)
           && Pet::petHeaderOk(hdr, fsz, Pet::kW, Pet::kH, hdr[6]);
    f.close();
    if (ok) s_petFrames = hdr[6];
    s_petArt = ok ? 1 : -1;
    return ok;
}

static void paintCardPet(uint8_t kind, int frame) {
    constexpr int px = 88, py = 44, sc = 2;
    if (kind == Pet::PET_ASTRO) {   // the astronaut: one frame centred in the 64x64 card box
        PetAstro::drawIn(px, py, Pet::kW * sc, Pet::kH * sc, Theme::BG);
        s_petFrame = frame;
        return;
    }
    if (!checkPetArt(kind)) return;
    if (s_petLoaded != frame) {
        s_petLoaded = -1;
        File f = LittleFS.open(Pet::petPath(kind), "r");
        if (!f) return;
        bool ok = f.seek(Pet::kHeaderLen + (size_t)frame * Pet::kFrameBytes)
               && f.read(s_petBuf, Pet::kFrameBytes) == (int)Pet::kFrameBytes;
        f.close();
        if (!ok) return;
        s_petLoaded = (int8_t)frame;
    }
    for (int y = 0; y < Pet::kH; y++) {
        int x = 0;
        while (x < Pet::kW) {
            uint8_t idx = Pet::petPixel(s_petBuf, Pet::kW, x, y);
            int run = 1;
            while (x + run < Pet::kW && Pet::petPixel(s_petBuf, Pet::kW, x + run, y) == idx) run++;
            uint16_t c = Pet::petColor(kind, idx, Theme::BG, Theme::LILAC, Theme::INK);
            tft.fillRect(px + x * sc, py + y * sc, run * sc, sc, c);
            x += run;
        }
    }
    s_petFrame = frame;
}

// Truncate with an ellipsis until it fits maxW (current font).
static void fitLine(char* s, int maxW) {
    if (tft.textWidth(s) <= maxW) return;
    size_t n = strlen(s);
    while (n > 1) {
        n = Text::dropLast(s, n);
        char t[48]; snprintf(t, sizeof(t), "%s...", s);
        if (tft.textWidth(t) <= maxW) { snprintf(s, 48, "%s", t); return; }
    }
}

static void centerText(const char* font, const char* text, int y, uint16_t color, int maxW = 216) {
    Display::useFont(font);
    char buf[48]; snprintf(buf, sizeof(buf), "%s", text);
    fitLine(buf, maxW);
    tft.setTextDatum(TC_DATUM);
    tft.setTextColor(color, Theme::BG);
    tft.drawString(buf, SCREEN_W / 2, y);
}

// "■ CLAUDE · glimmer" — square in the agent colour, words muted.
// In meeting mode, only the agent name is shown (never project).
static void paintHeader(const Item& it, int yOffset = 0) {
    char line[48];
    const AgentInfo& ai = agentInfo(it.agent);
    const bool hasAgent = ai.label[0] != '\0';
    const char* proj = mainMeetingMode() ? "" : it.project;

    // Waiting on the user (approval / question): who is asking is read first,
    // so "■ CLAUDE" goes big in the agent colour; "· project" stays small.
    if (hasAgent && waitsOnUser(it.kind)) {
        Display::useFont("Silkscreen-16");
        const int wl = tft.textWidth(ai.label);
        int wp = 0;
        Display::useFont("DMMono-11");
        if (proj[0]) {
            snprintf_P(line, sizeof(line), PSTR("\xC2\xB7 %s"), proj);
            fitLine(line, 216 - 16 - wl - 6);
            wp = tft.textWidth(line);
        }
        const int x = (SCREEN_W - (16 + wl + (wp ? 6 + wp : 0))) / 2;
        tft.fillRect(x, 41 + yOffset, 10, 10, ai.color);
        tft.setTextDatum(TL_DATUM);
        if (wp) {
            tft.setTextColor(Theme::MUTED, Theme::BG);
            tft.drawString(line, x + 16 + wl + 6, 44 + yOffset);   // same baseline as the label
        }
        Display::useFont("Silkscreen-16");
        tft.setTextColor(ai.color, Theme::BG);
        tft.drawString(ai.label, x + 16, 38 + yOffset);
        return;
    }
    if (hasAgent && proj[0]) snprintf_P(line, sizeof(line), PSTR("%s \xC2\xB7 %s"), ai.label, proj);
    else if (hasAgent)       snprintf_P(line, sizeof(line), PSTR("%s"), ai.label);
    else                     snprintf_P(line, sizeof(line), PSTR("%s"), proj[0] ? proj : "desk");
    Display::useFont("DMMono-11");
    int w = tft.textWidth(line) + (hasAgent ? 12 : 0);
    int x = (SCREEN_W - w) / 2;
    if (hasAgent) { tft.fillRect(x, 48, 6, 6, ai.color); x += 12; }
    tft.setTextDatum(TL_DATUM);
    tft.setTextColor(Theme::MUTED, Theme::BG);
    tft.drawString(line, x, 44);
}

// The biggest VT323 (64, else 44) that fits, centred at y.
static void focal(const char* text, int y) {
    Display::useFont("VT323-64");
    const char* f = tft.textWidth(text) <= 216 ? "VT323-64" : "VT323-44";
    Display::useFont(f);
    int dy = strcmp(f, "VT323-44") ? 0 : 8;
    centerText(f, text, y + dy, Theme::INK);
}

// "Bash: pio run" → tool "Bash", detail "pio run"; "wants to use Bash" → "Bash".
static void toolAndDetail(const char* body, char tool[24], char detail[44]) {
    tool[0] = detail[0] = '\0';
    const char* colon = strstr(body, ": ");
    if (colon && colon - body > 0 && colon - body < 20) {
        snprintf(tool, 24, "%.*s", (int)(colon - body), body);
        snprintf(detail, 44, "%s", colon + 2);
        return;
    }
    const char* use = strstr(body, "use ");
    if (use) { snprintf(tool, 24, "%s", use + 4); return; }
    snprintf(detail, 44, "%s", body);
}

static void statusText(const Item& it, char* buf, size_t n) {
    uint32_t secs = AttentionQueue::now() - it.created;
    char d[8];
    if (secs < 60) snprintf_P(d, sizeof(d), PSTR("%luS"), (unsigned long)secs);
    else           TimeUtil::shortDuration((long)secs, d, sizeof(d));
    snprintf_P(buf, n, PSTR("%s \xC2\xB7 %s"), it.kind == K_APPROVAL ? "NEEDS YOU" : "WAITING", d);
}

static void paintStatus(const Item& it) {
    char s[24]; statusText(it, s, sizeof(s));
    tft.fillRect(0, 172, SCREEN_W, 20, Theme::BG);
    centerText("Silkscreen-12", s, 176, kindColor(it.kind));
    snprintf(s_status, sizeof(s_status), "%s", s);
}

static void paintDots(int n, uint16_t color) {
    if (n < 2) return;
    int x = SCREEN_W / 2 - (n * 10 - 4) / 2;
    for (int i = 0; i < n; i++) tft.fillRect(x + i * 10, 200, 6, 6, i == s_cycleIdx ? color : Theme::LINE);
}

static void paintWaiting(const Item& it, int n, const ChannelCtx& ctx) {
    const bool meet = mainMeetingMode();
    const bool showPet = it.kind == K_INPUT && (!ctx.settings || ctx.settings->petOnAlerts);
    if (showPet) {
        PetAstro::refresh();
        const uint8_t raw = ctx.settings ? Pet::clampKind(ctx.settings->petKind) : (uint8_t)Pet::PET_DEFAULT;
        const uint8_t kind = Pet::drawKind(raw, PetAstro::ready());
        if (kind != Pet::PET_ASTRO) checkPetArt(kind);
        int frame = kind == Pet::PET_ASTRO ? (int)PetAstro::frame()
                                           : Pet::petFrame(Pet::P_IDLE, ctx.now_ms, s_petFrames);
        paintCardPet(kind, frame);
        if (meet) {
            centerText("VT323-44", "Your turn", 116, Theme::INK);
        } else {
            const bool custom = it.title[0] && strcmp(it.title, "APPROVAL NEEDED") && strcmp(it.title, "WAITING FOR YOU");
            char tool[24], detail[44];
            toolAndDetail(it.body, tool, detail);
            centerText("VT323-44", custom ? it.title : "Your turn", 114, Theme::INK);
            if (!detail[0] && tool[0]) snprintf(detail, sizeof(detail), "%s", it.body);
            if (detail[0]) centerText("DMMono-11", detail, 156, Theme::MUTED);
        }
        paintStatus(it);
        paintDots(n, kindColor(it.kind));
        return;
    }
    if (meet) {
        focal(it.kind == K_INPUT ? "Your turn" : "Approve?", 78);
    } else {
        const bool custom = it.title[0] && strcmp(it.title, "APPROVAL NEEDED") && strcmp(it.title, "WAITING FOR YOU");
        char tool[24], detail[44];
        toolAndDetail(it.body, tool, detail);
        if (it.kind == K_INPUT) {
            focal(custom ? it.title : "Your turn", 78);
            if (!detail[0] && tool[0]) snprintf(detail, sizeof(detail), "%s", it.body);
        } else {
            focal(custom ? it.title : (tool[0] ? tool : "Approve?"), 78);
        }
        if (detail[0]) centerText("DMMono-11", detail, 140, Theme::MUTED);
    }
    paintStatus(it);
    paintDots(n, kindColor(it.kind));
}

// Hairline under result cards that shortens as the card's time runs out.
static void paintDrain(const Item& it) {
    if (!it.expires || it.expires <= it.created) return;
    uint32_t now = AttentionQueue::now();
    uint32_t total = it.expires - it.created, left = it.expires > now ? it.expires - now : 0;
    int w = (int)((uint64_t)60 * left / total);
    if (w == s_lastDrain) return;
    tft.drawFastHLine(90, 200, 60, Theme::LINE);
    if (w > 0) tft.drawFastHLine(90, 200, w, itemColor(it));
    s_lastDrain = w;
}

static void upper(char* s) { Text::upper(s); }

static void paintResult(const Item& it, int n) {
    const bool meet = mainMeetingMode();
    const uint16_t kc = itemColor(it);
    char title[28]; snprintf(title, sizeof(title), "%s", it.title[0] ? it.title : kindName(it.kind));
    upper(title);
    if (it.progress >= 0) {
        char pct[8]; snprintf_P(pct, sizeof(pct), PSTR("%d%%"), it.progress);
        focal(pct, 78);
        tft.fillRect(50, 146, 140, 4, Theme::PANEL);
        tft.fillRect(50, 146, 140 * it.progress / 100, 4, kc);
        centerText("Silkscreen-12", title, 164, kc);
        if (!meet && it.body[0]) centerText("DMMono-11", it.body, 184, Theme::MUTED);
    } else if (it.value[0]) {
        focal(it.value, 78);
        centerText("Silkscreen-12", title, 146, kc);
        if (!meet && it.body[0]) centerText("DMMono-11", it.body, 166, Theme::MUTED);
    } else {
        // No value: the title is the focal element, in the kind colour.
        Display::useFont("VT323-44");
        const char* f = tft.textWidth(it.title[0] ? it.title : kindName(it.kind)) <= 216 ? "VT323-44" : "VT323-32";
        centerText(f, it.title[0] ? it.title : kindName(it.kind), 92, kc);
        if (!meet && it.body[0]) centerText("DMMono-11", it.body, 146, Theme::MUTED);
    }
    s_lastDrain = -1;
    if (n > 1) paintDots(n, kc);
    else       paintDrain(it);
}

// ── DONE confetti ───────────────────────────────────────────────────────────
//
// A DONE card for a turn of 10 min or more (elapsed_s from the hook) gets a
// short burst inside the card (y 40–200): up to 24 pieces of 3×3 in the theme's
// accent colours, falling for kConfSteps ticks (about 2.6 s at 5 Hz). Each step
// paints the piece's last spot with the background and draws it at the new
// one, so nothing is cleared. When the burst ends the card is repainted, which
// also restores any text a piece crossed. Runs once per card.

static constexpr uint32_t kConfettiS  = 600;
static constexpr int      kConfN      = 24;
static constexpr int      kConfSteps  = 13;
static constexpr uint16_t kConfColors[5] = {Theme::CORAL, Theme::AMBER, Theme::MINT, Theme::SKY, Theme::LILAC};

struct Piece { int16_t x, y; int8_t vx, vy; uint16_t color; bool alive; };
static Piece    s_piece[kConfN];
static bool     s_confActive = false;
static int      s_confStep = 0;
static char     s_confId[24] = "";
static uint32_t s_confCreated = 0;

static bool confettiDue(const Item& it) {
    return it.done && it.kind == K_SUCCESS && it.elapsedS >= kConfettiS
        && (strcmp(it.id, s_confId) || it.created != s_confCreated);
}

static void confettiStart(const Item& it) {
    snprintf(s_confId, sizeof(s_confId), "%s", it.id);
    s_confCreated = it.created;
    for (int i = 0; i < kConfN; i++) {
        Piece& p = s_piece[i];
        p.x = (int16_t)(16 + random(0, 208));
        p.y = (int16_t)(40 + random(0, 24));
        p.vx = (int8_t)random(-2, 3);      // -2..2 px per step
        p.vy = (int8_t)random(4, 9);       // 4..8 px per step
        p.color = kConfColors[random(0, 5)];
        p.alive = true;
    }
    s_confStep = 0;
    s_confActive = true;
}

static void confettiStep() {
    for (int i = 0; i < kConfN; i++) {
        Piece& p = s_piece[i];
        if (!p.alive) continue;
        tft.fillRect(p.x, p.y, 3, 3, Theme::BG);           // erase the last spot
        p.x += p.vx;
        p.y += p.vy;
        if (p.x < 0 || p.x > SCREEN_W - 3 || p.y > 200) { p.alive = false; continue; }
        tft.fillRect(p.x, p.y, 3, 3, p.color);
    }
    if (++s_confStep >= kConfSteps) {
        s_confActive = false;
        s_shownRev = AttentionQueue::revision() + 1;     // next tick repaints the card
    }
}

// ── Approval blink ──────────────────────────────────────────────────────────
//
// While the card on screen waits on the user (approval or question), a 4-px
// frame in the kind's colour blinks at 1 Hz and the backlight dims on the off
// half, for the first kFlashS seconds of that card; after that the frame stays
// lit and the backlight steady. Only the frame is painted (no clear).

static constexpr uint32_t kFlashS = 180;
static int s_framePhase = -1;            // -1 = not drawn, 0 = off, 1 = lit

static void paintFrame(uint16_t c) {
    using namespace Layout;
    tft.fillRect(0, 0, SCREEN_W, 4, c);
    tft.fillRect(0, CONTENT_BOTTOM - 4, SCREEN_W, 4, c);
    tft.fillRect(0, 4, 4, CONTENT_BOTTOM - 8, c);
    tft.fillRect(SCREEN_W - 4, 4, 4, CONTENT_BOTTOM - 8, c);
}

static void tickFlash(const Item& it) {
    if (!mainFlashApprovals() || !waitsOnUser(it.kind)) {
        if (s_framePhase == 1) paintFrame(Theme::BG);
        s_framePhase = -1;
        mainSetFlashDim(false);
        return;
    }
    const uint32_t now = AttentionQueue::now();
    const bool blinking = it.created == 0 || now < it.created || now - it.created < kFlashS;
    const int phase = blinking ? (int)((millis() / 500) & 1) : 1;
    mainSetFlashDim(phase == 0);
    if (phase == s_framePhase) return;
    paintFrame(phase ? kindColor(it.kind) : Theme::BG);
    s_framePhase = phase;
}

static void paintCard(const Item& it, int n, const ChannelCtx& ctx) {
    tft.fillRect(0, 0, SCREEN_W, Layout::CONTENT_BOTTOM, Theme::BG);
    s_petFrame = -1;
    const bool showPet = it.kind == K_INPUT && (!ctx.settings || ctx.settings->petOnAlerts);
    paintHeader(it, showPet ? -22 : 0);
    if (waitsOnUser(it.kind)) paintWaiting(it, n, ctx);
    else                      paintResult(it, n);
    snprintf(s_shownId, sizeof(s_shownId), "%s", it.id);
    s_shownMeet = mainMeetingMode();
    s_framePhase = -1;                       // the fill above erased the frame
    if (confettiDue(it)) confettiStart(it);
}

static int pickHolder(int h[kMax], int n) {
    if (s_cycleIdx >= n) s_cycleIdx = 0;
    return h[s_cycleIdx];
}

void chAttentionDraw(const ChannelCtx& ctx) {
    Display::clear();
    int h[kMax], n = holders(h);
    if (!n) return;
    s_cycleIdx = 0;                         // newest arrival: start from the top
    s_cycleMs = millis();
    paintCard(AttentionQueue::get().items[pickHolder(h, n)], n, ctx);
    s_shownRev = AttentionQueue::revision();
}

void chAttentionTick(const ChannelCtx& ctx) {
    int h[kMax], n = holders(h);
    if (!n) return;
    bool repaint = AttentionQueue::revision() != s_shownRev || mainMeetingMode() != s_shownMeet;
    if (n > 1 && millis() - s_cycleMs >= 6000) {
        s_cycleIdx = (s_cycleIdx + 1) % n;
        s_cycleMs = millis();
        repaint = true;
    }
    const Item& it = AttentionQueue::get().items[pickHolder(h, n)];
    if (s_confActive) {
        if (!repaint && strcmp(it.id, s_shownId) == 0) { confettiStep(); return; }
        s_confActive = false;                // the card moved on: drop the burst
    }
    if (repaint || strcmp(it.id, s_shownId) != 0) {
        paintCard(it, n, ctx);
        s_shownRev = AttentionQueue::revision();
        tickFlash(it);
        return;
    }
    tickFlash(it);
    if (it.kind == K_INPUT && (!ctx.settings || ctx.settings->petOnAlerts)) {
        const uint8_t raw = ctx.settings ? Pet::clampKind(ctx.settings->petKind) : (uint8_t)Pet::PET_DEFAULT;
        const uint8_t kind = Pet::drawKind(raw, PetAstro::ready());
        int frame;
        if (kind == Pet::PET_ASTRO) {
            PetAstro::advance();   // one frame per tick
            frame = PetAstro::frame();
        } else {
            checkPetArt(kind);
            frame = Pet::petFrame(Pet::P_IDLE, ctx.now_ms, s_petFrames);
        }
        if (frame != s_petFrame || kind != s_petKind) paintCardPet(kind, frame);
    }
    if (waitsOnUser(it.kind)) {
        char s[24]; statusText(it, s, sizeof(s));
        if (strcmp(s, s_status)) paintStatus(it);
    } else if (n < 2 && it.progress < 0) {
        paintDrain(it);
    }
}

// ── Agents list ─────────────────────────────────────────────────────────────
//
//            AGENTS                   Silkscreen-12 muted, no status bar
//   ■ Needs you · Bash                DMMono-11 ink
//     claude · glimmer · 2m           DMMono-11 muted
//   ─────────────────────             hairline
//   (3 rows; a 4th+ becomes "+ N more")

static uint32_t s_listRev = 0;
static uint32_t s_listMin = 0xFFFFFFFF;
static bool     s_listMeet = false;

bool chAgentsEnabled(const ChannelCtx&) {
    return !mainNightFace() && countVisible(AttentionQueue::get(), AttentionQueue::now()) > 0;
}

static void listRow(const Item& it, int y, uint32_t now) {
    const bool meet = mainMeetingMode();
    tft.fillRect(20, y + 4, 6, 6, itemColor(it));
    char line[48];
    if (waitsOnUser(it.kind)) {
        char tool[24] = "", detail[44] = "";
        if (!meet) toolAndDetail(it.body, tool, detail);
        snprintf_P(line, sizeof(line), PSTR("%s%s%s"), it.kind == K_APPROVAL ? "Needs you" : "Your turn",
                   tool[0] ? " \xC2\xB7 " : "", tool);
    } else {
        char t[28]; snprintf(t, sizeof(t), "%s", it.title[0] ? it.title : kindName(it.kind));
        // Sentence case reads calmer than shouty caps in a list.
        for (char* p = t + 1; *p; p++) if (*p >= 'A' && *p <= 'Z') *p += 32;
        if (it.progress >= 0)  snprintf_P(line, sizeof(line), PSTR("%s \xC2\xB7 %d%%"), t, it.progress);
        else if (it.value[0])  snprintf_P(line, sizeof(line), PSTR("%s \xC2\xB7 %s"), t, it.value);
        else                   snprintf_P(line, sizeof(line), PSTR("%s"), t);
    }
    Display::useFont("DMMono-11");
    fitLine(line, 190);
    tft.setTextDatum(TL_DATUM);
    tft.setTextColor(Theme::INK, Theme::BG);
    tft.drawString(line, 36, y);

    char age[8]; TimeUtil::shortDuration((long)(now - it.created), age, sizeof(age));
    for (char* p = age; *p; p++) if (*p >= 'A' && *p <= 'Z') *p += 32;
    char meta[48];
    const AgentInfo& ai = agentInfo(it.agent);
    const char* a = ai.label[0] ? ai.name : nullptr;
    const char* proj = meet ? "" : it.project;
    if (a && proj[0])  snprintf_P(meta, sizeof(meta), PSTR("%s \xC2\xB7 %s \xC2\xB7 %s"), a, proj, age);
    else if (a)        snprintf_P(meta, sizeof(meta), PSTR("%s \xC2\xB7 %s"), a, age);
    else if (proj[0])  snprintf_P(meta, sizeof(meta), PSTR("%s \xC2\xB7 %s"), proj, age);
    else               snprintf_P(meta, sizeof(meta), PSTR("%s"), age);
    fitLine(meta, 190);
    tft.setTextColor(Theme::MUTED, Theme::BG);
    tft.drawString(meta, 36, y + 15);
}

static void paintList() {
    const Queue& q = AttentionQueue::get();
    uint32_t now = AttentionQueue::now();
    int ord[kMax], n = ordered(q, ord, now);
    tft.fillRect(0, 0, SCREEN_W, Layout::CONTENT_BOTTOM, Theme::BG);
    centerText("Silkscreen-12", "AGENTS", 10, Theme::MUTED);
    int shown = n > 3 ? 2 : n;
    for (int i = 0; i < shown; i++) {
        int y = 40 + i * 60;
        listRow(q.items[ord[i]], y, now);
        if (i < n - 1) tft.drawFastHLine(20, y + 44, 200, Theme::LINE);
    }
    if (n > shown) {
        char more[24]; snprintf_P(more, sizeof(more), PSTR("+ %d more"), n - shown);
        centerText("DMMono-11", more, 40 + shown * 60, Theme::MUTED);
    }
    s_listRev = AttentionQueue::revision();
    s_listMin = now / 60;
    s_listMeet = mainMeetingMode();
}

void chAgentsDraw(const ChannelCtx&) {
    Display::clear();
    paintList();
}

void chAgentsTick(const ChannelCtx&) {
    if (AttentionQueue::revision() != s_listRev || AttentionQueue::now() / 60 != s_listMin
        || mainMeetingMode() != s_listMeet) paintList();
}
