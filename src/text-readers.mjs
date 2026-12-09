import { readFile } from "node:fs/promises";

import { assetPath } from "./files.mjs";
import { parseWolfEvents } from "./wolf-events.mjs";

const key = (value) => value.normalize("NFC").toLowerCase();
const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const interpolation = /\\(?:cself|self|s|v|sys|udb|cdb|sdb|db|n)\[[^\]]*\]/giu;

function pathPattern(value) {
  // Built-in string commands perform other operations (existence/size/etc.).
  if (value?.startsWith("<<")) return { builtin: true };
  if (typeof value !== "string") return {};
  value = value.replace(/^\.[/\\]/u, "");
  if (/\\[a-z]+\[/iu.test(value.replace(interpolation, "")))
    return { dynamic: true, value };
  const parts = value.split(interpolation);
  const dynamic = parts.length > 1;
  const normalized = parts.map((part) => part.replaceAll("\\", "/"));
  const joined = normalized.join("*").replace(/^\.\//u, "");
  if (
    /\/\.\/|\/\//u.test(joined) ||
    (dynamic && normalized.some((part) => /[\[\]]/u.test(part)))
  )
    return { dynamic: true, value };
  if (
    !/^data\//iu.test(joined) ||
    /[\0<>:"|?]/u.test(joined) ||
    joined.split("/").includes("..")
  )
    return { dynamic, outside: !dynamic, value };
  if (dynamic)
    return {
      dynamic,
      value,
      pattern: new RegExp(
        `^${normalized.map((part) => escape(key(part))).join(".*")}$`,
        "u",
      ),
    };
  return { path: joined, value };
}

function readerMode(args, encoding) {
  if (
    ![0x500, 0x501].includes(args[1]) ||
    (args[1] === 0x501 && args.length < 3)
  )
    return "unknown";
  if (encoding === "cp932") return args.length <= 3 ? "cp932" : "unknown";
  // WOLF 3: argument 2 is the source variable (0 for a literal path),
  // argument 3 is 0=detect, 1=UTF-8, 2=SJIS. Missing flags mean detect.
  if (args.length <= 3) return "detect";
  if (args.length === 4)
    return ["detect", "utf8", "cp932"][args[3]] ?? "unknown";
  return "unknown";
}

function streamReaders(stream, encoding, file) {
  const readers = [];
  const strings = new Map();
  let previousIndent = 0;
  for (const command of stream.commands) {
    const { code, args, line, indent } = command;
    // Follow only uninterrupted assignments within a block. Calls, branches,
    // waits and other commands can change variables or make assignments optional.
    if (indent !== previousIndent || ![0, 103, 122].includes(code))
      strings.clear();
    previousIndent = indent;
    if (code !== 122 || args.length < 2) continue;
    const [destination, flags, source] = args;
    const literal = command.strings[0];
    const value = flags & 1 ? strings.get(source) : literal;
    if ((flags & 0xf00) === 0x500) {
      const path = pathPattern(value);
      if (!path.builtin && !path.outside) {
        readers.push({
          file,
          event: stream.event,
          ...(stream.page ? { page: stream.page } : {}),
          line,
          encoding: readerMode(args, encoding),
          ...(path.path
            ? { path: path.path }
            : {
                expression: value ?? `string variable ${source ?? "unknown"}`,
              }),
          ...(!path.path ? { dynamic: true } : {}),
          ...(path.pattern ? { pattern: path.pattern } : {}),
        });
      }
    }
    // WOLF string assignment: 0=literal, 1=string variable. Avoid propagating
    // interpolation, indirect destinations, append operations or other flags.
    strings.delete(destination);
    if (
      [0, 1].includes(flags) &&
      typeof value === "string" &&
      !value.includes("\\") &&
      !value.startsWith("<<")
    )
      strings.set(destination, value);
    else strings.clear();
  }
  return readers;
}

export async function inspectTextReaders({
  assetRoot,
  outputDir,
  manifest,
  locateFile,
}) {
  const scan = { scanned: [], issues: [], readers: [] };
  const events = manifest.files.filter((entry) =>
    /(?:^|\/)CommonEvent\.dat$|\.mps$/iu.test(entry.path),
  );
  if (!events.some((entry) => /(?:^|\/)CommonEvent\.dat$/iu.test(entry.path)))
    scan.issues.push({
      reason: "CommonEvent.dat is missing; reader inspection is incomplete.",
    });
  for (const entry of events) {
    try {
      const path = locateFile
        ? locateFile(entry)
        : entry.exportPath
          ? assetPath(outputDir, entry.exportPath)
          : assetPath(assetRoot, entry.path);
      const parsed = parseWolfEvents(
        await readFile(path),
        /\.mps$/iu.test(entry.path) ? "map" : "common",
      );
      scan.scanned.push(entry.path);
      for (const stream of parsed.streams)
        scan.readers.push(
          ...streamReaders(stream, parsed.encoding, entry.path),
        );
    } catch (error) {
      scan.issues.push({ file: entry.path, reason: error.message });
    }
  }
  return scan;
}

export function textReaderDecision(scan, path) {
  const name = key(path);
  const direct = scan.readers.filter(
    (reader) => reader.path && key(reader.path) === name,
  );
  const possible = scan.readers.filter(
    (reader) =>
      reader.dynamic && (!reader.pattern || reader.pattern.test(name)),
  );
  const modes = new Set(
    [...direct, ...possible].map((reader) => reader.encoding),
  );
  const evidence = direct.map(({ pattern, ...reader }) => reader);
  let reason;
  if (scan.issues.length) reason = "Event inspection is incomplete.";
  else if (!direct.length)
    reason = possible.length
      ? "The filename depends on unresolved variables."
      : "No text-file reader was found for this file.";
  else if (modes.has("unknown"))
    reason = "A reader uses unsupported encoding flags.";
  else if (modes.has("utf8") && modes.has("cp932"))
    reason = "Readers require conflicting encodings.";
  else {
    const target = modes.has("cp932")
      ? "cp932"
      : modes.has("utf8")
        ? "utf8"
        : "preserve";
    return {
      target,
      reason:
        target === "preserve"
          ? "The detected readers select the encoding automatically."
          : "The detected readers require this encoding.",
      readers: evidence,
      possibleReaders: possible.length,
    };
  }
  return {
    target: "ask",
    reason,
    readers: evidence,
    possibleReaders: possible.length,
  };
}

export function serializableReaderScan(scan) {
  return {
    ...scan,
    readers: scan.readers.map(({ pattern, ...reader }) => reader),
  };
}
