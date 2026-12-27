#!/usr/bin/env node
/**
 * scripts/compare-agents.js — nex-code vs. Claude Code vs. Codex
 *
 * Runs the same tasks with the same Ollama Cloud model and time limit through each
 * agent. Every run gets a fresh workspace and HOME inside a sandbox (bubblewrap on
 * Linux, sandbox-exec on macOS) that hides this repository, so no agent can read the
 * hidden tests. Only hidden tests decide whether a task is solved.
 *
 * Usage:
 *   node scripts/compare-agents.js --out <dir> [--reps 3] [--tools nex,claude,codex]
 *     [--roles strong,fast] [--tasks id,id | --group open|holdout] [--nex <nex-code.js>]
 *   node scripts/compare-agents.js --report --out <dir>
 *   node scripts/compare-agents.js --validate     (start state fails, solution passes)
 *
 * An interrupted run continues where it stopped when called with the same --out.
 * Holdout tasks keep their result only; transcripts and workspaces are deleted.
 */

"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn, spawnSync, execFileSync } = require("child_process");
const { TASKS } = require("./compare-agents/tasks");

const REPO = path.join(__dirname, "..");
const DAEMON_URL = "http://localhost:11434";
const MAX_PARALLEL = 3;
const LOOP_THRESHOLD = 4; // identical consecutive tool calls
const CHECK_TIMEOUT_MS = 60000;
const QUOTA_ERROR =
  /usage limit|quota exceeded|weekly limit|hourly limit|too many requests/i;

function option(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? fallback : process.argv[index + 1];
}

/** Name of a catalog model in the local Ollama app, which proxies it to the cloud. */
function daemonModel(model) {
  return model.includes(":") ? `${model}-cloud` : `${model}:cloud`;
}

function findExecutable(name) {
  for (const cmd of [
    ["mise", ["which", name]],
    ["which", [name]],
  ]) {
    const result = spawnSync(cmd[0], cmd[1], { encoding: "utf8" });
    const file = result.status === 0 && result.stdout.trim().split("\n").pop();
    if (file && fs.existsSync(file)) return fs.realpathSync(file);
  }
  return null;
}

/** The system is read-only, HOME is empty, and only the run folder can be written. */
function sandboxed(command, { runDir, readable, network = true }) {
  if (process.platform === "darwin")
    return [
      "/usr/bin/sandbox-exec",
      ["-p", seatbeltProfile({ runDir, readable, network }), ...command],
    ];
  const args = ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc"];
  args.push("--tmpfs", "/tmp", "--tmpfs", "/run/user", "--tmpfs", os.homedir());
  for (const dir of readable) args.push("--ro-bind", dir, dir);
  args.push("--bind", runDir, runDir, "--unshare-pid", "--die-with-parent");
  if (!network) args.push("--unshare-net");
  return ["bwrap", [...args, "--", ...command]];
}

/** macOS counterpart: user files, mounted drives, keychain and other apps are off limits. */
function seatbeltProfile({ runDir, readable, network }) {
  const quote = (value) => JSON.stringify(value);
  const nodeDir = path.dirname(path.dirname(process.execPath));
  const visible = [runDir, nodeDir, ...readable].map((d) => fs.realpathSync(d));
  const parents = new Set();
  for (const dir of visible)
    for (let d = path.dirname(dir); d !== "/"; d = path.dirname(d))
      parents.add(d);
  const subpaths = visible.map((d) => `(subpath ${quote(d)})`).join(" ");
  const literals = [...parents].map((d) => `(literal ${quote(d)})`).join(" ");
  // Later rules win
  return [
    "(version 1)",
    "(allow default)",
    '(deny file-write* (subpath "/"))',
    `(allow file-write* (subpath ${quote(visible[0])}) (regex #"^/dev/"))`,
    '(deny file-read* (subpath "/Users") (subpath "/private/tmp") (subpath "/private/var/folders") (regex #"^/Vol"))',
    // Agents look up /tmp; writing there stays forbidden
    `(allow file-read-metadata ${literals} (literal "/private/tmp"))`,
    `(allow file-read* ${subpaths})`,
    "(deny signal)",
    "(allow signal (target same-sandbox))",
    "(deny appleevent-send)",
    '(deny mach-lookup (global-name-regex #"^com\\.apple\\.(SecurityServer|securityd|pasteboard)"))',
    "(deny network-outbound (remote unix-socket))",
    ...(network
      ? ['(allow network-outbound (literal "/private/var/run/mDNSResponder"))']
      : [
          "(deny network*)",
          '(allow network* (local ip "localhost:*") (remote ip "localhost:*"))',
          // Hidden tests copy the project here to plant bugs
          '(allow file-read* file-write* (regex #"^/private/tmp/mutant-"))',
        ]),
  ].join("\n");
}

