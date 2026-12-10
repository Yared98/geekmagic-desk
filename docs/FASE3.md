# Fase 3: limites pelo Hub

Objetivo: os limites de uso (Claude, Codex, agy) passam a vir do Hub no PC. O
aparelho deixa de buscar com cookie do claude.ai e token do Codex, e ganha a
tela **Quotas** no estilo do Forecast. Os leitores já existem e têm testes em
`hub/lib/limits/` (`claude.mjs`, `agy.mjs`, `codex.mjs`, `index.mjs`).

## 1. Contrato: `POST /api/desk/limits`

Token obrigatório (como `/api/desk/state`), corpo ≤ 1024 B, resposta
`{"ok":true}`; corpo inválido → 400; grande → 413. Toda chave é opcional; um
provedor ausente não apaga o que o aparelho já tem.

```json
{
  "claude": { "at": 1796360000,
              "five": { "left": 39, "reset": 1796370000 },
              "week": { "left": 35, "reset": 1796900000 } },
  "codex":  { "at": 1796360000, "five": { ... }, "week": { ... } },
  "agy":    { "at": 1796360000,
              "fam": [ { "name": "GEMINI", "five": { ... }, "week": { ... } },
                       { "name": "CL/GPT", "five": { ... }, "week": { ... } } ] }
}
```

- `at`: epoch (s) da leitura no PC (não do envio). `left`: % **restante**,
  0–100, número. `reset`: epoch (s); `0` ou ausente = sem reset conhecido.
  Janela ausente = não informada (fica `-1` no aparelho).
- `agy.fam`: até 3 famílias, `name` ASCII maiúsculo ≤ 10 caracteres.
- `GET /api/desk/limits` (token) devolve o que o aparelho tem, no mesmo
  formato, mais `"age_s"` por provedor.

## 2. Hub (`hub/`)

- **Execução sem shell** (`execFile`, `windowsHide`, timeout 20 s, saída ≤
  64 KB, `cwd` = pasta de config do Hub) com `DESK_HUB_INTERNAL=1` no env.
  `desk-hub hook <ia>` sai na hora com 0 quando `DESK_HUB_INTERNAL=1` (senão
  o próprio `claude -p "/usage"` dispararia hooks, marcaria atividade e o Hub
  consultaria de novo em laço).
- **Binários:**
  - Claude: config `claude_bin`; senão `claude.exe` no PATH; senão, para
    cada `claude.cmd` no PATH, `<pasta>\node_modules\@anthropic-ai\claude-code\bin\claude.exe`;
    senão `~/.local/bin/claude(.exe)`. Nunca rodar `.cmd`/`.bat` (exige
    shell). Em Linux/macOS, `claude` no PATH.
  - agy: config `agy_bin`; senão `%LOCALAPPDATA%\agy\bin\agy.exe` (Windows)
    ou `agy` no PATH. Comando: `agy usage` (não chama modelo, ~3 s).
  - Sem binário → provedor desligado, sem erro repetido no log (uma linha).
- **Fontes por provedor:**
  - Claude: `runClaudeUsage` (já recusa `num_turns > 0` ou custo > 0) e o
    arquivo da status line `~/.claude/quota/claude.json` se existir
    (`parseStatusline`); `pickFreshest` escolhe por janela. Converte
    `used_pct` → `left = 100 - used`.
  - agy: `runAgyUsage`. Nome da família: contém "gemini" → `GEMINI`;
    "claude" ou "gpt" → `CL/GPT`; senão a primeira palavra em maiúsculas,
    ≤ 10. `remaining_pct` já é `left`; reset `null` → `0`.
  - Codex: `.jsonl` de `~/.codex/sessions/**` modificados nos últimos 7 dias,
    no máximo os 5 mais novos, lendo só os últimos 256 KB de cada;
    `latestCodexLimits`. Sem a pasta → desligado.
- **Quando ler:** um `Poller` por provedor (`minIntervalS` 300, `intervalS`
  600; Codex `minIntervalS` 60, é só leitura de arquivo). Evento do agente
  (`claude`, `agy`, `codex`, vindo de `/event` ou `/ingest`) chama
  `markActivity()`. Ao subir o `serve`, todos ficam pendentes uma vez (leitura
  inicial). Um timer de 60 s (`unref`) chama `tick()`.
- **Envio:** monta o corpo do §1 com o último dado bom de cada provedor (um
  erro de leitura não apaga o dado anterior) e manda pela mesma fila serial
  dos outros envios ao aparelho, quando o corpo muda e, sem mudança, a cada
  5 min (o aparelho pode ter reiniciado; ele guarda só na RAM). Corpo > 1024 B
  → corta famílias do agy.
