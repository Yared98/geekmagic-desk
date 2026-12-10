# Fase 6, parte 2: pet

Um bichinho próprio (arte original deste projeto) que aparece quando os
agentes estão parados, com a hora e as cotas numa plaquinha. O desenho e os
quadros estão na aba **Pet** de `tools/screen-sim/index.html`: o bloco
`<script type="text/plain" id="scr-pet">` é a referência de layout,
coordenadas, fontes e cores, e o objeto `FRAMES` dele é a fonte única da arte.

## Orçamento do LittleFS

`data/` tem ~351 KB de 1 MB (fontes ~256 KB + página ~83 KB). O pet são 4
quadros de 32x32 em 2 bits por pixel: 4 × 256 B + 8 B de cabeçalho ≈ 1 KB.

## Arte → `data/pet/pet.bin`

`tools/genpet.py` (Python 3, sem dependências) lê o bloco `scr-pet` do
simulador, pega os quadros de `FRAMES` na ordem `idle`, `blink`, `tired`,
`sleep` e grava `data/pet/pet.bin`:

- Cabeçalho de 8 B: `"PET1"`, u8 largura (32), u8 altura (32), u8 número de
  quadros (4), u8 0.
- Cada quadro: largura × altura / 4 bytes, 2 bits por pixel, linha a linha,
  o pixel mais à esquerda nos 2 bits mais altos do byte.
- Índices: `.` = 0 (fundo), `o` = 1 (sombra, `0x69F4`), `b` = 2 (corpo,
  `Theme::LILAC`), `w` = 3 (claro, `Theme::INK`).
- Falha com mensagem clara se algum quadro não tiver 32 linhas de 32
  caracteres válidos.

## Firmware

- `src/data/pet_core.h` (puro, testado no `native`):
  - `petHeaderOk(buf, len, w, h, frames)`: valida o cabeçalho (`PET1`,
    32x32, 1 a 8 quadros, tamanho do arquivo coerente).
  - `petPixel(frameBytes, w, x, y)` → índice 0..3.
  - `enum PetMood { P_IDLE, P_TIRED, P_SLEEP }`;
    `petMood(idleS, minLeftPct)`: `idleS ≥ 3600` → `P_SLEEP`; senão
    `0 ≤ minLeftPct < 20` → `P_TIRED`; senão `P_IDLE` (`minLeftPct < 0` =
    sem dado).
  - `petFrame(mood, ms)`: `P_SLEEP` → 3; `P_TIRED` → 2; `P_IDLE` → 0; em
    `P_IDLE` e `P_TIRED`, quadro 1 (piscada) quando `ms % 4000 < 200`.
  - `petBob(mood, ms)`: 0 ou 2 px; troca a cada 1 s (`P_SLEEP`: a cada 2 s).
  - `petShows(enabled, nightFace, idleS)`: `enabled && !nightFace &&
    idleS ≥ 300`.
- Atividade: `mainNoteActivity()` em `main.cpp` guarda o instante (millis)
  da última atividade; o boot conta como atividade. Chamado em
  `handleHook` (todo evento) e em `handleDeskStatePost` quando alguma sessão
  está `working` ou `needs_you`. `mainIdleS()` devolve os segundos parados.
- `src/channels/ch_pet.cpp`, canal `Pet`, **primeiro** no `kChannels[]`
  (antes de `Home`/`Clock`), bit próprio na assinatura de canais, fora da
  tela de noite:
  - `draw()`: `Display::clear()`, sombra, plaquinha (hora `HH:MM` em
    VT323-44 e uma linha com CLAUDE e AGY em % restante na janela de 5 h,
    `--` sem dado, valor em CORAL abaixo de 20%), sprite em 3x.
  - Sprite: lê só o quadro atual de `/pet/pet.bin` (LittleFS) para um buffer
    estático de 256 B (relê só quando o quadro muda). Desenha linha a linha
    juntando pixels iguais em faixas (`fillRect` de `run × 3` por 3 px);
    índice 0 pinta `Theme::BG`, para apagar o quadro anterior. Nada de
    framebuffer, nada de `Display::clear()` no `tick`.
  - `tick()` (5 Hz): recalcula quadro e respiração; redesenha o sprite só
    quando um dos dois muda (ao subir/descer 2 px, apaga a faixa que ficou
    descoberta). A hora repinta na virada do minuto e a linha das cotas
    quando o texto muda. Em `P_SLEEP`, "z" e "Z" como no simulador.
  - Arquivo ausente ou inválido: desenha só a plaquinha e um texto `PET`
    no lugar do bicho; nunca trava.
  - Cotas: Claude = `ctx.claude->sessionPct` (se `valid`); AGY = menor
    `fiveLeft` entre as famílias de `ctx.agy` (se `valid`). `minLeftPct` do
    humor = o menor dos dois (ou −1 sem dado).
- Ajuste `showPet` (padrão `true`) nos 4 arquivos do `CLAUDE.md`, rótulo
  "Pet when idle" na página.
- Versão `0.28.0-desk`. `CLAUDE.md`: nota curta do pet e do `genpet.py`.
