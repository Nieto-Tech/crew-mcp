import { execFile } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { budgetsFor, userConfigPath, type CrewConfig, type Limits, type WorkerConfig } from "./config.js";
import { acquire } from "./lane.js";
import { isLocalWorker, loadPolicy, policyReason, type Policy } from "./policy.js";
import { ConnectionLostError, OllamaProvider, OpenAIProvider, diagLine, runAgent, secs, type AgentStats, type AnswerSpec, type FinalRetry, type Reformat, type ReformatDetail } from "./agent.js";
import { codexUnderNodeVersions, runCodex } from "./codex.js";
import { launchSpec } from "./spawncmd.js";
import { Budget, Workspace } from "./workspace.js";
import { log } from "./log.js";
import { closestModels, findModel } from "./models.js";
import { recordUsage, type Outcome } from "./usage.js";
import { ActionNeededError, recordHealth } from "./health.js";
import path from "node:path";

const execFileAsync = promisify(execFile);

export interface Availability {
  ok: boolean;
  detail: string;
  /** ollama: the installed spelling of the configured model, when it differs only in tag case. */
  model?: string;
  /** codex-cli: the codex binary to run, when it was found under an nvm Node version instead of on PATH. */
  codexPath?: string;
}

const cache = new Map<string, { at: number; a: Availability }>();

async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let t: NodeJS.Timeout | undefined;
  return Promise.race([
    p,
    new Promise<T>((_, rej) => (t = setTimeout(() => rej(new Error(`timed out after ${ms}ms`)), ms))),
  ]).finally(() => clearTimeout(t));
}

/**
 * True only when `codex login status` says "Not logged in". Anything else (logged in, an older codex
 * without the subcommand, a timeout) leaves the worker available: the real call will say what's wrong.
 */
async function codexLoggedOut(bin: string): Promise<boolean> {
  const l = launchSpec(bin, ["login", "status"]);
  // Codex exits 1 when logged out, but the words decide, not the exit code.
  const out = await execFileAsync(l.command, l.args, { windowsVerbatimArguments: l.windowsVerbatimArguments, timeout: 5_000 }).catch((e: any) => e);
  return /not logged in/i.test(`${out?.stdout ?? ""}\n${out?.stderr ?? ""}`);
}

/** Why codex couldn't be started, and the fix. A Node upgrade under nvm is the usual cause, so look for that first. */
function codexMissing(w: WorkerConfig): string {
  if (w.codexPath) return `codex CLI not found at codexPath ${w.codexPath} (npm i -g @openai/codex, then codex login)`;
  const found = codexUnderNodeVersions();
  const mine = found.find((f) => f.version === process.version);
  if (mine)
    return `codex is installed for Node ${process.version} (${mine.file}) but that directory isn't on crew's PATH: set codexPath to ${mine.file}`;
  if (!found.length) return "codex CLI not installed (npm i -g @openai/codex, then codex login)";
  return (
    `codex CLI not on PATH: it is installed only under other Node versions (${found.map((f) => f.version).join(", ")}), ` +
    `and global npm packages stay with the Node version they were installed under. ` +
    `Run \`npm i -g @openai/codex\` with Node ${process.version}, the one crew runs on. ` +
    `Codex's login (~/.codex) is kept, so there is no need to log in again. Or set codexPath to ${found[0].file}.`
  );
}

async function codexVersion(bin: string): Promise<string> {
  const l = launchSpec(bin, ["--version"]);
  const { stdout } = await withTimeout(execFileAsync(l.command, l.args, { windowsVerbatimArguments: l.windowsVerbatimArguments }), 5_000);
  return stdout.trim();
}

/**
 * codex on PATH (or at codexPath), installed and logged in. When it isn't on PATH but is installed under an nvm Node
 * version (a Node upgrade leaves it there), that copy is used and named: Codex's login lives in ~/.codex, not with
 * the Node version, so it works as it is. ENOENT is rethrown for checkWorker to explain.
 */
