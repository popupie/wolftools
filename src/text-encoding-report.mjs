import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { serializableReaderScan, textReaderDecision } from "./text-readers.mjs";

export const textReaderReport = "text-encoding-report.json";

export function createTextEncodingReport({ entries, scan, engineDefaultHint }) {
  const key = (path) => path.normalize("NFC").toLowerCase();
  const names = new Map();
  for (const { path } of entries)
    names.set(key(path), (names.get(key(path)) ?? 0) + 1);
  const files = entries.map(({ path }) => ({
    path,
    ...textReaderDecision(scan, path),
    ...(names.get(key(path)) > 1
      ? { target: "ask", reason: "Multiple asset paths match this filename." }
      : {}),
  }));
  return {
    version: 1,
    mode: "auto",
    ...(engineDefaultHint && engineDefaultHint !== "preserve"
      ? { engineDefaultHint }
      : {}),
    scan: serializableReaderScan(scan),
    files,
  };
}

async function readReportBytes(directory) {
  return readFile(join(directory, textReaderReport), "utf8").catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
}

export async function restoreTextEncodingChoices(report, directory) {
  const bytes = await readReportBytes(directory);
  let previous;
  try {
    previous = bytes ? JSON.parse(bytes) : undefined;
  } catch {
    return;
  }
  if (
    previous?.version !== report.version ||
    !Array.isArray(previous.files) ||
    JSON.stringify(previous.scan) !== JSON.stringify(report.scan)
  )
    return;
  const prior = new Map(
    previous.files
      .filter((row) => typeof row?.path === "string")
      .map((row) => [row.path, row]),
  );
  for (const row of report.files) {
    const before = prior.get(row.path);
    if (
      row.target === "ask" &&
      before?.reason === row.reason &&
      ["utf8", "cp932", "preserve"].includes(before.selectedTarget)
    )
      row.selectedTarget = before.selectedTarget;
  }
}

export async function writeTextEncodingReport(
  report,
  { outputDir, save, saveReport },
) {
  const bytes = `${JSON.stringify(report, null, 2)}\n`;
  if (saveReport) await saveReport(bytes);
  else if (bytes !== (await readReportBytes(outputDir))) {
    if (save) await save(textReaderReport, bytes);
    else await writeFile(join(outputDir, textReaderReport), bytes);
  }
}
