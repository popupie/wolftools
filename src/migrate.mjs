import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  rmdir,
  writeFile,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

import { BROWSER_AUDIO_EXTENSIONS, browserAudioMetadata } from "./audio.mjs";
import {
  findCheckedAssets,
  writeBrowserBootArchive,
} from "./browser/file-checks.mjs";
import {
  browserFontEncodingUpdates,
  browserFontUpdates,
  FONT_FILE,
  unpackBrowserFonts,
} from "./browser/fonts.mjs";
import { assetPath, requireDirectory, requireFile } from "./files.mjs";
import {
  convertWebArchiveText,
  convertWebTextAssets,
  resolveWebTextOptions,
} from "./browser/text.mjs";
import {
  repairExportAssetPaths,
  reviseExportAssets,
} from "./browser/asset-revisions.mjs";
import { requestedFontUpdates } from "./browser/font-downloads.mjs";
import {
  LEGACY_BROWSER_WODITOR_VERSION,
  WEB_EXPORT_VERSION,
  assetHasUnicodeBom,
  indexWithCanvasFit,
  indexWithLazyAssetLoader,
  lazyAssetLoaderSource,
  loadRuntimeZip,
  resolveRuntimeVersion,
  runtimeFile,
} from "./web.mjs";

async function details(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

async function readJson(path) {
  const text = await readFile(path, "utf8");
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Invalid JSON: ${path}`);
  }
}

function versionParts(version) {
  if (version === 0) return [0, 0];
  const match =
    typeof version === "string" &&
    /^([1-9]\d{3})\.(\d{2})\.(\d{2})(?:\.([1-9]\d*))?$/u.exec(version);
  if (match) {
    const [, year, month, day, suffix] = match;
    const date = new Date(`${year}-${month}-${day}T00:00:00Z`);
    const revision = suffix === undefined ? 0 : Number(suffix);
    if (
      date.getUTCFullYear() === Number(year) &&
      date.getUTCMonth() + 1 === Number(month) &&
      date.getUTCDate() === Number(day) &&
      Number.isSafeInteger(revision)
    ) {
      return [Number(`${year}${month}${day}`), revision];
    }
  }
  throw new Error(`Invalid web export version: ${JSON.stringify(version)}`);
}

export function compareExportVersions(left, right) {
  const [leftDate, leftRevision] = versionParts(left);
  const [rightDate, rightRevision] = versionParts(right);
  return (
    Math.sign(leftDate - rightDate) || Math.sign(leftRevision - rightRevision)
  );
}

function usesSharedAssets(metadata) {
  return (
    metadata.layout === "combined" ||
    metadata.data.shared === true ||
    metadata.data.assetBase === "../"
  );
}

async function deferredAudioUpdates(outputDir, metadata) {
  await requireFile(join(outputDir, "settings.js"));
  await requireFile(join(outputDir, "index.html"));
  await requireFile(join(outputDir, "woditor.js"));
  await requireFile(join(outputDir, "woditor.wasm"));
  await requireFile(join(outputDir, "Data.wolf"));
  const updates = new Map();
  if (metadata.data?.delivery === "archive") return updates;
  if (metadata.data?.delivery !== "files")
    throw new Error("Unsupported web export asset layout.");
  if (
    metadata.data.manifest !== "asset_manifest.json" ||
    metadata.data.root !== "Data"
  ) {
    throw new Error("Unsupported web export manifest or Data folder location.");
  }
  const shared = usesSharedAssets(metadata);
  if (
    metadata.data.assetBase !== undefined &&
    metadata.data.assetBase !== "../"
  ) {
    throw new Error("Unsupported web export asset base.");
  }
  const gameRoot = shared ? dirname(outputDir) : outputDir;
  await requireDirectory(join(gameRoot, "Data"));
  const manifest = await readJson(join(outputDir, "asset_manifest.json"));
  if (!Array.isArray(manifest?.files))
    throw new Error("The asset manifest has no files array.");
  const files = [];
  for (const file of manifest.files) {
    const path = assetPath(gameRoot, file?.path);
    if (!BROWSER_AUDIO_EXTENSIONS.test(file.path)) {
      files.push(file);
      continue;
    }
    const entry = { ...file };
    delete entry.audio;
    let audio;
    try {
      audio = await browserAudioMetadata(path);
    } catch (error) {
      console.warn(
        `${error.message} This file will use the existing asset loader if requested.`,
      );
    }
    files.push({ ...entry, ...(audio ? { audio } : {}) });
  }
  updates.set(
    "asset_manifest.json",
    `${JSON.stringify({ ...manifest, files })}\n`,
  );
  updates.set(
    "lib/lazy_assets.js",
    lazyAssetLoaderSource({ sharedAssets: shared }),
  );
  const index = await readFile(join(outputDir, "index.html"), "utf8");
  updates.set("index.html", indexWithLazyAssetLoader(index));
  return updates;
}

async function canvasFitUpdates(outputDir, _metadata, pending) {
  const index =
    pending.get("index.html") ??
    (await readFile(join(outputDir, "index.html"), "utf8"));
  const fittedIndex = indexWithCanvasFit(index);
  return fittedIndex === index
    ? new Map()
    : new Map([["index.html", fittedIndex]]);
}

async function bootArchiveUpdates(outputDir, metadata, pending, { workDir }) {
  const updates = new Map();
  if (metadata.data?.delivery !== "files") return updates;

  const root = usesSharedAssets(metadata) ? dirname(outputDir) : outputDir;
  const manifest = pending.has("asset_manifest.json")
    ? JSON.parse(pending.get("asset_manifest.json"))
    : await readJson(join(outputDir, "asset_manifest.json"));
  if (!Array.isArray(manifest?.files))
    throw new Error("The asset manifest has no files array.");
  const assets = await findCheckedAssets(join(root, "Data"), manifest.files, {
    exportRoot: outputDir,
    updates: pending,
  });
  if (!assets.length) return updates;

  const previousArchive =
    pending.get("Data.wolf")?.sourcePath ?? join(outputDir, "Data.wolf");
  const existing = await details(previousArchive);
  if (!existing?.isFile())
    throw new Error("The browser startup archive must be a regular file.");
  const archivePath = join(
    workDir,
    pending.has("Data.wolf") ? "text-Data.wolf" : "Data.wolf",
  );
  if (await writeBrowserBootArchive(archivePath, { assets, previousArchive })) {
    updates.set("Data.wolf", { sourcePath: archivePath });
  }
  return updates;
}

async function textEncodingUpdates(outputDir, metadata, pending, context) {
  context.textEncodingChecked = true;
  const updates = new Map();
  const savedMode =
    metadata.data?.textEncodingMode ??
    (metadata.data?.textEncoding === "preserve" ? "preserve" : "auto");
  const options = {
    ...context.textOptions,
    textEncoding:
      context.textOptions.textEncoding === "auto" &&
      !context.textOptions.redetect
        ? savedMode
        : context.textOptions.textEncoding,
  };
  if (metadata.data?.delivery === "archive") {
    const converted = await convertWebArchiveText({
      archivePath:
        pending.get("Data.wolf")?.sourcePath ?? join(outputDir, "Data.wolf"),
      sourceDir: outputDir,
      workDir: join(context.workDir, "text-archive"),
      chooseEncoding: context.chooseEncoding,
      ...options,
      reportRoot: outputDir,
      resetChoices: context.textOptions.redetect,
      saveReport: async (bytes) => {
        const previous = await readFile(
          join(outputDir, "text-encoding-report.json"),
          "utf8",
        ).catch((error) => {
          if (error.code !== "ENOENT") throw error;
        });
        if (bytes !== previous) updates.set("text-encoding-report.json", bytes);
      },
    });
    context.textConversion = converted.textConversion;
    if (converted.textConversion)
      metadata.data.textEncoding = converted.textConversion.encoding;
    if (options.textEncoding === "preserve")
      metadata.data.textEncoding = "preserve";
    if (converted.textConversion || options.textEncoding === "preserve")
      metadata.data.textEncodingMode = options.textEncoding;
    if (converted.convertedArchive)
      updates.set("Data.wolf", { sourcePath: converted.convertedArchive });
    return updates;
  }
  if (metadata.data?.delivery !== "files") return updates;
  const manifestPath = "asset_manifest.json";
  const manifest = pending.has(manifestPath)
    ? JSON.parse(pending.get(manifestPath))
    : await readJson(join(outputDir, manifestPath));
  if (!Array.isArray(manifest?.files))
    throw new Error("The asset manifest has no files array.");
  const shared = usesSharedAssets(metadata);
  const root = shared ? dirname(outputDir) : outputDir;
  const conversion = await convertWebTextAssets({
    sourceDir: root,
    assetRoot: root,
    outputDir,
    manifest,
    shared,
    ...options,
    resetChoices: context.textOptions.redetect,
    chooseEncoding: context.chooseEncoding,
    save: async (path, bytes) => {
      updates.set(path, bytes);
    },
  });
  context.textConversion = conversion;
  if (conversion) metadata.data.textEncoding = conversion.encoding;
  if (options.textEncoding === "preserve")
    metadata.data.textEncoding = "preserve";
  if (conversion || options.textEncoding === "preserve")
    metadata.data.textEncodingMode = options.textEncoding;
  if (conversion?.converted) {
    metadata.data.bytes = manifest.bytes;
    updates.set(manifestPath, `${JSON.stringify(manifest)}\n`);
    const combined = new Map([...pending, ...updates]);
    for (const [path, content] of await bootArchiveUpdates(
      outputDir,
      metadata,
      combined,
      context,
    ))
      updates.set(path, content);
  }
  if (context.refreshTextLoader || conversion?.converted) {
    const index =
      pending.get("index.html") ??
      (await readFile(join(outputDir, "index.html"), "utf8"));
    updateAssetLoader(updates, index, metadata, context.runtimeVersion);
  }
  return updates;
}

async function binaryAssetUpdates(outputDir, metadata, pending) {
  const updates = new Map();
  if (metadata.data?.delivery !== "files") return updates;

  const manifestPath = "asset_manifest.json";
  const manifest = pending.has(manifestPath)
    ? JSON.parse(pending.get(manifestPath))
    : await readJson(join(outputDir, manifestPath));
  if (!Array.isArray(manifest?.files))
    throw new Error("The asset manifest has no files array.");
  const gameRoot = usesSharedAssets(metadata) ? dirname(outputDir) : outputDir;
  for (const entry of manifest.files) {
    const path = assetPath(gameRoot, entry?.path);
    const hasBom = await assetHasUnicodeBom(path).catch((error) => {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
      return false;
    });
    if (hasBom) entry.hasUnicodeBom = true;
  }
  updates.set(manifestPath, `${JSON.stringify(manifest)}\n`);
  return updates;
}

async function lazyDirectoryUpdates(
  outputDir,
  metadata,
  pending,
  { runtimeVersion },
) {
  const updates = new Map();
  if (metadata.data?.delivery !== "files") return updates;

  const index =
    pending.get("index.html") ??
    (await readFile(join(outputDir, "index.html"), "utf8"));
  updateAssetLoader(updates, index, metadata, runtimeVersion);
  return updates;
}

function updateAssetLoader(updates, index, metadata, runtimeVersion) {
  updates.set("index.html", indexWithLazyAssetLoader(index));
  updates.set(
    "lib/lazy_assets.js",
    lazyAssetLoaderSource({
      sharedAssets: usesSharedAssets(metadata),
      runtimeVersion,
    }),
  );
}

async function fontRegistrationUpdates(outputDir, metadata, pending) {
  if (metadata.data?.delivery !== "files")
    return browserFontUpdates(outputDir, outputDir, [], pending);

  const gameRoot = usesSharedAssets(metadata) ? dirname(outputDir) : outputDir;
  const manifestPath = "asset_manifest.json";
  const manifest = pending.has(manifestPath)
    ? JSON.parse(pending.get(manifestPath))
    : await readJson(join(outputDir, manifestPath));
  if (!Array.isArray(manifest?.files))
    throw new Error("The asset manifest has no files array.");
  const looseFonts = manifest.files
    .map((entry) => entry?.path)
    .filter(
      (path) =>
        typeof path === "string" &&
        path.startsWith("Data/") &&
        FONT_FILE.test(path),
    )
    .map((path) => assetPath(gameRoot, path));
  return browserFontUpdates(outputDir, gameRoot, looseFonts, pending);
}

async function bundledFontRegistrationUpdates(
  outputDir,
  metadata,
  pending,
  { workDir },
) {
  if (metadata.data?.delivery !== "archive")
    return fontRegistrationUpdates(outputDir, metadata, pending);

  const fonts = await unpackBrowserFonts(
    join(outputDir, "Data.wolf"),
    join(workDir, "fonts"),
  );
  return browserFontUpdates(outputDir, outputDir, fonts, pending);
}

async function fontEncodingUpdates(outputDir, _metadata, pending) {
  return browserFontEncodingUpdates(outputDir, pending);
}

async function updateRuntime(updates, zip, metadata, runtimeVersion) {
  const legacy = runtimeVersion === LEGACY_BROWSER_WODITOR_VERSION;
  const wasLegacy =
    metadata.runtime === `Browser Woditor ${LEGACY_BROWSER_WODITOR_VERSION}`;
  const paths = ["lib/system.js", "woditor.js", "woditor.wasm"];
  if (legacy || wasLegacy) {
    paths.push("lib/keydispatch.js");
    if (!legacy) paths.push("img/bwoditor.svg", "lib/jszip.min.js");

    const template = await runtimeFile(zip, "index.html", runtimeVersion);
    const index = indexWithCanvasFit(template.toString("utf8"));
    if (metadata.data?.delivery === "files") {
      updateAssetLoader(updates, index, metadata, runtimeVersion);
    } else {
      updates.set("index.html", index);
    }
  }
  for (const path of paths) {
    updates.set(path, await runtimeFile(zip, path, runtimeVersion));
  }
}

// Release versions stay fixed until a new migration is introduced. Additional
// releases on the same date use .1, .2, etc..
const migrations = [
  { version: "2026.11.04", prepare: deferredAudioUpdates },
  { version: "2026.11.17", prepare: canvasFitUpdates },
  { version: "2026.11.17.4", prepare: bootArchiveUpdates },
  { version: "2026.11.18", prepare: binaryAssetUpdates },
  { version: "2026.11.18.1", prepare: lazyDirectoryUpdates },
  { version: "2026.11.18.2", prepare: fontRegistrationUpdates },
  { version: "2026.11.19", prepare: bundledFontRegistrationUpdates },
  { version: "2026.11.19.1", prepare: lazyDirectoryUpdates },
  { version: "2026.11.19.2", prepare: fontEncodingUpdates },
  { version: "2026.12.09", prepare: textEncodingUpdates },
  { version: "2026.12.09.1", prepare: lazyDirectoryUpdates },
  { version: "2026.12.10", prepare: lazyDirectoryUpdates },
  { version: "2026.12.10.1", prepare: lazyDirectoryUpdates },
  { version: "2026.12.10.2", prepare: lazyDirectoryUpdates },
];

async function applyUpdates(outputDir, updates) {
  const originals = new Map();
  for (const path of updates.keys()) {
    for (let parent = dirname(path); parent !== "."; parent = dirname(parent)) {
      const info = await details(join(outputDir, parent));
      if (info && (!info.isDirectory() || info.isSymbolicLink())) {
        throw new Error(
          `Migration target parent must be a regular directory: ${parent}`,
        );
      }
    }
    const target = join(outputDir, path);
    const info = await details(target);
    if (info && (!info.isFile() || info.isSymbolicLink())) {
      throw new Error(`Migration target must be a regular file: ${target}`);
    }
    originals.set(path, info);
  }
  const staging = await mkdtemp(
    join(dirname(outputDir), ".wolftools-migration-"),
  );
  const written = [];
  let keepBackup = false;
  try {
    for (const [path, content] of updates) {
      const next = join(staging, "next", path);
      await mkdir(dirname(next), { recursive: true });
      const original = originals.get(path);
      if (content.sourcePath) {
        await copyFile(content.sourcePath, next);
        if (original) await chmod(next, original.mode);
      } else {
        await writeFile(next, content, { mode: original?.mode });
      }
      if (original) {
        const backup = join(staging, "before", path);
        await mkdir(dirname(backup), { recursive: true });
        await copyFile(join(outputDir, path), backup);
      }
    }
    for (const path of updates.keys()) {
      await mkdir(dirname(join(outputDir, path)), { recursive: true });
      await rename(join(staging, "next", path), join(outputDir, path));
      written.push(path);
    }
  } catch (error) {
    const failures = [];
    for (const path of written.reverse()) {
      try {
        if (originals.get(path))
          await rename(join(staging, "before", path), join(outputDir, path));
        else await rm(join(outputDir, path));
      } catch (failure) {
        failures.push(failure);
      }
    }
    if (failures.length) {
      keepBackup = true;
      throw new AggregateError(
        [error, ...failures],
        `Migration failed; recovery files are in ${staging}`,
      );
    }
    throw error;
  } finally {
    if (!keepBackup) await rm(staging, { recursive: true, force: true });
  }
}

export async function migrateWebExport({
  exportDir,
  runtimeVersion,
  runtimeZipPath,
  chooseEncoding,
  textEncoding,
  textSource,
}) {
  const textOptions = resolveWebTextOptions({ textEncoding, textSource });
  const root = await requireDirectory(
    exportDir,
    "Existing web export or combined game folder",
  );
  const outputDir = (await details(join(root, "browser-game.json")))
    ? root
    : join(root, "web");
  await requireFile(
    join(outputDir, "browser-game.json"),
    "Web export browser-game.json",
  );
  const lock = join(outputDir, ".wolftools-migration-lock");
  try {
    await mkdir(lock);
  } catch (error) {
    if (error.code === "EEXIST")
      throw new Error(
        `A migration is already running or left a lock at ${lock}.`,
      );
    throw error;
  }
  try {
    return await migrateExportFiles(
      outputDir,
      runtimeVersion,
      runtimeZipPath,
      lock,
      chooseEncoding,
      { ...textOptions, redetect: textEncoding === "auto" },
    );
  } finally {
    await rm(join(lock, "Data.wolf"), { force: true });
    await rm(join(lock, "fonts"), { recursive: true, force: true });
    await rm(join(lock, "text-Data.wolf"), { force: true });
    await rm(join(lock, "text-archive"), { recursive: true, force: true });
    await rmdir(lock);
  }
}

async function migrateExportFiles(
  outputDir,
  requestedVersion,
  runtimeZipPath,
  workDir,
  chooseEncoding,
  textOptions,
) {
  const metadata = await readJson(join(outputDir, "browser-game.json"));
  const originalMetadata = JSON.stringify(metadata);
  if (metadata?.engine !== "wolf-rpg")
    throw new Error("This is not a wolftools WOLF web export.");
  const previousVersion = Object.hasOwn(metadata, "exportVersion")
    ? metadata.exportVersion
    : 0;
  const comparison = compareExportVersions(previousVersion, WEB_EXPORT_VERSION);
  if (comparison > 0) {
    throw new Error(
      `Export version ${previousVersion} is newer than this tool supports (${WEB_EXPORT_VERSION}).`,
    );
  }
  const runtimePin =
    requestedVersion === "default"
      ? undefined
      : (requestedVersion ?? metadata.runtimePin);
  const runtimeVersion = resolveRuntimeVersion(runtimePin);
  const runtime = `Browser Woditor ${runtimeVersion}`;
  const legacy = runtimeVersion === LEGACY_BROWSER_WODITOR_VERSION;
  const runtimeChanged =
    metadata.runtime !== runtime ||
    (legacy && compareExportVersions(previousVersion, "2026.11.17.2") < 0);

  const updates = new Map();
  if (metadata.data?.delivery === "files")
    await repairExportAssetPaths(
      usesSharedAssets(metadata) ? dirname(outputDir) : outputDir,
      outputDir,
      updates,
    );
  const context = {
    workDir,
    runtimeVersion,
    chooseEncoding,
    textOptions,
    refreshTextLoader:
      compareExportVersions(previousVersion, "2026.11.19.1") < 0,
  };
  for (const { version, prepare } of migrations) {
    if (
      compareExportVersions(version, previousVersion) <= 0 ||
      compareExportVersions(version, WEB_EXPORT_VERSION) > 0
    )
      continue;
    for (const [path, content] of await prepare(
      outputDir,
      metadata,
      updates,
      context,
    ))
      updates.set(path, content);
  }

  if (!context.textEncodingChecked) {
    for (const [path, content] of await textEncodingUpdates(
      outputDir,
      metadata,
      updates,
      context,
    ))
      updates.set(path, content);
  }

  if (runtimeChanged || runtimeZipPath) {
    const zip = await loadRuntimeZip({ runtimeVersion, runtimeZipPath });
    if (runtimeChanged)
      await updateRuntime(updates, zip, metadata, runtimeVersion);
  }
  const fontUpdates = await requestedFontUpdates({
    dataDir:
      metadata.data?.delivery === "files"
        ? join(
            usesSharedAssets(metadata) ? dirname(outputDir) : outputDir,
            "Data",
          )
        : undefined,
    archivePath:
      updates.get("Data.wolf")?.sourcePath ?? join(outputDir, "Data.wolf"),
    outputDir,
    pending: updates,
  });
  for (const [path, content] of fontUpdates) updates.set(path, content);

  if (metadata.data?.delivery === "files") {
    const manifest = await reviseExportAssets(
      usesSharedAssets(metadata) ? dirname(outputDir) : outputDir,
      outputDir,
      updates,
      { refreshAudio: true, skipMissingFonts: true },
    );
    metadata.data.bytes = manifest.bytes;
    metadata.data.files = manifest.files.length;
  }

  const migrated =
    comparison < 0 ||
    runtimeChanged ||
    runtimePin !== metadata.runtimePin ||
    updates.size > 0 ||
    JSON.stringify(metadata) !== originalMetadata;
  if (migrated) {
    metadata.exportVersion = WEB_EXPORT_VERSION;
    metadata.runtime = runtime;
    if (runtimePin === undefined) delete metadata.runtimePin;
    else metadata.runtimePin = runtimePin;
    // Publish the version last, after its corresponding files are in place.
    updates.set("browser-game.json", `${JSON.stringify(metadata, null, 2)}\n`);
    await applyUpdates(outputDir, updates);
  }
  return {
    outputDir: resolve(outputDir),
    previousVersion,
    version: WEB_EXPORT_VERSION,
    runtimeVersion,
    migrated,
    fontsChanged: fontUpdates.size > 0,
    files: [...updates.keys()],
    ...(context.textConversion
      ? { textConversion: context.textConversion }
      : {}),
  };
}