async function checkCodex(w: WorkerConfig): Promise<Availability> {
  let bin = w.codexPath || "codex";
  let version: string;
  let via = "";
  try {
    version = await codexVersion(bin);
  } catch (e: any) {
    if (e?.code !== "ENOENT" || w.codexPath) throw e;
    const found = codexUnderNodeVersions();
    const pick = found.find((f) => f.version === process.version) ?? found[0];
    if (!pick) throw e;
    try {
      version = await codexVersion(pick.file);
    } catch {
      throw e;
    }
    bin = pick.file;
    via = ` · not on crew's PATH, using the one installed under Node ${pick.version} (${pick.file})`;
  }
  if (await codexLoggedOut(bin)) {
    return { ok: false, detail: `${version} is installed but not logged in: run \`codex login\` in a terminal (crew uses Codex's own login)` };
  }
  return { ok: true, detail: `${version}${w.model ? ` (model ${w.model})` : ""}${via}`, ...(via ? { codexPath: bin } : {}) };
}

/** The worker as it will be called: the installed model spelling, and the codex binary found off PATH. */
function asAvailable(w: WorkerConfig, a: Availability): WorkerConfig {
  let picked = w;
  if (a.model && a.model !== w.model) picked = { ...picked, model: a.model };
  if (a.codexPath) picked = { ...picked, codexPath: a.codexPath };
  return picked;
}

/** Cheap health check so a role can fall through to the next worker. */
export async function checkWorker(name: string, w: WorkerConfig): Promise<Availability> {
  const hit = cache.get(name);
  if (hit && Date.now() - hit.at < 60_000) return hit.a;

  let a: Availability;
  try {
    if (w.provider === "ollama") {
      const base = (w.baseUrl || "http://localhost:11434").replace(/\/$/, "");
      // The body is inside the timeout too: a server stalling mid-restart must not hang the reconnect wait.
      // No redirects, as for model requests: a local endpoint must not bounce even a health check elsewhere.
      const data: any = await withTimeout(fetch(`${base}/api/tags`, { redirect: "error" }).then((res) => res.json()), 2_500);
      const names: string[] = (data.models || []).map((m: any) => m.name);
      const want = w.model || "";
      const found = findModel(names, want);
      // Only a real respelling (tag case) is sent as installed; "x" vs "x:latest" is the same name to Ollama.
      const respelled = !!found && found !== want && found !== `${want}:latest`;
      a = found
        ? respelled
          ? { ok: true, detail: `${found} @ ${base} (configured as ${want})`, model: found }
          : { ok: true, detail: `${want} @ ${base}` }
        : {
            ok: false,
            detail: `model "${want}" not pulled at ${base} (${names.length ? `closest installed: ${closestModels(names, want).join(", ")}` : "no models installed"})`,
          };
    } else if (w.provider === "openai") {
      const keyOk = !w.apiKeyEnv || !!process.env[w.apiKeyEnv];
      const base = (w.baseUrl || "https://api.openai.com/v1").replace(/\/$/, "");
      if (!keyOk) a = { ok: false, detail: `env ${w.apiKeyEnv} is not set` };
      else if (!isLocalWorker(w)) a = { ok: true, detail: `${w.model} @ ${base}` };
      else {
        // A local server (llama-server, LM Studio) can simply be off: say so, so the role falls through to the next worker.
        // Any HTTP answer means it is up; only a failed connection means down.
        try {
          await withTimeout(fetch(`${base}/models`, { redirect: "error" }), 2_500);
          a = { ok: true, detail: `${w.model} @ ${base}` };
        } catch (e: any) {
          a = { ok: false, detail: `server not reachable at ${base} (${e.cause?.code || e.message})` };
        }
      }
    } else {
      a = await checkCodex(w);
    }
  } catch (e: any) {
    if (e?.code === "ENOENT") a = { ok: false, detail: codexMissing(w) };
    else if (w.provider === "ollama" && /redirect/i.test(e?.cause?.message || ""))
      a = { ok: false, detail: `Ollama at ${w.baseUrl} answered with a redirect, which crew never follows; point baseUrl at the server itself` };
    else if (w.provider === "ollama") a = { ok: false, detail: `Ollama not reachable at ${w.baseUrl || "http://localhost:11434"} (${e.message})` };
    else a = { ok: false, detail: e.message };
  }
  cache.set(name, { at: Date.now(), a });
  return a;
}

