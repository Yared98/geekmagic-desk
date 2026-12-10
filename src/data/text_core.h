#pragma once
// UTF-8 text rules for what the device draws (pure, tested in `native`).
//
// The shipped VLW fonts carry ASCII 0x20-0x7E, U+00B0 and U+00B7 and the
// Portuguese/Spanish set in `ACCENTS` of tools/genfonts.py. Text that arrives
// from outside (push cards, hook messages, Hub feeds, the routine note) goes
// through `copy()`: supported characters stay UTF-8, other Latin letters fold
// to their base letter, a few typographic marks become ASCII, emoji and
// joiners are dropped, anything else becomes '?'. A character is never split
// at the buffer limit.
#include <stddef.h>
#include <stdint.h>
#include <string.h>

namespace Text {

// Same list as ACCENTS in tools/genfonts.py (kept in sync by a native test).
static const char kAccents[] =
    "\xC3\x80\xC3\x81\xC3\x82\xC3\x83\xC3\x84\xC3\x87\xC3\x88\xC3\x89\xC3\x8A"
    "\xC3\x8B\xC3\x8D\xC3\x8E\xC3\x8F\xC3\x91\xC3\x93\xC3\x94\xC3\x95\xC3\x96"
    "\xC3\x9A\xC3\x9B\xC3\x9C"                                    // ÀÁÂÃÄÇÈÉÊËÍÎÏÑÓÔÕÖÚÛÜ
    "\xC3\xA0\xC3\xA1\xC3\xA2\xC3\xA3\xC3\xA4\xC3\xA7\xC3\xA8\xC3\xA9\xC3\xAA"
    "\xC3\xAB\xC3\xAD\xC3\xAE\xC3\xAF\xC3\xB1\xC3\xB3\xC3\xB4\xC3\xB5\xC3\xB6"
    "\xC3\xBA\xC3\xBB\xC3\xBC"                                    // àáâãäçèéêëíîïñóôõöúûü
    "\xC2\xAA\xC2\xBA\xC2\xAB\xC2\xBB\xC2\xA1\xC2\xBF";           // ª º « » ¡ ¿

// Bit i set = U+00C0+i (and U+00E0+i) has a glyph.
static const uint32_t kLetterMask = 0x1C7AEF9FUL;

inline bool glyphOk(uint32_t cp) {
    if (cp >= 0x20 && cp <= 0x7E) return true;
    switch (cp) {
        case 0xB0: case 0xB7: case 0xAA: case 0xBA:
        case 0xAB: case 0xBB: case 0xA1: case 0xBF: return true;
        default: break;
    }
    if (cp >= 0xC0 && cp <= 0xFF && cp != 0xD7 && cp != 0xF7)
        return (kLetterMask >> (cp & 0x1F)) & 1;
    return false;
}

// ASCII stand-in for a character without a glyph, or nullptr. A switch, not
// a table: the ESP8266 keeps const tables in RAM.
inline const char* fold(uint32_t cp) {
    switch (cp) {
        case 0xC5: return "A";   case 0xE5: return "a";
        case 0xC6: return "AE";  case 0xE6: return "ae";
        case 0xCC: return "I";   case 0xEC: return "i";
        case 0xD0: return "D";   case 0xF0: return "d";
        case 0xD2: case 0xD8: return "O";
        case 0xF2: case 0xF8: return "o";
        case 0xD9: return "U";   case 0xF9: return "u";
        case 0xDD: return "Y";   case 0xFD: case 0xFF: return "y";
        case 0xDE: return "TH";  case 0xFE: return "th";
        case 0xDF: return "ss";
        case 0xD7: return "x";   case 0xF7: return "/";
        case 0x09: case 0x0A: case 0x0D: case 0xA0: case 0x2002: case 0x2003:
        case 0x2009: case 0x202F: return " ";
        case 0x2010: case 0x2011: case 0x2012: case 0x2013: case 0x2014:
        case 0x2212: return "-";
        case 0x2018: case 0x2019: case 0x201A: case 0x2032: return "'";
        case 0x201C: case 0x201D: case 0x201E: case 0x2033: return "\"";
        case 0x2022: case 0x2027: return "\xC2\xB7";
        case 0x2026: return "...";
        case 0x2192: return "->";
        case 0x2190: return "<-";
        default: return nullptr;
    }
}

// Characters dropped without a trace: emoji, variation selectors, joiners.
inline bool dropped(uint32_t cp) {
    return cp >= 0x1F000 || (cp >= 0xFE00 && cp <= 0xFE0F) ||
           (cp >= 0x200B && cp <= 0x200D) || cp == 0x2060 || cp == 0xFEFF ||
           (cp >= 0x2600 && cp <= 0x27BF);   // misc symbols and dingbats
}

// Decode one UTF-8 character at s (s[0] != 0). Returns its byte length and
// sets cp; an invalid or truncated sequence returns 1 with cp = 0xFFFD.
inline size_t decode(const char* s, uint32_t& cp) {
    const uint8_t c = (uint8_t)s[0];
    if (c < 0x80) { cp = c; return 1; }
    size_t len; uint32_t v, min;
    if      ((c & 0xE0) == 0xC0) { len = 2; v = c & 0x1F; min = 0x80; }
    else if ((c & 0xF0) == 0xE0) { len = 3; v = c & 0x0F; min = 0x800; }
    else if ((c & 0xF8) == 0xF0) { len = 4; v = c & 0x07; min = 0x10000; }
    else { cp = 0xFFFD; return 1; }
    for (size_t i = 1; i < len; i++) {
        const uint8_t d = (uint8_t)s[i];
        if ((d & 0xC0) != 0x80) { cp = 0xFFFD; return 1; }   // also stops at '\0'
        v = (v << 6) | (d & 0x3F);
    }
    if (v < min || v > 0x10FFFF || (v >= 0xD800 && v <= 0xDFFF)) { cp = 0xFFFD; return 1; }
    cp = v;
    return len;
}

// Clean copy into dst (cap bytes incl. '\0'); see the file comment.
inline void copy(char* dst, size_t cap, const char* src) {
    if (!cap) return;
    size_t n = 0;
    while (src && *src) {
        uint32_t cp;
        const size_t len = decode(src, cp);
        const char* out = src;
        size_t outLen = len;
        if (!glyphOk(cp)) {
            if (dropped(cp)) { src += len; continue; }
            const char* f = fold(cp);
            out = f ? f : "?";
            outLen = strlen(out);
        }
        if (n + outLen >= cap) break;
        memcpy(dst + n, out, outLen);
        n += outLen;
        src += len;
    }
    dst[n] = '\0';
}

// Remove the last character of s (length n > 0), never leaving half of a
// multibyte sequence. Returns the new length.
inline size_t dropLast(char* s, size_t n) {
    if (!n) return 0;
    n--;
    while (n > 0 && ((uint8_t)s[n] & 0xC0) == 0x80) n--;
    s[n] = '\0';
    return n;
}

// True when byte i of s starts a character (or is the terminator).
inline bool isBoundary(const char* s, size_t i) {
    return ((uint8_t)s[i] & 0xC0) != 0x80;
}

// Upper-case in place: a-z and the accented lower-case letters (U+00E0..FE,
// except U+00F7). ÿ, ª and º stay as they are.
inline void upper(char* s) {
    for (uint8_t* p = (uint8_t*)s; *p; p++) {
        if (*p >= 'a' && *p <= 'z') *p -= 32;
        else if (*p == 0xC3 && p[1] >= 0xA0 && p[1] <= 0xBE && p[1] != 0xB7) { p[1] -= 0x20; p++; }
    }
}

}  // namespace Text
