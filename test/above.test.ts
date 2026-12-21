// Deploying a folder inside a git repository: the pack must hold what git
// itself keeps. Each layout is packed, then compared with what
// `git ls-files --others --exclude-standard` lists in the same folder.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { list } from "tar";
import { rulesAbove } from "../src/above.js";
import { NothingToUpload, packDirectory } from "../src/pack.js";
import { leftOutNotice } from "../src/commands/deploy.js";

const needsGit = { skip: spawnSync("git", ["--version"]).status === 0 ? false : "git is not installed" };

// The person's own git settings must not change what git answers here.
const gitEnv: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
for (const name of Object.keys(gitEnv)) {
  if (/^GIT_(DIR|WORK_TREE|INDEX_FILE|PREFIX)$/.test(name)) delete gitEnv[name];
}

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", args, { cwd, env: gitEnv, encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
}

type Tree = Record<string, string>;

async function withTree(tree: Tree, use: (root: string) => Promise<void>): Promise<void> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "dockhold-above-")));
  try {
    for (const [rel, content] of Object.entries(tree)) {
      await mkdir(dirname(join(root, rel)), { recursive: true });
      await writeFile(join(root, rel), content);
    }
    await use(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function packedFiles(dir: string): Promise<string[]> {
  let result;
  try {
    result = await packDirectory(dir);
  } catch (e) {
    if (e instanceof NothingToUpload) return [];
    throw e;
  }
  const names: string[] = [];
  await list({
    file: result.archivePath,
    onentry: (e) => {
      if (e.type === "File") names.push(e.path.replace(/^\.\//, ""));
    },
  });
  await rm(dirname(result.archivePath), { recursive: true, force: true });
  return names.sort();
}

function gitFiles(dir: string): string[] {
  return git(dir, "ls-files", "-z", "--others", "--exclude-standard").split("\0").filter(Boolean).sort();
}

const layouts: { name: string; folder: string; tree: Tree; out: string[] }[] = [
  {
    name: "a rule at the top reaches a project two folders down",
    folder: "apps/web",
    tree: { ".gitignore": "*.log\nlocal/\n", "apps/web/a.log": "", "apps/web/local/x.txt": "", "apps/web/src/b.log": "", "apps/web/i.js": "" },
    out: ["a.log", "local/x.txt", "src/b.log"],
  },
  {
    name: "rules written with a path from the top",
    folder: "apps/web",
    tree: {
      ".gitignore": "/apps/web/one.txt\napps/*/two.txt\n**/web/three.txt\n/four.txt\napps/**/five.txt\n",
      "apps/web/one.txt": "", "apps/web/two.txt": "", "apps/web/three.txt": "", "apps/web/four.txt": "", "apps/web/s/five.txt": "", "apps/web/s/one.txt": "",
    },
    out: ["one.txt", "s/five.txt", "three.txt", "two.txt"],
  },
  {
    name: "a folder between the top and the project",
    folder: "apps/web",
    tree: { "apps/.gitignore": "/web/a.txt\nb.txt\n/c.txt\n", "apps/web/a.txt": "", "apps/web/b.txt": "", "apps/web/c.txt": "", "apps/web/i.js": "" },
    out: ["a.txt", "b.txt"],
  },
  {
    name: "a deeper file wins over the ones above it",
    folder: "apps/web",
    tree: {
      ".gitignore": "*.txt\n*.md\n", "apps/.gitignore": "!keep.txt\n", "apps/web/.gitignore": "keep.txt\n!r.md\n", "apps/web/s/.gitignore": "!keep.txt\n",
      "apps/web/keep.txt": "", "apps/web/r.md": "", "apps/web/o.md": "", "apps/web/s/keep.txt": "", "apps/web/s/o.txt": "",
    },
    out: ["keep.txt", "o.md", "s/o.txt"],
  },
  {
    name: "a folder a deeper file brings back keeps its contents",
    folder: "web",
    tree: { ".gitignore": "gen/\n", "web/.gitignore": "!gen/\n", "web/gen/a.js": "", "web/gen/b/c.js": "", "web/i.js": "" },
    out: [],
  },
  {
    name: "an allow-list at the top",
    folder: "web",
    tree: { ".gitignore": "*\n!*/\n!*.js\n", "web/a.js": "", "web/notes.txt": "", "web/s/b.js": "", "web/s/c.txt": "" },
    out: ["notes.txt", "s/c.txt"],
  },
  {
    name: "an allow-list at the top, for a folder with an output name",
    folder: "public",
    tree: { ".gitignore": "*\n!*/\n!*.js\n", "public/a.js": "", "public/notes.txt": "" },
    out: ["notes.txt"],
  },
  {
    name: "a rule for some of a folder with an output name",
    folder: "public",
    tree: { ".gitignore": "public/d*\n", "public/dump.txt": "", "public/drafts/x.md": "", "public/index.html": "" },
    out: ["drafts/x.md", "dump.txt"],
  },
  {
    name: "an allow-list for a folder inside one with an output name",
    folder: "build/site",
    tree: { ".gitignore": "/build/site/*\n!/build/site/src/\n", "build/site/src/a.js": "", "build/site/notes.txt": "" },
    out: ["notes.txt"],
  },
  {
    name: "an allow-list for the project folder",
    folder: "web",
    tree: { ".gitignore": "/web/*\n!/web/src/\n", "web/src/a.js": "", "web/notes.txt": "" },
    out: ["notes.txt"],
  },
  {
    name: "folder names that look like patterns, a byte order mark and CRLF",
    folder: "[a] b/#c",
    tree: { ".gitignore": "﻿x.txt\r\n/\\[a\\] b/#c/y.txt\r\n", "[a] b/#c/x.txt": "", "[a] b/#c/y.txt": "", "[a] b/#c/z.txt": "" },
    out: ["x.txt", "y.txt"],
  },
];

for (const { name, folder, tree, out } of layouts) {
  test(`packs what git keeps: ${name}`, needsGit, async () => {
    await withTree(tree, async (root) => {
      git(root, "init", "-q");
      const dir = join(root, folder);
      const packed = await packedFiles(dir);
      assert.deepEqual(packed, gitFiles(dir));
      const all = Object.keys(tree).filter((p) => p.startsWith(`${folder}/`)).map((p) => p.slice(folder.length + 1));
      assert.deepEqual(all.filter((p) => !packed.includes(p)).sort(), out, "control: this is what the rules leave out");
    });
  });
}

// mulberry32: a small seeded generator, so a failing layout can be run again.
function random(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomTree(seed: number): Tree {
  const next = random(seed);
  const pick = <T>(from: T[]): T => from[Math.floor(next() * from.length)]!;
  const names = ["a", "b", "c", "x.log", "y.txt"];
  const line = (): string => {
    const parts = Array.from({ length: 1 + Math.floor(next() * 3) }, () => pick([...names, ...names, "*", "**", "*.log", "?", "[ab]"]));
    return (next() < 0.35 ? "!" : "") + (next() < 0.3 ? "/" : "") + parts.join("/") + (next() < 0.3 ? "/" : "");
  };
  const lines = (): string => Array.from({ length: 1 + Math.floor(next() * 4) }, line).join("\n") + "\n";
  const tree: Tree = { "a/b/y.txt": "", "a/b/c/x.log": "" };
  for (const dir of ["", "a/", "a/b/", "a/b/c/", "a/b/a/"]) {
    for (const file of ["x.log", "y.txt", "z"]) if (next() < 0.7) tree[dir + file] = "";
    if (next() < 0.6) tree[`${dir}.gitignore`] = lines();
  }
  if (next() < 0.3) tree[".git/info/exclude"] = lines();
  return tree;
}

// DOCKHOLD_TEST_LAYOUTS raises the count for a longer run by hand.
const RANDOM_LAYOUTS = Number(process.env.DOCKHOLD_TEST_LAYOUTS ?? 150);

test("packs what git keeps: random layouts", needsGit, async () => {
  let compared = 0;
  for (let seed = 1; seed <= RANDOM_LAYOUTS; seed++) {
    const tree = randomTree(seed);
    await withTree(tree, async (root) => {
      git(root, "init", "-q");
      assert.deepEqual(await packedFiles(root), gitFiles(root), `seed ${seed}, from the top: ${JSON.stringify(tree)}`);
      const dir = join(root, "a", "b");
      const ignored = spawnSync("git", ["check-ignore", "-q", "a/b"], { cwd: root, env: gitEnv }).status === 0;
      const seen = `seed ${seed}: ${JSON.stringify(tree)}`;
      assert.equal(rulesAbove(dir).leavesOutFolder, ignored, seen);
      if (ignored) return;
      compared++;
      assert.deepEqual(await packedFiles(dir), gitFiles(dir), seen);
    });
  }
  assert.ok(compared > RANDOM_LAYOUTS / 3, `control: ${compared} layouts were compared`);
});

test("a build output folder git leaves out is packed, less what single-file rules leave out", needsGit, async () => {
  for (const rule of ["dist", "dist/", "/web/dist", "web/dist/", "web/dist/*\n!web/dist/.gitkeep", "web/dist/**", "**/dist/"]) {
    await withTree(
      { ".gitignore": `${rule}\n*.map\n/web/dist/notes.txt\n`, "web/dist/index.html": "", "web/dist/assets/a.js": "", "web/dist/assets/a.js.map": "", "web/dist/notes.txt": "" },
      async (root) => {
        git(root, "init", "-q");
        const dir = join(root, "web", "dist");
        assert.deepEqual(await packedFiles(dir), ["assets/a.js", "index.html"], rule);
        assert.equal(rulesAbove(dir).leavesOutFolder, true, rule);
      },
    );
  }
});

test("only a rule that covers everything is set aside for a folder git leaves out", needsGit, async () => {
  const cases: { rules: string; folder: string; files: string[]; packed: string[] }[] = [
    { rules: "dist/\n*-*\nd*.sql\n*e\n", folder: "web/dist", files: ["index.html", "a-b.txt", "dump.sql", "e"], packed: ["index.html"] },
    { rules: "/web/dist/*\n*e\n?\n.w*\n", folder: "web/dist", files: ["index.html", "notes.txt", "one"], packed: ["index.html", "notes.txt"] },
    { rules: "*-gen\n", folder: "web-gen", files: ["index.html", "a-gen", "s/b-gen"], packed: ["index.html"] },
    { rules: "dist/\n*.map\n!keep.map\n", folder: "web/dist", files: ["index.html", "a.map", "keep.map"], packed: ["index.html", "keep.map"] },
  ];
  for (const { rules, folder, files, packed } of cases) {
    const tree = Object.fromEntries(files.map((f) => [`${folder}/${f}`, ""]));
    await withTree({ ".gitignore": rules, ...tree }, async (root) => {
      git(root, "init", "-q");
      assert.equal(rulesAbove(join(root, folder)).leavesOutFolder, true, rules);
      assert.deepEqual(await packedFiles(join(root, folder)), packed, rules);
    });
  }
});

test("the repository's info/exclude counts, below every .gitignore", needsGit, async () => {
  const tree = { ".gitignore": "!b.txt\n", "a.txt": "", "b.txt": "", "web/a.txt": "", "web/b.txt": "", "web/c.txt": "" };
  await withTree(tree, async (root) => {
    git(root, "init", "-q");
    await mkdir(join(root, ".git", "info"), { recursive: true });
    await writeFile(join(root, ".git", "info", "exclude"), "a.txt\nb.txt\n");
    for (const dir of [root, join(root, "web")]) {
      assert.deepEqual(await packedFiles(dir), gitFiles(dir));
      assert.ok(!(await packedFiles(dir)).includes("a.txt") && (await packedFiles(dir)).includes("b.txt"), "control");
    }
  });
});

test("the pack names what only the rules above left out", needsGit, async () => {
  const tree = { ".gitignore": "lib/\n*.log\n", "web/.gitignore": "own.log\n", "web/lib/a.js": "", "web/a.log": "", "web/own.log": "", "web/i.js": "" };
  await withTree(tree, async (root) => {
    git(root, "init", "-q");
    const result = await packDirectory(join(root, "web"));
    await rm(dirname(result.archivePath), { recursive: true, force: true });
    assert.deepEqual(result.leftOutFromAbove, ["a.log", "lib/"]);
    const notice = leftOutNotice(result.leftOutFromAbove) ?? "";
    assert.ok(notice.includes(": a.log, lib/."), notice);
    assert.equal(leftOutNotice([]), null);
    // The way back it names works, for a folder too.
    await writeFile(join(root, "web", ".dockholdignore"), "!lib/\n");
    assert.ok((await packedFiles(join(root, "web"))).includes("lib/a.js"));
  });
});

test("a folder below a folder git leaves out is packed too", needsGit, async () => {
  await withTree({ ".gitignore": "/dist\n*.map\n", "dist/.gitignore": "*\n", "dist/client/i.html": "", "dist/client/i.map": "" }, async (root) => {
    git(root, "init", "-q");
    assert.deepEqual(await packedFiles(join(root, "dist", "client")), ["i.html"]);
  });
});

test("rules above count up to the top of the repository and no further", needsGit, async () => {
  const tree = { ".gitignore": "a.txt\n", "repo/.gitignore": "b.txt\n", "repo/web/a.txt": "", "repo/web/b.txt": "", "repo/web/c.txt": "" };
  await withTree(tree, async (root) => {
    const dir = join(root, "repo", "web");
    assert.deepEqual(await packedFiles(dir), ["a.txt", "b.txt", "c.txt"], "no repository: git reads nothing above");
    git(join(root, "repo"), "init", "-q");
    assert.deepEqual(await packedFiles(dir), ["a.txt", "c.txt"]);
    assert.deepEqual(gitFiles(dir), ["a.txt", "c.txt"]);
    await mkdir(join(dir, ".git"));
    assert.deepEqual(await packedFiles(dir), ["a.txt", "c.txt"], "an empty .git folder is not a repository");
    await rm(join(dir, ".git"), { recursive: true });
    git(dir, "init", "-q");
    assert.deepEqual(await packedFiles(dir), ["a.txt", "b.txt", "c.txt"], "a repository inside another stands alone");
  });
});

test("rules above count in a linked worktree", needsGit, async () => {
  await withTree({ "main/.gitignore": "b.txt\n", "main/web/c.txt": "" }, async (root) => {
    const main = join(root, "main");
    git(main, "init", "-q");
    git(main, "add", ".");
    git(main, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "x");
    git(main, "worktree", "add", "-q", join(root, "linked"));
    const dir = join(root, "linked", "web");
    await writeFile(join(main, ".git", "info", "exclude"), "d.txt\n");
    await writeFile(join(dir, "b.txt"), "");
    await writeFile(join(dir, "d.txt"), "");
    assert.deepEqual(await packedFiles(dir), ["c.txt"]);
  });
});

test("a .dockholdignore wins over the rules above, and is written from the deployed folder", needsGit, async () => {
  const tree = {
    ".gitignore": "*.txt\n", "web/.dockholdignore": "﻿/extra.js\n!/a.txt\n", "web/a.txt": "", "web/s/a.txt": "", "web/extra.js": "", "web/s/extra.js": "",
  };
  await withTree(tree, async (root) => {
    git(root, "init", "-q");
    assert.deepEqual(await packedFiles(join(root, "web")), [".dockholdignore", "a.txt", "s/extra.js"]);
  });
});

test("no rule above brings back an env file or a value file", needsGit, async () => {
  await withTree({ ".gitignore": "!.env\n!prod.env\n!*\n", "web/.env": "K=v\n", "web/prod.env": "K=v\n", "web/i.js": "" }, async (root) => {
    git(root, "init", "-q");
    assert.deepEqual(await packedFiles(join(root, "web")), ["i.js"]);
  });
});

test("a folder with nothing left to upload says so", needsGit, async () => {
  await withTree({ ".gitignore": "*.txt\n", "web/a.txt": "" }, async (root) => {
    git(root, "init", "-q");
    await assert.rejects(packDirectory(join(root, "web")), NothingToUpload);
  });
});

test("the folder is found through a symbolic link", { skip: needsGit.skip || (process.platform === "win32" ? "links" : false) }, async () => {
  await withTree({ "repo/.gitignore": "a.txt\n", "repo/web/a.txt": "", "repo/web/b.txt": "" }, async (root) => {
    git(join(root, "repo"), "init", "-q");
    await symlink(join(root, "repo", "web"), join(root, "link"));
    assert.deepEqual(rulesAbove(join(root, "link")), rulesAbove(join(root, "repo", "web")));
    assert.equal(rulesAbove(join(root, "link")).base, "web");
  });
});
