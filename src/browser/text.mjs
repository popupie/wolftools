import { stat } from "node:fs/promises";
import { join, relative, sep } from "node:path";

import { listFiles } from "../files.mjs";
import { packDx8NoKeyArchive } from "../archive/dx8.mjs";
import { unpackWolf } from "../unpack.mjs";
import {
  convertGameTextAssets,
  resolveGameTextOptions,
} from "../game-text.mjs";

export {
  convertGameTextAssets as convertWebTextAssets,
  resolveGameTextOptions as resolveWebTextOptions,
} from "../game-text.mjs";

export async function convertWebArchiveText({
  archivePath,
  sourceDir,
  workDir,
  chooseEncoding,
  saveReport,
  reportRoot,
  resetChoices,
  ...textOptions
}) {
  const options = resolveGameTextOptions(textOptions);
  if (options.textEncoding === "preserve") return {};
  const dataDir = join(workDir, "Data");
  let unpacked;
  try {
    unpacked = await unpackWolf({
      sourcePath: archivePath,
      outputDir: dataDir,
      chooseEncoding,
      textEncoding: "preserve",
    });
  } catch (error) {
    if (options.textEncoding !== "auto") throw error;
    console.warn(
      `Could not inspect archived text in ${archivePath}: ${error.message}`,
    );
    return {};
  }
  if (unpacked.skippedArchives?.length) return { cancelled: true };
  const files = [];
  for (const path of await listFiles(dataDir)) {
    const inside = relative(dataDir, path).split(sep).join("/");
    files.push({ path: `Data/${inside}`, bytes: (await stat(path)).size });
  }
  const manifest = {
    files,
    bytes: files.reduce((sum, file) => sum + file.bytes, 0),
  };
  const textConversion = await convertGameTextAssets({
    sourceDir,
    assetRoot: workDir,
    outputDir: workDir,
    manifest,
    shared: false,
    ...options,
    chooseEncoding,
    saveReport,
    reportRoot,
    resetChoices,
  });
  let convertedArchive;
  if (textConversion?.converted) {
    convertedArchive = join(workDir, "Data.wolf");
    await packDx8NoKeyArchive(dataDir, convertedArchive, { encoding: "utf8" });
  }
  return { textConversion, convertedArchive };
}
