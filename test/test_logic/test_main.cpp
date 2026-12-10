// Host tests for glimmer's pure logic: Hub limits, fetch policy, time
// parsing, history pace/trend and the night window. Run: pio test -e native
#include <unity.h>
#include <ArduinoJson.h>
#include "limits_core.h"
#include "fetch_policy.h"
#include "history_core.h"
#include "night_core.h"
#include "timeutil.h"
#include "attention_core.h"
#include "attention_json.h"
#include "sessions_core.h"
#include "pair_core.h"
#include "routine_core.h"
#include "feeds_core.h"
#include "pet_core.h"
#include "market_core.h"
#include "home_clock_core.h"

void setUp() {}
void tearDown() {}

static const time_t T0 = 1790000000;   // 2026-09-21, an arbitrary synced "now"

// ── Hub limits (POST /api/desk/limits, docs/FASE3.md §1) ────────────────────

static const time_t T1 = T0 + 1000;    // "now" on the device, after the Hub's readings

static bool putJson(const char* json, time_t now, ClaudeData& cl, CodexData& cx, AgyData& agy) {
    JsonDocument doc;
    TEST_ASSERT_FALSE(deserializeJson(doc, json));
    return Limits::put(doc.as<JsonVariantConst>(), now, cl, cx, agy).ok;
}

void test_limits_put_maps_every_provider() {
    const char* json = R"({
      "claude": {"at": 1790000000, "five": {"left": 39, "reset": 1790010000}, "week": {"left": 35.5, "reset": 1790500000}},
      "codex":  {"at": 1790000100, "five": {"left": 60}, "week": {"left": 12, "reset": 1790600000}},
      "agy": {"at": 1790000200, "fam": [
        {"name": "gemini", "five": {"left": 80, "reset": 1790009000}, "week": {"left": 50}},
        {"name": "CL/GPT", "five": {"left": 10, "reset": 1790009000}}]}
    })";
    ClaudeData cl; CodexData cx; AgyData agy;
    TEST_ASSERT_TRUE(putJson(json, T1, cl, cx, agy));
    TEST_ASSERT_TRUE(cl.valid);
    TEST_ASSERT_EQUAL(Cred::OK, cl.cred);
    TEST_ASSERT_EQUAL_FLOAT(39.0f, cl.sessionPct);
    TEST_ASSERT_EQUAL_FLOAT(35.5f, cl.weeklyPct);
    TEST_ASSERT_EQUAL(1790010000, cl.sessionReset);
    TEST_ASSERT_EQUAL(1790000000, cl.lastOk);
    TEST_ASSERT_EQUAL_FLOAT(60.0f, cx.primaryPct);
    TEST_ASSERT_EQUAL(0, cx.primaryReset);                      // no reset known
    TEST_ASSERT_EQUAL(18000, cx.primaryWinSec);
    TEST_ASSERT_EQUAL(604800, cx.secondaryWinSec);
    TEST_ASSERT_EQUAL_FLOAT(12.0f, cx.secondaryPct);
    TEST_ASSERT_EQUAL(1790000100, cx.lastOk);
    TEST_ASSERT_EQUAL(2, agy.count);
    TEST_ASSERT_EQUAL_STRING("GEMINI", agy.fam[0].name);
    TEST_ASSERT_EQUAL_FLOAT(80.0f, agy.fam[0].fiveLeft);
    TEST_ASSERT_EQUAL_STRING("CL/GPT", agy.fam[1].name);
    TEST_ASSERT_EQUAL_FLOAT(-1.0f, agy.fam[1].weekLeft);        // window not reported
    TEST_ASSERT_EQUAL(1790000200, agy.lastOk);
}

void test_limits_bad_piece_refuses_the_whole_body() {
    ClaudeData cl; CodexData cx; AgyData agy;
    TEST_ASSERT_TRUE(putJson(R"({"claude":{"at":1790000000,"five":{"left":39}}})", T1, cl, cx, agy));
    // A good claude piece next to a codex left of 120: nothing is applied.
    TEST_ASSERT_FALSE(putJson(R"({"claude":{"at":1790000500,"five":{"left":40}},
                                 "codex":{"five":{"left":120}}})", T1, cl, cx, agy));
    TEST_ASSERT_FALSE(putJson(R"({"claude":{"five":{"left":"50"}}})", T1, cl, cx, agy));
    TEST_ASSERT_FALSE(putJson(R"({"agy":{"fam":[{"name":"X","five":{"left":-1}}]}})", T1, cl, cx, agy));
    TEST_ASSERT_FALSE(putJson(R"([1,2])", T1, cl, cx, agy));
    TEST_ASSERT_EQUAL_FLOAT(39.0f, cl.sessionPct);
    TEST_ASSERT_EQUAL(1790000000, cl.lastOk);
    TEST_ASSERT_FALSE(cx.valid);
    TEST_ASSERT_FALSE(agy.valid);
}

void test_limits_missing_provider_keeps_what_the_device_has() {
    ClaudeData cl; CodexData cx; AgyData agy;
    TEST_ASSERT_TRUE(putJson(R"({"claude":{"at":1790000000,"five":{"left":39}},
                                 "codex":{"at":1790000000,"five":{"left":60}}})", T1, cl, cx, agy));
    TEST_ASSERT_TRUE(putJson(R"({"agy":{"at":1790000100,"fam":[{"name":"GEMINI","week":{"left":7}}]}})",
                             T1, cl, cx, agy));
    TEST_ASSERT_EQUAL_FLOAT(39.0f, cl.sessionPct);
    TEST_ASSERT_EQUAL_FLOAT(-1.0f, cl.weeklyPct);               // absent window stays -1
    TEST_ASSERT_EQUAL_FLOAT(60.0f, cx.primaryPct);
    TEST_ASSERT_EQUAL_FLOAT(7.0f, agy.fam[0].weekLeft);
}

void test_limits_agy_names_and_family_cap() {
    ClaudeData cl; CodexData cx; AgyData agy;
    TEST_ASSERT_TRUE(putJson(R"({"agy":{"at":1790000000,"fam":[
        {"name":"  gemini long name","five":{"left":1}},
        {"name":"b","five":{"left":2}},
        {"name":"c","five":{"left":3}},
        {"name":"d","five":{"left":4}}]}})", T1, cl, cx, agy));
    TEST_ASSERT_EQUAL(3, agy.count);                            // more than 3: cut
    TEST_ASSERT_EQUAL_STRING("GEMINI LON", agy.fam[0].name);    // trimmed, upper, <= 10
    TEST_ASSERT_EQUAL_STRING("B", agy.fam[1].name);
}

void test_limits_future_reading_clamped_and_staleness_hour() {
    ClaudeData cl; CodexData cx; AgyData agy;
    TEST_ASSERT_TRUE(putJson(R"({"claude":{"at":1790999999,"five":{"left":5}}})", T1, cl, cx, agy));
    TEST_ASSERT_EQUAL(T1, cl.lastOk);                           // PC clock ahead: clamp to now
    TEST_ASSERT_FALSE(Limits::isStale(T1, T1 + 3600));
    TEST_ASSERT_TRUE(Limits::isStale(T1, T1 + 3601));
    TEST_ASSERT_FALSE(Limits::isStale(0, T1));                  // never received
    TEST_ASSERT_FALSE(Limits::isStale(T1, 1000));               // clock not synced
}

void test_limits_get_shape_and_age() {
    ClaudeData cl; CodexData cx; AgyData agy;
    TEST_ASSERT_TRUE(putJson(R"({"claude":{"at":1790000000,"five":{"left":39,"reset":1790010000}}})",
                             T1, cl, cx, agy));
    JsonDocument out;
    Limits::toJson(cl, cx, agy, T1 + 120, out.to<JsonObject>());
    TEST_ASSERT_EQUAL(39, out["claude"]["five"]["left"].as<int>());
    TEST_ASSERT_EQUAL(1790010000, out["claude"]["five"]["reset"].as<long>());
    TEST_ASSERT_EQUAL(1120, out["claude"]["age_s"].as<int>());
    TEST_ASSERT_TRUE(out["claude"]["week"].isNull());           // not reported: omitted
    TEST_ASSERT_TRUE(out["codex"].isNull());                    // no data: left out
    TEST_ASSERT_TRUE(out["agy"].isNull());
}

// ── Time ────────────────────────────────────────────────────────────────────

void test_iso8601_variants() {
    time_t base = TimeUtil::epochUtc(2026, 9, 21, 10, 0, 0);
    TEST_ASSERT_EQUAL(base, TimeUtil::parseIso8601("2026-09-21T10:00:00Z"));
    TEST_ASSERT_EQUAL(base, TimeUtil::parseIso8601("2026-09-21T10:00:00.123456+00:00"));
    TEST_ASSERT_EQUAL(base, TimeUtil::parseIso8601("2026-09-21T15:30:00+05:30"));
    TEST_ASSERT_EQUAL(0, TimeUtil::parseIso8601("garbage"));
    TEST_ASSERT_EQUAL(0, TimeUtil::epochUtc(1970, 1, 1, 0, 0, 0));
}

// ── Fetch policy ────────────────────────────────────────────────────────────

void test_backoff_steps_and_cap() {
    FetchPolicy::State st;
    uint32_t expect[] = {60, 120, 240, 300, 300};
    for (uint32_t e : expect) { FetchPolicy::onFailure(st, -1, -1); TEST_ASSERT_EQUAL_UINT32(e, st.waitS); }
    FetchPolicy::onSuccess(st, T0);
    TEST_ASSERT_EQUAL(0, st.fails);
    TEST_ASSERT_EQUAL_UINT32(0, st.waitS);
    TEST_ASSERT_EQUAL(T0, st.lastOk);
}

void test_auth_latch_needs_two_consecutive() {
    FetchPolicy::State st;
    FetchPolicy::onFailure(st, 403, -1);
    TEST_ASSERT_FALSE(st.authLatched);
    FetchPolicy::onFailure(st, 500, -1);          // a non-auth error breaks the streak
    FetchPolicy::onFailure(st, 401, -1);
    TEST_ASSERT_FALSE(st.authLatched);
    FetchPolicy::onFailure(st, 401, -1);
    TEST_ASSERT_TRUE(st.authLatched);
    TEST_ASSERT_TRUE(FetchPolicy::shouldSurface(st));
    FetchPolicy::onSuccess(st, T0);
    TEST_ASSERT_FALSE(st.authLatched);
}

void test_silent_failures_before_surfacing() {
    FetchPolicy::State st;
    FetchPolicy::onFailure(st, -1, -1);
    FetchPolicy::onFailure(st, -1, -1);
    TEST_ASSERT_FALSE(FetchPolicy::shouldSurface(st));
    FetchPolicy::onFailure(st, -1, -1);
    TEST_ASSERT_TRUE(FetchPolicy::shouldSurface(st));
}

void test_retry_after_seconds_date_and_cap() {
    TEST_ASSERT_EQUAL(-1, FetchPolicy::retryAfterSec("", T0));
    TEST_ASSERT_EQUAL(120, FetchPolicy::retryAfterSec("120", T0));
    TEST_ASSERT_EQUAL(6 * 3600, FetchPolicy::retryAfterSec("999999", T0));
    time_t at = TimeUtil::parseHttpDate("Wed, 21 Oct 2015 07:28:00 GMT");
    TEST_ASSERT_EQUAL(TimeUtil::epochUtc(2015, 10, 21, 7, 28, 0), at);
    TEST_ASSERT_EQUAL(600, FetchPolicy::retryAfterSec("Wed, 21 Oct 2015 07:28:00 GMT", at - 600));
    TEST_ASSERT_EQUAL(-1, FetchPolicy::retryAfterSec("Someday", T0));

    FetchPolicy::State st;                          // Retry-After beats a shorter backoff step
    FetchPolicy::onFailure(st, 429, 900);
    TEST_ASSERT_EQUAL_UINT32(900, st.waitS);
}

// ── History ─────────────────────────────────────────────────────────────────

static History::Ring ring;

void test_history_slot_tag_rejects_previous_lap() {
    History::clear(ring);
    History::record(ring, T0, History::CODEX_WEEK, 80);
    uint32_t h = (uint32_t)(T0 / 3600);
    TEST_ASSERT_EQUAL_INT8(80, History::at(ring, h, History::CODEX_WEEK));
    TEST_ASSERT_EQUAL_INT8(-1, History::at(ring, h + History::kSlots, History::CODEX_WEEK));
    TEST_ASSERT_EQUAL_INT8(-1, History::at(ring, h, History::CLAUDE_WEEK));
}

void test_history_last_reading() {
    History::clear(ring);
    TEST_ASSERT_EQUAL(0, History::lastReading(ring, History::CODEX_WEEK, T0));
    History::record(ring, T0 - 30 * 3600, History::CODEX_WEEK, 40);
    History::record(ring, T0 - 5 * 3600,  History::CODEX_WEEK, 30);
    TEST_ASSERT_EQUAL((T0 / 3600 - 5) * 3600, History::lastReading(ring, History::CODEX_WEEK, T0));
    TEST_ASSERT_EQUAL(0, History::lastReading(ring, History::CLAUDE_WEEK, T0));
}

void test_pace_empty_before_reset() {
    History::clear(ring);
    // 10 points per hour over the last 4 hours: 90 → 50.
    for (int i = 4; i >= 1; i--) History::record(ring, T0 - i * 3600, History::CLAUDE_WEEK, 50 + i * 10);
    History::Pace p = History::pace(ring, History::CLAUDE_WEEK, 50, T0, T0 + 24 * 3600);
    TEST_ASSERT_EQUAL(History::Pace::EMPTY, p.kind);
    TEST_ASSERT_INT_WITHIN(60, 5 * 3600, p.sec);     // 50 left at 10/h ≈ 5 h
    char buf[24]; History::paceText(p, buf, sizeof(buf));
    TEST_ASSERT_EQUAL_STRING("EMPTY IN 5H", buf);
}

