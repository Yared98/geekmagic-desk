# geekmagic-desk: plano

Um monitor de mesa para quem programa com IA, no GeekMagic SmallTV-Ultra
(placa 2BGI2-SMALLTV, ESP8266, tela 240×240), inspirado no Miblo
(miblo.ai). Este repositório é um fork do
[glimmer](https://github.com/Avinava/glimmer) (MIT), que já resolve o
hardware, a instalação sem abrir o aparelho, a atualização pelo Wi-Fi, a
página de ajustes e o aviso de aprovação do Claude Code e do Codex.

Não usamos código, firmware, marca nem arte do Miblo: só a lista de recursos
como referência do que um aparelho desses pode fazer. O firmware do Miblo
Desk é proprietário e não deve ser gravado aqui.

## 1. A decisão de arquitetura

O glimmer busca os limites de uso **dentro do aparelho**: você cola no
dispositivo o cookie `sessionKey` do claude.ai e o token do chatgpt.com, que
ficam em texto puro no LittleFS e consultam endereços internos, não
documentados, dos sites. Isso tem três problemas: segredos no aparelho,
risco com os termos de uso, e cada busca TLS ocupa ~25 KB dos ~30 KB de RAM.

Aqui o trabalho pesado vai para um **Hub** no computador, e o aparelho vira
uma tela:

```
 Claude Code ─┐ hooks / status line
 Codex ───────┤ hooks / logs locais
 OpenCode ────┤ plugin
 Gemini, agy ─┘ hooks
        │  (desk-hub hook <ferramenta>, sempre sai em < 1 s e com código 0)
        ▼
 ┌────────────────────────┐   HTTP na rede local, JSON ≤ 2 KB,   ┌───────────────┐
 │ desk-hub (no PC)       │── token do pareamento ─────────────▶ │ SmallTV-Ultra │
 │ sessões, limites,      │◀── mDNS / estado ────────────────────│ (firmware)    │
 │ apps, foco, timer      │                                      │ só desenha    │
 └────────────────────────┘                                      └───────────────┘
```

- **Nenhum segredo de conta no aparelho.** Os limites vêm dos dados que as
  próprias ferramentas gravam no seu computador (status line do Claude Code,
  logs do Codex).
- **O agente nunca depende do Hub.** O hook responde na hora e sempre com
  sucesso; se o Hub ou a tela caírem, a IA segue igual.
- **Nada é aprovado sozinho.** A tela só avisa. Aprovar pelo celular (fase 7)
  exige uma decisão sua para cada pedido.

### Linguagem do Hub

**Node ≥ 20, sem dependências** (decidido em 03/12/2026; a sugestão inicial
era Go). O Go não estava instalado e o Node já vem com o Claude Code e o
OpenCode, então não há runtime novo para instalar. O mesmo script serve de hook
(`node hub/desk-hub.mjs hook claude`), sem `bash`, `curl` e `jq`, que é o que
atrapalhava o `tools/agents/glimmer-hook.sh` no Windows.

## 2. Mapa dos recursos

Legenda: ✅ já existe no glimmer · 🟡 existe em parte · ❌ falta.

| Recurso (referência: Miblo) | glimmer hoje | Plano |
|---|---|---|
| Ligar no Wi-Fi pelo celular | 🟡 AP aberto `glimmer-setup` e página em 192.168.4.1 (sem QR code) | Fase 1: QR code do AP na tela |
| Página de ajustes na rede (`*.local`) | ✅ `glimmer.local` | Fase 1: renomear |
| Atualização pelo Wi-Fi | ✅ `POST /update`, **sem senha** | Fase 1: exigir o código da tela |
| Parear com código de 4 dígitos | ❌ | Fase 1 |
| Lista de sessões (até 20, várias IAs) | ❌ só cartões de aprovação | Fase 2: tela "Sessões" com paginação |
| Pedido de permissão em âmbar até responder | ✅ cartão + faixa âmbar, some ao responder | Fase 2: alimentar pelo Hub |
| "Terminou" em azul, confete nas tarefas longas | ✅ `0.27.0-desk` | Fase 2 |
| Limites de 5 h e semanal, reset, ritmo | ✅ Claude e Codex, mas por cookie no aparelho | Fase 3: mesmos dados vindos do Hub |
| Claude Code | ✅ hooks | Fase 2: via `desk-hub hook` |
| Codex | ✅ hooks | Fase 4 |
| OpenCode, Gemini CLI, agy, Qwen, Kimi, Cursor, Copilot | ❌ | Fase 4 (OpenCode, Gemini e agy primeiro) |
| Cartões que a IA manda (MCP/HTTP) | ✅ `/push` e `/mcp` | Fase 2: passar pelo Hub também |
| Relógio, clima | ✅ | Mantém |
| Pomodoro (25/5) e modo foco | ❌ | Fase 5 |
| Modo reunião (esconde nomes de projeto) | ❌ | Fase 5 |
| Recado ("Volto em 10 min") | ❌ | Fase 5 |
| Timer, contagem regressiva, lembretes | ❌ | Fase 5 |
| Apps: CPU/memória do PC, agenda (.ics), Bitcoin | 🟡 PC e agenda em `0.27.0-desk` | Fase 6 |
| Pet quando você para | ✅ `0.28.0-desk` | Fase 6 |
| Modo noite | ✅ dim, só relógio ou tela apagada | Mantém |
| Aprovar e responder pelo celular | ❌ | Fase 7 (opcional) |
| Pets visitando outros aparelhos na rede | ❌ | Fora do escopo por ora |
| 7 idiomas | 🟡 telas em inglês; textos com acento do português e do espanhol em `0.29.0-desk` | Português e inglês |

## 3. Fases

Cada fase vira um ou mais arquivos de tarefa para um worker (um worktree e
uma branch por tarefa), revisados antes de integrar.

**Estado em 04/12/2026** (detalhes em `docs/FASE2.md`, `FASE3.md`,
`FASE5.md`, `FASE6-TELAS.md`):

| Fase | Estado |
|---|---|
| 0 hardware | ✅ feita |
| 1 base do fork | ✅ `0.23.0-desk` |
| 2 Hub + sessões | ✅ Hub em Node, tela Sessions, hooks do Claude Code e do agy instalados e conferidos; `/ingest` na rede local para o Grok Build de outra máquina; confete do DONE na parte 1 da fase 6 |
| 3 limites pelo Hub | ✅ `0.26.0-desk`: Claude (`/usage`) e agy (`agy usage`) pelo Hub, tela Quotas; o aparelho não guarda mais cookie nem token de conta |
| 4 mais IAs | 🟡 OpenCode 2.x (plugin) e agy conferidos ao vivo; o Gemini CLI é o nome antigo do agy (adaptador mantido, sem uso próprio); Codex com adaptador e testes, sem uso real (não instalado). Qualquer IA pode pedir atenção com texto livre: `desk-hub notify` / `POST /notify` |
| 5 rotina | ✅ firmware `0.25.0-desk` + comandos `desk-hub foco/timer/recado/reuniao/contagem` |
| 6 apps e pet | ✅ `0.28.0-desk`: telas Today, Workers, PC e Agenda pelo Hub, confete do DONE, ícones nas Quotas, pet (sprite no LittleFS). `0.30.0-desk`: tela Market com até 6 ativos escolhidos no aparelho (B3, moedas, cripto, EUA; `docs/COTACAO.md`). Fotos depois |
| 7 celular | ❌ aprovar pelo celular fora do escopo; a página do aparelho funciona no celular (`0.29.3-desk`, abas em `#routine` etc.) |
| acentos | ✅ `0.29.0-desk`: fontes com os acentos do português e do espanhol, texto UTF-8 no firmware (`text_core.h`) e no Hub (`text.mjs`) |

### Fase 0: validar o hardware (sem código novo)

1. Colocar o firmware de fábrica no Wi-Fi de casa pelo AP `GIFTV`
   (`FLASHING.md`, passo 1). A porta USB-C do Ultra **só dá energia**, então
   tudo é pelo Wi-Fi.
2. Anotar a versão do firmware de fábrica e guardar um caminho de volta: a
   GeekMagic publica os firmwares em
   [GeekMagicClock/smalltv-ultra](https://github.com/GeekMagicClock/smalltv-ultra),
   e o [Times-Z/GeekMagic-Open-Firmware](https://github.com/Times-Z/GeekMagic-Open-Firmware)
   tem o backup de fábrica 9.0.40 e o guia de backup.
3. Gravar o glimmer original (release `latest`) pela rede de casa e
   conferir tela, cores, brilho e a página de ajustes. Só então seguir com o
   fork.

### Fase 1: base do fork

**Feita em 03/12/2026** (firmware `0.23.0-desk`, testada no aparelho): nome
`desk`, token gerado no primeiro boot e pareamento por código de 4 dígitos
(`src/data/pair_core.h`), proteção de `/update`, ajustes, export, import,
reset, reboot e dos endpoints de agente, QR code do AP (conferido só
decodificando a imagem gerada no PC; a tela física ficou para o próximo reset
de fábrica, por decisão do usuário). A CI própria fica
para quando houver remoto no GitHub. A biblioteca do QR (`ricmoo/QRCode`)
gasta ~600 B de RAM estática com tabelas fora da flash; mover para PROGMEM se
a heap apertar.

- Nome próprio: hostname mDNS, AP de configuração, textos da tela e
  `FW_VERSION` (`src/core/config.h`, `platformio.ini`, `display.cpp`,
  `ch_setup.cpp`, `ch_attention.cpp`, `data/web/index.html`).
- Pareamento: o aparelho mostra 4 dígitos; quem digita recebe um token.
  `/update`, `/api/import`, `/api/export` e os endpoints do Hub passam a
  exigir o token (hoje estão abertos na rede).
- QR code do AP de configuração na tela.
- CI do fork publicando as próprias imagens (quando houver remoto no GitHub).

### Fase 2: Hub mínimo com o Claude Code (Windows primeiro, depois WSL)

- `hub/` em Node (era Go no plano inicial): `desk-hub serve` (serviço local), `desk-hub hook claude`
  (lê o JSON do hook no stdin, resume e manda ao serviço), `desk-hub pair`,
  `desk-hub install claude` (mescla os hooks no `~/.claude/settings.json`
  com backup).
- Estados por sessão: trabalhando, precisa de você, terminou, parada. Chave =
  `session_id`; mostra o nome da pasta e a ferramenta em uso, nunca o prompt.
- Firmware: endpoint `POST /api/desk/state` (lista compacta de sessões) e a
  tela **Sessões** (até 6 linhas por página, ponto colorido por estado). O
  pedido de permissão continua usando a fila de atenção que já existe.
- Cartão "terminou" em azul; confete curto dentro do cartão quando a sessão
  rodou mais de N minutos (respeitando o redesenho parcial do `CLAUDE.md`).

### Fase 3: limites pelo Hub

- Claude Code, duas fontes oficiais, sem cookie nem token no Hub (conferido
  em 03/12/2026, Claude Code 2.1.331):
  - status line: `rate_limits.five_hour` / `seven_day` (`used_percentage`,
    `resets_at`). Só roda com o `claude` no terminal; no app desktop não roda
    e o dado envelhece (é o que o Miblo usa, segundo miblo.ai/docs).
  - `claude -p "/usage" --output-format json`: responde sem chamar o modelo
    (`num_turns 0`, custo 0) com `Current session: 61% used · resets …` e
    `Current week (all models): 65% used · resets …`. O Hub roda isso a cada
    10 min enquanto houver atividade do Claude (no máximo a cada 5 min), usa o
    dado mais novo das duas fontes e mostra a idade. O texto pode mudar entre
    versões: parser com testes e amostras em `hub/testdata/`.
- agy: `agy usage` / `agy -p '/usage'` (limite semanal e de 5 h por família
  de modelo).
- Codex: ler os eventos de limite dos logs de sessão em `~/.codex/sessions/`.
  **Conferir o formato atual** antes de escrever o parser.
- O Hub preenche os mesmos `usage_types.h` que as telas Claude, Codex, AI
  e Trend já usam, então elas seguem iguais.
- Tirar do aparelho a busca por cookie/token (libera heap e remove os
  segredos). Os parsers e testes de `usage_parse.h` podem ficar para o Hub.

### Fase 4: mais IAs

Ordem: Codex, OpenCode (plugin JS que chama o Hub), Gemini CLI (hooks),
Antigravity/agy (conferir que eventos expõe). Para cada uma, registrar no
`hub/` quais estados ela informa (algumas não avisam quando esperam
aprovação).

### Fase 5: rotina de trabalho

Foco/pomodoro, modo reunião, recado, timer de 1 a 180 min, contagem
regressiva com data e lembretes. Comandos no Hub (`desk-hub foco 25`,
`desk-hub recado "Volto em 10 min"`) e numa página local. Avisos de sessão
sempre têm prioridade sobre essas telas.

### Fase 6: apps e pet

- Apps alimentados pelo Hub: CPU/memória/GPU do PC, próxima reunião (link
  .ics), cotação.
- Pet: sprites pequenos e indexados no LittleFS, desenhados só na região que
  muda. Aparece após alguns minutos sem atividade, com a hora e os limites
  numa plaquinha. Arte própria.

### Fase 7 (opcional): aprovar pelo celular

O hook de permissão do Claude Code pode devolver uma decisão. O Hub segura o
pedido por um tempo limitado, manda ao celular e, sem resposta, devolve a
decisão ao terminal. Requisitos antes de começar: canal cifrado de ponta a
ponta (ex.: ntfy próprio ou bot do Telegram com segredo), confirmação com
biometria/PIN no celular, registro de auditoria local e nunca aprovar nada
automaticamente.

## 4. Riscos e limites conhecidos

- **RAM de ~30 KB**: telas e JSON do Hub precisam caber; nada de framebuffer
  inteiro. Regras em `CLAUDE.md`.
- **LittleFS de 1 MB**: fontes (~432 KB com acentos) + página (~83 KB) +
  sprites dos pets (~530 KB no total). Orçar antes de desenhar.
- **Glifos**: ASCII, `°`, `·` e os acentos do português e do espanhol
  (`0.29.0-desk`). Outros caracteres viram a letra base, ASCII ou `?`
  (`src/data/text_core.h`, `hub/lib/text.mjs`). Cada glifo a mais custa
  flash do LittleFS e ~12 B de RAM enquanto a fonte está carregada.
- **Wi-Fi só 2,4 GHz** e a gravação inicial deve ser pela rede de casa, não
  pelo AP do aparelho (`FLASHING.md`).
- **Formatos das ferramentas mudam**: status line, logs do Codex e hooks de
  cada IA precisam de testes com amostras reais guardadas em `hub/testdata/`.
