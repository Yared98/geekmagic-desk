#pragma once
// The astronaut as a pet (Pet::PET_ASTRO). Its frames are /gm/astro.dimg, the
// same file the Home Relógio uses for its corner. refresh() looks for the file
// and runs only from draw() paths; advance() moves one frame per tick; nothing
// here touches LittleFS per frame. Without the file the pet is the default one.
#include <stdint.h>

namespace PetAstro {
    // Checks the file and keeps its size and frame count (draw() paths only).
    void refresh();
    // The file was found by the last refresh().
    bool ready();
    // Current frame, 0..frames-1.
    uint16_t frame();
    // One frame forward (tick paths).
    void advance();
    // Draws the current frame centred in the box, near-black replaced by bg.
    void drawIn(int boxX, int boxY, int boxW, int boxH, uint16_t bg);
}