void test_pace_lasts_until_reset() {
    History::clear(ring);
    for (int i = 4; i >= 1; i--) History::record(ring, T0 - i * 3600, History::CLAUDE_WEEK, 80 + i);
    History::Pace p = History::pace(ring, History::CLAUDE_WEEK, 80, T0, T0 + 10 * 3600);
    TEST_ASSERT_EQUAL(History::Pace::AT_RESET, p.kind);
    TEST_ASSERT_EQUAL(70, p.pct);                    // 1 point/h for 10 h
    char buf[24]; History::paceText(p, buf, sizeof(buf));
    TEST_ASSERT_EQUAL_STRING("~70% AT RESET", buf);
}

void test_pace_stops_at_window_reset_and_needs_span() {
    History::clear(ring);
    History::record(ring, T0 - 5 * 3600, History::CODEX_WEEK, 5);    // previous window
    History::record(ring, T0 - 1 * 3600, History::CODEX_WEEK, 100);  // after the reset
    History::Pace p = History::pace(ring, History::CODEX_WEEK, 98, T0, T0 + 3 * 86400);
    TEST_ASSERT_EQUAL(History::Pace::NONE, p.kind);  // only 1 h in this window
}

void test_trend_sums_drops_and_skips_resets() {
    History::clear(ring);
    // Today (UTC): 100 → 90 → 95 (reset, ignored) → 80 = 10 + 15 = 25 used.
    time_t day0 = (T0 / 86400) * 86400;              // today's UTC midnight
    time_t now  = day0 + 12 * 3600;
    History::record(ring, day0 + 1 * 3600, History::CLAUDE_WEEK, 100);
    History::record(ring, day0 + 2 * 3600, History::CLAUDE_WEEK, 90);
    History::record(ring, day0 + 3 * 3600, History::CLAUDE_WEEK, 95);
    History::record(ring, day0 + 4 * 3600, History::CLAUDE_WEEK, 80);
    // Yesterday: 60 → 20 = 40 used (the heaviest day).
    History::record(ring, day0 - 20 * 3600, History::CLAUDE_WEEK, 60);
    History::record(ring, day0 - 10 * 3600, History::CLAUDE_WEEK, 20);
    History::Trend t = History::trend(ring, History::CLAUDE_WEEK, now, 0);
    TEST_ASSERT_TRUE(t.have[6]);
    TEST_ASSERT_EQUAL_FLOAT(25.0f, t.burn[6]);
    TEST_ASSERT_EQUAL_FLOAT(40.0f, t.burn[5]);
    TEST_ASSERT_EQUAL(5, t.heaviest);
    TEST_ASSERT_FALSE(t.have[0]);
}

// ── Credential state ────────────────────────────────────────────────────────

void test_markup_403_blocks_but_never_latches_auth() {
    FetchPolicy::State st;
    FetchPolicy::onFailure(st, 403, -1, true);
    FetchPolicy::onFailure(st, 403, -1, true);
    FetchPolicy::onFailure(st, 403, -1, true);
    TEST_ASSERT_FALSE(st.authLatched);
    TEST_ASSERT_TRUE(FetchPolicy::blocked(st));
    TEST_ASSERT_TRUE(st.waitS >= FetchPolicy::kBlockedWaitS);
    TEST_ASSERT_EQUAL(Cred::BLOCKED, CredState::derive(true, st, 0, T0, true));
    // A JSON 403 after the challenges starts the auth count from scratch.
    FetchPolicy::onFailure(st, 403, -1, false);
    TEST_ASSERT_FALSE(FetchPolicy::blocked(st));
    TEST_ASSERT_FALSE(st.authLatched);
}

void test_jwt_exp_decode() {
    TEST_ASSERT_EQUAL(1790000000,
        CredState::jwtExp("eyJhbGciOiJub25lIn0.eyJzdWIiOiJ1LTEiLCJleHAiOjE3OTAwMDAwMDAsImlhdCI6MTc4OTAwMDAwMH0.sig"));
    TEST_ASSERT_EQUAL(1790003600,
        CredState::jwtExp("eyJhbGciOiJub25lIn0.eyJodHRwczovL2FwaS5vcGVuYWkuY29tL2F1dGgiOnsieCI6MX0sImV4cCI6MTc5MDAwMzYwMH0.s"));
    // Regression: real access tokens carry 1-2 KB of claims with `exp` near
    // the end, after an "expires_in" decoy. A bounded buffer missed it.
    static const char kLong[] =
    "eyJhbGciOiJSUzI1NiJ9.eyJodHRwczovL2FwaS5vcGVuYWkuY29tL3Byb2ZpbGUiOnsiZW1haWwiOiJ4eHh4eHh4e"
    "Hh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh"
    "4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4e"
    "Hh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh"
    "4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4e"
    "Hh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh"
    "4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4In0sInNjcCI6WyJhY"
    "WFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWF"
    "hYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhY"
    "WFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWF"
    "hYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhY"
    "WFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWEiLCJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJ"
    "iYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiY"
    "mJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJ"
    "iYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiY"
    "mJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmIiXSwiZXh"
    "waXJlc19pbiI6OTk5LCJleHAiOjE3NTQyNTE4Njl9.sig";
    TEST_ASSERT_TRUE(strlen(kLong) > 1400);
    TEST_ASSERT_EQUAL(1754251869, CredState::jwtExp(kLong));
    TEST_ASSERT_EQUAL(0, CredState::jwtExp("sk-ant-sid02-not-a-jwt"));
    TEST_ASSERT_EQUAL(0, CredState::jwtExp("a.b"));
    TEST_ASSERT_EQUAL(0, CredState::jwtExp(""));
}

void test_cred_derivation_order() {
    FetchPolicy::State ok;
    TEST_ASSERT_EQUAL(Cred::NOT_SET,  CredState::derive(false, ok, 0, T0, false));
    TEST_ASSERT_EQUAL(Cred::CHECKING, CredState::derive(true,  ok, 0, T0, false));
    TEST_ASSERT_EQUAL(Cred::OK,       CredState::derive(true,  ok, 0, T0, true));
    TEST_ASSERT_EQUAL(Cred::EXPIRING, CredState::derive(true,  ok, T0 + 3600, T0, true));
    TEST_ASSERT_EQUAL(Cred::OK,       CredState::derive(true,  ok, T0 + 30L * 86400L, T0, true));
    TEST_ASSERT_EQUAL(Cred::EXPIRED,  CredState::derive(true,  ok, T0 - 1, T0, true));
    FetchPolicy::State rej;
    FetchPolicy::onFailure(rej, 401, -1);
    FetchPolicy::onFailure(rej, 401, -1);
    TEST_ASSERT_EQUAL(Cred::REJECTED, CredState::derive(true, rej, 0, T0, true));
    // Our own clock's verdict (expired JWT) outranks upstream's.
    TEST_ASSERT_EQUAL(Cred::EXPIRED,  CredState::derive(true, rej, T0 - 1, T0, true));
    TEST_ASSERT_TRUE(CredState::bad(Cred::BLOCKED));
    TEST_ASSERT_FALSE(CredState::bad(Cred::EXPIRING));
}

void test_cred_meta_labels() {
    char b[16];
    CredState::meta(Cred::EXPIRING, T0 + 2 * 86400L + 60, T0, b, sizeof(b));
    TEST_ASSERT_EQUAL_STRING("EXPIRES 2D", b);
    CredState::meta(Cred::REJECTED, 0, T0, b, sizeof(b));
    TEST_ASSERT_EQUAL_STRING("RE-AUTH", b);
    CredState::meta(Cred::OK, 0, T0, b, sizeof(b));
    TEST_ASSERT_EQUAL_STRING("", b);
}

void test_notice_rate_limit() {
    CredState::NoticeLog log;
    TEST_ASSERT_TRUE(CredState::noticeDue(log, CredState::NOTICE_BAD, T0));
    log.last[CredState::NOTICE_BAD] = T0;
    TEST_ASSERT_FALSE(CredState::noticeDue(log, CredState::NOTICE_BAD, T0 + 11 * 3600));
    TEST_ASSERT_TRUE (CredState::noticeDue(log, CredState::NOTICE_BAD, T0 + 12 * 3600));
    TEST_ASSERT_TRUE (CredState::noticeDue(log, CredState::NOTICE_EXPIRING, T0));
}

// ── Attention queue ─────────────────────────────────────────────────────────

static Attention::Item mk(const char* id, Attention::Kind k, uint32_t expires = 0) {
    Attention::Item it;
    snprintf(it.id, sizeof(it.id), "%s", id);
    it.kind = k;
    it.expires = expires;
    return it;
}

void test_attention_upsert_updates_in_place() {
    Attention::Queue q;
    bool fresh = false;
    Attention::Item a = mk("build", Attention::K_PROGRESS);
    a.progress = 10;
    TEST_ASSERT_TRUE(Attention::upsert(q, a, 100, &fresh) >= 0);
    TEST_ASSERT_TRUE(fresh);
    a.progress = 60;
    Attention::upsert(q, a, 200, &fresh);
    TEST_ASSERT_FALSE(fresh);                                 // same id → no new interruption
    TEST_ASSERT_EQUAL(1, Attention::count(q));
    int i = Attention::find(q, "build");
    TEST_ASSERT_EQUAL_INT8(60, q.items[i].progress);
    TEST_ASSERT_EQUAL_UINT32(100, q.items[i].created);       // age kept across updates
    // Escalation (progress → error) counts as fresh and restarts the age.
    Attention::upsert(q, mk("build", Attention::K_ERROR), 300, &fresh);
    TEST_ASSERT_TRUE(fresh);
    TEST_ASSERT_EQUAL_UINT32(300, q.items[i].created);
}

void test_attention_order_and_eviction() {
    Attention::Queue q;
    Attention::upsert(q, mk("i1", Attention::K_INFO), 1);
    Attention::upsert(q, mk("a1", Attention::K_APPROVAL), 2);
    Attention::upsert(q, mk("s1", Attention::K_SUCCESS), 3);
    Attention::upsert(q, mk("a0", Attention::K_APPROVAL), 4);
    Attention::upsert(q, mk("e1", Attention::K_ERROR), 5);
    int ord[Attention::kMax];
    TEST_ASSERT_EQUAL(5, Attention::ordered(q, ord));
    TEST_ASSERT_EQUAL_STRING("a1", q.items[ord[0]].id);       // oldest approval first
    TEST_ASSERT_EQUAL_STRING("a0", q.items[ord[1]].id);
    TEST_ASSERT_EQUAL_STRING("e1", q.items[ord[2]].id);
    TEST_ASSERT_EQUAL_STRING("i1", q.items[ord[4]].id);
    // Full: a warning evicts the info card.
    TEST_ASSERT_TRUE(Attention::upsert(q, mk("w1", Attention::K_WARNING), 6) >= 0);
    TEST_ASSERT_EQUAL(-1, Attention::find(q, "i1"));
    // Fill with approvals; an info card can then not get in.
    Attention::Queue full;
    for (int k = 0; k < Attention::kMax; k++) {
        char id[8]; snprintf(id, sizeof(id), "a%d", k);
        Attention::upsert(full, mk(id, Attention::K_APPROVAL), 10 + k);
    }
    TEST_ASSERT_EQUAL(-1, Attention::upsert(full, mk("x", Attention::K_ERROR), 20));
    TEST_ASSERT_EQUAL(Attention::kMax, Attention::countWaiting(full, 100));
}

void test_attention_expire_and_clear() {
    Attention::Queue q;
    Attention::upsert(q, mk("t", Attention::K_INFO, 50), 10);
    Attention::upsert(q, mk("forever", Attention::K_INFO, 0), 10);
    TEST_ASSERT_EQUAL(0, Attention::expire(q, 49));
    TEST_ASSERT_EQUAL(1, Attention::expire(q, 50));
    TEST_ASSERT_TRUE(Attention::clear(q, "forever"));
    TEST_ASSERT_FALSE(Attention::clear(q, "forever"));
    TEST_ASSERT_EQUAL(0, Attention::count(q));
}

void test_attention_holds_screen() {
    Attention::Item it = mk("x", Attention::K_INFO);
    it.used = true; it.interruptUntil = 130;
    TEST_ASSERT_TRUE(Attention::holdsScreen(it, 100, true));
    TEST_ASSERT_FALSE(Attention::holdsScreen(it, 130, true));
    it.display = Attention::SHOW_QUEUE;
    TEST_ASSERT_FALSE(Attention::holdsScreen(it, 100, true));  // queued: listed only
    Attention::Item ap = mk("y", Attention::K_APPROVAL);
    ap.used = true; ap.interruptUntil = 0;
    TEST_ASSERT_TRUE(Attention::holdsScreen(ap, 999, true));   // pinned until answered
    TEST_ASSERT_FALSE(Attention::holdsScreen(ap, 999, false));
}

