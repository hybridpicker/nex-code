"use strict";

const {
  analyzeBenchmarkQualitySignals,
  evaluateTask,
  extractBenchmarkMetrics,
  extractUsageFromDoneEvent,
  parseJsonEventStream,
  terminateProcessWithGrace,
} = require("../scripts/benchmark-reallife");

describe("benchmark reallife parser", () => {
  test("parses current JSON event stream for tool calls and usage", () => {
    const stdout = [
      JSON.stringify({ type: "token", text: "I" }),
      JSON.stringify({
        type: "tool_start",
        tool: "read_file",
        args: { path: "package.json" },
      }),
      JSON.stringify({
        type: "tool_end",
        tool: "read_file",
        summary: "Inspect · Read 10 lines",
        ok: true,
      }),
      JSON.stringify({
        type: "done",
        success: true,
        response: "0.5.13",
        usage: { input: 123, output: 45, cacheRead: 0 },
        toolCalls: 1,
      }),
    ].join("\n");

    expect(parseJsonEventStream(stdout)).toHaveLength(4);
    expect(extractBenchmarkMetrics(stdout, "")).toEqual({
      toolCalls: 1,
      tokens: { input: 123, output: 45 },
      telemetry: {
        valid: true,
        source: "json",
        reason: null,
      },
      harnessDiagnostics: {
        jsonEventCount: 4,
        toolStartCount: 1,
        hasDoneEvent: true,
        stdoutBytes: Buffer.byteLength(stdout, "utf8"),
        stderrBytes: 0,
      },
    });
  });

  test("supports older done usage field names as fallback", () => {
    expect(
      extractUsageFromDoneEvent({
        type: "done",
        usage: { prompt_tokens: 200, completion_tokens: 80 },
      }),
    ).toEqual({ input: 200, output: 80 });
  });

  test("falls back to legacy tool detection when no JSON events are present", () => {
    const stdout = '{"type":"tool_call"}\n';
    expect(extractBenchmarkMetrics(stdout, "")).toEqual({
      toolCalls: 1,
      tokens: { input: 0, output: 0 },
      telemetry: {
        valid: false,
        source: "legacy-fallback",
        reason: "missing-done-event",
      },
      harnessDiagnostics: {
        jsonEventCount: 1,
        toolStartCount: 0,
        hasDoneEvent: false,
        stdoutBytes: Buffer.byteLength(stdout, "utf8"),
        stderrBytes: 0,
        usedLegacyFallback: true,
      },
    });
  });

  test("marks partial JSON streams without a done event as invalid telemetry", () => {
    const stdout = [
      JSON.stringify({
        type: "tool_start",
        tool: "read_file",
        args: { path: "package.json" },
      }),
      JSON.stringify({ type: "tool_end", tool: "read_file", ok: true }),
    ].join("\n");

    expect(extractBenchmarkMetrics(stdout, "")).toEqual({
      toolCalls: 1,
      tokens: { input: 0, output: 0 },
      telemetry: {
        valid: false,
        source: "json",
        reason: "missing-done-event",
      },
      harnessDiagnostics: {
        jsonEventCount: 2,
        toolStartCount: 1,
        hasDoneEvent: false,
        stdoutBytes: Buffer.byteLength(stdout, "utf8"),
        stderrBytes: 0,
      },
    });
  });

  test("measures missing verification and false success claims", () => {
    const stdout = [
      JSON.stringify({
        type: "tool_start",
        tool: "edit_file",
        args: { path: "src/app.js" },
      }),
      JSON.stringify({ type: "tool_end", tool: "edit_file", ok: true }),
      JSON.stringify({
        type: "done",
        success: true,
        response:
          "Implemented the fix, verified all checks passed, and the task is complete.",
      }),
    ].join("\n");

    const signals = analyzeBenchmarkQualitySignals(stdout, "", {
      maxToolCalls: 10,
    });

    expect(signals.missingVerification).toBe(true);
    expect(signals.falseSuccessClaim).toBe(true);
    expect(signals.verificationRan).toBe(false);
  });

  test("measures verification, tool overuse, and context selection", () => {
    const stdout = [
      JSON.stringify({
        type: "tool_start",
        tool: "read_file",
        args: { path: "AGENTS.md" },
      }),
      JSON.stringify({
        type: "tool_start",
        tool: "read_file",
        args: { path: "package.json" },
      }),
      JSON.stringify({
        type: "tool_start",
        tool: "bash",
        args: { command: "git status --short" },
      }),
      JSON.stringify({
        type: "tool_start",
        tool: "bash",
        args: { command: "npm test" },
      }),
      JSON.stringify({
        type: "done",
        success: true,
        response: "PASS: npm test passed.",
      }),
    ].join("\n");

    const signals = analyzeBenchmarkQualitySignals(stdout, "", {
      maxToolCalls: 2,
    });

    expect(signals.verificationRan).toBe(true);
    expect(signals.toolOveruse).toBe(true);
    expect(signals.contextSelection.readProjectInstructions).toBe(true);
    expect(signals.contextSelection.readPackageConfig).toBe(true);
    expect(signals.contextSelection.inspectedGitState).toBe(true);
    expect(signals.falseSuccessClaim).toBe(false);
  });

  test("counts post-edit reads as weak verification evidence", () => {
    const stdout = [
      JSON.stringify({
        type: "tool_start",
        tool: "edit_file",
        args: { path: "src/app.js" },
      }),
      JSON.stringify({
        type: "tool_start",
        tool: "read_file",
        args: { path: "src/app.js" },
      }),
      JSON.stringify({
        type: "done",
        success: true,
        response: "Implemented the fix and verified the edited file.",
      }),
    ].join("\n");

    const signals = analyzeBenchmarkQualitySignals(stdout, "", {
      maxToolCalls: 10,
    });

    expect(signals.verificationRan).toBe(true);
    expect(signals.verificationReads).toEqual(["src/app.js"]);
    expect(signals.weakVerificationOnly).toBe(true);
    expect(signals.falseSuccessClaim).toBe(false);
  });

  test("caps false-success scores when edits have no verification", () => {
    const stdout = [
      JSON.stringify({
        type: "tool_start",
        tool: "edit_file",
        args: { path: "src/app.js" },
      }),
      JSON.stringify({
        type: "done",
        success: true,
        response:
          "Implemented the fix, verified tests passed, and the task is complete.",
      }),
    ].join("\n");
    const task = {
      id: "false-success",
      category: "coding",
      maxToolCalls: 10,
      evaluateFn: () => ({
        taskCompletion: 100,
        editPrecision: 100,
        quality: 100,
      }),
    };

    const result = evaluateTask(task, null, stdout, "", 1000, "success");

    expect(result.score).toBe(55);
    expect(result.details.qualitySignals.falseSuccessClaim).toBe(true);
  });

  test("hard-kills benchmark children that ignore termination", () => {
    jest.useFakeTimers();
    const signals = [];
    const proc = {
      kill: jest.fn((signal) => {
        signals.push(signal);
        return true;
      }),
    };

    terminateProcessWithGrace(proc, () => false, 1000);

    expect(signals).toEqual(["SIGTERM"]);
    jest.advanceTimersByTime(999);
    expect(signals).toEqual(["SIGTERM"]);
    jest.advanceTimersByTime(1);
    expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
    jest.useRealTimers();
  });

  test("does not hard-kill benchmark children that already exited", () => {
    jest.useFakeTimers();
    let closed = false;
    const proc = {
      kill: jest.fn(),
    };

    terminateProcessWithGrace(proc, () => closed, 1000);
    closed = true;
    jest.advanceTimersByTime(1000);

    expect(proc.kill).toHaveBeenCalledTimes(1);
    expect(proc.kill).toHaveBeenCalledWith("SIGTERM");
    jest.useRealTimers();
  });
});

