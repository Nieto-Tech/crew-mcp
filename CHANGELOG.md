# Changelog

All notable changes to Nieto Crew (`@nieto-tech/nieto-crew`, formerly `crew-mcp`) are
recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and the project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.6.0] - 2026-12-01

### Added
- `nieto-crew check`: one real request to each ChatGPT worker and each API worker with a key,
  recorded in `~/.local/state/crew/health.json`; exits 1 if any failed. Example systemd units
  in `examples/systemd/` run it daily and send a desktop notification on failure.
- Worker health on connect: a worker whose last check or call failed is named, with its fix,
  in the guidance Claude gets when it connects. `crew_status` shows each cloud worker's last
  result and when it last worked.
- Clear errors for failures that need you: "ChatGPT login expired or was revoked: run `codex
  login`", "ChatGPT usage limit reached", "API key rejected (HTTP 401): check `XAI_API_KEY`",
  "refused for billing". The role falls through to its next worker instead of failing.
  Keys and tokens a provider echoes in its error are masked, and the health file is
  owner-only (0600).

### Changed
- Codex now runs with `--ignore-user-config --disable apps --disable plugins`, so a crew
  call no longer gets the MCP servers and plugins in your `~/.codex/config.toml` or the apps
  connected to your ChatGPT account (GitHub, Microsoft, …). Their tools act outside Codex's
  read-only sandbox, and starting them slowed every call. Your Codex model and reasoning
  effort no longer apply either: set `model` and the new `reasoningEffort` (default
  `"medium"`) on the `codex-cli` worker. `"codexUserConfig": true` restores the old
  behaviour. A Codex too old for these flags now fails with "upgrade it" and is never retried
  without them.

### Fixed
- Codex that is installed under an nvm Node version but not on crew's PATH (what a Node
  upgrade leaves behind) is now used as it is, and `crew_status` names it. Before, ChatGPT was
  unavailable until Codex was reinstalled.
- `crew_status` and panels no longer report Codex as "not installed" when it is installed
  under another nvm Node version, which is what a Node upgrade leaves behind. They name those
  versions, the `npm i -g` to run under the Node crew uses, and say the Codex login is kept.
- A Codex that is installed but logged out is now reported as unavailable with "run
  `codex login`" (from `codex login status`), so roles fall through to the next worker
  instead of failing at call time.
- A worker that times out under `crew_second_opinion` `depth: "quick"` no longer says to
  raise its `timeoutMs` in the config. Quick depth's 150 s cap overrides that setting, so the
  error now says the cap applied and to ask for `depth: "deep"`.

## [0.5.0] - 2026-11-03

### Added
- Second-opinion panels: with `roles.panel` set (or the new `workers` argument),
  `crew_second_opinion` asks every member at the same time and returns each answer
  separately, so ChatGPT and another model (Grok, say) are consulted in parallel instead
  of one after the other. A member that is down or fails is reported; the rest still
  answer. `cloud: false` repos ask only local members. `CREW_PANEL` overrides the panel;
  `crew_status` shows it. `examples/config.panel.json` adds Grok through xAI's
  OpenAI-compatible API.
- `crew_second_opinion` `depth`: `quick` (6 turns, 60K characters, 150 s per worker) or
  `deep` (each worker's own limits). Defaults to `deep` with `includeDiff`, `quick` without.

### Fixed
- The Ollama health check (`/api/tags`) now refuses HTTP redirects, like every model request
  already did. A local endpoint could redirect it to another server, even under `cloud: false`.
  Only a bare GET with no repo content could leave. `crew_status` now says the worker answered
  with a redirect.

## [0.4.1] - 2026-10-30

### Changed
- Releases publish through npm trusted publishing (OIDC) instead of an npm token: no token
  exists to leak or renew. The publish workflow uses `actions/setup-node@v7` with its dependency
  cache off. No change to the package itself.

## [0.4.0] - 2026-10-30

First release published to npm, as `@nieto-tech/nieto-crew`.

### Added
- Releases publish to npm from GitHub Actions when a GitHub release is published, after the
  `npm` environment's reviewer approves; the workflow checks the tag matches `package.json`.
  Run by hand from the Actions tab, it is always a dry run.
  Run by hand, it is always a dry run.

### Changed
- **Renamed to Nieto Crew.** The package is `@nieto-tech/nieto-crew`, the command is
  `nieto-crew`, and the server calls itself `nieto-crew`; register it under that name too
  (`claude mcp add --scope user nieto-crew -- ...`). The unrelated `crew-mcp` package on npm
  registers itself as `crew` and would replace a server of that name. The `crew_*` tool names,
  `~/.config/crew/`, `~/.local/state/crew/`, `CREW_*` variables and `.crew.json` are unchanged,
  so config, usage history and the shared queue carry over. The README says how to re-register.
- `crew_review_diff` findings and `crew_recon` risks that pass the quote check are shown at the
  line where their quote really is.
  Models often cite a line 10-20 off; the note used to say so while the headline
  `file:line` still pointed at the wrong place. The note keeps the cited line.
- Review findings are listed most severe first. A finding whose quote is only a comment is
  capped at low, and so is a `tests` finding when no `package.json` above the file has a
  test script.
- The review prompt asks the scout to search for an existing helper when the diff adds
  one (category `duplication`), to report comments the change made wrong (category
  `stale-comment`, low), and to skip missing tests where the code has no test setup. With
  `focus`, the summary says what was checked in that area and whether it came up clean.

### Added
- `crew_review_diff` takes `acknowledged`: findings from an earlier run that Claude already
  rebutted or accepted, each starting with its headline `file:line`. They go into the
  prompt so the scout doesn't raise them again, and a finding that still lands within 8
  lines of one is collapsed into an *Already acknowledged* section instead of repeated in
  full. The instructions sent on connect tell Claude to use it on re-runs.

### Fixed
- A local server that restarts mid-call (an Ollama upgrade, say) no longer fails the whole call
  with a bare `crew error: fetch failed` (#5). crew waits for the server to answer again, up to
  `reconnectWaitMs` (new, default 30 s per worker), and resends the turn it was on with the
  conversation intact. If the server stays down, the call falls through to the next worker in
  the role's chain (never to a cloud worker under `cloud:false`), and the output names the
  server, the error code and the turn. The same happens when a worker's cached "up" status is
  stale at the start of a call.
- In a workspace that isn't a git repo, on Windows, files were listed with backslashes, so
  model-written paths and citations never matched them ("file not found in workspace").
  They are now listed with forward slashes, as in a git workspace.

## [0.3.0] - 2026-10-02

### Changed
- Local workers now queue across every crew process on the machine, not just within one
  session. Each Claude Code session runs its own crew server, so two sessions used to hit the
  local GPU at once. Calls now queue through ticket files under `~/.local/state/crew/lanes/`,
  and sessions take turns. A ticket left by a crashed session is cleared automatically.
- `queueWaitMs` defaults to 10 minutes (was 60s). A typical local call takes 1.5-2 minutes, so
  with a 60s limit a second call sent in parallel always failed.
- A queued call sends progress notes naming the call holding the worker and an estimated
  wait. The busy error and `crew_status` show the same, and the error tells Claude not to
  resend the call right away or in parallel.
- The instructions sent to Claude say the local GPU runs one call at a time for every session,
  so parallel calls queue instead of finishing sooner. They also say to hand a recon that isn't
  needed right away to a background subagent, so the session keeps working while it queues.

### Added
- Reviews go ahead of recons in the local queue. Every other call goes ahead of a waiting
  `crew_recon`, within a session and across sessions, until that recon has waited
  `reconYieldMs` (new, default 3 min); after that nothing passes it. Started calls are never
  interrupted.

## [0.2.1] - 2026-10-02

### Fixed
- A scout that stops exploring with only a lead-in ("I have enough to answer. Final report:") no
  longer comes back as an empty answer marked "reformatted". An answer that isn't the task's JSON
  on a turn that still offered tools is now redone as the forced final turn before any reformat
  turn, and a reformat that yields an all-empty skeleton counts as failed (unstructured).
- When a task uses up its malformed tool call retries, the error now says so.

## [0.2.0] - 2026-10-01

### Added
- Benchmark task files: `npm run bench -- --tasks-file <module>` takes a pinned repo, review tasks
  planted from `.diff` files, and recon tasks, each with its own scoring rules. `--check` runs a
  task file's canned cases through the real scorers without a model; `--dry-run` checks every
  plant applies. A task file's `repo.url` may be a git URL (cloned once into `bench/.cache`) or a
  path. See `bench/README.md`.
- MIT license.
- Public benchmark tasks (Ghost, Medusa) are planned; 0.2.0 ships the engine without a public
  task file.
- `CONTRIBUTING.md`, `SECURITY.md`, a bug report template, CI on Node 20 and 22 (Ubuntu and
  Windows), and a manual-only npm publish workflow with provenance.

### Changed
- The benchmark engine ships no tasks of its own; its tests use synthetic fixtures only.
- Local OpenAI-compatible servers (llama-server, vLLM, LM Studio) are documented as
  experimental: they are tested against a fake server, not yet a real one.
- README corrected against the code: the `readBudgetChars` guidance for llama-server and the
  `crew_status` line for a model that isn't pulled.

### Fixed
- Windows: the Codex CLI (installed by npm as a `.cmd` shim) is now found on `PATH` and run
  through `cmd.exe` with every argument escaped. Before, crew spawned `codex` directly, which
  Node can't do for a `.cmd` file without a shell.
- Windows: benchmark worktrees are checked out without CRLF conversion, so `.diff` plants apply.
- Benchmark scoring: an over-reservation pattern no longer matches inside an identifier.

## History before 0.2.0

The 0.1.x series was developed privately. In summary:

- **0.1.0–0.1.2:** the crew tools (`crew_status`, `crew_recon`, `crew_review_diff`,
  `crew_second_opinion`, `crew_check_citations`); the anchored quote gate and adjacent-identifier
  citation checks; untracked AI-tool state skipped from reviews; usage guidance shipped as MCP
  server instructions.
- **0.1.3–0.1.5:** the diff size gate; `.crew.json` repo policy (`cloud: false`, failing closed);
  partial answers at the deadline instead of timeouts; thinking control per turn; one request at a
  time per local worker, with a queue wait cap.
- **0.1.6–0.1.8:** empty or cut-off final answers retried without thinking; code maps for recon and
  review; malformed tool calls retried; case-insensitive model tags; the benchmark harness;
  OpenAI-compatible local servers (llama-server) as workers.
- **0.1.9:** usage stats (a metadata-only log, `crew_stats`, a `today:` line in `crew_status`).
- **0.1.10–0.1.11:** one reformat turn for answers that aren't the tool's JSON, guarded so it may
  only restructure (no new file paths or evidence quotes); reformat turns logged to an owner-only
  file; up to two retries per task for malformed tool calls.

[Unreleased]: https://github.com/Nieto-Tech/crew-mcp/compare/v0.6.0...main
[0.6.0]: https://github.com/Nieto-Tech/crew-mcp/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/Nieto-Tech/crew-mcp/compare/v0.4.1...v0.5.0
[0.4.1]: https://github.com/Nieto-Tech/crew-mcp/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/Nieto-Tech/crew-mcp/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/Nieto-Tech/crew-mcp/compare/v0.2.1...v0.3.0
[0.2.1]: https://github.com/Nieto-Tech/crew-mcp/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/Nieto-Tech/crew-mcp/releases/tag/v0.2.0