void test_attention_hook_mapping() {
    Attention::Item it;
    Attention::HookEvent e;
    e.event = "Notification"; e.type = "permission_prompt";
    e.session = "abcdef0123456789"; e.cwd = "/Users/me/src/glimmer/";
    e.message = "Claude needs your permission to use Bash";
    TEST_ASSERT_EQUAL(Attention::HOOK_UPSERT,
        Attention::fromHook(Attention::AGENT_CLAUDE, e, false, 1800, 1000, it));
    TEST_ASSERT_EQUAL(Attention::K_APPROVAL, it.kind);
    TEST_ASSERT_EQUAL_STRING("claude:abcdef01", it.id);
    TEST_ASSERT_EQUAL_STRING("glimmer", it.project);
    TEST_ASSERT_EQUAL_STRING("wants to use Bash", it.body);
    TEST_ASSERT_EQUAL_UINT32(2800, it.expires);

    // Codex PermissionRequest with the command as detail.
    Attention::HookEvent c;
    c.event = "PermissionRequest"; c.session = "s1"; c.tool = "Bash"; c.detail = "pio run";
    Attention::fromHook(Attention::AGENT_CODEX, c, false, 1800, 1000, it);
    TEST_ASSERT_EQUAL(Attention::K_APPROVAL, it.kind);
    TEST_ASSERT_EQUAL_STRING("codex:s1", it.id);
    TEST_ASSERT_EQUAL_STRING("Bash: pio run", it.body);

    Attention::HookEvent idle; idle.event = "Notification"; idle.type = "idle_prompt"; idle.session = "s1";
    Attention::fromHook(Attention::AGENT_CLAUDE, idle, false, 1800, 1000, it);
    TEST_ASSERT_EQUAL(Attention::K_INPUT, it.kind);

    const char* clears[] = {"PostToolUse", "PostToolUseFailure", "UserPromptSubmit", "SessionEnd", "Stop"};
    for (const char* ev : clears) {
        Attention::HookEvent x; x.event = ev; x.session = "s1";
        TEST_ASSERT_EQUAL(Attention::HOOK_CLEAR,
            Attention::fromHook(Attention::AGENT_CLAUDE, x, false, 1800, 1000, it));
        TEST_ASSERT_EQUAL_STRING("claude:s1", it.id);
    }
    // Stop with done cards on → a short success card replacing the session's card.
    Attention::HookEvent stop; stop.event = "Stop"; stop.session = "s1";
    TEST_ASSERT_EQUAL(Attention::HOOK_UPSERT,
        Attention::fromHook(Attention::AGENT_CLAUDE, stop, true, 1800, 1000, it));
    TEST_ASSERT_EQUAL(Attention::K_SUCCESS, it.kind);
    TEST_ASSERT_EQUAL_UINT32(1020, it.expires);
    // Unrelated events do nothing.
    Attention::HookEvent pre; pre.event = "PreToolUse";
    TEST_ASSERT_EQUAL(Attention::HOOK_NONE,
        Attention::fromHook(Attention::AGENT_CLAUDE, pre, true, 1800, 1000, it));
}

void test_codex_stop_is_a_delayed_your_turn() {
    Attention::Item it, extra;
    Attention::HookEvent stop;
    stop.event = "Stop"; stop.session = "abcd1234-x"; stop.cwd = "/w/api";
    stop.message = "Which database should the migration target?";
    TEST_ASSERT_EQUAL(Attention::HOOK_UPSERT,
        Attention::fromHook(Attention::AGENT_CODEX, stop, false, 1800, 1000, it, &extra));
    TEST_ASSERT_EQUAL(Attention::K_INPUT, it.kind);
    TEST_ASSERT_EQUAL_STRING("codex:abcd1234", it.id);
    TEST_ASSERT_EQUAL_UINT32(1000 + Attention::kCodexIdleS, it.showAfter);
    TEST_ASSERT_FALSE(extra.used);                            // done cards off

    // Hidden for the first minute: not listed, not holding, not counted.
    Attention::Queue q;
    Attention::upsert(q, it, 1000);
    int ord[Attention::kMax];
    TEST_ASSERT_EQUAL(0, Attention::ordered(q, ord, 1030));
    TEST_ASSERT_EQUAL(0, Attention::countWaiting(q, 1030));
    TEST_ASSERT_FALSE(Attention::holdsScreen(q.items[0], 1030, true));
    TEST_ASSERT_EQUAL(1, Attention::ordered(q, ord, 1060));
    TEST_ASSERT_EQUAL(1, Attention::countWaiting(q, 1060));
    TEST_ASSERT_TRUE(Attention::holdsScreen(q.items[0], 1060, true));
    TEST_ASSERT_EQUAL(1, Attention::ordered(q, ord));       // unfiltered list still has it

    // A reply before then clears it — nothing ever shows.
    Attention::HookEvent reply; reply.event = "UserPromptSubmit"; reply.session = "abcd1234-x";
    Attention::Item c;
    TEST_ASSERT_EQUAL(Attention::HOOK_CLEAR,
        Attention::fromHook(Attention::AGENT_CODEX, reply, false, 1800, 1010, c));
    TEST_ASSERT_TRUE(Attention::clear(q, c.id));

    // Done cards on: a DONE card now, next to the delayed your-turn card.
    Attention::fromHook(Attention::AGENT_CODEX, stop, true, 1800, 1000, it, &extra);
    TEST_ASSERT_TRUE(extra.used);
    TEST_ASSERT_EQUAL(Attention::K_SUCCESS, extra.kind);
    TEST_ASSERT_EQUAL_STRING("codex:abcd1234:done", extra.id);
    TEST_ASSERT_EQUAL_UINT32(0, extra.showAfter);
    TEST_ASSERT_EQUAL(Attention::K_INPUT, it.kind);
}

void test_attention_json_legacy_and_new() {
    JsonDocument d;
    // Legacy /push body: colour → kind, duration holds the screen throughout.
    deserializeJson(d, R"({"title":"Build #2310","value":"passed","subtitle":"main","color":"mint","duration_s":45})");
    Attention::Item it;
    Attention::fromJson(d.as<JsonVariantConst>(), 1000, 1800, 7, it);
    TEST_ASSERT_EQUAL(Attention::K_SUCCESS, it.kind);
    TEST_ASSERT_EQUAL_STRING("push:7", it.id);
    TEST_ASSERT_EQUAL_STRING("passed", it.value);
    TEST_ASSERT_EQUAL_STRING("main", it.body);
    TEST_ASSERT_EQUAL_UINT32(1045, it.expires);
    TEST_ASSERT_EQUAL_UINT32(1045, it.interruptUntil);

    deserializeJson(d, R"({"id":"tests","kind":"progress","title":"TESTS","progress":64,"agent":"codex"})");
    Attention::fromJson(d.as<JsonVariantConst>(), 1000, 1800, 8, it);
    TEST_ASSERT_EQUAL_STRING("tests", it.id);
    TEST_ASSERT_EQUAL(Attention::SHOW_QUEUE, it.display);     // progress defaults to queue
    TEST_ASSERT_EQUAL_STRING("64%", it.value);
    TEST_ASSERT_EQUAL(Attention::AGENT_CODEX, it.agent);
    TEST_ASSERT_EQUAL_UINT32(1000 + 3600, it.expires);

    deserializeJson(d, R"({"title":"BLOCKED","kind":"approval","ttl_s":0})");
    Attention::fromJson(d.as<JsonVariantConst>(), 1000, 1800, 9, it);
    TEST_ASSERT_EQUAL_UINT32(0, it.expires);                  // until cleared
    TEST_ASSERT_EQUAL_UINT32(1000 + Attention::kInterruptS, it.interruptUntil);
}

void test_agent_table_roundtrip_and_unknown() {
    struct Row {
        Attention::Agent a;
        const char* name;
        const char* label;
        const char* phrase;
        uint16_t color;
    } rows[] = {
        {Attention::AGENT_OTHER,    "other",    "",         "Agent",    0x55BF},
        {Attention::AGENT_CLAUDE,   "claude",   "CLAUDE",   "Claude",   0xFA89},
        {Attention::AGENT_CODEX,    "codex",    "CODEX",    "Codex",    0xC43F},
        {Attention::AGENT_AGY,      "agy",      "AGY",      "agy",      0x8F2E},
        {Attention::AGENT_GEMINI,   "gemini",   "GEMINI",   "Gemini",   0x55BF},
        {Attention::AGENT_OPENCODE, "opencode", "OPENCODE", "OpenCode", 0xD676},
        {Attention::AGENT_GROK,     "grok",     "GROK",     "Grok Build", 0xFFBC},
    };
    for (const auto& r : rows) {
        TEST_ASSERT_EQUAL(r.a, Attention::agentFrom(r.name));
        TEST_ASSERT_EQUAL_STRING(r.name,   Attention::agentName(r.a));
        TEST_ASSERT_EQUAL_STRING(r.label,  Attention::agentLabel(r.a));
        TEST_ASSERT_EQUAL_STRING(r.phrase, Attention::agentPhrase(r.a));
        TEST_ASSERT_EQUAL_HEX16(r.color,   Attention::agentColor(r.a));
    }
    TEST_ASSERT_EQUAL(Attention::AGENT_OTHER, Attention::agentFrom("cursor"));
    TEST_ASSERT_EQUAL(Attention::AGENT_OTHER, Attention::agentFrom("CLAUDE"));
    TEST_ASSERT_EQUAL(Attention::AGENT_OTHER, Attention::agentFrom(""));
    TEST_ASSERT_EQUAL(Attention::AGENT_OTHER, Attention::agentFrom(nullptr));
    TEST_ASSERT_EQUAL_STRING("other", Attention::agentName((Attention::Agent)99));
}

void test_stop_for_non_claude_agents_vs_claude() {
    struct Case { Attention::Agent a; const char* idPrefix; const char* doneBody; } nonClaude[] = {
        {Attention::AGENT_AGY,      "agy:1f43f9ff",      "agy finished"},
        {Attention::AGENT_GEMINI,   "gemini:1f43f9ff",   "Gemini finished"},
        {Attention::AGENT_OPENCODE, "opencode:1f43f9ff", "OpenCode finished"},
    };
    Attention::HookEvent stop;
    stop.event = "Stop";
    stop.session = "1f43f9ff-aaaa-bbbb";
    stop.cwd = "C:\\Projetos\\demo";
    stop.message = "Waiting on next step";

    for (const auto& c : nonClaude) {
        Attention::Item it, extra;
        TEST_ASSERT_EQUAL(Attention::HOOK_UPSERT,
            Attention::fromHook(c.a, stop, false, 1800, 1000, it, &extra));
        TEST_ASSERT_EQUAL(Attention::K_INPUT, it.kind);
        TEST_ASSERT_EQUAL_STRING(c.idPrefix, it.id);
        TEST_ASSERT_EQUAL_STRING("demo", it.project);
        TEST_ASSERT_EQUAL_STRING("WAITING FOR YOU", it.title);
        TEST_ASSERT_EQUAL_STRING("Waiting on next step", it.body);
        TEST_ASSERT_EQUAL_UINT32(1000 + Attention::kCodexIdleS, it.showAfter);
        TEST_ASSERT_FALSE(extra.used);

        TEST_ASSERT_EQUAL(Attention::HOOK_UPSERT,
            Attention::fromHook(c.a, stop, true, 1800, 1000, it, &extra));
        TEST_ASSERT_TRUE(extra.used);
        TEST_ASSERT_EQUAL(Attention::K_SUCCESS, extra.kind);
        TEST_ASSERT_EQUAL_STRING("DONE", extra.title);
        TEST_ASSERT_EQUAL_STRING(c.doneBody, extra.body);
        TEST_ASSERT_EQUAL_UINT32(0, extra.showAfter);
    }

    // Claude Stop never turns into a 60 s hidden input card.
    Attention::Item cl, clExtra;
    TEST_ASSERT_EQUAL(Attention::HOOK_CLEAR,
        Attention::fromHook(Attention::AGENT_CLAUDE, stop, false, 1800, 1000, cl, &clExtra));
    TEST_ASSERT_FALSE(clExtra.used);
    TEST_ASSERT_EQUAL(Attention::HOOK_UPSERT,
        Attention::fromHook(Attention::AGENT_CLAUDE, stop, true, 1800, 1000, cl, &clExtra));
    TEST_ASSERT_EQUAL(Attention::K_SUCCESS, cl.kind);
    TEST_ASSERT_EQUAL_UINT32(0, cl.showAfter);
    TEST_ASSERT_EQUAL_STRING("Claude finished", cl.body);
    TEST_ASSERT_FALSE(clExtra.used);
}

void test_hook_error_and_backslash_basename() {
    char p[16];
    Attention::basename("C:\\Projetos\\geekmagic-desk\\", p, sizeof(p));
    TEST_ASSERT_EQUAL_STRING("geekmagic-desk", p);
    Attention::basename("C:\\Users\\dev\\api", p, sizeof(p));
    TEST_ASSERT_EQUAL_STRING("api", p);
    Attention::basename("C:\\work/mixed\\sub/", p, sizeof(p));
    TEST_ASSERT_EQUAL_STRING("sub", p);
    Attention::basename("standalone", p, sizeof(p));
    TEST_ASSERT_EQUAL_STRING("standalone", p);
    Attention::basename("", p, sizeof(p));
    TEST_ASSERT_EQUAL_STRING("", p);
    Attention::basename(nullptr, p, sizeof(p));
    TEST_ASSERT_EQUAL_STRING("", p);

    Attention::HookEvent err;
    err.event = "Error";
    err.session = "99887766-abcd";
    err.cwd = "C:\\Projetos\\hub-app\\";
    err.message = "MAX_TOKEN_BUDGET_EXCEEDED";
    Attention::Item it;
    TEST_ASSERT_EQUAL(Attention::HOOK_UPSERT,
        Attention::fromHook(Attention::AGENT_AGY, err, false, 1800, 2000, it));
    TEST_ASSERT_EQUAL(Attention::K_ERROR, it.kind);
    TEST_ASSERT_EQUAL(Attention::AGENT_AGY, it.agent);
    TEST_ASSERT_EQUAL_STRING("agy:99887766", it.id);
    TEST_ASSERT_EQUAL_STRING("hub-app", it.project);
    TEST_ASSERT_EQUAL_STRING("FAILED", it.title);
    TEST_ASSERT_EQUAL_STRING("MAX_TOKEN_BUDGET_EXCEEDED", it.body);
    TEST_ASSERT_EQUAL(Attention::SHOW_INTERRUPT, it.display);
    TEST_ASSERT_EQUAL_UINT32(2300, it.expires);
    TEST_ASSERT_EQUAL_UINT32(2000 + Attention::kInterruptS, it.interruptUntil);
}

void test_sessions_parse_unknown_cap_and_staleness() {
    Sessions::List l;
    TEST_ASSERT_TRUE(Sessions::isStale(l, 0));
    TEST_ASSERT_FALSE(Sessions::visible(l, 0));

    JsonDocument bad;
    deserializeJson(bad, R"({"nope":1})");
    TEST_ASSERT_FALSE(Sessions::fromJson(bad.as<JsonVariantConst>(), 1000, l));
    deserializeJson(bad, R"({"sessions":"wrong"})");
    TEST_ASSERT_FALSE(Sessions::fromJson(bad.as<JsonVariantConst>(), 1000, l));

    // Unknown states are skipped; known states and agents map cleanly.
    JsonDocument doc;
    deserializeJson(doc, R"({"sessions":[
        {"agent":"claude","project":"api","state":"needs_you","tool":"Bash","age_s":75},
        {"agent":"agy","project":"fw","state":"bogus_state","tool":"x","age_s":5},
        {"agent":"agy","project":"desk","state":"your_turn","tool":"edit_file","age_s":120},
        {"agent":"gemini","project":"cli","state":"","age_s":1},
        {"agent":"opencode","project":"web","state":"error","age_s":30},
        {"agent":"codex","project":"core","state":"working","tool":"rg","age_s":10},
        {"agent":"cursor","project":"misc","state":"idle","age_s":400},
        {"agent":"gemini","project":"docs","state":"done","age_s":900}
    ]})");
    TEST_ASSERT_TRUE(Sessions::fromJson(doc.as<JsonVariantConst>(), 1000, l));
    TEST_ASSERT_EQUAL_UINT8(6, l.count);
    TEST_ASSERT_EQUAL(Attention::AGENT_CLAUDE, l.items[0].agent);
    TEST_ASSERT_EQUAL(Sessions::S_NEEDS_YOU,   l.items[0].state);
    TEST_ASSERT_EQUAL_STRING("api",            l.items[0].project);
    TEST_ASSERT_EQUAL_STRING("Bash",           l.items[0].tool);
    TEST_ASSERT_EQUAL_UINT32(75,               l.items[0].ageS);
    TEST_ASSERT_EQUAL(Attention::AGENT_AGY,    l.items[1].agent);
    TEST_ASSERT_EQUAL(Sessions::S_YOUR_TURN,   l.items[1].state);
    TEST_ASSERT_EQUAL(Attention::AGENT_OPENCODE, l.items[2].agent);
    TEST_ASSERT_EQUAL(Sessions::S_ERROR,       l.items[2].state);
    TEST_ASSERT_EQUAL(Sessions::S_WORKING,     l.items[3].state);
    TEST_ASSERT_EQUAL(Attention::AGENT_OTHER,  l.items[4].agent);
    TEST_ASSERT_EQUAL(Sessions::S_IDLE,        l.items[4].state);
    TEST_ASSERT_EQUAL(Sessions::S_DONE,        l.items[5].state);

    // 5-minute staleness boundary (kStaleS = 300).
    TEST_ASSERT_FALSE(Sessions::isStale(l, 1000));
    TEST_ASSERT_TRUE(Sessions::visible(l, 1000));
    TEST_ASSERT_FALSE(Sessions::isStale(l, 1299));
    TEST_ASSERT_TRUE(Sessions::visible(l, 1299));
    TEST_ASSERT_EQUAL_UINT32(75 + 299, Sessions::itemAgeS(l, l.items[0], 1299));
    TEST_ASSERT_TRUE(Sessions::isStale(l, 1300));
    TEST_ASSERT_FALSE(Sessions::visible(l, 1300));

    // Round-trip via toJson advances age_s and reports stale.
    JsonDocument out;
    Sessions::toJson(l, 1060, out.to<JsonObject>());
    TEST_ASSERT_FALSE(out["stale"].as<bool>());
    TEST_ASSERT_EQUAL_UINT32(60, out["updated_ago_s"].as<uint32_t>());
    TEST_ASSERT_EQUAL_UINT32(135, out["sessions"][0]["age_s"].as<uint32_t>());

    // Cap at 12 valid sessions even when more arrive.
    JsonDocument many;
    JsonArray arr = many["sessions"].to<JsonArray>();
    JsonObject skip = arr.add<JsonObject>();
    skip["agent"] = "agy"; skip["project"] = "skip"; skip["state"] = "unknown";
    for (int i = 0; i < 15; i++) {
        JsonObject o = arr.add<JsonObject>();
        char name[12]; snprintf(name, sizeof(name), "p%d", i);
        o["agent"] = "agy"; o["project"] = name; o["state"] = "working"; o["age_s"] = i;
    }
    TEST_ASSERT_TRUE(Sessions::fromJson(many.as<JsonVariantConst>(), 2000, l));
    TEST_ASSERT_EQUAL_UINT8(12, l.count);
    TEST_ASSERT_EQUAL_STRING("p0",  l.items[0].project);
    TEST_ASSERT_EQUAL_STRING("p11", l.items[11].project);

    // Empty array disables the channel even when fresh.
    JsonDocument empty;
    deserializeJson(empty, R"({"sessions":[]})");
    TEST_ASSERT_TRUE(Sessions::fromJson(empty.as<JsonVariantConst>(), 2100, l));
    TEST_ASSERT_EQUAL_UINT8(0, l.count);
    TEST_ASSERT_FALSE(Sessions::isStale(l, 2100));
    TEST_ASSERT_FALSE(Sessions::visible(l, 2100));
}