- **CLI:** `desk-hub limits` faz uma leitura agora e imprime o resumo
  (provedor, janela, % restante, reset local, idade, fonte); `--json` imprime o
  corpo do §1; `--send` também envia ao aparelho. Nunca imprime saída crua.
- **`/status`** do serviço ganha `limits: { claude: {age_s, source}|null, … }`.
- **Log:** só resumo (`limits claude ok five=39 week=35 src=usage`) ou o
  motivo da recusa; nunca a saída crua dos comandos.
- Testes com `exec` e relógio injetados; amostras reais já estão em
  `hub/testdata/limits/`. Nada de chamar `claude` ou `agy` de verdade nos
  testes.

## 3. Firmware

- **Dados:** `POST /api/desk/limits` preenche `g_claude` / `g_codex`
  (`usage_types.h`) e um novo `AgyData` (até 3 famílias:
  `name[11]`, `fiveLeft`, `fiveReset`, `weekLeft`, `weekReset`; mais
  `valid`, `lastOk`). Claude: `sessionPct = five.left`, `weeklyPct =
  week.left`. Codex: `primary` = `five` (`primaryWinSec` 18000), `secondary`
  = `week` (`secondaryWinSec` 604800); conferir que os rótulos de
  `ch_codex.cpp` e `ch_aidash.cpp` saem certos. `valid = true`, `cred = OK`,
  `lastOk = at`. Cada atualização com dado novo chama
  `UsageHistory::record(g_claude, g_codex)` (a tela Trend continua igual).
  Mudança de forma (sem dado → com dado) pede redesenho completo; mudança de
  valor fica com o `tick()` das telas.
- **Remover a busca no aparelho:** jobs `claude`, `codex`, `codex-resets`
  do agendador, `Api::fetchClaude/fetchCodex/fetchCodexResets` e seus
  parsers que não servirem mais, campos `claudeKey`, `codexToken`,
  `codexDeviceId` (Settings, `storage.cpp`, `web.cpp`, seção de contas do
  `data/web/index.html`; o `/api/export` deixa de trazê-los) e os avisos
  `sys:*` de credencial de Claude/Codex. **Ficam:** `tlsGetStream` e os jobs
  de status (`status-claude`, `status-openai`), clima e o anel de histórico.
  Na leitura do `config.json` antigo, as chaves removidas são ignoradas.
- **Sem dado do Hub:** `cred = NOT_SET` e as telas Claude/Codex/AI ficam
  desligadas (como hoje sem chave). `Setup` passa a mostrar "PAIR THE HUB" /
  `desk-hub pair` e só aparece quando não chegou nada do Hub (sessões ou
  limites) desde o boot e o uptime passou de 2 min.
- **Velho:** dado do Hub é velho quando `now - lastOk > 60 min` (substitui a
  regra de 3 × intervalo para esses provedores): hero esmaecido e `STALE 1H`.
- **Tela `Quotas`** (`src/channels/ch_quotas.cpp`), no estilo de
  `ch_forecast.cpp` (título no topo, linhas com faixa lateral de 2 px, a
  linha em destaque com fundo `PANEL`):
  - Uma linha por fonte com dado: `CLAUDE`, `CODEX`, `AGY GEMINI`,
    `AGY CL/GPT` (até 4; `rowH` 48 a partir de y = 32, sem invadir a faixa
    de y = 230).
  - Linha: rótulo (Silkscreen-12) à esquerda e, à direita, o reset da janela
    de 5 h (`5H 2H10M`, DMMono-11, `MUTED`); abaixo, duas barras finas
    (`5H` e `WK`), cada uma com o % restante à direita. Cor da barra por
    restante: > 50% `SKY`/verde do tema, 20–50% âmbar, < 20% `CORAL`.
  - Destaque (`PANEL` + faixa `CORAL`) na linha com o menor % restante de
    5 h. Linha de provedor velho: texto `INK_DIM` e `STALE` no lugar do reset.
  - Sem `Display::clear()` no `tick()`: cache por linha com sentinelas e
    repintura só da linha que mudou (regras do `CLAUDE.md`).
  - Ligada quando há ao menos uma fonte com dado; ajuste `showQuotas`
    (padrão `true`, os 4 arquivos de ajustes); vem logo depois de `AI` no
    `kChannels[]`, com bit próprio na assinatura de canais.
- **Versão:** `0.26.0-desk`. Testes `native` para o parser do corpo (§1)
  em um `limits_core.h` puro (limites, campos ausentes, `left` fora de 0–100
  é recusado, mais de 3 famílias corta).
- `CLAUDE.md`: trocar as notas de busca por cookie/credenciais pelo novo
  caminho (curto).
