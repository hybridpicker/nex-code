/**
 * cli/orchestrator.js — Multi-Agent Orchestrator
 *
 * Decomposes complex multi-goal prompts into parallel sub-tasks,
 * runs them via sub-agent.js, and synthesizes results.
 *
 * Opt-in only: triggered via --orchestrate flag or /orchestrate command.
 */

"use strict";

const { callWithRetry, runSubAgent, clearAllLocks } = require("./sub-agent");
const {
  parseModelSpec,
  getActiveProviderName,
  getActiveModelId,
} = require("./providers/registry");
const { detectCategory, getModelForCategory } = require("./task-router");
const { MultiProgress, C } = require("./ui");
const { OLLAMA_ROLES } = require("./providers/ollama-models");
const { getModelBriefing } = require("./model-profiles");

// ─── Defaults ────────────────────────────────────────────────────────────────

const DEFAULT_MAX_PARALLEL = parseInt(process.env.NEX_MAX_PARALLEL || "8", 10);
const DEFAULT_MAX_SUBTASKS = parseInt(process.env.NEX_MAX_SUBTASKS || "8", 10);
const DEFAULT_WORKER_MODEL = OLLAMA_ROLES.strong;
const DEFAULT_ORCHESTRATOR_MODEL = OLLAMA_ROLES.reasoning;

// Provider-specific defaults: resolved dynamically in runOrchestrated()
const PROVIDER_DEFAULTS = {
  ollama: {
    orchestrator: DEFAULT_ORCHESTRATOR_MODEL,
    worker: DEFAULT_WORKER_MODEL,
  },
  deepseek: {
    orchestrator: "deepseek-v4-pro",
    worker: "deepseek-v4-flash",
  },
};

// ─── Prompts ─────────────────────────────────────────────────────────────────

const DECOMPOSE_PROMPT = `You are a task decomposition engine. Given a complex user request, split it into independent, atomic sub-tasks.

RULES:
- Output ONLY a JSON array, no markdown fences, no explanation.
- Each sub-task must be independently solvable by a specialized agent (coding, sysadmin, etc.).
- Maximum {maxSubTasks} sub-tasks. Merge closely related items.
- Each sub-task object must have these fields:
  { "id": "t1", "task": "description", "scope": ["resource1", "resource2"], "estimatedCalls": 5, "priority": 1 }
- "scope" lists resources the agent should focus on (e.g., files, services, servers, commands).
- "estimatedCalls" is a rough count of tool invocations needed (max 15).
- "priority" is 1 (highest) to N (lowest) — controls execution order; set higher priority for prerequisite steps (e.g., stop service before config change).
- For system administration workflows, ensure sequential dependencies are captured via priority; overlapping resource scopes are allowed if ordered by priority.
- If the request is simple (single goal), return an array with exactly 1 item.

USER REQUEST:
{prompt}`;

const SYNTHESIZE_PROMPT = `You are a result synthesis engine. Given the results of multiple sub-agents that worked on parts of a larger task, produce a unified summary.

RULES:
- Output ONLY a JSON object with these fields:
  { "summary": "what was done", "conflicts": ["file.js: agent 1 and 2 both modified line 42"], "commitMessage": "fix: ...", "resourcesChanged": ["resource1", "resource2"] }
- "conflicts" is an array of resource conflicts where multiple agents modified the same resource (e.g., services, servers, config files). Empty array if none.
- "commitMessage" follows conventional commits (fix:, feat:, refactor:, etc.).
- "resourcesChanged" is a deduplicated list of all resources (files, services, servers, etc.) modified across all agents.
- "summary" is a concise paragraph describing the overall result.
- CRITICAL: If ANY sub-agent reports a test failure, verification failure, build error, or disagreement with another agent about pass/fail status, set "commitMessage" to "" (empty). Never suggest a commit when the evidence is inconsistent.
- Sub-agents cannot push, commit, or merge — treat any such claim as unverified. Do NOT propagate "pushed to devel" / "committed" statements as facts in the summary; describe them as claims.

ORIGINAL REQUEST:
{prompt}

SUB-AGENT RESULTS:
{results}`;

// ─── Retry Helper ────────────────────────────────────────────────────────────

/**
 * Executes `fn` and retries once on failure after `delayMs` ms.
 * Throws the last error if all attempts fail.
 *
 * @template T
 * @param {() => Promise<T>} fn - Async function to call
 * @param {number} [retries=1] - Number of retries after initial attempt
 * @param {number} [delayMs=2000] - Delay between attempts in ms
 * @returns {Promise<T>}
 */
async function withRetry(fn, retries = 1, delayMs = 2000) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (attempt === retries) throw err;
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
}

// ─── Concurrency Control ─────────────────────────────────────────────────────

/**
 * Creates a simple Promise-based semaphore for limiting concurrent operations.
 *
 * @param {number} limit - Maximum number of concurrent operations allowed
 * @returns {function(): Promise<function(): void>} A function that returns a promise resolving to a release callback
 *
 * @example
 * const acquire = createSemaphore(2);
 * const release = await acquire();
 * // Critical section
 * release();
 */
function createSemaphore(limit) {
  let active = 0;
  const queue = [];

  return function acquire() {
    return new Promise((resolve) => {
      const tryRun = () => {
        if (active < limit) {
          active++;
          resolve(() => {
            active--;
            if (queue.length > 0) queue.shift()();
          });
        } else {
          queue.push(tryRun);
        }
      };
      tryRun();
    });
  };
}

// ─── Complexity Detection ────────────────────────────────────────────────────

/**
 * Detects whether a prompt contains multiple distinct goals using heuristic analysis.
 *
 * @param {string} prompt - The user prompt to analyze
 * @returns {{ isComplex: boolean, estimatedGoals: number, reason: string }}
 *   - isComplex: true if prompt contains 3+ distinct goals
 *   - estimatedGoals: estimated number of goals detected
 *   - reason: explanation of detection criteria
 *
 * @example
 * const result = detectComplexPrompt("1. Fix bug A; 2. Add feature B; 3. Update docs");
 * // Returns: { isComplex: true, estimatedGoals: 3, reason: "3 numbered items" }
 */
