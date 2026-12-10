#pragma once
// Device-side owner of the Market quotes (see market_core.h). RAM only: a
// reboot or a change of the symbol list empties the screen until the Hub
// sends again.
#include "market_core.h"

namespace MarketStore {
    const Market::Quotes& quotes();

    // false when the body is refused; the stored quotes are then left as they were.
    bool put(JsonVariantConst d);

    // The symbol list changed: drop what was stored.
    void clear();
}
