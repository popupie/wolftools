// Serialized into lazy_assets.js; keep browser helpers inside this function.
export function createAssetDownloader(files, options) {
  const entries = new Map(files.map((file) => [file.path, file]));
  const pending = new Map();
  const queue = [];
  const limit = options.concurrency ?? 6;
  const cacheBytes = options.cacheBytes ?? 256 * 1024 * 1024;
  const cacheName = `wolftools-assets-v1:${options.scope}`;
  let active = 0;
  let cachePromise;
  const toStore = [];
  let writer;
  let cleared = false;

  function cacheError(error) {
    options.onCacheError?.(String(error));
  }

  function storage() {
    if (cleared) return Promise.resolve(null);
    return (cachePromise ??= Promise.resolve().then(async () => {
      try {
        if (!cacheBytes || !globalThis.caches) return null;
        return await globalThis.caches.open(cacheName);
      } catch (error) {
        cacheError(error);
        return null;
      }
    }));
  }

  function urls(path) {
    const file = entries.get(path);
    const url = new URL(options.assetUrl(path));
    // Files without a content revision still work, but cannot safely persist.
    const revision = /^[a-f0-9]{64}$/u.test(file?.sha256 ?? "")
      ? file.sha256
      : undefined;
    if (revision) url.searchParams.set("wolftools-asset", revision);
    const key = new URL(url);
    key.searchParams.set("wolftools-bytes", String(file?.bytes ?? 0));
    return { url: url.href, key: revision ? key.href : null, file };
  }

  function remember(path, bytes) {
    const { key } = urls(path);
    if (cleared || !key || !cacheBytes || bytes.byteLength > cacheBytes) return;
    // Copy now: audio decoding can subsequently detach the caller's buffer.
    toStore.push({ key, response: new Response(bytes) });
    startWriter();
  }

  function startWriter() {
    if (writer) return;
    writer = Promise.resolve()
      .then(writeBatches)
      .catch(cacheError)
      .finally(() => {
        writer = undefined;
        if (toStore.length) startWriter();
      });
  }

  async function flush() {
    while (writer) await writer;
  }

  async function writeBatches() {
    while (toStore.length) {
      const batch = toStore.splice(0, 32);
      const cache = await storage();
      if (!cache) continue;
      for (const { key, response } of batch) {
        try {
          await cache.put(key, response);
        } catch (error) {
          cacheError(error);
        }
      }
      // Scan keys once per batch, not once per tiny icon. Reads/downloads do
      // not wait for persistence, and eviction also sees other tabs' entries.
      await prune(cache);
    }
  }

  async function prune(cache) {
    const keys = await cache.keys();
    let total = 0;
    const sizes = keys.map((request) => {
      const size = Number(
        new URL(request.url).searchParams.get("wolftools-bytes"),
      );
      const bytes = Number.isSafeInteger(size) && size >= 0 ? size : cacheBytes;
      total += bytes;
      return bytes;
    });
    // FIFO eviction touches only this export's disposable asset cache.
    for (let i = 0; total > cacheBytes && i < keys.length; i++) {
      await cache.delete(keys[i]);
      total -= sizes[i];
    }
  }

  async function download(path) {
    const { url, key, file } = urls(path);
    const cache = key ? await storage() : null;
    if (cache) {
      try {
        const response = await cache.match(key);
        if (response) {
          const bytes = new Uint8Array(await response.arrayBuffer());
          if (bytes.byteLength === file.bytes) {
            options.onCacheHit?.(path, bytes.byteLength);
            return bytes;
          }
          await cache.delete(key);
        }
      } catch (error) {
        cacheError(error);
      }
    }
    options.onNetwork?.(path);
    const response = await fetch(url);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (key && bytes.byteLength !== file.bytes)
      throw new Error(`Asset size changed; regenerate the web export: ${path}`);
    remember(path, bytes);
    return bytes;
  }

  function pump() {
    while (active < limit && queue.length) {
      const task = queue.shift();
      active++;
      options.onActive?.(active);
      function finish() {
        active--;
        pending.delete(task.path);
        options.onActive?.(active);
        pump();
      }
      download(task.path).then(
        (bytes) => {
          finish();
          task.resolve(bytes);
        },
        (error) => {
          finish();
          task.reject(error);
        },
      );
    }
  }

  return {
    get(path, urgent = false) {
      const existing = pending.get(path);
      if (existing) {
        if (urgent) {
          const index = queue.indexOf(existing);
          if (index > 0) queue.unshift(...queue.splice(index, 1));
        }
        return existing.promise;
      }
      const task = { path };
      task.promise = new Promise((resolve, reject) => {
        task.resolve = resolve;
        task.reject = reject;
      });
      pending.set(path, task);
      if (urgent) queue.unshift(task);
      else queue.push(task);
      pump();
      return task.promise;
    },
    remember,
    flush,
    async clear() {
      cleared = true;
      await flush();
      try {
        await globalThis.caches?.delete(cacheName);
      } catch (error) {
        cacheError(error);
      }
    },
    async cachedPaths() {
      try {
        const cache = await storage();
        if (!cache) return [];
        const keys = new Set(
          (await cache.keys()).map((request) => request.url),
        );
        return files
          .filter((file) => {
            const { key } = urls(file.path);
            return key && keys.has(key);
          })
          .map((file) => file.path);
      } catch (error) {
        cacheError(error);
        return [];
      }
    },
  };
}
