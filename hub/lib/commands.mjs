// Implementação dos comandos pair, hook, status e test.

import { spawn } from "node:child_process";
import net from "node:net";
import readline from "node:readline/promises";
import { isKnownAdapter, translateHook } from "./adapters.mjs";
import {
  addIngestKey,
  listIngestKeyNames,
  loadConfig,
  normalizeDeviceUrl,
  removeIngestKey,
  resolveHubPort,
  saveConfig,
  saveLanBind,
} from "./config.mjs";
import { readStdinBounded, requestJson } from "./http.mjs";
import { DEFAULT_DESK_HUB_MJS } from "./install.mjs";
import { buildLimitsPayload, readAllLimitsOnce } from "./limits/collector.mjs";
import { ageS } from "./limits/index.mjs";
import {
  normalizeMarketSymbols,
  readMarketConfig,
  routeSymbol,
} from "./apps/market.mjs";
import { buildSpendPayload, readAllSpend } from "./spend.mjs";
import { buildNotifyEvent, FALLBACK_SESSION, NOTIFY_PATH } from "./notify.mjs";
import { normalizeEvent, redactSecrets } from "./redact.mjs";
import { shouldDirectHookSend, toDeviceHookBody } from "./sessions.mjs";

/**
 * Envia um evento normalizado ao serviço local (timeout 300 ms);
 * se falhar, manda direto ao aparelho (timeout 1,5 s) e sobe `serve` destacado.
 */
export async function dispatchNormalizedEvent(
  ev,
  {
    configDir,
    homeDir,
    port,
    deskHubPath = DEFAULT_DESK_HUB_MJS,
    env = process.env,
    platform = process.platform,
    spawnFn = spawn,
  } = {},
) {
  if (!ev) return { via: "none" };

  const hubPort = resolveHubPort({ port }, env);
  const eventUrl = `http://127.0.0.1:${hubPort}/event`;

  try {
    const res = await requestJson(eventUrl, {
      method: "POST",
      body: ev,
      timeoutMs: 300,
    });
    if (res.status >= 200 && res.status < 300) {
      return { via: "hub" };
    }
  } catch {
    // Serviço fora do ar: cai para envio direto ao aparelho + spawn do serve
  }

  if (env.DESK_HUB_NO_SPAWN !== "1") {
    try {
      const args = [deskHubPath, "serve", "--port", String(hubPort)];
      const child = spawnFn(process.execPath, args, {
        detached: true,
        windowsHide: true,
        stdio: "ignore",
        env,
      });
      child?.unref?.();
    } catch {
      // Falha ao subir o serviço nunca bloqueia a IA
    }
  }

  const cfg = loadConfig({ configDir, homeDir }, env, platform);
  if (cfg.url && shouldDirectHookSend(ev)) {
    const headers = { "Content-Type": "application/json" };
    if (cfg.token) {
      headers.Authorization = `Bearer ${cfg.token}`;
    }
    try {
      await requestJson(
        `${cfg.url}/hook?agent=${encodeURIComponent(ev.agent)}`,
        {
          method: "POST",
          headers,
          body: toDeviceHookBody(ev),
          timeoutMs: 1500,
        },
      );
      return { via: "device" };
    } catch {
      return { via: "dropped" };
    }
  }

  return { via: "fallback-skipped" };
}

/**
 * Comando `hook <ia>`:
 * - Lê stdin (até 1 MB, desiste em 2 s)
 * - Traduz e despacha
 * - Sempre termina sem lançar erro e sem escrever nada no stdout.
 */
export async function runHook(
  agent,
  {
    stdin = process.stdin,
    stdinTimeoutMs = 2000,
    stdinMaxBytes = 1024 * 1024,
    configDir,
    homeDir,
    port,
    deskHubPath = DEFAULT_DESK_HUB_MJS,
    env = process.env,
    platform = process.platform,
    spawnFn = spawn,
  } = {},
) {
  try {
    if (env.DESK_HUB_INTERNAL === "1") {
      return 0;
    }
    if (!isKnownAdapter(agent)) {
      return 0;
    }
    const rawText = await readStdinBounded(stdin, {
      maxBytes: stdinMaxBytes,
      timeoutMs: stdinTimeoutMs,
    });
    if (!rawText || !rawText.trim()) {
      return 0;
    }
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return 0;
    }

    const cfg = loadConfig({ configDir, homeDir }, env, platform);
    const translated = translateHook(agent, parsed);
    if (!translated) {
      return 0;
    }
    const ev = cfg.token
      ? normalizeEvent(translated, [cfg.token])
      : translated;
    if (!ev) {
      return 0;
    }

    await dispatchNormalizedEvent(ev, {
      configDir,
      homeDir,
      port,
      deskHubPath,
      env,
      platform,
      spawnFn,
    });
  } catch {
    // Nunca propaga erro nem escreve no stdout
  }
  return 0;
}

