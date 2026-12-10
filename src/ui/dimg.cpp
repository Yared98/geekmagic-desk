#include <LittleFS.h>
#include <string.h>
#include "dimg.h"
#include "display.h"
#include "home_clock_core.h"

namespace {

// Static buffers: one palette, one raw line, one pixel line (<= 240 px).
uint16_t s_pal[256];
uint8_t  s_row[HomeClock::kDimgMaxSide];
uint16_t s_px[HomeClock::kDimgMaxSide];

// Palette cache: the file it belongs to and its header.
char     s_path[40] = "";
bool     s_palOk    = false;
HomeClock::DimgInfo s_info;

// Reads and checks the header; leaves the file open at offset 16.
bool readHeader(File& f, HomeClock::DimgInfo& out) {
    uint8_t hdr[HomeClock::kDimgHeaderLen];
    if (f.read(hdr, sizeof(hdr)) != (int)sizeof(hdr)) return false;
    return HomeClock::dimgHeaderOk(hdr, (size_t)f.size(), out);
}

}  // namespace

bool Dimg::info(const char* path, uint16_t& w, uint16_t& h, uint16_t& frames) {
    if (!path) return false;
    File f = LittleFS.open(path, "r");
    if (!f) return false;
    HomeClock::DimgInfo in;
    const bool ok = readHeader(f, in);
    f.close();
    if (!ok) return false;
    w = in.w; h = in.h; frames = in.frames;
    return true;
}

bool Dimg::draw(const char* path, int x, int y, uint16_t frame, uint16_t bg) {
    if (!path || strlen(path) >= sizeof(s_path)) return false;
    File f = LittleFS.open(path, "r");
    if (!f) return false;

    HomeClock::DimgInfo in;
    if (!readHeader(f, in) || frame >= in.frames) { f.close(); return false; }

    // The palette follows the header; read it again only for a new file.
    if (!s_palOk || strcmp(s_path, path) != 0 || s_info.ncores != in.ncores) {
        s_palOk = false;
        if (!f.seek(HomeClock::kDimgHeaderLen)
            || f.read((uint8_t*)s_pal, 2 * (size_t)in.ncores) != (int)(2 * in.ncores)) {
            f.close();
            return false;
        }
        strcpy(s_path, path);
        s_info = in;
        s_palOk = true;
    }

    const size_t rb = HomeClock::dimgRowBytes(in.w, in.bpp);
    const size_t off = HomeClock::kDimgHeaderLen + 2u * in.ncores
                     + (size_t)frame * in.h * rb;
    if (!f.seek(off)) { f.close(); return false; }

    // Rows come from LittleFS as they are; the palette is RGB565 little-endian
    // (the ESP8266 order), so the pushed pixels are byte-swapped for the panel.
    const bool prevSwap = tft.getSwapBytes();
    tft.setSwapBytes(true);
    bool ok = true;
    for (uint16_t j = 0; j < in.h && ok; j++) {
        if (f.read(s_row, rb) != (int)rb) { ok = false; break; }
        for (uint16_t i = 0; i < in.w; i++) {
            uint8_t idx;
            if (in.bpp == 8)      idx = s_row[i];
            else if (i & 1)       idx = s_row[i >> 1] & 0x0F;
            else                  idx = s_row[i >> 1] >> 4;
            uint16_t c = (idx < in.ncores) ? s_pal[idx] : 0;
            if (bg && HomeClock::nearBlack(c)) c = bg;   // applied per pixel: the palette cache is shared
            s_px[i] = c;
        }
        tft.pushImage(x, y + j, in.w, 1, s_px);
    }
    tft.setSwapBytes(prevSwap);
    f.close();
    return ok;
}
