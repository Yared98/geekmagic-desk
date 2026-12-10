# Gravar o geekmagic-desk na GeekMagic SmallTV-Ultra

Tudo é feito pelo Wi-Fi: sem abrir a caixa, sem solda, sem adaptador USB-TTL.
As imagens prontas ficam na release
[`latest`](https://github.com/Yared98/geekmagic-desk/releases/tag/latest),
recompilada a cada push na `main`:

| Arquivo | Para quê |
|---|---|
| `firmware.bin` | O firmware do desk. É o único arquivo de uma atualização normal. |
| `littlefs.bin` | Fontes, página web e pets. **Apaga a configuração** do aparelho. |
| `bridge.bin` | Ponte de migração, usada só para sair do firmware de fábrica. |

Dá para baixar clicando nos arquivos da página da release, ou pelo terminal.

### Terminal: macOS, Linux e Windows

Os comandos usam o `curl`, que já vem no macOS, no Windows 10/11 e na maioria
dos Linux (se faltar: `sudo apt install curl`, ou o equivalente da sua
distribuição). Abra o terminal **na pasta onde ficam os `.bin`**.

- **macOS:** app **Terminal**. **Linux:** qualquer terminal. Use os blocos
  marcados **macOS e Linux**.
- **Windows:** **PowerShell** (menu Iniciar, digite "PowerShell"). Use os
  blocos marcados **Windows**. Eles chamam `curl.exe`, com o `.exe`: no
  PowerShell, `curl` sozinho é outro comando e dá erro com estes parâmetros.

Os comandos usam variáveis (`IP`, `TOKEN`): troque só o valor entre aspas na
primeira linha de cada bloco e rode as linhas uma por uma.

**macOS e Linux:**

```bash
curl -L -O https://github.com/Yared98/geekmagic-desk/releases/download/latest/firmware.bin
curl -L -O https://github.com/Yared98/geekmagic-desk/releases/download/latest/littlefs.bin
curl -L -O https://github.com/Yared98/geekmagic-desk/releases/download/latest/bridge.bin
```

**Windows (PowerShell):**

```powershell
cd $HOME\Downloads
curl.exe -L -O https://github.com/Yared98/geekmagic-desk/releases/download/latest/firmware.bin
curl.exe -L -O https://github.com/Yared98/geekmagic-desk/releases/download/latest/littlefs.bin
curl.exe -L -O https://github.com/Yared98/geekmagic-desk/releases/download/latest/bridge.bin
```

> **Não use as imagens do glimmer** (`Avinava/glimmer/releases`). Elas gravam o
> projeto original, não o desk.

Depois da gravação, siga [docs/COMECE-AQUI.md](docs/COMECE-AQUI.md): página do
aparelho, pareamento e Hub.

---

## Qual é o seu caso

- **O aparelho já roda o desk** (a página em `http://desk.local/` é a do desk):
  [Atualizar](#atualizar-um-desk). É só o `firmware.bin`.
- **O aparelho está com o firmware de fábrica** (Ultra-V9.x, página da
  GeekMagic): [Primeira gravação](#primeira-gravação-firmware-de-fábrica). É
  feita pela ponte.
- **O aparelho roda o glimmer original:** não precisa da ponte (o glimmer já
  usa o layout do desk e o `/update` dele é aberto).
  1. Grave o `firmware.bin` pela rede de casa (primeira linha dos blocos
     abaixo). O desk liga com a rede do glimmer.
  2. Pareie pela página `http://<ip>/` para pegar o token (aba **Agents**).
  3. Grave o `littlefs.bin` com o token. Ele apaga a configuração; se o
     aparelho abrir o `desk-setup`, configure a rede pelo celular.

  **macOS e Linux:**

  ```bash
  IP="192.168.1.50"                                   # IP do aparelho
  curl -F "firmware=@firmware.bin" "http://$IP/update"
  TOKEN="cole-o-token-aqui"                           # depois de parear
  curl -u "desk:$TOKEN" -F "filesystem=@littlefs.bin" "http://$IP/update"
  ```

  **Windows (PowerShell):**

  ```powershell
  $IP = "192.168.1.50"                                # IP do aparelho
  curl.exe -F "firmware=@firmware.bin" "http://$IP/update"
  $TOKEN = "cole-o-token-aqui"                        # depois de parear
  curl.exe -u "desk:$TOKEN" -F "filesystem=@littlefs.bin" "http://$IP/update"
  ```

---

## Atualizar um desk

**Só o firmware.** Mantém configuração, token, histórico e as imagens
pessoais (`data-local`). Pela aba **Device** da página (usuário `desk`, senha
= token do aparelho), ou:

**macOS e Linux:**

```bash
TOKEN="cole-o-token-aqui"
curl -u "desk:$TOKEN" -F "firmware=@firmware.bin" http://desk.local/update
```

**Windows (PowerShell):**

```powershell
$TOKEN = "cole-o-token-aqui"
curl.exe -u "desk:$TOKEN" -F "firmware=@firmware.bin" http://desk.local/update
```

O token aparece na aba **Agents** depois que o navegador foi pareado. Se
`desk.local` não for encontrado (comum em Linux sem Avahi e em algumas redes
Windows), use o IP do aparelho no lugar.

**O filesystem só quando a página ou as fontes mudaram** (pasta `data/`).
Gravar o `littlefs.bin` da release:

- apaga a configuração e cria um token novo, então é preciso parear de novo a
  página e o Hub (`desk-hub pair`);
- apaga as imagens de uso pessoal, se você tinha;
- volta à rede salva na área do SDK, se o aparelho passou pela ponte. Se não
  passou, cai no Wi-Fi aberto `desk-setup` e a rede é configurada pelo celular.

Para manter a configuração, monte a imagem com o `config.json` exportado,
seguindo a receita *Flashing* do [CLAUDE.md](CLAUDE.md). Ela precisa de
PlatformIO e de um clone do repositório.

---

## Primeira gravação (firmware de fábrica)

O firmware de fábrica reserva 1 MB para o programa e 3 MB para arquivos. O
`/update` dele não tem espaço para o desk (~735 KB) junto com ele mesmo
(~505 KB) e **recusa** o `firmware.bin`, sem estragar nada. A ponte
(`bridge.bin`, ~380 KB) cabe, já usa o layout de memória do desk e abre um
`/update` igual, que recebe os outros dois arquivos. Detalhes em
[tools/bridge/README.md](tools/bridge/README.md).

> **Nunca grave o `littlefs.bin` direto no firmware de fábrica.** Ele
> sobrescreve os arquivos de que o firmware de fábrica precisa para ligar, e
> o aparelho fica sem Wi-Fi e sem AP. Só a [gravação por UART](#recuperação-por-uart)
> traz de volta (Avinava/glimmer#4).

### 1. Pôr o aparelho na rede de casa (firmware de fábrica)

Se ele já mostra um IP da sua rede na tela, pule para o passo 2.

1. Aparelho novo abre o Wi-Fi aberto **`GIFTV`**. Para apagar uma rede velha,
   ligue e desligue três vezes logo que a barra de progresso começar.
2. Conecte o celular no `GIFTV` e abra `http://192.168.4.1/`.
3. **Scan**, escolha a rede de casa (só 2,4 GHz), digite a senha e salve.
4. O aparelho reinicia e mostra o IP da rede de casa na tela.

Grave sempre **pela rede de casa**, não pelo `GIFTV`: no AP do aparelho, o
envio trava no meio.

### 2. Gravar a ponte, o filesystem e o firmware

Rode uma linha por vez. Depois de cada gravação, o aparelho reinicia (~20 s;
a tela pode ficar apagada ou parada). Repita o comando de conferência logo
abaixo dela até ele responder, antes de seguir.

**macOS e Linux:**

```bash
IP="192.168.1.50"                                      # o IP que aparece na tela
curl -F "firmware=@bridge.bin" "http://$IP/update"     # firmware de fábrica, sem senha
curl "http://$IP/info"          # {"bridge":1,"src":"stock-littlefs","connected":true,...}
curl -F "filesystem=@littlefs.bin" "http://$IP/update" # pela ponte
curl "http://$IP/info"          # responde de novo
curl -F "firmware=@firmware.bin" "http://$IP/update"   # pela ponte
curl "http://$IP/api/state"     # {"fw":"0.33.2-desk","wifi":"connected",...}
```

**Windows (PowerShell):**

```powershell
$IP = "192.168.1.50"                                       # o IP que aparece na tela
curl.exe -F "firmware=@bridge.bin" "http://$IP/update"     # firmware de fábrica, sem senha
curl.exe "http://$IP/info"      # {"bridge":1,"src":"stock-littlefs","connected":true,...}
curl.exe -F "filesystem=@littlefs.bin" "http://$IP/update" # pela ponte
curl.exe "http://$IP/info"      # responde de novo
curl.exe -F "firmware=@firmware.bin" "http://$IP/update"   # pela ponte
curl.exe "http://$IP/api/state" # {"fw":"0.33.2-desk","wifi":"connected",...}
```

Na ponte e no desk, uma gravação que deu certo responde com
`Update Success! Rebooting...`.
Se o `curl` disser que não achou o arquivo, o terminal não está na pasta dos
`.bin` (no Windows, `cd $HOME\Downloads`; no macOS e Linux, `cd ~/Downloads`).

O IP costuma continuar o mesmo. Se não responder, procure o aparelho no
roteador ou rode `ping desk.local` (depois do último passo).

Sobre a ponte:

- Ela entra na rede que o firmware de fábrica usava, lida da configuração
  dele, e a deixa salva para o desk. A senha não sai do aparelho; o `/info`
  mostra só o nome da rede.
- Se não conseguir entrar em 60 s, abre o Wi-Fi aberto `desk-bridge`. Conecte
  o celular nele e abra `http://192.168.4.1/`: a página tem um formulário de
  rede e o mesmo `/update`.

Depois do último passo, o desk liga já na rede de casa. Se não houver rede
salva, abre o Wi-Fi `desk-setup`: conecte o celular e abra
`http://192.168.4.1/`, aba **Wi-Fi**.

### Voltar ao firmware de fábrica

Grave o `.bin` de fábrica da GeekMagic pelo `/update` do desk (aba
**Device**). Ele volta como aparelho novo, com o Wi-Fi `GIFTV`.

---

## Compilar em vez de baixar

```bash
pio run -e nodemcuv2              # .pio/build/nodemcuv2/firmware.bin
pio run -e nodemcuv2 -t buildfs   # .pio/build/nodemcuv2/littlefs.bin
pio run -d tools/bridge           # tools/bridge/.pio/build/bridge/firmware.bin (a ponte)
pio test -e native                # testes das regras do firmware
```

Os comandos são os mesmos nos três sistemas. Instalar o PlatformIO (precisa
de Python 3):

- **macOS e Linux:** `pipx install platformio` (ou `pip install platformio`).
- **Windows:** `py -m pip install platformio`. Se o `pio` não for
  encontrado depois, use `py -m platformio` no lugar dele (por exemplo,
  `py -m platformio run -e nodemcuv2`).

A imagem da release leva um `config.json` com `{"wifi_from_sdk": true}`,
criado só no CI. Sem ele, depois da ponte o desk abre o `desk-setup` em vez de
entrar na rede salva.

---

## Referência do hardware

| Item | Valor |
|---|---|
| MCU | ESP8266, 4 MB de flash |
| Layout de fábrica | `eagle.flash.4m3m.ld` (1 MB de programa, 3 MB de LittleFS em 0x100000) |
| Layout do desk e da ponte | `eagle.flash.4m1m.ld` (LittleFS de 1 MB em 0x300000) |
| Tela | ST7789V 240×240, precisa de `invertDisplay(true)` |
| Luz de fundo | GPIO5, PWM **ativo em nível baixo** (0 = máximo) |
| USB-C | Só alimentação, sem dados |
| `/update` | `POST`, campo `firmware` ou `filesystem`. Aberto no de fábrica e na ponte; no desk, Basic `desk:<token>` (aberto só no `desk-setup` sem rede salva). |

---

## Recuperação por UART

Para um aparelho sem Wi-Fi, sem AP e com a tela preta (por exemplo, o
`littlefs.bin` gravado direto no firmware de fábrica). A ROM de boot do
ESP8266 não pode ser sobrescrita pelo ar, então a gravação serial sempre
funciona:

- **Material:** adaptador USB-TTL de **3,3 V** (CP2102, CH340 ou FT232), fios
  e ferro de solda. Os pinos são as ilhas da borda do ESP-12F (passo de 2 mm).
- **Mapa das ilhas:**
  [docs/hardware/ultra-uart-solda.jpg](docs/hardware/ultra-uart-solda.jpg).
  - Na fileira ao lado do USB-C: GND … GPIO0 (4ª) … RX, e TX junto da antena.
  - VCC fica na outra fileira, na ilha mais longe da antena.
- **Ligações:** TXD do adaptador → RX da placa, RXD → TX, GND → GND.
- **Alimentação:** pelo USB-C **ligado no mesmo PC** do adaptador. Com
  carregador de parede, a porta COM caía (diferença de terra). Deixe o 3V3 do
  adaptador solto; nunca as duas alimentações juntas.
- **GPIO0:** estanhe a ilha e encoste-a na blindagem metálica (GND) com uma
  pinça enquanto liga o USB-C; solte depois de ~3 s. A 74 880 baud a ROM
  mostra `boot mode:(1,6)`, que é o modo de gravação.
- **Windows:** o CP2102 aparece com erro 28 até instalar o "CP210x Universal
  Windows Driver" da Silicon Labs (baixar pelo navegador, depois
  `pnputil /add-driver silabser.inf /install` como administrador).
- **esptool v5** (`pip install esptool`): sem reset automático (DTR/RTS não
  ligados) e a **115200 baud**. A 460800 a leitura falhou no meio. No
  Windows, se `esptool` não for encontrado, use `py -m esptool`.
- **Porta:** troque `COM12` pela do adaptador. Windows: `COMn` (Gerenciador
  de Dispositivos, "Portas"). macOS: `/dev/cu.usbserial-…` ou
  `/dev/cu.wchusbserial-…` (`ls /dev/cu.*`). Linux: `/dev/ttyUSB0` (seu
  usuário precisa estar no grupo `dialout`; `sudo usermod -aG dialout $USER`
  e entrar de novo). No macOS e no Linux o driver do CP2102 e do CH340
  costuma já vir no sistema.

Os comandos são iguais nos três sistemas, só muda a porta:

```bash
esptool --port COM12 --baud 115200 --before no-reset --after no-reset read-flash 0 0x100000 backup.bin  # opcional
esptool --port COM12 --baud 115200 --before no-reset --after no-reset write-flash 0x0 firmware.bin 0x300000 littlefs.bin
```

Leva cerca de um minuto, e o esptool confere o hash de cada imagem. Desligue,
ligue sem o GPIO0 no GND, e o desk sobe (log serial a 115 200:
`=== geekmagic-desk v… ===`).

---

## Créditos

A gravação pelo ar na primeira vez foi descoberta pela comunidade, e o
procedimento vem do [glimmer](https://github.com/Avinava/glimmer). A ideia de
que a primeira gravação exigia UART vinha de tentativas pelo `GIFTV`, onde o
envio trava; pela rede de casa ele termina sem problema.