/**
 * Comando `pair [host]` (padrão desk.local):
 * 1) POST /api/pair/start
 * 2) Pede os 4 dígitos no terminal
 * 3) POST /api/pair {"code"} e grava url + token (sem nunca imprimir o token)
 */
export async function runPair(
  host = "desk.local",
  {
    promptCode,
    stdout = process.stdout,
    stderr = process.stderr,
    configDir,
    homeDir,
    env = process.env,
    platform = process.platform,
    timeoutMs = 5000,
  } = {},
) {
  const url = normalizeDeviceUrl(host || "desk.local");
  if (!url) {
    stderr.write("Endereço do aparelho inválido.\n");
    return 1;
  }

  let startRes;
  try {
    startRes = await requestJson(`${url}/api/pair/start`, {
      method: "POST",
      body: {},
      timeoutMs,
    });
  } catch (err) {
    stderr.write(
      `Não foi possível conectar ao aparelho em ${url}: ${err?.message || String(err)}\n`,
    );
    return 1;
  }

  if (startRes.status === 429) {
    const errKind = startRes.json?.error || "";
    const retryS = startRes.json?.retry_s ?? "?";
    if (errKind === "locked") {
      stderr.write(
        `Pareamento bloqueado no aparelho por excesso de tentativas (429). Aguarde ${retryS} s e tente novamente.\n`,
      );
    } else {
      stderr.write(
        `Código solicitado cedo demais (429). Aguarde ${retryS} s antes de pedir outro código.\n`,
      );
    }
    return 1;
  }

  if (startRes.status < 200 || startRes.status >= 300) {
    stderr.write(
      `Falha ao iniciar pareamento em ${url} (HTTP ${startRes.status}).\n`,
    );
    return 1;
  }

  let code = "";
  if (typeof promptCode === "function") {
    code = String(await promptCode()).trim();
  } else {
    const rl = readline.createInterface({
      input: process.stdin,
      output: stdout,
    });
    try {
      code = (
        await rl.question("Digite o código de 4 dígitos exibido na tela: ")
      ).trim();
    } finally {
      rl.close();
    }
  }

  if (!/^\d{4}$/.test(code)) {
    stderr.write("O código deve ter exatamente 4 dígitos numéricos.\n");
    return 1;
  }

  let pairRes;
  try {
    pairRes = await requestJson(`${url}/api/pair`, {
      method: "POST",
      body: { code },
      timeoutMs,
    });
  } catch (err) {
    stderr.write(
      `Erro de comunicação ao confirmar o código em ${url}: ${err?.message || String(err)}\n`,
    );
    return 1;
  }

  if (pairRes.status === 200 && pairRes.json?.token) {
    const savedPath = saveConfig(
      { url, token: pairRes.json.token },
      { configDir, homeDir },
      env,
      platform,
    );
    stdout.write(`Pareado com sucesso com ${url} (salvo em ${savedPath}).\n`);
    return 0;
  }

  if (pairRes.status === 403) {
    stderr.write(
      "Código incorreto (403). Confira os 4 dígitos na tela e tente novamente.\n",
    );
    return 1;
  }

  if (pairRes.status === 410) {
    stderr.write(
      "Código expirado ou inexistente na tela (410). Rode `desk-hub pair` novamente para gerar um novo código.\n",
    );
    return 1;
  }

  if (pairRes.status === 429) {
    const retryS = pairRes.json?.retry_s ?? "?";
    stderr.write(
      `Pareamento bloqueado após tentativas incorretas (429). Aguarde ${retryS} s e tente novamente.\n`,
    );
    return 1;
  }

  stderr.write(`Falha no pareamento (HTTP ${pairRes.status}).\n`);
  return 1;
}

/**
 * Comando `status`:
 * - Mostra configuração sem token
 * - Consulta o serviço local (GET /status)
 * - Consulta o aparelho (GET /api/state)
 */
