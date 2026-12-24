import { createHash } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  watch as fsWatch,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

const DIGEST_CHUNK_BYTES = 64 * 1024;
const FULL_DIGEST_MAX_BYTES = DIGEST_CHUNK_BYTES * 3;
const CONTENT_DIGEST_MAX_BYTES = 64 * 1024 * 1024;
const WATCH_DEBOUNCE_MS = 50;

function digestRegularFile(filePath, size) {
  const hash = createHash("sha256");
  const fd = openSync(filePath, "r");
  try {
    if (size <= FULL_DIGEST_MAX_BYTES) {
      const buf = Buffer.alloc(size);
      let offset = 0;
      while (offset < size) {
        const n = readSync(fd, buf, offset, size - offset, offset);
        if (n <= 0) break;
        offset += n;
      }
      hash.update(buf.subarray(0, offset));
      return hash.digest("hex");
    }
    const sample = Buffer.alloc(DIGEST_CHUNK_BYTES);
    const positions = [0, Math.floor((size - DIGEST_CHUNK_BYTES) / 2), size - DIGEST_CHUNK_BYTES];
    for (const pos of positions) {
      const n = readSync(fd, sample, 0, DIGEST_CHUNK_BYTES, pos);
      if (n > 0) hash.update(sample.subarray(0, n));
    }
    hash.update(String(size));
    return hash.digest("hex");
  } finally {
    closeSync(fd);
  }
}

function digestWholeFile(filePath) {
  const hash = createHash("sha256");
  const buf = Buffer.alloc(1024 * 1024);
  const fd = openSync(filePath, "r");
  try {
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) return hash.digest("hex");
      hash.update(buf.subarray(0, n));
    }
  } finally {
    closeSync(fd);
  }
}

/**
 * Resolve a target file path by canonicalizing its existing parent directory
 * (so macOS /tmp -> /private/tmp works cleanly) without following symlinks on
 * the target file itself.
 */
export function resolveWatchedPath(cwd, rawPath) {
  const abs = resolve(cwd, rawPath);
  const parent = dirname(abs);
  const name = basename(abs);
  let realParent;
  try {
    realParent = realpathSync(parent);
  } catch (error) {
    if (error instanceof Error) {
      throw new Error(`Parent directory does not exist: ${parent}`);
    }
    throw error;
  }
  return join(realParent, name);
}

/**
 * Inspect a regular file target without following symlinks on the target.
 * Throws if parent does not exist/is not a directory, or target is a symlink/non-regular/unreadable file.
 */
export function snapshotFile(filePath) {
  const parentPath = dirname(filePath);
  let parent;
  try {
    parent = lstatSync(parentPath);
  } catch (error) {
    if (error instanceof Error) {
      throw new Error(`Parent directory does not exist: ${parentPath}`);
    }
    throw error;
  }
  if (!parent.isDirectory()) {
    throw new Error(`Parent path is not a directory: ${parentPath}`);
  }

  const info = lstatSync(filePath, { throwIfNoEntry: false });
  if (!info) return { exists: false };
  if (info.isSymbolicLink()) throw new Error(`Target path is a symbolic link: ${filePath}`);
  if (!info.isFile()) throw new Error(`Target path is not a regular file: ${filePath}`);
  accessSync(filePath, constants.R_OK);
  const size = Number(info.size);
  return {
    exists: true,
    dev: Number(info.dev),
    ino: Number(info.ino),
    size,
    mtimeMs: Number(info.mtimeMs),
    digest: digestRegularFile(filePath, size),
    ...(size > FULL_DIGEST_MAX_BYTES && size <= CONTENT_DIGEST_MAX_BYTES
      ? { contentDigest: digestWholeFile(filePath) }
      : {}),
  };
}

