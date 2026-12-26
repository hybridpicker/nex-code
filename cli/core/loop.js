/**
 * cli/core/loop.js — Lean agent core (prototype, enabled with NEX_CORE=lean)
 *
 * Sends messages and tools to the model, runs the tool calls it asks for, returns
 * the results, and ends when the model answers without calling a tool.
 * It never judges or rewrites the model's text and never injects advice.
 *
 * A run stops early only for: an unavailable provider, identical repeated calls,
 * the turn limit, the SSH limit, a failed git preflight, or a user abort. Each of
 * these ends with an explicit failure message instead of a guessed summary.
 *
 * Safety is not implemented here. The host (cli/agent.js) prepares and executes
 * each call, which covers plan mode, --scope, permissions, confirmations, hooks
 * and secret scrubbing; cli/tools applies the rules from cli/safety.js.
 */

"use strict";

const registry = require("../providers/registry");
const contextEngine = require("../context-engine");
const { autoSave, flushAutoSave } = require("../session");
const { trackUsage } = require("../costs");
const { estimateTokens } = contextEngine;
const { getCount, incCount } = require("../loop-guard");

const DEFAULT_MAX_TURNS = 50;
const DEFAULT_STALL_MS = 120000;
// Retries per kind of provider error and model response, see classifyProviderError
const RETRY_LIMITS = {
  retry: 5,
  rate_limit: 5,
  context: 2,
  empty: 2,
  stall: 1,
};
const MAX_IDENTICAL_TURNS = 3;
const BACKGROUND_WAIT_MS = 45000;

// headless mode and server mode both recognize this phrase as a failed run
const FAILURE_PREFIX = "Stopping without reporting success";

// Free of side effects and shared state, so calls may overlap
const READ_ONLY_TOOLS = new Set([
  "read_file",
  "list_directory",
  "search_files",
  "glob",
  "grep",
  "git_status",
  "git_diff",
  "git_log",
  "git_show",
  "web_fetch",
  "web_search",
]);
const EDIT_TOOLS = new Set(["write_file", "edit_file", "patch_file"]);
// Waiting for a shell legitimately repeats the same call
const POLLING_TOOLS = new Set(["bash_output"]);

// ─── SSH limits (same thresholds as the existing core) ───────

const SSH_PAUSE_AFTER = 10;
const SSH_STOP_AFTER = 16;
const SSH_REPEAT_LIMIT = 5;
const SSH_CALLS_LEFT_AFTER_PAUSE = 4;

/** SSH state of one conversation; the host keeps it across runs. */
function createSshState() {
  return { consecutive: 0, paused: false, storms: 0, commands: new Map() };
}

/**
 * Count a tool call against the SSH limits.
 * @returns {{ stop: boolean, message: string } | null} null when the call may run
 */
function checkSshLimit(state, prep) {
  if (prep.fnName !== "ssh_exec") {
    if (prep.canExecute !== false) state.consecutive = 0;
    return null;
  }
  state.consecutive++;
  if (state.paused) {
    return {
      stop: state.consecutive >= SSH_STOP_AFTER,
      message: `BLOCKED: SSH is paused after ${SSH_PAUSE_AFTER} calls in a row. Answer with what you have found so far.`,
    };
  }
  if (state.consecutive >= SSH_PAUSE_AFTER) {
    state.paused = true;
    state.storms++;
  }
  const key = String(prep.args?.command || "")
    .replace(/\d+/g, "N")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 100);
  if (getCount(state.commands, key) >= SSH_REPEAT_LIMIT) {
    return {
      stop: false,
      message: `BLOCKED: this SSH command already ran ${SSH_REPEAT_LIMIT} times. Use the existing results.`,
    };
  }
  incCount(state.commands, key);
  return null;
}

/** An answer to the user lifts the first pause; after the second it stays. */
function relaxSshLimit(state) {
  if (!state.paused || state.storms >= 2) return;
  state.paused = false;
  state.consecutive = SSH_PAUSE_AFTER - SSH_CALLS_LEFT_AFTER_PAUSE;
}

// ─── Provider calls ──────────────────────────────────────────

class RunAborted extends Error {}

/** @returns {keyof RETRY_LIMITS | "fatal"} */
function classifyProviderError(err) {
  if (err?.kind) return err.kind;
  const text = `${err?.code || ""} ${err?.message || err}`;
  const status = Number(
    (text.match(/\bHTTP[ _](\d{3})\b/) || text.match(/^\s*(\d{3})\b/) || [])[1],
  );
  if (status === 429) return "rate_limit";
  if (status === 400 || status === 413) return "context";
  if (status >= 500 || status === 408) return "retry";
  if (status) return "fatal";
  return /ECONN(?:RESET|ABORTED)|ETIMEDOUT|EAI_AGAIN|EPIPE|socket (?:hang up|disconnected)|\bTLS\b|timeout|fetch failed|network error/i.test(
    text,
  )
    ? "retry"
    : "fatal";
}

