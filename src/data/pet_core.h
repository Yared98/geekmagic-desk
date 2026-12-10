#pragma once
// Pet (fase 6): pure rules for the idle sprite, so they are host-tested.
// Contract: docs/FASE6-PET.md. The art is data/pet/pet.bin (tools/genpet.py):
// 8-byte header "PET1", u8 w, u8 h, u8 frames, u8 0, then frames of w*h/4
// bytes, 2 bits per pixel, the leftmost pixel in the two highest bits.
#include <stddef.h>
#include <stdint.h>
#include <string.h>

namespace Pet {

constexpr uint8_t  kW          = 32;
constexpr uint8_t  kH          = 32;
constexpr uint8_t  kFrames     = 4;     // idle, blink, tired, sleep
constexpr size_t   kHeaderLen  = 8;
constexpr size_t   kFrameBytes = (size_t)kW * kH / 4;   // 256
constexpr uint32_t kSleepIdleS = 3600UL;   // 1 h without agent activity
constexpr uint32_t kShowIdleS  = 300UL;    // shows after 5 min without activity
constexpr int      kTiredPct   = 20;       // a quota below this = tired
constexpr uint32_t kBlinkPeriodMs = 4000UL;
constexpr uint32_t kBlinkLenMs    = 200UL;

enum Mood : uint8_t { P_IDLE, P_TIRED, P_SLEEP };
enum FrameIdx : uint8_t { F_IDLE = 0, F_BLINK = 1, F_TIRED = 2, F_SLEEP = 3 };
// PET_ASTRO has no .bin: its frames are /gm/astro.dimg (see pet_astro.h).
// Without that file it is drawn as PET_DEFAULT (drawKind).
// Values 1 and 2 belonged to pets that were removed; a saved 1 or 2 reads as
// PET_DEFAULT. Keep the numbers: they are stored in config.json (pet_kind).
enum Kind : uint8_t { PET_DEFAULT = 0, PET_DEV = 3, PET_ASTRO = 4, PET_COUNT = 5 };

inline uint8_t clampKind(int k) {
    return (k == PET_DEV || k == PET_ASTRO) ? (uint8_t)k : (uint8_t)PET_DEFAULT;
}

// Kind actually drawn: the astronaut only when its file is there, else the default.
inline uint8_t drawKind(uint8_t kind, bool astroReady) {
    uint8_t k = clampKind(kind);
    return (k == PET_ASTRO && !astroReady) ? (uint8_t)PET_DEFAULT : k;
}

// Offset that centres an image of `size` in a box of `box` (negative when it
// spills over the box, as the 72 px astronaut does in a 64 px card).
inline int centred(int box, int size) {
    return (box - size) / 2;
}

inline const char* petPath(uint8_t kind) {
    uint8_t k = clampKind(kind);
    if (k == PET_DEV)         return "/pet/dev.bin";
    return "/pet/pet.bin";
}

// RGB565 color for palette index 0..3 of the selected pet.
inline uint16_t petColor(uint8_t kind, uint8_t idx, uint16_t bg, uint16_t lilac, uint16_t ink) {
    if (idx == 0) return bg;
    uint8_t k = clampKind(kind);
    if (k == PET_DEV) {
        if (idx == 1) return 0x59C1;  // dark brown (hair, beard, glasses, outline)
        if (idx == 2) return 0x2B30;  // hoodie blue
        return 0xFDB5;                // warm peach (skin, laptop glow)
    }
    if (idx == 1) return 0x69F4;
    if (idx == 2) return lilac;
    return ink;
}

// Validates a pet.bin header: magic, the expected size and frame count, and
// that the file holds exactly `frames` frames of w x h pixels.
inline bool petHeaderOk(const uint8_t* buf, size_t len, uint8_t w, uint8_t h, uint8_t frames) {
    if (!buf || len < kHeaderLen) return false;
    if (memcmp(buf, "PET1", 4) != 0) return false;
    if (buf[4] != w || buf[5] != h) return false;
    if (buf[6] != frames || frames < 1 || frames > 8) return false;
    size_t frameBytes = (size_t)w * h / 4;
    return len == kHeaderLen + (size_t)frames * frameBytes;
}

// Palette index (0..3) of pixel (x, y) in one frame of width w.
inline uint8_t petPixel(const uint8_t* frame, uint8_t w, uint8_t x, uint8_t y) {
    size_t byteIdx = (size_t)y * (w / 4) + x / 4;
    uint8_t shift  = 6 - 2 * (x % 4);
    return (frame[byteIdx] >> shift) & 0x03;
}

// Mood from the seconds without agent activity and the lowest remaining quota
// percentage (-1 = no data).
inline Mood petMood(uint32_t idleS, int minLeftPct) {
    if (idleS >= kSleepIdleS) return P_SLEEP;
    if (minLeftPct >= 0 && minLeftPct < kTiredPct) return P_TIRED;
    return P_IDLE;
}

inline uint8_t petFrame(Mood mood, uint32_t ms, uint8_t frames = kFrames) {
    if (frames > kFrames) {
        if (mood == P_SLEEP) return frames - 1;
        if (mood == P_TIRED) return frames - 2;
        return (uint8_t)((ms / 800UL) % (frames - 2));
    }
    if (mood == P_SLEEP) return F_SLEEP;
    if (mood == P_TIRED) return (ms % kBlinkPeriodMs < kBlinkLenMs) ? F_BLINK : F_TIRED;
    return (ms % kBlinkPeriodMs < kBlinkLenMs) ? F_BLINK : F_IDLE;
}

// Breathing offset in px (0 or 2), switching every second (every 2 s asleep).
inline uint8_t petBob(Mood mood, uint32_t ms) {
    uint32_t period = (mood == P_SLEEP) ? 2000UL : 1000UL;
    return ((ms / period) & 1) ? 2 : 0;
}

// Whether the pet is shown at all: enabled, not on the night face, and idle
// for at least five minutes.
inline bool petShows(bool enabled, bool nightFace, uint32_t idleS) {
    return enabled && !nightFace && idleS >= kShowIdleS;
}

}  // namespace Pet