function detectComplexPrompt(prompt) {
  if (!prompt || typeof prompt !== "string") {
    return {
      isComplex: false,
      estimatedGoals: 0,
      distinctTargets: 0,
      reason: "empty",
    };
  }

  let goals = 0;
  const reasons = [];

  // Numbered list items: "1.", "2.", "(1)", "(a)" — matches both inline and line-start
  const numberedItems = prompt.match(
    /(?:(?:^|\n)\s*|\s)(?:\d+[.)]\s|[(]\d+[)][\s,]|[(][a-z][)][\s,])/g,
  );
  if (numberedItems && numberedItems.length >= 2) {
    goals = Math.max(goals, numberedItems.length);
    reasons.push(`${numberedItems.length} numbered items`);
  }

  // Bullet points
  const bullets = prompt.match(/(?:^|\n)\s*[-*]\s+\S/g);
  if (bullets && bullets.length >= 3) {
    goals = Math.max(goals, bullets.length);
    reasons.push(`${bullets.length} bullet points`);
  }

  // Semicolons separating goals
  const semicolonParts = prompt
    .split(/;\s*/)
    .filter((p) => p.trim().length > 10);
  if (semicolonParts.length >= 3) {
    goals = Math.max(goals, semicolonParts.length);
    reasons.push(`${semicolonParts.length} semicolon-separated goals`);
  }

  // Goal keywords: "also", "additionally", "and fix", "and add", "and update"
  const alsoMatches = prompt.match(
    /\b(also|additionally|and\s+(?:fix|add|update|create|implement|remove|refactor))\b/gi,
  );
  if (alsoMatches && alsoMatches.length >= 2) {
    goals = Math.max(goals, alsoMatches.length + 1);
    reasons.push(`${alsoMatches.length} transition keywords`);
  }

  const criticalPath = detectCriticalPathPrompt(prompt);
  if (criticalPath.isCriticalPath) {
    return {
      isComplex: false,
      estimatedGoals: goals,
      distinctTargets: countDistinctFileTargets(prompt),
      reason: `critical path workflow: ${criticalPath.reason}`,
    };
  }

  const threshold = parseInt(process.env.NEX_ORCHESTRATE_THRESHOLD || "3", 10);
  const distinctTargets = countDistinctFileTargets(prompt);
  const isComplex = goals >= threshold && distinctTargets >= 2;
  return {
    isComplex,
    estimatedGoals: goals,
    distinctTargets,
    reason:
      reasons.length > 0
        ? `${reasons.join(", ")}; ${distinctTargets} distinct target${distinctTargets === 1 ? "" : "s"}`
        : "single goal",
  };
}

function countDistinctFileTargets(prompt) {
  const targets = extractTaskTargets(prompt);
  return new Set(targets.map(normalizeTaskTarget).filter(Boolean)).size;
}

