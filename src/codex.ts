import { spawn } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { EFFORT_RE, type WorkerConfig } from "./config.js";
import { codexActionError, redactSecrets } from "./health.js";
import { launchSpec } from "./spawncmd.js";

/** Reasoning effort crew asks Codex for when the worker doesn't set one. */
export const DEFAULT_CODEX_EFFORT = "medium";

/**
 * The `codex exec` arguments before the prompt. Unless the worker opts back in (`codexUserConfig: true`), Codex runs
 * without the tools that act outside its read-only sandbox, because crew's reviewer must only read:
 * - `--ignore-user-config`: not ~/.codex/config.toml, which adds the user's MCP servers and plugins;
 * - `--disable apps`: not the apps connected to the user's ChatGPT account (GitHub, Microsoft, …), which arrive as
 *   an MCP server from the account, not from config.toml;
 * - `--disable plugins`: no plugins from any other source either.
 * Ignoring the config also drops the user's model and reasoning effort, so crew sets the effort itself. The login in
 * CODEX_HOME is still used.
 */
export function codexArgs(w: WorkerConfig, cwd: string, outFile: string): string[] {
  const own = w.codexUserConfig === true;
  const args = ["exec", "-s", "read-only", "-C", cwd, "--skip-git-repo-check", "--ephemeral", "--color", "never", "-o", outFile];
  if (!own) args.push("--ignore-user-config", "--disable", "apps", "--disable", "plugins");
  const effort = w.reasoningEffort ?? (own ? undefined : DEFAULT_CODEX_EFFORT);
  if (effort !== undefined) {
    if (!EFFORT_RE.test(effort)) throw new Error(`reasoningEffort must be a single lowercase word such as "medium", not ${JSON.stringify(effort)}`);
    args.push("-c", `model_reasoning_effort=${effort}`);
  }
  if (w.model) args.push("-m", w.model);
  args.push("-"); // prompt on stdin
  return args;
}

/**
 * Runs `codex exec` non-interactively in a READ-ONLY sandbox rooted at the
 * workspace. Uses whatever auth Codex has (e.g. `codex login` with a ChatGPT
 * plan), so no API key is needed. Codex explores the repo with its own tools.
 */
export async function runCodex(opts: {
  w: WorkerConfig;
  cwd: string;
  prompt: string;
  timeoutMs: number;
  signal: AbortSignal;
}): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "crew-codex-"));
  const outFile = path.join(dir, "last-message.txt");

  try {
    const args = codexArgs(opts.w, opts.cwd, outFile);
    const { code, stdout, stderr } = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
      (resolve, reject) => {
        // launchSpec: on Windows `codex` is an npm .cmd shim, which spawn can't run without cmd.exe.
        const l = launchSpec(opts.w.codexPath || "codex", args);
        const child = spawn(l.command, l.args, { cwd: opts.cwd, env: process.env, windowsVerbatimArguments: l.windowsVerbatimArguments });
        let stdout = "";
        let stderr = "";
        const kill = () => child.kill("SIGTERM");
        const timer = setTimeout(kill, opts.timeoutMs);
        opts.signal.addEventListener("abort", kill, { once: true });
        child.stdout.on("data", (d) => (stdout += d));
        child.stderr.on("data", (d) => (stderr += d));
        child.on("error", (e: any) =>
          reject(e?.code === "ENOENT" ? new Error("codex CLI not found. Install it and run `codex login`.") : e)
        );
        child.on("close", (code) => {
          clearTimeout(timer);
          resolve({ code, stdout, stderr });
        });
        child.stdin.end(opts.prompt);
      }
    );

    const last = await fs.readFile(outFile, "utf8").catch(() => "");
    if (last.trim()) return last.trim();
    // A codex without one of the isolating flags or features refuses it. Never retry without it: that would hand the
    // reviewer the user's MCP servers, plugins or ChatGPT apps.
    const refused = code !== 0 && /unexpected argument '(--ignore-user-config|--disable)'|Unknown feature flag: (apps|plugins)\b/.exec(stderr);
    if (refused) {
      throw new Error(
        `this codex can't run without your Codex config, plugins and ChatGPT apps (it refused ${refused[1] || refused[2]}): upgrade it with \`npm i -g @openai/codex\`. ` +
          'Or set "codexUserConfig": true on the worker to run with your Codex config, MCP servers, plugins and apps included.'
      );
    }
    if (code !== 0) throw codexActionError(stderr) ?? new Error(`codex exited ${code}: ${redactSecrets(stderr || stdout).slice(-500)}`);
    return stdout.trim();
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

const VERSION_DIR = /^v?\d+\.\d+\.\d+$/;

/**
 * Codex installs under nvm's Node versions. nvm gives each Node version its own global packages, so
 * after a Node upgrade `codex` is still on disk but no longer on PATH. Newest version first.
 * (nvm-windows keeps versions in another layout, so this finds nothing there.)
 */
export function codexUnderNodeVersions(env: NodeJS.ProcessEnv = process.env): { version: string; file: string }[] {
  const root = path.join(env.NVM_DIR || path.join(os.homedir(), ".nvm"), "versions", "node");
  let versions: string[];
  try {
    versions = fsSync.readdirSync(root).filter((v) => VERSION_DIR.test(v));
  } catch {
    return [];
  }
  const num = (v: string) => v.replace(/^v/, "").split(".").map(Number);
  return versions
    .flatMap((version) => {
      const file = path.join(root, version, "bin", "codex");
      return fsSync.existsSync(file) ? [{ version, file }] : [];
    })
    .sort((a, b) => {
      const x = num(a.version), y = num(b.version);
      return y[0] - x[0] || y[1] - x[1] || y[2] - x[2];
    });
}