export async function runStatus({
  stdout = process.stdout,
  configDir,
  homeDir,
  port,
  env = process.env,
  platform = process.platform,
  timeoutMs = 2000,
} = {}) {
  const cfg = loadConfig({ configDir, homeDir }, env, platform);
  const hubPort = resolveHubPort({ port }, env);

  stdout.write(`Configuração: ${cfg.configPath}\n`);
  stdout.write(`Aparelho URL: ${cfg.url || "(não configurado)"}\n`);
  stdout.write(`Token salvo:  ${cfg.token ? "sim" : "não"}\n`);

  try {
    const svc = await requestJson(`http://127.0.0.1:${hubPort}/status`, {
      method: "GET",
      timeoutMs: 600,
    });
    if (svc.status === 200 && svc.json) {
      const sessions = Array.isArray(svc.json.sessions)
        ? svc.json.sessions
        : [];
      stdout.write(
        `Serviço Hub:  no ar (127.0.0.1:${hubPort}, pid ${svc.json.pid}, sessões ativas: ${sessions.length})\n`,
      );
      if (svc.json.last_send_at) {
        stdout.write(
          `Último envio: ${svc.json.last_send_at} (${svc.json.last_send_kind || "-"})\n`,
        );
      }
      if (svc.json.last_error) {
        stdout.write(
          `Último erro:  ${redactSecrets(svc.json.last_error, cfg.token ? [cfg.token] : [])}\n`,
        );
      }
    } else {
      stdout.write(`Serviço Hub:  resposta inesperada (HTTP ${svc.status})\n`);
    }
  } catch {
    stdout.write(`Serviço Hub:  fora do ar (127.0.0.1:${hubPort})\n`);
  }

  if (!cfg.url) {
    stdout.write("Aparelho:     não configurado (rode `desk-hub pair`)\n");
    return 0;
  }

  try {
    const dev = await requestJson(`${cfg.url}/api/state`, {
      method: "GET",
      timeoutMs,
    });
    if (dev.status === 200 && dev.json) {
      const s = dev.json;
      stdout.write(
        `Aparelho:     online (fw ${s.fw || "?"}, canal ${s.active_channel || "?"}, ip ${s.ip || "?"}, heap ${s.heap ?? "?"} B)\n`,
      );
    } else {
      stdout.write(`Aparelho:     erro HTTP ${dev.status}\n`);
    }
  } catch (err) {
    stdout.write(
      `Aparelho:     inacessível (${redactSecrets(err?.message || String(err), cfg.token ? [cfg.token] : [])})\n`,
    );
  }

  return 0;
}

/**
 * Comando `test [ia]`:
 * Envia um PermissionRequest de teste e, 5 s depois, o PostToolUse que o limpa.
 */
export async function runTest(
  agent = "claude",
  {
    delayMs = 5000,
    stdout = process.stdout,
    configDir,
    homeDir,
    port,
    deskHubPath = DEFAULT_DESK_HUB_MJS,
    env = process.env,
    platform = process.platform,
    spawnFn = spawn,
  } = {},
) {
  const chosenAgent = isKnownAdapter(agent) ? agent.toLowerCase() : "claude";
  const session = `test-${Date.now().toString(36)}`;

  const reqEv = normalizeEvent({
    agent: chosenAgent,
    event: "PermissionRequest",
    type: "",
    session,
    project: "desk-test",
    tool: "Bash",
    detail: "echo teste desk-hub",
    message: "",
  });

  stdout.write(
    `Enviando PermissionRequest de teste (${chosenAgent}, sessão ${session})...\n`,
  );
  await dispatchNormalizedEvent(reqEv, {
    configDir,
    homeDir,
    port,
    deskHubPath,
    env,
    platform,
    spawnFn,
  });

  await new Promise((resolve) => setTimeout(resolve, delayMs));

  const clearEv = normalizeEvent({
    agent: chosenAgent,
    event: "PostToolUse",
    type: "",
    session,
    project: "desk-test",
    tool: "Bash",
    detail: "echo teste desk-hub",
    message: "",
  });

  stdout.write("Enviando PostToolUse para limpar o cartão...\n");
  await dispatchNormalizedEvent(clearEv, {
    configDir,
    homeDir,
    port,
    deskHubPath,
    env,
    platform,
    spawnFn,
  });

  return 0;
}

