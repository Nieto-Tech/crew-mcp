import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CrewConfig, WorkerConfig } from "./config.js";
import { log } from "./log.js";

/**
 * Worker health: whether each cloud worker's login or API key last worked, kept in a small state file so the next
 * Claude session can say so when it connects, before a review fails on it. Written by `nieto-crew check` (a real
 * request to each worker, run daily by a timer) and by real calls: a success marks the worker OK, and a failure that
 * needs the user to act (an expired login, a rejected key, no credits) marks it failed. Passing trouble (a timeout, a
 * dropped connection) is never recorded: it would warn every new session about something already gone.
 */

/** A failure only the user can fix: a login, a key, a bill. Recorded in the health file; the role falls through. */
export class ActionNeededError extends Error {}

export interface WorkerHealth {
  ok: boolean;
  /** What worked, or what failed and the fix. */
  detail: string;
  /** When this result was recorded (ISO). */
  at: string;
  /** When the worker last worked (ISO), kept across failures. */
  lastOkAt?: string;
  /** "check": `nieto-crew check`; "call": a real crew call. */
  source: "check" | "call";
  /** Which worker this was about (provider, endpoint, key variable); a record for another one is ignored. */
  worker: string;
}

export interface HealthFile {
  workers: Record<string, WorkerHealth>;
}

/**
 * What a health record is about. Change the provider, the endpoint or the key variable under the same name and an old
 * failure no longer applies. The codex binary is left out: crew may find it off PATH, and the login is the same.
 */
export function workerIdentity(w: WorkerConfig): string {
  return [w.provider, (w.baseUrl || "").replace(/\/$/, ""), w.apiKeyEnv || ""].join("|");
}

export function healthPath(): string {
  return path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state"), "crew", "health.json");
}

export function readHealth(file = healthPath()): HealthFile {
  try {
    const h = JSON.parse(fs.readFileSync(file, "utf8"));
    if (h && typeof h.workers === "object" && h.workers) return h;
  } catch {
    // Missing or unreadable: no health known yet.
  }
  return { workers: {} };
}

/** The record for this worker as configured now, or undefined when there is none or it was about another worker. */
function current(h: HealthFile, name: string, w: WorkerConfig): WorkerHealth | undefined {
  const r = Object.hasOwn(h.workers, name) ? h.workers[name] : undefined;
  return r && r.worker === workerIdentity(w) ? r : undefined;
}

/**
 * Provider text quoted in an error can echo a key or token back, and that text is shown to Claude, kept in the health
 * file and replayed to every new session. So it is masked first: the worker's own key wherever it appears, and
 * anything shaped like an API key, a bearer token, a JWT or a long opaque token.
 */
const SECRET_RES = [
  /\b(?:sk|xai|gsk|pk|rk)-[A-Za-z0-9_-]{8,}/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g,
  /\b[A-Za-z0-9_-]{40,}/g,
];

export function redactSecrets(text: string, keyEnv?: string): string {
  const key = keyEnv ? process.env[keyEnv] : undefined;
  let out = key && key.length >= 8 ? text.split(key).join("[redacted]") : text;
  for (const re of SECRET_RES) out = out.replace(re, "[redacted]");
  return out;
}

/**
 * Record one worker's result. Never throws: health must not break a review. Written whole through a temp file and a
 * rename, so a reader never sees half a file; two processes writing at once can lose one update, which the next check
 * or call puts right.
 */
export function recordHealth(name: string, w: WorkerConfig, ok: boolean, detail: string, source: WorkerHealth["source"], file = healthPath()): void {
  try {
    const h = readHealth(file);
    const at = new Date().toISOString();
    const prev = current(h, name, w);
    h.workers[name] = {
      ok, detail: redactSecrets(detail, w.apiKeyEnv), at, source, worker: workerIdentity(w),
      ...(ok ? { lastOkAt: at } : prev?.lastOkAt ? { lastOkAt: prev.lastOkAt } : {}),
    };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(h, null, 2) + "\n", { mode: 0o600 }); // owner-only: it quotes provider errors
    fs.renameSync(tmp, file);
  } catch (e: any) {
    log(`health not recorded: ${e?.message || e}`);
  }
}

export function ago(iso: string, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 90) return `${s}s ago`;
  if (s < 90 * 60) return `${Math.round(s / 60)}m ago`;
  if (s < 36 * 3600) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

