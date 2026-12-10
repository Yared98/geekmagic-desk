# Fase 5: rotina de trabalho (especificação, parte do aparelho)

Foco/pomodoro, timer, recado, modo reunião e contagem regressiva, controlados
pela página do aparelho e por HTTP (o Hub ganha comandos depois:
`desk-hub foco 25`, `desk-hub recado "Volto em 10 min"`). **Avisos das IAs
(fila de atenção) sempre têm prioridade** sobre essas telas.

## Estado (`src/data/routine_core.h`, puro e testado no `native`)

```
mode      off | focus | break | timer      (um por vez)
endsAt    epoch em que o modo acaba        startedAt  epoch de início
label     ≤ 15 caracteres (ex.: "deep work")
cycle     pomodoro: true = ao fim do foco entra pausa curta (5 min) e, ao fim
          da pausa, volta o foco (25 min) até desligar; 4º foco → pausa de 15
round     contador de focos concluídos no ciclo
note      recado ≤ 39 caracteres ("" = sem recado)
meeting   bool: modo reunião
countdown {label ≤ 15, at epoch}  (at = 0 = sem contagem)
```

Funções puras: `start(mode, minutes, label, cycle, now)`, `stop()`,
`tick(now)` → evento `NONE | ENDED | NEXT_PHASE` (para o firmware tocar o
cartão de aviso), `remaining(now)`, `progress(now)` 0..100,
`daysLeft(now, tzOffsetMin)` para a contagem. Minutos de 1 a 180.

## API (todas exigem o token; corpo ≤ 512 B)

- `POST /api/desk/routine` `{"mode":"focus","minutes":25,"label":"api","cycle":true}`
  / `{"mode":"timer","minutes":10}` / `{"mode":"off"}` → estado atual.
- `POST /api/desk/note` `{"text":"Volto em 10 min"}` (`""` apaga).
- `POST /api/desk/meeting` `{"on":true}`.
- `POST /api/desk/countdown` `{"label":"ferias","at":1798761600}` (`at:0` apaga).
- `GET /api/desk/routine` → tudo acima, com `remaining_s`.
- Persistência: `note`, `meeting` e `countdown` vão para o `config.json`
  (padrão de 4 arquivos do `CLAUDE.md`); o modo em andamento não (reiniciou,
  acabou).

## Telas

- **Focus** (`ch_focus.cpp`): enquanto `mode != off`, **é a única tela da
  rotação** (como a de noite), mas a fila de atenção continua interrompendo.
  Barra de status com o nome do modo (`FOCUS`, `BREAK`, `TIMER`) na cor
  (focus CORAL, break MINT, timer SKY); tempo restante grande em VT323
  (`24:59`, repintado só quando o segundo muda e só na faixa do número);
  `label` e `round` (`2/4`) em DMMono-11; barra de 9 segmentos (`pixelBar`)
  com o progresso. Ao fim (`ENDED`/`NEXT_PHASE`): cartão `sys:routine` K_INFO
  de 15 s ("FOCUS DONE" / "BREAK OVER") pela fila de atenção.
- **Note**: com recado, uma faixa no rodapé de Clock e Home (`note` em
  DMMono-11, AMBER) e uma tela própria na rotação com o recado grande
  (VT323-44, quebra em até 2 linhas).
- **Meeting**: com `meeting` ligado, os cartões e as telas Agents e Sessions
  mostram só o agente, nunca `project`, `body`/detalhe ou `tool`.
- **Countdown**: tela na rotação quando `at` está no futuro: `label` e os
  dias que faltam em VT323 (`12 DAYS`, `TOMORROW`, `TODAY`).

## Página do aparelho (`data/web/index.html`)

Painel "Rotina": botões `Foco 25/5`, `Foco 50/10`, `Timer` (campo de
minutos), `Parar`; campo de recado com salvar/apagar; interruptor de modo
reunião; contagem (rótulo + data). Usa `this.api` (token) como o resto.

## Testes e versão

Testes novos em `test/test_logic/test_main.cpp` para `routine_core.h`
(ciclo 25/5 com pausa longa no 4º, timer acaba, limites 1..180, dias da
contagem com fuso). `FW_VERSION` `0.25.0-desk`. Nota curta no `CLAUDE.md`.
