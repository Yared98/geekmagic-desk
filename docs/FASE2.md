# Fase 2: Hub e várias IAs (especificação)

Objetivo: a tela mostra o que as IAs de programação estão fazendo (trabalhando,
pedindo aprovação, esperando você, terminou, erro) para **Claude Code** e
**agy** (Antigravity CLI) em primeiro lugar, e também **Codex**, **Gemini CLI**
e **OpenCode**. O aparelho continua só desenhando: nada é aprovado pela tela.

```
 IA ──hook──▶ node hub/desk-hub.mjs hook <ia> ──▶ desk-hub serve (127.0.0.1:47321)
                 │ (serviço fora do ar: manda direto       │ POST /hook?agent=<ia>   (cartões)
                 │  ao aparelho e sobe o serviço)          │ POST /api/desk/state    (lista de sessões)
                 └──────────────────────────────────────▶  ▼
                                                       aparelho (token do pareamento)
```

Hub em **Node ≥ 20, sem dependências** (o Node já está nas máquinas; o Go não).
Testes com `node --test hub/test`.

## 1. Vocabulário comum (o que o aparelho entende)

O hook de cada IA vira um **evento normalizado**:

```json
{"agent":"agy","event":"PreToolUse","type":"","session":"1f43f9ff-…",
 "project":"demo","tool":"run_command","detail":"whoami","message":""}
```

| `event` | significado | cartão no aparelho |
|---|---|---|
| `SessionStart` | sessão aberta | nenhum |
| `UserPromptSubmit` | você mandou uma mensagem (novo turno) | limpa o cartão da sessão |
| `PreToolUse` | vai rodar uma ferramenta | nenhum (só a lista de sessões) |
| `PostToolUse` | ferramenta terminou | limpa o cartão da sessão |
| `PermissionRequest` | bloqueada esperando aprovação | **approval** (âmbar) |
| `Notification` + `type:"idle_prompt"` | esperando você agora | **input** (azul) |
| `Stop` | turno terminou | Claude: limpa (ou DONE). Demais: **input** "sua vez" escondido por 60 s |
| `Error` | turno terminou com erro | **error**, `message` como detalhe |
| `SessionEnd` | sessão fechada | limpa e tira da lista |

Limites: `tool` ≤ 23, `detail` ≤ 60, `message` ≤ 80, `project` ≤ 15 (nome da
pasta, **nunca o caminho**), `session` ≤ 40 caracteres. **Nunca** enviar o
prompt do usuário, a resposta da IA, nem a saída de ferramentas
(`lastUserInput`, `prompt`, `result`, `tool_response`, `transcript*`). Mascarar
segredos em `detail` e `message` (regras do `tools/agents/glimmer-hook.sh`:
`key=…`, `token: …`, `--password=…`, `Authorization: Bearer …`, `sk-…`,
`eyJ…`, `ghp_…`, `github_pat_…`, `xox?-…`, `AKIA…` viram `***`).

## 2. Tradução por IA (adaptadores do Hub)

