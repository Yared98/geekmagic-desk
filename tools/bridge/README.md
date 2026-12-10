# Ponte de migração (firmware de fábrica → desk)

O firmware de fábrica da SmallTV-Ultra (Ultra-V9.x) usa o layout 4m3m: 1 MB
para o programa e 3 MB de filesystem. O `/update` dele grava o firmware novo
no espaço livre desse 1 MB, e não cabem o dele (~505 KB) e o nosso (~730 KB)
juntos. A ponte (`src/main.cpp`, ~380 KB) cabe, já usa o nosso layout (4m1m) e
abre um `/update` igual, que recebe o filesystem e o firmware do desk.

O que a ponte faz:

- Entra na rede salva na área do SDK. Se ela estiver vazia, usa a rede do
  `/config.json` de fábrica (chaves `a` e `p`, LittleFS em 0x100000) e a grava
  na área do SDK. A senha fica no aparelho; o `/info` mostra só a rede e a
  origem (`sdk`, `stock-littlefs`, `stock-spiffs`, `form`).
- Sem rede em 60 s: AP aberto `desk-bridge` (192.168.4.1) com um formulário
  de Wi-Fi, e continua tentando a rede.
- A tela fica apagada enquanto a ponte roda.

Quem só quer gravar: use o `bridge.bin` da release `latest` e o
[FLASHING.md](../../FLASHING.md). O passo a passo abaixo é o manual, com build local.

## Passo a passo (feito em 04/12/2026 num Ultra-V9.0.54)

1. Compilar a ponte: `cd tools/bridge && py -m platformio run`.
2. Montar o filesystem do desk com `data/` + `data-local/` e um `config.json`
   com `{"api_token": "<32 hex>", "wifi_from_sdk": true}` (ver o build com
   `PLATFORMIO_DATA_DIR` no CLAUDE.md). `wifi_from_sdk` faz o primeiro boot
   copiar a rede da área do SDK para o `config.json` (`importSdkWifi` em
   `src/main.cpp`); a chave não é salva de volta. O token embutido dá acesso
   ao aparelho logo depois da gravação; quem for usar pode também parear pela
   página ou com `desk-hub pair` (código na tela).
3. `curl -F "firmware=@tools/bridge/.pio/build/bridge/firmware.bin" http://<ip>/update`
   (firmware de fábrica, sem senha). Esperar `curl http://<ip>/info`.
4. `curl -F "filesystem=@littlefs.bin" http://<ip>/update` (ponte). Esperar o `/info`.
5. `curl -F "firmware=@firmware.bin" http://<ip>/update` (ponte). Esperar o
   `/api/state` com o `fw` do desk.
6. Apagar o `littlefs.bin` montado (tem o token).

Voltar ao firmware de fábrica: pela ponte ou pelo desk, gravar o `.bin` de
fábrica no `/update`. O filesystem de fábrica já foi sobrescrito em parte;
ele volta como aparelho novo (AP de configuração da GeekMagic).
