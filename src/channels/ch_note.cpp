// Note — desk message screen in channel rotation when a note is set.
//
// Renders the message in VT323-44 wrapped across up to 2 lines.

#include "text_core.h"
#include "channel.h"
#include "display.h"
#include "theme.h"
#include "config.h"
#include "layout.h"
#include "routine.h"

extern bool mainNightFace();

static char s_lastNote[Routine::kNoteCap] = "";

bool chNoteEnabled(const ChannelCtx&) {
    return !mainNightFace() && RoutineState::get().note[0] != '\0';
}

static void fitNoteLine(char* s, size_t cap, int maxW) {
    if (tft.textWidth(s) <= maxW) return;
    size_t n = strlen(s);
    while (n > 1) {
        n = Text::dropLast(s, n);
        char tmp[48];
        snprintf_P(tmp, sizeof(tmp), PSTR("%s..."), s);
        if (tft.textWidth(tmp) <= maxW) {
            snprintf(s, cap, "%s", tmp);
            return;
        }
    }
}

// Split `src` into up to 2 lines that fit `maxW` in the currently loaded font.
static void wrapTwoLines(const char* src, int maxW,
                         char line1[48], char line2[48]) {
    line1[0] = line2[0] = '\0';
    while (*src == ' ') src++;
    if (!*src) return;

    if (tft.textWidth(src) <= maxW) {
        Routine::copyStr(line1, 48, src);
        return;
    }

    size_t len = strlen(src);
    size_t bestSpace = 0;
    size_t bestFit   = 1;
    while (bestFit < len && !Text::isBoundary(src, bestFit)) bestFit++;
    char probe[48];
    for (size_t i = 1; i <= len && i < sizeof(probe); i++) {
        if (!Text::isBoundary(src, i)) continue;   // never split a character
        memcpy(probe, src, i);
        probe[i] = '\0';
        if (tft.textWidth(probe) <= maxW) {
            bestFit = i;
            if (src[i] == ' ' || src[i] == '\0') bestSpace = i;
        } else {
            break;
        }
    }
    size_t split = bestSpace > 0 ? bestSpace : bestFit;
    memcpy(line1, src, split);
    line1[split] = '\0';
    while (split > 0 && line1[split - 1] == ' ') line1[--split] = '\0';

    const char* rest = src + (bestSpace > 0 ? bestSpace : bestFit);
    while (*rest == ' ') rest++;
    Routine::copyStr(line2, 48, rest);
    if (line2[0]) fitNoteLine(line2, 48, maxW);
}

static void paintNoteBody(const char* note) {
    tft.fillRect(0, Layout::CONTENT_TOP, SCREEN_W,
                 Layout::CONTENT_BOTTOM - Layout::CONTENT_TOP, Theme::BG);
    Display::useFont("VT323-44");
    char line1[48], line2[48];
    wrapTwoLines(note, 216, line1, line2);

    tft.setTextDatum(TC_DATUM);
    tft.setTextColor(Theme::INK, Theme::BG);
    if (!line2[0]) {
        tft.drawString(line1, SCREEN_W / 2, 96);
    } else {
        tft.drawString(line1, SCREEN_W / 2, 70);
        tft.drawString(line2, SCREEN_W / 2, 122);
    }
    Routine::copyStr(s_lastNote, sizeof(s_lastNote), note);
}

void chNoteDraw(const ChannelCtx&) {
    Display::clear();
    Display::statusBar("Note", "", Theme::AMBER);
    paintNoteBody(RoutineState::get().note);
}

void chNoteTick(const ChannelCtx&) {
    const char* note = RoutineState::get().note;
    if (strcmp(note, s_lastNote) != 0) paintNoteBody(note);
}
