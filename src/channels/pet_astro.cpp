#include "pet_astro.h"
#include "dimg.h"
#include "pet_core.h"

namespace {

constexpr const char* kPath = "/gm/astro.dimg";

bool     s_ready  = false;
uint16_t s_w      = 0;
uint16_t s_h      = 0;
uint16_t s_frames = 0;
uint16_t s_frame  = 0;

}  // namespace

void PetAstro::refresh() {
    uint16_t w = 0, h = 0, f = 0;
    s_ready  = Dimg::info(kPath, w, h, f) && f > 0;
    s_w      = s_ready ? w : 0;
    s_h      = s_ready ? h : 0;
    s_frames = s_ready ? f : 0;
    if (s_frame >= s_frames) s_frame = 0;
}

bool PetAstro::ready() {
    return s_ready;
}

uint16_t PetAstro::frame() {
    return s_frame;
}

void PetAstro::advance() {
    if (s_frames) s_frame = (uint16_t)((s_frame + 1) % s_frames);
}

void PetAstro::drawIn(int boxX, int boxY, int boxW, int boxH, uint16_t bg) {
    if (!s_ready) return;
    int x = boxX + Pet::centred(boxW, s_w);
    int y = boxY + Pet::centred(boxH, s_h);
    if (x < 0) x = 0;   // a spill past the left edge is cut, never drawn at a negative x
    if (y < 0) y = 0;
    Dimg::draw(kPath, x, y, s_frame, bg);
}