function retryDelay(kind, attempt) {
  if (kind === "rate_limit")
    return Math.min(10000 * 2 ** (attempt - 1), 120000);
  if (kind === "retry") return Math.min(2000 * 2 ** (attempt - 1), 30000);
  return 0; // waiting does not help
}

/** Sleep that ends early, with an error, when the run is aborted. */
function waitFor(ms, signal) {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new RunAborted());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function providerError(kind, message) {
  return Object.assign(new Error(message), { kind });
}

/** One streamed model response; rejects when aborted, silent or empty. */
async function requestResponse(api, tools, { signal, stallMs, output }) {
  if (signal?.aborted) throw new RunAborted();
  output.startResponse();
  const controller = new AbortController();
  let lastActivity = Date.now();
  let text = "";
  let stallTimer;
  let onAbort;

  // A provider that ignores the signal must not keep the run waiting
  const interrupted = new Promise((_, reject) => {
    const cut = (err) => {
      reject(err);
      controller.abort();
    };
    onAbort = () => cut(new RunAborted());
    signal?.addEventListener("abort", onAbort, { once: true });
    stallTimer = setInterval(
      () => {
        if (Date.now() - lastActivity >= stallMs)
          cut(
            providerError(
              "stall",
              `no response for ${Math.round(stallMs / 1000)}s`,
            ),
          );
      },
      Math.max(10, Math.min(5000, stallMs / 2)),
    );
  });

  try {
    const response = await Promise.race([
      registry.callStream(api, tools, {
        signal: controller.signal,
        onToken: (token) => {
          if (controller.signal.aborted) return;
          lastActivity = Date.now();
          text += token;
          output.token(token);
        },
        onThinkingToken: () => {
          lastActivity = Date.now();
          if (!controller.signal.aborted) output.thinking();
        },
      }),
      interrupted,
    ]);
    if (signal?.aborted) throw new RunAborted();

    const toolCalls = (response?.tool_calls || []).filter(
      (tc) => tc?.function?.name,
    );
    const content = response?.content || text;
    if (toolCalls.length === 0 && !content.trim())
      throw providerError("empty", "the model returned an empty response");
    return { ...response, content, tool_calls: toolCalls };
  } finally {
    clearInterval(stallTimer);
    signal?.removeEventListener("abort", onAbort);
    output.endResponse();
  }
}

// ─── The run ─────────────────────────────────────────────────

/**
 * Run one user request to its end.
 *
 * @param {string|Array} userInput
 * @param {object} host - conversation state and tool execution, see _leanHost()
 *   in cli/agent.js
 * @param {{ hooks?: object, output?: object, maxTurns?: number, stallMs?: number }} [options]
 * @returns {Promise<{ success: boolean, status: string, turns: number,
 *   toolCalls: number, filesModified: string[], reason?: string }>}
 */
