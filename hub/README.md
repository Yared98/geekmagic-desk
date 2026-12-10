# desk-hub

Hub local do **geekmagic-desk** para integrar ferramentas de programação com IA (**Claude Code**, **agy** / Antigravity CLI, **Gemini CLI**, **Codex** e **OpenCode**) ao visor GeekMagic SmallTV-Ultra.

Requer **Node.js ≥ 20** e usa **apenas módulos nativos** (zero dependências externas).

## Como funciona

```text
IA ──hook──▶ node hub/desk-hub.mjs hook <ia> ──▶ desk-hub serve (127.0.0.1:47321)
                 │ (serviço fora: envia direto         │ POST /hook?agent=<ia>   (cartões)
                 │  ao aparelho e sobe o serve)        │ POST /api/desk/state    (sessões)
                 └───────────────────────────────────▶ ▼
                                                   aparelho (Bearer token)
```

- O aparelho apenas exibe estados e avisos: **nada é aprovado pela tela**.
- `desk-hub hook <ia>` nunca bloqueia a IA: lê até 1 MB (desiste em 2 s) e **sempre sai com código 0 e stdout vazio**.
- Se `desk-hub serve` não estiver rodando, o hook encaminha o evento relevante direto ao aparelho e sobe o `serve` em segundo plano automaticamente.

## Primeiros passos

1. **Parear com o aparelho** (mostra um código de 4 dígitos na tela):
   ```bash
   node hub/desk-hub.mjs pair desk.local
   # ou pelo IP: node hub/desk-hub.mjs pair 192.168.1.50
   ```

2. **Instalar os hooks nas IAs instaladas na máquina**:
   ```bash
   node hub/desk-hub.mjs install all
   ```
   Ou individualmente: `claude`, `agy`, `gemini`, `codex`, `opencode`.

3. **Conferir estado e testar o cartão na tela**:
   ```bash
   node hub/desk-hub.mjs status
   node hub/desk-hub.mjs test claude
   ```

## Comandos