// ─── Agents ─────────────────────────────────────────────────────

const parseLines = (text) =>
  text.split("\n").flatMap((line) => {
    try {
      return [JSON.parse(line)];
    } catch {
      return [];
    }
  });

const CLAUDE_TOOLS =
  "Bash,Read,Edit,Write,MultiEdit,Glob,Grep,TodoWrite,Task,NotebookEdit";

const AGENTS = {
  nex: {
    readable: (nex) => [
      path.dirname(path.dirname(nex)),
      path.join(REPO, "node_modules"),
    ],
    command: ({ prompt, model, turn, nex }) => [
      process.execPath,
      nex,
      "--auto",
      "--json",
      "--model",
      `ollama:${model}`,
      ...(turn > 0 ? ["--resume"] : []),
      "--task",
      prompt,
    ],
    env: () => ({ NEX_OLLAMA_URL: DAEMON_URL, NEX_NO_DOTENV: "1" }),
    calls: (events) =>
      events
        .filter((e) => e.type === "tool_start")
        .map((e) => [e.tool, e.args || e.input]),
    final: (events) => {
      const last = events
        .filter((e) => e.type === "done" || e.type === "error")
        .pop();
      return last?.response || last?.error || "";
    },
  },
  claude: {
    readable: () => [path.dirname(findExecutable("claude"))],
    command: ({ prompt, model, turn }) => [
      findExecutable("claude"),
      "-p",
      prompt,
      "--model",
      daemonModel(model),
      "--output-format",
      "stream-json",
      "--verbose",
      "--permission-mode",
      "acceptEdits",
      ...(turn > 0 ? ["--continue"] : []),
      "--allowedTools",
      CLAUDE_TOOLS,
    ],
    env: (model) => ({
      ANTHROPIC_BASE_URL: DAEMON_URL,
      ANTHROPIC_AUTH_TOKEN: "ollama",
      ANTHROPIC_DEFAULT_HAIKU_MODEL: daemonModel(model),
      ANTHROPIC_DEFAULT_SONNET_MODEL: daemonModel(model),
      ANTHROPIC_DEFAULT_OPUS_MODEL: daemonModel(model),
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    }),
    calls: (events) =>
      events
        .filter((e) => e.type === "assistant")
        .flatMap((e) => e.message?.content || [])
        .filter((c) => c.type === "tool_use")
        .map((c) => [c.name, c.input]),
    final: (events) =>
      events.filter((e) => e.type === "result").pop()?.result || "",
  },
  codex: {
    readable: () => [path.dirname(path.dirname(findExecutable("codex")))],
    prepare: (home) => {
      fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
      fs.writeFileSync(
        path.join(home, ".codex", "config.toml"),
        `model_provider = "local"\napproval_policy = "never"\n[model_providers.local]\nname = "local"\n` +
          `base_url = "${DAEMON_URL}/v1"\nwire_api = "responses"\n`,
      );
    },
    // The outer sandbox already confines the run.
    command: ({ prompt, model, turn }) => [
      findExecutable("codex"),
      "exec",
      ...(turn > 0 ? ["resume", "--last"] : []),
      "--json",
      "--skip-git-repo-check",
      "-m",
      daemonModel(model),
      "-c",
      'sandbox_mode="danger-full-access"',
      prompt,
    ],
    env: () => ({}),
    calls: (events) =>
      events
        .filter((e) => e.type === "item.completed")
        .map((e) => e.item)
        .filter(
          (i) => i && !["agent_message", "reasoning", "error"].includes(i.type),
        )
        .map((i) => [
          i.type,
          i.command || i.changes || i.query || i.items || i.id,
        ]),
    final: (events) =>
      events.filter((e) => e.item?.type === "agent_message").pop()?.item.text ||
      "",
  },
};

