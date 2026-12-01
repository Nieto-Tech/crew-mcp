import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CrewConfig } from "./config.js";
import { log } from "./log.js";

/**
 * Worker health: whether each cloud worker's login or API key last worked, kept in a small state file so the next
 * Claude session can say so when it connects, before a review fails on it. Written by `nieto-crew check` (a real
 * request to each worker, run daily by a timer) and by real calls: a success marks the worker OK, and a failure that
 * needs the user to act (an expired login, a rejected key, no credits) marks it failed.
 */

/** A failure only the user can fix: a login, a key, a bill. Recorded in the health file; never retried. */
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
}

export interface HealthFile {
  workers: Record<string, WorkerHealth>;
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

/**
 * Record one worker's result. Never throws: health must not break a review. Written whole through a temp file and a
 * rename, so a reader never sees half a file; two processes writing at once can lose one update, which the next check
 * or call puts right.
 */
export function recordHealth(name: string, ok: boolean, detail: string, source: WorkerHealth["source"], file = healthPath()): void {
  try {
    const h = readHealth(file);
    const at = new Date().toISOString();
    const prev = h.workers[name];
    h.workers[name] = { ok, detail, at, source, ...(ok ? { lastOkAt: at } : prev?.lastOkAt ? { lastOkAt: prev.lastOkAt } : {}) };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(h, null, 2) + "\n");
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
export function healthLine(name: string, h = readHealth(), now = Date.now()): string {
  const r = h.workers[name];
  if (!r) return "";
  const how = r.source === "check" ? "check" : "call";
  if (r.ok) return ` · last ${how} OK ${ago(r.at, now)}`;
  return ` · ⚠️ last ${how} failed ${ago(r.at, now)}: ${r.detail}${r.lastOkAt ? ` (last worked ${ago(r.lastOkAt, now)})` : ""}`;
}

/**
 * Added to the instructions Claude gets on connect when a configured worker's last result was a failure, so the user
 * hears about it at the start of a session rather than mid-review. Empty when every worker is fine or unknown.
 */
export function startupHealthNote(config: CrewConfig, h = readHealth(), now = Date.now()): string {
  const bad = Object.keys(config.workers)
    .filter((name) => h.workers[name] && !h.workers[name].ok)
    .map((name) => {
      const r = h.workers[name];
      return `- ${config.workers[name].label || name} ("${name}") failed its last ${r.source === "check" ? "health check" : "call"} ${ago(r.at, now)}: ${r.detail}`;
    });
  if (!bad.length) return "";
  return (
    "\n\nCrew worker health at startup: tell the user about this once, early in the session, with the fix, " +
    "before relying on these workers. Roles fall through past a worker that is down; panel members just go unanswered.\n" +
    bad.join("\n")
  );
}

/** The error for a failed OpenAI-compatible API request: a rejected key or a billing refusal needs the user to act. */
export function apiError(status: number, body: string, base: string, keyEnv?: string): Error {
  const said = body.replace(/\s+/g, " ").trim().slice(0, 200);
  if (status === 401 || status === 403) {
    return new ActionNeededError(`API key rejected by ${base} (HTTP ${status})${keyEnv ? `: check ${keyEnv}` : ""}. Server said: ${said}`);
  }
  if (status === 402 || /credit|billing|insufficient.?(funds|balance|quota)|spending limit/i.test(body)) {
    return new ActionNeededError(`${base} refused for billing (HTTP ${status}): out of credits or over a spending limit. Server said: ${said}`);
  }
  return new Error(`OpenAI-compatible API ${status}: ${body.slice(0, 300)}`);
}

// Codex's own stderr also carries log lines from MCP servers (when codexUserConfig loads them); those are not about the login.
const NOT_CODEX = /rmcp|mcp_servers|mcp server/i;
const LOGIN_RE = /refresh token|sign in again|log in again|not logged in|401 Unauthorized|invalid_grant|token (?:has )?expired/i;
const LIMIT_RE = /usage limit|hit your limit/i;

/** When codex failed on its login or the plan's usage limit, the error that says so, else undefined. */
export function codexActionError(stderr: string): ActionNeededError | undefined {
  const lines = stderr.split("\n").filter((l) => !NOT_CODEX.test(l));
  const text = lines.join("\n");
  const said = (lines.filter((l) => LOGIN_RE.test(l) || LIMIT_RE.test(l)).pop() || "").trim().slice(0, 200);
  if (LOGIN_RE.test(text)) {
    return new ActionNeededError(`ChatGPT login expired or was revoked: run \`codex login\` in a terminal (crew uses Codex's own login). Codex said: ${said}`);
  }
  if (LIMIT_RE.test(text)) return new ActionNeededError(`ChatGPT usage limit reached for this account. Codex said: ${said}`);
  return undefined;
}
