# Cotação configurável (tela Market)

O usuário escolhe até 6 ativos (ações da B3, moedas, cripto, ações dos EUA)
na página do aparelho ou pelo `desk-hub cotacao`. O Hub busca os preços e
empurra ao aparelho, como as outras telas da fase 6 (`docs/FASE6-TELAS.md`).
O aparelho não faz TLS para isso e não guarda chave de API.

## 1. Símbolos e fontes (Hub)

A lista mora no aparelho (ajuste `marketSymbols`, persistido no
`config.json`), para poder ser trocada pelo celular. O Hub lê a lista com
`GET /api/desk/market` a cada 1 min (e no start).

Normalização (igual no Hub e no aparelho): maiúsculas, separador vírgula ou
espaço, sem repetidos, no máximo 6, cada um `[A-Z0-9.-]{1,12}`, texto final
`"PETR4,USD-BRL,BTC,AAPL"` com no máximo 80 bytes. Inválidos são descartados.

Roteamento de cada símbolo (`hub/lib/apps/market.mjs`):

| Símbolo | Fonte | Rótulo na tela |
|---|---|---|
| tem `-` (`USD-BRL`, `BTC-USD`) | AwesomeAPI | parte antes do `-` (`USD`, `BTC`) |
| só um código conhecido de moeda/cripto (`USD EUR GBP JPY ARS CAD AUD CHF CNY BTC ETH SOL XRP DOGE LTC`) | AwesomeAPI como `X-BRL` | o código |
| `^[A-Z]{4}\d{1,2}$` (`PETR4`, `TAEE11`, `AAPL34`) | brapi | o ticker |
| resto (`AAPL`, `NVDA`, `BRK.B`) | Finnhub | o ticker (até 7 bytes) |

- **AwesomeAPI** (sem chave): `GET https://economia.awesomeapi.com.br/json/last/USD-BRL,BTC-BRL`
  devolve `{"USDBRL":{"bid":"5.6757","pctChange":"0.275614","timestamp":"1796401855",...}}`.
  Um pedido para todos os pares. Se vier 404 (algum par não existe), repetir
  um por um para isolar o inválido. Moeda do preço = parte depois do `-`.
- **brapi**: `GET https://brapi.dev/api/quote/PETR4`, um pedido por ticker,
  token opcional no cabeçalho `Authorization: Bearer <brapi_token>`. Sem
  token só PETR4, MGLU3, VALE3 e ITUB4 respondem; os outros voltam
  `{"error":true,"code":"MISSING_TOKEN"}`. Usar `results[0].regularMarketPrice`,
  `regularMarketChangePercent`, `currency`, `regularMarketTime`.
- **Finnhub**: `GET https://finnhub.io/api/v1/quote?symbol=AAPL` com o
  cabeçalho `X-Finnhub-Token: <finnhub_token>` → `{"c":187.2,"dp":0.41,"t":E}`.
  `c == 0 && t == 0` = símbolo desconhecido. Sem token, não chama (o símbolo
  aparece sem preço). Moeda USD.
- Chaves em `%APPDATA%\desk-hub\config.json` (`brapi_token`,
  `finnhub_token`). Nunca em log, nunca na URL, nunca no aparelho.

Frequência: AwesomeAPI a cada 5 min. brapi a cada 15 min com a B3 aberta
(seg–sex 10:00–18:30, `America/Sao_Paulo`), senão a cada 2 h. Finnhub a cada
5 min com a NYSE aberta (seg–sex 09:30–16:00, `America/New_York`), senão a
cada 2 h. Símbolo novo na lista: busca na hora. Falha: mantém o último
valor; HTTP 429 pausa aquela fonte por 30 min. Cada símbolo tem seu cache
(`{price, pct, currency, t, err}`).

Formatação (no Hub, testada):
- Preço: BRL → prefixo `R$`, decimal vírgula, milhar ponto; USD → `$`,
  decimal ponto, milhar vírgula; outra moeda → sem prefixo, estilo USD.
  `< 10` → 4 casas; `< 1000` → 2 casas; `< 100000` → 0 casas com milhar;
  `≥ 100000` → `K` com 1 casa (`R$289,9K`); `≥ 1e6` → `M` com 2 casas
  (`$1.23M`). No máximo 10 bytes, só ASCII.
