#include "routine.h"
#include <Arduino.h>
#include <time.h>

namespace RoutineState {

static Routine::State s_state;

Routine::State& get() { return s_state; }

uint32_t now() {
    time_t t = time(nullptr);
    if (t > 1000000000L) {
        uint32_t epoch = (uint32_t)t;
        if (s_state.mode != Routine::M_OFF && s_state.endsAt < 1000000000UL) {
            uint32_t up = millis() / 1000;
            uint32_t delta = epoch > up ? (epoch - up) : 0;
            s_state.startedAt += delta;
            s_state.endsAt    += delta;
        }
        return epoch;
    }
    return millis() / 1000;
}

void syncFromSettings(const Settings& s) {
    Routine::setNote(s_state, s.routineNote.c_str());
    Routine::setMeeting(s_state, s.meetingMode);
    Routine::setCountdown(s_state, s.countdownLabel.c_str(), s.countdownAt);
}

void syncToSettings(Settings& s) {
    s.routineNote    = s_state.note;
    s.meetingMode    = s_state.meeting;
    s.countdownLabel = s_state.countdown.label;
    s.countdownAt    = s_state.countdown.at;
}

}  // namespace RoutineState
