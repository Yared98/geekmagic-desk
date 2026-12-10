# Home única: informações, pet ou relógio

As telas `Home` e `PetHome` viraram uma só: `Home`. O ajuste `homeStyle`
escolhe o desenho: `0` Home de informações (seção 2), `1` Home com pet (o
desenho do antigo `PetHome`, `ch_pet_home.cpp`, sem mudanças de layout) e
`2` Home Relógio (seção 4).

## 1. Ajustes (as quatro partes do `CLAUDE.md`)

- `homeStyle` (`home_style` no `config.json`, padrão `0`), rótulo "Home
  style" (Info / Pet / Clock) na aba Screen, logo abaixo da lista de canais.
  Substituiu o antigo ajuste de pet (`home_pet`): ao carregar, sem `home_style`,
  `home_pet` `true` vira `1`. A migração antiga de `show_pet_home` continua valendo.
- Sai `showPetHome` (`show_pet_home`). Migração ao carregar: se não houver
  `home_pet` e `show_pet_home` for `true`, então `homeStyle = 1` e
  `showHome = true`. O web UI perde o item "Pet dashboard". O seletor
  "Pet character" continua.
- `kChannels[]` perde a linha `PetHome` e o bit 23 da assinatura (dois bits,
  `homeStyle & 3`) faz a troca valer no próximo slide. `chHomeEnabled`
  continua `showHome`. `chHomeDraw`/`chHomeTick` escolhem o desenho pelo
  `homeStyle`: `petHomeDraw`/`petHomeTick` ou `homeClockDraw`/`homeClockTick`.
  O `Status` do web UI deve mostrar `Home`.

## 2. Home sem pet (240×240)

Faixas fixas; uma faixa sem dado fica vazia (não sobe as de baixo). Todo
texto externo passa por `Text::copy`/`fitLine`. `tick()` repinta só a faixa
cujo valor mudou (cache com sentinelas, como hoje).

| y | Conteúdo |
|---|---|
| 4–60 | Relógio VT323-64 em x=8: HH INK, `:` CORAL, MM AMBER (era VT323-86). |
| 8–40 | Coluna direita: temperatura VT323-32 INK alinhada à direita em x=232; y=44 condição (DMMono-11 INK_DIM, à direita). Sem "feels". |
| 64 | Data `FRI DEC 04` (DMMono-11 MUTED) em x=8. |
| 80 | Divisor pontilhado. |
| 86 / 104 / 122 | Até 3 linhas de limite, só das IAs com dado, nesta ordem: `CL` (CORAL, Claude), `CX` (LILAC, Codex), `AG` (cor do agy em `agentInfo`, menor `fiveLeft` das famílias). Mesmo estilo de `paintUsageRow`. Se o conjunto de IAs mudar, repinta a faixa 84–140 inteira. |
| 142 | Divisor pontilhado. |
| 148 | Sessões (`sessions_core`): `● 2 WORKING  ● 1 NEEDS YOU` (ponto MINT para trabalhando, AMBER para precisa de você; só os grupos com contagem > 0). Sem sessões ou dado velho: `NO ACTIVE SESSIONS` MUTED. |
| 164 | Próxima reunião (agenda dos feeds): `15:00 Daily do time` INK; `NOW` MINT antes do título se em andamento; `IN 12M` AMBER se começa em ≤ 15 min. Sem reunião visível: vazio. |
| 180 | Cotação (`market`): um ativo por vez, trocando a cada 5 s: `PETR4  R$41,39  +0,3%` (rótulo INK, preço INK_DIM, variação MINT/CORAL/MUTED como na tela Market). Sem dado: vazio. |
| 196–210 | `TODAY` + `Nh LEFT` à esquerda e a faixa de 24 horas compacta (altura 8) com o marcador da hora atual em AMBER. |
| 216 | Rodapé (DMMono-11): recado em AMBER se houver, senão aviso de chuva, senão `HOME`; IP à direita em MUTED. |

A tira de 2 px em y=230 continua sendo do `chrome`.

## 3. Simulador

A aba `Home` de `tools/screen-sim/index.html` passa a ter o desenho sem pet
acima (o `PetHome` segue na aba dele, rotulado "Home + pet").

## 4. Home Relógio (`homeStyle` 2)

Terceiro desenho da Home, inspirado no relógio do tema de fábrica. Código:
`ch_home_clock.cpp` (canal `Home`), regras puras em `src/data/home_clock_core.h`
(testes no `native`), imagens em `src/ui/dimg.{h,cpp}`. Layout em 240×240
(conferir com a aba `Home Relógio` do simulador):

| y / x | Conteúdo |
|---|---|
| 6–24, x 8 | Temperatura Silkscreen-16 AMBER (`18°C`, `64°F` com °F) e, à direita, a umidade numa etiqueta MINT. Sem clima: `--`, sem etiqueta. |
| 28–51 | Condição (PixelifySans-22 INK), cortada até caber em 166 px. |
| 0–59, x 178 | Ícone do clima 60×60 (`/gm/w.dimg`, quadro `HomeClock::owmFrame`); sem o arquivo, o ícone 16×16 em 3×. |
| 52–131 | Relógio: HH INK, `:` INK_DIM, MM AMBER. AF80 em y=64 se `/fonts/AF80.vlw` existir, senão VT323-86 em y=56. 12 h quando `clock_24h` está desligado. |
| 66–85, x 178 | Etiqueta das sessões (Silkscreen-12): `WAIT n` AMBER (precisa de você, inclui "sua vez"), `WORK n` MINT, `IDLE` INK_DIM. |
| 92–129, x 206 | Segundos centrados: AF40 se existir, senão VT323-44. |
| 132–153 | Data `dd/mm/aaaa` (PixelifySans-22 INK) e o dia da semana em MINT. |
| 176 e 202 | Duas barras: ícone 16×16 em x 6, rótulo `5H`/`WK` em x 26 (vazio para temperatura e umidade), cápsula em x 46 (70×14) e valor DMMono-14 em x 122. Valor em CORAL abaixo de 20 %, MUTED sem dado ou com dado velho (> 1 h). |
| 156–225, x 162 | Astronauta (`/gm/astro.dimg`), um quadro por tick (5 Hz). Sem o arquivo, o pet em 2× no canto (172,162), quadro de repouso. |

Ajustes (quatro arquivos): `home_style` (`homeStyle`, 0/1/2), `home_bar1` e
`home_bar2` (`homeBar1`/`homeBar2`, padrão 1 e 2; fontes: 0 desligada,
1 claude_5h, 2 claude_week, 3 codex_5h, 4 codex_week, 5 agy_5h, 6 agy_week,
7 temperatura, 8 umidade). O web UI mostra as duas barras só com o estilo 2.

Fontes, ícones grandes e o astronauta vêm de `data-local/` pelo
`tools/genlocal.py` (fora do git). Sem eles o relógio usa VT323, o ícone 16×16
e o pet. Formato DIMG: cabeçalho e quadros em `src/data/home_clock_core.h`.
A Home com pet (`homeStyle` 1) também usa o ícone 30×30 (`/gm/w30.dimg`) em (65, 75) quando existe.

Barras: claude_5h = `sessionPct`, claude_week = `weeklyPct` (% restante);
codex_5h = `primaryPct`, codex_week = `secondaryPct` só se for janela real
(sem `secondaryTag`); agy = menor `fiveLeft`/`weekLeft` entre as famílias.