// ── Night ───────────────────────────────────────────────────────────────────

void test_night_window_wraps_and_disables() {
    TEST_ASSERT_TRUE (Night::inWindow(23 * 60, 22 * 60 + 30, 7 * 60));
    TEST_ASSERT_TRUE (Night::inWindow(6 * 60 + 59, 22 * 60 + 30, 7 * 60));
    TEST_ASSERT_FALSE(Night::inWindow(7 * 60, 22 * 60 + 30, 7 * 60));
    TEST_ASSERT_FALSE(Night::inWindow(22 * 60, 22 * 60 + 30, 7 * 60));
    TEST_ASSERT_TRUE (Night::inWindow(13 * 60, 12 * 60, 14 * 60));
    TEST_ASSERT_FALSE(Night::inWindow(13 * 60, 600, 600));
}

void test_night_brightness() {
    TEST_ASSERT_EQUAL(80, Night::brightness(Night::DIM,  false, false, 80, 15));
    TEST_ASSERT_EQUAL(15, Night::brightness(Night::DIM,  true,  false, 80, 15));
    TEST_ASSERT_EQUAL(80, Night::brightness(Night::NONE, true,  false, 80, 15));
    TEST_ASSERT_EQUAL(0,  Night::brightness(Night::DARK, true,  false, 80, 15));
    TEST_ASSERT_EQUAL(15, Night::brightness(Night::DARK, true,  true,  80, 15));
}

// ── Pairing ─────────────────────────────────────────────────────────────────

void test_pair_code_is_four_digits_and_expires() {
    Pair::State s;
    TEST_ASSERT_EQUAL(Pair::START_OK, Pair::start(s, 1000, 42));
    TEST_ASSERT_EQUAL_STRING("0042", s.code);
    TEST_ASSERT_TRUE(Pair::active(s, 1000 + Pair::kCodeTtlS - 1));
    TEST_ASSERT_FALSE(Pair::active(s, 1000 + Pair::kCodeTtlS));
    TEST_ASSERT_EQUAL(Pair::V_EXPIRED, Pair::verify(s, 1000 + Pair::kCodeTtlS, "0042"));
    TEST_ASSERT_EQUAL(Pair::V_NO_CODE, Pair::verify(s, 1200, "0042"));
}

void test_pair_right_code_once_then_gone() {
    Pair::State s;
    Pair::start(s, 1000, 123456789);              // 123456789 % 10000 = 6789
    TEST_ASSERT_EQUAL(Pair::V_BAD, Pair::verify(s, 1001, "0000"));
    TEST_ASSERT_EQUAL(Pair::V_OK,  Pair::verify(s, 1002, "6789"));
    TEST_ASSERT_EQUAL(Pair::V_NO_CODE, Pair::verify(s, 1003, "6789"));
    TEST_ASSERT_EQUAL(0, s.fails);
}

void test_pair_three_wrong_tries_burn_the_code() {
    Pair::State s;
    Pair::start(s, 1000, 1111);
    TEST_ASSERT_EQUAL(Pair::V_BAD, Pair::verify(s, 1001, "0001"));
    TEST_ASSERT_EQUAL(Pair::V_BAD, Pair::verify(s, 1002, "0002"));
    TEST_ASSERT_EQUAL(Pair::V_BAD, Pair::verify(s, 1003, "0003"));
    TEST_ASSERT_EQUAL(Pair::V_NO_CODE, Pair::verify(s, 1004, "1111"));
}

void test_pair_ten_wrong_tries_lock_and_rate_limit_starts() {
    Pair::State s;
    uint32_t t = 1000;
    TEST_ASSERT_EQUAL(Pair::START_OK, Pair::start(s, t, 5));
    TEST_ASSERT_EQUAL(Pair::START_TOO_SOON, Pair::start(s, t + 1, 5));
    Pair::Verify last = Pair::V_BAD;
    for (int i = 0; i < Pair::kFailsPerLock; i++) {
        if (!Pair::active(s, t)) { t += Pair::kStartGapS; TEST_ASSERT_EQUAL(Pair::START_OK, Pair::start(s, t, 5)); }
        last = Pair::verify(s, t, "9999");
    }
    TEST_ASSERT_EQUAL(Pair::V_LOCKED, last);
    TEST_ASSERT_EQUAL(Pair::START_LOCKED, Pair::start(s, t + 1, 5));
    TEST_ASSERT_EQUAL(Pair::V_LOCKED, Pair::verify(s, t + 1, "0005"));
    TEST_ASSERT_EQUAL(Pair::START_OK, Pair::start(s, t + Pair::kLockS, 5));
}

void test_pair_bearer_and_constant_time_compare() {
    TEST_ASSERT_TRUE(Pair::bearerOk("Bearer abc123", "abc123"));
    TEST_ASSERT_FALSE(Pair::bearerOk("Bearer abc12", "abc123"));
    TEST_ASSERT_FALSE(Pair::bearerOk("Bearer abc1234", "abc123"));
    TEST_ASSERT_FALSE(Pair::bearerOk("Basic abc123", "abc123"));
    TEST_ASSERT_FALSE(Pair::bearerOk("Bearer ", ""));
    TEST_ASSERT_FALSE(Pair::bearerOk(nullptr, "abc123"));
    TEST_ASSERT_FALSE(Pair::equalCT("", ""));
    uint8_t b[16]; for (int i = 0; i < 16; i++) b[i] = (uint8_t)(i * 17);
    char tok[33]; Pair::tokenFromBytes(b, tok);
    TEST_ASSERT_EQUAL_STRING("00112233445566778899aabbccddeeff", tok);
}

// ── Routine (Fase 5) ────────────────────────────────────────────────────────

void test_routine_pomodoro_cycle_and_long_break() {
    Routine::State s;
    uint32_t t = T0;
    Routine::start(s, Routine::M_FOCUS, 25, "deep work", true, t);
    TEST_ASSERT_EQUAL(Routine::M_FOCUS, s.mode);
    TEST_ASSERT_EQUAL_STRING("deep work", s.label);
    TEST_ASSERT_EQUAL_UINT8(0, s.round);
    TEST_ASSERT_EQUAL_UINT8(1, Routine::displayRound(s));
    TEST_ASSERT_EQUAL_UINT32(25 * 60, Routine::remaining(s, t));
    TEST_ASSERT_EQUAL_UINT8(0, Routine::progress(s, t));
    TEST_ASSERT_EQUAL_UINT8(50, Routine::progress(s, t + 750));
    TEST_ASSERT_EQUAL(Routine::EV_NONE, Routine::tick(s, t + 25 * 60 - 1));

    // Rounds 1..3: 25 min focus -> 5 min short break -> 25 min focus
    for (int r = 1; r <= 3; r++) {
        t += 25 * 60;
        TEST_ASSERT_EQUAL(Routine::EV_NEXT_PHASE, Routine::tick(s, t));
        TEST_ASSERT_EQUAL(Routine::M_BREAK, s.mode);
        TEST_ASSERT_EQUAL_UINT8(r, s.round);
        TEST_ASSERT_EQUAL_UINT8(r, Routine::displayRound(s));
        TEST_ASSERT_EQUAL_UINT32(5 * 60, Routine::remaining(s, t));

        t += 5 * 60;
        TEST_ASSERT_EQUAL(Routine::EV_NEXT_PHASE, Routine::tick(s, t));
        TEST_ASSERT_EQUAL(Routine::M_FOCUS, s.mode);
        TEST_ASSERT_EQUAL_UINT8(r, s.round);
        TEST_ASSERT_EQUAL_UINT8(r + 1, Routine::displayRound(s));
        TEST_ASSERT_EQUAL_UINT32(25 * 60, Routine::remaining(s, t));
    }

    // 4th focus -> 15 min long break, then back to 25 min focus
    t += 25 * 60;
    TEST_ASSERT_EQUAL(Routine::EV_NEXT_PHASE, Routine::tick(s, t));
    TEST_ASSERT_EQUAL(Routine::M_BREAK, s.mode);
    TEST_ASSERT_EQUAL_UINT8(4, s.round);
    TEST_ASSERT_EQUAL_UINT8(4, Routine::displayRound(s));
    TEST_ASSERT_EQUAL_UINT32(15 * 60, Routine::remaining(s, t));

    t += 15 * 60;
    TEST_ASSERT_EQUAL(Routine::EV_NEXT_PHASE, Routine::tick(s, t));
    TEST_ASSERT_EQUAL(Routine::M_FOCUS, s.mode);
    TEST_ASSERT_EQUAL_UINT8(1, Routine::displayRound(s));
    TEST_ASSERT_EQUAL_UINT32(25 * 60, Routine::remaining(s, t));

    Routine::stop(s);
    TEST_ASSERT_EQUAL(Routine::M_OFF, s.mode);
    TEST_ASSERT_EQUAL_UINT32(0, Routine::remaining(s, t));
    TEST_ASSERT_EQUAL_UINT8(0, Routine::progress(s, t));
}