| IA | onde instala | entrada | tradução |
|---|---|---|---|
| **claude** | `~/.claude/settings.json` → `hooks` | snake_case: `hook_event_name`, `session_id`, `cwd`, `tool_name`, `tool_input`, `notification_type`, `message` | eventos com o mesmo nome. `Notification` `permission_prompt` → `PermissionRequest`; `idle_prompt`/`agent_needs_input`/`elicitation_dialog` → `Notification` `idle_prompt`; `PostToolUseFailure` → `PostToolUse`. `detail` = `tool_input.command` ‖ `file_path` ‖ `path` ‖ `url` ‖ `pattern` |
| **agy** | `~/.gemini/config/hooks.json`, hook nomeado `desk-hub` (formato em `hub/testdata/agy/`) | camelCase: `hookEventName`, `conversationId`, `rootConversationId`, `cwd`, `toolCall{name,args}`, `invocationNum`, `terminationReason`, `error` | `session` = `rootConversationId` ‖ `conversationId`. `SessionStart`→`SessionStart`; `PreInvocation` com `invocationNum == 0` → `UserPromptSubmit` (outros: ignorar); `PreToolUse`/`PostToolUse` iguais, `tool` = `toolCall.name`, `detail` = `args.CommandLine` ‖ `AbsolutePath` ‖ `TargetFile` ‖ `Url` ‖ `SearchPath` ‖ `Query`; `PostInvocation` ignorar; `Stop`: `terminationReason` `ERROR`, `MAX_INVOCATIONS`, `MAX_FORCED_INVOCATIONS`, `MAX_TOKEN_BUDGET_EXCEEDED` → `Error` (`message` = `error` ‖ o motivo), demais → `Stop`. O agy **não tem evento de pedido de permissão**: não inventar cartão de aprovação. Resposta do hook: stdout vazio (testado: não altera a decisão do agy) |
| **gemini** | `~/.gemini/settings.json` → `hooks` (mesmo formato do Claude, com `matcher`) e `hooksConfig.enabled: true`. **Esse arquivo tem segredos**: mesclar sem tocar no resto | snake_case: `hook_event_name`, `session_id`, `cwd`, `tool_name`, `tool_input`, `notification_type`, `message`, `details` | `SessionStart`; `BeforeAgent` → `UserPromptSubmit`; `BeforeTool` → `PreToolUse`; `AfterTool` → `PostToolUse`; `Notification` `ToolPermission` → `PermissionRequest` (tool = `details.toolName` ‖ `details.name` se houver); `AfterAgent` → `Stop`; `SessionEnd` |
| **codex** | `~/.codex/hooks.json` (modelo: `tools/agents/codex-hooks.json`) | snake_case como o Claude; `Stop` traz `last_assistant_message` | iguais; `PermissionRequest` → `PermissionRequest`; `message` do `Stop` = início de `last_assistant_message` (≤ 80, mascarado) |
| **opencode** | plugin `~/.config/opencode/plugin/desk-hub.js` (gerado de `hub/opencode/desk-hub.js` com o caminho absoluto do `desk-hub.mjs`) | eventos do plugin: `session.created`, `session.status` (`busy`), `session.idle`, `session.error`, `session.deleted`, `permission.asked`, `permission.replied`, hooks `tool.execute.before/after` | o plugin já monta o evento normalizado (`session.created`→`SessionStart`, `session.status` busy→`UserPromptSubmit`, `tool.execute.before`→`PreToolUse`, `tool.execute.after`→`PostToolUse`, `permission.asked`→`PermissionRequest` com `tool` = `permission`/`type` e `detail` = 1º de `patterns`, `permission.replied`→`PostToolUse`, `session.idle`→`Stop`, `session.error`→`Error`, `session.deleted`→`SessionEnd`) e faz `fetch` para `http://127.0.0.1:47321/event` (timeout 300 ms); se falhar, roda `node <desk-hub.mjs> hook opencode` com o evento no stdin. Ler as propriedades de forma defensiva (`event.properties ?? event`) |

## 3. Hub (`hub/`)

Arquivos: `desk-hub.mjs` (CLI), `lib/*.mjs`, `opencode/desk-hub.js`,
`test/*.test.mjs`, `testdata/<ia>/*.json`, `README.md` (português).

Configuração: `%APPDATA%\desk-hub\config.json` no Windows,
`~/.config/desk-hub/config.json` nos demais: `{"url":"http://192.168.1.50","token":"…"}`.
`DESK_URL`, `DESK_TOKEN` e `DESK_HUB_HOME` (pasta da config, para testes)
sobrepõem. Nunca imprimir o token nem gravá-lo em log.

Comandos:

- `pair [host]` (padrão `desk.local`): `POST /api/pair/start`, pede no
  terminal os 4 dígitos que a tela mostra, `POST /api/pair {"code"}`, grava
  `url` e `token`. Mensagens claras para 429 (travado/cedo) e 403/410.
