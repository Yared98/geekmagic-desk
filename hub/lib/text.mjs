// Texto para a tela do aparelho (fase 7): as fontes têm ASCII 0x20-0x7E,
// ° e · e as letras acentuadas do português e do espanhol (ACCENTS em
// tools/genfonts.py, Text::kAccents em src/data/text_core.h). O resto é trocado
// aqui, antes de sair do PC, para quem usa o comando ver o que vai aparecer.

export const DEVICE_ACCENTS =
  "ÀÁÂÃÄÇÈÉÊËÍÎÏÑÓÔÕÖÚÛÜàáâãäçèéêëíîïñóôõöúûüªº«»¡¿";

const EXTRA = new Set(["°", "·", ...DEVICE_ACCENTS]);

const PUNCT = new Map([
  ["–", "-"], ["—", "-"], ["‐", "-"], ["‑", "-"], ["−", "-"],
  ["‘", "'"], ["’", "'"], ["‚", "'"],
  ["“", '"'], ["”", '"'], ["„", '"'],
  ["…", "..."], ["•", "·"], ["→", "->"], ["←", "<-"], ["×", "x"],
  ["ß", "ss"], ["Æ", "AE"], ["æ", "ae"], ["Ø", "O"], ["ø", "o"],
  ["Þ", "TH"], ["þ", "th"], ["Ð", "D"], ["ð", "d"], ["Œ", "OE"], ["œ", "oe"],
  ["Ł", "L"], ["ł", "l"],
]);

const DROPPED_RE = /\p{Extended_Pictographic}|[︀-️​-‍⁠﻿]/u;

/** true quando o aparelho tem glifo para o caractere. */
export function deviceGlyphOk(ch) {
  const c = ch.codePointAt(0);
  return (c >= 0x20 && c <= 0x7e) || EXTRA.has(ch);
}

/**
 * Adapta um texto ao aparelho:
 * - mantém o que tem glifo (inclui á, ã, ç, ñ, ¿...);
 * - letra com acento sem glifo vira a letra base (å → a), pontuação
 *   tipográfica vira ASCII (— → -, … → ...), espaços viram " ";
 * - emoji e marcadores invisíveis somem; o resto vira `unknown` ("?");
 * - corta em `maxBytes` bytes UTF-8 sem partir caractere (o aparelho mede em
 *   bytes: uma letra acentuada conta 2).
 * Devolve { text, changed, unsupported, truncated }: `changed` quando algo foi
 * trocado ou removido, `unsupported` quando algo virou "?" ou sumiu.
 */
export function toDeviceText(raw, { maxBytes = Infinity, unknown = "?" } = {}) {
  const src = String(raw ?? "").normalize("NFC");
  let text = "";
  let bytes = 0;
  let changed = false;
  let unsupported = false;
  let truncated = false;
  for (const ch of src) {
    let rep;
    if (deviceGlyphOk(ch)) rep = ch;
    else if (PUNCT.has(ch)) rep = PUNCT.get(ch);
    else if (/\s/u.test(ch)) rep = " ";
    else if (DROPPED_RE.test(ch)) {
      rep = "";
      unsupported = true;
    } else {
      const base = ch.normalize("NFD").replace(/\p{M}/gu, "");
      if (base && [...base].every(deviceGlyphOk)) rep = base;
      else {
        rep = unknown;
        unsupported = true;
      }
    }
    if (rep !== ch) changed = true;
    const n = Buffer.byteLength(rep, "utf8");
    if (bytes + n > maxBytes) {
      truncated = true;
      break;
    }
    text += rep;
    bytes += n;
  }
  return { text, changed, unsupported, truncated };
}

/** Tamanho em bytes UTF-8 (o que o aparelho conta). */
export function utf8Bytes(s) {
  return Buffer.byteLength(String(s ?? ""), "utf8");
}
