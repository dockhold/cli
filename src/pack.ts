// Packs the working directory into a gzipped archive for upload, applying the
// exclusion rules (see ignore.ts and above.ts), and returns the archive path,
// its sha256 (computed locally, then handed to the server for the presign +
// verify), and its size.
//
// The archive is written to a temp file, not held in memory: a project can be
// hundreds of MB (the default cap is 500 MB), and the file is streamed for both
// the hash and the upload. It lives inside a fresh mkdtemp directory (0700), so
// on a shared machine no other user can read the source archive, and the path
// is unguessable (a fixed name in the shared temp dir invites pre-creation).
// The caller removes the whole directory when done.

import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rulesAbove, type RulesAbove } from "./above.js";
import { isEnvFile, isHardExcluded, isValueFile, loadIgnore, toRel } from "./ignore.js";

// EnvFiles lists, by path from the project root and sorted, the env files the
// pack met, for the notice deploy prints. A folder left out is listed itself;
// what is inside it is never looked at.
export interface EnvFiles {
  envNames: string[]; // names that start with `.env`: never uploaded
  valueFiles: string[]; // value files left out (`prod.env`)
  valueFilesUploaded: string[]; // value files `.dockholdignore` brought back by name
}

export interface PackResult {
  archivePath: string;
  sha256: string;
  sizeBytes: number;
  env: EnvFiles;
  // Paths only a rule from outside the folder left out (see above.ts), sorted;
  // a folder ends with `/`.
  leftOutFromAbove: string[];
}

// NothingToUpload is thrown when no file is left to pack. Its message is
// written for the person deploying.
export class NothingToUpload extends Error {
  constructor() {
    super(
      "There is nothing to upload. This folder is empty, or your ignore files leave out everything in it.\n" +
        "A .gitignore in a folder above counts too, up to the top of the git repository.\n" +
        "To upload a file they leave out, add its path with a ! in front to .dockholdignore.",
    );
  }
}

export async function packDirectory(cwd: string, above: RulesAbove = rulesAbove(cwd)): Promise<PackResult> {
  const ig = await loadIgnore(cwd, above);
  const leftOutFromAbove: string[] = [];
  let files = 0;
  const env: EnvFiles = { envNames: [], valueFiles: [], valueFilesUploaded: [] };

  // keep decides one tar entry: true packs it, false leaves it out.
  const keep = (path: string, entry: unknown): boolean => {
    const rel = toRel(path);
    if (rel === "" || rel === ".") return true;
    const base = rel.split("/").pop() ?? rel;
    if (isEnvFile(base)) {
      env.envNames.push(rel);
      return false;
    }
    if (isHardExcluded(rel)) return false;
    const isDir = isDirectoryEntry(entry);
    const valueFile = !isDir && isValueFile(base);
    const ignored = ig.ignores(rel, isDir);
    if (ignored || (valueFile && !ig.bringsBack(rel))) {
      if (valueFile) env.valueFiles.push(rel);
      else if (ig.onlyFromAbove(rel, isDir)) leftOutFromAbove.push(isDir ? `${rel}/` : rel);
      return false;
    }
    if (valueFile) env.valueFilesUploaded.push(rel);
    // A kept folder's own `.gitignore` applies to what tar finds inside it.
    if (isDir) return ig.enter(rel);
    if (isPackable(entry)) files++;
    return true;
  };

  const workDir = await mkdtemp(join(tmpdir(), "dockhold-"));
  const archivePath = join(workDir, "source.tgz");

  // Returning false prunes an entry; for a directory tar also skips descending
  // into it, so excluding node_modules is cheap. Any throw (the ignore package
  // refuses some patterns) is recorded and the entry left out, so the message
  // can name the file.
  const filter = (path: string, entry: unknown): boolean => {
    try {
      return keep(path, entry);
    } catch (e) {
      ig.fail(`${toRel(path)}: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  };
  try {
    await writeArchive(cwd, archivePath, ["."], filter);
  } catch (e) {
    await rm(workDir, { recursive: true, force: true });
    throw e;
  }
  // A problem inside the filter is recorded, not thrown (see PackIgnore): the
  // archive may be missing a folder, so it is never handed back.
  const failure = ig.failure ?? (files === 0 ? new NothingToUpload() : null);
  if (failure) {
    await rm(workDir, { recursive: true, force: true });
    throw failure;
  }

  const sha256 = await hashFile(archivePath);
  const sizeBytes = (await stat(archivePath)).size;
  for (const list of [...Object.values(env), leftOutFromAbove]) list.sort();
  return { archivePath, sha256, sizeBytes, env, leftOutFromAbove };
}

// writeArchive writes the paths into a gzipped archive. It throws when one of
// them could not be read: tar only warns about a file that is gone by the time
// it gets there, and an upload must never miss a file without a word. Sockets,
// pipes and devices are left out on purpose: they hold nothing to upload.
//
// tar is loaded here, not at the top, so that the commands that pack nothing
// (`dockhold mcp` above all) never depend on it.
export async function writeArchive(
  cwd: string,
  file: string,
  paths: string[],
  filter: (path: string, entry: unknown) => boolean,
): Promise<void> {
  const { create } = await import("tar");
  let problem: string | null = null;
  await create(
    {
      gzip: true,
      file,
      cwd,
      portable: true, // stable mode/mtime → the same tree hashes the same
      filter,
      onwarn: (code: string, message: string | Error, data?: unknown) => {
        if (code !== "TAR_ENTRY_ERROR") return;
        const path = (data as { path?: unknown } | undefined)?.path;
        const text = message instanceof Error ? message.message : message;
        problem ??= typeof path === "string" ? `${path}: ${text}` : text;
      },
    },
    paths,
  );
  if (problem !== null) throw new Error(`A file could not be read while packing: ${problem}`);
}

// tar's create filter passes an fs.Stats for a real file/dir; narrow to the
// checks we need without depending on tar's exported entry types.
function isDirectoryEntry(entry: unknown): boolean {
  return entryIs(entry, "isDirectory");
}

// isPackable: a file or a link, not a socket, pipe or device (tar skips those).
function isPackable(entry: unknown): boolean {
  return entryIs(entry, "isFile") || entryIs(entry, "isSymbolicLink");
}

function entryIs(entry: unknown, kind: "isDirectory" | "isFile" | "isSymbolicLink"): boolean {
  const fn = (entry as Record<string, unknown> | null)?.[kind];
  return typeof fn === "function" && (fn as () => boolean).call(entry);
}

function hashFile(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(path);
    stream.on("error", reject);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}
