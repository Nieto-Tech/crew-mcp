#!/usr/bin/env node
// Stand-in for the Codex CLI: honors --version and `exec ... -o <file> -`.
import fs from "node:fs";
const args = process.argv.slice(2);
if (process.env.CODEX_CALLS) fs.appendFileSync(process.env.CODEX_CALLS, args.join(" ") + "\n");
if (args.includes("--version")) { console.log("codex-cli 0.0.0-fake"); process.exit(0); }
// FAKE_CODEX_LOGGED_OUT=1 answers `login status` as a real codex does with no login; "exit0" says so but exits 0.
if (args[0] === "login" && args[1] === "status") {
  if (process.env.FAKE_CODEX_LOGGED_OUT) { console.error("Not logged in"); process.exit(process.env.FAKE_CODEX_LOGGED_OUT === "exit0" ? 0 : 1); }
  console.error("Logged in using ChatGPT");
  process.exit(0);
}
// FAKE_CODEX_OLD=1 is a codex from before --ignore-user-config: it refuses the flag the way clap does.
// FAKE_CODEX_OLD=noapps knows the flag but not the "apps" feature, as codex says of any feature it doesn't know.
if (process.env.FAKE_CODEX_OLD === "1" && args.includes("--ignore-user-config")) {
  console.error("error: unexpected argument '--ignore-user-config' found\n\nUsage: codex exec [OPTIONS] [PROMPT]");
  process.exit(2);
}
if (process.env.FAKE_CODEX_OLD === "noapps" && args.includes("apps")) {
  console.error("Error: Unknown feature flag: apps");
  process.exit(1);
}
const out = args[args.indexOf("-o") + 1];
// Model names script the fake for panel tests: "slow-<ms>" answers after a delay, "fail" exits non-zero.
// CODEX_TIMES, when set, gets "start|end <model> <epoch ms>" lines so a test can see calls overlap.
const model = args.includes("-m") ? args[args.indexOf("-m") + 1] : "";
const mark = (what) => process.env.CODEX_TIMES && fs.appendFileSync(process.env.CODEX_TIMES, `${what} ${model} ${Date.now()}\n`);
mark("start");
let prompt = "";
process.stdin.on("data", (d) => (prompt += d));
process.stdin.on("end", async () => {
  if (model === "fail") { console.error(`fake codex: scripted failure${process.env.FAKE_CODEX_FAIL_EXTRA ? ` ${process.env.FAKE_CODEX_FAIL_EXTRA}` : ""}`); process.exit(1); }
  // "expired" fails as a codex whose ChatGPT login can no longer be refreshed, behind an unrelated MCP log line;
  // "limit" as one whose plan is out of usage. FAKE_CODEX_AUTH does the same for any model.
  const auth = process.env.FAKE_CODEX_AUTH || (model === "expired" || model === "limit" ? model : "");
  if (auth) {
    console.error('2026-01-01T00:00:00Z ERROR rmcp::transport::worker: AuthRequired(www_authenticate_header: "Bearer resource_metadata=\\"https://mcp.example.com/.well-known/x\\"")');
    console.error(auth === "limit"
      ? "ERROR: You've hit your usage limit. Try again later."
      : "ERROR: Your access token could not be refreshed because your refresh token has expired. Please log out and sign in again.");
    process.exit(1);
  }
  const slow = /^slow-(\d+)$/.exec(model);
  if (slow) await new Promise((r) => setTimeout(r, Number(slow[1])));
  if (!args.includes("read-only")) { console.error("expected read-only sandbox"); process.exit(3); }
  let answer;
  if (prompt.includes("Reply with exactly: OK")) {
    answer = "OK";
  } else if (prompt.includes("INDEPENDENT second opinion")) {
    answer = "## Verdict\nagree with changes: the charge path is missing a lock.\n\n## Problems\n1. `chargeInvoice` updates the balance without a row lock (src/pay.ts:3-6).\n2. Bogus reference to src/pay.ts:400.\n\n## What I would change\nLock the invoice row first.";
  } else if (prompt.includes("Reconnaissance request")) {
    answer = JSON.stringify({ summary: "codex recon: charge flow lives in src/pay.ts", files: [{ path: "src/pay.ts", why: "charge logic" }], functions: ["chargeInvoice"], coverage: [], risks: [], openQuestions: [] });
  } else {
    answer = "unexpected prompt";
  }
  if (model && answer !== "OK") answer = answer.replace("## Verdict", `## Verdict (${model})`);
  fs.writeFileSync(out, answer);
  mark("end");
  console.log("codex done");
});