/** Poll the server until it answers again, for at most `ms`. False if it didn't, or the call was aborted. */
async function waitForWorker(name: string, w: WorkerConfig, ms: number, signal: AbortSignal): Promise<boolean> {
  const until = Date.now() + ms;
  for (let delay = 500; ; delay = Math.min(delay * 2, 4_000)) {
    if (signal.aborted) return false;
    cache.delete(name);
    if ((await checkWorker(name, w)).ok) return !signal.aborted;
    const left = until - Date.now();
    if (left <= 0 || signal.aborted) return false;
    try {
      await sleep(Math.min(delay, left), undefined, { signal });
    } catch {
      return false;
    }
  }
}

/** Turns a task may resend after the server came back; one more drop and the worker is given up on. */
const MAX_RECONNECTS = 3;

/** A worker lost the connection mid-call and didn't come back: the role falls through to the next one. */
class WorkerGoneError extends Error {}

/** `gone`: workers already given up on in this call, with why; they are listed as tried, never checked again. */
export async function resolveRole(config: CrewConfig, role: "scout" | "reviewer", policy?: Policy, gone?: Map<string, string>) {
  const tried: string[] = [];
  const excluded: string[] = [];
  for (const name of config.roles[role]) {
    const w = config.workers[name];
    // cloud:false is absolute: a cloud worker is never checked, never used, never a fallback.
    if (policy && !policy.cloud && !isLocalWorker(w)) {
      excluded.push(name);
      continue;
    }
    if (gone?.has(name)) {
      tried.push(`${name}: ${gone.get(name)}`);
      continue;
    }
    const a = await checkWorker(name, w);
    // Send the installed spelling to the server (Q4_K_M vs q4_K_M), and run the codex that was found.
    if (a.ok) return { name, w: asAvailable(w, a), skipped: tried, excluded };
    tried.push(`${name}: ${a.detail}`);
  }
  if (policy && !policy.cloud) {
    throw new Error(
      `No LOCAL worker available for role "${role}", and ${policyReason(policy)} forbids cloud workers` +
        `${excluded.length ? ` (excluded: ${excluded.join(", ")})` : ""}. ` +
        `Not falling back. ${tried.length ? `Tried:\n- ${tried.join("\n- ")}\n` : `No local worker is in the "${role}" chain. `}` +
        `Start the local model or add a local worker to the role in ${userConfigPath()}. Run crew_status for details.`
    );
  }
  throw new Error(`No available worker for role "${role}". Tried:\n- ${tried.join("\n- ")}\nRun crew_status for details.`);
}

export interface TaskResult {
  text: string;
  worker: string;
  label: string;
  model?: string;
  ms: number;
  turns?: number;
  toolCalls?: number;
  /** Tokens generated across all turns, retries included, when the server reports it. */
  evalTokens?: number;
  filesRead: string[];
  provider: string;
  /** True when the worker runs on this machine. */
  local: boolean;
  /** Characters of repository text the worker read. */
  charsRead: number;
  skipped: string[];
  /** Time spent waiting for the worker before the call started (not in `ms`). */
  queuedMs: number;
  /** Set when the deadline cut exploration short. */
  partial?: string;
  /** Why the final answer was retried with thinking off, if it was. */
  finalRetry?: FinalRetry;
  /** Turns redone after Ollama rejected a malformed tool call. */
  malformedRetries?: number;
  /** Set when the final answer needed a reformat turn: "ok" if that produced the JSON it was allowed to keep. */
  reformat?: Reformat;
  /** Turns resent after the server dropped the connection and came back, and the time spent waiting for it. */
  reconnects?: number;
  reconnectMs?: number;
  /** The raw answer and the reformat's reply: for the side log, never the tool output. */
  reformatDetail?: ReformatDetail;
  /** One-line where-did-the-time-go summary (agent workers only). */
  diag?: string;
}

