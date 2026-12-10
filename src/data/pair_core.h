#pragma once
// Pairing: the device shows a 4-digit code on its screen; whoever types it in
// gets the device token, which guards /update, /api/settings, /api/export,
// /api/import, the reset/reboot calls and the agent endpoints.
//
// Pure logic (no Arduino), so the rules are host-tested:
//   - one code at a time, valid kCodeTtlS seconds, kTriesPerCode wrong tries;
//   - every kFailsPerLock wrong tries in total lock pairing for kLockS
//     (a code is only 4 digits; the lock is what makes guessing slow);
//   - a new code can't be asked for more often than every kStartGapS.
#include <stdint.h>
#include <stddef.h>
#include <string.h>

namespace Pair {

static constexpr uint32_t kCodeTtlS     = 120;
static constexpr uint8_t  kTriesPerCode = 3;
static constexpr uint8_t  kFailsPerLock = 10;
static constexpr uint32_t kLockS        = 600;
static constexpr uint32_t kStartGapS    = 10;

struct State {
    char     code[5]    = "";   // "" = no code shown
    uint32_t expires    = 0;
    uint8_t  tries      = 0;    // wrong tries on the current code
    uint16_t fails      = 0;    // wrong tries since the last success
    uint32_t lockedTill = 0;
    uint32_t lastStart  = 0;
};

enum Start  : uint8_t { START_OK, START_LOCKED, START_TOO_SOON };
enum Verify : uint8_t { V_OK, V_BAD, V_NO_CODE, V_EXPIRED, V_LOCKED };

inline bool active(const State& s, uint32_t now) {
    return s.code[0] && now < s.expires;
}

inline uint32_t lockLeft(const State& s, uint32_t now) {
    return now < s.lockedTill ? s.lockedTill - now : 0;
}

// rnd: any 32-bit random value (the device passes its hardware RNG).
inline Start start(State& s, uint32_t now, uint32_t rnd) {
    if (lockLeft(s, now)) return START_LOCKED;
    if (s.lastStart && now - s.lastStart < kStartGapS) return START_TOO_SOON;
    uint32_t n = rnd % 10000u;
    for (int i = 3; i >= 0; i--) { s.code[i] = (char)('0' + n % 10); n /= 10; }
    s.code[4] = '\0';
    s.expires   = now + kCodeTtlS;
    s.tries     = 0;
    s.lastStart = now;
    return START_OK;
}

inline void cancel(State& s) { s.code[0] = '\0'; s.expires = 0; s.tries = 0; }

// Constant-time compare of two NUL-terminated strings (length leaks, content
// doesn't). Used for codes and for the bearer token.
inline bool equalCT(const char* a, const char* b) {
    if (!a || !b) return false;
    size_t la = strlen(a), lb = strlen(b);
    unsigned char diff = (unsigned char)(la != lb);
    size_t n = la < lb ? la : lb;
    for (size_t i = 0; i < n; i++) diff |= (unsigned char)(a[i] ^ b[i]);
    return diff == 0 && la > 0;
}

inline Verify verify(State& s, uint32_t now, const char* typed) {
    if (lockLeft(s, now)) return V_LOCKED;
    if (!s.code[0]) return V_NO_CODE;
    if (now >= s.expires) { cancel(s); return V_EXPIRED; }
    if (equalCT(typed, s.code)) {
        cancel(s);
        s.fails = 0;
        return V_OK;
    }
    s.tries++;
    s.fails++;
    if (s.fails % kFailsPerLock == 0) { s.lockedTill = now + kLockS; cancel(s); return V_LOCKED; }
    if (s.tries >= kTriesPerCode) cancel(s);
    return V_BAD;
}

// Bearer token check: "Bearer <token>". An empty token never matches.
inline bool bearerOk(const char* header, const char* token) {
    if (!header || !token || !token[0]) return false;
    if (strncmp(header, "Bearer ", 7) != 0) return false;
    return equalCT(header + 7, token);
}

// 32 hex chars from 16 random bytes; out must hold 33.
inline void tokenFromBytes(const uint8_t* b, char* out) {
    static const char hex[] = "0123456789abcdef";
    for (int i = 0; i < 16; i++) { out[i*2] = hex[b[i] >> 4]; out[i*2+1] = hex[b[i] & 15]; }
    out[32] = '\0';
}

} // namespace Pair