void test_routine_timer_ends_and_stops() {
    Routine::State s;
    Routine::setNote(s, "Volto em 10 min");
    Routine::setMeeting(s, true);
    Routine::start(s, Routine::M_TIMER, 10, "tea", true, T0);
    TEST_ASSERT_EQUAL(Routine::M_TIMER, s.mode);
    TEST_ASSERT_FALSE(s.cycle);                              // timer never cycles
    TEST_ASSERT_EQUAL_UINT32(600, Routine::remaining(s, T0));
    TEST_ASSERT_EQUAL_UINT8(50, Routine::progress(s, T0 + 300));
    TEST_ASSERT_EQUAL(Routine::EV_NONE, Routine::tick(s, T0 + 599));
    TEST_ASSERT_EQUAL(Routine::EV_ENDED, Routine::tick(s, T0 + 600));
    TEST_ASSERT_EQUAL(Routine::M_OFF, s.mode);
    TEST_ASSERT_EQUAL_UINT32(0, Routine::remaining(s, T0 + 600));
    TEST_ASSERT_EQUAL(Routine::EV_NONE, Routine::tick(s, T0 + 601));
    // Persisted routine fields survive stop/end of timer
    TEST_ASSERT_EQUAL_STRING("Volto em 10 min", s.note);
    TEST_ASSERT_TRUE(s.meeting);
}

void test_routine_limits_1_to_180_and_string_caps() {
    Routine::State s;
    Routine::start(s, Routine::M_TIMER, 0, "0123456789abcdefXYZ", false, T0);
    TEST_ASSERT_EQUAL_UINT32(60, Routine::remaining(s, T0));
    TEST_ASSERT_EQUAL_STRING("0123456789abcde", s.label);     // <= 15 chars

    Routine::start(s, Routine::M_FOCUS, -15, "", false, T0);
    TEST_ASSERT_EQUAL_UINT32(60, Routine::remaining(s, T0));

    Routine::start(s, Routine::M_FOCUS, 180, "", false, T0);
    TEST_ASSERT_EQUAL_UINT32(180 * 60, Routine::remaining(s, T0));

    Routine::start(s, Routine::M_FOCUS, 999, "", false, T0);
    TEST_ASSERT_EQUAL_UINT32(180 * 60, Routine::remaining(s, T0));

    Routine::setNote(s, "123456789012345678901234567890123456789EXTRA");
    TEST_ASSERT_EQUAL(39, (int)strlen(s.note));
    Routine::setNote(s, "");
    TEST_ASSERT_EQUAL_STRING("", s.note);
}

void test_routine_countdown_days_with_timezone() {
    Routine::State s;
    TEST_ASSERT_EQUAL(-1, Routine::daysLeft(s, T0, 0));

    // Target: 2027-01-01 03:00 UTC (= 2027-01-01 00:00 in UTC-3).
    // Now:    2027-01-01 02:00 UTC (= 2026-12-31 23:00 in UTC-3).
    uint32_t target = (uint32_t)TimeUtil::epochUtc(2027, 1, 1, 3, 0, 0);
    uint32_t now    = (uint32_t)TimeUtil::epochUtc(2027, 1, 1, 2, 0, 0);
    Routine::setCountdown(s, "ferias", target);
    TEST_ASSERT_EQUAL(0, Routine::daysLeft(s, now, 0));       // already Jan 1 in UTC
    TEST_ASSERT_EQUAL(1, Routine::daysLeft(s, now, -180));    // still Dec 31 in UTC-3

    char buf[16];
    Routine::countdownText(Routine::daysLeft(s, now, 0), buf, sizeof(buf));
    TEST_ASSERT_EQUAL_STRING("TODAY", buf);
    Routine::countdownText(Routine::daysLeft(s, now, -180), buf, sizeof(buf));
    TEST_ASSERT_EQUAL_STRING("TOMORROW", buf);

    uint32_t twelveBefore = (uint32_t)TimeUtil::epochUtc(2026, 12, 20, 15, 0, 0);
    TEST_ASSERT_EQUAL(12, Routine::daysLeft(s, twelveBefore, -180));
    Routine::countdownText(12, buf, sizeof(buf));
    TEST_ASSERT_EQUAL_STRING("12 DAYS", buf);

    // East of UTC (+05:30 = +330 min): 2026-12-31 19:00 UTC is 2027-01-01 00:30 local.
    uint32_t istNow = (uint32_t)TimeUtil::epochUtc(2026, 12, 31, 19, 0, 0);
    TEST_ASSERT_EQUAL(0, Routine::daysLeft(s, istNow, 330));
    TEST_ASSERT_EQUAL(1, Routine::daysLeft(s, istNow, 0));

    Routine::setCountdown(s, "ferias", 0);
    TEST_ASSERT_EQUAL_UINT32(0, s.countdown.at);
    TEST_ASSERT_EQUAL_STRING("", s.countdown.label);
    TEST_ASSERT_EQUAL(-1, Routine::daysLeft(s, now, -180));
}

// ── Hub feeds: Today, Workers, PC, Agenda (feeds_core.h, docs/FASE6-TELAS.md) ─

static const time_t FT = 1790000000;   // an arbitrary synced "now"

static bool feedParse(bool (*fn)(JsonVariantConst, Feeds::Spend&), const char* json) {
    JsonDocument doc;
    TEST_ASSERT_FALSE(deserializeJson(doc, json));
    Feeds::Spend s;
    return fn(doc.as<JsonVariantConst>(), s);
}

void test_feeds_token_and_duration_format() {
    char b[24];
    Feeds::fmtTokens(999, b, sizeof(b));       TEST_ASSERT_EQUAL_STRING("999", b);
    Feeds::fmtTokens(1000, b, sizeof(b));      TEST_ASSERT_EQUAL_STRING("1K", b);
    Feeds::fmtTokens(340000, b, sizeof(b));    TEST_ASSERT_EQUAL_STRING("340K", b);
    Feeds::fmtTokens(999499, b, sizeof(b));    TEST_ASSERT_EQUAL_STRING("999K", b);
    Feeds::fmtTokens(999500, b, sizeof(b));    TEST_ASSERT_EQUAL_STRING("1.0M", b);
    Feeds::fmtTokens(1234567, b, sizeof(b));   TEST_ASSERT_EQUAL_STRING("1.2M", b);
    Feeds::fmtDur(1080, b, sizeof(b));         TEST_ASSERT_EQUAL_STRING("18M", b);
    Feeds::fmtDur(3900, b, sizeof(b));         TEST_ASSERT_EQUAL_STRING("1H05", b);
    Feeds::fmtDur(59, b, sizeof(b));           TEST_ASSERT_EQUAL_STRING("0M", b);
    Feeds::fmtGb(29.8f, b, sizeof(b));         TEST_ASSERT_EQUAL_STRING("29.8", b);
}

void test_feeds_age_and_clock_fallback() {
    // Synced clock: now - at; a reading ahead of the device counts as 0.
    TEST_ASSERT_EQUAL(90, Feeds::ageS(FT - 90, FT, 0, 0));
    TEST_ASSERT_EQUAL(0, Feeds::ageS(FT + 30, FT, 0, 0));
    // No clock: whole seconds since the body arrived.
    TEST_ASSERT_EQUAL(12, Feeds::ageS(0, 0, 1000, 13000));
}

void test_feeds_spend_parse_and_rules() {
    const char* ok = "{\"date\":\"2026-12-04\",\"at\":1790000000,\"src\":["
        "{\"agent\":\"claude\",\"in\":520,\"out\":277800,\"cache_w\":946100,\"cache_r\":49140000,\"sessions\":2,\"models\":[\"x\"]},"
        "{\"agent\":\"agy\",\"in\":1,\"out\":2,\"cache_w\":0,\"cache_r\":0,\"sessions\":1},"
        "{\"agent\":\"opencode\",\"in\":3,\"out\":4,\"cache_r\":5,\"sessions\":0},"
        "{\"agent\":\"codex\",\"in\":9,\"out\":9,\"sessions\":9}]}";
    JsonDocument doc;
    TEST_ASSERT_FALSE(deserializeJson(doc, ok));
    Feeds::Spend s;
    TEST_ASSERT_TRUE(Feeds::parseSpend(doc.as<JsonVariantConst>(), s));
    TEST_ASSERT_EQUAL(3, s.n);                                   // at most 3 sources kept
    TEST_ASSERT_EQUAL(520 + 277800 + 946100, s.src[0].fresh);    // fresh = in + out + cache_w
    TEST_ASSERT_EQUAL(49140000, s.src[0].cacheR);
    TEST_ASSERT_EQUAL(Attention::AGENT_CLAUDE, s.src[0].agent);
    TEST_ASSERT_EQUAL(Attention::AGENT_OPENCODE, s.src[2].agent);
    TEST_ASSERT_EQUAL(0, s.src[1].cacheR);

    // Strict on values: a string count or a missing date refuses the body.
    TEST_ASSERT_FALSE(feedParse(Feeds::parseSpend, "{\"date\":\"2026-12-04\",\"at\":1,\"src\":[{\"in\":\"5\"}]}"));
    TEST_ASSERT_FALSE(feedParse(Feeds::parseSpend, "{\"at\":1,\"src\":[]}"));
    TEST_ASSERT_FALSE(feedParse(Feeds::parseSpend, "{\"date\":\"2026-12-04\",\"at\":1}"));

    // Shown only for the device's own day and up to 12 h old; STALE after 2 h.
    s.valid = true;
    strcpy(s.date, "2026-12-04");
    TEST_ASSERT_TRUE(Feeds::spendShows(s, "2026-12-04", 3600));
    TEST_ASSERT_FALSE(Feeds::spendShows(s, "2026-12-05", 3600));
    TEST_ASSERT_FALSE(Feeds::spendShows(s, "2026-12-04", 12 * 3600));
    TEST_ASSERT_FALSE(Feeds::spendShows(s, "", 60));
    TEST_ASSERT_FALSE(Feeds::spendStale(2 * 3600));
    TEST_ASSERT_TRUE(Feeds::spendStale(2 * 3600 + 1));
}

void test_feeds_workers_parse_pages_and_elapsed() {
    JsonDocument doc;
    TEST_ASSERT_FALSE(deserializeJson(doc,
        "{\"at\":1790000000,\"jobs\":[{\"name\":\"fase3-fw\",\"acct\":\"agy\",\"st\":\"running\",\"s\":1080},"
        "{\"name\":\"caf\xC3\xA9\",\"acct\":\"agy2\",\"st\":\"stalled\",\"s\":30}]}"));
    Feeds::Workers w;
    TEST_ASSERT_TRUE(Feeds::parseWorkers(doc.as<JsonVariantConst>(), w));
    TEST_ASSERT_EQUAL(2, w.n);
    TEST_ASSERT_EQUAL_STRING("caf\xC3\xA9", w.jobs[1].name);     // accent kept
    TEST_ASSERT_EQUAL(Feeds::J_STALLED, w.jobs[1].st);
    TEST_ASSERT_EQUAL(1080 + 120, Feeds::jobElapsedS(w.jobs[0], 120));   // running moves on
    TEST_ASSERT_EQUAL(30, Feeds::jobElapsedS(w.jobs[1], 120));           // others stay put
    TEST_ASSERT_EQUAL(1, Feeds::runningCount(w));
    TEST_ASSERT_EQUAL(1, Feeds::pageCount(w.n, Feeds::kJobsPerPage));

    // Unknown state refuses the body; more than 6 jobs keeps the first 6.
    JsonDocument bad;
    TEST_ASSERT_FALSE(deserializeJson(bad, "{\"jobs\":[{\"name\":\"x\",\"st\":\"weird\"}]}"));
    Feeds::Workers wb;
    TEST_ASSERT_FALSE(Feeds::parseWorkers(bad.as<JsonVariantConst>(), wb));
    JsonDocument many;
    TEST_ASSERT_FALSE(deserializeJson(many,
        "{\"jobs\":[{\"name\":\"a\",\"st\":\"done\"},{\"name\":\"b\",\"st\":\"done\"},{\"name\":\"c\",\"st\":\"done\"},"
        "{\"name\":\"d\",\"st\":\"done\"},{\"name\":\"e\",\"st\":\"done\"},{\"name\":\"f\",\"st\":\"done\"},{\"name\":\"g\",\"st\":\"done\"}]}"));
    Feeds::Workers wm;
    TEST_ASSERT_TRUE(Feeds::parseWorkers(many.as<JsonVariantConst>(), wm));
    TEST_ASSERT_EQUAL(6, wm.n);

    TEST_ASSERT_EQUAL(2, Feeds::pageCount(5, 4));
    TEST_ASSERT_EQUAL(1, Feeds::pageCount(0, 4));
    TEST_ASSERT_TRUE(Feeds::workersShows(w, 599));
    TEST_ASSERT_FALSE(Feeds::workersShows(w, 600));
}

