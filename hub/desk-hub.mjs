#!/usr/bin/env node
// CLI principal do desk-hub (Node >= 20, sem dependências externas).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runAgenda, runPc } from "./lib/apps/cmd.mjs";
import {
  runHook,
  runKey,
  runLan,
  runLimits,
  runMarket,
  runPair,
  runSpend,
  runStatus,
  runNotify,
  runTest,
} from "./lib/commands.mjs";
import { DEFAULT_HUB_PORT, DEFAULT_INGEST_PORT } from "./lib/config.mjs";
import { installHooks, uninstallHooks } from "./lib/install.mjs";
import { ROUTINE_COMMANDS, runRoutineCommand } from "./lib/routine-cmd.mjs";
import { startHubServer } from "./lib/server.mjs";
import { runWorkers } from "./lib/workers.mjs";

const SELF_PATH = fileURLToPath(import.meta.url);

function printUsage(stream = process.stdout) {
  stream.write(
    [
      "Uso: node hub/desk-hub.mjs <comando> [opções]",
      "",
      "Comandos:",
      "  pair [host]                                  Pareia com o aparelho (padrão: desk.local)",
      "  hook <claude|agy|gemini|codex|opencode|grok> Lê evento de hook no stdin e envia ao Hub",
      `  serve [--port ${DEFAULT_HUB_PORT}] [--lan <ip>] [--lan-port ${DEFAULT_INGEST_PORT}]`,
      "                                               Inicia o serviço local em 127.0.0.1 (e /ingest na LAN, se houver chave)",
      "  key add <nome> | key list | key remove <nome>  Chaves de ingestão para outras máquinas",
      "  lan <ip>                                     Endereço do listener de /ingest (lan_bind)",
      "  install <claude|agy|gemini|codex|opencode|grok|all>    Instala os hooks na IA",
      "  uninstall <claude|agy|gemini|codex|opencode|grok|all>  Remove os hooks da IA",
      "  status                                       Exibe estado da config, serviço e aparelho",
      "  limits [--json] [--send]                     Lê limites de uso (Claude, Codex, agy)",
      "  pc [--json]                                  Lê CPU, memória e GPU do PC",
      "  agenda [--json]                              Mostra próximo evento da agenda (.ics)",
      "  workers [--json]                             Lista tarefas dos workers (logs em <pasta>-wt)",
      "  cotacao [símbolos...|off]                    Mostra ou define os ativos da tela Market (até 6)",
      "  gasto [--json]                               Tokens de hoje por IA (Claude, agy, OpenCode); só leitura",
      "  test [ia]                                    Envia cartão de aprovação de teste por 5 s",
      "  notify <ia> [--kind approval|question|error|done] [--title T] \"texto\"",
      "                                               Aviso com texto livre na sessão da IA (--clear apaga)",
      "  foco [min=25] [rótulo] [--sem-ciclo]         Inicia foco/pomodoro no aparelho (1–180 min)",
      "  timer <min> [rótulo]                         Inicia timer avulso no aparelho (1–180 min)",
      "  parar                                        Encerra o foco/timer atual",
      "  recado \"<texto>\" | off                       Define ou remove o recado na tela (máx. 39 bytes)",
      "  reuniao on|off                               Liga ou desliga o modo reunião",
      "  contagem \"<rótulo>\" <AAAA-MM-DD[THH:MM]> | off  Define ou remove contagem regressiva",
      "  rotina                                       Mostra o estado atual da rotina no aparelho",
      "",
    ].join("\n"),
  );
}

function parseServeArgs(args) {
  let port;
  let lanBind;
  let lanPort;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--port" && args[i + 1] !== undefined) {
      port = Number(args[++i]);
    } else if (a.startsWith("--port=")) {
      port = Number(a.slice("--port=".length));
    } else if (a === "--lan" && args[i + 1] !== undefined) {
      lanBind = args[++i];
    } else if (a.startsWith("--lan=")) {
      lanBind = a.slice("--lan=".length);
    } else if (a === "--lan-port" && args[i + 1] !== undefined) {
      lanPort = Number(args[++i]);
    } else if (a.startsWith("--lan-port=")) {
      lanPort = Number(a.slice("--lan-port=".length));
    }
  }
  return { port, lanBind, lanPort };
}

function parseHomeArg(args) {
  const rest = [];
  let homeDir;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--home" && args[i + 1] !== undefined) {
      homeDir = args[++i];
    } else if (a.startsWith("--home=")) {
      homeDir = a.slice("--home=".length);
    } else {
      rest.push(a);
    }
  }
  return { homeDir, rest };
}

