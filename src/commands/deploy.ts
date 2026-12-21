// `dockhold deploy`: the whole push flow:
//   resolve/create app -> pack -> presign -> upload -> complete -> poll to done.

import { basename, dirname, join, relative } from "node:path";
import { readFile, rm } from "node:fs/promises";
import { loadToken } from "../config.js";
import { rulesAbove, type RulesAbove } from "../above.js";
import { outputFolder, type OutputFolder } from "../project.js";
import { isOutputName } from "../repo.js";
import { outputLinkPath, readLink, writeLink, type AppState, type Link } from "../state.js";
import { NothingToUpload, packDirectory, type EnvFiles, type PackResult } from "../pack.js";
import {
  DETECTING_STACK_MESSAGE,
  hasOwnBuildFile,
  NO_DOCKERFILE_MESSAGE,
  refusesWithoutBuildFile,
} from "../buildsource.js";
import { sanitizeAppName, validateAppName } from "../name.js";
import {
  ApiError,
  complete,
  createApp,
  listApps,
  presign,
  uploadArchive,
} from "../api.js";
import { appUrl } from "../appurl.js";
import { envFlags, flagValue, hasFlag, mb, sleep } from "../args.js";
import { err, info } from "../output.js";
import { guardArgs } from "../help.js";

const POLL_INTERVAL_MS = 3000;
const POLL_TIMEOUT_MS = 10 * 60 * 1000;
const UPLOAD_RETRIES = 3;

export async function deploy(args: string[]): Promise<number> {
  const stop = guardArgs("deploy", args);
  if (stop !== null) return stop;
  const cwd = process.cwd();

  const token = await loadToken();
  if (!token) {
    err("You are not signed in. Run: dockhold login");
    return 1;
  }

  // 1. What this folder is: the ignore rules from outside it, the project that
  //    builds it, and the app it is linked to. Then pack it. All of this comes
  //    before an app is created, so a problem here leaves nothing behind.
  let output: OutputFolder | null;
  let link: Link | null;
  let above: RulesAbove;
  try {
    above = rulesAbove(cwd);
    output = outputFolder(cwd, above);
    link = await readLink(cwd, output);
  } catch (e) {
    err(describe(e, "Could not read this folder's settings."));
    return 1;
  }
  const named = link ? {} : await resolveName(cwd, args, output);
  if (named.error) {
    err(named.error);
    return 1;
  }
  info("Packing your project.");
  if (above.leavesOutFolder) info(FOLDER_LEFT_OUT_BY_GIT);
  let pack: PackResult;
  try {
    pack = await packDirectory(cwd, above);
  } catch (e) {
    err(e instanceof NothingToUpload ? e.message : describe(e, "Could not read your project files."));
    return 1;
  }

  let namespace: string;
  try {
    const leftOut = leftOutNotice(pack.leftOutFromAbove);
    if (leftOut) info(leftOut);
    const notice = envNotice(pack.env);
    if (notice) info(notice);

    // 2. The linked app, or a new one.
    if (link) {
      namespace = link.state.namespace;
      const where = output ? `, linked in ${printable(relative(cwd, link.file))}` : "";
      info(`Updating app "${printable(link.state.name ?? namespace)}"${where}.`);
      // An older version may have left the link of a build output folder inside
      // it, where the next build deletes it.
      if (output && link.file !== outputLinkPath(output)) await saveLink(cwd, output, link.state);
    } else {
      try {
        namespace = await createApp(token, {
          name: named.value!,
          envVars: envFlags(args),
          withDatabase: hasFlag(args, "--db"),
        });
      } catch (e) {
        err(describe(e, "Could not create the app."));
        return 1;
      }
      info(`Created app "${named.value!}".`);
      const file = await saveLink(cwd, output, { namespace, name: named.value!, created_at: new Date().toISOString() });
      if (file && output && file === outputLinkPath(output)) {
        info(`This folder is build output. Its link to the app is saved in ${printable(relative(cwd, file))}.`);
      } else if (file && (output || isOutputName(basename(cwd)))) {
        info(LINK_INSIDE_OUTPUT);
      }
    }

    // 3. Presign. The response carries the size cap, so refuse over-size here,
    //    before uploading a single byte.
    let upload;
    try {
      upload = await presign(token, namespace, pack.sha256);
    } catch (e) {
      err(describe(e, "Could not prepare the upload."));
      return 1;
    }
    if (upload.maxBytes > 0 && pack.sizeBytes > upload.maxBytes) {
      err(
        `Your upload is over ${mb(upload.maxBytes)} MB. Exclude build artifacts and dependency folders, then try again.`,
      );
      return 1;
    }

    // A folder that ships no Dockerfile builds only if the server says it can:
    // the stacks the platform recognises (every account) or automatic builds
    // for any stack (sold with compute). When it says neither, the build
    // cannot start, and uploading first only means the person waits several
    // minutes to hear it. Either field undefined on an older server: unknown
    // is not a refusal, so let the deploy run and let the build answer,
    // exactly as it did before.
    if (!(await hasOwnBuildFile(cwd))) {
      if (refusesWithoutBuildFile(upload)) {
        err(NO_DOCKERFILE_MESSAGE);
        return 1;
      }
      if (upload.autoBuildStacks === true) info(DETECTING_STACK_MESSAGE);
    }

    // 4. Upload straight to the presigned URL, then confirm. Re-push once on
    //    the "incomplete" answer (a torn PUT leaves nothing behind).
    info("Uploading.");
    const pushed = await uploadAndConfirm(token, namespace, pack, upload.uploadUrl);
    if (!pushed.ok) {
      err(pushed.message);
      return 1;
    }
  } finally {
    // The archive lives in its own mkdtemp directory; remove the whole thing.
    await rm(dirname(pack.archivePath), { recursive: true, force: true }).catch(() => {});
  }

  // 5. Wait for the build to finish.
  info("Building. This can take a couple of minutes.");
  const result = await pollStatus(token, namespace);
  if (result.status === "RUNNING") {
    info(`\nYour app is live:\n  ${result.url}`);
    return 0;
  }
  if (result.status === "ERROR") {
    err(failureMessage(result.message));
    return 1;
  }
  info('\nStill building. Check on it later with "dockhold list".');
  return 0;
}