/** Validate and capture the initial checkpoint for a file monitor. */
export function createFileCheckpoint(cwd, rawPath, event) {
  const normalized = resolveWatchedPath(cwd, rawPath);
  const checkpoint = snapshotFile(normalized);
  if (event === "create" && checkpoint.exists) {
    throw new Error(
      `File already exists (${normalized}); use --event modify or --event any to watch an existing file.`,
    );
  }
  if (event === "modify" && !checkpoint.exists) {
    throw new Error(
      `File does not exist (${normalized}); use --event create or --event any to wait for file creation.`,
    );
  }
  return { path: normalized, checkpoint };
}

/**
 * Compare a saved checkpoint against the current file state.
 * Returns "created" | "modified" | "replaced" | "lost" | null.
 */
export function compareFileCheckpoint(saved, current, event) {
  if (event === "create") {
    return current.exists ? "created" : null;
  }
  if (event === "any") {
    if (!saved.exists) return current.exists ? "created" : null;
    if (!current.exists) return "lost";
    if (saved.dev !== current.dev || saved.ino !== current.ino) return "replaced";
    if (saved.digest !== current.digest) return "modified";
    if ((current.size ?? 0) <= FULL_DIGEST_MAX_BYTES) return null;
    if (saved.contentDigest !== undefined && current.contentDigest !== undefined) {
      return saved.contentDigest === current.contentDigest ? null : "modified";
    }
    return saved.mtimeMs === current.mtimeMs ? null : "modified";
  }
  // event === "modify"
  if (!current.exists) return "lost";
  if (saved.dev !== current.dev || saved.ino !== current.ino) return "replaced";
  if (saved.digest !== current.digest) return "modified";
  if ((current.size ?? 0) <= FULL_DIGEST_MAX_BYTES) return null;
  if (saved.contentDigest !== undefined && current.contentDigest !== undefined) {
    return saved.contentDigest === current.contentDigest ? null : "modified";
  }
  return saved.mtimeMs === current.mtimeMs ? null : "modified";
}

/**
 * Watch a file by watching its parent directory with node:fs `watch`.
 * Handles non-existent files (for create) and atomic rename/replace (editors, mv).
 * When `once` is true, self-stops after the first matching transition; otherwise
 * updates its baseline checkpoint and keeps watching.
 */
export function watchFileTarget({ filePath, event, baseline, once, onChange, onError }) {
  const parentDir = dirname(filePath);
  const targetName = basename(filePath);
  let currentBaseline = baseline;
  let closed = false;
  let debounceTimer = undefined;
  let watcher = undefined;

  const stop = () => {
    if (closed) return;
    closed = true;
    if (debounceTimer !== undefined) {
      clearTimeout(debounceTimer);
      debounceTimer = undefined;
    }
    if (watcher) {
      try {
        watcher.close();
      } catch (error) {
        if (!(error instanceof Error)) throw error;
      }
      watcher = undefined;
    }
  };

  const inspect = () => {
    if (closed) return;
    let current;
    try {
      current = snapshotFile(filePath);
    } catch (error) {
      if (error instanceof Error) {
        if (!currentBaseline.exists) return;
        currentBaseline = { exists: false };
        if (once) stop();
        onChange("lost", { exists: false });
        return;
      }
      throw error;
    }
    const outcome = compareFileCheckpoint(currentBaseline, current, event);
    if (outcome === null) return;
    currentBaseline = current;
    if (once) stop();
    onChange(outcome, current);
  };

  const scheduleInspect = () => {
    if (closed) return;
    if (debounceTimer !== undefined) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = undefined;
      inspect();
    }, WATCH_DEBOUNCE_MS);
  };

  try {
    watcher = fsWatch(parentDir, { persistent: true }, (_eventType, filename) => {
      if (closed) return;
      if (filename === null || filename === undefined || String(filename) === targetName) {
        scheduleInspect();
      }
    });
    watcher.on("error", (error) => {
      if (closed) return;
      stop();
      onError(error instanceof Error ? error.message : String(error));
    });
  } catch (error) {
    stop();
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, error: message };
  }

  // Close registration window if the file changed right before fs.watch attached.
  inspect();

  return { ok: true, stop };
}