void test_feeds_pc_parse_and_stale() {
    JsonDocument doc;
    TEST_ASSERT_FALSE(deserializeJson(doc,
        "{\"cpu\":28,\"mem\":{\"used_gb\":29.8,\"total_gb\":63.2},"
        "\"gpu\":{\"util\":41,\"mem_used_gb\":2.4,\"mem_total_gb\":12,\"temp_c\":42},\"at\":1790000000}"));
    Feeds::Pc p;
    TEST_ASSERT_TRUE(Feeds::parsePc(doc.as<JsonVariantConst>(), p));
    TEST_ASSERT_TRUE(p.gpu);
    TEST_ASSERT_EQUAL(42, p.gpuTemp);
    TEST_ASSERT_EQUAL(47, Feeds::pctOf(p.memUsed, p.memTotal));
    TEST_ASSERT_EQUAL(20, Feeds::pctOf(p.vramUsed, p.vramTotal));

    JsonDocument nogpu;
    TEST_ASSERT_FALSE(deserializeJson(nogpu, "{\"cpu\":5,\"mem\":{\"used_gb\":1,\"total_gb\":8},\"gpu\":null}"));
    Feeds::Pc q;
    TEST_ASSERT_TRUE(Feeds::parsePc(nogpu.as<JsonVariantConst>(), q));
    TEST_ASSERT_FALSE(q.gpu);

    JsonDocument badCpu;
    TEST_ASSERT_FALSE(deserializeJson(badCpu, "{\"cpu\":101,\"mem\":{\"used_gb\":1,\"total_gb\":8}}"));
    TEST_ASSERT_FALSE(Feeds::parsePc(badCpu.as<JsonVariantConst>(), q));
    JsonDocument zeroTotal;
    TEST_ASSERT_FALSE(deserializeJson(zeroTotal, "{\"cpu\":5,\"mem\":{\"used_gb\":1,\"total_gb\":0}}"));
    TEST_ASSERT_FALSE(Feeds::parsePc(zeroTotal.as<JsonVariantConst>(), q));

    TEST_ASSERT_TRUE(Feeds::pcShows(p, 60));
    TEST_ASSERT_FALSE(Feeds::pcShows(p, 61));
}

void test_feeds_agenda_parse_window_and_ruler() {
    JsonDocument doc;
    TEST_ASSERT_FALSE(deserializeJson(doc,
        "{\"title\":\"Daily do time\",\"start\":1790000900,\"end\":1790002700,\"in_s\":900,\"at\":1790000000}"));
    Feeds::Agenda a;
    bool none = false;
    TEST_ASSERT_TRUE(Feeds::parseAgenda(doc.as<JsonVariantConst>(), a, none));
    TEST_ASSERT_FALSE(none);
    TEST_ASSERT_EQUAL_STRING("Daily do time", a.title);
    TEST_ASSERT_TRUE(Feeds::agendaShows(a, FT));                       // starts in 15 min
    TEST_ASSERT_EQUAL(900, Feeds::agendaStartsInS(a, FT));
    TEST_ASSERT_FALSE(Feeds::agendaOngoing(a, FT));
    TEST_ASSERT_TRUE(Feeds::agendaOngoing(a, a.start + 10));
    TEST_ASSERT_FALSE(Feeds::agendaShows(a, a.end));                  // ended
    TEST_ASSERT_FALSE(Feeds::agendaShows(a, 0));                      // clock not synced

    Feeds::Agenda far = a;
    far.start = FT + 25 * 3600;
    far.end = far.start + 1800;
    TEST_ASSERT_FALSE(Feeds::agendaShows(far, FT));                   // more than 24 h away

    JsonDocument none_doc;
    TEST_ASSERT_FALSE(deserializeJson(none_doc, "{\"none\":true,\"at\":1790000000}"));
    Feeds::Agenda cleared;
    TEST_ASSERT_TRUE(Feeds::parseAgenda(none_doc.as<JsonVariantConst>(), cleared, none));
    TEST_ASSERT_TRUE(none);
    TEST_ASSERT_FALSE(cleared.valid);

    JsonDocument backwards;
    TEST_ASSERT_FALSE(deserializeJson(backwards, "{\"title\":\"x\",\"start\":200,\"end\":100}"));
    TEST_ASSERT_FALSE(Feeds::parseAgenda(backwards.as<JsonVariantConst>(), cleared, none));

    TEST_ASSERT_EQUAL(16, Feeds::rulerX(0));
    TEST_ASSERT_EQUAL(120, Feeds::rulerX(3600));
    TEST_ASSERT_EQUAL(224, Feeds::rulerX(99999));
}

void test_feeds_json_round_trip_shape() {
    JsonDocument doc;
    TEST_ASSERT_FALSE(deserializeJson(doc, "{\"cpu\":7,\"mem\":{\"used_gb\":2,\"total_gb\":8},\"at\":1790000000}"));
    Feeds::Pc p;
    TEST_ASSERT_TRUE(Feeds::parsePc(doc.as<JsonVariantConst>(), p));
    p.recvMs = 0;
    JsonDocument out;
    Feeds::pcToJson(p, FT + 5, 0, out.to<JsonObject>());
    TEST_ASSERT_EQUAL(7, out["cpu"].as<int>());
    TEST_ASSERT_EQUAL(5, out["age_s"].as<int>());
    TEST_ASSERT_TRUE(out["gpu"].isNull());
}

// ── Pet (docs/FASE6-PET.md) ─────────────────────────────────────────────────

void test_pet_header_checks_magic_size_and_frames() {
    uint8_t f[8 + 4 * 256];
    memset(f, 0, sizeof(f));
    memcpy(f, "PET1", 4);
    f[4] = 32; f[5] = 32; f[6] = 4; f[7] = 0;
    TEST_ASSERT_TRUE(Pet::petHeaderOk(f, sizeof(f), 32, 32, 4));
    TEST_ASSERT_FALSE(Pet::petHeaderOk(f, sizeof(f) - 1, 32, 32, 4));   // short file
    TEST_ASSERT_FALSE(Pet::petHeaderOk(f, sizeof(f), 16, 32, 4));       // wrong width
    f[0] = 'X';
    TEST_ASSERT_FALSE(Pet::petHeaderOk(f, sizeof(f), 32, 32, 4));       // bad magic
    f[0] = 'P'; f[6] = 0;
    TEST_ASSERT_FALSE(Pet::petHeaderOk(f, sizeof(f), 32, 32, 0));      // no frames
    f[6] = 9;
    TEST_ASSERT_FALSE(Pet::petHeaderOk(f, sizeof(f), 32, 32, 9));      // more than 8
    TEST_ASSERT_FALSE(Pet::petHeaderOk(nullptr, 0, 32, 32, 4));
}

void test_pet_pixel_unpacks_two_bits_left_first() {
    uint8_t frame[256];
    memset(frame, 0, sizeof(frame));
    // row 0, bytes 0: pixels 0..3 = 1, 2, 3, 0  -> 01 10 11 00 = 0x6C
    frame[0] = 0x6C;
    TEST_ASSERT_EQUAL_UINT8(1, Pet::petPixel(frame, 32, 0, 0));
    TEST_ASSERT_EQUAL_UINT8(2, Pet::petPixel(frame, 32, 1, 0));
    TEST_ASSERT_EQUAL_UINT8(3, Pet::petPixel(frame, 32, 2, 0));
    TEST_ASSERT_EQUAL_UINT8(0, Pet::petPixel(frame, 32, 3, 0));
    // row 1 starts at byte 8
    frame[8] = 0xC0;   // pixel 0 = 3
    TEST_ASSERT_EQUAL_UINT8(3, Pet::petPixel(frame, 32, 0, 1));
    TEST_ASSERT_EQUAL_UINT8(0, Pet::petPixel(frame, 32, 31, 31));
}

void test_pet_mood_thresholds() {
    TEST_ASSERT_EQUAL_INT(Pet::P_IDLE,  Pet::petMood(0, -1));      // no quota data
    TEST_ASSERT_EQUAL_INT(Pet::P_IDLE,  Pet::petMood(600, 20));    // 20% is not tired
    TEST_ASSERT_EQUAL_INT(Pet::P_TIRED, Pet::petMood(600, 19));
    TEST_ASSERT_EQUAL_INT(Pet::P_TIRED, Pet::petMood(600, 0));
    TEST_ASSERT_EQUAL_INT(Pet::P_SLEEP, Pet::petMood(3600, 80));   // 1 h wins
    TEST_ASSERT_EQUAL_INT(Pet::P_SLEEP, Pet::petMood(3600, 5));
}

void test_pet_frame_blinks_and_follows_mood() {
    TEST_ASSERT_EQUAL_UINT8(Pet::F_IDLE,  Pet::petFrame(Pet::P_IDLE, 1000));
    TEST_ASSERT_EQUAL_UINT8(Pet::F_BLINK, Pet::petFrame(Pet::P_IDLE, 4100));
    TEST_ASSERT_EQUAL_UINT8(Pet::F_IDLE,  Pet::petFrame(Pet::P_IDLE, 4200));
    TEST_ASSERT_EQUAL_UINT8(Pet::F_TIRED, Pet::petFrame(Pet::P_TIRED, 1000));
    TEST_ASSERT_EQUAL_UINT8(Pet::F_BLINK, Pet::petFrame(Pet::P_TIRED, 8100));
    TEST_ASSERT_EQUAL_UINT8(Pet::F_SLEEP, Pet::petFrame(Pet::P_SLEEP, 4100));
    // 8-frame animated pet: 0..5 loop in idle, 6 = tired, 7 = sleep
    TEST_ASSERT_EQUAL_UINT8(0, Pet::petFrame(Pet::P_IDLE, 0, 8));
    TEST_ASSERT_EQUAL_UINT8(1, Pet::petFrame(Pet::P_IDLE, 800, 8));
    TEST_ASSERT_EQUAL_UINT8(5, Pet::petFrame(Pet::P_IDLE, 4000, 8));
    TEST_ASSERT_EQUAL_UINT8(0, Pet::petFrame(Pet::P_IDLE, 4800, 8));
    TEST_ASSERT_EQUAL_UINT8(6, Pet::petFrame(Pet::P_TIRED, 0, 8));
    TEST_ASSERT_EQUAL_UINT8(7, Pet::petFrame(Pet::P_SLEEP, 0, 8));
}

void test_pet_bob_period_and_shows_rule() {
    TEST_ASSERT_EQUAL_UINT8(0, Pet::petBob(Pet::P_IDLE, 500));
    TEST_ASSERT_EQUAL_UINT8(2, Pet::petBob(Pet::P_IDLE, 1500));
    TEST_ASSERT_EQUAL_UINT8(0, Pet::petBob(Pet::P_SLEEP, 1500));   // 2 s period
    TEST_ASSERT_EQUAL_UINT8(2, Pet::petBob(Pet::P_SLEEP, 2500));
    TEST_ASSERT_FALSE(Pet::petShows(true, false, 299));
    TEST_ASSERT_TRUE(Pet::petShows(true, false, 300));
    TEST_ASSERT_FALSE(Pet::petShows(false, false, 3000));          // disabled
    TEST_ASSERT_FALSE(Pet::petShows(true, true, 3000));            // night face
}

void test_pet_kind_path_and_palette() {
    TEST_ASSERT_EQUAL_UINT8(Pet::PET_DEFAULT, Pet::clampKind(-1));
    TEST_ASSERT_EQUAL_UINT8(Pet::PET_DEFAULT, Pet::clampKind(99));
    TEST_ASSERT_EQUAL_UINT8(Pet::PET_DEFAULT, Pet::clampKind(1));   // removed pets
    TEST_ASSERT_EQUAL_UINT8(Pet::PET_DEFAULT, Pet::clampKind(2));
    TEST_ASSERT_EQUAL_UINT8(Pet::PET_DEV, Pet::clampKind(3));
    TEST_ASSERT_EQUAL_STRING("/pet/pet.bin", Pet::petPath(Pet::PET_DEFAULT));
    TEST_ASSERT_EQUAL_STRING("/pet/pet.bin", Pet::petPath(1));
    TEST_ASSERT_EQUAL_STRING("/pet/pet.bin", Pet::petPath(2));
    TEST_ASSERT_EQUAL_STRING("/pet/dev.bin", Pet::petPath(Pet::PET_DEV));
    TEST_ASSERT_EQUAL_STRING("/pet/pet.bin", Pet::petPath(99));
    TEST_ASSERT_EQUAL_HEX16(0x0000, Pet::petColor(Pet::PET_DEV, 0, 0x0000, 0x1111, 0xFFFF));
    TEST_ASSERT_EQUAL_HEX16(0x59C1, Pet::petColor(Pet::PET_DEV, 1, 0x0000, 0x1111, 0xFFFF));
    TEST_ASSERT_EQUAL_HEX16(0x1111, Pet::petColor(1, 2, 0x0000, 0x1111, 0xFFFF));  // removed pet: default palette
    TEST_ASSERT_EQUAL_HEX16(0x2B30, Pet::petColor(Pet::PET_DEV, 2, 0x0000, 0x1111, 0xFFFF));
    TEST_ASSERT_EQUAL_HEX16(0x1111, Pet::petColor(Pet::PET_DEFAULT, 2, 0x0000, 0x1111, 0xFFFF));
}


// ── text_core (phase 7: accents) ────────────────────────────────────────────

void test_pet_astro_kind_centring_and_fallback() {
    TEST_ASSERT_EQUAL_UINT8(Pet::PET_ASTRO, Pet::clampKind(4));
    TEST_ASSERT_EQUAL_UINT8(Pet::PET_DEFAULT, Pet::clampKind(5));
    TEST_ASSERT_EQUAL_STRING("/pet/pet.bin", Pet::petPath(Pet::PET_ASTRO));
    // Without /gm/astro.dimg the astronaut is the default pet; with it, the astronaut.
    TEST_ASSERT_EQUAL_UINT8(Pet::PET_DEFAULT, Pet::drawKind(Pet::PET_ASTRO, false));
    TEST_ASSERT_EQUAL_UINT8(Pet::PET_ASTRO, Pet::drawKind(Pet::PET_ASTRO, true));
    TEST_ASSERT_EQUAL_UINT8(Pet::PET_DEV, Pet::drawKind(Pet::PET_DEV, false));
    TEST_ASSERT_EQUAL_UINT8(Pet::PET_DEFAULT, Pet::drawKind(2, true));
    TEST_ASSERT_EQUAL_UINT8(Pet::PET_DEFAULT, Pet::drawKind(99, true));
    // 72x69 astronaut in the 96x96 sprite box (3x) and in the 64x64 card box (2x).
    TEST_ASSERT_EQUAL_INT(12, Pet::centred(96, 72));
    TEST_ASSERT_EQUAL_INT(13, Pet::centred(96, 69));
    TEST_ASSERT_EQUAL_INT(-4, Pet::centred(64, 72));
    TEST_ASSERT_EQUAL_INT(-2, Pet::centred(64, 69));
}