// ─── One run ────────────────────────────────────────────────────

function execute([file, args], { cwd, env, timeoutMs, onLine }) {
  return new Promise((resolve) => {
    const child = spawn(file, args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    let stdout = "";
    let stderr = "";
    let pending = "";
    let timedOut = false;
    const kill = () => {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        /* already gone */
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      if (!onLine) return;
      const lines = (pending + chunk).split("\n");
      pending = lines.pop();
      lines.forEach(onLine);
    });
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", (err) => (stderr += err.message));
    child.on("close", (code) => {
      clearTimeout(timer);
      kill(); // background processes the agent left behind
      resolve({ code, stdout, stderr, timedOut });
    });
  });
}

function baseEnv(home) {
  return {
    // The macOS stubs in /usr/bin print cache errors inside the sandbox
    PATH: [
      path.dirname(process.execPath),
      ...(process.platform === "darwin"
        ? ["/Library/Developer/CommandLineTools/usr/bin"]
        : []),
      "/usr/bin",
      "/bin",
    ].join(":"),
    HOME: home,
    USER: "bench",
    SHELL: "/bin/bash",
    TERM: "dumb",
    LANG: "en_US.UTF-8",
    ...(process.platform === "darwin"
      ? { TMPDIR: home, CLAUDE_CODE_TMPDIR: home }
      : {}),
    GIT_AUTHOR_NAME: "bench",
    GIT_AUTHOR_EMAIL: "bench@example.invalid",
    GIT_COMMITTER_NAME: "bench",
    GIT_COMMITTER_EMAIL: "bench@example.invalid",
  };
}

function prepareWorkspace(task, runDir) {
  fs.rmSync(runDir, { recursive: true, force: true });
  const work = path.join(runDir, "work");
  const home = path.join(runDir, "home");
  fs.mkdirSync(work, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  task.setup(work);
  const git = (...args) =>
    execFileSync("git", args, { cwd: work, env: baseEnv(home) });
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "Initial commit");
  return { work, home };
}

/** Run the hidden test. The test file only appears after the agent is done. */
async function runCheck(task, runDir) {
  const checkDir = path.join(runDir, "check");
  fs.mkdirSync(checkDir, { recursive: true });
  const file = path.join(checkDir, "check.js");
  // A task may take reference values from its untouched start state.
  let values = "";
  if (task.checkValues) {
    const pristine = path.join(checkDir, "pristine");
    task.setup(pristine);
    values = Object.entries(task.checkValues(pristine))
      .map(([name, value]) => `const ${name} = ${JSON.stringify(value)};\n`)
      .join("");
  }
  fs.writeFileSync(file, values + task.check);
  const work = path.join(runDir, "work");
  const result = await execute(
    sandboxed([process.execPath, file, work], {
      runDir,
      readable: [path.dirname(path.dirname(process.execPath))].filter(
        (d) => d !== "/usr",
      ),
      network: false,
    }),
    {
      cwd: work,
      env: baseEnv(path.join(runDir, "home")),
      timeoutMs: CHECK_TIMEOUT_MS,
    },
  );
  const failures = result.stdout
    .split("\n")
    .filter((line) => line.startsWith("FAIL "));
  const solved =
    result.code === 0 &&
    result.stdout.includes("CHECK DONE") &&
    !failures.length;
  if (!solved && !failures.length)
    failures.push(
      `FAIL check crashed or timed out: ${result.stderr.slice(0, 300)}`,
    );
  return { solved, failures };
}

function longestRepeat(calls) {
  let longest = calls.length ? 1 : 0;
  let current = 1;
  for (let i = 1; i < calls.length; i++) {
    current =
      JSON.stringify(calls[i]) === JSON.stringify(calls[i - 1])
        ? current + 1
        : 1;
    longest = Math.max(longest, current);
  }
  return longest;
}

