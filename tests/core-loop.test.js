/**
 * tests/core-loop.test.js — Lean agent core (NEX_CORE=lean)
 *
 * Part 1 drives the loop with a stub host. Part 2 goes through processInput with
 * the real tools, safety rules and permissions; only the model is scripted.
 * Part 3 runs the CLI and checks exit codes and JSON events.
 *
 * Commands that reach the real bash tool must be harmless even if the rule
 * under test failed to stop them.
 */

jest.mock("../cli/providers/registry", () => ({
  ...jest.requireActual("../cli/providers/registry"),
  callStream: jest.fn(),
}));
jest.mock("../cli/session", () => ({
  ...jest.requireActual("../cli/session"),
  autoSave: jest.fn(),
  flushAutoSave: jest.fn(),
}));

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const { callStream } = require("../cli/providers/registry");
const { autoSave, flushAutoSave } = require("../cli/session");
const contextEngine = require("../cli/context-engine");
const {
  runLeanLoop,
  classifyProviderError,
  createSshState,
  checkSshLimit,
} = require("../cli/core/loop");

const call = (name, args = {}) => ({
  function: { name, arguments: JSON.stringify(args) },
});
const calls = (...tool_calls) => ({ content: "", tool_calls });
const answer = (content) => ({ content, tool_calls: [] });

/** Script the model: each step is a response, an Error, or a function. */
function script(...steps) {
  let n = 0;
  callStream.mockImplementation(async (messages, tools, options) => {
    const step = steps[Math.min(n++, steps.length - 1)];
    if (typeof step === "function") return step(messages, tools, options);
    if (step instanceof Error) throw step;
    if (step?.content) options.onToken?.(step.content);
    return step;
  });
}

const toolMsg = (prep, content) => ({
  msg: { role: "tool", content, tool_call_id: prep.callId },
  summary: prep.fnName,
});

function createHost(overrides = {}) {
  const messages = [];
  return {
    messages,
    getMessages: () => messages,
    buildUserContent: async (input) => input,
    trimHistory: jest.fn(),
    buildSystemPrompt: async () => "system prompt",
    getTools: () => [],
    getAbortSignal: () => null,
    prepareToolCall: async (tc) => ({
      callId: tc.id,
      fnName: tc.function.name,
      args: JSON.parse(tc.function.arguments),
      canExecute: true,
    }),
    executeTool: jest.fn(async (prep) => toolMsg(prep, `ok ${prep.fnName}`)),
    isToolError: (_name, content) => /^(ERROR|BLOCKED)/.test(content),
    gitPreflight: async () => null,
    onAnswer: jest.fn(),
    drainNote: () => null,
    drainBackgroundJobs: () => {},
    hasBackgroundJobs: () => false,
    scoreSession: jest.fn(),
    setLastError: jest.fn(),
    sshState: createSshState(),
    wait: jest.fn(async () => {}),
    ...overrides,
  };
}

const hooks = () => ({
  onToken: jest.fn(),
  onThinkingToken: jest.fn(),
  onToolStart: jest.fn(),
  onToolEnd: jest.fn(),
});
const run = (host, opts = {}) =>
  runLeanLoop("do it", host, { hooks: hooks(), ...opts });
const last = (host) => host.messages[host.messages.length - 1];

/** Every tool call needs exactly one result, or providers reject the history. */
function expectPairedToolCalls(messages) {
  const asked = messages.flatMap((m) =>
    (m.tool_calls || []).map((tc) => tc.id),
  );
  const answered = messages
    .filter((m) => m.role === "tool")
    .map((m) => m.tool_call_id);
  expect(asked.every(Boolean)).toBe(true);
  expect(answered).toEqual(asked);
}

beforeEach(() => {
  jest.clearAllMocks();
  contextEngine.invalidateFitToContextCache();
});

