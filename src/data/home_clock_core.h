#pragma once
// Home Relógio (homeStyle 2): the pure rules behind the clock Home. No Arduino,
// so the host tests in `native` cover them. The device side is
// src/channels/ch_home_clock.cpp and src/ui/dimg.{h,cpp}.
//
//   homeStyle  0 Home de informações, 1 Home com pet, 2 Home Relógio
//   homeBar1/2 fonte de cada barra: 0 desligada, 1 claude_5h, 2 claude_week,
//              3 codex_5h, 4 codex_week, 5 agy_5h, 6 agy_week, 7 temp, 8 humidity
//   DIMG       imagem indexada em LittleFS (tools/genlocal.py, fora do git):
//              'DIMG', u16 w, u16 h, u16 frames, u16 delay, u8 bpp (4|8), u8 0,
//              u16 ncores, paleta u16 RGB565 LE, quadros de h linhas de
//              ceil(w*bpp/8) bytes. Em 4 bpp o pixel da esquerda fica no nibble alto.

#include <stdint.h>
#include <stddef.h>
#include <string.h>

namespace HomeClock {

enum Style : uint8_t { STYLE_INFO = 0, STYLE_PET = 1, STYLE_CLOCK = 2, STYLE_COUNT = 3 };

// Out-of-range values fall back to the metrics Home.
inline uint8_t clampStyle(int v) {
    return (v >= 0 && v < STYLE_COUNT) ? (uint8_t)v : (uint8_t)STYLE_INFO;
}

enum Bar : uint8_t {
    BAR_OFF = 0, BAR_CLAUDE_5H, BAR_CLAUDE_WEEK, BAR_CODEX_5H, BAR_CODEX_WEEK,
    BAR_AGY_5H, BAR_AGY_WEEK, BAR_TEMP, BAR_HUMIDITY, BAR_COUNT
};

inline uint8_t clampBar(int v) {
    return (v >= 0 && v < BAR_COUNT) ? (uint8_t)v : (uint8_t)BAR_OFF;
}

// Small tag before a bar ("5H", "WK"); temperature and humidity have none.
inline const char* barTag(uint8_t src) {
    switch (src) {
        case BAR_CLAUDE_5H: case BAR_CODEX_5H: case BAR_AGY_5H:   return "5H";
        case BAR_CLAUDE_WEEK: case BAR_CODEX_WEEK: case BAR_AGY_WEEK: return "WK";
        default: return "";
    }
}

// WMO weather code -> OpenWeatherMap icon name (the frames of /gm/w.dimg).
inline const char* owmIcon(uint8_t c) {
    if (c == 0)  return "01d";
    if (c == 1)  return "02d";
    if (c == 2)  return "03d";
    if (c == 3)  return "04d";
    if (c == 45 || c == 48)                       return "50d";
    if (c >= 51 && c <= 67)                       return "09d";
    if ((c >= 71 && c <= 77) || c == 85 || c == 86) return "13d";
    if (c >= 80 && c <= 82)                       return "10d";
    if (c >= 95)                                  return "11d";
    return "04d";
}

// Ícones do clima num arquivo só por tamanho (/gm/w.dimg 60x60, /gm/w30.dimg
// 30x30), um quadro por ícone na ordem de ICONS em tools/genlocal.py: no
// LittleFS de blocos de 8 KB, 18 arquivos de 1-4 KB gastavam ~22 blocos.
constexpr uint8_t kOwmFrames = 9;
inline uint8_t owmFrame(uint8_t c) {
    static const char* const kOrder[kOwmFrames] = {"01d", "02d", "03d", "04d", "09d",
                                                   "10d", "11d", "13d", "50d"};
    const char* ic = owmIcon(c);
    for (uint8_t i = 0; i < kOwmFrames; i++)
        if (strcmp(kOrder[i], ic) == 0) return i;
    return 3;
}

// Temperature bar fill: -10 °C = 0 %, 40 °C = 100 %, clamped.
inline float tempFill(float c) {
    float p = (c + 10.f) * 2.f;
    if (p < 0.f) return 0.f;
    if (p > 100.f) return 100.f;
    return p;
}

// Smallest reading >= 0 among n values, or -1 when none has one.
inline float minLeft(const float* v, int n) {
    float best = -1.f;
    for (int i = 0; i < n; i++) {
        if (v[i] >= 0.f && (best < 0.f || v[i] < best)) best = v[i];
    }
    return best;
}

// Near-black palette colour (RGB565 r5 < 3, g6 < 6, b5 < 3): the black of the
// .dimg images, replaced by the panel colour when Dimg::draw gets a bg.
inline bool nearBlack(uint16_t c) {
    return (c >> 11) < 3 && ((c >> 5) & 0x3F) < 6 && (c & 0x1F) < 3;
}

// Text the AF80/AF40 fonts can draw (they only have 0-9 and ':').
inline bool afGlyphsOnly(const char* s) {
    if (!s || !s[0]) return false;
    for (const char* p = s; *p; p++) {
        if (!((*p >= '0' && *p <= '9') || *p == ':')) return false;
    }
    return true;
}

// ── DIMG header ─────────────────────────────────────────────────────────────

constexpr size_t   kDimgHeaderLen = 16;
constexpr uint16_t kDimgMaxSide   = 240;   // the line buffers on the device

struct DimgInfo {
    uint16_t w = 0, h = 0, frames = 0, delay = 0;
    uint8_t  bpp = 0;
    uint16_t ncores = 0;
};

inline size_t dimgRowBytes(uint16_t w, uint8_t bpp) {
    return ((size_t)w * bpp + 7) / 8;
}

// Checks the 16-byte header against the file size: magic, sides, bpp, the
// reserved byte, the palette size and the exact length of the frames.
inline bool dimgHeaderOk(const uint8_t* hdr, size_t fileSize, DimgInfo& out) {
    if (!hdr) return false;
    if (memcmp(hdr, "DIMG", 4) != 0) return false;
    DimgInfo d;
    d.w      = (uint16_t)(hdr[4]  | (hdr[5]  << 8));
    d.h      = (uint16_t)(hdr[6]  | (hdr[7]  << 8));
    d.frames = (uint16_t)(hdr[8]  | (hdr[9]  << 8));
    d.delay  = (uint16_t)(hdr[10] | (hdr[11] << 8));
    d.bpp    = hdr[12];
    d.ncores = (uint16_t)(hdr[14] | (hdr[15] << 8));
    if (hdr[13] != 0) return false;
    if (d.w < 1 || d.w > kDimgMaxSide) return false;
    if (d.h < 1 || d.h > kDimgMaxSide) return false;
    if (d.frames < 1) return false;
    if (d.bpp != 4 && d.bpp != 8) return false;
    const uint32_t maxCores = (uint32_t)1 << d.bpp;
    if (d.ncores < 1 || d.ncores > maxCores) return false;
    const uint64_t need = (uint64_t)kDimgHeaderLen + 2ull * d.ncores
                        + (uint64_t)d.frames * d.h * dimgRowBytes(d.w, d.bpp);
    if (need != (uint64_t)fileSize) return false;
    out = d;
    return true;
}

}  // namespace HomeClock
