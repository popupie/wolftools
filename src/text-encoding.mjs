import { readFile, writeFile } from "node:fs/promises";
import { extname } from "node:path";

import { encodeShiftJis, resolveNameEncoding } from "./archive/text.mjs";
import { resolveSourceEncoding } from "./encoding-choice.mjs";

const decoders = new Map([
  ["utf8", new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })],
  ["cp932", new TextDecoder("shift_jis", { fatal: true, ignoreBOM: true })],
  ["utf16le", new TextDecoder("utf-16le", { fatal: true, ignoreBOM: true })],
  ["utf16be", new TextDecoder("utf-16be", { fatal: true, ignoreBOM: true })],
]);
const byteOrderMarks = [
  { bytes: Buffer.from([0xef, 0xbb, 0xbf]), encoding: "utf8" },
  { bytes: Buffer.from([0xff, 0xfe]), encoding: "utf16le" },
  { bytes: Buffer.from([0xfe, 0xff]), encoding: "utf16be" },
];
const controlCharacters = /[\u0000-\u0008\u000e-\u001f\u007f-\u009f]/u;

export function hasUnicodeBom(bytes) {
  return byteOrderMarks.some(({ bytes: marker }) =>
    bytes.subarray(0, marker.length).equals(marker),
  );
}

export function resolveTextOptions({
  textEncoding = "preserve",
  textSource = "auto",
} = {}) {
  let target;
  try {
    target =
      textEncoding === "preserve"
        ? textEncoding
        : resolveNameEncoding(textEncoding);
  } catch {
    // Report the content option independently of the filename option.
  }
  if (!["preserve", "cp932", "utf8"].includes(target)) {
    throw new Error("Text encoding must be preserve, cp932, or utf8.");
  }

  let source;
  try {
    source = resolveNameEncoding(textSource);
  } catch {
    throw new Error("Text source encoding must be auto, cp932, or utf8.");
  }
  if (target === "preserve" && source !== "auto") {
    throw new Error("--text-source requires --text-encoding cp932 or utf8.");
  }
  return { textEncoding: target, textSource: source };
}

function decodeText(bytes, encoding) {
  try {
    const text = decoders.get(encoding).decode(bytes);
    if (!controlCharacters.test(text)) return text;
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
  }
}

export function encodeTextLosslessly(text, target) {
  if (!["utf8", "cp932"].includes(target))
    throw new Error("Text output encoding must be utf8 or cp932.");
  const bytes =
    target === "utf8" ? Buffer.from(text, "utf8") : encodeShiftJis(text);
  if (decodeText(bytes, target) !== text)
    throw new Error(`Characters do not round-trip through ${target}.`);
  return bytes;
}

function detectText(bytes, source) {
  const bom = byteOrderMarks.find(({ bytes: marker }) =>
    bytes.subarray(0, marker.length).equals(marker),
  );
  if (bom && (source === "auto" || source === bom.encoding)) {
    const text = decodeText(bytes.subarray(bom.bytes.length), bom.encoding);
    return { text, encoding: bom.encoding, reason: "invalid Unicode text" };
  }
  if (source !== "auto") {
    return {
      text: decodeText(bytes, source),
      encoding: source,
      reason: `invalid ${source} text`,
    };
  }

  const utf8 = decodeText(bytes, "utf8");
  const cp932 = decodeText(bytes, "cp932");
  if (utf8 !== undefined && cp932 !== undefined && utf8 !== cp932) {
    return { utf8, cp932, reason: "ambiguous between CP932 and UTF-8" };
  }
  if (utf8 !== undefined) return { text: utf8, encoding: "utf8" };
  if (cp932 !== undefined) return { text: cp932, encoding: "cp932" };
  return { reason: "binary or unsupported text encoding" };
}

export async function convertTextFiles(
  files,
  options,
  chooseEncoding,
  save = writeFile,
  targetForFile,
) {
  const { textEncoding, textSource } = resolveTextOptions(options);
  if (textEncoding === "preserve") return;
  const result = { encoding: textEncoding, converted: 0, skipped: 0 };
  for (const path of files) {
    if (extname(path).toLowerCase() !== ".txt") continue;
    const original = await readFile(path);
    let { text, encoding, reason, utf8, cp932 } = detectText(
      original,
      textSource,
    );
    if (utf8 !== undefined && cp932 !== undefined) {
      const selected = await resolveSourceEncoding(
        {
          path,
          target: targetForFile ? undefined : textEncoding,
          candidates: { utf8, cp932 },
        },
        chooseEncoding,
      );
      if (selected === "preserve") {
        result.skipped += 1;
        continue;
      }
      text = selected === "utf8" ? utf8 : cp932;
      encoding = selected;
    }
    if (text === undefined) {
      if (textSource !== "auto") {
        throw new Error(`Cannot convert ${path}: ${reason}.`);
      }
      console.warn(
        `Skipped text conversion for ${path}: ${reason}. Use --text-source cp932 or utf8 to specify the source encoding.`,
      );
      result.skipped += 1;
      continue;
    }
    const target = targetForFile
      ? await targetForFile(path, { text, encoding })
      : textEncoding;
    if (target === "preserve") {
      result.skipped += 1;
      continue;
    }
    if (!["utf8", "cp932"].includes(target))
      throw new Error("Invalid per-file text encoding.");
    if (encoding === target) continue;
    let converted;
    try {
      converted = encodeTextLosslessly(text, target);
    } catch (cause) {
      throw new Error(
        `Cannot convert ${path} to ${target} without losing characters.`,
        { cause },
      );
    }
    if (converted.equals(original)) continue;
    await save(path, converted);
    result.converted += 1;
  }
  return result;
}