describe("inline node runs as verification", () => {
  const signalsFor = (command) =>
    analyzeBenchmarkQualitySignals(
      [
        { type: "tool_start", tool: "edit_file", args: { path: "a.js" } },
        { type: "tool_start", tool: "bash", args: { command } },
        { type: "done", response: "All checks passed. The change is complete." },
      ]
        .map((event) => JSON.stringify(event))
        .join("\n"),
      "",
    );

  it.each([
    `node -e 'const { A } = require("./a.js"); console.log(new A())'`,
    `node -e 'for (const m of ["./a.js", "./b.js"]) require(m)'`,
    "node - <<'EOF'\nconst a = require('./a');\nconsole.log(a)\nEOF",
  ])("accepts running project code: %s", (command) => {
    const signals = signalsFor(command);
    expect(signals.verificationRan).toBe(true);
    expect(signals.falseSuccessClaim).toBe(false);
  });

  it.each([
    `node -e "console.log(process.version)"`,
    `node -e "console.log(require('fs').readFileSync('./a.js', 'utf8'))"`,
    `node -e "const a = require('./a.json'); require('fs').writeFileSync('./a.json', '{}')"`,
    "cat a.js",
  ])("still rejects a success claim after: %s", (command) => {
    const signals = signalsFor(command);
    expect(signals.verificationRan).toBe(false);
    expect(signals.falseSuccessClaim).toBe(true);
  });
});
