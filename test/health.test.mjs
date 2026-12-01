import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ActionNeededError, ago, apiError, codexActionError, healthLine, readHealth, recordHealth, redactSecrets, startupHealthNote, workerIdentity } from "../dist/health.js";

const LOGIN = "ERROR: Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again.";

test("codexActionError: Codex's own login or usage-limit error, at the end of stderr", () => {
  const mcp = '2026-01-01T00:00:00Z ERROR rmcp::transport::worker: AuthRequired(www_authenticate_header: "Bearer x") 401 Unauthorized';
  const login = codexActionError(`${mcp}\n${LOGIN}\n`);
  assert.ok(login instanceof ActionNeededError);
  assert.match(login.message, /^ChatGPT login expired or was revoked: run `codex login`.*Codex said: ERROR: Your access token/);
  assert.match(codexActionError("2026-01-01T00:00:00Z ERROR codex_core::auth: refresh token request failed: invalid_grant").message, /^ChatGPT login expired/);
  assert.match(codexActionError("ERROR: You've hit your usage limit. Try again later.").message, /^ChatGPT usage limit reached/);
});

test("codexActionError: never from the transcript, an MCP server, a bare 401, or an error line long before the end", () => {
  // codex echoes the prompt to stderr: a review of refresh-token code, then an unrelated failure.
  const transcript = "user\nReview the refresh token handler; users must sign in again when it fails.\nERROR: stream disconnected before completion";
  assert.equal(codexActionError(transcript), undefined);
  assert.equal(codexActionError('2026-01-01T00:00:00Z ERROR rmcp::transport::worker: AuthRequired 401 Unauthorized, sign in again'), undefined);
  assert.equal(codexActionError("ERROR: request failed: 401 Unauthorized"), undefined, "a bare 401 can be any tool's");
  const early = [LOGIN, ...Array.from({ length: 20 }, (_, i) => `transcript line ${i}`), "ERROR: stream disconnected"].join("\n");
  assert.equal(codexActionError(early), undefined, "only the last lines are Codex's verdict");
});

test("apiError: 401, a 403 about the key, and explicit billing need the user; anything else stays a plain error", () => {
  const b = "https://api.example.com/v1";
  const action = (status, body) => apiError(status, body, b, "X_KEY") instanceof ActionNeededError;
  assert.match(apiError(401, "Incorrect API key", b, "X_KEY").message, /^API key rejected by https:\/\/api\.example\.com\/v1 \(HTTP 401\): check X_KEY/);
  assert.ok(action(403, '{"error":"Invalid API key"}'));
  assert.ok(!action(403, '{"error":"The model grok-9 is not available for your team"}'), "403 for model access is not the key");
  assert.match(apiError(402, "Payment Required", b).message, /refused for billing \(HTTP 402\)/);
  assert.match(apiError(429, '{"error":"Your team has insufficient credits"}', b).message, /refused for billing \(HTTP 429\)/);
  assert.ok(!action(429, "Too many requests"), "a plain rate limit passes");
  assert.ok(!action(400, '{"error":"Invalid field: billing_address"}'), "the word billing alone is not a billing refusal");
  assert.equal(apiError(500, "boom", b).message, "OpenAI-compatible API 500: boom");
});

test("health records belong to the worker as configured; a changed endpoint or key drops an old failure", () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "crew-health-unit-")), "health.json");
  const grok = { provider: "openai", baseUrl: "https://api.example.com/v1", apiKeyEnv: "X_KEY", label: "Grok" };
  recordHealth("grok", grok, true, "key accepted", "check", file);
  const okAt = readHealth(file).workers.grok.at;
  recordHealth("grok", grok, false, "API key rejected", "call", file);
  const r = readHealth(file).workers.grok;
  assert.deepEqual([r.ok, r.lastOkAt, r.worker], [false, okAt, workerIdentity(grok)]);
  assert.match(healthLine("grok", grok, readHealth(file)), /⚠️ last call failed \d+s ago: API key rejected \(last worked \d+s ago\)/);

  const moved = { ...grok, baseUrl: "https://other.example.com/v1" };
  assert.equal(healthLine("grok", moved, readHealth(file)), "", "a record about another endpoint says nothing");
  const config = (w) => ({ workers: { grok: w }, roles: { scout: ["grok"], reviewer: ["grok"] } });
  assert.match(startupHealthNote(config(grok), readHealth(file)), /- Grok \("grok"\) failed its last call \d+s ago: API key rejected/);
  assert.equal(startupHealthNote(config(moved), readHealth(file)), "");
  assert.equal(startupHealthNote(config({ ...grok, apiKeyEnv: "NEW_KEY" }), readHealth(file)), "", "a new key variable too");
  recordHealth("grok", moved, false, "still bad", "check", file);
  assert.equal(readHealth(file).workers.grok.lastOkAt, undefined, "when the old endpoint last worked says nothing about the new one");
});