| Comando | Descrição |
|---|---|
| `pair [host]` | Pareia com o aparelho (`desk.local` por padrão) e grava `url` + `token`. |
| `install <ia\|all>` | Mescla de forma idempotente os hooks na configuração da IA (criando backup `.bak`). |
| `uninstall <ia\|all>` | Remove apenas as entradas do `desk-hub.mjs`, preservando o restante intacto. |
| `serve [--port 47321] [--lan <ip>] [--lan-port 47322]` | Sobe o serviço HTTP local em `127.0.0.1` (sai com `0` se já houver instância ativa). Com chave de ingestão **e** endereço de LAN, abre também o `/ingest` (veja abaixo). |
| `hook <ia>` | Recebe o JSON do hook no `stdin`, traduz, mascara segredos e envia ao Hub (inclui `grok`). |
| `key add <nome>` / `key list` / `key remove <nome>` | Chaves de ingestão (`X-Desk-Key`, 32 hex) para outras máquinas. `add` imprime a chave **uma vez**; `list` mostra só os nomes. |
| `lan <ip>` | Grava `lan_bind`: o endereço da rede local em que o `/ingest` escuta (`serve --lan <ip>` sobrepõe). |
| `status` | Mostra configuração (sem exibir o token), estado do serviço local e `GET /api/state` do aparelho. |
| `limits [--json] [--send]` | Lê os limites de uso (Claude, Codex, agy) agora; `--json` imprime no formato do aparelho e `--send` envia via `POST /api/desk/limits`. |
| `pc [--json]` | Lê CPU, memória e GPU (NVIDIA opcional) do PC (`--json` no formato do aparelho). |
| `agenda [--json]` | Mostra o evento em andamento ou próximo nas 24 h a partir de `ics_url` (`--json` no formato do aparelho). |
| `cotacao [símbolos...\|off]` | Sem argumentos, mostra a lista de ativos do aparelho (tela Market) e o último valor de cada um, com fonte e erro. Com símbolos (`cotacao PETR4 USD-BRL BTC AAPL`) grava a lista normalizada (até 6); `off` apaga. Veja [Tela Market](#tela-market-cotações). |
| `gasto [--json]` | Tokens de **hoje** (dia local) por IA: Claude Code, agy e OpenCode. Só leitura; nada é enviado ao aparelho. Veja [Gasto do dia](#gasto-do-dia-tokens-por-ia). |
| `test [ia]` | Dispara um `PermissionRequest` de teste e, 5 s depois, o `PostToolUse` que limpa o cartão. |
| `notify <ia> [--kind …] [--title T] "texto"` / `notify <ia> --clear` | Aviso com texto livre na sessão da IA. Veja [Avisos com texto livre](#avisos-com-texto-livre-notify). |
| `foco [min=25] [rótulo] [--sem-ciclo]` | Inicia foco/pomodoro (`1–180` min) no aparelho; `--sem-ciclo` desativa a pausa automática. |
| `timer <min> [rótulo]` | Inicia um timer avulso (`1–180` min). |
| `parar` | Encerra o foco ou timer em andamento. |
| `recado "<texto>"` / `recado off` | Exibe um recado na tela (máx. 39 bytes; letra acentuada conta 2; emoji é recusado) ou apaga com `off`. |
| `reuniao on\|off` | Liga ou desliga o modo reunião (oculta projeto, detalhe e ferramenta nos cartões/listas). |
| `contagem "<rótulo>" <AAAA-MM-DD[THH:MM]>` / `contagem off` | Define contagem regressiva no horário local do PC ou apaga com `off`. |
| `rotina` | Consulta `GET /api/desk/routine` e exibe modo, tempo restante, recado, reunião e contagem. |
| `workers [--json]` | Lista as tarefas dos workers (agy, agy2, opencode) achadas nos logs de `C:\Projetos\*-wt`; `--json` imprime o payload da tela Workers. |

## Rotina de trabalho

Os comandos `foco`, `timer`, `parar`, `recado`, `reuniao`, `contagem` e `rotina` falam diretamente com os endpoints `/api/desk/*` do aparelho usando a URL e o token salvos pelo `pair`. Exemplos:

```bash
node hub/desk-hub.mjs foco 25 "deep work"
node hub/desk-hub.mjs recado "Volto em 10 min"
node hub/desk-hub.mjs reuniao on
node hub/desk-hub.mjs contagem "ferias" 2026-12-25T18:00
node hub/desk-hub.mjs rotina
```

- Minutos válidos: `1` a `180`. Argumentos inválidos retornam código `2`.
- Aparelho não configurado, inacessível ou token rejeitado (`401`) retornam código `1`.

## Tela Workers (fonte)

`hub/lib/workers.mjs` descobre as tarefas pelos logs de worker, sem mudar como são lançadas:
- `agy-<tarefa>.log` e `oc-<tarefa>.log` dentro de `<pasta>-wt`; `agy2-<tarefa>.log` dentro de um worktree (subpasta) de `<pasta>-wt`.
- Estado pela última linha: `*_EXIT=0` → `done`; outro código → `failed`; sem saída com log modificado há menos de 15 min → `running`; há mais → `stalled`. Terminadas há mais de 12 h não entram.
- Só os últimos 256 bytes de cada log são lidos. Nada além da linha de saída é impresso ou gravado.
- Raízes: `worker_roots` no `config.json` (lista de padrões com `*`), senão `C:\Projetos\*-wt` no Windows.
- Payload `{"at","jobs":[{"name","acct","st","s"}]}`: até 6 tarefas, `running` primeiro, ≤ 512 B.

## Configuração e variáveis de ambiente

Arquivo de configuração:
- **Windows**: `%APPDATA%\desk-hub\config.json`
- **macOS / Linux**: `~/.config/desk-hub/config.json`

Log rotativo (máx. 1 MB, sem prompts nem segredos): `<pasta da config>/hub.log`.

Variáveis opcionais:
- `DESK_URL`: sobrepõe a URL do aparelho.
- `DESK_TOKEN`: sobrepõe o token de pareamento.
- `DESK_HUB_HOME`: sobrepõe a pasta de configuração e log.
- `DESK_HUB_PORT`: altera a porta local do `serve` (padrão `47321`).
- `DESK_HUB_NO_SPAWN=1`: impede que `hook` suba o `serve` em segundo plano.

Campos extras do `config.json`: `ingest_keys` (`[{"name","key"}]`, gerido por `key add/remove`), `lan_bind` (gerido por `lan <ip>`), `claude_bin`, `agy_bin` (caminhos opcionais para os binários de consulta de limites), `ics_url` (link privado `.ics` da agenda), `brapi_token` e `finnhub_token` (tela Market) e `feeds` (`{"pc":true,"workers":true,"spend":true,"agenda":true,"market":true}`, opcional para desligar feeds individuais). O `pair` preserva todos eles.

## Coletores de apps (PC e agenda)

- `node hub/desk-hub.mjs pc [--json]`: mede CPU (média dos núcleos em 1 s), memória e GPU NVIDIA (`nvidia-smi`, opcional).
- `node hub/desk-hub.mjs agenda [--json]`: lê `ics_url` (cache em memória de 15 min, timeout 10 s; a URL nunca é exibida em logs ou erros) e mostra o evento atual ou o próximo nas próximas 24 h.

Durante o `serve`, o Hub também coleta os limites de uso (Claude, agy e Codex) conforme a atividade dos agentes, expõe a idade e a fonte em `GET /status` (`limits`) e sincroniza `POST /api/desk/limits` na fila serial do aparelho. Ao executar `claude` ou `agy`, o Hub define `DESK_HUB_INTERNAL=1` (e `hook` sai imediatamente com `0` nessa condição para evitar laço).

Da mesma forma, o `serve` envia na fila serial os quatro feeds das telas novas (quando `url` e `token` estão configurados e o feed não foi desligado em `feeds`), seguindo o padrão "manda quando muda, reenvia a cada 5 min" e pausando 30 min se o aparelho responder `404`:
- `pc` (`POST /api/desk/pc`): amostra a cada 15 s, manda sempre.
- `workers` (`POST /api/desk/workers`): varre a cada 30 s.
- `spend` (`POST /api/desk/spend`): lê os registros de hoje a cada 5 min.
- `agenda` (`POST /api/desk/agenda`): com `ics_url`, busca a cada 15 min (cache do `ics.mjs`), recalcula a cada 60 s e manda `{"none":true}` uma vez quando não há evento.

`GET /status` inclui `feeds` com a idade (`age_s`) do último envio de cada feed (`null` se ainda não enviado). No evento `Stop`, o `/hook` enviado ao aparelho inclui `elapsed_s` com o tempo desde o último `UserPromptSubmit` daquela sessão (`0` se desconhecido).

## Tela Market (cotações)

A lista de até 6 ativos mora no aparelho (ajuste `marketSymbols`, na aba Screen da página do aparelho ou por `desk-hub cotacao`). O Hub lê a lista com `GET /api/desk/market` a cada 1 min (e no start), busca os preços e empurra `POST /api/desk/market`. Contrato e formatação: [`docs/COTACAO.md`](../docs/COTACAO.md).

| Símbolo | Fonte | Chave |
|---|---|---|
| tem `-` (`USD-BRL`, `BTC-USD`) ou moeda/cripto conhecida (`USD`, `BTC`...) | AwesomeAPI | não precisa |
| `PETR4`, `TAEE11` (`^[A-Z]{4}\d{1,2}$`) | brapi | `brapi_token` (sem ele só PETR4, MGLU3, VALE3 e ITUB4) |
| `AAPL`, `NVDA`, `BRK.B` | Finnhub | `finnhub_token` (sem ele o símbolo aparece sem preço) |

- Chaves em `config.json` (`brapi_token`, `finnhub_token`). Vão em cabeçalhos HTTP, nunca na URL, em log ou no aparelho.
- Cadência: AwesomeAPI a cada 5 min; brapi a cada 15 min com a B3 aberta (seg-sex 10:00-18:30, São Paulo), senão a cada 2 h; Finnhub a cada 5 min com a NYSE aberta (seg-sex 09:30-16:00, Nova York), senão a cada 2 h. Falha mantém o último valor; HTTP 429 pausa a fonte por 30 min.
- Feed `market` do `feeds`: manda quando `s`/`p`/`cs` mudam ou a cada 5 min; 404 do aparelho pausa 30 min. `GET /status` mostra fonte, valor e erro de cada símbolo em `feeds.market.symbols`.

## Outras máquinas: `/ingest` na rede local

Para IAs em outro computador da rede (e qualquer conector), o `serve` abre um **segundo** listener, só quando há chave de ingestão e `lan_bind` (ou `--lan <ip>`), na porta `47322`. Nunca é `0.0.0.0` por padrão. Nele só existe `POST /ingest`; `/event`, `/status` e o resto continuam só em `127.0.0.1`.

- Cabeçalho `X-Desk-Key: <chave>` (comparação em tempo constante); corpo ≤ 4 KB com o evento normalizado (campos extras são descartados).
- `401` sem chave ou chave errada · `400` JSON inválido · `413` corpo grande · `429` mais de 30 pedidos por 10 s por IP · `204` sucesso.
- O `session` ganha o prefixo do nome da chave (`<nome>/<session>`), para duas máquinas não se misturarem.
- Para o Grok Build em uma máquina sem Hub, veja [`remote/README.md`](remote/README.md) (script `remote/desk-grok-hook.ps1`).

O firewall do PC onde roda o Hub deve liberar a porta 47322 **só para a rede local**:

```powershell
New-NetFirewallRule -DisplayName 'desk-hub ingest (LAN)' -Direction Inbound -Protocol TCP -LocalPort 47322 -RemoteAddress LocalSubnet -Profile Private -Action Allow
```

O `/ingest` só responde com o `serve` no ar. Sem IA local rodando, nada o inicia, então convém subir o Hub no logon. No Windows, um `desk-hub.vbs` na pasta Inicializar (`shell:startup`) faz isso sem janela; apagar o arquivo desliga:

```vbs
CreateObject("WScript.Shell").Run """C:\caminho\node.exe"" ""C:\caminho\hub\desk-hub.mjs"" serve", 0, False
```

## IAs suportadas e limites conhecidos

| IA | Onde instala | Observações |
|---|---|---|
| **Claude Code** (`claude`) | `~/.claude/settings.json` | Suporte completo: sessões, ferramentas, pedido de aprovação, espera de resposta e fim de turno (`done`). |
| **Antigravity CLI** (`agy`) | `~/.gemini/config/hooks.json` | Sessões, ferramentas, fim de turno e erros. O `agy` não possui evento de hook para pedido de permissão: para o modelo pedir sua decisão, use [`notify`](#avisos-com-texto-livre-notify). |
| **Gemini CLI** (`gemini`) | `~/.gemini/settings.json` | Mescla `hooks` e ativa `hooksConfig.enabled: true` sem alterar segredos existentes. A notificação `ToolPermission` vira cartão de aprovação e a de espera vira "Your turn". |
| **Codex** (`codex`) | `~/.codex/hooks.json` | Sessões, pedido de aprovação, ferramentas e resumo mascarado da última mensagem no `Stop`. |
| **OpenCode** (`opencode`) | `~/.config/opencode/plugins/desk-hub.js` | Plugin ESM que envia a `127.0.0.1:47321/event` com fallback para `desk-hub.mjs hook opencode`. Conferir formato a cada atualização do OpenCode. |

O **Grok Build** (`grok`, antigo Cursor) tem adaptador para `desk-hub hook grok`, que entende o modo janela (Agents Window) e o modo terminal. No modo janela os hooks são só de observação (sem cartão de aprovação). Script para máquina sem Hub em `remote/`.

### Grok Build: modo terminal

`desk-hub install grok` grava `~/.grok/hooks/desk-hub.json` (arquivo só do Hub; se já existir, faz backup `.bak`; `uninstall grok` apaga o arquivo). Entra no `install all` só quando `~/.grok` existe.

O modo terminal tem o evento `Notification`. Quando há um `PreToolUse` pendente, a notificação vira um cartão de aprovação (`PermissionRequest`) com o nome da ferramenta, e o `PostToolUse` seguinte fecha o cartão. Notificação sem ferramenta pendente é ignorada. Só nomes de evento e de ferramenta são lidos; nada de prompt, comando ou saída.

Outras ferramentas (Copilot, Qwen, Kimi, scripts próprios) podem enviar eventos normalizados diretamente para `POST http://127.0.0.1:47321/event` com `"agent": "other"`.

## Avisos com texto livre (`notify`)

Qualquer hook, script ou o próprio modelo pode pôr um aviso na tela com o
texto que quiser, sem conhecer o token do aparelho:

```powershell
node hub\desk-hub.mjs notify agy "Qual nome uso para a branch?"
node hub\desk-hub.mjs notify agy --kind approval --title Deploy "Subir a v2?"
node hub\desk-hub.mjs notify agy --clear
```

ou, por HTTP, só em `127.0.0.1`:

```
POST http://127.0.0.1:47321/notify
{"agent":"gemini","kind":"question","text":"Qual nome uso?","project":"C:/Projetos/loja"}
```

| Campo | |
|---|---|
| `agent` | `claude`, `agy`, `gemini`, `codex`, `opencode`, `grok`; outro nome vira `other`. |
| `kind` | `question` (padrão; azul, "Your turn"), `approval` (âmbar, pisca e segura a tela), `error` ("FAILED"), `done` ("DONE"). |
| `text` | O que aparece na linha de detalhe (até 200 caracteres no pedido; a tela mostra uns 39 bytes, cortando com `...`). Segredos conhecidos são mascarados. |
| `title` | Só em `approval`: a palavra grande do cartão (até 23 caracteres; ~8 cabem em tamanho máximo). |
| `session` | Opcional. Sem ela, o Hub usa a sessão mais recente da IA no `project` (na CLI, a pasta atual); sem sessão ali, usa `notify`. |
| `project` | Pasta ou nome do projeto (só o nome vai ao aparelho). |
| `clear` | `true` apaga o aviso aberto daquela sessão. |

Como o aviso entra na sessão da IA, o cartão some sozinho quando você
responde a ela (o próximo prompt ou uso de ferramenta fecha o cartão), como
nos pedidos de permissão do Claude. A resposta traz a sessão usada:
`{"ok":true,"agent":"agy","kind":"question","session":"6fe12909-…"}`.

**agy e Gemini pedindo sua decisão.** Os hooks deles não sabem *o que* o
modelo quer perguntar. Para isso, ponha uma instrução nas regras globais (por
exemplo `~/.gemini/GEMINI.md`):

> Quando precisar de uma decisão minha ou terminar algo que eu deva revisar,
> rode `node "<pasta do projeto>/hub/desk-hub.mjs" notify agy --kind question "<pergunta curta>"`
> (use `--kind approval --title <ação>` antes de algo arriscado) e espere a
> minha resposta.

Em um hook com texto fixo, o comando é o mesmo (por exemplo, no fim de uma
tarefa longa: `notify gemini --kind done "Testes terminaram"`).

## Privacidade e segurança

- O serviço escuta em `127.0.0.1`; o `/ingest` só abre em um endereço de LAN que você configurou, exige chave e tem rate limit.
- Prompts do usuário, respostas completas e saídas de ferramentas (`prompt`, `lastUserInput`, `result`, `tool_response`, `transcript*`) **nunca** são lidos ou encaminhados.
- Apenas o nome final da pasta do projeto (`≤ 15` caracteres) é enviado — nunca o caminho completo.
- Chaves, senhas e tokens (`key=…`, `token: …`, `--password=…`, `Authorization: Bearer …`, `sk-…`, `eyJ…`, `ghp_…`, `github_pat_…`, `xox?-…`, `AKIA…`) são substituídos por `***`.
- O token do aparelho nunca é impresso no terminal, retornado em `GET /status` ou gravado em `hub.log`.

## Gasto do dia (tokens por IA)

`node hub/desk-hub.mjs gasto` soma os tokens de hoje (dia local do PC) lidos dos registros locais. `--json` imprime o payload no formato da futura tela "Gasto do dia" (`{"date","at","src":[...]}`, até 3 modelos por fonte). Custo em dólar não é calculado.

| Fonte | Registro lido | Regras |
|---|---|---|
| **Claude Code** | `~/.claude/projects/**/*.jsonl` (só arquivos modificados hoje, em streaming) | Linhas com `message.usage`; deduplicadas por `message.id` (ou `requestId`), contando uma vez; linhas de outro dia e JSON corrompido são ignorados. |
| **agy** | `~/.gemini/antigravity-cli/brain/<conversa>/.system_generated/logs/transcript_full.jsonl` | Passos com `input_tokens`; um por `step_index` (vale a última versão). Sem campo de escrita de cache (`cache_w` fica 0). Modelo só quando o passo o informa. A pasta `~/.gemini/antigravity/` (IDE) não entra. |
| **OpenCode** | `~/.local/share/opencode/opencode.db`, tabela `session_message` (só leitura) | Mensagens `assistant` de hoje: `data.tokens.{input,output,cache.read,cache.write}` e `data.model.id`. Usa `node:sqlite`, disponível a partir do Node 22.5; em Node menor a fonte aparece como indisponível. `tokens.reasoning` não é somado. |

Privacidade: só os campos de uso, modelo, ids e horário são lidos. Nenhum texto de mensagem, prompt, saída de ferramenta ou caminho de projeto é impresso, guardado ou logado. Amostras sintéticas em `testdata/spend/`; testes em `test/spend.test.mjs`.

## Testes

```bash
node --test "hub/test/*.test.mjs"
```
