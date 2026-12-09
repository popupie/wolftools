import { lstat, mkdir, open, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { assetPath } from "./files.mjs";
import { inspectFile } from "./inspect.mjs";
import { resolveOutputEncoding } from "./encoding-choice.mjs";
import { inspectTextReaders } from "./text-readers.mjs";
import {
  createTextEncodingReport,
  restoreTextEncodingChoices,
  textReaderReport,
  writeTextEncodingReport,
} from "./text-encoding-report.mjs";
import {
  convertTextFiles,
  encodeTextLosslessly,
  hasUnicodeBom,
  resolveTextOptions,
} from "./text-encoding.mjs";

export function resolveGameTextOptions({
  textEncoding = "auto",
  textSource,
} = {}) {
  const automatic = textEncoding === "auto";
  const options = resolveTextOptions({
    textEncoding: automatic ? "utf8" : textEncoding,
    textSource,
  });
  return {
    ...options,
    textEncoding: automatic ? "auto" : options.textEncoding,
  };
}

async function engineDefaultHint(sourceDir, commonEventPath) {
  for (const filename of ["Game.exe", "GamePro.exe"]) {
    const path = join(sourceDir, filename);
    const details = await lstat(path).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!details?.isFile()) continue;
    const { editorVersion } = await inspectFile(path);
    const major = Number.parseInt(editorVersion, 10);
    if (major >= 3) return "utf8";
    if (major > 0) return "cp932";
  }
  if (!commonEventPath) return "preserve";
  const commonEvents = await open(commonEventPath, "r").catch((error) => {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
  });
  if (commonEvents) {
    try {
      const header = Buffer.alloc(10);
      const { bytesRead } = await commonEvents.read(
        header,
        0,
        header.length,
        0,
      );
      if (
        bytesRead === header.length &&
        header
          .subarray(0, 6)
          .equals(Buffer.from([0, 0x57, 0, 0, 0x4f, 0x4c])) &&
        header.subarray(7).equals(Buffer.from([0x46, 0x43, 0]))
      ) {
        if (header[6] === 0x55) return "utf8";
        if (header[6] === 0) return "cp932";
      }
    } finally {
      await commonEvents.close();
    }
  }
  return "preserve";
}

export async function convertGameTextAssets({
  sourceDir,
  assetRoot,
  outputDir,
  manifest,
  shared,
  textEncoding,
  textSource,
  chooseEncoding,
  save,
  saveReport,
  reportRoot = outputDir,
  resetChoices = false,
  locateFile,
  inspectionIssues = [],
}) {
  let options = resolveGameTextOptions({ textEncoding, textSource });
  const entries = manifest.files.filter((file) => /\.txt$/iu.test(file.path));
  if (!entries.length || options.textEncoding === "preserve") return;
  const filePath =
    locateFile ??
    ((entry) =>
      entry.exportPath
        ? assetPath(outputDir, entry.exportPath)
        : assetPath(assetRoot, entry.path));
  let report;
  if (options.textEncoding === "auto") {
    const common = manifest.files.find((entry) =>
      /(?:^|\/)CommonEvent\.dat$/iu.test(entry.path),
    );
    const hint = await engineDefaultHint(sourceDir, common && filePath(common));
    const scan = await inspectTextReaders({
      assetRoot,
      outputDir,
      manifest,
      locateFile: filePath,
    });
    scan.issues.push(...inspectionIssues);
    report = createTextEncodingReport({
      entries,
      scan,
      engineDefaultHint: hint,
    });
    if (!resetChoices) await restoreTextEncodingChoices(report, reportRoot);
    console.warn(
      `Inspected ${scan.scanned.length} event files; found ${scan.readers.length} text readers. ` +
        `${scan.issues.length} event files/settings could not be inspected. Report: ${textReaderReport}`,
    );
    options = { ...options, textEncoding: "utf8" };
  }
  const rowsByPath = new Map(report?.files.map((row) => [row.path, row]));
  const paths = new Map();
  let kept = 0;
  for (const entry of entries) {
    const row = rowsByPath.get(entry.path);
    if (row?.target === "preserve" || row?.selectedTarget === "preserve") {
      kept += 1;
      continue;
    }
    const path = filePath(entry);
    paths.set(path, entry);
  }
  const result = await convertTextFiles(
    [...paths.keys()],
    options,
    chooseEncoding,
    async (source, bytes) => {
      const entry = paths.get(source);
      const exported = entry.exportPath ?? entry.path;
      if (save) {
        await save(exported, bytes);
      } else {
        const destination = assetPath(outputDir, exported);
        await mkdir(dirname(destination), { recursive: true });
        await writeFile(destination, bytes);
      }
      manifest.bytes += bytes.length - entry.bytes;
      entry.bytes = bytes.length;
      if (shared) entry.exportPath = exported;
      delete entry.hasUnicodeBom;
      if (hasUnicodeBom(bytes)) entry.hasUnicodeBom = true;
    },
    report
      ? async (path, { text }) => {
          const entry = paths.get(path);
          const row = rowsByPath.get(entry.path);
          let target = row.target;
          if (target === "ask") {
            target =
              row.selectedTarget ??
              (await resolveOutputEncoding(
                {
                  path: entry.path,
                  reason: row.reason,
                  text,
                },
                chooseEncoding,
              ));
            row.selectedTarget = target;
          }
          if (target === "cp932") {
            try {
              encodeTextLosslessly(text, target);
            } catch {
              row.conversionIssue =
                "CP932 cannot represent every character; the file was kept.";
              console.warn(`${entry.path}: ${row.conversionIssue}`);
              return "preserve";
            }
          }
          return target;
        }
      : undefined,
  );
  if (report) {
    result.skipped += kept;
    result.encoding = "auto";
    result.report = textReaderReport;
    await writeTextEncodingReport(report, { outputDir, save, saveReport });
  }
  return result;
}
