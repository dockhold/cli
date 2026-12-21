// Per-project state: `.dockhold/app.json` records the namespace (the canonical
// app id) so a second `dockhold deploy` in the same folder pushes a new version
// of the SAME app instead of creating a duplicate. On first create we also add
// `.dockhold/` to an existing `.gitignore` (never create one; that's the user's
// call).
//
// A build output folder (see project.ts) is emptied on each build, so its link
// is kept in the project that builds it, in `.dockhold/folders/`, one file per
// output folder, named after its path.

import { dirname, join } from "node:path";
import { access, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import type { OutputFolder } from "./project.js";

export interface AppState {
  namespace: string;
  name?: string;
  created_at?: string;
}

function stateDir(cwd: string): string {
  return join(cwd, ".dockhold");
}

function statePath(cwd: string): string {
  return join(stateDir(cwd), "app.json");
}

export async function readState(cwd: string): Promise<AppState | null> {
  try {
    return asState(JSON.parse(await readFile(statePath(cwd), "utf8")));
  } catch {
    return null;
  }
}

function asState(value: unknown): AppState | null {
  const state = value as AppState | null;
  if (!state || typeof state.namespace !== "string" || !state.namespace) return null;
  return typeof state.name === "string" ? state : { ...state, name: undefined };
}

export async function writeState(cwd: string, state: AppState): Promise<void> {
  await mkdir(stateDir(cwd), { recursive: true });
  await writeFile(statePath(cwd), JSON.stringify(state, null, 2) + "\n");
}

// outputLinkPath is the file in the project that holds an output folder's link:
// `.dockhold/folders/dist.json`, or `dist%2Fclient.json` for `dist/client`.
export function outputLinkPath(output: OutputFolder): string {
  return join(stateDir(output.project), "folders", `${encodeURIComponent(output.path)}.json`);
}

// readOutputLink reads that file. A file that is there but cannot be used is an
// error, because taking it as no link would create a second app.
async function readOutputLink(path: string): Promise<AppState | null> {
  let state: AppState | null;
  try {
    state = asState(JSON.parse(await readFile(path, "utf8")));
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    // A name too long for the disk was never written (see writeLink).
    if (code === "ENOENT" || code === "ENAMETOOLONG") return null;
    throw new Error(`Could not read ${path}. Delete it to deploy this folder as a new app. (${(e as Error).message})`);
  }
  if (!state) throw new Error(`${path} names no app. Delete it to deploy this folder as a new app.`);
  return state;
}

export interface Link {
  state: AppState;
  file: string; // the file that holds it
}

// readLink finds the app cwd is linked to: the link in the folder itself, or,
// for build output, the one its project keeps. The first wins because older
// versions wrote it there for every folder.
export async function readLink(cwd: string, output: OutputFolder | null): Promise<Link | null> {
  const own = await readState(cwd);
  if (own) return { state: own, file: statePath(cwd) };
  if (!output) return null;
  const file = outputLinkPath(output);
  const state = await readOutputLink(file);
  return state && { state, file };
}

// writeLink records the app cwd is linked to, keeps that record out of git, and
// returns the file it is in. For build output that is the project's file, where
// a rebuild does not delete it, or the folder itself when the project cannot be
// written to.
export async function writeLink(cwd: string, output: OutputFolder | null, state: AppState): Promise<string> {
  if (output) {
    try {
      return await writeOutputLink(output, state);
    } catch {
      // fall through to the folder itself
    }
  }
  await writeState(cwd, state);
  await ensureGitignoreEntry(cwd);
  return statePath(cwd);
}

async function writeOutputLink(output: OutputFolder, state: AppState): Promise<string> {
  const path = outputLinkPath(output);
  await mkdir(dirname(path), { recursive: true });
  // Written next to it and moved into place, so a stop halfway leaves no
  // half-written file.
  const draft = `${path}.${process.pid}`;
  await writeFile(draft, JSON.stringify(state, null, 2) + "\n");
  await rename(draft, path);
  await ensureGitignoreEntry(output.project);
  return path;
}

// ensureGitignoreEntry appends `.dockhold/` to an EXISTING `.gitignore`. It does
// nothing when there is no `.gitignore` (the folder may not be a git repo at
// all) and is idempotent.
export async function ensureGitignoreEntry(cwd: string, entry = ".dockhold/"): Promise<void> {
  const gitignore = join(cwd, ".gitignore");
  try {
    await access(gitignore);
  } catch {
    return; // no .gitignore, leave the folder alone
  }
  const raw = await readFile(gitignore, "utf8");
  const lines = raw.split(/\r?\n/).map((l) => l.trim());
  if (lines.includes(entry) || lines.includes(".dockhold")) return;
  const sep = raw.length === 0 || raw.endsWith("\n") ? "" : "\n";
  await writeFile(gitignore, raw + sep + entry + "\n");
}
