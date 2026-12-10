// Ponte de migração (firmware de fábrica GeekMagic -> desk). Ver README.md.
//
// - Entra na rede que o aparelho já tinha: a salva na área do SDK ou, se ela
//   estiver vazia, a do /config.json do firmware de fábrica (chaves "a" e "p",
//   LittleFS ou SPIFFS em 0x100000, layout 4m3m). A senha fica só na RAM e na
//   área do SDK do próprio aparelho; nunca sai por HTTP.
// - Sem rede em 60 s: abre o AP aberto "desk-bridge" (192.168.4.1) com um
//   formulário de Wi-Fi, e continua tentando a rede.
// - /update (ESP8266HTTPUpdateServer, campos firmware e filesystem) com o
//   layout 4m1m do desk: gravar primeiro o filesystem, depois o firmware.
// - /info: JSON com a origem da rede, IP e espaço livre (sem a senha).
#include <ESP8266WiFi.h>
#include <ESP8266WebServer.h>
#include <ESP8266HTTPUpdateServer.h>
#include <LittleFS.h>
#include "spiffs_api.h"

static ESP8266WebServer server(80);
static ESP8266HTTPUpdateServer updater;

static char g_ssid[33];
static char g_pass[65];
static const char* g_src = "none";
static bool g_ap = false;
static uint32_t g_lastTry = 0;

static const uint32_t kStockFsAddr = 0x100000;   // eagle.flash.4m3m.ld
static const uint32_t kStockFsSize = 0x2FA000;

// Valor de texto de "key" num JSON simples (sem objetos aninhados).
static bool jsonStr(const String& js, const char* key, char* out, size_t cap) {
    String k = String('"') + key + '"';
    int i = js.indexOf(k);
    if (i < 0) return false;
    i = js.indexOf(':', i + k.length());
    if (i < 0) return false;
    i = js.indexOf('"', i);
    if (i < 0) return false;
    size_t n = 0;
    for (i++; i < (int)js.length(); i++) {
        char c = js[i];
        if (c == '"') { out[n] = 0; return true; }
        if (c == '\\' && i + 1 < (int)js.length()) c = js[++i];
        if (n + 1 >= cap) return false;
        out[n++] = c;
    }
    return false;
}

static bool readStockConfig(FS& fs) {
    File f = fs.open("/config.json", "r");
    if (!f) return false;
    String js = f.readString();
    f.close();
    char s[33] = {0}, p[65] = {0};
    bool ok = jsonStr(js, "a", s, sizeof(s)) && s[0] && jsonStr(js, "p", p, sizeof(p))
              && strcmp(p, "********") != 0;
    if (ok) { memcpy(g_ssid, s, sizeof(g_ssid)); memcpy(g_pass, p, sizeof(g_pass)); }
    memset(p, 0, sizeof(p));
    js = String();
    return ok;
}

static void loadCredentials() {
    struct station_config c;
    memset(&c, 0, sizeof(c));
    if (wifi_station_get_config_default(&c) && c.ssid[0]) {
        memcpy(g_ssid, c.ssid, 32);
        memcpy(g_pass, c.password, 64);
        g_src = "sdk";
    }
    memset(&c, 0, sizeof(c));
    if (g_ssid[0]) return;

    // Só leitura: sem formatar se a montagem falhar.
    {
        FS lfs(FSImplPtr(new littlefs_impl::LittleFSImpl(kStockFsAddr, kStockFsSize, 256, 8192, 2)));
        LittleFSConfig cfg(false);
        lfs.setConfig(cfg);
        if (lfs.begin()) {
            if (readStockConfig(lfs)) g_src = "stock-littlefs";
            lfs.end();
        }
    }
    if (g_ssid[0]) return;
    {
        FS sfs(FSImplPtr(new spiffs_impl::SPIFFSImpl(kStockFsAddr, kStockFsSize, 256, 8192, 2)));
        SPIFFSConfig cfg(false);
        sfs.setConfig(cfg);
        if (sfs.begin()) {
            if (readStockConfig(sfs)) g_src = "stock-spiffs";
            sfs.end();
        }
    }
}

static void tryJoin(bool persist) {
    if (!g_ssid[0]) return;
    WiFi.persistent(persist);          // true grava na área do SDK (o desk herda)
    WiFi.begin(g_ssid, g_pass);
    WiFi.persistent(false);
    g_lastTry = millis();
}

static void startAp() {
    g_ap = true;
    WiFi.mode(WIFI_AP_STA);
    WiFi.softAP("desk-bridge");
}

static void handleInfo() {
    String j;
    j.reserve(256);
    j += F("{\"bridge\":1,\"src\":\""); j += g_src;
    j += F("\",\"ssid\":\""); j += g_ssid;
    j += F("\",\"connected\":"); j += WiFi.status() == WL_CONNECTED ? F("true") : F("false");
    j += F(",\"ip\":\""); j += WiFi.localIP().toString();
    j += F("\",\"ap\":"); j += g_ap ? F("true") : F("false");
    j += F(",\"flash\":"); j += ESP.getFlashChipRealSize();
    j += F(",\"free_sketch\":"); j += ESP.getFreeSketchSpace();
    j += F(",\"sketch\":"); j += ESP.getSketchSize();
    j += '}';
    server.send(200, F("application/json"), j);
}

static void handleRoot() {
    server.send(200, F("text/html"),
        F("<!doctype html><meta name=viewport content='width=device-width'>"
          "<h3>desk-bridge</h3><p>Ponte de migra&ccedil;&atilde;o. "
          "<a href=/info>/info</a> &middot; <a href=/update>/update</a></p>"
          "<form method=post action=/wifi><p>Rede Wi-Fi<br><input name=s></p>"
          "<p>Senha<br><input name=p type=password></p><button>Conectar</button></form>"));
}

static void handleWifi() {
    String s = server.arg("s"), p = server.arg("p");
    if (s.isEmpty() || s.length() > 32 || p.length() > 64) {
        server.send(400, F("text/plain"), F("rede ou senha invalida"));
        return;
    }
    strlcpy(g_ssid, s.c_str(), sizeof(g_ssid));
    strlcpy(g_pass, p.c_str(), sizeof(g_pass));
    g_src = "form";
    server.send(200, F("text/plain"), F("ok, conectando"));
    tryJoin(true);
}

void setup() {
    Serial.begin(115200);
    Serial.println(F("\n=== desk-bridge ==="));
    loadCredentials();
    Serial.printf_P(PSTR("[bridge] rede: %s (%s)\n"), g_ssid[0] ? g_ssid : "-", g_src);

    WiFi.persistent(false);
    WiFi.mode(WIFI_STA);
    WiFi.hostname("desk-bridge");
    tryJoin(strncmp(g_src, "stock", 5) == 0);

    updater.setup(&server, "/update");
    server.on("/", HTTP_GET, handleRoot);
    server.on("/info", HTTP_GET, handleInfo);
    server.on("/wifi", HTTP_POST, handleWifi);
    server.begin();
}

void loop() {
    server.handleClient();
    const uint32_t now = millis();
    if (WiFi.status() == WL_CONNECTED) return;
    if (!g_ap && now > 60000UL) startAp();
    if (g_ssid[0] && now - g_lastTry >= 30000UL) tryJoin(false);
}
