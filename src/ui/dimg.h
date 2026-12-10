#pragma once
// Indexed images (DIMG, format in src/data/home_clock_core.h) read
// line by line from LittleFS. Used by the Home Relógio for the weather icon
// and the animated astronaut. Missing or invalid files just return false.
#include <stdint.h>

namespace Dimg {
    // Size and frame count from the header (false when the file is missing or invalid).
    bool info(const char* path, uint16_t& w, uint16_t& h, uint16_t& frames);

    // Draws one frame with its top-left corner at (x, y). Works line by line
    // with small static buffers: never allocates. The palette of the last file
    // read is cached (reloaded when the path changes).
    // With bg != 0 the near-black palette colours become bg (the image sits on a
    // panel); bg 0 draws the palette as it is.
    bool draw(const char* path, int x, int y, uint16_t frame, uint16_t bg = 0);
}