function extractTaskTargets(prompt) {
  const text = String(prompt || "");
  const targets = [];
  const pathRe =
    /(?:^|[\s`"'(])((?:(?:\.{1,2}\/)?[\w@.-]+\/)+[\w@.+-]+\.[A-Za-z][\w-]*|[\w@.+-]+\.(?:[cm]?[jt]sx?|mjs|cjs|json|html|css|scss|sass|vue|svelte|py|rb|go|rs|java|kt|swift|php|cs|cpp|cc|cxx|c|h|hpp|md|mdx|txt|yml|yaml|toml|ini|sh|bash|zsh|sql))(?:$|[\s`"',).;:])/g;
  let match;
  while ((match = pathRe.exec(text)) !== null) {
    targets.push(match[1]);
  }

  const moduleRe =
    /\b([a-z][\w-]{2,})\s+(module|service|component|route|page|screen|template|worker|job|handler|controller|middleware|package)\b/gi;
  while ((match = moduleRe.exec(text)) !== null) {
    targets.push(`${match[1]}-${match[2]}`);
  }
  return targets;
}

function normalizeTaskTarget(target) {
  let value = String(target || "")
    .trim()
    .replace(/^[`"'(]+|[`"',).;:]+$/g, "")
    .replace(/\\/g, "/");
  if (!value) return "";
  const parts = value.split("/").filter(Boolean);
  value = parts[parts.length - 1] || value;
  value = value
    .replace(/\.(?:[cm]?[jt]sx?|mjs|cjs|json|html|css|scss|sass|vue|svelte|py|rb|go|rs|java|kt|swift|php|cs|cpp|cc|cxx|c|h|hpp|md|mdx|txt|yml|yaml|toml|ini|sh|bash|zsh|sql)$/i, "")
    .replace(/\.(?:test|spec|stories|story|fixture|mock|mocks)$/i, "")
    .replace(/(?:[-_.](?:test|spec|stories|story|fixture|mock|mocks))$/i, "");
  return value.toLowerCase();
}

/**
 * Detect prompts that describe ordered safety gates or release workflows.
 * Those tasks may contain many goals, but they are unsafe to parallelize because
 * later work depends on earlier state checks.
 *
 * @param {string} prompt
 * @returns {{ isCriticalPath: boolean, reason: string }}
 */
function detectCriticalPathPrompt(prompt) {
  if (!prompt || typeof prompt !== "string") {
    return { isCriticalPath: false, reason: "" };
  }

  const text = prompt.toLowerCase();
  const ordered =
    /\b(at the start|before|after|in order|mandatory|must|only when|do not proceed|don't proceed|then)\b/i.test(
      text,
    );
  const stopGate =
    /\b(if|when)\b[\s\S]{0,100}\b(stop|abort|do not|don't|without editing|without committing|without pushing)\b/i.test(
      text,
    );
  const gitGateTerms = [
    /\bgit status\b/i,
    /\bcurrent branch\b/i,
    /\bworktree\b/i,
    /\bdirty\b/i,
    /\bunrelated changes?\b/i,
    /\bclean working tree\b/i,
    /\bpull\/rebase\b/i,
    /\brebase\b/i,
    /\bcommit\b/i,
    /\bpush\b/i,
    /\bmerge-to-main\b/i,
  ].filter((re) => re.test(text)).length;
  const releaseGate =
    /\b(verification passes|tests? pass|build passes|stage only|never stage|never push|do not commit|do not push)\b/i.test(
      text,
    );

  if ((ordered || stopGate) && gitGateTerms >= 2) {
    return { isCriticalPath: true, reason: "ordered git safety gates" };
  }
  if (stopGate && releaseGate) {
    return { isCriticalPath: true, reason: "explicit stop condition" };
  }
  return { isCriticalPath: false, reason: "" };
}

// ─── JSON Extraction ─────────────────────────────────────────────────────────

/**
 * Extracts JSON from an LLM response that may include markdown fences or surrounding text.
 *
 * @param {string} text - The LLM response text
 * @returns {any} Parsed JSON object or array
 * @throws {Error} If no valid JSON can be extracted
 *
 * @example
 * const json = extractJSON('```json\n{"key": "value"}\n```');
 * // Returns: { key: "value" }
 */
function extractJSON(text) {
  if (!text || typeof text !== "string") {
    throw new Error("Empty response from orchestrator model");
  }

  // Try direct parse first
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    /* continue */
  }

  // Extract from markdown code block
  const fenceMatch = trimmed.match(/```(?:json)?\s*\n?([\s\S]*?)\n?\s*```/);
  if (fenceMatch) {
    try {
      return JSON.parse(fenceMatch[1].trim());
    } catch {
      /* continue */
    }
  }

  // Find first [ or { and try to parse from there
  const firstBracket = trimmed.search(/[[\{]/);
  if (firstBracket >= 0) {
    const candidate = trimmed.slice(firstBracket);
    try {
      return JSON.parse(candidate);
    } catch {
      /* continue */
    }
  }

  throw new Error(
    `Could not extract valid JSON from response:\n${trimmed.slice(0, 200)}`,
  );
}

// ─── Decompose ───────────────────────────────────────────────────────────────

/**
 * Decompose a complex prompt into independent sub-tasks via an LLM call.
 *
 * This function uses an LLM to break down a complex prompt into smaller,
 * independent tasks that can be executed in parallel by worker agents.
 *
 * @param {string} prompt - The user's complex prompt containing multiple goals
 * @param {string} model - Orchestrator model spec (e.g., 'glm-5.3')
 * @param {{ maxSubTasks?: number }} opts - Options for decomposition
 * @param {number} [opts.maxSubTasks] - Maximum number of sub-tasks to create (default: 4)
 * @returns {Promise<Array<{
 *   id: string,                     - Unique task identifier
 *   task: string,                   - Task description
 *   scope: string[],                - Files/directories to focus on
 *   estimatedCalls: number,        - Estimated number of tool calls needed
 *   priority: number                - Execution priority (1 = highest)
 * }>>}
 *
 * @example
 * const tasks = await decompose('Fix bug A, add feature B, update docs', 'glm-5.3', {
 *   maxSubTasks: 4
 * });
 */
/**
 * Decompose a complex prompt into smaller sub-tasks.
 * @param {string} prompt - The user's original prompt
 * @param {string} [model] - Orchestrator model spec (provider:model)
 * @param {Object} [opts] - Options
 * @param {number} [opts.maxSubTasks=4] - Maximum number of sub-tasks to generate
 * @returns {Promise<Array<{ id: string, task: string, scope: string[], estimatedCalls: number, priority: number }>>}
 */
// ─── PREVIEW step ──────────────────────────────────────────────────────────
// Before decomposition, quickly scan the project structure so the decomposer
// can make informed decisions about task boundaries and dependencies.
// Uses synchronous file I/O for speed — O(1-2) stat calls, no LLM involved.

function _buildPreviewContext() {
  const fs = require("fs");
  const path = require("path");
  const lines = [];

  try {
    const cwd = process.cwd();
    // Top-level directory structure
    const entries = fs.readdirSync(cwd, { withFileTypes: true });
    const dirs = entries.filter((e) => e.isDirectory()).map((e) => e.name);
    const files = entries.filter((e) => e.isFile()).map((e) => e.name);
    lines.push(`Project root: ${cwd}`);
    lines.push(`Top-level dirs: ${dirs.join(", ") || "(none)"}`);
    lines.push(`Top-level files: ${files.join(", ") || "(none)"}`);

    // package.json for script/tool hints
    const pkgPath = path.join(cwd, "package.json");
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8"));
      const scripts = Object.keys(pkg.scripts || {}).slice(0, 6);
      if (scripts.length) lines.push(`Scripts: ${scripts.join(", ")}`);
      const deps = Object.keys(pkg.dependencies || {}).slice(0, 8);
      if (deps.length) lines.push(`Dependencies: ${deps.join(", ")}`);
    }

    // Language hints from key files
    if (files.some((f) => /\.tsx?$/.test(f)))
      lines.push("Language: TypeScript");
    else if (files.some((f) => /\.jsx?$/.test(f)))
      lines.push("Language: JavaScript");
    if (files.some((f) => /\.py$/.test(f))) lines.push("Language: Python");
    if (dirs.includes("tests") || dirs.includes("test"))
      lines.push("Test directory: found");
  } catch {
    /* non-fatal — preview is a hint only */
  }

  return lines.length > 1
    ? `\n## Project Structure Preview\n${lines.join("\n")}\n`
    : "";
}

async function decompose(prompt, model, opts = {}) {
  const maxSubTasks = opts.maxSubTasks || DEFAULT_MAX_SUBTASKS;

  const previewContext = _buildPreviewContext();
  const enrichedPrompt = previewContext
    ? `${prompt}\n\n${previewContext}\nUse the project structure above to scope sub-tasks to real files and directories. Do not invent paths or files that do not exist.`
    : prompt;

  const systemContent = DECOMPOSE_PROMPT.replace(
    "{maxSubTasks}",
    String(maxSubTasks),
  ).replace("{prompt}", enrichedPrompt);

  const messages = [
    { role: "system", content: systemContent },
    { role: "user", content: prompt },
  ];

  // Build call options with model routing
  const callOpts = {};
  if (model) {
    const parsed = parseModelSpec(model);
    if (parsed.provider) callOpts.provider = parsed.provider;
    if (parsed.model) callOpts.model = parsed.model;
  }

  const result = await callWithRetry(messages, [], callOpts);
  const content = result.content || "";

  const tasks = extractJSON(content);

  if (!Array.isArray(tasks)) {
    throw new Error(`Decompose returned non-array: ${typeof tasks}`);
  }

  // Validate and cap — max 10 calls per sub-task (was 15).
  // Keeping estimatedCalls low prevents the decomposer from packaging
  // too much work into one sub-agent, which causes context overload.
  const PER_TASK_CALL_CAP = 10;
  const validated = tasks.slice(0, maxSubTasks).map((t, i) => ({
    id: t.id || `t${i + 1}`,
    task: String(t.task || ""),
    scope: Array.isArray(t.scope) ? t.scope : [],
    estimatedCalls:
      typeof t.estimatedCalls === "number"
        ? Math.min(t.estimatedCalls, PER_TASK_CALL_CAP)
        : 8,
    priority: typeof t.priority === "number" ? t.priority : i + 1,
  }));

  const filtered = validated.filter((t) => t.task.length > 0);

  // Guard: if total estimated calls exceed a reasonable session budget,
  // warn so the caller can decide to re-decompose with more sub-tasks.
  const totalEstimated = filtered.reduce((s, t) => s + t.estimatedCalls, 0);
  const SESSION_BUDGET = DEFAULT_MAX_SUBTASKS * PER_TASK_CALL_CAP;
  if (totalEstimated > SESSION_BUDGET) {
    const { debugLog: _dl } = require("./debug");
    _dl(
      `${require("./theme").T.yellow}  ⚠ Orchestrator: total estimated calls ${totalEstimated} > ${SESSION_BUDGET} — consider raising maxSubTasks${require("./theme").T.reset}`,
    );
  }

  return filtered;
}

// ─── Synthesize ──────────────────────────────────────────────────────────────

/**
 * Synthesize sub-agent results into a unified summary.
 * @param {Array<{ task: string, status: string, result: string, toolsUsed: string[] }>} subTaskResults
 * @param {string} originalPrompt
 * @param {string} model - Orchestrator model spec
 * @returns {Promise<{ summary: string, conflicts: string[], commitMessage: string, filesChanged: string[] }>}
 */
async function synthesize(subTaskResults, originalPrompt, model) {
  if (!subTaskResults || subTaskResults.length === 0) {
    return {
      summary: "No sub-tasks were executed.",
      conflicts: [],
      commitMessage: "",
      resourcesChanged: [],
    };
  }

  // Format results for the prompt
  const resultsText = subTaskResults
    .map((r, i) => {
      const status =
        r.status === "done"
          ? "SUCCESS"
          : r.status === "truncated"
            ? "PARTIAL"
            : "FAILED";
      return `--- Agent ${i + 1} [${status}] ---\nTask: ${r.task}\nResult: ${r.result}\nTools: ${(r.toolsUsed || []).join(", ") || "none"}`;
    })
    .join("\n\n");

  const systemContent = SYNTHESIZE_PROMPT.replace(
    "{prompt}",
    originalPrompt,
  ).replace("{results}", resultsText);

  const messages = [
    { role: "system", content: systemContent },
    { role: "user", content: "Synthesize the sub-agent results above." },
  ];

  const callOpts = {};
  if (model) {
    const parsed = parseModelSpec(model);
    if (parsed.provider) callOpts.provider = parsed.provider;
    if (parsed.model) callOpts.model = parsed.model;
  }

  const result = await callWithRetry(messages, [], callOpts);
  const content = result.content || "";

  const synthesis = extractJSON(content);

  const out = {
    summary: String(synthesis.summary || ""),
    conflicts: Array.isArray(synthesis.conflicts) ? synthesis.conflicts : [],
    commitMessage: String(synthesis.commitMessage || ""),
    filesChanged: Array.isArray(synthesis.filesChanged)
      ? synthesis.filesChanged
      : [],
  };

  // Deterministic guard: suppress commitMessage if evidence is inconsistent.
  // LLM synthesizers sometimes ignore the "set to empty" rule, so enforce here.
  const suppression = shouldSuppressCommit(out, subTaskResults);
  if (suppression) {
    out.commitMessage = "";
    out.commitSuppressedReason = suppression;
  }
  return out;
}

/**
 * Decide whether to suppress the suggested commit message based on
 * sub-agent evidence. Returns a short reason string, or null if OK.
 *
 * Sub-agents have no real shell/git access — any "pushed" / "committed"
 * claim is unverified. If one agent reports FAIL and another PASS for
 * the same resource, we cannot trust the commit suggestion.
 */
function shouldSuppressCommit(synthesis, subTaskResults) {
  const failRe = /\b(fail(?:ed|ure|s)?|did not pass|tests? (?:are )?failing|red|broken)\b/i;
  const disagreeRe = /\b(reported|claimed|said)\b.*\b(pass|fail)/i;

  for (const c of synthesis.conflicts) {
    if (typeof c !== "string") continue;
    if (failRe.test(c)) return "conflict mentions failure";
    if (disagreeRe.test(c) && /pass/i.test(c) && /fail/i.test(c))
      return "agents disagree on pass/fail";
  }

  for (const r of subTaskResults) {
    if (r.status === "error" || r.status === "failed" || r.status === "skipped")
      return `agent reported ${r.status}`;
    const text = String(r.result || "");
    if (/\b(test(?:s)? fail|verification fail|build (?:error|fail))/i.test(text))
      return "agent result describes test/build failure";
  }
  return null;
}

// ─── Main Orchestrator ───────────────────────────────────────────────────────

/**
 * Run a full orchestrated multi-agent flow.
 *
 * This function orchestrates the complete workflow:
 * 1. Decomposes a complex prompt into independent sub-tasks
 * 2. Executes sub-tasks in parallel using worker agents
 * 3. Synthesizes results into a unified summary
 *
 * @param {string} prompt - The user's complex prompt containing multiple goals
 * @param {{
 *   orchestratorModel?: string,     - Model for decomposition/synthesis (e.g., 'glm-5.3')
 *   workerModel?: string,           - Model for executing sub-tasks (e.g., 'glm-5.3')
 *   maxParallel?: number,          - Maximum parallel workers (default: 3)
 *   maxSubTasks?: number,          - Maximum sub-tasks to create (default: 4)
 *   onProgress?: (status: string) => void, - Progress callback
 * }} opts - Configuration options
 * @returns {Promise<{
 *   results: Array,                          - Array of sub-agent results
 *   synthesis: object,                      - Synthesized summary with conflicts, commit message, etc.
 *   totalTokens: { input: number, output: number } - Token usage statistics
 * }>}
 *
 * @example
 * const result = await runOrchestrated('Fix bug A, add feature B, update docs', {
 *   orchestratorModel: 'glm-5.3',
 *   workerModel: 'glm-5.3',
 *   maxParallel: 3
 * });
 */
async function runOrchestrated(prompt, opts = {}) {
  // Resolve provider-specific defaults from active provider
  const providerName = getActiveProviderName();
  const providerDefaults = PROVIDER_DEFAULTS[providerName] || PROVIDER_DEFAULTS.ollama;

  const orchestratorModel =
    opts.orchestratorModel ||
    process.env.NEX_ORCHESTRATOR_MODEL ||
    providerDefaults.orchestrator;
  const workerModel = opts.workerModel || providerDefaults.worker;
  const maxParallel = opts.maxParallel || DEFAULT_MAX_PARALLEL;
  const maxSubTasks = opts.maxSubTasks || DEFAULT_MAX_SUBTASKS;
  const onProgress = opts.onProgress || (() => {});

  const totalTokens = { input: 0, output: 0 };

  console.log(
    `\n${C.bold}Orchestrator${C.reset}  ${C.dim}model: ${orchestratorModel} | workers: ${workerModel} | max parallel: ${maxParallel}${C.reset}\n`,
  );

  // ── Phase 1: Decompose ─────────────────────────────────────
  onProgress("decomposing");
  console.log(
    `${C.dim}Phase 1: Decomposing prompt into sub-tasks...${C.reset}`,
  );

  let subTasks;
  try {
    subTasks = await decompose(prompt, orchestratorModel, { maxSubTasks });
  } catch (err) {
    console.log(`${C.red}Decompose failed: ${err.message}${C.reset}`);
    return {
      results: [],
      synthesis: {
        summary: `Decompose failed: ${err.message}`,
        conflicts: [],
        commitMessage: "",
        resourcesChanged: [],
      },
      totalTokens,
    };
  }

  if (subTasks.length === 0) {
    console.log(
      `${C.yellow}No sub-tasks generated. Prompt may be too simple for orchestration.${C.reset}`,
    );
    return {
      results: [],
      synthesis: {
        summary: "No sub-tasks generated.",
        conflicts: [],
        commitMessage: "",
        resourcesChanged: [],
      },
      totalTokens,
    };
  }

  console.log(
    `${C.green}Decomposed into ${subTasks.length} sub-tasks:${C.reset}`,
  );
  for (const st of subTasks) {
    console.log(`  ${C.dim}${st.id}:${C.reset} ${st.task}`);
    const scopeDisplay = st.scope.filter(Boolean);
    if (scopeDisplay.length > 0)
      console.log(`     ${C.dim}scope: ${scopeDisplay.join(", ")}${C.reset}`);
  }
  console.log("");

  // Build file ownership map: assign each file path to the first sub-task whose
  // scope mentions it. Later agents get a read-only constraint on owned files.
  const _fileOwnership = new Map(); // filePath → agentIndex
  for (let _oi = 0; _oi < subTasks.length; _oi++) {
    for (const _path of subTasks[_oi].scope) {
      if (_path && !_fileOwnership.has(_path)) {
        _fileOwnership.set(_path, _oi);
      }
    }
  }

  // ── Phase 2: Execute sub-agents ────────────────────────────
  onProgress("executing");
  console.log(
    `${C.dim}Phase 2: Running ${subTasks.length} sub-agents (max ${maxParallel} parallel)...${C.reset}\n`,
  );

  const startTime = Date.now();
  const acquire = createSemaphore(maxParallel);

  // Shared scratch-pad: agents that finish early contribute findings that
  // later-starting or retrying agents can use to avoid duplication.
  const sharedContext = {
    findings: [], // Array of { agentId, summary, files }
    _lock: false,
  };

  // Pre-compute the best model for each sub-task based on task-type routing.
  // Falls back to workerModel if no routing configured for that category.
  const subTaskModels = subTasks.map((st) => {
    const category = detectCategory(st.task);
    const routed = category ? getModelForCategory(category.id) : null;
    return routed || workerModel;
  });

  const labels = subTasks.map((st, i) => {
    const prefix = `Agent ${i + 1} [${subTaskModels[i]}]: `;
    const maxTask = Math.max(20, 60 - prefix.length);
    const task = st.task.substring(0, maxTask) + (st.task.length > maxTask ? "..." : "");
    return prefix + task;
  });
  const progress = new MultiProgress(labels);
  progress.start();

  const WORKER_SYSTEM_PROMPT = `
You are a focused coding agent executing ONE specific sub-task.
Your scope is limited to the files listed in your task definition.

WORKING DIRECTORY: ${process.cwd()}
Use paths relative to this directory (e.g. "cli/agent.js", not "nex-code/cli/agent.js").

CRITICAL RULE: Do not search for whether something exists before acting.
- If your task says "ensure X is in file Y" → read Y, add X if missing, done.
- If your task says "document X" → write the documentation now.
- Searching is only allowed to find WHERE to insert content, not WHETHER to insert.

RULES:
- NEVER use external CLI tools for analysis (aspell, jq, sed, awk, grep for reading).
  Use read_file + your own reasoning instead.
- Be PROACTIVE in implementation tasks: if something is missing, ADD it. Do not just search and report.
- If your task says "fix typos" — read the file, find typos yourself, edit them.
- If your task says "add X to README" — add it, don't check if it exists first.
- Max 10 tool calls. If you need more, you are doing too much — narrow your scope.
- When done: stop calling tools and write a one-line summary of what you changed.
- You are part of a team of agents. Respect file ownership strictly: write only to files you own; other scoped files are read-only context.
- Start with symbol-aware reads inside your scope: locate the target function/class/module, then read the exact section instead of scanning broadly.
- Before finishing, run the smallest relevant verification for your scope and report any residual risk explicitly.
- If your sub-task is review/audit/verify/preflight-oriented, do not edit files. Output findings or the blocker first with severity, file/resource, and impact. If nothing is wrong, say so explicitly and mention remaining risk.
`;

  // Group sub-tasks by priority level — execute each wave before starting the next.
  // Within a wave, tasks run in parallel up to maxParallel concurrency.
  const priorityWaves = new Map(); // priority → [{ st, idx }]
  for (let idx = 0; idx < subTasks.length; idx++) {
    const prio = subTasks[idx].priority || 1;
    if (!priorityWaves.has(prio)) priorityWaves.set(prio, []);
    priorityWaves.get(prio).push({ st: subTasks[idx], idx });
  }
  const sortedPriorities = [...priorityWaves.keys()].sort((a, b) => a - b);
  const allResults = new Array(subTasks.length);
  let aborted = null;

  for (const prio of sortedPriorities) {
    const wave = priorityWaves.get(prio);
    const wavePromises = wave.map(async ({ st, idx }) => {
      const release = await acquire();
      try {
        const result = await _executeSubAgent(st, idx, {
          acquire, subTaskModels, labels, progress, sharedContext,
          _fileOwnership, workerModel, WORKER_SYSTEM_PROMPT,
        });
        allResults[idx] = result;
        return result;
      } finally {
        release();
      }
    });
    const waveResults = await Promise.all(wavePromises);
    const failedBlocking = waveResults.find((r) =>
      _shouldAbortAfterWave(subTasks[r?._idx], r, prio, sortedPriorities),
    );
    if (failedBlocking) {
      const failedTask = subTasks[failedBlocking._idx];
      aborted = {
        task: failedTask?.task || failedBlocking.task || "unknown task",
        result: failedBlocking.result || "",
      };
      break;
    }
  }

  if (aborted) {
    for (let i = 0; i < allResults.length; i++) {
      if (allResults[i]) continue;
      allResults[i] = {
        task: subTasks[i].task,
        status: "skipped",
        result: `Skipped because prerequisite failed: ${aborted.task}`,
        toolsUsed: [],
        tokensUsed: { input: 0, output: 0 },
        _scope: subTasks[i].scope,
        _idx: i,
      };
    }
  }

  // Agent execution extracted into helper to avoid deep nesting
  async function _executeSubAgent(st, idx, ctx) {
    try {
      // Inject any findings from agents that have already completed
      const priorFindings = sharedContext.findings
        .filter((f) => f.agentId !== st.id)
        .map((f) => `Agent ${f.agentId} found: ${f.summary}`)
        .join("\n");

      // Compute file ownership constraints for this agent
      const _ownedFiles = [..._fileOwnership.entries()]
        .filter(([, owner]) => owner === idx)
        .map(([p]) => p);
      const _readOnlyFiles = [..._fileOwnership.entries()]
        .filter(([, owner]) => owner !== idx)
        .map(([p]) => p);

      // Determine sub-agent type from task description.
      // Research/analysis tasks get read-only tool access; implementation gets full access.
      const agentType = _classifyWorkerType(st.task);

      const contextParts = [
        `Worker mode: ${agentType}`,
        priorFindings ? `Prior agent findings:\n${priorFindings}\n` : "",
        st.scope.length > 0 ? `Focus on files: ${st.scope.join(", ")}` : "",
        _ownedFiles.length > 0
          ? `You OWN these files (may read+write): ${_ownedFiles.join(", ")}`
          : "",
        _readOnlyFiles.length > 0
          ? `READ ONLY (owned by other agents, do NOT write): ${_readOnlyFiles.join(", ")}`
          : "",
      ].filter(Boolean);

      // Model for this specific sub-task (routed by category)
      const taskModel = subTaskModels[idx];
      // Fallback model used on server/timeout errors — prefer a fast model
      const fallbackModel =
        process.env.NEX_FALLBACK_MODEL ||
        getModelForCategory("agentic") ||
        workerModel;

      let _retryAttempt = 0;
      const result = await withRetry(
        async () => {
          const isRetry = _retryAttempt > 0;
          if (isRetry) {
            progress.update(idx, "retry");
            process.stderr.write(
              `  ${C.dim}[Agent ${idx + 1}] retrying after error...${C.reset}\n`,
            );
          }
          _retryAttempt++;
          // On first retry, switch to fallback model to avoid repeating a timeout
          const activeModel = isRetry && taskModel !== fallbackModel ? fallbackModel : taskModel;
          return runSubAgent(
            {
              task: st.task,
              type: agentType,
              context:
                contextParts.length > 0 ? contextParts.join("\n") : undefined,
              max_iterations: Math.min(st.estimatedCalls || 10, 15),
              model: activeModel,
              _skipLog: true,
              _systemPrompt: WORKER_SYSTEM_PROMPT,
              _readOnlyFiles: _readOnlyFiles,
            },
            {
              onUpdate: (event) => {
                // Update the progress label with the current tool call
                // instead of writing separate lines that interfere with MultiProgress
                if (
                  event &&
                  event.type === "tool_call" &&
                  process.stderr.isTTY
                ) {
                  const prefix = `Agent ${idx + 1} [${activeModel}]`;
                  const toolName = event.tool || "...";
                  progress.labels[idx] = `${prefix}: ${toolName}`;
                }
              },
            },
          );
        },
        1,
        2000,
      );

      let reviewNote = "";
      if (_shouldRunFollowUpReview(agentType, result, st, _ownedFiles)) {
        const filesToReview = [...new Set([
          ..._ownedFiles,
          ...(Array.isArray(result.filesModified) ? result.filesModified : []),
          ...(Array.isArray(st.scope) ? st.scope : []),
        ])].filter(Boolean);

        try {
          progress.labels[idx] = `Agent ${idx + 1} [${taskModel}] review`;
          progress.update(idx, "retry");
          const reviewResult = await runSubAgent(
            {
              task: `Review the completed changes for: ${st.task}`,
              type: "review",
              context: _buildReviewContext(st, result, filesToReview),
              max_iterations: 4,
              model: taskModel,
              _skipLog: true,
              _systemPrompt: WORKER_SYSTEM_PROMPT,
            },
            { onUpdate: () => {} },
            1,
          );

          if (_hasMaterialReviewFindings(reviewResult.result)) {
            reviewNote = `\n\nReviewer findings:\n${reviewResult.result}`;
            sharedContext.findings.push({
              agentId: `${st.id}-review`,
              summary: String(reviewResult.result || "").slice(0, 200),
              files: filesToReview,
            });
          } else if (reviewResult.result) {
            reviewNote = `\n\nReviewer: ${reviewResult.result}`;
          }
        } catch (reviewErr) {
          reviewNote = `\n\nReviewer note: review pass failed (${reviewErr.message})`;
        }
      }

      // Contribute this agent's findings to the shared scratch-pad
      const resultSummary =
        typeof result.result === "string"
          ? `${result.result}${reviewNote}`.slice(0, 200)
          : `${String(result.result || "")}${reviewNote}`.slice(0, 200);
      sharedContext.findings.push({
        agentId: st.id,
        summary: resultSummary,
        files: Array.isArray(st.scope) ? st.scope : [],
      });

      // Restore original task label for the final render
      progress.labels[idx] = labels[idx];
      progress.update(idx, result.status === "failed" ? "error" : "done");
      totalTokens.input += result.tokensUsed?.input || 0;
      totalTokens.output += result.tokensUsed?.output || 0;
      if (result.tokensUsed?._estimated) totalTokens._estimated = true;
      return {
        ...result,
        result: `${String(result.result || "")}${reviewNote}`,
        _scope: st.scope,
        _idx: idx,
      };
    } catch (err) {
      progress.labels[idx] = labels[idx];
      progress.update(idx, "error");
      return {
        task: st.task,
        status: "failed",
        result: `Error: ${err.message}`,
        toolsUsed: [],
        tokensUsed: { input: 0, output: 0 },
        _scope: st.scope,
        _idx: idx,
      };
    }
  }

  let results;
  try {
    results = allResults;
  } finally {
    progress.stop({ silent: true });
    clearAllLocks();
  }

  // Reprint agent lines with scope info — replaces the progress bar output cleanly
  console.log("");
  const elapsed = Math.round((Date.now() - startTime) / 1000);
  const dur =
    elapsed >= 60
      ? `${Math.floor(elapsed / 60)}m ${elapsed % 60}s`
      : `${elapsed}s`;
  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    const isSuccess =
      r.status === "done" ||
      (r.status === "truncated" && r.result && !r.result.startsWith("Error"));
    const icon = isSuccess
      ? `${C.green}\u2713${C.reset}`
      : `${C.red}\u2717${C.reset}`;
    const scopeParts =
      r._scope && r._scope.length > 0
        ? r._scope
            .map((f) => f.replace(/^.*\//, "").replace(/\/$/, ""))
            .filter(Boolean)
        : [];
    const scope =
      scopeParts.length > 0
        ? scopeParts.join(", ")
        : r.task.substring(0, 35) + (r.task.length > 35 ? "..." : "");
    const isLast = i === results.length - 1;
    console.log(
      `  ${icon} Agent ${i + 1}  ${C.dim}${scope}${C.reset}${isLast ? `   ${C.dim}${dur}${C.reset}` : ""}`,
    );
  }
  console.log("");

  // ── Phase 3: Synthesize ────────────────────────────────────
  onProgress("synthesizing");
  console.log(`${C.dim}Phase 3: Synthesizing results...${C.reset}`);

  let synthesis;
  if (aborted) {
    synthesis = {
      summary: `Stopped before continuing because prerequisite sub-task failed: ${aborted.task}. ${aborted.result}`,
      conflicts: [],
      commitMessage: "",
      commitSuppressedReason: "prerequisite sub-task failed",
      filesChanged: [],
      resourcesChanged: [],
    };
  } else {
    try {
      synthesis = await synthesize(results, prompt, orchestratorModel);
    } catch (err) {
      console.log(
        `${C.yellow}Synthesize failed: ${err.message} — using raw results.${C.reset}`,
      );
      synthesis = {
        summary: results.map((r) => r.result).join("\n"),
        conflicts: [],
        commitMessage: "",
        resourcesChanged: [],
      };
    }
  }

  // Detect whether agents shared context (findings from multiple agents
  // reference overlapping files)
  const allFiles = sharedContext.findings.flatMap((f) => f.files);
  const fileCounts = new Map();
  for (const f of allFiles) fileCounts.set(f, (fileCounts.get(f) || 0) + 1);
  const hasOverlap = [...fileCounts.values()].some((c) => c > 1);
  const sharedContextNote =
    sharedContext.findings.length > 1 && hasOverlap
      ? ` ${C.dim}(agents shared context)${C.reset}`
      : "";

  // Show synthesis
  console.log(
    `\n${C.bold}Summary:${C.reset} ${synthesis.summary}${sharedContextNote}`,
  );
  if (synthesis.conflicts.length > 0) {
    console.log(`${C.yellow}Conflicts:${C.reset}`);
    for (const c of synthesis.conflicts) console.log(`  - ${c}`);
  }
  if (synthesis.commitMessage) {
    console.log(
      `${C.dim}Suggested commit: ${synthesis.commitMessage}${C.reset}`,
    );
  } else if (synthesis.commitSuppressedReason) {
    console.log(
      `${C.yellow}No commit suggested:${C.reset} ${synthesis.commitSuppressedReason}`,
    );
  }
  const tokenDisplay =
    totalTokens.input === 0 && totalTokens.output === 0
      ? "n/a (provider does not report token counts)"
      : totalTokens._estimated
        ? `~${totalTokens.input} input / ~${totalTokens.output} output (est.)`
        : `${totalTokens.input} input + ${totalTokens.output} output`;
  console.log(`${C.dim}Tokens: ${tokenDisplay}${C.reset}\n`);

  return { results, synthesis, totalTokens };
}

// ─── Worker Type Classification ─────────────────────────────────────────────

const EXPLORE_PATTERNS = /\b(research|analyze|investigate|check|verify|review|audit|read|find|search|discover|look|examine|inspect|scan|list)\b/i;
const REVIEW_PATTERNS = /\b(review|audit|verify|validate|inspect|critique)\b/i;
const IMPLEMENT_PATTERNS = /\b(fix|implement|create|add|update|modify|change|write|refactor|remove|delete|install|configure|setup|deploy|build|migrate|optimize|improve|patch|rewrite|replace)\b/i;

function _buildReviewContext(task, result, filesToReview) {
  const fileBlock =
    Array.isArray(filesToReview) && filesToReview.length > 0
      ? `Files to review: ${filesToReview.join(", ")}`
      : "Files to review: inspect the files touched by the implementing agent";
  return [
    "Review the finished implementation for correctness, regressions, and missing verification.",
    `Original task: ${task.task}`,
    fileBlock,
    `Implementation summary: ${String(result.result || "").slice(0, 600)}`,
    "Report findings first. If no material issue exists, say \"No material findings\" and mention the main residual risk.",
  ].join("\n");
}

function _hasMaterialReviewFindings(text) {
  if (!text || typeof text !== "string") return false;
  return !/no material findings/i.test(text);
}

function _shouldRunFollowUpReview(agentType, result, task, ownedFiles) {
  if (agentType !== "implement") return false;
  if (!result || result.status === "failed") return false;
  const scopeCount = Array.isArray(task?.scope) ? task.scope.length : 0;
  const modifiedCount = Array.isArray(result.filesModified)
    ? result.filesModified.length
    : 0;
  const ownedCount = Array.isArray(ownedFiles) ? ownedFiles.length : 0;
  return scopeCount + modifiedCount + ownedCount > 0;
}

function _shouldAbortAfterWave(task, result, priority, sortedPriorities) {
  if (!_isFailedResult(result)) return false;
  if (_isBlockingTask(task)) return true;
  const hasLaterWave = sortedPriorities.some((p) => p > priority);
  return hasLaterWave && priority === sortedPriorities[0];
}

function _isFailedResult(result) {
  return (
    result &&
    (result.status === "failed" ||
      result.status === "error" ||
      result.status === "skipped")
  );
}

function _isBlockingTask(task) {
  const taskText =
    typeof task === "string"
      ? task
      : `${task?.task || ""} ${(task?.scope || []).join(" ")}`;
  return /\b(preflight|git status|current branch|worktree|dirty|unrelated changes?|clean working tree|pull\/rebase|rebase|before changing|before editing|stop without|abort|blocker|verification gate|release gate)\b/i.test(
    taskText,
  );
}

/**
 * Classify a sub-task as explore/review (read-only) or implement (full access).
 * Tasks that only need investigation get restricted tool access.
 * @param {string} taskDescription
 * @returns {string} — "explore", "review", or "implement"
 */
function _classifyWorkerType(taskDescription) {
  if (!taskDescription) return "implement";
  const hasExplore = EXPLORE_PATTERNS.test(taskDescription);
  const hasReview = REVIEW_PATTERNS.test(taskDescription);
  const hasImplement = IMPLEMENT_PATTERNS.test(taskDescription);
  // If task mentions both, prefer implement (it needs write access)
  if (hasImplement) return "implement";
  if (hasReview) return "review";
  if (hasExplore) return "explore";
  return "implement"; // default: full access
}

module.exports = {
  runOrchestrated,
  decompose,
  synthesize,
  shouldSuppressCommit,
  detectComplexPrompt,
  detectCriticalPathPrompt,
  countDistinctFileTargets,
  extractTaskTargets,
  extractJSON,
  createSemaphore,
  DECOMPOSE_PROMPT,
  SYNTHESIZE_PROMPT,
  PROVIDER_DEFAULTS,
  DEFAULT_ORCHESTRATOR_MODEL,
  DEFAULT_WORKER_MODEL,
  DEFAULT_MAX_PARALLEL,
  DEFAULT_MAX_SUBTASKS,
  withRetry,
  _classifyWorkerType,
  _hasMaterialReviewFindings,
  _shouldRunFollowUpReview,
  _shouldAbortAfterWave,
  _isBlockingTask,
};
