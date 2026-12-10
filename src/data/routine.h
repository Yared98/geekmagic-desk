#pragma once
// Device-side owner of Routine::State (see routine_core.h for pure rules).
#include "routine_core.h"
#include "storage.h"

namespace RoutineState {
    Routine::State& get();

    // Epoch seconds once NTP is synced; uptime seconds before that.
    uint32_t now();

    // Sync persisted routine fields (note, meeting, countdown) <-> Settings.
    void syncFromSettings(const Settings& s);
    void syncToSettings(Settings& s);
}