/** One line for crew_status: when the worker last worked, or how it last failed. Empty when nothing is known. */
export function healthLine(name: string, w: WorkerConfig, h = readHealth(), now = Date.now()): string {
  const r = current(h, name, w);
  if (!r) return "";
  if (r.ok) return ` · last ${r.source} OK ${ago(r.at, now)}`;
  return ` · ⚠️ last ${r.source} failed ${ago(r.at, now)}: ${r.detail}${r.lastOkAt ? ` (last worked ${ago(r.lastOkAt, now)})` : ""}`;
}

/**
 * Added to the instructions Claude gets on connect when a configured worker's last result was a failure, so the user
 * hears about it at the start of a session rather than mid-review. Empty when every worker is fine or unknown.
 */
export function startupHealthNote(config: CrewConfig, h = readHealth(), now = Date.now()): string {
  const bad = Object.entries(config.workers).flatMap(([name, w]) => {
    const r = current(h, name, w);
    if (!r || r.ok) return [];
    return [`- ${w.label || name} ("${name}") failed its last ${r.source === "check" ? "health check" : "call"} ${ago(r.at, now)}: ${r.detail}`];
  });
  if (!bad.length) return "";
  return (
    "\n\nCrew worker health at startup: tell the user about this once, early in the session, with the fix, " +
    "before relying on these workers. Roles fall through past a worker that is down; panel members just go unanswered.\n" +
    bad.join("\n")
  );
}

// Billing needs the provider's own words for it; "billing" or "credit" alone also appear in unrelated errors.
const BILLING_RE = /insufficient[ _-]?(credits?|funds|balance|quota)|out of credits|credit balance|no credits|exceeded your (current )?quota|spending limit/i;
// A 403 is about the key only when it says so; otherwise it is model access, org policy or region, not a key to replace.
const KEY_RE = /api[ _-]?key|unauthori[sz]ed|authenticat|invalid[ _-]?(token|credentials)/i;

/** The error for a failed OpenAI-compatible API request: a rejected key or a billing refusal needs the user to act. */
export function apiError(status: number, body: string, base: string, keyEnv?: string): Error {
  const said = redactSecrets(body.replace(/\s+/g, " ").trim(), keyEnv).slice(0, 200);
  if (status === 402 || ((status === 403 || status === 429) && BILLING_RE.test(body))) {
    return new ActionNeededError(`${base} refused for billing (HTTP ${status}): out of credits or over a spending limit. Server said: ${said}`);
  }
  if (status === 401 || (status === 403 && KEY_RE.test(body))) {
    return new ActionNeededError(`API key rejected by ${base} (HTTP ${status})${keyEnv ? `: check ${keyEnv}` : ""}. Server said: ${said}`);
  }
  return new Error(`OpenAI-compatible API ${status}: ${redactSecrets(body, keyEnv).slice(0, 300)}`);
}

/**
 * Codex's stderr carries the whole transcript, prompt included, so a review of code about refresh tokens mentions
 * them too. Only Codex's own error lines near the end count: "ERROR: …" or "<timestamp> ERROR <module>: …", and not
 * those of an MCP server it loaded.
 */
const ERROR_LINE = /^\s*(?:\d{4}-\d\d-\d\dT\S+\s+)?(?:ERROR|Error)\b/;
const NOT_CODEX = /rmcp|mcp_servers|mcp server|mcp client/i;
const TAIL_LINES = 15;
const LOGIN_RE = /refresh token|sign in again|log in again|not logged in|invalid_grant|token (?:has )?expired/i;
const LIMIT_RE = /usage limit|hit your limit/i;

/** When codex failed on its login or the plan's usage limit, the error that says so, else undefined. */
export function codexActionError(stderr: string): ActionNeededError | undefined {
  const errors = stderr.trimEnd().split("\n").slice(-TAIL_LINES).filter((l) => ERROR_LINE.test(l) && !NOT_CODEX.test(l));
  const login = errors.filter((l) => LOGIN_RE.test(l)).pop();
  if (login) {
    return new ActionNeededError(
      `ChatGPT login expired or was revoked: run \`codex login\` in a terminal (crew uses Codex's own login). Codex said: ${redactSecrets(login.trim()).slice(0, 200)}`
    );
  }
  const limit = errors.filter((l) => LIMIT_RE.test(l)).pop();
  if (limit) return new ActionNeededError(`ChatGPT usage limit reached for this account. Codex said: ${redactSecrets(limit.trim()).slice(0, 200)}`);
  return undefined;
}