/** Share of the worker's timeout spent exploring; the rest is reserved for the answer. */
const EXPLORE_SHARE = 0.65;

interface TaskOpts {
  config: CrewConfig;
  role: "scout" | "reviewer";
  ws: Workspace;
  system: string;
  prompt: string;
  onProgress?: (msg: string) => void;
  policy?: Policy;
  /** Name of the crew tool making the call, for the usage log. */
  tool?: string;
  /** The JSON the answer must be; agent workers get one reformat turn if the answer doesn't parse. */
  answer?: AnswerSpec;
  /** Ceilings on the worker's own turns, read budget and timeout for this call (crew_second_opinion depth). */
  limits?: Limits;
}

export async function runTask(opts: TaskOpts): Promise<TaskResult> {
  // Load the policy here too, so no caller can reach a model without it being applied.
  const policy = opts.policy ?? loadPolicy(opts.ws.root);
  // Workers that lost the connection mid-call and didn't come back, with why. The role falls through past them,
  // with the same rules as at the start: cloud:false still means no cloud worker, ever.
  const gone = new Map<string, string>();
  for (;;) {
    let picked: Awaited<ReturnType<typeof resolveRole>>;
    try {
      picked = await resolveRole(opts.config, opts.role, policy, gone);
    } catch (e: any) {
      const last = [...gone].pop();
      if (!last) throw e;
      throw new Error(`Worker "${last[0]}": ${last[1]}, and there is no worker to fall back to. ${e.message}`);
    }
    try {
      return await runOn(opts, picked);
    } catch (e: any) {
      // A worker that went away, or whose login, key or credits need the user, gives way to the next one in the role.
      if (!(e instanceof WorkerGoneError || e instanceof ActionNeededError)) throw e;
      gone.set(picked.name, e.message);
      cache.delete(picked.name);
      log(`${opts.role}: ${picked.name}: ${e.message}; trying the next worker`);
    }
  }
}

export interface PanelAnswer {
  name: string;
  label: string;
  result?: TaskResult;
  /** Why this member gave no answer: unavailable, timed out, failed. */
  error?: string;
}

export interface PanelResult {
  answers: PanelAnswer[];
  /** Members left out by repo policy (cloud workers under cloud:false): never checked, never called. */
  excluded: string[];
}

/**
 * Ask several workers the same thing at once and return every answer; Claude weighs them. No fallback between
 * members: one that is down or fails is reported, the others still answer. Local members still take their turn on
 * the machine-wide queue; cloud members run alongside them.
 */
export async function runPanel(opts: Omit<TaskOpts, "role">, names: string[]): Promise<PanelResult> {
  // Load the policy here too, so no caller can reach a model without it being applied.
  const policy = opts.policy ?? loadPolicy(opts.ws.root);
  const excluded: string[] = [];
  const members: string[] = [];
  for (const name of [...new Set(names)]) {
    // Own keys only: "toString" must not resolve to an inherited function and reach checkWorker.
    const w = Object.hasOwn(opts.config.workers, name) ? opts.config.workers[name] : undefined;
    if (!w) throw new Error(`Unknown worker "${name}". Configured workers: ${Object.keys(opts.config.workers).join(", ")}.`);
    // cloud:false is absolute: a cloud member is never checked, never used.
    if (!policy.cloud && !isLocalWorker(w)) excluded.push(name);
    else members.push(name);
  }
  const answers = await Promise.all(
    members.map(async (name): Promise<PanelAnswer> => {
      const w = opts.config.workers[name];
      const label = w.label || name;
      try {
        const a = await checkWorker(name, w);
        if (!a.ok) return { name, label, error: `unavailable: ${a.detail}` };
        return { name, label, result: await runOn({ ...opts, policy, role: "reviewer" }, { name, w: asAvailable(w, a), skipped: [] }) };
      } catch (e: any) {
        return { name, label, error: e?.message || String(e) };
      }
    })
  );
  return { answers, excluded };
}