describe("lean core loop", () => {
  test("ends with the model's own answer when it calls no tool", async () => {
    script(answer("Done."));
    const host = createHost();
    const result = await run(host);
    expect(result).toMatchObject({
      success: true,
      status: "complete",
      turns: 1,
    });
    expect(host.messages).toEqual([
      { role: "user", content: "do it" },
      { role: "assistant", content: "Done." },
    ]);
    expect(autoSave).toHaveBeenLastCalledWith(host.messages);
    expect(flushAutoSave).toHaveBeenCalled();
  });

  test("returns tool results to the model until it answers", async () => {
    let seen;
    script(calls(call("read_file", { path: "a" })), (messages) => {
      seen = messages.map((m) => m.role);
      return answer("It says ok.");
    });
    const host = createHost();
    const result = await run(host);
    expect(seen).toEqual(["system", "user", "assistant", "tool"]);
    expect(result).toMatchObject({ success: true, turns: 2, toolCalls: 1 });
  });

  test("adds no steering messages and keeps the final answer as it is", async () => {
    script(
      calls(call("read_file", { path: "a" })),
      calls(call("edit_file", { path: "a" })),
      calls(call("read_file", { path: "a", line_start: 2 })),
      answer("Fixed a, it already existed. Would you like more?"),
    );
    const host = createHost();
    await run(host);
    expect(host.messages.filter((m) => m.role === "user")).toHaveLength(1);
    expect(last(host).content).toBe(
      "Fixed a, it already existed. Would you like more?",
    );
  });

  test("gives calls without an id one that matches their result", async () => {
    script(calls(call("read_file"), call("grep")), answer("ok"));
    const host = createHost();
    await run(host);
    expect(new Set(host.messages[1].tool_calls.map((tc) => tc.id)).size).toBe(
      2,
    );
    expectPairedToolCalls(host.messages);
  });

  test("runs reads in parallel and everything else alone, in order", async () => {
    const log = [];
    let active = 0;
    const host = createHost({
      executeTool: async (prep) => {
        log.push(`${prep.fnName} start, ${++active} active`);
        await new Promise((r) => setTimeout(r, 5));
        active--;
        log.push(`${prep.fnName} end`);
        return toolMsg(prep, prep.fnName);
      },
    });
    script(
      calls(call("read_file"), call("grep"), call("edit_file"), call("bash")),
      answer("ok"),
    );
    await run(host);
    expect(log).toEqual([
      "read_file start, 1 active",
      "grep start, 2 active",
      "read_file end",
      "grep end",
      "edit_file start, 1 active",
      "edit_file end",
      "bash start, 1 active",
      "bash end",
    ]);
    expectPairedToolCalls(host.messages);
  });

  test("calls chosen before the user's answer are not run", async () => {
    script(calls(call("ask_user"), call("edit_file")), answer("ok"));
    const host = createHost();
    await run(host);
    expect(host.executeTool).toHaveBeenCalledTimes(1);
    expect(host.messages[3].content).toMatch(/^NOT RUN/);
    expectPairedToolCalls(host.messages);
  });

  test("a rejected call returns its reason and is not executed", async () => {
    const host = createHost({
      prepareToolCall: async (tc) => ({
        callId: tc.id,
        fnName: tc.function.name,
        args: {},
        canExecute: false,
        errorResult: { role: "tool", content: "DENIED", tool_call_id: tc.id },
      }),
    });
    script(calls(call("bash")), answer("I was not allowed to."));
    await run(host);
    expect(host.executeTool).not.toHaveBeenCalled();
    expect(host.messages[2].content).toBe("DENIED");
  });

  test("a throwing tool becomes an error result, not a crash", async () => {
    const host = createHost({
      executeTool: async () => {
        throw new Error("boom");
      },
    });
    script(calls(call("bash")), answer("It failed."));
    expect((await run(host)).success).toBe(true);
    expect(host.messages[2].content).toBe("ERROR: boom");
    expectPairedToolCalls(host.messages);
  });

  test("passes user notes to the model and the answer to the host", async () => {
    const notes = ["use tabs"];
    const host = createHost({ drainNote: () => notes.shift() || null });
    script(calls(call("read_file")), answer("1. Do this"));
    await run(host);
    expect(host.messages[1].content).toContain("use tabs");
    expect(host.onAnswer).toHaveBeenCalledWith("1. Do this");
  });

  test("lets the model use late background results", async () => {
    let pending = true;
    const host = createHost({
      hasBackgroundJobs: () => pending,
      drainBackgroundJobs: (api) => {
        if (!pending || callStream.mock.calls.length === 0) return;
        pending = false;
        const msg = { role: "user", content: "[BACKGROUND AGENT COMPLETED]" };
        host.messages.push(msg);
        api.push(msg);
      },
    });
    script(answer("Waiting."), answer("The agent found X."));
    await run(host);
    expect(last(host).content).toBe("The agent found X.");
  });

  test("compresses through the context engine and keeps the full history", async () => {
    const spy = jest
      .spyOn(contextEngine, "fitToContext")
      .mockImplementation(async (messages) => ({
        messages: messages.slice(-2),
      }));
    let sent;
    script(calls(call("read_file")), (messages) => {
      sent = messages.length;
      return answer("ok");
    });
    const host = createHost();
    await run(host);
    spy.mockRestore();
    expect(sent).toBe(2);
    expect(host.messages).toHaveLength(4);
  });
});

