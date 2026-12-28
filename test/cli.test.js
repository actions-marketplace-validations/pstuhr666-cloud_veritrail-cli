// The command line itself: version, help, and options nobody knows. Run: node --test test/*.test.js
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { VERSION } from "../src/scan.js";

const BIN = fileURLToPath(new URL("../bin/veritrail.js", import.meta.url));
const json = (p) => JSON.parse(readFileSync(new URL(p, import.meta.url), "utf8"));
const LOG = 'export function hi(user) { console.log("hi", user.email); }\n';
function folder(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "vt-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, "app.js"), LOG);
  return { dir, run: (...a) => { const r = spawnSync(process.execPath, [BIN, ...a], { cwd: dir, encoding: "utf8", input: "" }); return { code: r.status, out: r.stdout, err: r.stderr, files: readdirSync(dir).sort() }; } };
}

test("package, plugin and scanner have the same version, and the examples point at it", () => {
  const v = json("../package.json").version, read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
  assert.equal(VERSION, v);
  assert.equal(json("../.claude-plugin/plugin.json").version, v);
  for (const f of ["../README.md", "../ci/github-actions.yml"]) assert.match(read(f), new RegExp(`veritrail-cli@v${v.replaceAll(".", "\\.")}\\s`), f);
  for (const f of ["../README.md", "../ci/Jenkinsfile", "../ci/azure-pipelines.yml", "../ci/bitbucket-pipelines.yml", "../ci/gitlab-ci.yml"])
    for (const [, major] of read(f).matchAll(/npx --yes veritrail-cli@(\S+)/g)) assert.equal(major, v.split(".")[0], f);
});

test("--version prints the version and --help the usage: nothing is scanned or written", (t) => {
  const { run } = folder(t);
  for (const a of ["--version", "-v", "version"]) assert.deepEqual(run(a), { code: 0, out: VERSION + "\n", err: "", files: ["app.js"] }, a);
  for (const a of [["--help"], ["-h"], ["help"], ["scan", "--help"], ["check", "-h"]]) {
    const r = run(...a);
    assert.equal(r.code, 0); assert.match(r.out, /^Usage: npx veritrail-cli scan/); assert.deepEqual(r.files, ["app.js"]);
  }
});

test("an unknown option, value or command stops with exit 2 and writes nothing", (t) => {
  const { run } = folder(t);
  for (const [a, says] of [
    [["scan", "--no-wirte"], /Unknown option for scan: --no-wirte/], [["--jsn"], /Unknown option for scan: --jsn/],
    [["scan", "--fail-on=warn"], /--fail-on\. Put a space/], [["scan", "--fail-on", "warning"], /--fail-on is risk, warn, info or never/],
    [["scan", "--fail-on"], /--fail-on needs a value/], [["scan", "--fail-on", "--json"], /--fail-on needs a value/],
    [["check", "--no-write"], /Unknown option for check/], [["scna"], /Unknown command: scna/],
  ]) { const r = run(...a); assert.equal(r.code, 2, a.join(" ")); assert.match(r.err, says); assert.equal(r.out, ""); assert.deepEqual(r.files, ["app.js"]); }
});

test("every documented option still works, and scan is the default command", (t) => {
  const { run } = folder(t);
  assert.equal(run("--no-write").code, 1);
  assert.equal(run("scan", ".", "--no-write", "--fail-on", "never", "--show-ignored").code, 0);
  assert.equal(JSON.parse(run("scan", "--no-write", "--json").out).findings[0].rule, "VT-LOG-001");
  assert.equal(JSON.parse(run("scan", "--no-write", "--sarif", "-").out).version, "2.1.0");
  assert.deepEqual(run("scan", "--sarif", "--no-write").files, ["app.js", "veritrail.sarif"]);
  assert.ok(run("scan", "--upload", "--project", "acme", "--dry-run", "--no-write").out.includes('"acme"'));
  assert.ok(run("scan", "--out", "map.yaml").files.includes("map.yaml"));
});

test("an editor hook with an option it does not know stays silent", (t) => {
  assert.equal(folder(t).run("check", "--hook", "claude", "--new-thing").code, 0);
});