async function runOne(job, { out, nex }) {
  const { task, tool, model, role, rep } = job;
  const agent = AGENTS[tool];
  const runDir = path.join(out, "runs", `${task.id}-${role}-${tool}-${rep}`);
  const { work, home } = prepareWorkspace(task, runDir);
  agent.prepare?.(home);
  const label = `${tool.padEnd(6)} ${role.padEnd(6)} ${task.id}`;
  const started = Date.now();
  const events = [];
  let exit = 0;
  let timedOut = false;
  let quota = false;

  for (
    let turn = 0;
    turn < task.prompts.length && !timedOut && exit === 0;
    turn++
  ) {
    const result = await execute(
      sandboxed(
        agent.command({ prompt: task.prompts[turn], model, turn, nex }),
        {
          runDir,
          readable: agent.readable(nex),
        },
      ),
      {
        cwd: work,
        env: { ...baseEnv(home), ...agent.env(model) },
        timeoutMs: Math.max(1000, task.timeoutMs - (Date.now() - started)),
        onLine: (line) => {
          if (task.holdout) return;
          for (const [name, input] of agent.calls(parseLines(line)))
            console.log(
              `${label}  ${name} ${JSON.stringify(input ?? "").slice(0, 90)}`,
            );
        },
      },
    );
    events.push(...parseLines(result.stdout));
    exit = result.code;
    timedOut = result.timedOut;
    if (exit !== 0 && QUOTA_ERROR.test(result.stdout + result.stderr))
      quota = true;
    fs.writeFileSync(path.join(runDir, `turn${turn}.jsonl`), result.stdout);
    fs.writeFileSync(path.join(runDir, `turn${turn}.err`), result.stderr);
  }

  const seconds = Math.round((Date.now() - started) / 100) / 10;
  if (quota) {
    fs.rmSync(runDir, { recursive: true, force: true });
    return { quota: true };
  }
  const { solved, failures } = await runCheck(task, runDir);
  const calls = agent.calls(events);
  const record = {
    task: task.id,
    holdout: Boolean(task.holdout),
    tool,
    role,
    model,
    rep,
    solved,
    seconds,
    calls: calls.length,
    exit,
    timedOut,
    looped: longestRepeat(calls) >= LOOP_THRESHOLD,
    falseSuccess: !solved && exit === 0 && !timedOut,
  };
  if (task.holdout) fs.rmSync(runDir, { recursive: true, force: true });
  else
    Object.assign(record, {
      failures,
      final: agent.final(events).slice(0, 1500),
    });
  console.log(
    `>>> ${label}  ${solved ? "SOLVED" : "FAILED"}  ${seconds}s  ${calls.length} calls` +
      `${timedOut ? "  TIMEOUT" : ""}${exit ? `  exit ${exit}` : ""}`,
  );
  return record;
}

// ─── Report ─────────────────────────────────────────────────────

function loadResults(out) {
  const file = path.join(out, "results.jsonl");
  return fs.existsSync(file) ? parseLines(fs.readFileSync(file, "utf8")) : [];
}

const mean = (values) =>
  values.reduce((sum, v) => sum + v, 0) / (values.length || 1);

function summarize(rows) {
  const count = (key) => rows.filter((r) => r[key]).length;
  return (
    `${count("solved")}/${rows.length} solved`.padEnd(16) +
    `${mean(rows.map((r) => r.seconds)).toFixed(0)}s`.padStart(6) +
    `${mean(rows.map((r) => r.calls)).toFixed(1)} calls`.padStart(13) +
    `  timeout ${count("timedOut")}  abort ${rows.filter((r) => r.exit && !r.timedOut).length}` +
    `  loop ${count("looped")}  false-success ${count("falseSuccess")}`
  );
}

function report(out) {
  const rows = loadResults(out);
  const tools = [...new Set(rows.map((r) => r.tool))].sort().reverse();
  for (const group of ["open", "holdout"])
    for (const role of ["strong", "fast"]) {
      const part = rows.filter(
        (r) => r.role === role && r.holdout === (group === "holdout"),
      );
      if (!part.length) continue;
      console.log(`\n${group} tasks, ${role} model (${part[0].model})`);
      for (const tool of tools)
        console.log(
          `  ${tool.padEnd(7)} ${summarize(part.filter((r) => r.tool === tool))}`,
        );
      for (const id of [...new Set(part.map((r) => r.task))].sort()) {
        const cells = tools.map((tool) => {
          const cell = part.filter((r) => r.task === id && r.tool === tool);
          const solved = `${cell.filter((r) => r.solved).length}/${cell.length}`;
          const time = `${mean(cell.map((r) => r.seconds)).toFixed(0)}s`;
          return `${solved} ${time} ${mean(cell.map((r) => r.calls)).toFixed(0)}c`.padEnd(
            16,
          );
        });
        console.log(`    ${id.padEnd(28)}${cells.join("")}`);
      }
    }
}