void test_dimg_near_black_and_af_glyphs() {
    TEST_ASSERT_TRUE(HomeClock::nearBlack(0x0000));
    TEST_ASSERT_TRUE(HomeClock::nearBlack((2 << 11) | (5 << 5) | 2));   // just inside all three limits
    TEST_ASSERT_FALSE(HomeClock::nearBlack(3 << 11));                    // red at the limit
    TEST_ASSERT_FALSE(HomeClock::nearBlack(6 << 5));                     // green at the limit
    TEST_ASSERT_FALSE(HomeClock::nearBlack(3));                          // blue at the limit
    TEST_ASSERT_FALSE(HomeClock::nearBlack(0xFFFF));
    TEST_ASSERT_TRUE(HomeClock::afGlyphsOnly("12:34"));
    TEST_ASSERT_TRUE(HomeClock::afGlyphsOnly("00:09"));
    TEST_ASSERT_FALSE(HomeClock::afGlyphsOnly("--:--"));
    TEST_ASSERT_FALSE(HomeClock::afGlyphsOnly("9 AM"));
    TEST_ASSERT_FALSE(HomeClock::afGlyphsOnly("17Â°"));
    TEST_ASSERT_FALSE(HomeClock::afGlyphsOnly(""));
    TEST_ASSERT_FALSE(HomeClock::afGlyphsOnly(nullptr));
}

void test_text_glyph_set_matches_accent_list() {
    // Every character of the font list has a glyph...
    int listed = 0;
    for (const char* p = Text::kAccents; *p;) {
        uint32_t cp; p += Text::decode(p, cp);
        TEST_ASSERT_TRUE(Text::glyphOk(cp));
        listed++;
    }
    TEST_ASSERT_EQUAL(48, listed);
    // ...and nothing else above ASCII but ° and ·.
    int extra = 0;
    for (uint32_t cp = 0x7F; cp <= 0x2FF; cp++) if (Text::glyphOk(cp)) extra++;
    TEST_ASSERT_EQUAL(50, extra);
    TEST_ASSERT_FALSE(Text::glyphOk(0x1F));
    TEST_ASSERT_FALSE(Text::glyphOk(0xC5));   // Å
    TEST_ASSERT_FALSE(Text::glyphOk(0xF7));   // ÷
}

void test_text_copy_keeps_accents_and_folds_the_rest() {
    char b[48];
    Text::copy(b, sizeof(b), "Reuni\xC3\xA3o \xC3\xA0s 15h \xC2\xBF" "ma\xC3\xB1" "ana?");
    TEST_ASSERT_EQUAL_STRING("Reuni\xC3\xA3o \xC3\xA0s 15h \xC2\xBF" "ma\xC3\xB1" "ana?", b);
    Text::copy(b, sizeof(b), "\xC3\x85l\xC3\xB8 \xC3\x9F \xE2\x80\x9Cx\xE2\x80\x9D \xE2\x80\x94 ok\xE2\x80\xA6");
    TEST_ASSERT_EQUAL_STRING("Alo ss \"x\" - ok...", b);
    Text::copy(b, sizeof(b), "deploy \xF0\x9F\x9A\x80\xEF\xB8\x8F done \xE2\x9C\x85");
    TEST_ASSERT_EQUAL_STRING("deploy  done ", b);              // emoji dropped
    Text::copy(b, sizeof(b), "a\tb\nc\x01" "d\xE4\xB8\xAD");      // CJK has no glyph
    TEST_ASSERT_EQUAL_STRING("a b c?d?", b);
    Text::copy(b, sizeof(b), "x\xC3(\xE2\x82y\xFF\xC0\xAFz");      // invalid bytes
    TEST_ASSERT_EQUAL_STRING("x?(??y???z", b);          // one ? per bad byte
    Text::copy(b, sizeof(b), nullptr);
    TEST_ASSERT_EQUAL_STRING("", b);
}

void test_text_copy_never_splits_at_the_cap() {
    char b[6];
    Text::copy(b, sizeof(b), "abcd\xC3\xA9");      // é needs 2 bytes, only 1 left
    TEST_ASSERT_EQUAL_STRING("abcd", b);
    Text::copy(b, sizeof(b), "abc\xC3\xA9z");
    TEST_ASSERT_EQUAL_STRING("abc\xC3\xA9", b);
    Text::copy(b, sizeof(b), "abc\xE2\x80\xA6");   // "..." does not fit whole
    TEST_ASSERT_EQUAL_STRING("abc", b);
    char one[1] = {'x'};
    Text::copy(one, sizeof(one), "abc");
    TEST_ASSERT_EQUAL_STRING("", one);
}

void test_text_drop_last_and_upper() {
    char s[16] = "ma\xC3\xA7\xC3\xA3";               // "maçã"
    size_t n = strlen(s);
    n = Text::dropLast(s, n);
    TEST_ASSERT_EQUAL_STRING("ma\xC3\xA7", s);
    TEST_ASSERT_EQUAL(4, n);
    n = Text::dropLast(s, n);
    TEST_ASSERT_EQUAL_STRING("ma", s);
    TEST_ASSERT_EQUAL(0, Text::dropLast(s, 0));
    TEST_ASSERT_TRUE(Text::isBoundary("\xC3\xA7", 0));
    TEST_ASSERT_FALSE(Text::isBoundary("\xC3\xA7", 1));

    char u[48] = "reuni\xC3\xA3o \xC3\xA0s \xC3\xB1 \xC3\xBC \xC2\xBA \xC3\xBF \xC2\xB7";
    Text::upper(u);
    TEST_ASSERT_EQUAL_STRING("REUNI\xC3\x83O \xC3\x80S \xC3\x91 \xC3\x9C \xC2\xBA \xC3\xBF \xC2\xB7", u);
}

void test_text_cores_use_clean_copy() {
    JsonDocument doc;
    TEST_ASSERT_FALSE(deserializeJson(doc,
        "{\"id\":\"t\",\"kind\":\"approval\",\"title\":\"Aprova\xC3\xA7\xC3\xA3o \xF0\x9F\x94\x92\","
        "\"body\":\"rm -rf build \xE2\x80\x94 ok?\"}"));
    Attention::Item it;
    Attention::fromJson(doc.as<JsonVariantConst>(), 1000, 120, 1, it);
    TEST_ASSERT_EQUAL_STRING("Aprova\xC3\xA7\xC3\xA3o ", it.title);
    TEST_ASSERT_EQUAL_STRING("rm -rf build - ok?", it.body);

    Routine::State st;
    Routine::setNote(st, "Reunião às 15h");
    TEST_ASSERT_EQUAL_STRING("Reuni\xC3\xA3o \xC3\xA0s 15h", st.note);
}

// ── Market quotes (market_core.h, docs/COTACAO.md §1–3) ─────────────────────

static void marketList(const char* raw, char* out) {
    Market::normalizeList(raw, out, Market::kListMax + 1);
}

void test_market_normalize_list_rules() {
    char o[Market::kListMax + 1];
    marketList("petr4, usd-brl petr4  AAPL", o);
    TEST_ASSERT_EQUAL_STRING("PETR4,USD-BRL,AAPL", o);
    marketList("PETR4!,PETR4,@x", o);             // invalid and repeated dropped
    TEST_ASSERT_EQUAL_STRING("PETR4", o);
    marketList("", o);
    TEST_ASSERT_EQUAL_STRING("", o);
    marketList("ABCDEFGHIJKLM", o);               // 13 chars
    TEST_ASSERT_EQUAL_STRING("", o);
    marketList("AA1 BB2 CC3 DD4 EE5 FF6 GG7 HH8", o);   // at most six
    TEST_ASSERT_EQUAL_STRING("AA1,BB2,CC3,DD4,EE5,FF6", o);
    marketList("ABCDEFGHIJKL BCDEFGHIJKLM CDEFGHIJKLMN DEFGHIJKLMNO EFGHIJKLMNOP FGHIJKLMNOPQ", o);
    TEST_ASSERT_TRUE(strlen(o) <= Market::kListMax);   // 80 bytes
}

void test_market_parse_accepts_and_refuses() {
    JsonDocument doc;
    deserializeJson(doc, R"({"at":1790000000,"q":[{"s":"PETR4","p":"R$41,39","c":0.28,"cs":"+0,3%"},{"s":"AAPL","p":"","c":0,"cs":""},{"s":"USD","p":"R$5,6757","c":1,"cs":"+1,0%"}]})");
    Market::Quotes q;
    TEST_ASSERT_TRUE(Market::parseQuotes(doc.as<JsonVariantConst>(), q));
    TEST_ASSERT_EQUAL(3, q.n);
    TEST_ASSERT_EQUAL_STRING("PETR4", q.q[0].s);
    TEST_ASSERT_EQUAL_STRING("R$41,39", q.q[0].p);
    TEST_ASSERT_EQUAL_STRING("", q.q[1].p);
    TEST_ASSERT_EQUAL_FLOAT(1.0f, q.q[2].c);    // integers are numbers too

    const char* bad[] = {
        R"({"at":1,"q":[{"s":"","p":"","c":0,"cs":""}]})",                 // empty label
        R"({"at":1,"q":[{"s":"ABCDEFGH","p":"","c":0,"cs":""}]})",         // 8 bytes
        R"({"at":1,"q":[{"s":"A","p":"12345678901","c":0,"cs":""}]})",     // price > 10 bytes
        R"({"at":1,"q":[{"s":"A","p":"1","c":0,"cs":"+12345678"}]})",      // change > 7 bytes
        R"({"at":1,"q":[{"s":"A","p":"1","c":"0.2","cs":""}]})",           // c not a number
        R"({"at":1,"q":{"s":"A"}})",                                      // q not an array
    };
    for (size_t i = 0; i < sizeof(bad) / sizeof(bad[0]); i++) {
        JsonDocument d;
        deserializeJson(d, bad[i]);
        Market::Quotes r;
        TEST_ASSERT_FALSE_MESSAGE(Market::parseQuotes(d.as<JsonVariantConst>(), r), bad[i]);
    }
}

void test_market_screen_rules_and_labels() {
    Market::Quotes q;
    q.valid = true;
    q.n = 2;
    q.at = 1790000000;
    q.recvMs = 0;
    TEST_ASSERT_TRUE(Market::quotesShow(q, 300));
    TEST_ASSERT_TRUE(Market::quotesShow(q, 12 * 3600 - 1));
    TEST_ASSERT_FALSE(Market::quotesShow(q, 12 * 3600));
    TEST_ASSERT_FALSE(Market::stale(3600));
    TEST_ASSERT_TRUE(Market::stale(3601));

    char b[16];
    Market::ageLabel(300, b, sizeof(b));
    TEST_ASSERT_EQUAL_STRING("5M AGO", b);
    Market::ageLabel(3700, b, sizeof(b));
    TEST_ASSERT_EQUAL_STRING("STALE 1H", b);

    TEST_ASSERT_EQUAL(64, Market::rowH(3));
    TEST_ASSERT_EQUAL(32, Market::rowH(4));
    TEST_ASSERT_TRUE(Market::bigPrice(3));
    TEST_ASSERT_FALSE(Market::bigPrice(6));
    TEST_ASSERT_EQUAL(1, Market::changeBand(0.05f));
    TEST_ASSERT_EQUAL(-1, Market::changeBand(-0.05f));
    TEST_ASSERT_EQUAL(0, Market::changeBand(0.04f));
    TEST_ASSERT_EQUAL(0, Market::changeBand(-0.04f));
}

void test_market_get_shape_and_age() {
    Market::Quotes q;
    JsonDocument empty;
    Market::quotesToJson(q, T0, 0, empty.to<JsonObject>());
    TEST_ASSERT_TRUE(empty.as<JsonObjectConst>().size() == 0);   // nothing received

    JsonDocument doc;
    deserializeJson(doc, R"({"at":1790000000,"q":[{"s":"USD","p":"R$5,6757","c":0.28,"cs":"+0,3%"}]})");
    Market::parseQuotes(doc.as<JsonVariantConst>(), q);
    JsonDocument out;
    Market::quotesToJson(q, T0 + 120, 0, out.to<JsonObject>());
    TEST_ASSERT_EQUAL(120, (int)out["age_s"]);
    TEST_ASSERT_EQUAL_STRING("USD", out["q"][0]["s"].as<const char*>());
    TEST_ASSERT_EQUAL_STRING("+0,3%", out["q"][0]["cs"].as<const char*>());
}

// ── Home Relógio (home_clock_core.h) ────────────────────────────────────────

static void test_home_clock_style_and_bar_clamp() {
    TEST_ASSERT_EQUAL(0, HomeClock::clampStyle(-1));
    TEST_ASSERT_EQUAL(0, HomeClock::clampStyle(0));
    TEST_ASSERT_EQUAL(1, HomeClock::clampStyle(1));
    TEST_ASSERT_EQUAL(2, HomeClock::clampStyle(2));
    TEST_ASSERT_EQUAL(0, HomeClock::clampStyle(3));
    TEST_ASSERT_EQUAL(0, HomeClock::clampBar(-5));
    TEST_ASSERT_EQUAL(8, HomeClock::clampBar(8));
    TEST_ASSERT_EQUAL(0, HomeClock::clampBar(9));
}

static void test_home_clock_bar_tags() {
    TEST_ASSERT_EQUAL_STRING("5H", HomeClock::barTag(HomeClock::BAR_CLAUDE_5H));
    TEST_ASSERT_EQUAL_STRING("WK", HomeClock::barTag(HomeClock::BAR_CODEX_WEEK));
    TEST_ASSERT_EQUAL_STRING("5H", HomeClock::barTag(HomeClock::BAR_AGY_5H));
    TEST_ASSERT_EQUAL_STRING("WK", HomeClock::barTag(HomeClock::BAR_AGY_WEEK));
    TEST_ASSERT_EQUAL_STRING("", HomeClock::barTag(HomeClock::BAR_TEMP));
    TEST_ASSERT_EQUAL_STRING("", HomeClock::barTag(HomeClock::BAR_HUMIDITY));
    TEST_ASSERT_EQUAL_STRING("", HomeClock::barTag(HomeClock::BAR_OFF));
}

