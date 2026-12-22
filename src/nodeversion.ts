// The oldest Node.js the CLI is tested on. Keep it equal to "engines" in
// package.json (a test compares them) and to the lowest version in CI.
export const MIN_NODE_MAJOR = 22;

// oldNodeNotice returns the warning for a Node.js older than that, or null.
// It is a warning, not a refusal: an older version may still work, and npm
// installs the package on it anyway.
export function oldNodeNotice(version: string): string | null {
  const major = Number.parseInt(version, 10);
  if (!(major < MIN_NODE_MAJOR)) return null;
  return (
    `Dockhold needs Node.js ${MIN_NODE_MAJOR} or newer, and this is Node.js ${version}. ` +
    "It may still work, but we no longer test it. Update Node.js if something goes wrong: https://nodejs.org"
  );
}
