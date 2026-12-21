// End to end: the built `dist/index.js deploy` against a local server that
// stands in for Dockhold and records the calls it gets.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const entry = join(here, "..", "dist", "index.js");
const preload = pathToFileURL(join(here, "helpers", "stub-home.mjs")).href;
const skip = existsSync(entry) ? false : "run npm run build first";

interface Stub {
  url: string;
  created: string[]; // names of the apps created
  deployed: string[]; // the app each upload was confirmed for
}

async function withServer(use: (stub: Stub) => Promise<void>): Promise<void> {
  const stub: Stub = { url: "", created: [], deployed: [] };
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const send = (status: number, value: unknown) => res.writeHead(status).end(JSON.stringify(value));
      const source = /^\/cli\/apps\/([^/]+)\/source\/(presign|complete)$/.exec(req.url ?? "");
      if (req.url === "/cli/build") {
        stub.created.push((JSON.parse(body) as { agent_name: string }).agent_name);
        return send(200, { namespace: `app-${stub.created.length}` });
      }
      if (source?.[2] === "presign") return send(200, { upload_url: `${stub.url}/upload`, max_bytes: 1e9, auto_build_stacks: true });
      if (source?.[2] === "complete") {
        stub.deployed.push(source[1]!);
        return send(202, {});
      }
      if (req.url === "/upload") return send(200, {});
      if (req.url === "/cli/apps") {
        return send(200, { apps: stub.created.map((name, i) => ({ namespace: `app-${i + 1}`, name, status: "RUNNING" })) });
      }
      const logs = /^\/cli\/apps\/([^/]+)\/logs/.exec(req.url ?? "");
      if (logs) return send(200, { logs: `logs of ${logs[1]}` });
      send(404, {});
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  stub.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    await use(stub);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

function deployIn(cwd: string, home: string, url: string, command = "deploy"): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", preload, entry, command], {
      cwd,
      env: { ...process.env, DOCKHOLD_API_URL: url, DOCKHOLD_TOKEN: "dh_mcp_test_" + "t".repeat(28), DOCKHOLD_TEST_HOME: home },
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, out }));
  });
}

