// The alarm that runs on GitHub (.github/alarm.mjs), against a small Veritrail on this computer.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../.github/alarm.mjs", import.meta.url));
let base, answer;
const status = (over = {}) => JSON.stringify({ components: ["website", "app", "database", "github", "mcp"].map((id) => ({ id, status: over[id] ?? "ok" })) });
const up = (url) => [200, url === "/api/status" ? status() : "ok"];
const server = createServer((req, res) => { const [code, body] = answer(req.url); res.writeHead(code); res.end(body); });
before(async () => { await new Promise((r) => server.listen(0, "127.0.0.1", r)); base = `http://127.0.0.1:${server.address().port}`; });
after(() => server.close());

const run = (env = {}) => new Promise((resolve) => {
  const p = spawn(process.execPath, [SCRIPT], { env: { PATH: process.env.PATH, ALARM_APP: base, ALARM_SITE: base, ALARM_PAUSE_MS: "5", ...env } });
  let out = ""; p.stdout.on("data", (d) => { out += d; });
  p.on("close", (code) => resolve({ code, out }));
});

test("alarm: quiet when everything answers, also when a provider is only slow", async () => {
  answer = up; assert.equal((await run()).code, 0);
  answer = (u) => (u === "/api/status" ? [200, status({ github: "degraded" })] : up(u)); assert.equal((await run()).code, 0);
});

test("alarm: one short hiccup is not an outage", async () => {
  let n = 0; answer = (u) => (u === "/login" && ++n < 3 ? [502, ""] : up(u));
  assert.equal((await run()).code, 0); assert.equal(n, 3);
});

test("alarm: goes off when the app, the database or the status answer is gone, and says which", async () => {
  answer = (u) => (u === "/login" ? [500, ""] : up(u));
  let r = await run(); assert.equal(r.code, 1); assert.match(r.out, /Sign-in page::answered 500/);
  answer = (u) => (u === "/api/status" ? [200, status({ database: "down", mcp: "down" })] : up(u));
  r = await run(); assert.equal(r.code, 1); assert.match(r.out, /down: database, mcp/);
  answer = (u) => (u === "/api/status" ? [200, "<html>"] : up(u)); assert.equal((await run()).code, 1);
  r = await run({ ALARM_APP: "http://127.0.0.1:1", ALARM_SITE: "http://127.0.0.1:1" });
  assert.equal(r.code, 1); assert.equal(r.out.match(/::error/g).length, 3);
});

test("alarm: can be set off on purpose", async () => {
  answer = up; const r = await run({ ALARM_TEST: "true" });
  assert.equal(r.code, 1); assert.match(r.out, /nothing is wrong/);
});