describe("lean core provider errors", () => {
  test.each([
    ["API Error [HTTP 503]: overloaded", "retry"],
    ["API Error [HTTP 429]: slow down", "rate_limit"],
    ["fetch failed", "retry"],
    ["read ECONNRESET", "retry"],
    ["connect ECONNREFUSED 127.0.0.1:1", "fatal"],
    ["API Error [HTTP 400]: prompt too long", "context"],
    ["API Error [HTTP 400]: port 5000 is not a number", "context"],
    ["API Error [HTTP 401]: unauthorized", "fatal"],
    ["API Error [HTTP 404]: model not found", "fatal"],
    ["unknown tool at line 503", "fatal"],
  ])("classifies %s as %s", (message, kind) => {
    expect(classifyProviderError(new Error(message))).toBe(kind);
  });

  test("retries a temporary error without using a turn", async () => {
    script(new Error("API Error [HTTP 503]: busy"), answer("Done."));
    const host = createHost();
    const result = await run(host, { maxTurns: 1 });
    expect(result).toMatchObject({ success: true, turns: 1 });
    expect(host.wait).toHaveBeenCalledTimes(1);
  });

  test("reports failure when the provider stays down", async () => {
    script(new Error("API Error [HTTP 503]: busy"));
    const host = createHost();
    const result = await run(host);
    expect(result).toMatchObject({ success: false, status: "provider_error" });
    expect(callStream).toHaveBeenCalledTimes(6);
    expect(last(host).content).toMatch(
      /^Stopping without reporting success: .*503/,
    );
    expect(host.setLastError).toHaveBeenLastCalledWith(
      expect.stringContaining("503"),
    );
  });

  test("does not retry a rejected key", async () => {
    script(new Error("API Error [HTTP 401]: unauthorized"));
    expect((await run(createHost())).status).toBe("provider_error");
    expect(callStream).toHaveBeenCalledTimes(1);
  });

  test("compresses and retries when the provider rejects the context", async () => {
    const spy = jest
      .spyOn(contextEngine, "forceCompress")
      .mockImplementation((messages) => ({ messages, tokensRemoved: 100 }));
    script(new Error("API Error [HTTP 400]: prompt too long"), answer("ok"));
    const result = await run(createHost());
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
    expect(result.success).toBe(true);
  });

  test.each([[answer("")], [undefined]])(
    "never reports success for an empty response (%p)",
    async (response) => {
      callStream.mockResolvedValue(response);
      expect(await run(createHost())).toMatchObject({
        success: false,
        status: "provider_error",
      });
      expect(callStream).toHaveBeenCalledTimes(3);
    },
  );

  test("asks again without waiting when a response is empty", async () => {
    script(answer(""), answer("Here it is."));
    const host = createHost();
    expect((await run(host)).success).toBe(true);
    expect(host.wait).not.toHaveBeenCalled();
  });

  test("cuts and retries a stream that went silent", async () => {
    script(() => new Promise(() => {}), answer("Back."));
    expect((await run(createHost(), { stallMs: 40 })).success).toBe(true);
    expect(callStream).toHaveBeenCalledTimes(2);
  });

  test("gives up when the stream goes silent twice", async () => {
    script(() => new Promise(() => {}));
    const result = await run(createHost(), { stallMs: 40 });
    expect(result.status).toBe("provider_error");
    expect(callStream).toHaveBeenCalledTimes(2);
  });

  test("thinking counts as activity", async () => {
    script(async (_messages, _tools, options) => {
      for (let i = 0; i < 6; i++) {
        await new Promise((r) => setTimeout(r, 20));
        options.onThinkingToken();
      }
      return answer("Thought about it.");
    });
    expect((await run(createHost(), { stallMs: 80 })).success).toBe(true);
    expect(callStream).toHaveBeenCalledTimes(1);
  });
});