- `hook <ia>`: lê o stdin (até 1 MB, desiste em 2 s), traduz, manda ao
  serviço (`POST /event`, timeout 300 ms). Se o serviço não responder: manda
  direto ao aparelho (`POST /hook?agent=<ia>` com Bearer, timeout 1,5 s) e
  sobe `serve` destacado (`spawn` com `detached`, `windowsHide`, `unref`;
  desligável com `DESK_HUB_NO_SPAWN=1`). **Sempre sai com código 0 e sem nada
  no stdout**, também com JSON inválido, IA desconhecida ou sem configuração.
- `serve [--port 47321]`: HTTP **só em 127.0.0.1**. Se a porta já estiver em
  uso, sai com 0 (já existe um rodando).
  - `POST /event` (corpo ≤ 4 KB, evento normalizado) → 204.
  - `GET /status` → sessões atuais, último envio ao aparelho e erro, sem token.
  - Encaminha ao aparelho `POST /hook?agent=<ia>` com o corpo
    `{event,type,session,cwd,tool,detail,message}` (`cwd` = `project`). Para
    poupar o aparelho: `PreToolUse`, `SessionStart` e eventos ignorados não vão;
    `PostToolUse`/`UserPromptSubmit` só vão se aquela sessão tem cartão aberto
    (depois de `PermissionRequest`, `Notification`, `Stop` ou `Error`).
    `SessionEnd` sempre vai. Fila serial, um envio por vez, timeout 3 s; erro
    não derruba o serviço.
  - Sessões: chave `<ia>:<session>`. Estados `working`, `needs_you`
    (aprovação), `your_turn` (Notification idle ou `Stop` de IA que não é o
    Claude), `done` (`Stop` do Claude), `error`, `idle`. `tool` = última
    ferramenta. Regras de tempo (relógio injetável nos testes): `working` sem
    evento há 10 min → `idle`; `done`/`your_turn`/`error`/`idle` sem evento há
    30 min → sai da lista; `SessionEnd` → sai.
  - Lista para o aparelho: ordem `needs_you`, `your_turn`, `error`,
    `working`, `idle`, `done`, e dentro de cada estado a mais recente
    primeiro; no máximo 12 e no máximo 1800 bytes de JSON (corta o fim).
    `POST /api/desk/state` com
    `{"sessions":[{"agent":"claude","project":"api","state":"working","tool":"Bash","age_s":75}]}`
    quando a lista muda (agrupando mudanças em 1 s) e a cada 60 s mesmo sem
    mudança (o aparelho esconde a tela se ficar 5 min sem notícia).
  - Log em `<pasta da config>/hub.log`, gira em 1 MB; sem prompts nem segredos.
- `install <claude|agy|gemini|codex|opencode|all>` e `uninstall <…>`: mescla
  os hooks na configuração da IA. Comando gravado:
  `node "<caminho absoluto>/desk-hub.mjs" hook <ia>`, timeout 5 s. Antes de
  escrever, cópia `<arquivo>.desk-hub-<AAAAMMDD-HHMMSS>.bak`. Idempotente:
  nossas entradas são as que contêm `desk-hub.mjs`; reinstalar substitui,
  desinstalar remove só elas e deixa o resto igual. Se o JSON existente não
  for válido, não escreve nada e avisa. `all` instala só nas IAs cuja pasta
  existe (`~/.claude`, `~/.gemini/config`, `~/.gemini`, `~/.codex`,
  `~/.config/opencode`). Eventos por IA:
  - claude: `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`,
    `PostToolUseFailure`, `PermissionRequest`, `Notification`, `Stop`,
    `SessionEnd` (os de ferramenta com `"matcher": "*"`).
  - agy: `SessionStart`, `PreInvocation`, `PreToolUse` e `PostToolUse`
    (`"matcher": "*"`), `Stop`.
  - gemini: `SessionStart`, `BeforeAgent`, `BeforeTool`, `AfterTool`
    (`"matcher": "*"`), `Notification`, `AfterAgent`, `SessionEnd`.
  - codex: `SessionStart`, `UserPromptSubmit`, `PreToolUse`,
    `PermissionRequest`, `PostToolUse`, `Stop`.