async function runLeanLoop(userInput, host, options = {}) {
  const maxTurns = options.maxTurns || DEFAULT_MAX_TURNS;
  const stallMs = options.stallMs || DEFAULT_STALL_MS;
  const output = options.output || createHookOutput(options.hooks);
  const messages = host.getMessages();
  const signal = host.getAbortSignal();
  const wait = host.wait || waitFor;
  const filesModified = new Set();
  const summaries = new WeakMap();
  let api = null;
  let turns = 0;
  let toolCalls = 0;

  const record = (message) => {
    messages.push(message);
    if (api) api.push(message);
  };

  const finish = (status, reason) => {
    const success = status === "complete";
    if (!success) {
      const files = [...filesModified];
      const message =
        `${FAILURE_PREFIX}: ${reason}\n\n` +
        `${turns} turns, ${toolCalls} tool calls. ` +
        (files.length > 0
          ? `Files changed, result not checked: ${files.join(", ")}`
          : "No files were changed with the edit tools.");
      record({ role: "assistant", content: message });
      output.failure(message);
    }
    autoSave(messages);
    flushAutoSave();
    host.scoreSession(messages);
    return {
      success,
      status,
      turns,
      toolCalls,
      filesModified: [...filesModified],
      ...(reason ? { reason } : {}),
    };
  };

  /** Ask the model; temporary errors are retried and do not cost a turn. */
  async function askModel(tools) {
    const attempts = {};
    for (;;) {
      try {
        const response = await requestResponse(api, tools, {
          signal,
          stallMs,
          output,
        });
        countUsage(response, api);
        return response;
      } catch (err) {
        if (err instanceof RunAborted || signal?.aborted)
          throw new RunAborted();
        const kind = classifyProviderError(err);
        host.setLastError(err.message);
        const attempt = (attempts[kind] = (attempts[kind] || 0) + 1);
        if (!(attempt <= RETRY_LIMITS[kind])) throw err;
        if (kind === "context") {
          const compressed = contextEngine.forceCompress(
            api,
            tools,
            attempt > 1,
          );
          if (!(compressed.tokensRemoved > 0)) throw err;
          api = [...compressed.messages];
        }
        const delay = retryDelay(kind, attempt);
        output.notice(
          `${err.message} — retry ${attempt}/${RETRY_LIMITS[kind]}` +
            (delay ? ` in ${delay / 1000}s` : ""),
        );
        if (delay) await wait(delay, signal);
      }
    }
  }

  /** Run one checked call; always resolves to a tool message. */
  async function runCall(prep) {
    try {
      const { msg, summary } = await host.executeTool(prep);
      summaries.set(prep, summary);
      const text = toolText(msg);
      if (
        EDIT_TOOLS.has(prep.fnName) &&
        prep.args?.path &&
        !host.isToolError(prep.fnName, text)
      )
        filesModified.add(prep.args.path);
      return msg;
    } catch (err) {
      return toolMessage(prep.callId, `ERROR: ${err?.message || err}`);
    }
  }

  /** Run one response's calls: neighbouring reads together, the rest one by one. */
  async function runCalls(requested) {
    const results = new Array(requested.length);
    let reads = [];
    let sshStop = null;
    let userAnswered = false;
    const flushReads = async () => {
      const batch = reads;
      reads = [];
      for (const { prep } of batch) output.toolStart(prep);
      await Promise.all(
        batch.map(async ({ index, prep }) => {
          results[index] = await runCall(prep);
        }),
      );
      for (const { prep } of batch) output.toolEnd(summaries.get(prep));
    };

    for (let index = 0; index < requested.length; index++) {
      const tc = requested[index];
      if (signal?.aborted || sshStop) {
        await flushReads();
        results[index] = toolMessage(tc.id, "CANCELLED: the run was stopped.");
        continue;
      }
      if (userAnswered) {
        // These calls were chosen before the user replied
        results[index] = toolMessage(
          tc.id,
          "NOT RUN: the user has just answered your question. Decide again with that answer.",
        );
        continue;
      }
      let prep;
      try {
        prep = await host.prepareToolCall(tc);
      } catch (err) {
        results[index] = toolMessage(tc.id, `ERROR: ${err?.message || err}`);
        continue;
      }
      if (!prep.canExecute) {
        results[index] = prep.errorResult;
        continue;
      }
      const limit = checkSshLimit(host.sshState, prep);
      if (limit) {
        results[index] = toolMessage(tc.id, limit.message);
        if (limit.stop) sshStop = limit;
        continue;
      }
      if (READ_ONLY_TOOLS.has(prep.fnName)) {
        reads.push({ index, prep });
      } else {
        await flushReads();
        output.toolStart(prep);
        results[index] = await runCall(prep);
        output.toolEnd(summaries.get(prep));
        userAnswered = prep.fnName === "ask_user";
      }
    }
    await flushReads();
    return { results, sshStop };
  }

  // ── Start ──
  host.setLastError(null);
  record({ role: "user", content: await host.buildUserContent(userInput) });
  host.trimHistory();

  const blocked = await host.gitPreflight();
  if (blocked) return finish("blocked", blocked);

  api = [
    { role: "system", content: await host.buildSystemPrompt() },
    ...messages,
  ];
  let previousTurn = null;
  let identicalTurns = 0;

  // ── Loop ──
  try {
    while (turns < maxTurns) {
      if (signal?.aborted) throw new RunAborted();
      const note = host.drainNote();
      if (note)
        record({ role: "user", content: `[User note mid-run]: ${note}` });
      host.drainBackgroundJobs(api);

      const tools = host.getTools();
      const fitted = await contextEngine.fitToContext(api, tools);
      api = [...fitted.messages];
      if (fitted.tokensRemoved > 0)
        output.notice(
          `context compressed, ~${fitted.tokensRemoved} tokens freed`,
        );

      const response = await askModel(tools);
      turns++;

      const requested = response.tool_calls.map((tc, i) => ({
        ...tc,
        id: tc.id || `lean-${Date.now().toString(36)}-${turns}-${i}`,
      }));
      record({
        role: "assistant",
        content: response.content,
        ...(response.reasoning_content
          ? { reasoning_content: response.reasoning_content }
          : {}),
        ...(requested.length > 0 ? { tool_calls: requested } : {}),
      });

      if (requested.length === 0) {
        if (host.hasBackgroundJobs() && (await collectBackgroundJobs()))
          continue;
        relaxSshLimit(host.sshState);
        host.onAnswer(response.content);
        return finish("complete");
      }

      toolCalls += requested.length;
      const { results, sshStop } = await runCalls(requested);
      results.forEach(record);
      autoSave(messages);

      if (sshStop)
        return finish(
          "ssh_limit",
          `${SSH_STOP_AFTER} SSH calls in a row without an answer.`,
        );

      const names = requested.map((tc) => tc.function.name);
      const thisTurn = JSON.stringify([
        requested.map((tc) => tc.function),
        results.map((m) => m.content),
      ]);
      const repeats =
        thisTurn === previousTurn && !names.every((n) => POLLING_TOOLS.has(n));
      identicalTurns = repeats ? identicalTurns + 1 : 1;
      previousTurn = thisTurn;
      if (identicalTurns >= MAX_IDENTICAL_TURNS && !signal?.aborted)
        return finish(
          "repeated_calls",
          `the model repeated the same call ${identicalTurns} times with the same result (${[...new Set(names)].join(", ")}).`,
        );
    }
    return finish("turn_limit", `the turn limit of ${maxTurns} was reached.`);
  } catch (err) {
    if (err instanceof RunAborted)
      return finish("aborted", "the run was cancelled by the user.");
    host.setLastError(err.message);
    return finish("provider_error", `${err.message}${authHint(err)}`);
  }

  /** Wait for background agents; true when they added results to the history. */
  async function collectBackgroundJobs() {
    const before = messages.length;
    const deadline = Date.now() + BACKGROUND_WAIT_MS;
    do {
      host.drainBackgroundJobs(api);
      if (messages.length > before) return true;
      await wait(500, signal);
    } while (host.hasBackgroundJobs() && Date.now() < deadline);
    return false;
  }
}

