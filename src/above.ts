// The rules git takes from outside the folder being deployed: the repository's
// own `info/exclude`, and the `.gitignore` files in the folders above, up to
// the top of the repository. The pack applies them too.

import type { Ignore } from "ignore";
import { join } from "node:path";
import { escapeDir, ignore, readGitignore, rebaseLines } from "./ignore.js";
import { isOutputName, pathFrom, readExclude, realPath, repoRoot } from "./repo.js";

export interface RulesAbove {
  // The deployed folder's path from the top of the repository ("" at the top),
  // and the rules from outside it, written from the top, lowest precedence
  // first. Without a repository or a rule there, base is "" and rules empty.
  base: string;
  rules: string[];
  // True when git leaves the whole deployed folder out, as it does with a
  // build output folder. The person asked for this folder, so `rules` then
  // brings it back, without the rules that cover everything in it (`dist/*`).
  // Every other rule still applies inside it.
  leavesOutFolder: boolean;
}

const NONE: RulesAbove = { base: "", rules: [], leavesOutFolder: false };

// PROBES are names with nothing in common, so only a rule that covers
// everything in a folder matches all of them. `d*` or `*-*` does not.
const PROBES = ["7", "Qk", "_-~.=", ".w"];

export function rulesAbove(cwd: string): RulesAbove {
  const dir = realPath(cwd);
  const root = repoRoot(dir);
  if (root === null) return NONE;
  const base = pathFrom(root, dir);
  const rules = readRules(join(root, ".git"), () => rebaseLines(readExclude(root), ""));
  const parts = base === "" ? [] : base.split("/");
  for (let depth = 0; depth < parts.length; depth++) {
    const folder = parts.slice(0, depth).join("/");
    const path = join(root, folder, ".gitignore");
    rules.push(...readRules(path, () => rebaseLines(readGitignore(path) ?? "", folder)));
  }
  if (rules.length === 0) return NONE;
  if (base === "" || !leavesOut(ignore().add(rules), base)) return { base, rules, leavesOutFolder: false };
  const bringBack = parts.map((_, i) => `!/${escapeDir(parts.slice(0, i + 1).join("/"))}/`);
  const inside = rules.filter((rule) => !coversContents(ignore().add(rule).add(bringBack), base));
  return { base, rules: [...inside, ...bringBack], leavesOutFolder: true };
}

function readRules(path: string, read: () => string[]): string[] {
  try {
    return read();
  } catch (e) {
    throw new Error(`Could not read the ignore rules in ${path}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

// leavesOut is true when git leaves out base as a whole: a rule matches it or
// a folder above it (`dist/`), or it has an output name and a rule written for
// it covers all it holds (`dist/*`, often next to `!dist/.gitkeep`). For any
// other folder a rule like that is an allow-list, and so is one that covers the
// folders next to it too (`*`): git's answer stands.
function leavesOut(rules: Ignore, base: string): boolean {
  if (rules.ignores(`${base}/`)) return true;
  const parts = base.split("/");
  if (!isOutputName(parts.pop()!)) return false;
  const nextTo = PROBES.map((name) => [...parts, name].join("/"));
  return coversContents(rules, base) && !nextTo.every((folder) => coversContents(rules, folder));
}

function coversContents(rules: Ignore, folder: string): boolean {
  return PROBES.every((name) => rules.ignores(`${folder}/${name}`));
}