- `status`: config (sem token), serviço no ar?, `GET /api/state` do aparelho.
- `test [ia]`: manda um `PermissionRequest` de teste e, 5 s depois, o
  `PostToolUse` que o limpa.

Testes obrigatórios (`node --test hub/test`): cada adaptador com as amostras de
`testdata/` (agy: as reais já gravadas; demais: montar a partir desta tabela),
máscara de segredos, campos proibidos nunca saem, regras de sessão e
ordenação com relógio falso, corte em 12/1800 B, `install`/`uninstall` em
HOME temporário (mescla, idempotência, backup, JSON inválido não é tocado,
chaves alheias preservadas), e `serve` contra um aparelho falso (servidor
HTTP local): o que é e o que não é encaminhado, envio do estado, `hook` que
cai direto no aparelho quando o serviço está fora.

## 4. Firmware

1. **Tabela de agentes** (`attention_core.h`): `AGENT_OTHER, AGENT_CLAUDE,
   AGENT_CODEX, AGENT_AGY, AGENT_GEMINI, AGENT_OPENCODE`, com nome
   (`claude`…), rótulo (`CLAUDE`, `CODEX`, `AGY`, `GEMINI`, `OPENCODE`), nome
   de frase (`Claude`, `Codex`, `agy`, `Gemini`, `OpenCode`) e cor (CORAL,
   LILAC, MINT, SKY, INK_DIM). `ch_attention.cpp` usa a tabela (cabeçalho do
   cartão e lista Agents) em vez dos `?:` com Claude/Codex.