/**
 * Comando `key add|list|remove`: chaves de ingestão (X-Desk-Key) em ingest_keys.
 * A chave só é impressa uma vez, no `add`.
 */
export function runKey(
  args = [],
  {
    stdout = process.stdout,
    stderr = process.stderr,
    configDir,
    homeDir,
    env = process.env,
    platform = process.platform,
  } = {},
) {
  const [sub, name] = args;
  const where = { configDir, homeDir };
  try {
    if (sub === "add" && name) {
      const key = addIngestKey(name, where, env, platform);
      stdout.write(`Chave "${name}" criada. Guarde-a agora: ela não será mostrada de novo.\n`);
      stdout.write(`${key}\n`);
      stdout.write(
        'Reinicie o "serve" para abrir a porta de ingestão e use "desk-hub lan <ip>" se ainda não definiu o endereço.\n',
      );
      return 0;
    }
    if (sub === "list") {
      const names = listIngestKeyNames(where, env, platform);
      if (names.length === 0) {
        stdout.write("Nenhuma chave de ingestão configurada.\n");
      } else {
        for (const n of names) stdout.write(`${n}\n`);
      }
      return 0;
    }
    if (sub === "remove" && name) {
      if (removeIngestKey(name, where, env, platform)) {
        stdout.write(`Chave "${name}" removida.\n`);
        return 0;
      }
      stderr.write(`Não existe chave chamada "${name}".\n`);
      return 1;
    }
  } catch (err) {
    stderr.write(`${err?.message || String(err)}\n`);
    return 1;
  }
  stderr.write("Uso: desk-hub key add <nome> | key list | key remove <nome>\n");
  return 1;
}

/** Comando `lan [ip]`: grava (ou mostra) lan_bind, o endereço do listener de /ingest. */
export function runLan(
  args = [],
  {
    stdout = process.stdout,
    stderr = process.stderr,
    configDir,
    homeDir,
    env = process.env,
    platform = process.platform,
  } = {},
) {
  const ip = args[0];
  const where = { configDir, homeDir };
  if (!ip) {
    const cfg = loadConfig(where, env, platform);
    stdout.write(`lan_bind: ${cfg.lanBind || "(não definido)"}\n`);
    return 0;
  }
  if (net.isIP(ip) === 0) {
    stderr.write(`"${ip}" não é um endereço IP válido.\n`);
    return 1;
  }
  saveLanBind(ip, where, env, platform);
  stdout.write(`lan_bind gravado: ${ip} (porta 47322).\n`);
  if (ip === "0.0.0.0" || ip === "::") {
    stdout.write(
      "Atenção: esse endereço aceita conexões de qualquer interface. Prefira o IP da rede local.\n",
    );
  }
  return 0;
}

function formatLocalReset(epochS) {
  if (!Number.isFinite(epochS) || epochS <= 0) return "-";
  return new Date(epochS * 1000).toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" });
}

