import { test } from "node:test";
import assert from "node:assert/strict";
import { ActionNeededError, ago, apiError, codexActionError, healthLine, startupHealthNote } from "../dist/health.js";

test("codexActionError: a login failure or a usage limit, never an MCP server's own auth log line", () => {
  const mcpOnly = 'ERROR rmcp::transport::worker: AuthRequired(www_authenticate_header: "Bearer resource_metadata=\\"https://mcp.example.com/x\\"") 401 Unauthorized';
  assert.equal(codexActionError(mcpOnly), undefined);
  assert.equal(codexActionError("error: stream disconnected before completion"), undefined);
  const login = codexActionError(`${mcpOnly}\nERROR: Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again.`);
  assert.ok(login instanceof ActionNeededError);
  assert.match(login.message, /^ChatGPT login expired or was revoked: run `codex login`.*Codex said: ERROR: Your access token/);
  assert.doesNotMatch(login.message, /rmcp/);
  assert.match(codexActionError("ERROR: You've hit your usage limit.").message, /^ChatGPT usage limit reached/);
});

test("apiError: a rejected key and a billing refusal need the user; other statuses are plain errors as before", () => {
  const b = "https://api.example.com/v1";
  assert.ok(apiError(401, "bad key", b, "X_KEY") instanceof ActionNeededError);
  assert.match(apiError(403, "nope", b, "X_KEY").message, /^API key rejected by https:\/\/api\.example\.com\/v1 \(HTTP 403\): check X_KEY/);
  assert.match(apiError(429, '{"error":"insufficient credits"}', b).message, /refused for billing \(HTTP 429\)/);
  const other = apiError(500, "boom", b);
  assert.ok(!(other instanceof ActionNeededError));
  assert.equal(other.message, "OpenAI-compatible API 500: boom");
});

test("healthLine, startupHealthNote and ago", () => {
  const now = Date.parse("2026-01-10T12:00:00Z");
  const h = { workers: {
    a: { ok: true, detail: "fine", at: "2026-01-10T09:00:00Z", source: "check" },
    b: { ok: false, detail: "API key rejected", at: "2026-01-08T12:00:00Z", lastOkAt: "2026-01-01T12:00:00Z", source: "call" },
    gone: { ok: false, detail: "old worker", at: "2026-01-08T12:00:00Z", source: "check" },
  } };
  assert.equal(ago("2026-01-10T11:59:30Z", now), "30s ago");
  assert.equal(ago("2026-01-10T11:00:00Z", now), "60m ago");
  assert.equal(healthLine("a", h, now), " · last check OK 3h ago");
  assert.equal(healthLine("b", h, now), " · ⚠️ last call failed 2d ago: API key rejected (last worked 9d ago)");
  assert.equal(healthLine("unknown", h, now), "");
  const config = { workers: { a: { provider: "codex-cli" }, b: { provider: "openai", label: "Grok" } }, roles: { scout: ["a"], reviewer: ["a"] } };
  const note = startupHealthNote(config, h, now);
  assert.match(note, /- Grok \("b"\) failed its last call 2d ago: API key rejected/);
  assert.doesNotMatch(note, /old worker/, "a worker no longer configured is not mentioned");
  assert.doesNotMatch(note, /"a"/);
  assert.equal(startupHealthNote(config, { workers: { a: h.workers.a } }, now), "");
});
