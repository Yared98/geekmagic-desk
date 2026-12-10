#pragma once
// Device-side owner of the Hub sessions list (see sessions_core.h).
#include "sessions_core.h"

namespace SessionsStore {
    const Sessions::List& get();
    bool     putJson(JsonVariantConst d);
    bool     visible();
    uint32_t revision();
}
