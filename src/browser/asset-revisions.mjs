import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, stat, writeFile } from "node:fs/promises";

import { assetPath, createAssetPathResolver } from "../files.mjs";
import { BROWSER_AUDIO_EXTENSIONS, browserAudioMetadata } from "../audio.mjs";
import { browserFontAssetPath, FONT_FILE } from "./fonts.mjs";

export async function repairExportAssetPaths(root, outputDir, pending) {
  const manifestPath = "asset_manifest.json";
  const previous =
    pending.get(manifestPath) ??
    (await readFile(assetPath(outputDir, manifestPath), "utf8"));
  let manifest;
  try {
    manifest = JSON.parse(previous);
  } catch {
    throw new Error(`Invalid JSON: ${assetPath(outputDir, manifestPath)}`);
  }
  if (!Array.isArray(manifest.files))
    throw new Error("The asset manifest has no files array.");
  const resolveGame = createAssetPathResolver(root);
  const resolveExport =
    root === outputDir ? resolveGame : createAssetPathResolver(outputDir);
  const renamed = new Map();
  let changed = false;
  for (const file of manifest.files) {
    const field = file.exportPath ? "exportPath" : "path";
    const path = file[field];
    const stored = await (file.exportPath ? resolveExport : resolveGame)(path);
    if (stored === path) continue;
    file[field] = stored;
    if (field === "path") renamed.set(path, stored);
    changed = true;
  }
  if (changed) {
    if (Array.isArray(manifest.preload))
      manifest.preload = manifest.preload.map(
        (path) => renamed.get(path) ?? path,
      );
    pending.set(manifestPath, `${JSON.stringify(manifest)}\n`);
  }
}

export async function reviseAssetManifest(
  root,
  outputDir,
  manifest,
  pending = new Map(),
  { refreshAudio = false, skipMissingFonts = false } = {},
) {
  let total = 0;
  const missingFonts = new Set();
  for (const file of manifest.files) {
    let path = file.exportPath ?? file.path;
    let update = pending.get(path);
    let source =
      update?.sourcePath ?? assetPath(file.exportPath ? outputDir : root, path);
    if (update === undefined && FONT_FILE.test(file.path)) {
      const exists = await stat(source).catch((error) => {
        if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
      });
      if (!exists) {
        const replacement = await browserFontAssetPath(
          outputDir,
          file,
          pending,
        );
        if (replacement) {
          file.exportPath = path = replacement;
          update = pending.get(path);
          source = update?.sourcePath ?? assetPath(outputDir, path);
        } else if (
          skipMissingFonts &&
          !/^(?:DefaultFont|DefaultSubFont)\.ttf$/iu.test(file.path)
        ) {
          missingFonts.add(file.path);
          continue;
        }
      }
    }
    const hash = createHash("sha256");
    let size = 0;
    let prefix = Buffer.alloc(0);
    if (Buffer.isBuffer(update) || typeof update === "string") {
      const bytes = Buffer.from(update);
      size = bytes.length;
      prefix = bytes.subarray(0, 3);
      hash.update(bytes);
    } else {
      for await (const bytes of createReadStream(source)) {
        if (prefix.length < 3)
          prefix = Buffer.concat([
            prefix,
            bytes.subarray(0, 3 - prefix.length),
          ]);
        hash.update(bytes);
        size += bytes.length;
      }
    }
    const revision = hash.digest("hex");
    if (
      refreshAudio &&
      revision !== file.sha256 &&
      BROWSER_AUDIO_EXTENSIONS.test(file.path)
    ) {
      try {
        file.audio = await browserAudioMetadata(source);
      } catch (error) {
        delete file.audio;
        console.warn(
          `${error.message} This file will use the existing asset loader if requested.`,
        );
      }
    }
    const hasBom =
      prefix.length >= 2 &&
      ((prefix[0] === 0xff && prefix[1] === 0xfe) ||
        (prefix[0] === 0xfe && prefix[1] === 0xff) ||
        (prefix[0] === 0xef && prefix[1] === 0xbb && prefix[2] === 0xbf));
    if (hasBom) file.hasUnicodeBom = true;
    else delete file.hasUnicodeBom;
    file.bytes = size;
    file.sha256 = revision;
    total += size;
  }
  if (missingFonts.size) {
    manifest.files = manifest.files.filter(
      (file) => !missingFonts.has(file.path),
    );
    if (Array.isArray(manifest.preload))
      manifest.preload = manifest.preload.filter(
        (path) => !missingFonts.has(path),
      );
  }
  manifest.bytes = total;
  return manifest;
}

export async function reviseExportAssets(root, outputDir, pending, options) {
  const path = "asset_manifest.json";
  const previous =
    pending?.get(path) ?? (await readFile(assetPath(outputDir, path), "utf8"));
  const manifest = JSON.parse(previous);
  if (!Array.isArray(manifest.files))
    throw new Error("The asset manifest has no files array.");
  await reviseAssetManifest(root, outputDir, manifest, pending, options);
  const next = `${JSON.stringify(manifest)}\n`;
  if (next !== previous) {
    if (pending) pending.set(path, next);
    else await writeFile(assetPath(outputDir, path), next);
  }
  return manifest;
}
