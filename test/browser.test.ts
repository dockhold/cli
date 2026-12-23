import { test } from "node:test";
import assert from "node:assert/strict";
import { isWebUrl, openerFor } from "../src/browser.js";
import { authorizeUrl } from "../src/commands/login.js";

const SHELLS = /^(cmd|cmd\.exe|powershell|powershell\.exe|pwsh|sh|bash)$/i;

test("the whole sign-in link reaches the browser, through no shell", () => {
  const url = authorizeUrl("https://app.example.com", "abc", 51234, {});
  assert.ok(url.includes("&"), "the link has more than one parameter");
  for (const platform of ["win32", "darwin", "linux"] as const) {
    const { cmd, args } = openerFor(platform, url);
    assert.doesNotMatch(cmd, SHELLS, platform);
    assert.equal(args.at(-1), url, platform);
  }
});

test("on Windows the opener is named by its full path", () => {
  assert.match(openerFor("win32", "https://app.example.com").cmd, /^[A-Za-z]:\\.*\\System32\\rundll32\.exe$/);
});

test("only a web address is opened", () => {
  for (const ok of ["https://app.example.com/x?a=1&b=2", "http://localhost:3000/"]) assert.equal(isWebUrl(ok), true, ok);
  for (const bad of ["file:///C:/x.exe", "C:\\x.exe", "javascript:alert(1)", "--help", ""]) assert.equal(isWebUrl(bad), false, bad);
});