function formatAge(sec) {
  if (!Number.isFinite(sec)) return "-";
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m`;
  return `${Math.floor(sec / 3600)}h${Math.floor((sec % 3600) / 60)}m`;
}

function formatWindowLine(label, win) {
  if (!win) return `${label}: -`;
  return `${label}: ${win.left}% restante (reset ${formatLocalReset(win.reset)})`;
}

/**
 * Comando `limits [--json] [--send]`:
 * Lê os limites de uso (Claude, Codex, agy) agora e imprime resumo (ou JSON);
 * com --send, também envia ao aparelho via POST /api/desk/limits.
 */
export async function runLimits(
  args = [],
  {
    stdout = process.stdout,
    stderr = process.stderr,
    configDir,
    homeDir,
    env = process.env,
    platform = process.platform,
    now = () => Date.now(),
    exec,
    execFileFn,
    fsImpl,
    timeoutMs = 3000,
  } = {},
) {
  const jsonMode = args.includes("--json");
  const sendMode = args.includes("--send");
  const cfg = loadConfig({ configDir, homeDir }, env, platform);
  const results = await readAllLimitsOnce({
    config: cfg,
    env,
    platform,
    homeDir,
    configDir: cfg.configDir,
    now,
    exec,
    execFileFn,
    fsImpl,
  });

  const payload = buildLimitsPayload({
    claude: results.claude.data,
    codex: results.codex.data,
    agy: results.agy.data,
  });

  if (jsonMode) {
    stdout.write(`${JSON.stringify(payload ? payload.body : {}, null, 2)}\n`);
  } else {
    const nowS = Math.floor(now() / 1000);
    for (const name of ["claude", "codex", "agy"]) {
      const r = results[name];
      if (!r?.data) {
        stdout.write(`${name}: indisponível (${r?.reason || "sem dados"})\n`);
        continue;
      }
      const age = formatAge(ageS(nowS, r.data.at));
      if (name === "agy") {
        stdout.write(`agy (idade ${age}, fonte ${r.source}):\n`);
        for (const f of r.data.fam) {
          stdout.write(
            `  ${f.name}: ${formatWindowLine("5h", f.five)} | ${formatWindowLine("7d", f.week)}\n`,
          );
        }
      } else {
        stdout.write(
          `${name} (idade ${age}, fonte ${r.source}): ${formatWindowLine("5h", r.data.five)} | ${formatWindowLine("7d", r.data.week)}\n`,
        );
      }
    }
  }

  if (!sendMode) return 0;

  if (!cfg.url) {
    stderr.write("Aparelho não configurado (rode `desk-hub pair`).\n");
    return 1;
  }
  if (!payload) {
    stderr.write("Nenhum limite disponível para enviar.\n");
    return 1;
  }

  const headers = { "Content-Type": "application/json" };
  if (cfg.token) headers.Authorization = `Bearer ${cfg.token}`;

  try {
    const res = await requestJson(`${cfg.url}/api/desk/limits`, {
      method: "POST",
      headers,
      body: payload.body,
      timeoutMs,
    });
    if (res.status >= 200 && res.status < 300) {
      if (!jsonMode) stdout.write("Limites enviados ao aparelho.\n");
      return 0;
    }
    stderr.write(`Falha ao enviar limites ao aparelho (HTTP ${res.status}).\n`);
    return 1;
  } catch (err) {
    const msg = redactSecrets(err?.message || String(err), cfg.token ? [cfg.token] : []);
    stderr.write(`Erro ao enviar limites ao aparelho: ${msg}\n`);
    return 1;
  }
}

function fmtTokens(n) {
  if (n >= 1e6) return `${(n / 1e6).toFixed(2).replace(".", ",")} mi`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1).replace(".", ",")} mil`;
  return String(n);
}

/** Tabela do `gasto`: uma linha por IA; fontes indisponíveis mostram o motivo. */
export function formatSpendTable(result) {
  const lines = [`Gasto de tokens de hoje (${result.date}, horário local)`];
  const head = ["IA", "Entrada", "Saída", "Cache lido", "Cache gravado", "Sessões", "Modelos"];
  const rows = [head];
  const off = [];
  for (const s of result.sources) {
    if (s.status !== "ok") {
      off.push(`${s.agent}: indisponível (${s.reason})`);
      continue;
    }
    rows.push([
      s.agent,
      fmtTokens(s.in),
      fmtTokens(s.out),
      fmtTokens(s.cache_r),
      fmtTokens(s.cache_w),
      String(s.sessions),
      s.models.join(", ") || "-",
    ]);
  }
  if (rows.length === 1) rows.push(["(nenhum uso hoje)", "", "", "", "", "", ""]);
  const widths = head.map((_, i) => Math.max(...rows.map((r) => r[i].length)));
  for (const r of rows) {
    lines.push(r.map((c, i) => (i === 0 || i === 6 ? c.padEnd(widths[i]) : c.padStart(widths[i]))).join("  ").trimEnd());
  }
  for (const o of off) lines.push(o);
  return `${lines.join("\n")}\n`;
}

/** `desk-hub gasto [--json]`: tokens de hoje por IA (somente leitura, nada é enviado). */
export async function runSpend(
  args = [],
  {
    stdout = process.stdout,
    now = () => Date.now(),
    home,
    fs: fsImpl,
    claudeRoot,
    agyRoot,
    opencodeDb,
    openDb,
  } = {},
) {
  const result = await readAllSpend({
    now: now(),
    home,
    fs: fsImpl,
    claudeRoot,
    agyRoot,
    opencodeDb,
    openDb,
  });
  if (args.includes("--json")) {
    stdout.write(`${JSON.stringify(buildSpendPayload(result))}\n`);
  } else {
    stdout.write(formatSpendTable(result));
  }
  return 0;
}

