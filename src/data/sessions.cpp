#include "sessions.h"
#include "attention.h"

namespace SessionsStore {

static Sessions::List s_list;
static uint32_t       s_rev = 1;

const Sessions::List& get() { return s_list; }
uint32_t revision()         { return s_rev; }

bool putJson(JsonVariantConst d) {
    if (!Sessions::fromJson(d, AttentionQueue::now(), s_list)) return false;
    s_rev++;
    return true;
}

bool visible() {
    return Sessions::visible(s_list, AttentionQueue::now());
}

}  // namespace SessionsStore