describe("lean core stop conditions", () => {
  test("stops at the turn limit and names the changed files", async () => {
    let n = 0;
    script(() => calls(call("edit_file", { path: `f${n++}.js` })));
    const host = createHost();
    const result = await run(host, { maxTurns: 2 });
    expect(result).toMatchObject({
      success: false,
      status: "turn_limit",
      turns: 2,
    });
    expect(last(host).content).toMatch(/^Stopping without reporting success: /);
    expect(last(host).content).toContain("f0.js, f1.js");
  });

  test("does not list a failed edit as a change", async () => {
    const host = createHost({
      executeTool: async (prep) => toolMsg(prep, "ERROR: no match"),
    });
    script(calls(call("edit_file", { path: "a.js" })));
    await run(host, { maxTurns: 1 });
    expect(last(host).content).not.toContain("a.js");
  });

  test("stops when the same calls give the same results three times", async () => {
    script(calls(call("read_file", { path: "a" })));
    const host = createHost();
    const result = await run(host);
    expect(result).toMatchObject({ status: "repeated_calls", turns: 3 });
    expect(result.success).toBe(false);
    expect(last(host).content).toContain("read_file");
  });

  test("a repeated call is fine while its result changes", async () => {
    let n = 0;
    const host = createHost({
      executeTool: async (prep) => toolMsg(prep, `run ${n++}`),
    });
    const check = calls(call("bash", { command: "npm test" }));
    script(check, check, check, check, answer("green"));
    expect((await run(host)).success).toBe(true);
  });

  test("a repeated call is fine with edits in between", async () => {
    const check = calls(call("bash", { command: "npm test" }));
    const edit = calls(call("edit_file", { path: "a" }));
    script(check, edit, check, edit, check, edit, answer("green"));
    expect((await run(createHost())).success).toBe(true);
  });

  test("waiting on a background shell is not a loop", async () => {
    const poll = calls(call("bash_output", { id: 1 }));
    script(poll, poll, poll, poll, answer("ready"));
    expect((await run(createHost())).success).toBe(true);
  });

  test("an abort cancels the remaining calls and keeps the history valid", async () => {
    const controller = new AbortController();
    const host = createHost({
      getAbortSignal: () => controller.signal,
      executeTool: jest.fn(async (prep) => {
        controller.abort();
        return toolMsg(prep, "ok");
      }),
    });
    script(calls(call("bash"), call("write_file")));
    const result = await run(host);
    expect(result).toMatchObject({ success: false, status: "aborted" });
    expect(host.executeTool).toHaveBeenCalledTimes(1);
    expect(host.messages[3].content).toMatch(/^CANCELLED/);
    expectPairedToolCalls(host.messages);
  });

  test("an abort during the model call is not retried", async () => {
    const controller = new AbortController();
    script(() => {
      controller.abort();
      return new Promise(() => {});
    });
    const host = createHost({ getAbortSignal: () => controller.signal });
    expect((await run(host)).status).toBe("aborted");
    expect(callStream).toHaveBeenCalledTimes(1);
  });

  test("a failed git preflight stops the run before the model is asked", async () => {
    const host = createHost({ gitPreflight: async () => "Worktree is dirty." });
    expect(await run(host)).toMatchObject({
      success: false,
      status: "blocked",
    });
    expect(callStream).not.toHaveBeenCalled();
    expect(last(host).content).toContain("Worktree is dirty.");
  });
});

describe("lean core SSH limits", () => {
  const ssh = (command) => ({ fnName: "ssh_exec", args: { command } });
  const other = { fnName: "read_file", args: {} };
  /** Distinct commands: the limit ignores digits, so vary the letters. */
  const distinct = (n) => ssh("status " + "x".repeat(n + 1));

  test("pauses SSH after 10 calls in a row and stops the run at 16", () => {
    const state = createSshState();
    for (let i = 0; i < 10; i++)
      expect(checkSshLimit(state, distinct(i))).toBeNull();
    for (let i = 10; i < 15; i++)
      expect(checkSshLimit(state, distinct(i))).toMatchObject({ stop: false });
    expect(checkSshLimit(state, distinct(15))).toMatchObject({ stop: true });
  });

  test("other tools do not lift the pause", () => {
    const state = createSshState();
    for (let i = 0; i < 10; i++) checkSshLimit(state, distinct(i));
    expect(checkSshLimit(state, other)).toBeNull();
    expect(checkSshLimit(state, distinct(20))).toMatchObject({ stop: false });
  });

  test("blocks a command after five runs that differ only in numbers", () => {
    const state = createSshState();
    for (let i = 0; i < 5; i++) {
      expect(checkSshLimit(state, ssh(`uptime ${i}`))).toBeNull();
      checkSshLimit(state, other);
    }
    expect(checkSshLimit(state, ssh("uptime 99"))).toMatchObject({
      stop: false,
    });
  });

  test("an answer lifts the first pause, but not the second", async () => {
    const sshState = createSshState();
    let n = 0;
    const storm = () => {
      while (!checkSshLimit(sshState, distinct(n++))) {
        /* call until SSH is paused */
      }
    };
    script(answer("Summary."));
    storm();
    await run(createHost({ sshState }));
    expect(checkSshLimit(sshState, distinct(n++))).toBeNull();
    storm();
    await run(createHost({ sshState }));
    expect(checkSshLimit(sshState, distinct(n++))).toMatchObject({
      stop: false,
    });
  });

  test("blocked SSH calls never reach the tool", async () => {
    let n = 0;
    script(() => calls(call("ssh_exec", { command: "x".repeat(++n) })));
    const host = createHost();
    expect(await run(host)).toMatchObject({
      success: false,
      status: "ssh_limit",
    });
    expect(host.executeTool).toHaveBeenCalledTimes(10);
    expectPairedToolCalls(host.messages);
  });
});

