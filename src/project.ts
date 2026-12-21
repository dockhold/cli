// Recognising a build output folder, such as a Vite project's `dist`. Build
// tools empty it on each build, so the link to its app cannot live inside it,
// and its name says nothing about the app.

import { statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { rulesAbove, type RulesAbove } from "./above.js";
import { interactiveHomeDir } from "./config.js";
import { holdsRepo, isOutputName, pathFrom, realPath } from "./repo.js";

export interface OutputFolder {
  project: string; // the project folder that builds it
  path: string; // the output folder's path from there, with `/` between parts
  appName: string; // the folder whose name suits a new app
}

// outputFolder describes cwd when it is the build output of a project above
// it, and is null for any other folder. Two signs count: a usual output name,
// and git leaving the whole folder out. A folder with its own package.json is
// a project itself unless both signs say otherwise, because some builds copy
// a package.json into their output.
export function outputFolder(cwd: string, above: RulesAbove = rulesAbove(cwd)): OutputFolder | null {
  const dir = realPath(cwd);
  if (holdsRepo(dir)) return null;
  const project = projectAbove(dir);
  if (project === null) return null;
  const path = pathFrom(project, dir);
  const named = path.split("/").some(isOutputName);
  const ignored = above.leavesOutFolder;
  const isOutput = hasPackageJson(dir) ? named && ignored : named || ignored;
  if (!isOutput) return null;
  // `dist` says nothing about the app, so its project's name is used. The home
  // folder's name is the person's, not the project's.
  const useProject = isOutputName(basename(dir)) && project !== realHome();
  return { project, path, appName: basename(useProject ? project : dir) };
}

// projectAbove is the nearest folder above dir that is the top of a git
// repository or has a package.json. A package.json inside build output
// (`dist/esm/package.json`) does not count. The search ends at the home folder,
// which counts only with a package.json: people keep it in git for their
// settings, and the folders in it are not its build output.
function projectAbove(dir: string): string | null {
  const home = realHome();
  for (let at = dirname(dir); at !== dirname(at); at = dirname(at)) {
    if (at === home) return hasPackageJson(at) ? at : null;
    if (holdsRepo(at)) return at;
    if (hasPackageJson(at) && !isOutputName(basename(at))) return at;
  }
  return null;
}

function realHome(): string {
  const home = interactiveHomeDir();
  try {
    return realPath(home);
  } catch {
    return home;
  }
}

function hasPackageJson(dir: string): boolean {
  try {
    return statSync(join(dir, "package.json")).isFile();
  } catch {
    return false;
  }
}