static void test_home_clock_owm_icon_table() {
    TEST_ASSERT_EQUAL_STRING("01d", HomeClock::owmIcon(0));
    TEST_ASSERT_EQUAL_STRING("02d", HomeClock::owmIcon(1));
    TEST_ASSERT_EQUAL_STRING("03d", HomeClock::owmIcon(2));
    TEST_ASSERT_EQUAL_STRING("04d", HomeClock::owmIcon(3));
    TEST_ASSERT_EQUAL_STRING("50d", HomeClock::owmIcon(45));
    TEST_ASSERT_EQUAL_STRING("50d", HomeClock::owmIcon(48));
    TEST_ASSERT_EQUAL_STRING("09d", HomeClock::owmIcon(51));
    TEST_ASSERT_EQUAL_STRING("09d", HomeClock::owmIcon(67));
    TEST_ASSERT_EQUAL_STRING("13d", HomeClock::owmIcon(71));
    TEST_ASSERT_EQUAL_STRING("13d", HomeClock::owmIcon(77));
    TEST_ASSERT_EQUAL_STRING("13d", HomeClock::owmIcon(85));
    TEST_ASSERT_EQUAL_STRING("13d", HomeClock::owmIcon(86));
    TEST_ASSERT_EQUAL_STRING("10d", HomeClock::owmIcon(81));
    TEST_ASSERT_EQUAL_STRING("11d", HomeClock::owmIcon(95));
    TEST_ASSERT_EQUAL_STRING("11d", HomeClock::owmIcon(99));
    TEST_ASSERT_EQUAL_STRING("04d", HomeClock::owmIcon(90));   // no rule: the default icon
    TEST_ASSERT_EQUAL_STRING("11d", HomeClock::owmIcon(255));  // >= 95 is the storm rule
}

static void test_home_clock_owm_frame() {
    // Ordem de ICONS em tools/genlocal.py: 01d 02d 03d 04d 09d 10d 11d 13d 50d.
    TEST_ASSERT_EQUAL_UINT8(0, HomeClock::owmFrame(0));
    TEST_ASSERT_EQUAL_UINT8(1, HomeClock::owmFrame(1));
    TEST_ASSERT_EQUAL_UINT8(3, HomeClock::owmFrame(3));
    TEST_ASSERT_EQUAL_UINT8(4, HomeClock::owmFrame(61));
    TEST_ASSERT_EQUAL_UINT8(5, HomeClock::owmFrame(81));
    TEST_ASSERT_EQUAL_UINT8(6, HomeClock::owmFrame(95));
    TEST_ASSERT_EQUAL_UINT8(7, HomeClock::owmFrame(73));
    TEST_ASSERT_EQUAL_UINT8(8, HomeClock::owmFrame(45));
    TEST_ASSERT_EQUAL_UINT8(3, HomeClock::owmFrame(90));       // sem regra: 04d
    for (int c = 0; c < 256; c++) TEST_ASSERT_TRUE(HomeClock::owmFrame((uint8_t)c) < HomeClock::kOwmFrames);
}

static void test_home_clock_temp_fill_and_min_left() {
    TEST_ASSERT_EQUAL_FLOAT(0.f, HomeClock::tempFill(-10.f));
    TEST_ASSERT_EQUAL_FLOAT(100.f, HomeClock::tempFill(40.f));
    TEST_ASSERT_EQUAL_FLOAT(50.f, HomeClock::tempFill(15.f));
    TEST_ASSERT_EQUAL_FLOAT(0.f, HomeClock::tempFill(-30.f));
    TEST_ASSERT_EQUAL_FLOAT(100.f, HomeClock::tempFill(70.f));

    const float a[] = { -1.f, 40.f, 12.f };
    TEST_ASSERT_EQUAL_FLOAT(12.f, HomeClock::minLeft(a, 3));
    const float b[] = { -1.f, -1.f };
    TEST_ASSERT_EQUAL_FLOAT(-1.f, HomeClock::minLeft(b, 2));
    TEST_ASSERT_EQUAL_FLOAT(-1.f, HomeClock::minLeft(a, 0));
    const float c[] = { 0.f, 9.f };
    TEST_ASSERT_EQUAL_FLOAT(0.f, HomeClock::minLeft(c, 2));   // 0 is a real reading
}

// File size of a DIMG with these sides, bpp and colours (one palette entry = 2 bytes).
static size_t dimgSize(uint16_t w, uint16_t h, uint16_t frames, uint8_t bpp, uint16_t ncores) {
    return 16 + 2u * ncores + (size_t)frames * h * ((w * bpp + 7) / 8);
}

static void dimgHeader(uint8_t* hdr, uint16_t w, uint16_t h, uint16_t frames, uint8_t bpp, uint16_t ncores) {
    memcpy(hdr, "DIMG", 4);
    hdr[4] = w & 0xFF;       hdr[5] = w >> 8;
    hdr[6] = h & 0xFF;       hdr[7] = h >> 8;
    hdr[8] = frames & 0xFF;  hdr[9] = frames >> 8;
    hdr[10] = 0x64;          hdr[11] = 0;          // delay 100 ms
    hdr[12] = bpp;           hdr[13] = 0;
    hdr[14] = ncores & 0xFF; hdr[15] = ncores >> 8;
}

static void test_home_clock_dimg_header_rules() {
    uint8_t hdr[16];
    HomeClock::DimgInfo in;

    // 60x60 icon, 4 bpp, 3 colours, one frame.
    dimgHeader(hdr, 60, 60, 1, 4, 3);
    TEST_ASSERT_TRUE(HomeClock::dimgHeaderOk(hdr, dimgSize(60, 60, 1, 4, 3), in));
    TEST_ASSERT_EQUAL(60, in.w);
    TEST_ASSERT_EQUAL(60, in.h);
    TEST_ASSERT_EQUAL(1, in.frames);
    TEST_ASSERT_EQUAL(100, in.delay);
    TEST_ASSERT_EQUAL(3, in.ncores);
    TEST_ASSERT_FALSE(HomeClock::dimgHeaderOk(hdr, dimgSize(60, 60, 1, 4, 3) + 1, in));   // too long
    TEST_ASSERT_FALSE(HomeClock::dimgHeaderOk(hdr, dimgSize(60, 60, 1, 4, 3) - 1, in));   // too short

    // Odd width at 4 bpp: rows are whole bytes (72 px -> 36 B; 5 px -> 3 B).
    dimgHeader(hdr, 72, 69, 4, 4, 16);
    TEST_ASSERT_TRUE(HomeClock::dimgHeaderOk(hdr, dimgSize(72, 69, 4, 4, 16), in));
    TEST_ASSERT_EQUAL(36, (int)HomeClock::dimgRowBytes(72, 4));
    TEST_ASSERT_EQUAL(5, (int)HomeClock::dimgRowBytes(5, 8));
    TEST_ASSERT_EQUAL(3, (int)HomeClock::dimgRowBytes(5, 4));

    // 8 bpp at the 240 px limit; 241 px refused.
    dimgHeader(hdr, 240, 240, 1, 8, 256);
    TEST_ASSERT_TRUE(HomeClock::dimgHeaderOk(hdr, dimgSize(240, 240, 1, 8, 256), in));
    dimgHeader(hdr, 241, 10, 1, 8, 2);
    TEST_ASSERT_FALSE(HomeClock::dimgHeaderOk(hdr, dimgSize(241, 10, 1, 8, 2), in));

    // Magic, bpp, reserved byte, palette size and zero frames.
    dimgHeader(hdr, 10, 10, 1, 4, 2);
    const size_t len = dimgSize(10, 10, 1, 4, 2);
    hdr[0] = 'X';
    TEST_ASSERT_FALSE(HomeClock::dimgHeaderOk(hdr, len, in));
    dimgHeader(hdr, 10, 10, 1, 2, 2);
    TEST_ASSERT_FALSE(HomeClock::dimgHeaderOk(hdr, len, in));
    dimgHeader(hdr, 10, 10, 1, 4, 2);
    hdr[13] = 1;
    TEST_ASSERT_FALSE(HomeClock::dimgHeaderOk(hdr, len, in));
    dimgHeader(hdr, 10, 10, 1, 4, 17);   // 17 colours cannot index 4 bpp
    TEST_ASSERT_FALSE(HomeClock::dimgHeaderOk(hdr, dimgSize(10, 10, 1, 4, 17), in));
    dimgHeader(hdr, 10, 10, 0, 4, 2);    // zero frames
    TEST_ASSERT_FALSE(HomeClock::dimgHeaderOk(hdr, 16 + 4, in));
}

int main(int, char**) {
    UNITY_BEGIN();
    RUN_TEST(test_pet_header_checks_magic_size_and_frames);
    RUN_TEST(test_pet_pixel_unpacks_two_bits_left_first);
    RUN_TEST(test_pet_mood_thresholds);
    RUN_TEST(test_pet_frame_blinks_and_follows_mood);
    RUN_TEST(test_pet_bob_period_and_shows_rule);
    RUN_TEST(test_pet_kind_path_and_palette);
    RUN_TEST(test_pair_code_is_four_digits_and_expires);
    RUN_TEST(test_pair_right_code_once_then_gone);
    RUN_TEST(test_pair_three_wrong_tries_burn_the_code);
    RUN_TEST(test_pair_ten_wrong_tries_lock_and_rate_limit_starts);
    RUN_TEST(test_pair_bearer_and_constant_time_compare);
    RUN_TEST(test_limits_put_maps_every_provider);
    RUN_TEST(test_limits_bad_piece_refuses_the_whole_body);
    RUN_TEST(test_limits_missing_provider_keeps_what_the_device_has);
    RUN_TEST(test_limits_agy_names_and_family_cap);
    RUN_TEST(test_limits_future_reading_clamped_and_staleness_hour);
    RUN_TEST(test_limits_get_shape_and_age);
    RUN_TEST(test_iso8601_variants);
    RUN_TEST(test_backoff_steps_and_cap);
    RUN_TEST(test_auth_latch_needs_two_consecutive);
    RUN_TEST(test_silent_failures_before_surfacing);
    RUN_TEST(test_retry_after_seconds_date_and_cap);
    RUN_TEST(test_history_slot_tag_rejects_previous_lap);
    RUN_TEST(test_history_last_reading);
    RUN_TEST(test_pace_empty_before_reset);
    RUN_TEST(test_pace_lasts_until_reset);
    RUN_TEST(test_pace_stops_at_window_reset_and_needs_span);
    RUN_TEST(test_trend_sums_drops_and_skips_resets);
    RUN_TEST(test_markup_403_blocks_but_never_latches_auth);
    RUN_TEST(test_jwt_exp_decode);
    RUN_TEST(test_cred_derivation_order);
    RUN_TEST(test_cred_meta_labels);
    RUN_TEST(test_notice_rate_limit);
    RUN_TEST(test_attention_upsert_updates_in_place);
    RUN_TEST(test_attention_order_and_eviction);
    RUN_TEST(test_attention_expire_and_clear);
    RUN_TEST(test_attention_holds_screen);
    RUN_TEST(test_attention_hook_mapping);
    RUN_TEST(test_codex_stop_is_a_delayed_your_turn);
    RUN_TEST(test_attention_json_legacy_and_new);
    RUN_TEST(test_agent_table_roundtrip_and_unknown);
    RUN_TEST(test_stop_for_non_claude_agents_vs_claude);
    RUN_TEST(test_hook_error_and_backslash_basename);
    RUN_TEST(test_sessions_parse_unknown_cap_and_staleness);
    RUN_TEST(test_night_window_wraps_and_disables);
    RUN_TEST(test_night_brightness);
    RUN_TEST(test_routine_pomodoro_cycle_and_long_break);
    RUN_TEST(test_routine_timer_ends_and_stops);
    RUN_TEST(test_routine_limits_1_to_180_and_string_caps);
    RUN_TEST(test_routine_countdown_days_with_timezone);
    RUN_TEST(test_feeds_token_and_duration_format);
    RUN_TEST(test_feeds_age_and_clock_fallback);
    RUN_TEST(test_feeds_spend_parse_and_rules);
    RUN_TEST(test_feeds_workers_parse_pages_and_elapsed);
    RUN_TEST(test_feeds_pc_parse_and_stale);
    RUN_TEST(test_feeds_agenda_parse_window_and_ruler);
    RUN_TEST(test_feeds_json_round_trip_shape);
    RUN_TEST(test_text_glyph_set_matches_accent_list);
    RUN_TEST(test_text_copy_keeps_accents_and_folds_the_rest);
    RUN_TEST(test_text_copy_never_splits_at_the_cap);
    RUN_TEST(test_text_drop_last_and_upper);
    RUN_TEST(test_text_cores_use_clean_copy);
    RUN_TEST(test_market_normalize_list_rules);
    RUN_TEST(test_market_parse_accepts_and_refuses);
    RUN_TEST(test_market_screen_rules_and_labels);
    RUN_TEST(test_market_get_shape_and_age);
    RUN_TEST(test_home_clock_style_and_bar_clamp);
    RUN_TEST(test_home_clock_bar_tags);
    RUN_TEST(test_home_clock_owm_icon_table);
    RUN_TEST(test_home_clock_owm_frame);
    RUN_TEST(test_home_clock_temp_fill_and_min_left);
    RUN_TEST(test_home_clock_dimg_header_rules);
    RUN_TEST(test_pet_astro_kind_centring_and_fallback);
    RUN_TEST(test_dimg_near_black_and_af_glyphs);
    return UNITY_END();
}
