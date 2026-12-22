import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { MIN_NODE_MAJOR, oldNodeNotice } from "../src/nodeversion.js";

test("an older Node.js gets a warning that names both versions", () => {
  for (const v of ["18.19.0", "20.20.2", "21.7.3"]) {
    const notice = oldNodeNotice(v);
    assert.ok(notice?.includes(v), v);
    assert.ok(notice?.includes(`Node.js ${MIN_NODE_MAJOR} or newer`), v);
  }
});

test("a supported Node.js gets no warning", () => {
  for (const v of ["22.0.0", "24.24.0", "100.0.0"]) assert.equal(oldNodeNotice(v), null, v);
});

test("the oldest supported version is the one package.json asks for", async () => {
  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.engines.node, `>=${MIN_NODE_MAJOR}`);
});