export async function main(argv = process.argv.slice(2)) {
  const [cmd, ...rawArgs] = argv;

  // `hook` tem contrato rígido: SEMPRE sai com 0 e sem nada no stdout.
  if (cmd === "hook") {
    if (process.env.DESK_HUB_INTERNAL === "1") {
      return 0;
    }
    await runHook(rawArgs[0], { deskHubPath: SELF_PATH });
    return 0;
  }

  if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
    printUsage(process.stdout);
    return 0;
  }

  if (cmd === "pair") {
    return await runPair(rawArgs[0] || "desk.local");
  }

  if (cmd === "serve") {
    const { port, lanBind, lanPort } = parseServeArgs(rawArgs);
    const handle = await startHubServer({ port, lanBind, lanPort });
    if (handle.alreadyRunning) {
      // Já existe instância escutando na porta: sai com 0.
      return 0;
    }
    await new Promise((resolve) => {
      const shutdown = () => {
        handle.close().finally(resolve);
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
    });
    return 0;
  }

  if (cmd === "key") {
    return runKey(rawArgs);
  }

  if (cmd === "lan") {
    return runLan(rawArgs);
  }

  if (cmd === "install" || cmd === "uninstall") {
    const { homeDir, rest } = parseHomeArg(rawArgs);
    const target = rest[0];
    if (!target) {
      process.stderr.write(
        `Informe a IA: desk-hub ${cmd} <claude|agy|gemini|codex|opencode|grok|all>\n`,
      );
      return 1;
    }
    try {
      const fn = cmd === "install" ? installHooks : uninstallHooks;
      const results = fn(target, { homeDir, deskHubPath: SELF_PATH });
      if (results.length === 0) {
        process.stdout.write(
          "Nenhuma pasta de IA encontrada para instalar.\n",
        );
        return 0;
      }
      let hasFailure = false;
      for (const r of results) {
        if (!r.ok) {
          hasFailure = true;
          process.stderr.write(`[${r.agent}] Aviso: ${r.error}\n`);
        } else if (cmd === "install") {
          process.stdout.write(`[${r.agent}] Instalado em ${r.filePath}\n`);
        } else if (r.changed) {
          process.stdout.write(`[${r.agent}] Removido de ${r.filePath}\n`);
        } else {
          process.stdout.write(
            `[${r.agent}] Nenhuma entrada do desk-hub em ${r.filePath}\n`,
          );
        }
      }
      return hasFailure ? 1 : 0;
    } catch (err) {
      process.stderr.write(`${err?.message || String(err)}\n`);
      return 1;
    }
  }

  if (cmd === "status") {
    return await runStatus();
  }

  if (cmd === "limits") {
    return await runLimits(rawArgs);
  }

  if (cmd === "pc") {
    return await runPc(rawArgs);
  }

  if (cmd === "agenda") {
    return await runAgenda(rawArgs);
  }

  if (cmd === "workers") {
    return runWorkers(rawArgs);
  }

  if (cmd === "gasto") {
    return await runSpend(rawArgs);
  }

  if (cmd === "cotacao") {
    return await runMarket(rawArgs);
  }

  if (cmd === "notify") {
    return await runNotify(rawArgs, { deskHubPath: SELF_PATH });
  }

  if (cmd === "test") {
    return await runTest(rawArgs[0] || "claude", { deskHubPath: SELF_PATH });
  }

  if (ROUTINE_COMMANDS.has(cmd)) {
    return await runRoutineCommand(cmd, rawArgs);
  }

  process.stderr.write(`Comando desconhecido: ${cmd}\n`);
  printUsage(process.stderr);
  return 1;
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    return (
      fs.realpathSync(path.resolve(process.argv[1])) ===
      fs.realpathSync(SELF_PATH)
    );
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(SELF_PATH);
  }
}

if (isDirectExecution()) {
  if (process.argv[2] === "hook") {
    // Garante silêncio absoluto no stdout durante execução de hook.
    process.stdout.write = () => true;
  }
  main()
    .then((code) => {
      process.exitCode = process.argv[2] === "hook" ? 0 : code;
    })
    .catch((err) => {
      if (process.argv[2] === "hook") {
        process.exitCode = 0;
        return;
      }
      process.stderr.write(`${err?.message || String(err)}\n`);
      process.exitCode = 1;
    });
}
