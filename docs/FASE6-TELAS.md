# Fase 6, parte 1: telas Today, Workers, PC e Agenda + confete do DONE

Quatro telas novas alimentadas pelo Hub, com os coletores que já estão na
`main` (`hub/lib/spend.mjs`, `hub/lib/workers.mjs`, `hub/lib/apps/pc.mjs`,
`hub/lib/apps/ics.mjs`). O desenho de cada tela é a aba de mesmo nome em
`tools/screen-sim/index.html`: o código JS da aba é a referência de layout,
coordenadas, fontes e cores (as funções `text`, `fillRect`, `pixelBar`…
equivalem às do TFT_eSPI; `statusBar` é `Display::statusBar`).

## 1. Contrato Hub → aparelho

Todos exigem o token, corpo ≤ 512 B (413), JSON/valor inválido → 400, senão
`{"ok":true}`. Cada `POST` substitui o dado daquela tela. `GET` no mesmo
caminho devolve o que o aparelho tem, mais `age_s`. Só RAM (nada no
`config.json`). Texto vindo do Hub: o aparelho troca qualquer byte fora de
ASCII imprimível por `?` (o Hub já manda ASCII).

- `POST /api/desk/spend` (saída de `buildSpendPayload`):
  `{"date":"2026-12-04","at":E,"src":[{"agent":"claude","in":520,"out":277800,"cache_r":49140000,"cache_w":946100,"sessions":2,"models":["..."]}]}`.
  Aparelho guarda até 3 fontes: `agent` (nome da tabela de agentes:
  rótulo e cor por `agentInfo`), `fresh = in + out + cache_w`,
  `cache_r`, `sessions`; `models` é ignorado. Velho (> 2 h) → `STALE`;
  > 12 h ou `date` diferente do dia local do aparelho → tela desligada.
- `POST /api/desk/workers` (saída de `buildWorkersPayload`):
  `{"at":E,"jobs":[{"name":"fase3-fw","acct":"agy","st":"running","s":1080}]}`,
  até 6; `st` ∈ `running|done|failed|stalled`; `name` ≤ 16, `acct` ≤ 4.
  Tempo dos `running` avança no aparelho: `s + (now - at)`. Tela ligada
  quando há ao menos 1 job e o dado tem < 10 min.
- `POST /api/desk/pc` (saída de `buildPcPayload`):
  `{"cpu":28,"mem":{"used_gb":29.8,"total_gb":63.2},"gpu":{"util":41,"mem_used_gb":2.4,"mem_total_gb":12,"temp_c":42}|null,"at":E}`.
  Dado com mais de 60 s → tela desligada (PC desligado ou Hub fora).
- `POST /api/desk/agenda` (saída de `buildAgendaPayload`):
  `{"title":"Daily do time","start":E,"end":E,"ongoing":false,"in_s":900,"at":E}`
  ou `{"none":true,"at":E}` (apaga). O aparelho recalcula `ongoing` e o
  tempo até o início a cada minuto a partir de `start`/`end`; tela ligada
  enquanto `end > now` e `start - now ≤ 24 h`.
- `/hook` (já existe): no `Stop`, o Hub passa a mandar `"elapsed_s"` = tempo
  desde o último `UserPromptSubmit` daquela sessão (0 se não souber).

## 2. Firmware

- Núcleo puro testável `src/data/feeds_core.h` (parsers e validação dos 4
  corpos, regras de velho/ligado, formatação `1.2M`/`340K`/`999`, duração
  `18M`/`1H05`), com testes no `native`. Armazenamento e handlers seguem o
  modelo de `sessions_core.h` + `handleDeskStatePost` e de `limits_core.h`.
- Telas, nesta ordem no `kChannels[]`, logo depois de `Quotas`:
  - `Today` (`ch_spend.cpp`, aba "Gasto do dia"): total `fresh` grande,
    `NEW TOKENS · N SESSIONS`, barra empilhada por fonte na cor do agente,
    uma linha por fonte, `CACHE READ` embaixo.
  - `Workers` (`ch_workers.cpp`, aba "Workers"): até 4 linhas; com mais de 4,
    páginas a cada 5 s (como `ch_sessions.cpp`); `running` SKY, `done`
    MINT, `failed` CORAL, `stalled` AMBER. Repinta só a linha que mudou
    (tempo do `running` muda a cada minuto).
  - `PC` (`ch_pc.cpp`, aba "PC"): CPU grande, barras MEM/GPU/VRAM
    (`pixelBar`), temperatura da GPU no status. Sem GPU, só MEM. O `tick`
    repinta só o número e as barras que mudaram.
  - `Agenda` (`ch_agenda.cpp`, aba "Agenda"): título, horário, `IN 15M`
    grande (AMBER a ≤ 5 min) ou `NOW` (CORAL) + `ENDS IN`, régua das
    próximas 2 h. Modo reunião (`mainMeetingMode()`) → título `MEETING`.
    Atualiza na virada do minuto.
- Nenhuma dessas aparece na tela de noite. Ajustes `showSpend`,
  `showWorkers`, `showPc`, `showAgenda` (padrão `true`, os 4 arquivos do
  `CLAUDE.md`, inclusive a página `data/web/index.html`); bits próprios na
  assinatura de canais.
- **Cartão DONE (fase 2):** o cartão de fim de turno (`K_SUCCESS` com título
  `DONE` vindo do `/hook`) passa a usar `SKY`; com `elapsed_s ≥ 600`, toca
  um confete curto dentro da área do cartão (y 40–200): até 24 partículas
  3×3 nas cores de destaque do tema, caindo por ~2,5 s, cada passo apaga a
  posição anterior com o fundo e desenha a nova (sem `Display::clear()`,
  sem framebuffer), e depois o cartão fica normal. Parse de `elapsed_s` no
  `HookEvent`; os cartões `K_SUCCESS` que vêm de `/push` não mudam.
- Versão `0.27.0-desk`. `CLAUDE.md`: notas curtas das telas e do confete.

## 3. Hub

- `hub/lib/feeds.mjs`: agenda dos envios, todos pela fila serial que já
  existe (`enqueue` + `postToDevice` no `server.mjs`), com o padrão "manda
  quando muda, reenvia a cada 5 min" do `limits` (`collector.mjs`):
  - PC: amostra a cada 15 s, manda sempre.
  - Workers: varre a cada 30 s.
  - Spend: lê a cada 5 min (só arquivos de hoje; nunca bloqueia o loop por
    mais de alguns ms por vez: use as funções assíncronas que já existem).
  - Agenda: com `ics_url`, busca a cada 15 min (o cache do `ics.mjs`),
    recalcula a cada 60 s; sem evento → manda `{"none":true}` uma vez.
  - 404 do aparelho (firmware antigo) → aquele feed pausa 30 min, loga uma
    vez. Sem `url`/`token` → nada.
  - Config opcional `feeds: {"pc":true,"workers":true,"spend":true,"agenda":true}`.
- `sessions.mjs`/`toDeviceHookBody`: guardar o início do turno
  (`UserPromptSubmit`) e mandar `elapsed_s` no `Stop`.
- `/status` do serviço: idade do último envio de cada feed.
- Testes com relógio, fs e aparelho falso injetados; a URL da agenda nunca
  em log.