/**
 * The fix to suggest when a worker times out. When the call's limits (crew_second_opinion depth "quick") set the
 * time, the worker's own timeoutMs never applied, so raising it in the config changes nothing.
 */
export function timeoutFix(name: string, w: WorkerConfig, limits?: Limits): string {
  const capped = budgetsFor(w, limits).timeoutMs;
  const own = budgetsFor(w).timeoutMs;
  if (capped < own) {
    return `Fix: depth "quick" caps every worker at ${secs(capped)}s, below "${name}"'s own ${secs(own)}s, so its config doesn't apply here. ` +
      `Ask for depth "deep", or narrow the request with \`paths\`.`;
  }
  return `Fix: narrow the request with \`paths\`, or raise timeoutMs for "${name}" in ${userConfigPath()}.`;
}

async function runOn(opts: TaskOpts,{ name, w, skipped }: { name: string; w: WorkerConfig; skipped: string[] }): Promise<TaskResult> {
  const b = budgetsFor(w, opts.limits);

  // Serialize local workers, across every crew process on this machine. The timeout clock starts only once we hold the worker.
  const queuedAt = Date.now();
  const local = isLocalWorker(w);
  const serialize = w.provider !== "codex-cli" && local;
  // Health covers cloud workers and OpenAI-compatible ones with a key (a local server can take one too), the same
  // workers `nieto-crew check` probes. Calls record both outcomes for them, so the next working call clears a failure.
  const tracked = !local || (w.provider === "openai" && !!w.apiKeyEnv);
  const release = serialize
    ? await acquire(w, name, { waitMs: b.queueWaitMs, yieldMs: b.reconYieldMs, workspace: path.basename(opts.ws.root), tool: opts.tool || opts.role, onWait: opts.onProgress })
    : () => {};
  const started = Date.now();
  const queuedMs = started - queuedAt;

  const budget = new Budget(b.readBudget, b.perRead);
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), b.timeoutMs);
  const stats: AgentStats = { turns: 0, toolCalls: 0, modelMs: 0, evalTokens: 0, malformedRetries: 0 };

  // A local server that drops the connection is usually restarting (an Ollama upgrade takes seconds): wait for it,
  // within reconnectWaitMs for the whole task, and resend the turn. A cloud API isn't waited for.
  let waitLeft = b.reconnectWaitMs;
  let drops = 0;
  let gaveUp = ""; // why the last drop wasn't waited out, for the message
  const reconnect = async (e: ConnectionLostError) => {
    cache.delete(name);
    if (++drops > MAX_RECONNECTS) {
      gaveUp = `, then dropped it again: gave up after ${MAX_RECONNECTS} resends`;
      return false;
    }
    if (waitLeft <= 0) {
      gaveUp = `, then dropped it again: the ${secs(b.reconnectWaitMs)}s reconnect wait was used up`;
      return false;
    }
    opts.onProgress?.(`${w.label || name}: ${e.message} on turn ${e.turn}; waiting up to ${secs(waitLeft)}s for it to come back…`);
    const t = Date.now();
    const back = await waitForWorker(name, w, waitLeft, ac.signal);
    waitLeft -= Date.now() - t;
    if (!back) gaveUp = `; not back after ${secs(Date.now() - t)}s`;
    return back;
  };

  // A tracked worker that answered has a working login or key: say so in the health file, clearing an old failure.
  const worked = (r: TaskResult): TaskResult => {
    if (tracked) recordHealth(name, w, true, `${opts.tool || opts.role} call succeeded`, "call");
    return r;
  };

  // Everything from here on is inside the try, so the worker is always released.
  try {
    opts.onProgress?.(`${w.label || name} (${w.model || w.provider}) working…`);
    log(`${opts.role} → ${name}${skipped.length ? ` (skipped: ${skipped.join("; ")})` : ""}${queuedMs >= 100 ? ` (queued ${(queuedMs / 1000).toFixed(1)}s)` : ""}`);
    if (w.provider === "codex-cli") {
      const text = await runCodex({
        w,
        cwd: opts.ws.root,
        prompt: `${opts.system}\n\n${opts.prompt}`,
        timeoutMs: b.timeoutMs,
        signal: ac.signal,
      });
      return worked({ text, worker: name, label: w.label || name, model: w.model, ms: Date.now() - started, filesRead: [], provider: w.provider, local, charsRead: 0, skipped, queuedMs });
    }

    const provider = w.provider === "ollama" ? new OllamaProvider(w) : new OpenAIProvider(w);
    const r = await runAgent({
      provider,
      ws: opts.ws,
      system: opts.system,
      prompt: opts.prompt,
      budget,
      maxTurns: b.maxTurns,
      signal: ac.signal,
      softDeadline: started + b.timeoutMs * EXPLORE_SHARE,
      stats,
      answer: opts.answer,
      reconnect: local ? reconnect : undefined,
      onProgress: opts.onProgress,
      onLog: log,
    });
    return worked({
      text: r.text,
      worker: name,
      label: w.label || name,
      model: w.model,
      ms: Date.now() - started,
      turns: r.turns,
      toolCalls: r.toolCalls,
      evalTokens: stats.evalTokens || undefined,
      filesRead: r.filesRead,
      provider: w.provider,
      local,
      charsRead: budget.used,
      skipped,
      queuedMs,
      partial: r.partial,
      finalRetry: r.finalRetry,
      malformedRetries: r.malformedRetries || undefined,
      reformat: r.reformat,
      reformatDetail: r.reformatDetail,
      reconnects: stats.reconnects,
      reconnectMs: stats.reconnectMs,
      diag: diagLine(stats, queuedMs),
    });
  } catch (e: any) {
    if (e instanceof ActionNeededError && tracked) recordHealth(name, w, false, e.message, "call");
    recordUsage({
      ts: new Date().toISOString(),
      tool: opts.tool || opts.role,
      worker: name,
      provider: w.provider,
      model: w.model,
      local,
      workspace: path.basename(opts.ws.root),
      wallSeconds: Math.round(Date.now() - started) / 1000,
      turns: stats.turns || undefined,
      toolCalls: stats.toolCalls || undefined,
      filesRead: 0,
      charsRead: budget.used,
      tokens: stats.evalTokens || undefined,
      outcome: (ac.signal.aborted ? "timeout" : "error") satisfies Outcome,
    });
    if (ac.signal.aborted) {
      throw new Error(
        `Worker "${name}" (${w.label || w.model || w.provider}) timed out after ${secs(b.timeoutMs)}s` +
          `${w.provider === "codex-cli" ? "" : ` (${diagLine(stats, queuedMs)})`}. ` +
          timeoutFix(name, w, opts.limits)
      );
    }
    if (e instanceof ConnectionLostError) {
      // e.g. `Ollama @ http://localhost:11434 dropped the connection mid-call (ECONNRESET) on turn 9/16; not back after 30s`
      const server = `${w.provider === "ollama" ? "Ollama" : "server"} @ ${e.baseUrl}`;
      const how = e.code === "ECONNREFUSED" ? "refused the connection" : "dropped the connection mid-call";
      const retried = stats.reconnects ? `; came back ${stats.reconnects}× and the turn was resent` : "";
      throw new WorkerGoneError(`${server} ${how} (${e.code}) on turn ${e.turn}/${e.maxTurns}${retried}${gaveUp}`);
    }
    throw e;
  } finally {
    clearTimeout(timer);
    release();
  }
}
