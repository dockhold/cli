// Resolving which app a read/utility command targets: an explicit `--app <id>`
// wins, otherwise the app the current folder is linked to (see state.ts).

import { flagValue } from "./args.js";
import { outputFolder } from "./project.js";
import { readLink } from "./state.js";

export async function resolveNamespace(args: string[], cwd: string): Promise<string | null> {
  const explicit = flagValue(args, "--app");
  if (explicit) return explicit;
  const link = await readLink(cwd, outputFolder(cwd));
  return link?.state.namespace ?? null;
}