// Printed when an output folder has no project above it to keep its link, or
// one that cannot be written to.
const LINK_INSIDE_OUTPUT =
  "The link to this app is saved inside this folder, in .dockhold/app.json. If a new build empties the folder, " +
  "put that file back before you deploy again, or the next deploy creates another app.";

// Printed when git leaves the whole deployed folder out, so the person knows
// that rule does not decide what is uploaded.
const FOLDER_LEFT_OUT_BY_GIT =
  "Git leaves this whole folder out. It is uploaded because you are deploying it; " +
  "rules for single files, such as *.log, still apply.";

// leftOutNotice names what only a rule from outside the folder left out, with
// the way back, because the person may not have that file in mind.
export function leftOutNotice(paths: string[]): string | null {
  if (paths.length === 0) return null;
  return (
    `Left out by a .gitignore above this folder or by .git/info/exclude: ${listPaths(paths, NOTICE_PATHS)}.\n` +
    "To upload one, add its path with a ! in front to .dockholdignore."
  );
}

// saveLink records the app and returns the file it is in, or null, with a
// warning, when no file could be written. The deploy goes on: the app exists,
// and the person needs its id to reach it again.
async function saveLink(cwd: string, output: OutputFolder | null, state: AppState): Promise<string | null> {
  try {
    return await writeLink(cwd, output, state);
  } catch (e) {
    err(`${describe(e, "Could not save the link to this app.")}\nThe next deploy here would create another app. This one's id is ${state.namespace}.`);
    return null;
  }
}

// failureMessage is what a failed deploy prints: the server's reason when it
// gave one, then where to look next. The hint matters most when an AI tool is
// driving the CLI: it turns a dead end into the next command to run.
export function failureMessage(serverMessage?: string): string {
  const reason = serverMessage?.trim() ? "\n" + serverMessage.trim() : "";
  return `\nThe deploy failed.${reason}\nRun "npx dockhold logs --type build" to see why.`;
}

// NOTICE_PATHS caps how many paths a notice lists. Value files are always
// listed in full: one may be a source file the build needs.
const NOTICE_PATHS = 5;

// UNPRINTABLE matches control, invisible and text-direction characters, shown
// as "?" so a file name in a cloned repo cannot send escape codes to the
// terminal or disguise itself.
const UNPRINTABLE = /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g;

// envNotice tells the person which env files stayed on their machine, how to
// set the values instead, how to get a file back where that is possible, and
// which value files go up because .dockholdignore names them. It returns null
// when the pack met no env file.
export function envNotice(env: EnvFiles): string | null {
  const lines: string[] = [];
  if (env.envNames.length > 0) {
    lines.push(`Left out environment files: ${listPaths(env.envNames, NOTICE_PATHS)}.`);
    lines.push("A name that starts with .env is never uploaded. If your app needs one of these files, rename it.");
  }
  if (env.valueFiles.length > 0) {
    lines.push(`Left out value files: ${listPaths(env.valueFiles)}.`);
    lines.push(valueFileHint(env.valueFiles));
  }
  if (lines.length > 0) {
    lines.push("Set the values as app variables with --env KEY=VALUE or in the dashboard.");
  }
  const up = env.valueFilesUploaded;
  if (up.length > 0) {
    lines.push(`Uploading ${listPaths(up)} because .dockholdignore names ${up.length === 1 ? "it" : "them"}.`);
  }
  return lines.length > 0 ? lines.join("\n") : null;
}

