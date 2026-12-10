#include "api.h"
#include "display.h"
#include "limits_core.h"
#include <ESP8266WiFi.h>
#include <WiFiClientSecureBearSSL.h>
#include <ArduinoJson.h>

String Api::formatCountdown(time_t t) {
    time_t now = time(nullptr);
    if (now < 1000000000L) return "--";                 // clock not synced yet
    long diff = (long)(t - now);
    if (diff <= 0) return "now";
    long h = diff / 3600;
    long m = (diff % 3600) / 60;
    if (h >= 24) { char b[8]; snprintf_P(b, sizeof(b), PSTR("%ldd"), (h + 12) / 24); return b; }
    if (h >= 1)  { char b[10]; snprintf_P(b, sizeof(b), PSTR("%ldh %ldm"), h, m);   return b; }
    char b[8]; snprintf_P(b, sizeof(b), PSTR("%ldm"), m); return b;
}

bool Api::isStale(time_t lastOk) {
    time_t now = time(nullptr);
    return Limits::isStale(lastOk, now);
}

void Api::staleText(time_t lastOk, char* buf, size_t n) {
    if (!isStale(lastOk)) { if (n) buf[0] = '\0'; return; }
    char d[8]; TimeUtil::shortDuration((long)(time(nullptr) - lastOk), d, sizeof(d));
    snprintf_P(buf, n, PSTR("STALE %s"), d);
}

static const char* provName(bool claude, bool token) {
    return claude ? (token ? "CLAUDE KEY" : "CLAUDE") : (token ? "CODEX TOKEN" : "CODEX");
}

void Api::adviceText(const ClaudeData& cl, const CodexData& cx, char* buf, size_t n) {
    if (n) buf[0] = '\0';
    // 1. A credential problem outranks any advice: the numbers aren't live.
    if (CredState::bad(cl.cred) || CredState::bad(cx.cred)) {
        bool claude = CredState::bad(cl.cred);
        Cred c = claude ? cl.cred : cx.cred;
        if (c == Cred::BLOCKED) snprintf_P(buf, n, PSTR("%s BLOCKED \xC2\xB7 RETRYING"), provName(claude, false));
        else snprintf_P(buf, n, PSTR("%s %s"), provName(claude, true), c == Cred::EXPIRED ? "EXPIRED" : "REJECTED");
        return;
    }
    if (!cl.valid || !cx.valid || cl.weeklyPct < 0 || cx.primaryPct < 0) return;
    time_t now = time(nullptr);
    if (now < 1000000000L) return;
    struct Cand { const char* name; float pct; time_t reset; const ResetGrant* g; } c[2] = {
        {"CLAUDE", cl.weeklyPct, cl.weeklyReset, &cl.resets},
        {"CODEX",  cx.primaryPct, cx.primaryReset, &cx.resets},
    };
    // 2. Nearly out, but a limit-reset credit can be spent right now.
    for (auto& k : c) {
        if (k.pct < 15.0f && k.g->left && k.g->usable) {
            snprintf_P(buf, n, PSTR("%s: %u RESET%s AVAILABLE"), k.name, k.g->left, k.g->left > 1 ? "S" : "");
            return;
        }
    }
    // 3. Use-it-or-lose-it: an allowance that resets soon with plenty unused.
    int pick = -1;
    for (int i = 0; i < 2; i++) {
        long left = (long)(c[i].reset - now);
        if (c[i].reset <= now || left > 48L * 3600L || c[i].pct < 25.0f) continue;
        if (pick < 0 || c[i].reset < c[pick].reset) pick = i;
    }
    if (pick >= 0) {
        char d[8]; TimeUtil::shortDuration((long)(c[pick].reset - now), d, sizeof(d));
        snprintf_P(buf, n, PSTR("USE %s \xC2\xB7 RESETS %s"), c[pick].name, d);
        return;
    }
    int most = c[0].pct >= c[1].pct ? 0 : 1;
    if (c[most].pct < 15.0f) { snprintf_P(buf, n, PSTR("BOTH LOW")); return; }
    snprintf_P(buf, n, PSTR("MOST ROOM: %s %.0f%%"), c[most].name, c[most].pct);
}

// ── shared TLS GET ───────────────────────────────────────────────────────────
//
// ESP8266 BearSSL is memory-hungry. A fresh client per request; the body is
// streamed straight into a filtered ArduinoJson parse, so the full payload is
// never held in RAM.

static Api::TlsResult tlsGetStreamOnce(const char* url,
                                       const std::function<void(HTTPClient&)>& addHeaders,
                                       const std::function<bool(Stream&)>& onBody) {
    Api::TlsResult r;
    BearSSL::WiFiClientSecure sc;
    sc.setInsecure();
    sc.setBufferSizes(4096, 1024);                      // 4K rx (cert chain), 1K tx
    HTTPClient http;
    http.useHTTP10(true);                               // no chunked encoding → streamable
    http.setTimeout(15000);
    if (!http.begin(sc, url)) {
        Serial.printf_P(PSTR("[tls] http.begin failed, heap=%u, maxblk=%u\n"), ESP.getFreeHeap(), ESP.getMaxFreeBlockSize());
        r.code = -2;                                    // -2 = begin() failed (URL/TLS init)
        return r;
    }
    static const char* kHeaders[] = {"Retry-After"};
    http.collectHeaders(kHeaders, 1);
    addHeaders(http);
    r.code = http.GET();                                // negative = HTTPClient error
    Serial.printf_P(PSTR("[tls] GET → %d, heap=%u, maxblk=%u\n"), r.code, ESP.getFreeHeap(), ESP.getMaxFreeBlockSize());
    r.retryAfter = FetchPolicy::retryAfterSec(http.header("Retry-After").c_str(), time(nullptr));
    if (r.code == HTTP_CODE_OK) {
        r.parsed = onBody(http.getStream());
    } else if (r.code == 401 || r.code == 403) {
        // A JSON API answering with markup means an edge (Cloudflare) is
        // challenging this device — not the provider rejecting the key.
        Stream& s = http.getStream();
        uint32_t until = millis() + 2000;
        while (millis() < until) {
            int c = s.read();
            if (c < 0) { if (!http.connected()) break; delay(5); continue; }
            if (c == ' ' || c == '\n' || c == '\r' || c == '\t') continue;
            r.markup = (c == '<');
            break;
        }
    }
    http.end();
    return r;
}

// Wraps the single attempt with one auto-retry on transient connection
// failures. BearSSL handshakes on ESP8266 fail ~5-10% of the time under heap
// pressure; a brief retry after teardown recovers most. HTTP errors (4xx/5xx)
// are not retried here — the per-source backoff owns that.
Api::TlsResult Api::tlsGetStream(const char* url,
                                 const std::function<void(HTTPClient&)>& addHeaders,
                                 const std::function<bool(Stream&)>& onBody) {
    // Free the VLW font cache (~2-5 KB) and let the heap settle before BearSSL
    // alloc — TLS 1.2 handshake needs ~25 KB peak and ESP8266 is tight.
    Display::releaseFont();
    yield(); delay(20);
    Serial.printf_P(PSTR("[tls] heap=%u maxblk=%u url=%s\n"), ESP.getFreeHeap(), ESP.getMaxFreeBlockSize(), url);

    TlsResult r = tlsGetStreamOnce(url, addHeaders, onBody);
    if (r.code < 0) {
        Serial.printf_P(PSTR("[tls] retry after %d ...\n"), r.code);
        yield(); delay(200);
        r = tlsGetStreamOnce(url, addHeaders, onBody);
        Serial.printf_P(PSTR("[tls] retry → %d\n"), r.code);
    }
    return r;
}
