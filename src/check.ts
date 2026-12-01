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
        return /\bOK\b/.test(reply)
          ? { name, ok: true, detail: `answered (${a.detail})` }
          : { name, ok: false, detail: `answered, but not as asked: ${JSON.stringify(reply.slice(0, 80))}` };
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
    return { name, ok: false, detail: e?.name === "TimeoutError" ? `no answer within ${PROBE_MS / 1000}s` : e?.message || String(e) };
  }
}

/**
 * `nieto-crew check`: probe every worker with a login or key that can expire (codex-cli, and openai workers with an
 * apiKeyEnv) at once. A local model server has none, and crew_status already shows whether it is up. Then record each
 * result in the health file, print one line per worker, and exit 1 if any failed, so a timer can notify on failure.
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
    recordHealth(r.name, r.ok, r.detail, "check");
    out(`${r.ok ? "OK  " : "FAIL"} ${config.workers[r.name].label || r.name} (${r.name}): ${r.detail}`);
  }
  out(`Recorded in ${healthPath()}`);
  return results.every((r) => r.ok) ? 0 : 1;
}