2. **`fromHook`**: o "sua vez" escondido por 60 s no `Stop` vale para **todo
   agente que não é o Claude** (hoje só Codex); o DONE diz `<Nome> finished`;
   novo evento `Error` → `K_ERROR`, título `FAILED`, corpo = `message`,
   expira em 300 s, interrompe; `basename` aceita `\` e `/`.
3. **Sessões** (`src/data/sessions_core.h`, puro e testado no `native`):
   até 12 `{agent, project[16], state, tool[16], age_s}`; `fromJson` do corpo
   acima (estados desconhecidos ignorados, corta em 12); guarda o horário de
   recebimento; "vazia ou sem notícia há 5 min" = canal desligado.
4. **`POST /api/desk/state`** (exige token, corpo ≤ 2 KB, JSON inválido → 400,
   responde `{"ok":true,"n":N}`) e `GET /api/desk/state` (exige token).
5. **Canal `Sessions`** (`src/channels/ch_sessions.cpp`), registrado logo
   depois de `Agents`: título `SESSIONS` (Silkscreen-12, muted) com a
   contagem, até 6 linhas de 28 px a partir de y=40: quadrado 6×6 na cor do
   estado (needs_you AMBER, your_turn SKY, error CORAL, working MINT, idle e
   done MUTED), `project` em INK e, alinhado à direita, `agent · 2m` em MUTED
   (DMMono-11); `tool` não cabe na linha, fica de fora. Mais de 6: páginas
   que trocam a cada 5 s com `1/2` no título. Desenho parcial (`CLAUDE.md`):
   `tick` só repinta quando a lista muda, a página vira ou o minuto muda;
   nunca `Display::clear()` no `tick`. Desligado na tela de noite.
6. `FW_VERSION` `0.24.0-desk`; `docs/AGENTS-GLIMMER.md` com a lista de
   agentes, o evento `Error` e `/api/desk/state`; testes novos no
   `test/test_logic/test_main.cpp`.

## 5. Limites conhecidos

- agy e OpenCode sem pedido de permissão no hook (agy) ou com formato que pode
  mudar entre versões (OpenCode): conferir a cada atualização.
- Cursor, Copilot, Qwen e Kimi ficam para depois; qualquer ferramenta pode
  usar `POST /event` do Hub ou `POST /push` do aparelho com `agent: "other"`.

## 6. Outras máquinas e conectores (`/ingest`) e Grok Build

Para IAs em **outra máquina da rede local** onde não dá para instalar nada
(ex.: notebook da empresa com Grok Build, o antigo Cursor) e para qualquer
conector que queira avisar a tela.

### Hub

- `serve` abre um **segundo** listener só quando há chave de ingestão
  configurada: `--lan <ip>` (padrão: `lan_bind` da config; nunca `0.0.0.0`
  sem pedir) na porta `47322`. Nele só existe `POST /ingest`; `/event`,
  `/status` e o resto continuam só em 127.0.0.1.
- `POST /ingest`: cabeçalho `X-Desk-Key: <chave>` (comparação em tempo
  constante); corpo ≤ 4 KB com o **evento normalizado** da seção 1 (campos
  extras são descartados por `normalizeEvent`); `agent` aceito na lista
  (`grok` incluído). Sem chave ou chave errada → 401; mais de 30 pedidos por
  10 s por IP → 429; JSON inválido → 400; sucesso → 204. O `session` recebido
  ganha o prefixo do nome da chave (`<nome>/<session>`), para duas máquinas
  não se misturarem.
- Chaves: `desk-hub key add <nome>` gera 32 hex (`crypto.randomBytes`), grava
  em `ingest_keys: [{name, key}]` na config e imprime a chave **uma vez**;
  `key list` (só nomes), `key remove <nome>`. `desk-hub lan <ip>` grava
  `lan_bind`.
- Novo adaptador `grok` (para `hook grok` local e para conferir o script):
  `sessionStart` → `SessionStart`; `beforeSubmitPrompt` → `UserPromptSubmit`;
  `postToolUse`, `afterShellExecution`, `afterFileEdit`, `afterMCPExecution`
  → `PostToolUse` (`tool` = `tool_name` ou `Shell`/`Write`/`MCP`);
  `postToolUseFailure` → `PostToolUse`; `stop` com `status` `error` →
  `Error`, demais → `Stop`; `sessionEnd` → `SessionEnd`. `session` =
  `conversation_id` ‖ `session_id`; `project` = nome da pasta de
  `workspace_roots[0]` ‖ `cwd`. **Nunca** `prompt`, `text`, `output`,
  `content`, `edits`, `tool_input`, `tool_output`, `user_email`.

### Script para a máquina sem Hub (`hub/remote/desk-grok-hook.ps1`)

PowerShell 5.1, sem módulos. Lê o JSON do stdin (`$input`), monta **na
própria máquina** o evento normalizado (mesma tradução do adaptador `grok`,
sem `detail` nem `message`), e faz `Invoke-WebRequest`/`curl.exe` para
`http://<hub>:47322/ingest` com timeout de 1 s. Endereço e chave vêm de
`%USERPROFILE%\.cursor\desk-hub.json` (`{"url":"http://192.168.1.20:47322","key":"…"}`).
Nunca lança erro, sempre sai com 0. Para `beforeSubmitPrompt` imprime
`{"continue":true}` **antes** de qualquer outra coisa; para os demais, nada.

Hooks do Grok Build (`~/.cursor/hooks.json`, `version: 1`), **só eventos de
observação** (os de permissão — `preToolUse`, `beforeShellExecution`,
`beforeMCPExecution`, `beforeReadFile`, `subagentStart` — bloqueiam a ação
se a resposta for vazia ou inválida, então ficam de fora): `sessionStart`,
`beforeSubmitPrompt`, `postToolUse`, `postToolUseFailure`, `stop`,
`sessionEnd`. Comando:
`powershell -NoProfile -File "<home>\.cursor\desk-grok-hook.ps1"`,
`timeout` 5. Sem `failClosed`. O Grok Build não avisa quando espera
aprovação, então não há cartão âmbar para ele.

`hub/remote/README.md` (português): copiar os dois arquivos, mesclar os
hooks, testar com `desk-hub key add trabalho` no PC de casa e liberar a porta
47322 no firewall do PC de casa **só para a rede local**.

### Firmware

`AGENT_GROK` na tabela (`grok`, `GROK`, `Grok Build`, cor `INK`).
