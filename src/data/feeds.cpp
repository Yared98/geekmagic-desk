#include <Arduino.h>
#include "feeds.h"

namespace FeedStore {

static Feeds::Spend   s_spend;
static Feeds::Workers s_workers;
static Feeds::Pc      s_pc;
static Feeds::Agenda  s_agenda;

const Feeds::Spend&   spend()   { return s_spend; }
const Feeds::Workers& workers() { return s_workers; }
const Feeds::Pc&      pc()      { return s_pc; }
const Feeds::Agenda&  agenda()  { return s_agenda; }

bool putSpend(JsonVariantConst d) {
    Feeds::Spend s;
    if (!Feeds::parseSpend(d, s)) return false;
    s.recvMs = millis();
    s_spend = s;
    return true;
}

bool putWorkers(JsonVariantConst d) {
    Feeds::Workers w;
    if (!Feeds::parseWorkers(d, w)) return false;
    w.recvMs = millis();
    s_workers = w;
    return true;
}

bool putPc(JsonVariantConst d) {
    Feeds::Pc p;
    if (!Feeds::parsePc(d, p)) return false;
    p.recvMs = millis();
    s_pc = p;
    return true;
}

bool putAgenda(JsonVariantConst d) {
    Feeds::Agenda a;
    bool none = false;
    if (!Feeds::parseAgenda(d, a, none)) return false;
    s_agenda = a;
    return true;
}

}  // namespace FeedStore
