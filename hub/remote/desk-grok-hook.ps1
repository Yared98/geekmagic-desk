# desk-grok-hook.ps1 - hook do Grok Build para a tela geekmagic-desk, para
# maquinas SEM o desk-hub instalado. Vale para o modo janela (Agents Window,
# ~/.cursor/hooks.json) e para o modo terminal (~/.grok/hooks/*.json).
#
# Le o JSON do hook no stdin, monta aqui mesmo o evento normalizado (mesma
# traducao do adaptador `grok` do Hub, sem detail nem message) e envia para
# http://<hub>:47322/ingest com timeout de 1 s. A logica "PreToolUse pendente
# -> pedido de aprovacao" fica no Hub: aqui o Notification sai so com o tipo.
#
# Configuracao: %USERPROFILE%\.cursor\desk-hub.json
#   {"url":"http://192.168.1.20:47322","key":"<chave do desk-hub key add>"}
# (a variavel DESK_GROK_HOOK_CONFIG aponta para outro arquivo, para testes)
#
# Windows PowerShell 5.1, sem modulos. Nunca lanca erro e sempre sai com 0.
# NUNCA envia prompt, texto, saida, conteudo, edicoes, tool_input, tool_output
# nem e-mail: so nomes de evento, ferramenta, sessao e pasta.

$ErrorActionPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'

try {
    $raw = ($input | Out-String)
    if ([string]::IsNullOrWhiteSpace($raw)) { exit 0 }
    $j = $raw | ConvertFrom-Json
    if ($null -eq $j) { exit 0 }

    $hookName = ''
    if ($j.hook_event_name) { $hookName = [string]$j.hook_event_name }
    elseif ($j.hookEventName) { $hookName = [string]$j.hookEventName }

    # Traducao (mesma do adaptador grok do Hub). O switch ignora maiusculas.
    $event = ''
    $tool = ''
    $type = ''
    switch ($hookName) {
        'sessionStart'        { $event = 'SessionStart' }
        'beforeSubmitPrompt'  { $event = 'UserPromptSubmit' }
        'userPromptSubmit'    { $event = 'UserPromptSubmit' }
        'preToolUse'          { $event = 'PreToolUse' }
        'postToolUse'         { $event = 'PostToolUse' }
        'afterShellExecution' { $event = 'PostToolUse'; $tool = 'Shell' }
        'afterFileEdit'       { $event = 'PostToolUse'; $tool = 'Write' }
        'afterMCPExecution'   { $event = 'PostToolUse'; $tool = 'MCP' }
        'postToolUseFailure'  { $event = 'PostToolUse' }
        'permissionDenied'    { $event = 'PostToolUse' }
        'stop'                { if ([string]$j.status -eq 'error') { $event = 'Error' } else { $event = 'Stop' } }
        'stopFailure'         { $event = 'Error' }
        'notification'        { $event = 'Notification'; $type = 'grok_notification' }
        'sessionEnd'          { $event = 'SessionEnd' }
    }
    if (-not $event) { exit 0 }

    # beforeSubmitPrompt (Agents Window) precisa de resposta valida: imprime
    # ANTES de qualquer outra coisa (rede, leitura de config...), para nunca
    # atrasar nem travar. Os eventos do modo terminal nao imprimem nada.
    if ($hookName -eq 'beforeSubmitPrompt') {
        [Console]::Out.Write('{"continue":true}')
        [Console]::Out.Flush()
    }

    if (($event -eq 'PreToolUse' -or $event -eq 'PostToolUse') -and ($j.toolName -or $j.tool_name)) {
        if ($j.toolName) { $tool = [string]$j.toolName } else { $tool = [string]$j.tool_name }
    }

    $session = ''
    if ($j.conversation_id) { $session = [string]$j.conversation_id }
    elseif ($j.session_id) { $session = [string]$j.session_id }
    elseif ($j.sessionId) { $session = [string]$j.sessionId }

    # project = nome da ULTIMA pasta de workspace_roots[0] (ou workspaceRoot, cwd), nunca o caminho.
    $folder = ''
    if ($j.workspace_roots) { $folder = [string]@($j.workspace_roots)[0] }
    if (-not $folder -and $j.workspaceRoot) { $folder = [string]$j.workspaceRoot }
    if (-not $folder -and $j.cwd) { $folder = [string]$j.cwd }
    $project = ''
    $parts = @($folder -split '[\\/]+' | Where-Object { $_ })
    if ($parts.Count -gt 0) { $project = $parts[$parts.Count - 1] }
    if ($project -match '^[A-Za-z]:$') { $project = '' }

    function Limit([string]$s, [int]$n) {
        $s = ($s -replace '\s+', ' ').Trim()
        if ($s.Length -gt $n) { return $s.Substring(0, $n) }
        return $s
    }

    $ev = [ordered]@{
        agent   = 'grok'
        event   = $event
        type    = $type
        session = (Limit $session 40)
        project = (Limit $project 15)
        tool    = (Limit $tool 23)
        detail  = ''
        message = ''
    }
    $body = $ev | ConvertTo-Json -Compress

    $cfgPath = $env:DESK_GROK_HOOK_CONFIG
    if (-not $cfgPath) { $cfgPath = Join-Path $env:USERPROFILE '.cursor\desk-hub.json' }
    if (-not (Test-Path -LiteralPath $cfgPath)) { exit 0 }
    $cfg = Get-Content -LiteralPath $cfgPath -Raw | ConvertFrom-Json
    if (-not $cfg.url -or -not $cfg.key) { exit 0 }

    $uri = ([string]$cfg.url).TrimEnd('/') + '/ingest'
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($body)
    Invoke-WebRequest -Uri $uri -Method Post -Body $bytes `
        -ContentType 'application/json' `
        -Headers @{ 'X-Desk-Key' = [string]$cfg.key } `
        -TimeoutSec 1 -UseBasicParsing | Out-Null
} catch {
    # Nunca propaga erro.
}
exit 0
