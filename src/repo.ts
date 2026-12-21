// Where a folder sits: the git repository it belongs to, found the way git
// finds it but without needing git installed, and names that mean build output.

import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

// realPath is dir with links followed, and names spelled as they are on disk
// where the system can tell. Some Windows drives refuse that second part.
export function realPath(dir: string): string {
  try {
    return realpathSync.native(dir);
  } catch {
    return realpathSync(dir);
  }
}

// repoRoot returns the nearest folder, dir itself or one above it, that is the
// top of a git work tree, or null when there is none.
export function repoRoot(dir: string): string | null {
  for (let at = dir; ; at = dirname(at)) {
    if (holdsRepo(at)) return at;
    if (dirname(at) === at) return null;
  }
}

// holdsRepo is true when dir has a `.git` git would accept: a file (a linked
// worktree or a submodule) or a folder with a repository's parts. Git walks
// past anything else, such as an empty `.git` folder, and so do we.
export function holdsRepo(dir: string): boolean {
  const git = join(dir, ".git");
  if (exists(git, "file")) return true;
  return exists(join(git, "HEAD"), "any") && exists(join(git, "objects"), "dir") && exists(join(git, "refs"), "dir");
}

// readExclude returns the text of the repository's own ignore file,
// `info/exclude`, which git applies next to the `.gitignore` files, or "" when
// it has none. In a linked worktree or a submodule `.git` is a file naming the
// real folder, and a worktree shares the main repository's.
export function readExclude(root: string): string {
  let gitDir = join(root, ".git");
  if (exists(gitDir, "file")) {
    const named = /^gitdir: (.+)/.exec(readFileSync(gitDir, "utf8"))?.[1]?.trimEnd();
    if (named === undefined) return "";
    gitDir = resolve(root, named);
  }
  const common = readIfThere(join(gitDir, "commondir"))?.trimEnd();
  return readIfThere(join(common ? resolve(gitDir, common) : gitDir, "info", "exclude")) ?? "";
}

function readIfThere(path: string): string | null {
  return exists(path, "file") ? readFileSync(path, "utf8").replace(/^\uFEFF/, "") : null;
}

// pathFrom is dir relative to root with `/` between the parts ("" when they
// are the same folder). Only on Windows is `\` a separator.
export function pathFrom(root: string, dir: string): string {
  const rel = relative(root, dir);
  return process.platform === "win32" ? rel.replace(/\\/g, "/") : rel;
}

// OUTPUT_NAMES are folder names build tools write their result to. Most of the
// tools empty the folder on each build.
const OUTPUT_NAMES = new Set(["dist", "build", "out", "output", "public", "_site", "_build", ".output", ".next"]);

export function isOutputName(name: string): boolean {
  return OUTPUT_NAMES.has(name.toLowerCase());
}

// exists looks at HEAD itself, not through it: in older repositories HEAD can
// be a link to a branch that has no commit yet.
function exists(path: string, kind: "file" | "dir" | "any"): boolean {
  try {
    if (kind === "any") return lstatSync(path) !== undefined;
    const s = statSync(path);
    return kind === "file" ? s.isFile() : s.isDirectory();
  } catch {
    return false;
  }
}
