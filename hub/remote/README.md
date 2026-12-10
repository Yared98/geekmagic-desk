# Máquina sem Hub: Grok Build → tela

Para um PC em que **não dá para instalar nada** (ex.: notebook da empresa com
o Grok Build, o antigo Cursor): um único script PowerShell avisa a tela pelo
`/ingest` do Hub que roda no seu PC de casa, na mesma rede local.

```
Grok Build ──hook──▶ desk-grok-hook.ps1 ──POST /ingest (X-Desk-Key)──▶ desk-hub serve (PC de casa, :47322) ──▶ tela
```

Só para Windows PowerShell 5.1 (já vem no Windows), sem módulos.

## No PC de casa (onde roda o Hub)

1. Crie uma chave para essa máquina (ela aparece **uma vez**; guarde):

   ```bash
   node hub/desk-hub.mjs key add trabalho
   ```

2. Diga em qual endereço da rede local o `/ingest` deve escutar (o IP do PC de
   casa; nunca `0.0.0.0`, a menos que você peça de propósito):

   ```bash
   node hub/desk-hub.mjs lan 192.168.1.20
   ```

3. Reinicie o serviço (`serve`) — o segundo listener só abre quando existe
   chave **e** endereço:

   ```bash
   node hub/desk-hub.mjs serve
   ```

4. Libere a porta **47322 (TCP) no firewall do PC de casa só para a rede
   local** (perfil Privado / escopo "sub-rede local"). Exemplo, em um
   PowerShell de administrador:

   ```powershell
   New-NetFirewallRule -DisplayName "desk-hub ingest" -Direction Inbound -Protocol TCP -LocalPort 47322 -RemoteAddress LocalSubnet -Profile Private -Action Allow
   ```

   Nunca exponha essa porta à internet (nada de redirecionamento de porta no
   roteador).

Outros comandos: `key list` (só os nomes), `key remove <nome>` (revoga a chave).

## Na máquina sem Hub

1. Copie para `%USERPROFILE%\.cursor\`:
   - `desk-grok-hook.ps1`
   - `desk-hub.json` com o endereço do PC de casa e a chave do passo 1:

     ```json
     {"url":"http://192.168.1.20:47322","key":"COLE_A_CHAVE_AQUI"}
     ```

2. Mescle os hooks de [`hooks.example.json`](hooks.example.json) em
   `%USERPROFILE%\.cursor\hooks.json` (troque `SEU_USUARIO` pelo seu usuário).
   São **só eventos de observação**: `sessionStart`, `beforeSubmitPrompt`,
   `postToolUse`, `postToolUseFailure`, `stop`, `sessionEnd`. Os eventos de
   permissão (`preToolUse`, `beforeShellExecution`, `beforeMCPExecution`,
   `beforeReadFile`, `subagentStart`) ficam de fora de propósito: com resposta
   vazia ou inválida eles **bloqueiam** a ação. O Grok Build não avisa quando
   espera aprovação, então não há cartão âmbar para ele.

3. Teste sem o Grok:

   ```powershell
   '{"hook_event_name":"sessionStart","conversation_id":"teste","workspace_roots":["C:\\x\\meu-projeto"]}' | powershell -NoProfile -File "$env:USERPROFILE\.cursor\desk-grok-hook.ps1"
   ```

   A sessão `trabalho/teste` deve aparecer na lista do Hub (`GET http://127.0.0.1:47321/status`
   no PC de casa).

## Garantias do script

- Sempre sai com código 0, mesmo sem rede, sem config ou com JSON inválido.
- Timeout de 1 s no envio.
- Para `beforeSubmitPrompt` imprime `{"continue":true}` antes de qualquer outra
  coisa; para os demais eventos não imprime nada.
- Só envia `agent`, `event`, `session`, `project` (nome da pasta, nunca o
  caminho) e `tool`. **Nunca** o prompt, a resposta, a saída de ferramentas,
  edições, `tool_input`/`tool_output` nem o e-mail.
- No Hub, a sessão ganha o prefixo do nome da chave (`trabalho/<sessão>`), para
  duas máquinas não se misturarem.

## Modo terminal do Grok Build (máquina sem Hub)

1. Copie `desk-grok-hook.ps1` para `%USERPROFILE%.cursor` (como acima) e confira o `desk-hub.json`.
2. Copie [`grok-tui-hooks.example.json`](grok-tui-hooks.example.json) para `%USERPROFILE%.grokhooksdesk-grok-tui.json`, trocando `SEU_USUARIO` pelo seu usuário.
3. Eventos: `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `PermissionDenied`, `Notification`, `Stop`, `StopFailure` e `SessionEnd`. O script não imprime nada nesses eventos, então não interfere em permissão.
4. A aprovação sai do Hub: o script manda `PreToolUse` (com o nome da ferramenta) e `Notification`; quando há um `PreToolUse` pendente, o Hub mostra o cartão de aprovação e o `PostToolUse` seguinte o fecha. Sem Hub, nada é decidido aqui.