function listPaths(paths: string[], cap = paths.length): string {
  const shown = paths.slice(0, cap).map(printable).join(", ");
  const more = paths.length - cap;
  return more > 0 ? `${shown} and ${more} more` : shown;
}

function printable(path: string): string {
  return path.replace(UNPRINTABLE, "?");
}

// valueFileHint says how to upload a value file, with the exact line for the
// first one whose path reads the same as a .dockholdignore line.
function valueFileHint(paths: string[]): string {
  const example = paths.find((p) => printable(p) === p && !/[*?[\\]/.test(p) && !p.endsWith(" "));
  if (example === undefined) {
    return "To upload one, add its path with a ! in front as the last line of .dockholdignore.";
  }
  return `To upload ${example}, add the line !/${example} at the end of .dockholdignore.`;
}

interface ResolvedName {
  value?: string;
  error?: string;
}

// resolveName picks the app name: --name, then dockhold.json "name", then the
// sanitized folder name, or the project's folder name for an output folder such
// as `dist`. It fails (rather than prompting) when nothing is
// derivable, because interactivity breaks AI-tool usage.
async function resolveName(cwd: string, args: string[], output: OutputFolder | null): Promise<ResolvedName> {
  const explicit = flagValue(args, "--name");
  if (explicit) {
    const e = validateAppName(explicit);
    return e ? { error: e } : { value: explicit };
  }
  const fromJson = await dockholdJsonName(cwd);
  if (fromJson) {
    const e = validateAppName(fromJson);
    return e ? { error: e } : { value: fromJson };
  }
  const fromDir = sanitizeAppName(basename(output?.appName ?? cwd));
  if (!fromDir) {
    return { error: "Could not turn this folder name into an app name. Pass one with --name <name>." };
  }
  return { value: fromDir };
}

async function dockholdJsonName(cwd: string): Promise<string | null> {
  try {
    const parsed = JSON.parse(await readFile(join(cwd, "dockhold.json"), "utf8")) as { name?: unknown };
    return typeof parsed.name === "string" && parsed.name.trim() ? parsed.name.trim() : null;
  } catch {
    return null;
  }
}

type ConfirmResult = { ok: true } | { ok: false; message: string };

async function uploadAndConfirm(
  token: string,
  namespace: string,
  pack: PackResult,
  uploadUrl: string,
): Promise<ConfirmResult> {
  await uploadWithRetry(uploadUrl, pack.archivePath, pack.sizeBytes);
  let res = await complete(token, namespace, pack.sha256, pack.sizeBytes);
  if (res.ok) return { ok: true };

  if (res.kind === "incomplete") {
    // The object did not land. Ask for a fresh upload link before the one
    // re-push (the original could be close to, or past, its expiry after a
    // slow first upload), then confirm again.
    const fresh = await presign(token, namespace, pack.sha256);
    await uploadWithRetry(fresh.uploadUrl, pack.archivePath, pack.sizeBytes);
    res = await complete(token, namespace, pack.sha256, pack.sizeBytes);
    if (res.ok) return { ok: true };
  }
  if (res.kind === "too_large" && res.maxBytes) {
    return {
      ok: false,
      message: `Your upload is over ${mb(res.maxBytes)} MB. Exclude build artifacts and dependency folders, then try again.`,
    };
  }
  return { ok: false, message: res.message };
}

async function uploadWithRetry(url: string, path: string, size: number): Promise<void> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= UPLOAD_RETRIES; attempt++) {
    try {
      await uploadArchive(url, path, size);
      return;
    } catch (e) {
      lastErr = e;
      const status = e instanceof ApiError ? e.status : 0;
      const retryable = status === 0 || status >= 500; // network error or server-side
      if (!retryable || attempt === UPLOAD_RETRIES) break;
      await sleep(1000 * attempt);
    }
  }
  throw lastErr;
}

interface PollResult {
  status: string;
  url: string;
  message?: string;
}

async function pollStatus(token: string, namespace: string): Promise<PollResult> {
  const deadline = Date.now() + POLL_TIMEOUT_MS;
  let lastStatus = "";
  while (Date.now() < deadline) {
    let apps;
    try {
      apps = await listApps(token);
    } catch {
      await sleep(POLL_INTERVAL_MS);
      continue;
    }
    const app = apps.find((a) => a.namespace === namespace);
    if (app) {
      if (app.status !== lastStatus) {
        info(`  ${app.status.toLowerCase()}`);
        lastStatus = app.status;
      }
      if (app.status === "RUNNING") return { status: "RUNNING", url: appUrl(app) };
      if (app.status === "ERROR") return { status: "ERROR", url: appUrl(app), message: app.error_message };
    }
    await sleep(POLL_INTERVAL_MS);
  }
  return { status: lastStatus || "PENDING", url: "" };
}

function describe(e: unknown, fallback: string): string {
  if (e instanceof ApiError) return e.message || fallback;
  if (e instanceof Error && e.message) return `${fallback} (${e.message})`;
  return fallback;
}