// ─── Small helpers ───────────────────────────────────────────

function toolMessage(id, content) {
  return { role: "tool", content, tool_call_id: id };
}

/** Text of a message whose content may also hold images. */
function toolText(message) {
  if (typeof message?.content === "string") return message.content;
  if (!Array.isArray(message?.content)) return "";
  return message.content.map((part) => part?.text || "").join("\n");
}

function authHint(err) {
  return /\bHTTP[ _]40[13]\b/.test(err.message)
    ? ". Check the API key of the active provider."
    : "";
}

function countUsage(response, api) {
  const usage = response.usage || {
    prompt_tokens: estimateTokens(api.map(toolText).join(" ")),
    completion_tokens: estimateTokens(response.content),
  };
  trackUsage(
    registry.getActiveProviderName(),
    registry.getActiveModelId(),
    usage.prompt_tokens || 0,
    usage.completion_tokens || 0,
  );
}

// ─── Output ──────────────────────────────────────────────────

/**
 * Output for headless and server mode. onToolStart and onToolEnd are emitted by
 * the host's executeTool; the caller reads failures from the last message.
 */
function createHookOutput(hooks) {
  return {
    startResponse() {},
    token: (text) => hooks?.onToken?.(text),
    thinking: () => hooks?.onThinkingToken?.(),
    toolStart() {},
    toolEnd() {},
    endResponse() {},
    notice() {},
    failure() {},
  };
}

/** Plain terminal output for interactive sessions. */
function createTerminalOutput() {
  const { C, Spinner, formatSectionHeader, getThinkingVerb } = require("../ui");
  const { StreamRenderer } = require("../render");
  let stream = null;
  let spinner = null;
  let step = 0;

  const stopSpinner = () => {
    spinner?.stop();
    spinner = null;
  };
  return {
    startResponse() {
      spinner = new Spinner(getThinkingVerb());
      spinner.start();
    },
    token(text) {
      stopSpinner();
      stream = stream || new StreamRenderer();
      stream.push(text);
    },
    thinking() {},
    endResponse() {
      stopSpinner();
      stream?.flush();
      stream = null;
    },
    toolStart(prep) {
      if (prep.fnName !== "ask_user")
        console.log(formatSectionHeader([prep], ++step));
    },
    toolEnd(summary) {
      if (summary) console.log(summary);
    },
    notice: (text) => console.log(`${C.dim}  ${text}${C.reset}`),
    failure: (text) => console.log(`\n${C.yellow}${text}${C.reset}`),
  };
}

module.exports = {
  runLeanLoop,
  createTerminalOutput,
  createHookOutput,
  classifyProviderError,
  createSshState,
  checkSshLimit,
};