/**
 * Comando `notify <ia> [--kind approval|question|error|done] [--title T]
 * [--session S] [--project P] [--clear] "texto"`: aviso com texto livre.
 * Vai ao Hub (POST /notify), que liga o aviso à sessão mais recente da IA no
 * projeto (padrão: a pasta atual). Hub fora do ar: manda direto ao aparelho
 * com a sessão "notify" e sobe o `serve`.
 */
export async function runNotify(
  args,
  {
    configDir,
    homeDir,
    port,
    cwd = process.cwd(),
    deskHubPath = DEFAULT_DESK_HUB_MJS,
    env = process.env,
    platform = process.platform,
    spawnFn = spawn,
    stdout = process.stdout,
    stderr = process.stderr,
  } = {},
) {
  const usage =
    'Uso: desk-hub notify <ia> [--kind approval|question|error|done] [--title T] [--session S] [--project P] "texto" | notify <ia> --clear';
  const body = { agent: "", project: cwd };
  const words = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const next = () => (i + 1 < args.length ? args[++i] : "");
    if (a === "--kind") body.kind = next();
    else if (a === "--title") body.title = next();
    else if (a === "--session") body.session = next();
    else if (a === "--project") body.project = next();
    else if (a === "--clear") body.clear = true;
    else if (a.startsWith("--")) {
      stderr.write(`Opção desconhecida: ${a}\n${usage}\n`);
      return 2;
    } else if (!body.agent) body.agent = a;
    else words.push(a);
  }
  body.text = words.join(" ");
  if (!body.agent) {
    stderr.write(`${usage}\n`);
    return 2;
  }
  const built = buildNotifyEvent(body);
  if (!built.ok) {
    stderr.write(`Aviso inválido: ${built.error}\n${usage}\n`);
    return 2;
  }

  const hubPort = resolveHubPort({ port }, env);
  try {
    const res = await requestJson(`http://127.0.0.1:${hubPort}${NOTIFY_PATH}`, {
      method: "POST",
      body,
      timeoutMs: 1000,
    });
    if (res.status === 200) {
      const r = res.json ?? {};
      stdout.write(
        built.kind === "clear"
          ? `Aviso apagado (${r.agent}, sessão ${String(r.session).slice(0, 8)}).\n`
          : `Aviso enviado (${r.agent}, ${r.kind}, sessão ${String(r.session).slice(0, 8)}).\n`,
      );
      return 0;
    }
    if (res.status === 400) {
      stderr.write(`Aviso recusado pelo Hub: ${res.json?.error ?? "400"}\n`);
      return 2;
    }
  } catch {
    // Hub fora do ar: segue direto para o aparelho.
  }

  const cfg = loadConfig({ configDir, homeDir }, env, platform);
  const raw = { ...built.ev, session: built.ev.session || FALLBACK_SESSION };
  const ev = normalizeEvent(raw, cfg.token ? [cfg.token] : []);
  const r = await dispatchNormalizedEvent(ev, {
    configDir,
    homeDir,
    port,
    deskHubPath,
    env,
    platform,
    spawnFn,
  });
  if (r.via === "device") {
    stdout.write(`Aviso enviado direto ao aparelho (Hub fora do ar; ${ev.agent}, ${built.kind}).\n`);
    return 0;
  }
  stderr.write("Não foi possível entregar o aviso (Hub e aparelho fora do ar ou sem pareamento).\n");
  return 1;
}

/**
 * `desk-hub cotacao [símbolos...|off]`:
 * - sem argumentos: mostra a lista do aparelho e o último valor de cada símbolo
 *   (fonte e erro vêm do serviço local, se estiver no ar);
 * - com símbolos: grava a lista normalizada (POST /api/settings marketSymbols);
 * - `off`: apaga a lista.
 */
