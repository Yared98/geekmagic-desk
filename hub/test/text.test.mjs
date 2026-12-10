import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { DEVICE_ACCENTS, deviceGlyphOk, toDeviceText, utf8Bytes } from "../lib/text.mjs";
import { deviceLabel } from "../lib/routine-cmd.mjs";
import { toDeviceTitle } from "../lib/apps/ics.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

describe("Texto para a tela (hub/lib/text.mjs, fase 7)", () => {
  it("o conjunto de acentos é o mesmo das fontes e do firmware", () => {
    const gen = fs.readFileSync(path.join(root, "tools", "genfonts.py"), "utf8");
    const m = /ACCENTS = \[ord\(c\) for c in\s*"([^"]+)"\]/.exec(gen);
    assert.ok(m, "ACCENTS não encontrado em tools/genfonts.py");
    assert.equal(m[1], DEVICE_ACCENTS);
    assert.equal([...DEVICE_ACCENTS].length, 48);
    for (const ch of DEVICE_ACCENTS) assert.ok(deviceGlyphOk(ch), ch);
    assert.ok(deviceGlyphOk("°") && deviceGlyphOk("·") && deviceGlyphOk("~"));
    assert.ok(!deviceGlyphOk("å") && !deviceGlyphOk("\u007f") && !deviceGlyphOk("€"));
  });

  it("mantém acentos, troca o que tem equivalente e marca o que não aparece", () => {
    assert.deepEqual(toDeviceText("Reunião às 15h ¿mañana?"), {
      text: "Reunião às 15h ¿mañana?", changed: false, unsupported: false, truncated: false,
    });
    const r = toDeviceText("Ålø — “ok”… straße");
    assert.equal(r.text, 'Alo - "ok"... strasse');
    assert.equal(r.changed, true);
    assert.equal(r.unsupported, false);
    // letra + acento combinante vira o caractere composto (NFC)
    assert.equal(toDeviceText("é").text, "é");
    // emoji some, CJK vira "?" (ou some com unknown: "")
    assert.equal(toDeviceText("deploy 🚀 ok").text, "deploy  ok");
    assert.equal(toDeviceText("a中b").text, "a?b");
    assert.equal(toDeviceText("a中b", { unknown: "" }).text, "ab");
    assert.equal(toDeviceText("a中b").unsupported, true);
    assert.equal(toDeviceText("a\tb\nc").text, "a b c");
  });

  it("corta em bytes UTF-8 sem partir caractere", () => {
    const r = toDeviceText("abcdé", { maxBytes: 5 });
    assert.equal(r.text, "abcd");
    assert.equal(r.truncated, true);
    assert.equal(toDeviceText("abcé", { maxBytes: 5 }).text, "abcé");
    assert.equal(utf8Bytes("ação"), 6);
  });

  it("rótulos (15 bytes) e títulos da agenda (28 caracteres, 40 bytes)", () => {
    assert.equal(deviceLabel("  Revisão  "), "Revisão");
    assert.equal(deviceLabel("Apresentação final"), "Apresentação"); // 14 B + " " cabe, "f" não
    assert.ok(utf8Bytes(deviceLabel("çççççççççç")) <= 15);
    assert.equal(toDeviceTitle("  Café   com 🎉 o time  "), "Café com o time");
    const t = toDeviceTitle("ãããããããããããããããããããããããããããããã");
    assert.ok(utf8Bytes(t) <= 40);
    assert.equal(t, "ã".repeat(20));
    assert.equal([...toDeviceTitle("a".repeat(40))].length, 28);
  });
});