test("healthLine, startupHealthNote and ago", () => {
  const now = Date.parse("2026-01-10T12:00:00Z");
  const a = { provider: "codex-cli" };
  const b = { provider: "openai", label: "Grok", apiKeyEnv: "K" };
  const h = { workers: {
    a: { ok: true, detail: "fine", at: "2026-01-10T09:00:00Z", source: "check", worker: workerIdentity(a) },
    b: { ok: false, detail: "API key rejected", at: "2026-01-08T12:00:00Z", lastOkAt: "2026-01-01T12:00:00Z", source: "call", worker: workerIdentity(b) },
    gone: { ok: false, detail: "old worker", at: "2026-01-08T12:00:00Z", source: "check", worker: "openai||" },
  } };
  assert.equal(ago("2026-01-10T11:59:30Z", now), "30s ago");
  assert.equal(ago("2026-01-10T11:00:00Z", now), "60m ago");
  assert.equal(healthLine("a", a, h, now), " · last check OK 3h ago");
  assert.equal(healthLine("b", b, h, now), " · ⚠️ last call failed 2d ago: API key rejected (last worked 9d ago)");
  assert.equal(healthLine("unknown", a, h, now), "");
  const config = { workers: { a, b }, roles: { scout: ["a"], reviewer: ["a"] } };
  const note = startupHealthNote(config, h, now);
  assert.match(note, /- Grok \("b"\) failed its last call 2d ago: API key rejected/);
  assert.doesNotMatch(note, /old worker/, "a worker no longer configured is not mentioned");
  assert.doesNotMatch(note, /"a"/);
  assert.equal(startupHealthNote(config, { workers: { a: h.workers.a } }, now), "");
});

test("redactSecrets: masks the worker's own key, key-shaped tokens, bearer tokens and JWTs, and leaves ordinary text alone", () => {
  process.env.CREW_TEST_REDACT_KEY = "plain-custom-key-7f3a";
  try {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJl";
    const text = `key plain-custom-key-7f3a; sk-proj-AbC123xyz789; xai-QwErTy12345678; Bearer abc.def-ghi_jkl; ${jwt}; ${"a1".repeat(24)}`;
    const out = redactSecrets(text, "CREW_TEST_REDACT_KEY");
    for (const secret of ["plain-custom-key-7f3a", "sk-proj-AbC123xyz789", "xai-QwErTy12345678", "abc.def-ghi_jkl", jwt, "a1".repeat(24)]) {
      assert.ok(!out.includes(secret), `${secret} is masked: ${out}`);
    }
    assert.equal(out.match(/\[redacted\]/g).length, 6);
    const plain = 'Incorrect API key provided: sk-proj-****abcd. You can find your API key at https://platform.openai.com/account/api-keys. Bearer x';
    assert.equal(redactSecrets(plain), plain, "a key the provider already masked, a URL and short words are left alone");
  } finally {
    delete process.env.CREW_TEST_REDACT_KEY;
  }
});

test("apiError and codexActionError never quote a key or token back", () => {
  process.env.CREW_TEST_ECHO_KEY = "echoed-secret-value-42";
  try {
    const rejected = apiError(401, '{"error":"Key echoed-secret-value-42 is not valid"}', "https://api.x.ai/v1", "CREW_TEST_ECHO_KEY");
    assert.ok(rejected instanceof ActionNeededError);
    assert.ok(!rejected.message.includes("echoed-secret-value-42"), rejected.message);
    assert.match(rejected.message, /Server said: .*\[redacted\]/);
    const plain = apiError(500, "upstream failed for token xai-AbCdEf123456789", "https://api.x.ai/v1", "CREW_TEST_ECHO_KEY");
    assert.ok(!plain.message.includes("xai-AbCdEf123456789"), plain.message);
  } finally {
    delete process.env.CREW_TEST_ECHO_KEY;
  }
  const login = codexActionError("ERROR: refresh token rt_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmn expired, sign in again\n");
  assert.ok(login && !login.message.includes("rt_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmn"), login?.message);
});

test("recordHealth stores no key and writes the file owner-only", () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "crew-health-redact-")), "health.json");
  process.env.CREW_TEST_STORE_KEY = "stored-secret-value-99";
  try {
    const w = { provider: "openai", baseUrl: "https://api.x.ai/v1", apiKeyEnv: "CREW_TEST_STORE_KEY", model: "m" };
    recordHealth("grok", w, false, "API key rejected. Server said: bad key stored-secret-value-99", "call", file);
    assert.ok(!fs.readFileSync(file, "utf8").includes("stored-secret-value-99"));
    assert.match(readHealth(file).workers.grok.detail, /\[redacted\]/);
    if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600, "owner-only: it quotes provider errors"); // no POSIX modes on Windows
  } finally {
    delete process.env.CREW_TEST_STORE_KEY;
  }
});
