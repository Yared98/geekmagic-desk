import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  DEFAULT_DESK_HUB_MJS,
  installHooks,
  uninstallHooks,
} from "../lib/install.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_TMP_ROOT = path.resolve(__dirname, "..", "..", "tmp");

const createdDirs = [];

function makeTempHome() {
  fs.mkdirSync(REPO_TMP_ROOT, { recursive: true });
  const dir = fs.mkdtempSync(path.join(REPO_TMP_ROOT, "hub-install-"));
  createdDirs.push(dir);
  return dir;
}

after(() => {
  for (const d of createdDirs) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
  try {
    if (fs.existsSync(REPO_TMP_ROOT) && fs.readdirSync(REPO_TMP_ROOT).length === 0) {
      fs.rmdirSync(REPO_TMP_ROOT);
    }
  } catch {
    // ignore
  }
});

describe("install e uninstall em HOME temporário", () => {
  it("mescla no Claude preservando chaves e hooks alheios, gera backup .bak, é idempotente e desinstala limpo", () => {
    const home = makeTempHome();
    const claudeDir = path.join(home, ".claude");
    fs.mkdirSync(claudeDir, { recursive: true });
    const settingsPath = path.join(claudeDir, "settings.json");

    const original = {
      env: { ANTHROPIC_MODEL: "claude-sonnet" },
      permissions: { allow: ["Read"] },
      hooks: {
        PreToolUse: [
          {
            matcher: "Bash",
            hooks: [{ type: "command", command: "/usr/local/bin/audit.sh" }],
          },
        ],
        Stop: [
          {
            hooks: [{ type: "command", command: "echo fim" }],
          },
        ],
      },
    };
    fs.writeFileSync(settingsPath, JSON.stringify(original, null, 2), "utf8");

    const fixedDate = new Date(2026, 11, 3, 22, 49, 9);
    const [res1] = installHooks("claude", { homeDir: home, now: fixedDate });
    assert.equal(res1.ok, true);
    assert.equal(
      res1.backupPath,
      `${settingsPath}.desk-hub-20261203-224909.bak`,
    );
    assert.ok(fs.existsSync(res1.backupPath));
    assert.deepEqual(
      JSON.parse(fs.readFileSync(res1.backupPath, "utf8")),
      original,
    );

    const afterInstall1Text = fs.readFileSync(settingsPath, "utf8");
    const afterInstall1 = JSON.parse(afterInstall1Text);

    // Chaves alheias intactas
    assert.deepEqual(afterInstall1.env, original.env);
    assert.deepEqual(afterInstall1.permissions, original.permissions);

    // Hook alheio preservado
    assert.equal(
      afterInstall1.hooks.PreToolUse[0].hooks[0].command,
      "/usr/local/bin/audit.sh",
    );

    // Todos os 9 eventos do Claude presentes e matcher "*" nos de ferramenta
    for (const ev of [
      "SessionStart",
      "UserPromptSubmit",
      "PreToolUse",
      "PostToolUse",
      "PostToolUseFailure",
      "PermissionRequest",
      "Notification",
      "Stop",
      "SessionEnd",
    ]) {
      assert.ok(Array.isArray(afterInstall1.hooks[ev]), `Faltou ${ev}`);
      const ours = afterInstall1.hooks[ev].filter((g) =>
        g.hooks?.some((h) => h.command.includes("desk-hub.mjs")),
      );
      assert.equal(ours.length, 1, `Deveria ter exatamente 1 entrada em ${ev}`);
      if (["PreToolUse", "PostToolUse", "PostToolUseFailure"].includes(ev)) {
        assert.equal(ours[0].matcher, "*");
      }
    }

    // Reinstalar é idempotente (mesmo conteúdo exato)
    installHooks("claude", {
      homeDir: home,
      now: new Date(2026, 11, 3, 22, 50, 0),
    });
    const afterInstall2Text = fs.readFileSync(settingsPath, "utf8");
    assert.equal(afterInstall2Text, afterInstall1Text);

    // Desinstalar remove só entradas desk-hub.mjs e preserva o resto igual ao original
    const [unRes] = uninstallHooks("claude", {
      homeDir: home,
      now: new Date(2026, 11, 3, 22, 51, 0),
    });
    assert.equal(unRes.ok, true);
    assert.equal(unRes.changed, true);
    const afterUninstall = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
    assert.deepEqual(afterUninstall, original);
  });

  it("instala agy com hook nomeado desk-hub e gemini com hooksConfig.enabled: true sem tocar em segredos", () => {
    const home = makeTempHome();
    const geminiDir = path.join(home, ".gemini");
    const agyDir = path.join(geminiDir, "config");
    fs.mkdirSync(agyDir, { recursive: true });

    const geminiSettingsPath = path.join(geminiDir, "settings.json");
    const existingSecrets = {
      oauthClientSecret: "segredo-super-sensivel-nao-tocar",
      selectedAuthType: "oauth-personal",
      hooksConfig: { customFlag: 123 },
    };
    fs.writeFileSync(
      geminiSettingsPath,
      JSON.stringify(existingSecrets, null, 2),
      "utf8",
    );

    // Formato real do agy: hooks nomeados no topo; eventos "flat" são listas
    // de handlers e os de ferramenta são grupos com matcher.
    const otherAgyHook = { "lint-checker": { PostToolUse: [{ matcher: "run_command", hooks: [{ command: "./lint.sh" }] }] } };
    fs.writeFileSync(path.join(agyDir, "hooks.json"), JSON.stringify(otherAgyHook), "utf8");
    const [agyRes] = installHooks("agy", { homeDir: home });
    assert.equal(agyRes.ok, true);
    assert.ok(agyRes.backupPath);
    const agyJson = JSON.parse(fs.readFileSync(agyRes.filePath, "utf8"));
    assert.deepEqual(agyJson["lint-checker"], otherAgyHook["lint-checker"]);
    assert.equal(agyJson.hooks, undefined);
    const mine = agyJson["desk-hub"];
    assert.deepEqual(Object.keys(mine).sort(), ["PostToolUse", "PreInvocation", "PreToolUse", "SessionEnd", "SessionStart", "Stop"]);
    for (const flat of ["SessionStart", "PreInvocation", "Stop", "SessionEnd"]) {
      assert.match(mine[flat][0].command, /^node ".*desk-hub\.mjs" hook agy$/);
      assert.equal(mine[flat][0].hooks, undefined);
    }
    assert.equal(mine.PreToolUse[0].matcher, "*");
    assert.match(mine.PreToolUse[0].hooks[0].command, /desk-hub\.mjs" hook agy$/);
    assert.equal(mine.PostToolUse[0].matcher, "*");
    assert.ok(!mine.Stop[0].command.includes("\\"), "caminho com barras normais");
    installHooks("agy", { homeDir: home });   // idempotente
    assert.deepEqual(JSON.parse(fs.readFileSync(agyRes.filePath, "utf8"))["desk-hub"], mine);
    const [agyUn] = uninstallHooks("agy", { homeDir: home });
    assert.equal(agyUn.changed, true);
    assert.deepEqual(JSON.parse(fs.readFileSync(agyRes.filePath, "utf8")), otherAgyHook);

    const [gemRes] = installHooks("gemini", { homeDir: home });
    assert.equal(gemRes.ok, true);
    const gemJson = JSON.parse(fs.readFileSync(gemRes.filePath, "utf8"));
    assert.equal(
      gemJson.oauthClientSecret,
      "segredo-super-sensivel-nao-tocar",
    );
    assert.equal(gemJson.selectedAuthType, "oauth-personal");
    assert.equal(gemJson.hooksConfig.enabled, true);
    assert.equal(gemJson.hooksConfig.customFlag, 123);
    assert.equal(gemJson.hooks.BeforeTool[0].matcher, "*");
    assert.equal(gemJson.hooks.AfterTool[0].matcher, "*");
  });

  it("não escreve nada e avisa quando o JSON existente é inválido", () => {
    const home = makeTempHome();
    const codexDir = path.join(home, ".codex");
    fs.mkdirSync(codexDir, { recursive: true });
    const hooksPath = path.join(codexDir, "hooks.json");
    const brokenContent = '{ "hooks": [ JSON quebrado ';
    fs.writeFileSync(hooksPath, brokenContent, "utf8");

    const [res] = installHooks("codex", { homeDir: home });
    assert.equal(res.ok, false);
    assert.match(res.error, /JSON inválido/);
    // Arquivo original permanece intacto byte a byte e sem backup espúrio
    assert.equal(fs.readFileSync(hooksPath, "utf8"), brokenContent);
    const filesInDir = fs.readdirSync(codexDir);
    assert.deepEqual(filesInDir, ["hooks.json"]);
  });

  it("gera plugin opencode funcional com caminho absoluto e `all` instala só nas pastas existentes", async () => {
    const home = makeTempHome();
    // Criamos apenas ~/.codex e ~/.config/opencode
    fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
    fs.mkdirSync(path.join(home, ".config", "opencode"), { recursive: true });
    // Cópia do formato antigo (pasta singular) deve ser removida na instalação
    const legacyPath = path.join(home, ".config", "opencode", "plugin", "desk-hub.js");
    fs.mkdirSync(path.dirname(legacyPath), { recursive: true });
    fs.writeFileSync(legacyPath, "// antigo: node desk-hub.mjs hook opencode\n");

    const results = installHooks("all", { homeDir: home });
    assert.deepEqual(
      results.map((r) => r.agent).sort(),
      ["codex", "opencode"],
    );
    assert.ok(!fs.existsSync(path.join(home, ".claude")));
    assert.ok(!fs.existsSync(path.join(home, ".gemini")));

    const pluginPath = path.join(
      home,
      ".config",
      "opencode",
      "plugins",
      "desk-hub.js",
    );
    assert.ok(fs.existsSync(pluginPath));
    assert.ok(!fs.existsSync(legacyPath));

    // Importa dinamicamente o plugin copiado fora de hub/ para provar que é auto-contido
    const mod = await import(pathToFileURL(pluginPath).href);
    assert.equal(mod.DESK_HUB_MJS, DEFAULT_DESK_HUB_MJS);
    assert.equal(mod.default.id, "desk-hub");
    assert.equal(typeof mod.default.setup, "function");

    const unResults = uninstallHooks("opencode", { homeDir: home });
    assert.equal(unResults[0].ok, true);
    assert.equal(unResults[0].changed, true);
    assert.ok(!fs.existsSync(pluginPath));
  });

  it("funciona via CLI `desk-hub.mjs install/uninstall all` usando variável de ambiente HOME", () => {
    const home = makeTempHome();
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });

    const inst = spawnSync(
      process.execPath,
      [DEFAULT_DESK_HUB_MJS, "install", "all"],
      {
        env: { ...process.env, HOME: home, USERPROFILE: home },
        encoding: "utf8",
        windowsHide: true,
      },
    );
    assert.equal(inst.status, 0);
    assert.ok(fs.existsSync(path.join(home, ".claude", "settings.json")));

    const uninst = spawnSync(
      process.execPath,
      [DEFAULT_DESK_HUB_MJS, "uninstall", "all"],
      {
        env: { ...process.env, HOME: home, USERPROFILE: home },
        encoding: "utf8",
        windowsHide: true,
      },
    );
    assert.equal(uninst.status, 0);
    const left = JSON.parse(
      fs.readFileSync(path.join(home, ".claude", "settings.json"), "utf8"),
    );
    assert.equal(left.hooks, undefined);
  });
});
