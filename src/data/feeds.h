#pragma once
// Device-side owners of the Hub feeds (see feeds_core.h). RAM only: nothing
// here is saved to config.json, a reboot empties all four screens.
#include "feeds_core.h"

namespace FeedStore {
    const Feeds::Spend&   spend();
    const Feeds::Workers& workers();
    const Feeds::Pc&      pc();
    const Feeds::Agenda&  agenda();

    // Each returns false when the body is refused; the stored data is then
    // left as it was. A valid body replaces that screen's data entirely.
    bool putSpend(JsonVariantConst d);
    bool putWorkers(JsonVariantConst d);
    bool putPc(JsonVariantConst d);
    bool putAgenda(JsonVariantConst d);   // {"none":true} clears it
}