export async function runMarket(
  args = [],
  {
    stdout = process.stdout,
    stderr = process.stderr,
    configDir,
    homeDir,
    port,
    env = process.env,
    platform = process.platform,
    timeoutMs = 3000,
  } = {},
) {
  const cfg = loadConfig({ configDir, homeDir }, env, platform);
  if (!cfg.url) {
    stderr.write("Aparelho não configurado (rode `desk-hub pair`).\n");
    return 1;
  }
  const headers = { "Content-Type": "application/json" };
  if (cfg.token) headers.Authorization = `Bearer ${cfg.token}`;
  const secrets = cfg.token ? [cfg.token] : [];

  async function saveSymbols(symbols) {
    try {
      const res = await requestJson(`${cfg.url}/api/settings`, {
        method: "POST",
        headers,
        body: { marketSymbols: symbols },
        timeoutMs,
      });
      if (res.status >= 200 && res.status < 300) return true;
      stderr.write(`Falha ao gravar a lista no aparelho (HTTP ${res.status}).\n`);
    } catch (err) {
      stderr.write(
        `Erro ao falar com o aparelho: ${redactSecrets(err?.message || String(err), secrets)}\n`,
      );
    }
    return false;
  }

  if (args.length === 1 && args[0].toLowerCase() === "off") {
    if (!(await saveSymbols(""))) return 1;
    stdout.write("Lista de cotações apagada.\n");
    return 0;
  }

  if (args.length > 0) {
    const text = args.join(" ");
    const symbols = normalizeMarketSymbols(text);
    if (!symbols) {
      stderr.write(
        "Nenhum símbolo válido. Uso: desk-hub cotacao PETR4 USD-BRL BTC AAPL | off\n",
      );
      return 2;
    }
    const asked = text.split(/[\s,]+/).filter(Boolean).length;
    if (asked > symbols.split(",").length) {
      stderr.write(
        "Aviso: símbolos inválidos, repetidos ou além do sexto foram descartados.\n",
      );
    }
    if (!(await saveSymbols(symbols))) return 1;
    stdout.write(`Lista gravada no aparelho: ${symbols}\n`);
    const mc = readMarketConfig({ configDir: cfg.configDir, homeDir, env, platform });
    const routes = symbols.split(",").map(routeSymbol);
    if (routes.some((r) => r.source === "finnhub") && !mc.finnhubToken) {
      stdout.write("Dica: ações dos EUA precisam de finnhub_token no config do Hub.\n");
    }
    const free = new Set(["PETR4", "MGLU3", "VALE3", "ITUB4"]);
    if (routes.some((r) => r.source === "brapi" && !free.has(r.symbol)) && !mc.brapiToken) {
      stdout.write(
        "Dica: B3 além de PETR4/MGLU3/VALE3/ITUB4 precisa de brapi_token no config do Hub.\n",
      );
    }
    return 0;
  }

  let dev;
  try {
    dev = await requestJson(`${cfg.url}/api/desk/market`, {
      method: "GET",
      headers,
      timeoutMs,
    });
  } catch (err) {
    stderr.write(
      `Aparelho inacessível: ${redactSecrets(err?.message || String(err), secrets)}\n`,
    );
    return 1;
  }
  if (dev.status === 404) {
    stderr.write("O aparelho não tem a tela Market (firmware antigo).\n");
    return 1;
  }
  if (dev.status !== 200 || !dev.json) {
    stderr.write(`Falha ao ler o aparelho (HTTP ${dev.status}).\n`);
    return 1;
  }

  const symbols = normalizeMarketSymbols(String(dev.json.symbols ?? ""));
  if (!symbols) {
    stdout.write("Lista de cotações: (vazia). Use: desk-hub cotacao PETR4 USD-BRL BTC AAPL\n");
    return 0;
  }
  stdout.write(`Lista de cotações: ${symbols}\n`);

  // Fonte e erro: só o serviço local sabe (o aparelho guarda texto pronto).
  let hubDetails = [];
  try {
    const hubPort = resolveHubPort({ port }, env);
    const svc = await requestJson(`http://127.0.0.1:${hubPort}/status`, {
      method: "GET",
      timeoutMs: 600,
    });
    const list = svc.json?.feeds?.market?.symbols;
    if (svc.status === 200 && Array.isArray(list)) hubDetails = list;
  } catch {
    // Serviço fora do ar: mostra só o que o aparelho tem.
  }

  const q = Array.isArray(dev.json.q) ? dev.json.q : [];
  const list = symbols.split(",");
  for (let i = 0; i < list.length; i++) {
    const route = routeSymbol(list[i]);
    const item = q[i];
    const info = hubDetails.find((d) => d.symbol === list[i]);
    const price = item?.p ? item.p : "--";
    const change = item?.cs ?? "";
    const err = info?.err ? `  erro: ${redactSecrets(info.err, secrets)}` : "";
    stdout.write(
      `${list[i].padEnd(12)} ${route.source.padEnd(8)} ${price.padStart(10)} ${change.padStart(7)}${err}\n`,
    );
  }
  if (q.length === 0) stdout.write("(o Hub ainda não enviou cotações)\n");
  return 0;
}