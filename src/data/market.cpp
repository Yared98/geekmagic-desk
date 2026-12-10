#include <Arduino.h>
#include "market.h"

namespace MarketStore {

static Market::Quotes s_quotes;

const Market::Quotes& quotes() { return s_quotes; }

bool put(JsonVariantConst d) {
    Market::Quotes q;
    if (!Market::parseQuotes(d, q)) return false;
    q.recvMs = millis();
    s_quotes = q;
    return true;
}

void clear() { s_quotes = Market::Quotes(); }

}  // namespace MarketStore
