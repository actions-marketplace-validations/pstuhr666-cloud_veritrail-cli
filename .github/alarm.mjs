// Is Veritrail up? Asked from GitHub, because a check inside the app is silent when the app itself is down.
// Reads public pages only: no key, no sign-in. One failed try is not an outage: it must fail three times in a row.
import { appendFileSync } from "node:fs";

const APP = process.env.ALARM_APP ?? "https://app.veritrail.eu";
const SITE = process.env.ALARM_SITE ?? "https://veritrail.eu";
const PAUSE = Number(process.env.ALARM_PAUSE_MS ?? 30_000), TRIES = 3;

const get = async (url) => {
  const r = await fetch(url, { signal: AbortSignal.timeout(20_000), headers: { "user-agent": "veritrail-alarm" } });
  if (!r.ok) throw new Error(`answered ${r.status}`);
  return r;
};
const CHECKS = {
  "The website": async () => { await get(`${SITE}/`); },
  "Sign-in page": async () => { await get(`${APP}/login`); },
  "The app's own status": async () => {
    const { components } = await (await get(`${APP}/api/status`)).json();
    // The website has its own check above.
    const down = components.filter((c) => c.status === "down" && c.id !== "website").map((c) => c.id);
    if (down.length) throw new Error(`down: ${down.join(", ")}`);
  },
};

async function check([name, run]) {
  let why = "";
  for (let i = 1; i <= TRIES; i++) {
    try { await run(); return { name, ok: true }; } catch (e) { why = e.cause?.code ?? e.message; }
    if (i < TRIES) await new Promise((r) => setTimeout(r, PAUSE));
  }
  return { name, ok: false, why };
}

const results = await Promise.all(Object.entries(CHECKS).map(check));
if (process.env.ALARM_TEST === "true") results.push({ name: "Test of the alarm", ok: false, why: "started by hand, nothing is wrong" });
for (const r of results) {
  console.log(r.ok ? `ok    ${r.name}` : `::error title=${r.name}::${r.why}`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `- ${r.ok ? "✅" : "❌"} ${r.name}${r.ok ? "" : `: ${r.why}`}\n`);
}
process.exitCode = results.every((r) => r.ok) ? 0 : 1;