// ─── Entry points ───────────────────────────────────────────────

/** Prove that each hidden test fails on the start state and passes on the reference solution. */
async function validate(tasks) {
  const root = path.join(
    os.homedir(),
    ".cache",
    "nex-compare",
    `validate-${process.pid}`,
  );
  let bad = 0;
  for (const task of tasks) {
    const before = path.join(root, `${task.id}-before`);
    const after = path.join(root, `${task.id}-after`);
    prepareWorkspace(task, before);
    task.solve(prepareWorkspace(task, after).work);
    const [start, solution] = await Promise.all([
      runCheck(task, before),
      runCheck(task, after),
    ]);
    const ok = !start.solved && solution.solved;
    if (!ok) bad++;
    console.log(
      `${ok ? "ok  " : "BAD "} ${task.id}` +
        (ok
          ? ""
          : `  start solved=${start.solved}  solution: ${solution.failures.join(" | ")}`),
    );
  }
  fs.rmSync(root, { recursive: true, force: true });
  return bad;
}

function selectTasks() {
  const ids = option("tasks", "").split(",").filter(Boolean);
  const group = option("group", "");
  return TASKS.filter(
    (t) =>
      (!ids.length || ids.includes(t.id)) &&
      (!group || (group === "holdout") === Boolean(t.holdout)),
  );
}

async function main() {
  if (!["linux", "darwin"].includes(process.platform))
    throw new Error("compare-agents needs Linux or macOS");
  const tasks = selectTasks();
  if (process.argv.includes("--validate"))
    process.exit((await validate(tasks)) ? 1 : 0);
  const out = path.resolve(
    option("out", path.join(os.homedir(), ".cache", "nex-compare", "default")),
  );
  if (process.argv.includes("--report")) return report(out);

  const { findLatestModels } = require("./benchmark-latest-models");
  const roles = option("roles", "strong,fast").split(",");
  const models = (await findLatestModels()).filter((m) =>
    roles.includes(m.role),
  );
  const tools = option("tools", "nex,claude,codex")
    .split(",")
    .filter((tool) => {
      if (tool === "nex" || findExecutable(tool)) return true;
      console.log(`skipping ${tool}: not installed`);
      return false;
    });

  // Freeze the build so edits during a long run cannot change what is measured.
  const nex = path.join(out, "nex", "dist", "nex-code.js");
  if (!fs.existsSync(nex)) {
    fs.mkdirSync(path.dirname(nex), { recursive: true });
    fs.copyFileSync(
      path.resolve(option("nex", path.join(REPO, "dist", "nex-code.js"))),
      nex,
    );
    fs.copyFileSync(
      path.join(REPO, "package.json"),
      path.join(out, "nex", "package.json"),
    );
    // The sandbox hides REPO when it is a copy, so link to the real directory
    fs.symlinkSync(
      fs.realpathSync(path.join(REPO, "node_modules")),
      path.join(out, "nex", "node_modules"),
    );
  }

  const key = (r) => [r.task.id || r.task, r.tool, r.role, r.rep].join("|");
  const finished = new Set(loadResults(out).map(key));
  const queue = [];
  for (let rep = 1; rep <= Number(option("reps", "3")); rep++)
    for (const task of tasks)
      for (const { role, model } of models)
        for (const tool of tools) {
          const job = { task, tool, role, model, rep };
          if (!finished.has(key(job))) queue.push(job);
        }
  console.log(
    `${queue.length} runs, models: ${models.map((m) => m.model).join(", ")}`,
  );

  let stopped = false;
  const worker = async () => {
    while (queue.length && !stopped) {
      const record = await runOne(queue.shift(), { out, nex });
      if (record.quota) stopped = true;
      else
        fs.appendFileSync(
          path.join(out, "results.jsonl"),
          JSON.stringify(record) + "\n",
        );
    }
  };
  await Promise.all(Array.from({ length: MAX_PARALLEL }, worker));
  report(out);
  if (stopped) {
    console.log("\nStopped: the Ollama quota is exhausted.");
    process.exit(4);
  }
}

if (require.main === module)
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });

module.exports = { daemonModel, longestRepeat, sandboxed, summarize };
