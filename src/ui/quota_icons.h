#pragma once
#include <stdint.h>

// One icon per quota source on the Quotas screen (16x16, drawn at `scale`).
namespace QuotaIcon {
    enum Id : uint8_t { SPARK = 0, TERM, SPARKLE, BOT, NONE = 0xFF };   // Claude, Codex, agy Gemini, agy Claude/GPT
    void draw(int x, int y, uint8_t id, uint16_t color, int scale = 1);
}