describe("processInput with NEX_CORE=lean", () => {
  const agent = require("../cli/agent");
  const { setAutoConfirm, setConfirmHook } = require("../cli/safety");
  const { setPermission, resetPermissions } = require("../cli/permissions");
  const { setPlanMode, getPlanContent, clearPlan } = require("../cli/planner");
  const saved = {
    cwd: process.cwd(),
    NEX_CORE: process.env.NEX_CORE,
    NEX_SCOPE: process.env.NEX_SCOPE,
  };
  let dir;

  const toolResults = () =>
    agent
      .getConversationMessages()
      .filter((m) => m.role === "tool")
      .map((m) => m.content);

  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nex-lean-")));
    process.chdir(dir);
    process.env.NEX_CORE = "lean";
    agent.clearConversation();
    agent.setMaxIterations(50);
    setAutoConfirm(true);
    jest.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    process.chdir(saved.cwd);
    for (const key of ["NEX_CORE", "NEX_SCOPE"]) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    setAutoConfirm(false);
    setConfirmHook(null);
    resetPermissions();
    setPlanMode(false);
    clearPlan();
    agent.clearConversation();
    console.log.mockRestore();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("edits a real file and emits the tool hooks", async () => {
    fs.writeFileSync("a.txt", "one\n");
    script(
      calls(call("read_file", { path: "a.txt" })),
      calls(
        call("edit_file", { path: "a.txt", old_text: "one", new_text: "two" }),
      ),
      answer("Changed one to two."),
    );
    const h = hooks();
    const result = await agent.processInput("change one to two in a.txt", h);
    expect(result.success).toBe(true);
    expect(fs.readFileSync("a.txt", "utf8")).toBe("two\n");
    expect(h.onToolStart.mock.calls.map((c) => c[0])).toEqual([
      "read_file",
      "edit_file",
    ]);
    expect(h.onToolEnd.mock.calls.map((c) => c[2])).toEqual([true, true]);
    expect(h.onToken).toHaveBeenCalledWith("Changed one to two.");
  });

  test("keeps the conversation across turns", async () => {
    let sent;
    script(answer("First."), (messages) => {
      sent = messages.slice(1).map((m) => m.content);
      return answer("Second.");
    });
    await agent.processInput("a", hooks());
    await agent.processInput("b", hooks());
    expect(sent).toEqual(["a", "First.", "b"]);
    expect(agent.getConversationLength()).toBe(4);
  });

  test("forbidden commands stay blocked even with auto-confirm", async () => {
    script(
      calls(call("bash", { command: "python3 -c 'print(1)'" })),
      answer("Blocked."),
    );
    await agent.processInput("run it", hooks());
    expect(toolResults()[0]).toContain("BLOCKED: Command matches forbidden");
  });

  test("asks before a critical command and respects a no", async () => {
    setAutoConfirm(false);
    setPermission("bash", "allow");
    const asked = jest.fn(async () => false);
    setConfirmHook(asked);
    script(
      calls(call("bash", { command: "echo --no-verify > out.txt" })),
      answer("You declined."),
    );
    await agent.processInput("run it", hooks());
    expect(asked).toHaveBeenCalledTimes(1);
    expect(toolResults()[0]).toMatch(/CANCELLED/);
    expect(fs.existsSync("out.txt")).toBe(false);
  });

  test("a file is not replaced by a much shorter one before it was read", async () => {
    const original = "const a = 1;\n".repeat(40);
    fs.writeFileSync("a.js", original);
    const write = call("write_file", { path: "a.js", content: "// rest\n" });
    script(calls(write), answer("Blocked."));
    await agent.processInput("shorten a.js", hooks());
    expect(toolResults()[0]).toContain("BLOCKED");
    expect(fs.readFileSync("a.js", "utf8")).toBe(original);

    script(calls(call("read_file", { path: "./a.js" })), calls(write), answer("Done."));
    await agent.processInput("read it first", hooks());
    expect(fs.readFileSync("a.js", "utf8")).toBe("// rest\n");
  });

  test("denied tools, scope and plan mode are enforced", async () => {
    const write = async () => {
      script(
        calls(call("write_file", { path: "x.txt", content: "x" })),
        answer("1. Write x.txt"),
      );
      await agent.processInput("write", hooks());
    };

    setPermission("write_file", "deny");
    await write();
    resetPermissions();
    process.env.NEX_SCOPE = "src/a.js";
    await write();
    delete process.env.NEX_SCOPE;
    setPlanMode(true);
    await write();

    expect(toolResults()[0]).toMatch(/^DENIED/);
    expect(toolResults()[1]).toMatch(/^SCOPE BLOCKED/);
    expect(toolResults()[2]).toMatch(/^PLAN MODE/);
    expect(fs.existsSync("x.txt")).toBe(false);
    expect(getPlanContent()).toBe("1. Write x.txt");
    const offered = callStream.mock.calls.pop()[1].map((t) => t.function.name);
    expect(offered).toContain("read_file");
    expect(offered).not.toContain("write_file");
  });

  test("scrubs secrets from tool results", async () => {
    const fake = "synthetic" + "0123456789";
    script(
      calls(call("bash", { command: `printf 'OPENAI_API_%s=${fake}' KEY` })),
      answer("ok"),
    );
    await agent.processInput("show it", hooks());
    expect(toolResults()[0]).toContain("***REDACTED***");
    expect(toolResults()[0]).not.toContain(fake);
  });

  test("a prompt that requires a clean worktree blocks on a dirty one", async () => {
    spawnSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
    fs.writeFileSync("dirty.txt", "x");
    const result = await agent.processInput(
      "Work from main only. If the worktree is dirty, stop. Then commit and push.",
      hooks(),
    );
    expect(result).toMatchObject({ success: false, status: "blocked" });
    expect(callStream).not.toHaveBeenCalled();
  });

  test("honours setMaxIterations as a hard limit", async () => {
    agent.setMaxIterations(2);
    let n = 0;
    script(() => calls(call("glob", { pattern: `*.${n++}` })));
    const result = await agent.processInput("search", hooks());
    expect(result).toMatchObject({ status: "turn_limit", turns: 2 });
  });

  test("stays off for any other value", async () => {
    process.env.NEX_CORE = "full";
    const spy = jest.spyOn(require("../cli/core/loop"), "runLeanLoop");
    script(answer("Hello, this is the existing core answering your question."));
    await agent.processInput("hello", hooks());
    expect(callStream).toHaveBeenCalled();
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe("headless CLI with NEX_CORE=lean", () => {
  const bin = path.join(__dirname, "..", "bin", "nex-code.js");

  function runCli(env, args = []) {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "nex-lean-cli-"));
    try {
      const child = spawnSync(
        process.execPath,
        [bin, "--task", "write the file", "--auto", "--json", ...args],
        {
          cwd,
          encoding: "utf8",
          timeout: 60000,
          env: {
            PATH: process.env.PATH,
            HOME: cwd,
            NEX_CORE: "lean",
            NEX_MOCK_PROVIDER: "1",
            ...env,
          },
        },
      );
      const events = child.stdout
        .split("\n")
        .filter((line) => line.startsWith("{"))
        .map((line) => JSON.parse(line));
      return { code: child.status, events };
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  }

  test("exits 0 with a done event", () => {
    const { code, events } = runCli({ NEX_MOCK_FINAL_TEXT: "All good." });
    expect(events.pop()).toMatchObject({
      type: "done",
      success: true,
      response: "All good.",
    });
    expect(code).toBe(0);
  }, 70000);

  test("exits 1 with an error event when the turn limit is hit", () => {
    const { code, events } = runCli({ NEX_MOCK_WRITE_READ_THEN_NULL: "1" }, [
      "--max-turns",
      "1",
    ]);
    expect(events.map((e) => e.type)).toEqual(
      expect.arrayContaining(["tool_start", "tool_end"]),
    );
    expect(events.pop()).toMatchObject({
      type: "error",
      success: false,
      error: expect.stringContaining("turn limit"),
    });
    expect(code).toBe(1);
  }, 70000);
});
