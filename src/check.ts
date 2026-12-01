import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadConfig, type WorkerConfig } from "./config.js";
import { runCodex } from "./codex.js";
import { ActionNeededError, apiError, healthPath, recordHealth } from "./health.js";
import { checkWorker } from "./workers.js";

/** How long one probe may take; a real codex call takes a few seconds. */
const PROBE_MS = 120_000;

export interface ProbeResult {
  name: string;
  ok: boolean;
  detail: string;
  /** A failure that is likely to pass by itself (timeout, network, server error): reported, not recorded. */
  passing?: boolean;
}

/** Trouble that usually passes by itself: no answer in time, a connection that failed, the provider's own outage. */
function isPassing(e: any): boolean {
  if (e?.name === "TimeoutError" || e?.name === "AbortError") return true;
  if (e instanceof TypeError && /fetch failed/i.test(e.message)) return true; // DNS, refused, reset
  if (/^codex exited null:/.test(e?.message || "")) return true; // killed at the probe's deadline
  return /^OpenAI-compatible API (5\d\d|429):/.test(e?.message || "");
}

/**
 * Probe one worker with a real request, so an expired login or a rejected key shows up here and not mid-review:
 * - codex-cli: a one-line `codex exec` (it costs one tiny request on the plan, and keeps the login refreshed);
 * - openai with an apiKeyEnv: `GET <baseUrl>/models` with the key (free; a rejected key or a billing block answers
 *   401/402/403).
 */
export async function probeWorker(name: string, w: WorkerConfig): Promise<ProbeResult> {
  const a = await checkWorker(name, w);
  if (!a.ok) return { name, ok: false, detail: a.detail };
  const picked = a.codexPath ? { ...w, codexPath: a.codexPath } : w;
  try {
    if (w.provider === "codex-cli") {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), "crew-check-"));
      try {
        const reply = await runCodex({ w: picked, cwd: dir, prompt: "Reply with exactly: OK", timeoutMs: PROBE_MS, signal: AbortSignal.timeout(PROBE_MS) });
        // Any answer at all means the login works; the wording is the model's business.
        return { name, ok: true, detail: `answered (${a.detail})${/\bOK\b/.test(reply) ? "" : `, though not with "OK": ${JSON.stringify(reply.slice(0, 60))}`}` };
      } finally {
        await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
      }
    }
    const base = (w.baseUrl || "https://api.openai.com/v1").replace(/\/$/, "");
    const key = w.apiKeyEnv ? process.env[w.apiKeyEnv] : undefined;
    const res = await fetch(`${base}/models`, {
      headers: key ? { authorization: `Bearer ${key}` } : {},
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw apiError(res.status, await res.text(), base, w.apiKeyEnv);
    return { name, ok: true, detail: `key accepted by ${base}` };
  } catch (e: any) {
    if (e instanceof ActionNeededError) return { name, ok: false, detail: e.message };
    const detail = e?.name === "TimeoutError" || e?.name === "AbortError" ? `no answer within ${PROBE_MS / 1000}s` : e?.cause?.code ? `${e.message} (${e.cause.code})` : e?.message || String(e);
    return { name, ok: false, detail, passing: isPassing(e) };
  }
}

/**
 * `nieto-crew check`: probe every worker with a login or key that can expire (codex-cli, and openai workers with an
 * apiKeyEnv) at once. A local model server has none, and crew_status already shows whether it is up. Then record each
 * result in the health file, print one line per worker, and exit 1 if any failed in a way that needs the user, so a
 * timer can notify. A timeout, a network error or the provider's own outage is printed as WARN and not recorded.
 * The health file is what the next Claude session reads on connect.
 */
export async function runCheck(out: (line: string) => void = (l) => console.log(l)): Promise<number> {
  const { config } = loadConfig();
  const names = Object.entries(config.workers).filter(([, w]) => w.provider === "codex-cli" || (w.provider === "openai" && !!w.apiKeyEnv)).map(([n]) => n);
  if (!names.length) {
    out("No ChatGPT worker and no API worker with a key configured: nothing to check.");
    return 0;
  }
  const results = await Promise.all(names.map((n) => probeWorker(n, config.workers[n])));
  for (const r of results) {
    // Passing trouble is not recorded: it would warn every new session about something likely already gone.
    if (!r.passing) recordHealth(r.name, config.workers[r.name], r.ok, r.detail, "check");
    const tag = r.ok ? "OK  " : r.passing ? "WARN" : "FAIL";
    out(`${tag} ${config.workers[r.name].label || r.name} (${r.name}): ${r.detail}${r.passing ? " (likely passing; not recorded)" : ""}`);
  }
  out(`Recorded in ${healthPath()}`);
  return results.some((r) => !r.ok && !r.passing) ? 1 : 0;
}