test("a rebuilt output folder deploys to the same app", { skip }, async () => {
  const work = await realpath(await mkdtemp(join(tmpdir(), "dockhold-deploy-")));
  try {
    await withServer(async (stub) => {
      const project = join(work, "my-site");
      const dist = join(project, "dist");
      const build = async (text: string) => {
        await rm(dist, { recursive: true, force: true });
        await mkdir(dist, { recursive: true });
        await writeFile(join(dist, "index.html"), text);
      };
      await mkdir(project);
      await writeFile(join(project, "package.json"), "{}\n");

      await build("one");
      const first = await deployIn(dist, work, stub.url);
      assert.equal(first.code, 0, first.out);
      assert.ok(first.out.includes(join("..", ".dockhold", "folders", "dist.json")), first.out);

      await build("two");
      const second = await deployIn(dist, work, stub.url);
      assert.equal(second.code, 0, second.out);

      assert.deepEqual(stub.created, ["my-site"], "one app, named after the project");
      assert.deepEqual(stub.deployed, ["app-1", "app-1"]);
      assert.ok(second.out.includes(`Updating app "my-site", linked in ${join("..", ".dockhold", "folders", "dist.json")}.`), second.out);
      assert.ok((await deployIn(dist, work, stub.url, "logs")).out.includes("logs of app-1"));

      // A link an older version left inside the folder is saved in the project.
      await rm(join(project, ".dockhold"), { recursive: true });
      await mkdir(join(dist, ".dockhold"));
      await writeFile(join(dist, ".dockhold", "app.json"), '{"namespace":"app-1"}');
      assert.equal((await deployIn(dist, work, stub.url)).code, 0);
      await build("three");
      assert.equal((await deployIn(dist, work, stub.url)).code, 0);
      assert.deepEqual(stub.created, ["my-site"]);
      assert.deepEqual(stub.deployed, ["app-1", "app-1", "app-1", "app-1"]);
    });
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test("a folder that is not build output keeps its link inside it", { skip }, async () => {
  const work = await realpath(await mkdtemp(join(tmpdir(), "dockhold-deploy-")));
  try {
    await withServer(async (stub) => {
      const folder = join(work, "landing");
      await mkdir(folder);
      await writeFile(join(work, "package.json"), "{}\n");
      await writeFile(join(folder, "index.html"), "x");
      assert.equal((await deployIn(folder, join(work, "home"), stub.url)).code, 0);
      assert.equal((await deployIn(folder, join(work, "home"), stub.url)).code, 0);
      assert.deepEqual(stub.created, ["landing"]);
      assert.equal((JSON.parse(await readFile(join(folder, ".dockhold", "app.json"), "utf8")) as { namespace: string }).namespace, "app-1");
      assert.ok(!existsSync(join(work, ".dockhold")));
    });
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test("the home folder is a project only with a package.json, and gives no app its name", { skip }, async () => {
  const work = await realpath(await mkdtemp(join(tmpdir(), "dockhold-deploy-")));
  try {
    await withServer(async (stub) => {
      const home = join(work, "someone");
      const dist = join(home, "dist");
      await mkdir(dist, { recursive: true });
      await writeFile(join(home, "package.json"), "{}\n");
      await writeFile(join(dist, "index.html"), "x");
      assert.equal((await deployIn(dist, home, stub.url)).code, 0);
      assert.deepEqual(stub.created, ["dist"]);
      assert.ok(existsSync(join(home, ".dockhold", "folders", "dist.json")));

      await rm(join(home, "package.json"));
      await rm(join(home, ".dockhold"), { recursive: true });
      for (const part of ["objects", "refs"]) await mkdir(join(home, ".git", part), { recursive: true });
      await writeFile(join(home, ".git", "HEAD"), "ref: refs/heads/main\n");
      await writeFile(join(home, ".gitignore"), "*\n");
      await mkdir(join(home, "proj", "dist"), { recursive: true });
      await writeFile(join(home, "proj", "package.json"), "{}\n");
      await writeFile(join(home, "proj", "dist", "index.html"), "x");
      assert.equal((await deployIn(join(home, "proj", "dist"), home, stub.url)).code, 0);
      assert.ok(existsSync(join(home, "proj", ".dockhold", "folders", "dist.json")), "a project inside it keeps its own links");
      assert.ok(!existsSync(join(home, ".dockhold")));

      // Straight in the home folder there is no project to keep the link.
      const alone = await deployIn(dist, home, stub.url);
      assert.equal(alone.code, 0);
      assert.match(alone.out, /If a new build empties the folder/);
      assert.ok(existsSync(join(dist, ".dockhold", "app.json")) && !existsSync(join(home, ".dockhold")));
    });
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test("a deploy that cannot start creates no app", { skip }, async () => {
  const work = await realpath(await mkdtemp(join(tmpdir(), "dockhold-deploy-")));
  try {
    await withServer(async (stub) => {
      const dist = join(work, "p", "dist");
      await mkdir(dist, { recursive: true });
      await writeFile(join(work, "p", "package.json"), "{}\n");
      const empty = await deployIn(dist, work, stub.url);
      assert.equal(empty.code, 1);
      assert.match(empty.out, /There is nothing to upload/);

      await writeFile(join(dist, "index.html"), "x");
      await mkdir(join(work, "p", ".dockhold", "folders"), { recursive: true });
      await writeFile(join(work, "p", ".dockhold", "folders", "dist.json"), "{,}");
      const broken = await deployIn(dist, work, stub.url);
      assert.equal(broken.code, 1);
      assert.match(broken.out, /dist\.json. Delete it/);
      assert.deepEqual(stub.created, []);

      await rm(join(work, "p", ".dockhold"), { recursive: true });
      assert.equal((await deployIn(dist, work, stub.url)).code, 0, "control: it deploys once both are fixed");
      assert.deepEqual(stub.created, ["p"]);
    });
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test("a command that stops halfway says so and fails", { skip }, async () => {
  // A request that never answers and holds nothing open: Node runs out of work.
  const stall = "data:text/javascript,globalThis.fetch=()=>new Promise(()=>{})";
  const child = spawn(process.execPath, ["--import", stall, entry, "list"], {
    env: { ...process.env, DOCKHOLD_API_URL: "http://127.0.0.1:9", DOCKHOLD_TOKEN: "dh_mcp_test_" + "t".repeat(28) },
  });
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  const code = await new Promise((resolve) => child.on("close", resolve));
  assert.equal(code, 1);
  assert.match(stderr, /stopped before it was done/);
});