- Variação: 1 casa, sinal sempre, mesmo separador do preço (`+0,3%`,
  `-5,3%`, `+0.4%`); `|pct| < 0.05` → `0,0%`/`0.0%`.

## 2. Contrato Hub → aparelho

Token obrigatório, corpo ≤ 512 B (413), JSON inválido → 400, senão
`{"ok":true}`. Só RAM.

- `POST /api/desk/market`:
  `{"at":E,"q":[{"s":"PETR4","p":"R$41,39","c":0.28,"cs":"+0,3%"},{"s":"AAPL","p":"","c":0,"cs":""}]}`.
  Até 6 itens, na ordem da lista. `s` 1–7 bytes, `p` ≤ 10, `cs` ≤ 7,
  `c` número (cor), `at` epoch do envio. `p` vazio = sem preço (tela mostra
  `--`). Substitui tudo o que o aparelho tinha.
- `GET /api/desk/market` → `{"symbols":"PETR4,USD-BRL","at":E,"age_s":N,"q":[...]}`
  (`q` vazio e sem `at`/`age_s` quando não há dado).
- Trocar `marketSymbols` apaga as cotações guardadas (a tela some até o
  próximo envio).

Envio: o Hub manda quando a assinatura (`s`,`p`,`cs` de todos) muda ou a
cada 5 min (`FEEDS_RESEND_MS`). 404 no `GET`/`POST` = firmware antigo: pausa
o feed 30 min, como os outros.

## 3. Firmware

- `src/data/market_core.h` (puro, testes no `native`): normalizar a lista de
  símbolos, validar e ler o corpo, regras de tela (ligada com dado < 12 h,
  `STALE` > 1 h). Texto passa por `Text::copy`.
- Armazenamento em RAM em arquivos próprios (`src/data/market.{h,cpp}`),
  handlers em `web.cpp` no modelo de `handleDeskPcPost`/`Get`.
- Ajustes (as quatro partes do `CLAUDE.md`): `showMarket` (padrão `true`,
  rótulo "Market (quotes)", precisa do desk-hub) e `marketSymbols` (padrão
  `""`, campo de texto na aba Screen com dica
  `PETR4, USD-BRL, BTC, AAPL`; B3 além de PETR4/MGLU3/VALE3/ITUB4 precisa de
  `brapi_token`, EUA de `finnhub_token` no config do Hub).
- Tela `Market` (`src/channels/ch_market.cpp`), logo depois de `Agenda` no
  `kChannels[]`, bit 22 da assinatura de canais. Layout 240×240:
  - Cabeçalho y=8: `MARKET` (Silkscreen-12, MUTED) em x=12; à direita
    (DMMono-11) a idade `5M AGO` em MUTED, ou `STALE 1H` em AMBER.
  - Linhas a partir de y=30 até y=226, com linha fina (LINE) entre elas.
    Até 3 itens: 3 linhas de 64 px; rótulo e variação no topo da linha
    (y0+6) e o preço em VT323-44 embaixo, à esquerda em x=12 (y0+20), para
    um preço de 9 caracteres não encostar no rótulo. 4 a 6 itens: linhas
    de 32 px, preço em VT323-32, tudo numa linha só:
  - rótulo `s` em Silkscreen-12 INK em x=12 (centrado na
    vertical); preço alinhado à direita em x=178; variação alinhada à
    direita em x=228 (DMMono-11): MINT se `c ≥ 0.05`, CORAL se `c ≤ -0.05`,
    MUTED se não. Sem preço: `--` em MUTED.
  - `tick()` repinta só a linha cujo `p`/`cs` mudou e o cabeçalho uma vez
    por minuto (disciplina de redesenho parcial do `CLAUDE.md`).
- Simulador: aba `Market` em `tools/screen-sim/index.html` com o mesmo
  desenho.

## 4. CLI

- `desk-hub cotacao` mostra a lista do aparelho e o último valor de cada
  símbolo (com a fonte e o erro, se houver).
- `desk-hub cotacao PETR4 USD-BRL BTC AAPL` grava a lista no aparelho
  (`POST /api/settings {"marketSymbols":"..."}`), normalizada.
- `desk-hub cotacao off` apaga a lista.
