import { test } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { outputFolder } from "../src/project.js";
import { outputLinkPath, readLink, readState, writeLink, writeState } from "../src/state.js";

async function withFiles(files: string[], use: (root: string) => Promise<void>): Promise<void> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "dockhold-project-")));
  try {
    for (const rel of files) {
      await mkdir(dirname(join(root, rel)), { recursive: true });
      await writeFile(join(root, rel), rel.endsWith(".gitignore") ? "/gen\nnode_modules\n" : "{}\n");
    }
    await use(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const repo = (at: string) => [`${at}.git/HEAD`, `${at}.git/objects/x`, `${at}.git/refs/x`];

test("outputFolder finds the project that builds a folder", async () => {
  const cases: { files: string[]; folder: string; project?: string; path?: string; appName?: string }[] = [
    { files: ["p/package.json", "p/dist/i.html"], folder: "p/dist", project: "p", path: "dist", appName: "p" },
    { files: ["p/package.json", "p/Dist/i.html"], folder: "p/Dist", project: "p", path: "Dist", appName: "p" },
    { files: ["p/package.json", "p/dist/x/browser/i.html"], folder: "p/dist/x/browser", project: "p", path: "dist/x/browser", appName: "browser" },
    // A package.json inside the output is not the project.
    { files: ["p/package.json", "p/dist/package.json", "p/dist/esm/i.js"], folder: "p/dist/esm", project: "p", path: "dist/esm", appName: "esm" },
    { files: [...repo("p/"), "p/public/i.html"], folder: "p/public", project: "p", path: "public", appName: "p" },
    // Git leaves it out, so it is output under any name.
    { files: [...repo("p/"), "p/.gitignore", "p/gen/i.html"], folder: "p/gen", project: "p", path: "gen", appName: "gen" },
    { files: [...repo("p/"), "p/.gitignore", "p/gen/dist/package.json"], folder: "p/gen/dist", project: "p", path: "gen/dist", appName: "p" },
    // The project may itself be in a folder git leaves out.
    { files: [...repo("p/"), "p/.gitignore", "p/gen/site/package.json", "p/gen/site/dist/i.html"], folder: "p/gen/site/dist", project: "p/gen/site", path: "dist", appName: "site" },
    // Each of these is a folder of its own.
    { files: [...repo("p/"), "p/.gitignore", "p/gen/package.json"], folder: "p/gen" },
    { files: ["p/package.json", "p/apps/web/package.json"], folder: "p/apps/web" },
    { files: ["p/package.json", "p/dist/package.json"], folder: "p/dist" },
    { files: ["p/package.json", "p/landing/i.html"], folder: "p/landing" },
    { files: ["p/package.json", ...repo("p/dist/")], folder: "p/dist" },
    { files: ["p/dist/i.html"], folder: "p/dist" },
    { files: ["build/p/package.json"], folder: "build/p" },
  ];
  for (const { files, folder, project, path, appName } of cases) {
    await withFiles(files, async (root) => {
      const want = project === undefined ? null : { project: join(root, project), path, appName };
      assert.deepEqual(outputFolder(join(root, folder)), want, `${folder} in ${files.join(" ")}`);
    });
  }
});

test("the link of an output folder is kept in the project, one per folder, out of git", async () => {
  await withFiles(["p/package.json", "p/.gitignore", "p/dist/a/i.html", "p/dist/b/i.html"], async (root) => {
    const a = join(root, "p", "dist", "a");
    const b = join(root, "p", "dist", "b");
    await writeState(join(root, "p"), { namespace: "source-1" });
    await writeLink(a, outputFolder(a), { namespace: "a-1" });
    await writeLink(b, outputFolder(b), { namespace: "b-1" });
    await rm(join(root, "p", "dist"), { recursive: true });
    await mkdir(a, { recursive: true });
    await mkdir(b, { recursive: true });
    assert.equal((await readLink(a, outputFolder(a)))?.state.namespace, "a-1");
    assert.equal((await readLink(b, outputFolder(b)))?.state.namespace, "b-1");
    assert.equal((await readState(join(root, "p")))?.namespace, "source-1", "the project's own app is separate");
    assert.match(await readFile(join(root, "p", ".gitignore"), "utf8"), /^\.dockhold\/$/m);
  });
});

test("a link an older version left inside an output folder is used first", async () => {
  await withFiles(["p/package.json", "p/dist/i.html"], async (root) => {
    const dist = join(root, "p", "dist");
    const output = outputFolder(dist);
    await writeLink(dist, output, { namespace: "project-1" });
    await writeState(dist, { namespace: "inside-1" });
    assert.equal((await readLink(dist, output))?.state.namespace, "inside-1");
  });
});

test("an output folder's link that cannot be read is an error, never no link", async () => {
  await withFiles(["p/package.json", "p/dist/i.html", "p/.dockhold/folders/other.json"], async (root) => {
    const dist = join(root, "p", "dist");
    const output = outputFolder(dist)!;
    assert.equal(await readLink(dist, output), null, "control: no file is no link");
    for (const text of ["", "{,}", "[]", "null", "1", "{}", '{"namespace": ""}']) {
      await writeFile(outputLinkPath(output), text);
      await assert.rejects(readLink(dist, output), /dist\.json.* Delete it to deploy this folder as a new app/, text);
    }
    await writeFile(outputLinkPath(output), '{"namespace": "n-1", "name": {"a": 1}}');
    const link = await readLink(dist, output);
    assert.equal(link?.state.namespace, "n-1");
    assert.equal(link?.state.name, undefined, "a name that is not text is dropped");
  });
});

test("output folders linked at the same moment all keep their link", async () => {
  const names = Array.from({ length: 20 }, (_, i) => `f${i}`);
  await withFiles(["p/package.json", ...names.map((n) => `p/dist/${n}/i.html`)], async (root) => {
    const dirs = names.map((n) => join(root, "p", "dist", n));
    await Promise.all(dirs.map((d, i) => writeLink(d, outputFolder(d), { namespace: `n-${i}` })));
    for (const [i, d] of dirs.entries()) assert.equal((await readLink(d, outputFolder(d)))?.state.namespace, `n-${i}`);
  });
});

test("the link goes inside an output folder when its project cannot be written to", {
  skip: process.platform === "win32" || process.getuid?.() === 0 ? "needs posix permissions, not root" : false,
}, async () => {
  await withFiles(["p/package.json", "p/dist/i.html"], async (root) => {
    const dist = join(root, "p", "dist");
    await chmod(join(root, "p"), 0o555);
    try {
      const file = await writeLink(dist, outputFolder(dist), { namespace: "n-1" });
      assert.equal(file, join(dist, ".dockhold", "app.json"));
      assert.equal((await readLink(dist, outputFolder(dist)))?.state.namespace, "n-1");
    } finally {
      await chmod(join(root, "p"), 0o755);
    }
  });
});
