# geekmagic-desk

Um monitor de mesa para quem programa com IA. É um firmware para a
**GeekMagic SmallTV-Ultra** (ESP8266, tela 240×240) com um **Hub** que roda no
seu computador. A tela mostra:

- quais sessões estão trabalhando;
- quem está **esperando a sua aprovação**;
- quanto sobra dos limites de uso;
- foco, agenda e clima.

Funciona com Claude Code, Codex, agy (Antigravity), Gemini CLI e OpenCode.

É um fork do [glimmer](https://github.com/Avinava/glimmer), de onde vêm a
base do firmware, a instalação pelo Wi-Fi e os cartões de aprovação.

## Como funciona

```
 Claude Code ─┐
 Codex ───────┤ hooks e
 agy, Gemini ─┤ logs locais     ┌──────────────────┐  rede local, token  ┌───────────────┐
 OpenCode ────┘ ──────────────▶ │ desk-hub (no PC) │ ──────────────────▶ │ SmallTV-Ultra │
                                │ sessões, limites,│                     │ só desenha    │
                                │ PC, agenda, foco │                     └───────────────┘
                                └──────────────────┘
```

- **O aparelho não guarda senha nem cookie de conta.** O Hub lê os limites e
  as sessões no seu computador, com as ferramentas que você já usa, e manda
  ao aparelho só o que vai na tela.
- **Nada é aprovado pela tela.** As aprovações continuam no terminal; o
  cartão some quando você responde.
- **O que nunca sai do PC:** prompts, respostas, saídas de ferramentas e
  caminhos completos. Do projeto, só o nome da pasta vai ao aparelho, e
  chaves e tokens que apareçam no texto são mascarados.

## Telas

| Tela | Mostra |
|---|---|
| **Aprovação** (cartão) | Qual IA, qual projeto, o que quer fazer e há quanto tempo espera. Segura a tela, e uma faixa âmbar aparece em todas as telas. |
| **Agents** / **Sessions** | Os cartões na fila e as sessões abertas, com o estado de cada uma. |
| **Home** | Três estilos: **Info** (relógio, clima e barras de limite), **Pet** ou **Relógio** (relógio grande, ícone do clima e duas barras à escolha). |
| **Claude**, **Codex**, **AI**, **Quotas** | Limites de 5 h e da semana, quando renovam, e qual IA usar agora. |
| **Today** | Tokens de hoje por IA. |
| **Trend** | Uso por dia nos últimos 7 dias. |
| **Workers** | Tarefas de workers em segundo plano (logs de agy e opencode). |
| **PC** | CPU, memória e GPU do computador. |
| **Agenda** | O evento de agora ou o próximo, de um link `.ics`. |
| **Market** | Até 6 cotações: dólar, cripto, B3 e bolsa americana. |
| **Weather** / **Forecast** | Clima agora e os próximos 3 dias (Open-Meteo, sem chave). |
| **Focus**, **Countdown**, **Note** | Pomodoro e timer, contagem regressiva, recado na tela. |
| **Pet** | Um bichinho animado quando nenhuma IA está trabalhando. |
| **Night** / **Clock** / **Info** | Relógio de noite (escurecido ou tela apagada), relógio, rede e memória. |

Cada tela pode ser ligada ou desligada na página do aparelho, e as que não
têm dados somem sozinhas. O simulador em
[`tools/screen-sim`](tools/screen-sim/index.html) desenha todas no navegador,
com as mesmas fontes e cores.

## Começar

1. **Gravar o aparelho:** [FLASHING.md](FLASHING.md).
   - As imagens prontas ficam na release
     [`latest`](https://github.com/Yared98/geekmagic-desk/releases/tag/latest).
   - Um aparelho com o firmware de fábrica passa antes pela ponte
     (`bridge.bin`). Nunca grave o `littlefs.bin` direto nele.
2. **Configurar:** [docs/COMECE-AQUI.md](docs/COMECE-AQUI.md). Mostra como
   abrir `http://desk.local/`, parear o navegador e escolher cidade, telas e
   estilo da Home.
3. **Instalar o Hub** (Node.js 20+, sem dependências):

   ```bash
   node hub/desk-hub.mjs pair desk.local   # digite o código que aparece na tela
   node hub/desk-hub.mjs install all       # hooks nas IAs instaladas
   node hub/desk-hub.mjs test claude       # cartão de teste na tela
   ```

   Comandos, feeds e opções: [hub/README.md](hub/README.md).

Para atualizar depois, grave **só o `firmware.bin`**: ele mantém a
configuração. O `littlefs.bin` apaga a configuração.

## Hardware

- **Chip:** ESP8266 a 160 MHz, ~30 KB de RAM livre. A tela é desenhada por
  partes, nunca inteira na memória.
- **Tela:** ST7789 240×240 IPS, com cores invertidas.
- **Luz de fundo:** GPIO5, ativa em nível baixo.
- **Flash:** 4 MB, com 1 MB de LittleFS para fontes, página web e
  configuração.
- **USB-C:** só alimentação. **Wi-Fi:** só 2,4 GHz.

## Desenvolvimento

```bash
pio run -e nodemcuv2               # firmware
pio run -e nodemcuv2 -t buildfs    # filesystem (data/ -> LittleFS)
pio run -d tools/bridge            # ponte de migração
pio test -e native                 # testes das regras do firmware no PC
node --test "hub/test/*.test.mjs"  # testes do Hub
```

- **Para agentes:** [AGENTS.md](AGENTS.md) (orientação) e
  [CLAUDE.md](CLAUDE.md) (regras aprendidas na prática: fontes, memória,
  redesenho parcial, gravação).
- **Planos e decisões:** [docs/PLANO.md](docs/PLANO.md) e os `docs/FASE*.md`.
- **Arquivos de uso pessoal:** algumas imagens e fontes entram só nas
  gravações locais, por `data-local/` (fora do git, gerado por
  `tools/genlocal.py`). São elas o relógio Agency FB, os ícones e o astronauta
  da GeekMagic e um pet. Sem elas, as telas usam o desenho próprio do desk.

O CI ([`.github/workflows/build.yml`](.github/workflows/build.yml)) faz o
seguinte a cada push na `main`:

1. roda os testes;
2. compila firmware, filesystem e ponte;
3. substitui a release `latest`.

## Uso pessoal e avisos

- Projeto de hobby, para uso pessoal e educacional, sem garantia.
- **Os limites de uso** vêm das suas próprias ferramentas, no seu computador:
  - Claude: `claude -p "/usage"`.
  - Codex: os logs locais em `~/.codex/sessions`.
  - agy: `agy usage`.

  Esses formatos podem mudar sem aviso.
- **Credenciais:** use só com as suas contas. A senha do Wi-Fi e o token do
  aparelho ficam na flash dele, em texto puro. Mantenha o aparelho numa rede
  em que você confia, e trate os backups de configuração como senha.
- **Marcas:** sem vínculo com a GeekMagic, a Anthropic, a OpenAI ou o Google.
  Nenhuma arte ou fonte deles é distribuída neste repositório.

## Licença e créditos

MIT, como o glimmer: [LICENSE](LICENSE).

- [glimmer](https://github.com/Avinava/glimmer), de Avinava: a base do
  firmware, inspirada no [Clawdmeter](https://github.com/HermannBjorgvin/Clawdmeter).
- [TFT_eSPI](https://github.com/Bodmer/TFT_eSPI): driver da tela.
- Fontes [VT323](https://fonts.google.com/specimen/VT323),
  [Silkscreen](https://fonts.google.com/specimen/Silkscreen),
  [DM Mono](https://fonts.google.com/specimen/DM+Mono) e
  [Pixelify Sans](https://fonts.google.com/specimen/Pixelify+Sans) (OFL).
- Clima: [Open-Meteo](https://open-meteo.com/).
