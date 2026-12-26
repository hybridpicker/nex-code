/**
 * cli/tools.js — Tool Definitions + Implementations
 */

const fs = require("fs").promises;
const fsSync = require("fs"); // Keep sync version for binary check and simple checks if needed
const path = require("path");
const exec = require("util").promisify(require("child_process").exec);
const execFile = require("util").promisify(require("child_process").execFile);
const { spawnSync } = require("child_process");
const axios = require("axios");
const {
  isForbidden,
  isSSHForbidden,
  isDangerous,
  isCritical,
  isBashPathForbidden,
  confirm,
} = require("../safety");
const {
  showDiff,
  showNewFile,
  showEditDiff,
  confirmFileChange,
} = require("../diff");
const { C, Spinner, getToolSpinnerText } = require("../ui");
const { ToolProgress } = require("../spinner");
const { isGitRepo, getCurrentBranch, getStatus, getDiff } = require("../git");
const { recordChange } = require("../file-history");
const { fuzzyFindText, findMostSimilar } = require("../fuzzy-match");
const { runDiagnostics } = require("../diagnostics");
const {
  findFileInIndex,
  getFileIndex,
  searchContentIndex,
  scorePathMatch,
  refreshIndex,
  isIndexValid,
  IGNORED_PROJECT_DIRS,
  isIgnoredProjectDir,
} = require("../index-engine");
const { resolveProfile, sshExec, scpUpload, scpDownload } = require("../ssh");
const { resolveDeployConfig, loadDeployConfigs } = require("../deploy-config");
const { getEditMode } = require("../tool-tiers");

// Use process.cwd() dynamically to support tests mocking it

// ─── Interactive Command Detection ────────────────────────────
// Commands that require a PTY / raw terminal (spawned with stdio:inherit)
const INTERACTIVE_CMDS =
  /^(vim?|nano|emacs|pico|less|more|top|htop|iftop|iotop|glances|telnet\s|screen|tmux|fzf|gum|dialog|whiptail|man\s|node\s*$|python3?\s*$|irb\s*$|rails\s*c|psql\s|mysql\s|redis-cli|mongosh?|sqlite3)\b/;
// SSH is interactive only when logging in without a remote command.
// `ssh host "cmd"` / `ssh host cmd` are non-interactive — output must be captured.
const SSH_INTERACTIVE_RE = /^ssh\s/;
const SSH_HAS_REMOTE_CMD_RE = /^ssh(?:\s+-\S+)*\s+\S+@?\S+\s+["']?[^-]/;
const NODE_BUILTIN_MODULES = new Set([
  "assert",
  "buffer",
  "child_process",
  "cluster",
  "crypto",
  "dns",
  "events",
  "fs",
  "http",
  "https",
  "module",
  "net",
  "os",
  "path",
  "perf_hooks",
  "process",
  "querystring",
  "readline",
  "stream",
  "timers",
  "tls",
  "tty",
  "url",
  "util",
  "vm",
  "zlib",
]);
const GREP_EXCLUDE_DIR_ARGS = IGNORED_PROJECT_DIRS.map((dir) => `--exclude-dir=${dir}`);
const RG_EXCLUDE_GLOB_ARGS = IGNORED_PROJECT_DIRS.flatMap((dir) => [
  "--glob",
  `!${dir}`,
  "--glob",
  `!${dir}/**`,
  "--glob",
  `!**/${dir}/**`,
]);

function getNodeBuiltinInstallAttempt(command) {
  const cmd = String(command || "");
  const match = cmd.match(
    /\b(?:npm\s+(?:install|i|add)|yarn\s+add|pnpm\s+(?:add|install))\s+([^;&|]+)/i,
  );
  if (!match) return null;
  const packages = match[1]
    .split(/\s+/)
    .map((pkg) => pkg.trim())
    .filter(
      (pkg) =>
        pkg &&
        !pkg.startsWith("-") &&
        !pkg.includes("=") &&
        pkg !== "." &&
        pkg !== "./",
    )
    .map((pkg) => pkg.replace(/^node:/, "").replace(/@[^/]+$/, ""));
  return packages.find((pkg) => NODE_BUILTIN_MODULES.has(pkg)) || null;
}

/** Check if a file exists (async). */
async function fileExists(fp) {
  return fs
    .access(fp)
    .then(() => true)
    .catch(() => false);
}

// ─── Sibling Project Discovery ───────────────────────────────
// When grep/glob find nothing in the current directory, hint the model
// about sibling project directories so it can broaden its search.

let _siblingCache = null;
let _siblingCacheTime = 0;
const SIBLING_TTL = 120_000; // 2 minutes

function getSiblingProjects() {
  const now = Date.now();
  if (_siblingCache && now - _siblingCacheTime < SIBLING_TTL) return _siblingCache;
  const parent = path.dirname(process.cwd());
  try {
    const entries = fsSync.readdirSync(parent, { withFileTypes: true });
    const cwd = path.basename(process.cwd());
    const siblings = entries
      .filter((e) => e.isDirectory() && e.name !== cwd && !e.name.startsWith("."))
      .map((e) => e.name)
      .sort();
    _siblingCache = siblings.length > 0 ? siblings : null;
    _siblingCacheTime = now;
    return _siblingCache;
  } catch {
    return null;
  }
}

function noMatchHint(searchPath) {
  // Only hint when searching in the current project (not an explicit external path)
  if (searchPath && path.resolve(searchPath) !== process.cwd()) return "";
  const siblings = getSiblingProjects();
  if (!siblings) return "";
  const parent = path.dirname(process.cwd());
  return `\nHint: no matches in current project. Sibling directories in ${parent}/:\n  ${siblings.join(", ")}\nYou can search there with: grep pattern --path ${parent}/<dir>`;
}

// ─── Auto-Fix Helpers ─────────────────────────────────────────

/**
 * Auto-fix file path: try to find the correct file when path doesn't exist.
 * Strategies:
 * 1. Normalize path (remove double slashes, expand ~)
 * 2. Try basename glob (e.g. "src/comp/Button.tsx" → glob for "Button.tsx")
 * 3. Try with/without common extensions (.js, .ts, .jsx, .tsx, .mjs)
 * @param {string} originalPath - The path that wasn't found
 * @returns {{ fixedPath: string|null, message: string }}
 */
async function autoFixPath(originalPath) {
  if (!originalPath) return { fixedPath: null, message: "" };

  // Strategy 1: normalize path issues
  let normalized = originalPath
    .replace(/\/+/g, "/") // double slashes
    .replace(/^~\//, `${require("os").homedir()}/`); // expand ~
  const np = resolvePath(normalized);
  if (np && (await fileExists(np))) {
    return {
      fixedPath: np,
      message: `(auto-fixed path: ${originalPath} → ${normalized})`,
    };
  }

  // Strategy 2: try with/without extensions
  const extVariants = [".js", ".ts", ".jsx", ".tsx", ".mjs", ".cjs", ".json"];
  const hasExt = path.extname(originalPath);
  if (!hasExt) {
    for (const ext of extVariants) {
      const withExt = resolvePath(originalPath + ext);
      if (withExt && (await fileExists(withExt))) {
        return {
          fixedPath: withExt,
          message: `(auto-fixed: added ${ext} extension)`,
        };
      }
    }
  }
  // Try stripping extension and trying others
  if (hasExt) {
    const base = originalPath.replace(/\.[^.]+$/, "");
    for (const ext of extVariants) {
      if (ext === hasExt) continue;
      const alt = resolvePath(base + ext);
      if (alt && (await fileExists(alt))) {
        return { fixedPath: alt, message: `(auto-fixed: ${hasExt} → ${ext})` };
      }
    }
  }

  // Strategy 3: search for basename in index (exact match)
  const basename = path.basename(originalPath);
  if (basename && basename.length > 2) {
    try {
      const found = findFileInIndex(basename).map((f) => resolvePath(f));
      if (found.length === 1) {
        return {
          fixedPath: found[0],
          message: `(auto-fixed: found ${basename} at ${path.relative(process.cwd(), found[0])})`,
        };
      }
      if (found.length > 1 && found.length <= 5) {
        const relative = found.map((f) => path.relative(process.cwd(), f));
        return {
          fixedPath: null,
          message: `File not found. Did you mean one of:\n${relative.map((r) => `  - ${r}`).join("\n")}`,
        };
      }
    } catch {
      /* index search failed, skip */
    }
  }

  // Strategy 4: case-insensitive basename search
  if (basename && basename.length > 2) {
    try {
      const baseLower = basename.toLowerCase();
      const { getFileIndex } = require("../index-engine");
      const caseMatches = getFileIndex()
        .filter((f) => path.basename(f).toLowerCase() === baseLower)
        .map((f) => resolvePath(f));
      if (caseMatches.length === 1) {
        return {
          fixedPath: caseMatches[0],
          message: `(auto-fixed: case-insensitive match → ${path.relative(process.cwd(), caseMatches[0])})`,
        };
      }
      if (caseMatches.length > 1 && caseMatches.length <= 5) {
        const relative = caseMatches.map((f) => path.relative(process.cwd(), f));
        return {
          fixedPath: null,
          message: `File not found. Did you mean one of:\n${relative.map((r) => `  - ${r}`).join("\n")}`,
        };
      }
    } catch {
      /* skip */
    }
  }

  // Strategy 5: smart fuzzy search (Levenshtein + segment matching + scoring)
  try {
    const { smartSearch } = require("../index-engine");
    const results = smartSearch(originalPath, { limit: 5, minScore: 15 });
    if (results.length > 0) {
      const topResult = resolvePath(results[0].file);
      // High-confidence auto-fix: single strong result or score >= 200
      if (results[0].score >= 200 || (results.length === 1 && results[0].score >= 50)) {
        return {
          fixedPath: topResult,
          message: `(auto-fixed: smart matched ${originalPath} → ${path.relative(process.cwd(), topResult)})`,
        };
      }
      // Multiple candidates: if top result is significantly better, auto-fix
      if (results.length >= 2 && results[0].score >= 80 && results[0].score >= results[1].score * 1.5) {
        return {
          fixedPath: topResult,
          message: `(auto-fixed: best match ${originalPath} → ${path.relative(process.cwd(), topResult)})`,
        };
      }
      // Show suggestions
      if (results.length <= 5) {
        const suggestions = results.map((r) => path.relative(process.cwd(), resolvePath(r.file)));
        return {
          fixedPath: null,
          message: `File not found. Did you mean one of:\n${suggestions.map((r) => `  - ${r}`).join("\n")}`,
        };
      }
    }
  } catch {
    /* smart search failed, skip */
  }

  return { fixedPath: null, message: "" };
}

/**
 * Return a recovery hint when a command is blocked, suggesting safe alternatives.
 * @param {string} cmd
 * @returns {string}
 */
function getBlockedHint(cmd) {
  if (/\bprintenv\b/.test(cmd)) {
    return "printenv exposes all secrets. Use `echo $VAR_NAME` for a single variable, or `env | grep PATTERN` for filtered output.";
  }
  if (/cat\s+.*\.env\b/.test(cmd)) {
    return 'Reading .env directly is blocked. Use `grep -v "KEY=" .env` to inspect non-secret entries, or ask the user to share specific values.';
  }
  if (/cat\s+.*credentials/i.test(cmd)) {
    return "Credentials files are blocked. Reference the variable name from the application config instead.";
  }
  if (/python3?\s+-c\s/.test(cmd)) {
    return "Inline python -c is blocked. Write a temporary script file and run it with `python3 script.py` instead.";
  }
  if (/node\s+-e\s/.test(cmd)) {
    return "node -e may not access environment variables, .env, .ssh or credentials files.";
  }
  if (/curl.*-X\s*POST|curl.*--data/.test(cmd)) {
    return "curl POST is blocked to prevent data exfiltration. Use the application's own API client or ask the user to run the request.";
  }
  if (/base64.*\|.*bash/.test(cmd)) {
    return "Piping base64-decoded content to bash is blocked. Decode the content first, inspect it, then run explicitly.";
  }
  if (/\beval\s*\(/.test(cmd)) {
    return "eval is blocked. Execute the command directly without eval.";
  }
  if (/(?:^|[;&|]\s*)history(?:\s|$)/.test(cmd)) {
    return "Shell history is blocked. Look at git log or project files for context instead.";
  }
  if (/\bsed\s+-n\s+['"]?\d+,\d+p/.test(cmd)) {
    return 'sed -n line-range scrolling floods context with irrelevant lines. Use targeted grep instead: grep -n "ERROR\\|pattern" <logfile> | tail -20';
  }
  return "";
}

function extractLiteralSearchQuery(input) {
  if (!input || typeof input !== "string") return null;
  const trimmed = input.trim();
  if (!trimmed) return null;

  // Regex-heavy patterns are too ambiguous for deterministic ranking.
  if (/[()[\]{}|^$\\]/.test(trimmed)) return null;

  const cleaned = trimmed
    .replace(/\*\*/g, " ")
    .replace(/[*?]/g, " ")
    .replace(/[:=><!]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return null;

  const tokens = cleaned
    .split(/[\/\s,]+/)
    .map((token) => token.trim())
    .filter(Boolean)
    .filter((token) => token !== "." && token !== "..")
    .filter((token) => !/^\.[a-z0-9]+$/i.test(token))
    .filter((token) => token.length >= 3);

  if (tokens.length === 0) return null;
  tokens.sort((a, b) => b.length - a.length);
  return tokens[0];
}

async function buildDefinitionScoreMap(query, basePath) {
  const literal = extractLiteralSearchQuery(query);
  if (!literal) return new Map();

  try {
    const defs = await searchContentIndex(literal, undefined, basePath || process.cwd());
    const scores = new Map();
    for (const hit of defs) {
      const exact = hit.name.toLowerCase() === literal.toLowerCase();
      const delta = exact ? 140 : 90;
      scores.set(hit.file, (scores.get(hit.file) || 0) + delta);
    }
    return scores;
  } catch {
    return new Map();
  }
}

function normalizeRelativePath(filePath, basePath) {
  if (!filePath) return "";
  const absBase = basePath || process.cwd();
  const candidate = path.isAbsolute(filePath)
    ? filePath
    : path.resolve(absBase, filePath);
  const relFromBase = path.relative(absBase, candidate);
  if (relFromBase && !relFromBase.startsWith("..") && !path.isAbsolute(relFromBase)) {
    return relFromBase;
  }
  const relFromCwd = path.relative(process.cwd(), candidate);
  return relFromCwd;
}

function parseGrepStdout(stdout, outputMode) {
  const trimmed = (stdout || "").trim();
  if (!trimmed) return [];
  if (outputMode === "files_with_matches" || outputMode === "count") {
    return trimmed.split("\n").filter((line) => line.trim());
  }
  return trimmed.split("\n").filter((line) => line.trim());
}

function normalizeGrepLinePaths(lines, basePath) {
  if (!Array.isArray(lines)) return [];
  return lines.map((line) => {
    const first = String(line || "").indexOf(":");
    if (first === -1) return line;
    const filePart = line.slice(0, first);
    if (!path.isAbsolute(filePart)) return line;
    const rel = normalizeRelativePath(filePart, basePath);
    return `${rel}${line.slice(first)}`;
  });
}

function rankPathCandidates(paths, { query, basePath, definitionScores = new Map(), mtimeByPath = new Map() } = {}) {
  const literal = extractLiteralSearchQuery(query);
  return [...paths].sort((a, b) => {
    const relA = normalizeRelativePath(a, basePath);
    const relB = normalizeRelativePath(b, basePath);
    let scoreA = 0;
    let scoreB = 0;

    if (literal) {
      scoreA += scorePathMatch(relA, literal);
      scoreB += scorePathMatch(relB, literal);
    }

    scoreA += definitionScores.get(relA) || 0;
    scoreB += definitionScores.get(relB) || 0;

    if (scoreA !== scoreB) return scoreB - scoreA;

    const mtimeA = mtimeByPath.get(a) || 0;
    const mtimeB = mtimeByPath.get(b) || 0;
    if (mtimeA !== mtimeB) return mtimeB - mtimeA;

    return relA.localeCompare(relB);
  });
}

async function rankLineResults(lines, { query, basePath, outputMode } = {}) {
  if (!Array.isArray(lines) || lines.length <= 1) return lines;

  const fileToLines = new Map();
  const orderedFiles = [];
  for (const line of lines) {
    if (!line) continue;
    let filePart = line;
    if (outputMode === "count") filePart = line.split(":")[0];
    else if (outputMode !== "files_with_matches") filePart = line.split(":")[0];
    if (!fileToLines.has(filePart)) {
      fileToLines.set(filePart, []);
      orderedFiles.push(filePart);
    }
    fileToLines.get(filePart).push(line);
  }

  const definitionScores = await buildDefinitionScoreMap(query, basePath);
  const rankedFiles = rankPathCandidates(orderedFiles, {
    query,
    basePath,
    definitionScores,
  });

  const rankedLines = [];
  for (const file of rankedFiles) {
    rankedLines.push(...(fileToLines.get(file) || []));
  }
  return rankedLines;
}

const DEFAULT_BASH_TIMEOUT_S = 120;
const MAX_BASH_TIMEOUT_S = 600;

function getBashTimeoutMs(seconds) {
  const wanted = Number(seconds);
  const valid = Number.isFinite(wanted) && wanted > 0;
  return Math.min(valid ? wanted : DEFAULT_BASH_TIMEOUT_S, MAX_BASH_TIMEOUT_S) * 1000;
}

/** Shorten text in the middle: errors start at the top, summaries end it. */
function clipMiddle(text, maxChars) {
  if (text.length <= maxChars) return text;
  const head = Math.floor(maxChars * 0.4);
  const tail = maxChars - head;
  return `${text.slice(0, head)}\n...(${text.length - maxChars} chars omitted)...\n${text.slice(-tail)}`;
}

/**
 * Output of a failed command. Test runners report failures on stdout while
 * npm or node print notices to stderr, so both streams are needed.
 */
function formatFailedOutput(err) {
  const stdout = String(err.stdout || "").trimEnd();
  const stderr = String(err.stderr || "").trimEnd();
  if (stdout && stderr) {
    return `${clipMiddle(stdout, 6000)}\n[stderr]\n${clipMiddle(stderr, 3000)}`;
  }
  return clipMiddle(stdout || stderr || String(err.message || ""), 8000);
}

// The machine belongs to the user, so a missing program is reported, not installed
const MISSING_TOOL_ADVICE =
  "Do not install system software or use sudo unless the task asks for it. Use an equivalent that is available, or finish the task and tell the user what is missing.";

/**
 * Enrich bash error output with actionable hints.
 * @param {string} errorOutput - Raw stderr/stdout from bash
 * @param {string} command - The command that was run
 * @returns {string} Enriched error message
 */
function enrichBashError(errorOutput, command) {
  const hints = [];

  // Command not found
  if (/command not found|: not found|not recognized/i.test(errorOutput)) {
    const cmdMatch = command.match(/^(\S+)/);
    const cmd = cmdMatch ? cmdMatch[1] : "";
    if (/^(npx|npm|node|yarn|pnpm|bun)$/.test(cmd)) {
      hints.push(
        `HINT: Node.js/npm may not be in PATH. ${MISSING_TOOL_ADVICE}`,
      );
    } else if (/^(python|python3|pip|pip3)$/.test(cmd)) {
      hints.push(
        `HINT: ${cmd} is not in PATH; Python may not be installed. ${MISSING_TOOL_ADVICE}`,
      );
    } else {
      hints.push(
        `HINT: "${cmd}" is not installed. ${MISSING_TOOL_ADVICE}`,
      );
    }
  }

  // Module not found (Node.js)
  if (/Cannot find module|MODULE_NOT_FOUND/i.test(errorOutput)) {
    const modMatch = errorOutput.match(/Cannot find module '([^']+)'/);
    const mod = modMatch ? modMatch[1] : "";
    if (mod && !mod.startsWith(".") && !mod.startsWith("/")) {
      hints.push(`HINT: Missing npm package "${mod}". Run: npm install ${mod}`);
    } else {
      hints.push(
        "HINT: Module not found. Check the import path or run npm install.",
      );
    }
  }

  // Permission denied
  if (/permission denied|EACCES/i.test(errorOutput)) {
    hints.push(
      "HINT: Permission denied. Check file permissions or try a different approach.",
    );
  }

  // Port already in use
  if (/EADDRINUSE|address already in use/i.test(errorOutput)) {
    const portMatch = errorOutput.match(/port (\d+)|:(\d+)/);
    const port = portMatch ? portMatch[1] || portMatch[2] : "";
    hints.push(
      `HINT: Port ${port || ""} is already in use. Kill the process or use a different port.`,
    );
  }

  // Syntax error
  if (/SyntaxError|Unexpected token/i.test(errorOutput)) {
    hints.push(
      "HINT: Syntax error in the code. Check the file at the line number shown above.",
    );
  }

  // TypeScript errors
  if (/TS\d{4}:/i.test(errorOutput)) {
    hints.push(
      "HINT: TypeScript compilation error. Fix the type issue at the indicated line.",
    );
  }

  // Jest/test failures
  if (/Test Suites:.*failed|Tests:.*failed/i.test(errorOutput)) {
    hints.push(
      "HINT: Test failures detected. Read the error output above to identify failing tests.",
    );
  }

  // Git errors
  if (/fatal: not a git repository/i.test(errorOutput)) {
    hints.push(
      "HINT: Not inside a git repository. Run git init or cd to a git project.",
    );
  }

  // curl exit codes
  if (/^curl\b/.test(command)) {
    const exitMatch = errorOutput.match(/curl:\s*\((\d+)\)/);
    const curlCode = exitMatch ? parseInt(exitMatch[1], 10) : null;
    if (curlCode === 6 || /Could not resolve host/i.test(errorOutput)) {
      hints.push(
        "HINT: Hostname could not be resolved. Check DNS or use an IP address directly.",
      );
    } else if (
      curlCode === 7 ||
      /Failed to connect|Connection refused/i.test(errorOutput)
    ) {
      hints.push(
        "HINT: Service not running or port wrong. Check if the service is up and the port is correct.",
      );
    } else if (curlCode === 22 || /HTTP error/i.test(errorOutput)) {
      hints.push(
        "HINT: HTTP 4xx/5xx response. The endpoint exists but returned an error status.",
      );
    } else if (curlCode === 28 || /timed out/i.test(errorOutput)) {
      hints.push(
        "HINT: Request timed out. The host may be unreachable or the service is slow.",
      );
    } else if (curlCode === 35 || /SSL.*error/i.test(errorOutput)) {
      hints.push(
        "HINT: SSL/TLS handshake failed. Try with --insecure to bypass, or check the certificate.",
      );
    }
  }

  // SSH tunnel errors
  if (/remote port forwarding failed/i.test(errorOutput)) {
    const portMatch = errorOutput.match(/port (\d+)/);
    const port = portMatch ? portMatch[1] : "";
    hints.push(
      `HINT: SSH remote port forwarding failed for port ${port}. The port may already be bound on the server. ` +
        `Check with: ssh server "ss -tuln | grep ${port}" and kill any lingering process with that port.`,
    );
  }
  if (
    /bind.*Cannot assign requested address|Address already in use/i.test(
      errorOutput,
    )
  ) {
    hints.push(
      "HINT: Port is already in use. Find the process with: ss -tuln | grep <port> and kill it, then retry.",
    );
  }
  if (
    /Connection.*timed out|ssh.*timeout/i.test(errorOutput) &&
    /^ssh\b/.test(command)
  ) {
    hints.push(
      "HINT: SSH connection timed out. Check if the host is reachable: ping <host> and verify the port with: nc -zv <host> 22",
    );
  }

  // Working directory deleted — bash cannot spawn a shell when cwd no longer exists
  if (/spawn \/bin\/sh ENOENT|spawn sh ENOENT/i.test(errorOutput)) {
    hints.push(
      "HINT: The working directory was deleted during this session — bash cannot execute commands in a non-existent cwd. Previous rm/delete commands succeeded. Use list_directory or glob to verify the state instead of retrying bash.",
    );
  }

  // Backup pattern warnings
  if (
    /cp.*\$f.*\$f\.bak.*sed.*-i\.bak|sed.*-i\.bak.*cp.*\$f.*\$f\.bak/i.test(
      command,
    )
  ) {
    hints.push(
      'HINT: Using both cp with .bak and sed -i.bak creates double backups (.bak.bak). Choose one method: either cp "$f" "$f.bak" OR sed -i.bak, not both.',
    );
  }

  if (hints.length === 0) return errorOutput;
  return errorOutput + "\n\n" + hints.join("\n");
}

/**
 * Auto-apply a close edit match instead of erroring.
 * If findMostSimilar returns a match with distance ≤ AUTO_APPLY_THRESHOLD,
 * use the similar text as the old_text.
 *
 * @param {string} content - File content
 * @param {string} oldText - The old_text that wasn't found
 * @param {string} newText - The new_text replacement
 * @returns {{ autoFixed: boolean, matchText: string, content: string, distance: number, line: number }|null}
 */
function autoFixEdit(content, oldText, newText) {
  const similar = findMostSimilar(content, oldText);
  if (!similar) return null;

  // Auto-apply threshold: ≤ 3% of target length or ≤ 2 chars difference
  // More conservative to prevent edit loops
  const threshold = Math.max(2, Math.ceil(oldText.length * 0.03));
  if (similar.distance > threshold) return null;

  return {
    autoFixed: true,
    matchText: similar.text,
    content: content.split(similar.text).join(newText),
    distance: similar.distance,
    line: similar.line,
  };
}

// Auto-checkpoint: tag last known state before first agent edit
let _checkpointCreated = false;

// Cancellable ask_user support
let _cancelAskUser = null;
function cancelPendingAskUser() {
  if (_cancelAskUser) {
    _cancelAskUser();
    _cancelAskUser = null;
  }
}

// ask_user handler — set by cli/index.js to render options UI
let _askUserFn = null;
function setAskUserHandler(fn) {
  _askUserFn = fn;
}
async function ensureCheckpoint() {
  if (_checkpointCreated) return;
  _checkpointCreated = true;
  const cwd = process.cwd();
  let idx = null;
  try {
    // Only in git repos
    const { stdout } = await exec("git rev-parse --is-inside-work-tree", {
      cwd,
      timeout: 5000,
    });
    const isGit = stdout.trim() === "true";
    if (!isGit) return;
    // Snapshot the working tree (tracked + untracked) WITHOUT touching it:
    // build a tree in a temporary index and tag a dangling commit. Never
    // stash push/pop here — between push and pop the user's uncommitted
    // work is gone from disk, and a failed pop strands it in a stash.
    const { stdout: gitDir } = await exec("git rev-parse --git-dir", {
      cwd,
      timeout: 5000,
    });
    idx = path.join(
      path.resolve(cwd, gitDir.trim()),
      `nex-checkpoint-index-${process.pid}`,
    );
    const env = { ...process.env, GIT_INDEX_FILE: idx };
    await exec("git read-tree HEAD", { cwd, env, timeout: 10000 });
    await exec("git add -A", { cwd, env, timeout: 30000 });
    const { stdout: tree } = await exec("git write-tree", {
      cwd,
      env,
      timeout: 10000,
    });
    const { stdout: commit } = await exec(
      `git commit-tree ${tree.trim()} -p HEAD -m "nex-code-checkpoint"`,
      { cwd, env, timeout: 10000 },
    );
    await exec(`git tag -f nex-checkpoint ${commit.trim()}`, {
      cwd,
      timeout: 5000,
    });
  } catch {
    /* not critical */
  } finally {
    if (idx) {
      try {
        fsSync.unlinkSync(idx);
      } catch {
        /* already gone */
      }
    }
  }
}

// Sensitive paths that should never be accessed by file tools
const SENSITIVE_PATHS = [
  /\.ssh\//i,
  /\.gnupg\//i,
  /\.aws\//i,
  /\.config\/gcloud/i,
  /\/etc\/shadow/,
  /\/etc\/passwd/,
  /\/etc\/sudoers/,
  /\.env(?:\.|$)/,
  /credentials/i,
  /\.npmrc$/,
  /\.docker\/config\.json/,
  /\.kube\/config/,
];

function getWorkspaceRoot() {
  const cwd = process.cwd();
  try {
    return fsSync.realpathSync(cwd);
  } catch {
    return path.resolve(cwd);
  }
}

function isWithinRoot(candidate, root) {
  const rel = path.relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function getCanonicalPathForPolicy(resolved) {
  if (fsSync.existsSync(resolved)) {
    return fsSync.realpathSync(resolved);
  }

  let current = path.dirname(resolved);
  while (current && current !== path.dirname(current)) {
    if (fsSync.existsSync(current)) {
      const realParent = fsSync.realpathSync(current);
      const suffix = path.relative(current, resolved);
      return path.resolve(realParent, suffix);
    }
    current = path.dirname(current);
  }

  return resolved;
}

function resolvePath(p) {
  const resolved = path.isAbsolute(p)
    ? path.resolve(p)
    : path.resolve(process.cwd(), p);
  // Block access to sensitive paths
  for (const pat of SENSITIVE_PATHS) {
    if (pat.test(resolved)) return null;
  }

  const canonical = getCanonicalPathForPolicy(resolved);
  if (!isWithinRoot(canonical, getWorkspaceRoot())) return null;

  return canonical;
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function isSafeUnixUserOrGroup(value) {
  return typeof value === "string" && /^[a-z_][a-z0-9_-]{0,31}\$?$/i.test(value);
}

function isSafeSystemdUnit(value) {
  return (
    typeof value === "string" &&
    /^[a-zA-Z0-9@_.:-]+(?:\.service)?$/.test(value)
  );
}

function isSafePackageName(value) {
  return typeof value === "string" && /^[a-zA-Z0-9+_.:@/-]+$/.test(value);
}

function isSafePortSpec(value) {
  return typeof value === "string" && /^\d{1,5}(?:\/(?:tcp|udp))?$/i.test(value);
}

function isSafeSignal(value) {
  return (
    typeof value === "string" &&
    /^(?:SIG[A-Z0-9]+|[A-Z0-9]+|\d{1,2})$/.test(value)
  );
}

function validateUnixUser(value, label = "user") {
  if (!isSafeUnixUserOrGroup(value)) {
    return `ERROR: ${label} contains unsafe characters`;
  }
  return null;
}

function validateSystemdUnit(value, label = "service") {
  if (!isSafeSystemdUnit(value)) {
    return `ERROR: ${label} contains unsafe characters`;
  }
  return null;
}

// ─── Tool Definitions (Ollama format) ─────────────────────────
/**
 * Count non-overlapping occurrences of needle in haystack (same semantics
 * as the split/join replacement used by edit_file and patch_file).
 * @param {string} haystack
 * @param {string} needle
 * @returns {number}
 */
function countOccurrences(haystack, needle) {
  if (!needle) return 0;
  return haystack.split(needle).length - 1;
}

/**
 * 1-based line numbers where needle occurs (non-overlapping), capped.
 * @param {string} content
 * @param {string} needle
 * @param {number} [max]
 * @returns {number[]}
 */
function matchLineNumbers(content, needle, max = 5) {
  const lines = [];
  if (!needle) return lines;
  let idx = content.indexOf(needle);
  while (idx !== -1 && lines.length < max) {
    lines.push(content.slice(0, idx).split("\n").length);
    idx = content.indexOf(needle, idx + needle.length);
  }
  return lines;
}

/**
 * Fast post-write syntax validation. Returns "" or a warning appended to
 * the tool result so the model immediately sees that it broke the file
 * instead of discovering it at the next test run. JS/CJS/MJS files are
 * parsed with `node --check` (no execution); JSON via JSON.parse. Files
 * that look like JSX are skipped — node cannot parse JSX.
 */
async function checkSyntaxAfterWrite(fp, content) {
  try {
    if (/\.json$/i.test(fp)) {
      try {
        JSON.parse(content);
        return "";
      } catch (e) {
        return `\nWARNING: ${path.basename(fp)} is not valid JSON — fix before proceeding: ${e.message}`;
      }
    }
    if (/\.(c|m)?js$/i.test(fp)) {
      if (/['"]react['"]|<[A-Z][A-Za-z]*[\s/>]/.test(content)) return "";
      try {
        await exec(
          `${JSON.stringify(process.execPath)} --check ${JSON.stringify(fp)}`,
          { timeout: 5000, maxBuffer: 1024 * 1024 },
        );
      } catch (e) {
        const msg = (e.stderr || e.message || "")
          .toString()
          .split("\n")
          .slice(0, 6)
          .join("\n")
          .trim();
        return `\nWARNING: syntax error in ${path.basename(fp)} — fix before proceeding:\n${msg}`;
      }
    }
  } catch {
    /* syntax check is best-effort */
  }
  return "";
}

const TOOL_DEFINITIONS = [
  {
    type: "function",
    function: {
      name: "bash",
      description:
        "Run shell commands in the project directory. Default timeout: 120s (foreground only); raise it with timeout_seconds for slow test suites or builds. Use for tests, installs, git, builds, and compilers. For long-running processes (dev servers, watchers, tailing logs) set run_in_background=true — the command keeps running with no timeout while you continue working; poll it with bash_output and stop it with kill_shell. Do not use for reading/searching files: use read_file, grep, glob, or list_directory instead. Quote paths with spaces. Check exit code; non-zero means failure. Dangerous commands require confirmation.",
      parameters: {
        type: "object",
        properties: {
          command: {
            type: "string",
            description: "The bash command to execute",
          },
          timeout_seconds: {
            type: "number",
            description: "Foreground timeout in seconds (default 120, max 600).",
          },
          run_in_background: {
            type: "boolean",
            description:
              "Run without blocking or timeout. Returns a shell_id immediately; read output later with bash_output, terminate with kill_shell. Use for dev servers, watch tasks, and long builds — NOT for quick commands.",
          },
        },
        required: ["command"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "bash_output",
      description:
        "Read NEW output from a background shell started with bash run_in_background. Returns only output produced since the last bash_output call for that shell, plus its status (running/completed/failed/killed) and exit code once finished. Optionally filter lines with a regex. Do other work between polls instead of calling this in a tight loop.",
      parameters: {
        type: "object",
        properties: {
          shell_id: {
            type: "string",
            description: "Shell id returned by bash (e.g. 'shell-1')",
          },
          filter: {
            type: "string",
            description:
              "Optional regex — only output lines matching it are returned (e.g. 'error|warn')",
          },
        },
        required: ["shell_id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "kill_shell",
      description:
        "Terminate a background shell started with bash run_in_background (SIGTERM to its process group, SIGKILL after 1.5s if needed). Use when a dev server or watcher is no longer needed or a background command hangs. Remaining output stays readable via bash_output.",
      parameters: {
        type: "object",
        properties: {
          shell_id: {
            type: "string",
            description: "Shell id returned by bash (e.g. 'shell-1')",
          },
        },
        required: ["shell_id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_file",
      description:
        "Read UTF-8 file contents with line numbers. Read before editing so edit_file can match exact text. Use line_start/line_end for targeted or large-file reads; unbounded reads truncate at 350 lines. Prefer this over bash cat/head/tail.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "File path (relative or absolute)",
          },
          line_start: {
            type: "number",
            description: "Start line (1-based, optional)",
          },
          line_end: {
            type: "number",
            description: "End line (1-based, optional)",
          },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "write_file",
      description:
        "Create a new file or completely overwrite an existing file. Example: use write_file for creating a new config file like .env.example, but NOT for changing one line in an existing file (use edit_file instead). For targeted changes to existing files, prefer edit_file or patch_file instead — they only send the diff and are safer. Only use write_file when creating new files or when the entire content needs to be replaced.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "File path" },
          content: { type: "string", description: "Full file content" },
        },
        required: ["path", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "edit_file",
      description:
        "Replace specific text in a file. ALWAYS call read_file first to get the exact content — edit_file requires the EXACT text including whitespace, indentation, and newlines. Example: edit_file(path='src/config.js', old_text='debug: false', new_text='debug: true'). IMPORTANT: old_text must match byte-for-byte — even a single space or newline difference will cause failure. old_text must also be UNIQUE in the file: if it matches more than one location the edit fails — include more surrounding lines to disambiguate, or set replace_all=true to change every occurrence (e.g. renaming a variable). If the edit fails with 'old_text not found', re-read that region with line_start/line_end then retry. For multiple replacements in one file, prefer patch_file (atomic). For new files, use write_file instead.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "File path" },
          old_text: {
            type: "string",
            description:
              "Exact text to find (must match file content precisely)",
          },
          new_text: { type: "string", description: "Replacement text" },
          replace_all: {
            type: "boolean",
            description:
              "Replace ALL occurrences of old_text. Default false: the edit fails if old_text matches more than one location.",
          },
        },
        required: ["path", "old_text", "new_text"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_directory",
      description:
        "List files and directories in a tree view. Use this to understand project structure. Example: use list_directory to see the overall layout of the src/ directory, but NOT for finding all .js files (use glob instead). For finding specific files by pattern, prefer glob instead.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Directory path" },
          max_depth: { type: "number", description: "Max depth (default: 2)" },
          pattern: {
            type: "string",
            description: "File filter glob (e.g. '*.js')",
          },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "search_files",
      description:
        "Search for a text pattern across files (regex). Returns matching lines with file paths. Example: use search_files for finding all occurrences of 'error' in .js files, but NOT for finding all .js files (use glob instead). For simple content search, grep is equivalent. For finding files by name, use glob instead.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Directory to search" },
          pattern: { type: "string", description: "Search pattern (regex)" },
          file_pattern: {
            type: "string",
            description: "File filter (e.g. '*.js')",
          },
        },
        required: ["path", "pattern"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "glob",
      description:
        "Find files by name/path glob, sorted by modification time. Use before reading when paths are unknown. Do not search file contents with this; use grep. Prefer this over bash find/ls.",
      parameters: {
        type: "object",
        properties: {
          pattern: {
            type: "string",
            description: "Glob pattern (e.g. '**/*.ts', 'src/**/*.test.js')",
          },
          path: {
            type: "string",
            description: "Base directory (default: project root)",
          },
        },
        required: ["pattern"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "grep",
      description:
        "Search file CONTENTS with regex — use this when you need to find text inside files. Example: grep(pattern='callStream') finds files containing the text 'callStream'. Do NOT use glob for this — glob finds files by NAME pattern, grep searches file CONTENTS. Use output_mode='files_with_matches' for just file paths, output_mode='content' (default) for matching lines. Optionally use include to filter by file type (e.g. '*.js') but OMIT it when first searching — code may live in .html, .vue, .py or other unexpected file types. Supports context lines, offset pagination, and multiline patterns.",
      parameters: {
        type: "object",
        properties: {
          pattern: {
            type: "string",
            description: "Regex pattern to search for",
          },
          path: {
            type: "string",
            description: "Directory or file to search (default: project root)",
          },
          include: {
            type: "string",
            description: "File filter glob (e.g. '*.js', '*.ts')",
          },
          ignore_case: {
            type: "boolean",
            description: "Case-insensitive search",
          },
          output_mode: {
            type: "string",
            enum: ["content", "files_with_matches", "count"],
            description:
              "Output mode: content (matching lines), files_with_matches (file paths only), count (match counts). Default: content",
          },
          context: {
            type: "number",
            description: "Lines of context around each match (like grep -C)",
          },
          before_context: {
            type: "number",
            description: "Lines before each match (like grep -B)",
          },
          after_context: {
            type: "number",
            description: "Lines after each match (like grep -A)",
          },
          head_limit: {
            type: "number",
            description: "Limit output to first N results",
          },
          offset: { type: "number", description: "Skip first N results" },
          type: {
            type: "string",
            description:
              "File type filter (e.g. 'js', 'py', 'ts') — maps to --include='*.ext'",
          },
          multiline: {
            type: "boolean",
            description: "Enable multiline matching (grep -Pz)",
          },
          staged: {
            type: "boolean",
            description:
              "Search only staged content (git diff --cached). Default: false",
          },
        },
        required: ["pattern"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "patch_file",
      description:
        "Apply multiple text replacements to a file atomically. All patches are validated before any are applied — if one fails, none are written. Example: when changing 3 different variables in the same function, use patch_file with an array of 3 { old_text, new_text } objects instead of 3 separate edit_file calls. This ensures either all changes are applied or none are, preventing partial edits. Like edit_file, all old_text values must match exactly and be unique in the file — set replace_all=true on a patch to change every occurrence of its old_text.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "File path" },
          patches: {
            type: "array",
            description:
              "Array of { old_text, new_text } replacements to apply in order",
            items: {
              type: "object",
              properties: {
                old_text: { type: "string", description: "Text to find" },
                new_text: { type: "string", description: "Replacement text" },
                replace_all: {
                  type: "boolean",
                  description:
                    "Replace ALL occurrences of this patch's old_text. Default false: the patch fails if old_text matches more than one location.",
                },
              },
              required: ["old_text", "new_text"],
            },
          },
        },
        required: ["path", "patches"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "web_fetch",
      description:
        "Fetch content from a URL and return text. HTML tags are stripped. Use for reading documentation, API responses, or web pages. Will not work with authenticated/private URLs.",
      parameters: {
        type: "object",
        properties: {
          url: { type: "string", description: "URL to fetch" },
          max_length: {
            type: "number",
            description: "Max response length in chars (default: 10000)",
          },
        },
        required: ["url"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "web_search",
      description:
        "Search the web. Uses Perplexity (grounded, AI-summarized) if PERPLEXITY_API_KEY is set, otherwise DuckDuckGo. Returns titles, URLs, and summaries. Use to find documentation, solutions, or current information beyond your knowledge cutoff.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Search query" },
          max_results: {
            type: "number",
            description: "Max results (default: 5)",
          },
        },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "browser_open",
      description:
        "Open a URL in a headless browser and return the page title, text content, and links. More reliable than web_fetch for JavaScript-heavy pages. Requires playwright (npm install playwright && npx playwright install chromium).",
      parameters: {
        type: "object",
        properties: {
          url: { type: "string", description: "URL to open" },
          wait_for: {
            type: "string",
            enum: ["domcontentloaded", "networkidle", "load"],
            description:
              "When to consider page loaded (default: domcontentloaded)",
          },
        },
        required: ["url"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "browser_screenshot",
      description:
        "Take a screenshot of a URL in a headless browser. Returns the screenshot file path. The path can be pasted into the next message for visual analysis. Requires playwright.",
      parameters: {
        type: "object",
        properties: {
          url: { type: "string", description: "URL to screenshot" },
          full_page: {
            type: "boolean",
            description: "Capture full page (default: false — viewport only)",
          },
          width: {
            type: "number",
            description: "Viewport width in px (default: 1280)",
          },
          height: {
            type: "number",
            description: "Viewport height in px (default: 800)",
          },
        },
        required: ["url"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "visual_review",
      description:
        "Screenshot a URL, analyze the visual result, and return structured feedback about layout, design, and usability issues. Use this to visually inspect web pages, check CSS changes, or verify UI fixes. Returns the screenshot path + analysis.",
      parameters: {
        type: "object",
        properties: {
          url: { type: "string", description: "URL to screenshot and analyze" },
          focus: {
            type: "string",
            description:
              "What to focus on: layout, colors, typography, spacing, responsiveness, accessibility, or a custom description (e.g. 'check the navbar alignment')",
          },
          width: {
            type: "number",
            description: "Viewport width in px (default: 1280)",
          },
          height: {
            type: "number",
            description: "Viewport height in px (default: 800)",
          },
          full_page: {
            type: "boolean",
            description: "Capture full scrollable page (default: false)",
          },
          compare_with: {
            type: "string",
            description:
              "Path to a previous screenshot to compare against (optional). Enables before/after analysis.",
          },
        },
        required: ["url"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "clipboard_image",
      description:
        "Grab the current image from the system clipboard (macOS). Returns the screenshot path for visual analysis. Use when the user says 'clipboard', 'pasteboard', or wants to analyze a copied screenshot.",
      parameters: {
        type: "object",
        properties: {},
        required: [],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "browser_click",
      description:
        "Click an element on a web page (by CSS selector or visible text). Returns the new URL after navigation. Requires playwright.",
      parameters: {
        type: "object",
        properties: {
          url: { type: "string", description: "URL to navigate to first" },
          selector: {
            type: "string",
            description:
              "CSS selector of element to click (mutually exclusive with text)",
          },
          text: {
            type: "string",
            description:
              "Visible text of element to click (mutually exclusive with selector)",
          },
        },
        required: ["url"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "browser_fill",
      description:
        "Fill a form field on a web page and optionally submit. Requires playwright.",
      parameters: {
        type: "object",
        properties: {
          url: { type: "string", description: "URL to navigate to first" },
          selector: {
            type: "string",
            description: "CSS selector of the input field",
          },
          value: { type: "string", description: "Value to fill in" },
          submit: {
            type: "boolean",
            description: "Press Enter to submit after filling (default: false)",
          },
        },
        required: ["url", "selector", "value"],
      },
    },
  },
  // ─── Visual Development Tools ────────────────────────────────
  {
    type: "function",
    function: {
      name: "visual_diff",
      description:
        "Compare two screenshots pixel-by-pixel and compute a visual diff. Returns the percentage of changed pixels and which screen regions (top-left, center, bottom-right, etc.) were affected. Use after making CSS/HTML changes to quantify what changed. Example: take a before screenshot, make changes, take an after screenshot, then visual_diff both paths.",
      parameters: {
        type: "object",
        properties: {
          before: {
            type: "string",
            description: "Path to the 'before' screenshot (PNG)",
          },
          after: {
            type: "string",
            description: "Path to the 'after' screenshot (PNG)",
          },
          threshold: {
            type: "number",
            description: "Color distance threshold 0-1 (default: 0.1). Lower = more sensitive.",
          },
        },
        required: ["before", "after"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "responsive_sweep",
      description:
        "Screenshot a URL at 5 viewport widths (320, 768, 1024, 1440, 1920) and return all screenshots for breakpoint analysis. Quickly identifies responsive layout issues across mobile, tablet, and desktop. Returns images for visual analysis.",
      parameters: {
        type: "object",
        properties: {
          url: { type: "string", description: "URL to screenshot at each viewport" },
          viewports: {
            type: "array",
            items: {
              type: "object",
              properties: {
                width: { type: "number" },
                label: { type: "string" },
              },
            },
            description: "Custom viewport list (default: 320/768/1024/1440/1920)",
          },
          full_page: {
            type: "boolean",
            description: "Capture full scrollable page at each viewport (default: false)",
          },
        },
        required: ["url"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "visual_annotate",
      description:
        "Draw annotations (red boxes, arrows, circles) directly on a screenshot to mark problem areas. Returns the annotated image. Use instead of describing locations verbally — visual markers are unambiguous.",
      parameters: {
        type: "object",
        properties: {
          image: { type: "string", description: "Path to the screenshot (PNG) to annotate" },
          annotations: {
            type: "array",
            items: {
              type: "object",
              properties: {
                type: {
                  type: "string",
                  description: "box, arrow, or circle",
                },
                x: { type: "number", description: "X position (px)" },
                y: { type: "number", description: "Y position (px)" },
                width: { type: "number", description: "Width for box (px)" },
                height: { type: "number", description: "Height for box (px)" },
                toX: { type: "number", description: "Arrow end X (px)" },
                toY: { type: "number", description: "Arrow end Y (px)" },
                radius: { type: "number", description: "Circle radius (px)" },
                label: { type: "string", description: "Text label for the annotation" },
                color: { type: "string", description: "Hex color (default: #FF0000)" },
              },
              required: ["type", "x", "y"],
            },
            description: "List of annotations to draw",
          },
        },
        required: ["image", "annotations"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "visual_watch",
      description:
        "Hot-reload visual feedback loop: watches source files for changes, waits for HMR to settle, takes a new screenshot, diffs it against the previous one, and reports what changed. Runs up to N iterations (default: 10). Requires a running dev server (Vite, Next, etc.) and chokidar. Use for autonomous visual polish loops.",
      parameters: {
        type: "object",
        properties: {
          url: { type: "string", description: "Dev server URL to screenshot (e.g. http://localhost:5173)" },
          watch: {
            type: "array",
            items: { type: "string" },
            description: "File paths or directories to watch for changes (e.g. ['src/components', 'src/styles'])",
          },
          max_iterations: {
            type: "number",
            description: "Max number of change→screenshot→diff cycles (default: 10)",
          },
          hmr_delay: {
            type: "number",
            description: "Milliseconds to wait after file change for HMR to settle (default: 1500)",
          },
        },
        required: ["url", "watch"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "design_tokens",
      description:
        "Extract design tokens from a screenshot: dominant colors (with hex/rgb/frequency/category), detected vertical spacing values, and image dimensions. Use to audit visual consistency, compare against a design system, or reverse-engineer CSS variables from a rendered page.",
      parameters: {
        type: "object",
        properties: {
          image: { type: "string", description: "Path to screenshot (PNG) to analyze" },
          sample_rate: {
            type: "number",
            description: "Pixel sampling interval — lower = more accurate but slower (default: 4)",
          },
        },
        required: ["image"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "design_compare",
      description:
        "Compare a live web page against a reference design (Figma export, mockup PNG). Screenshots the URL at the reference image's dimensions, computes pixel-level diff, and returns annotated images highlighting deviations. Use to verify implementation matches the design spec.",
      parameters: {
        type: "object",
        properties: {
          url: { type: "string", description: "Live URL to compare against the reference" },
          reference: { type: "string", description: "Path to reference design image (PNG)" },
          width: {
            type: "number",
            description: "Override viewport width (default: match reference image width)",
          },
          height: {
            type: "number",
            description: "Override viewport height (default: 800)",
          },
          threshold: {
            type: "number",
            description: "Color distance threshold 0-1 (default: 0.1)",
          },
        },
        required: ["url", "reference"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "ask_user",
      description:
        "Ask the user a clarifying question with 2-3 specific options. Use when the user's intent is ambiguous. Always provide concrete, actionable options. The user can select an option or type a custom answer.",
      parameters: {
        type: "object",
        properties: {
          question: {
            type: "string",
            description: "The clarifying question to ask",
          },
          options: {
            type: "array",
            items: { type: "string" },
            description:
              "2-3 specific, actionable answer options for the user to choose from",
            minItems: 1,
            maxItems: 3,
          },
        },
        required: ["question", "options"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "git_status",
      description:
        "Get git status: current branch, changed files, staged/unstaged state. Use before git operations to understand the current state.",
      parameters: {
        type: "object",
        properties: {},
        required: [],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "git_diff",
      description:
        "Get git diff for changed files. Shows additions and deletions.",
      parameters: {
        type: "object",
        properties: {
          staged: {
            type: "boolean",
            description: "Show only staged changes (default: false)",
          },
          file: {
            type: "string",
            description: "Diff specific file only (optional)",
          },
        },
        required: [],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "git_log",
      description: "Show recent git commits (short format).",
      parameters: {
        type: "object",
        properties: {
          count: {
            type: "number",
            description: "Number of commits to show (default: 10)",
          },
          file: {
            type: "string",
            description: "Show commits for specific file (optional)",
          },
        },
        required: [],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "task_list",
      description:
        "Create and manage a task list for complex multi-step tasks. Use for tasks with 3+ steps to track progress. Actions: create (new list with tasks), update (mark task in_progress/done/failed), get (view current list). Always update task status as you work.",
      parameters: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: ["create", "update", "get"],
            description: "Action to perform",
          },
          name: { type: "string", description: "Task list name (for create)" },
          tasks: {
            type: "array",
            description: "Array of tasks to create (for create)",
            items: {
              type: "object",
              properties: {
                description: {
                  type: "string",
                  description: "Task description",
                },
                depends_on: {
                  type: "array",
                  items: { type: "string" },
                  description: "IDs of prerequisite tasks",
                },
              },
              required: ["description"],
            },
          },
          task_id: {
            type: "string",
            description: "Task ID to update (for update)",
          },
          status: {
            type: "string",
            enum: ["in_progress", "done", "failed"],
            description: "New status (for update)",
          },
          result: {
            type: "string",
            description: "Result summary (for update, optional)",
          },
        },
        required: ["action"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "gh_run_list",
      description:
        "List recent GitHub Actions workflow runs for this repository. Shows run status, conclusion, branch, and timing. Use to check CI/CD status or find a run ID.",
      parameters: {
        type: "object",
        properties: {
          limit: {
            type: "number",
            description: "Number of runs to show (default: 10, max: 30)",
          },
          workflow: {
            type: "string",
            description: "Filter by workflow name or filename (optional)",
          },
          branch: {
            type: "string",
            description: "Filter by branch name (optional)",
          },
          status: {
            type: "string",
            enum: ["completed", "in_progress", "queued", "failure", "success"],
            description: "Filter by status (optional)",
          },
        },
        required: [],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "gh_run_view",
      description:
        "View details of a specific GitHub Actions workflow run: steps, logs, errors. Use gh_run_list first to get the run ID.",
      parameters: {
        type: "object",
        properties: {
          run_id: {
            type: "string",
            description: "The run ID (from gh_run_list)",
          },
          log: {
            type: "boolean",
            description:
              "Include full log output (default: false — shows step summary only)",
          },
        },
        required: ["run_id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "gh_workflow_trigger",
      description:
        "Trigger a GitHub Actions workflow dispatch event. Only works for workflows with workflow_dispatch trigger. Requires user confirmation.",
      parameters: {
        type: "object",
        properties: {
          workflow: {
            type: "string",
            description: "Workflow filename (e.g. ci.yml) or name",
          },
          branch: {
            type: "string",
            description: "Branch to run on (default: current branch)",
          },
          inputs: {
            type: "object",
            description:
              "Workflow input parameters as key-value pairs (optional)",
          },
        },
        required: ["workflow"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "spawn_agents",
      description:
        "Run multiple independent sub-agents in parallel (max 5 at top level, max 2 when called from within a sub-agent). Each agent has its own conversation context. Use when 2+ tasks can run simultaneously — e.g. reading multiple files, analyzing separate modules, independent research. Do NOT use for tasks that depend on each other or modify the same file. Keep task descriptions specific and self-contained. SWARM PATTERN: Sub-agents can call spawn_agents once (max nesting depth 2) to enable Architect→Coder→Reviewer pipelines: a coder agent spawns 1-2 reviewer agents that validate and fix its own output before returning results to the parent.",
      parameters: {
        type: "object",
        properties: {
          agents: {
            type: "array",
            description:
              "Array of agent definitions to run in parallel (max 5)",
            items: {
              type: "object",
              properties: {
                task: {
                  type: "string",
                  description: "Task description for the agent",
                },
                context: {
                  type: "string",
                  description: "Additional context (optional)",
                },
                type: {
                  type: "string",
                  description:
                    "Agent type: 'explore' (read-only code exploration), 'review' (read-only code review with severity-ordered findings), 'implement' (full tool access; default). Projects can define custom types in .nex/agents/*.md — unknown types fail with the list of available ones.",
                },
                max_iterations: {
                  type: "number",
                  description: "Max iterations (default: 10, max: 15)",
                },
                model: {
                  type: "string",
                  description:
                    'Override model for this agent (provider:model, e.g. "anthropic:claude-haiku"). Auto-selected if omitted.',
                },
                background: {
                  type: "boolean",
                  description:
                    "Run this agent non-blocking in the background. The main session continues immediately; results are injected as [BACKGROUND AGENT COMPLETED] user messages when the agent finishes. Use for tasks that can run in parallel to your main work.",
                },
              },
              required: ["task"],
            },
          },
        },
        required: ["agents"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "switch_model",
      description:
        "Switch the active AI model mid-conversation. Use when a different model is better for the next steps — e.g. switch to a fast model for simple lookups, or a more capable model for complex refactoring. The switch persists for all subsequent turns.",
      parameters: {
        type: "object",
        properties: {
          model: {
            type: "string",
            description:
              'Model spec: "provider:model" (e.g. "ollama:deepseek-v4.1-flash") or just model name',
          },
        },
        required: ["model"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "k8s_pods",
      description:
        "List Kubernetes pods. Shows pod name, status, restarts, and age. Runs kubectl locally or via SSH on a remote server. Use namespace to filter, or omit for all namespaces.",
      parameters: {
        type: "object",
        properties: {
          namespace: {
            type: "string",
            description: "Namespace to list pods in (default: all namespaces)",
          },
          label: {
            type: "string",
            description: 'Label selector filter (e.g. "app=nginx")',
          },
          context: {
            type: "string",
            description: "kubectl context to use (optional)",
          },
          server: {
            type: "string",
            description:
              "Remote server as user@host to run kubectl via SSH (optional, local kubectl if omitted)",
          },
        },
        required: [],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "k8s_logs",
      description:
        'Fetch logs from a Kubernetes pod. Use tail to limit output, since for time-based filtering (e.g. "1h", "30m").',
      parameters: {
        type: "object",
        properties: {
          pod: { type: "string", description: "Pod name" },
          namespace: {
            type: "string",
            description: "Namespace (default: default)",
          },
          container: {
            type: "string",
            description:
              "Container name (required if pod has multiple containers)",
          },
          tail: {
            type: "number",
            description: "Number of recent lines to show (default: 100)",
          },
          since: {
            type: "string",
            description: 'Show logs since duration (e.g. "1h", "30m", "5s")',
          },
          context: {
            type: "string",
            description: "kubectl context (optional)",
          },
          server: {
            type: "string",
            description: "Remote server user@host (optional)",
          },
        },
        required: ["pod"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "k8s_exec",
      description:
        "Execute a command inside a running Kubernetes pod (kubectl exec). Requires user confirmation. Use for inspecting container state, reading configs, or debugging.",
      parameters: {
        type: "object",
        properties: {
          pod: { type: "string", description: "Pod name" },
          command: {
            type: "string",
            description:
              'Command to run in the pod (e.g. "env", "ls /app", "cat /etc/config.yaml")',
          },
          namespace: {
            type: "string",
            description: "Namespace (default: default)",
          },
          container: {
            type: "string",
            description: "Container name (optional)",
          },
          context: {
            type: "string",
            description: "kubectl context (optional)",
          },
          server: {
            type: "string",
            description: "Remote server user@host (optional)",
          },
        },
        required: ["pod", "command"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "k8s_apply",
      description:
        "Apply a Kubernetes manifest file (kubectl apply -f). Requires confirmation before applying to the cluster. Use dry_run=true to validate without applying.",
      parameters: {
        type: "object",
        properties: {
          file: {
            type: "string",
            description: "Path to manifest YAML file (relative or absolute)",
          },
          namespace: {
            type: "string",
            description: "Override namespace (optional)",
          },
          dry_run: {
            type: "boolean",
            description: "Validate only without applying (default: false)",
          },
          context: {
            type: "string",
            description: "kubectl context (optional)",
          },
          server: {
            type: "string",
            description: "Remote server user@host (optional)",
          },
        },
        required: ["file"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "k8s_rollout",
      description:
        "Manage Kubernetes deployment rollouts: check status, restart (rolling update), view history, or undo (rollback). Restart and undo require confirmation.",
      parameters: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: ["status", "restart", "history", "undo"],
            description:
              "Action: status (check rollout progress), restart (rolling restart), history (show revision history), undo (rollback to previous revision)",
          },
          deployment: { type: "string", description: "Deployment name" },
          namespace: {
            type: "string",
            description: "Namespace (default: default)",
          },
          context: {
            type: "string",
            description: "kubectl context (optional)",
          },
          server: {
            type: "string",
            description: "Remote server user@host (optional)",
          },
        },
        required: ["action", "deployment"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "brain_write",
      description:
        "Write or update a knowledge document in the project brain (.nex/brain/). Use this to persist important findings, architecture decisions, debugging insights, or conventions discovered during the session. The user can review changes via /brain review or git diff.",
      parameters: {
        type: "object",
        properties: {
          name: {
            type: "string",
            description:
              'Document name (without .md extension). Use kebab-case. Examples: "api-auth-flow", "db-schema-notes", "deployment-checklist"',
          },
          content: {
            type: "string",
            description:
              "Full Markdown content. Use headings (#), lists (-), and code blocks. Include optional YAML frontmatter with tags.",
          },
          mode: {
            type: "string",
            enum: ["create", "update", "append"],
            description:
              "create: new document (fails if exists). update: overwrite existing. append: add to end of existing document.",
          },
        },
        required: ["name", "content", "mode"],
      },
    },
  },
  // ─── SSH Tools ────────────────────────────────────────────────
  {
    type: "function",
    function: {
      name: "ssh_exec",
      description:
        'Execute a command on a remote server via SSH. Server is a profile name from .nex/servers.json (e.g. "prod") or "user@host". Use for: checking status, reading logs, running deployments. Destructive commands (restart, delete, modify config) require confirmation. For service management prefer service_manage; for logs prefer service_logs.',
      parameters: {
        type: "object",
        properties: {
          server: {
            type: "string",
            description: 'Profile name (from .nex/servers.json) or "user@host"',
          },
          command: {
            type: "string",
            description: "Shell command to run on the remote server",
          },
          sudo: {
            type: "boolean",
            description:
              "Run command with sudo (only if profile has sudo:true). Default: false",
          },
          timeout: {
            type: "number",
            description: "Timeout in seconds. Default: 30",
          },
        },
        required: ["server", "command"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "ssh_upload",
      description:
        "Upload a local file or directory to a remote server via SCP. Recursive for directories. Requires confirmation before upload.",
      parameters: {
        type: "object",
        properties: {
          server: {
            type: "string",
            description: 'Profile name or "user@host"',
          },
          local_path: {
            type: "string",
            description: "Local path to upload (file or directory)",
          },
          remote_path: {
            type: "string",
            description:
              "Destination path on the remote server (absolute preferred)",
          },
        },
        required: ["server", "local_path", "remote_path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "ssh_download",
      description:
        "Download a file or directory from a remote server via SCP. Recursive for directories.",
      parameters: {
        type: "object",
        properties: {
          server: {
            type: "string",
            description: 'Profile name or "user@host"',
          },
          remote_path: {
            type: "string",
            description: "Path on the remote server to download",
          },
          local_path: { type: "string", description: "Local destination path" },
        },
        required: ["server", "remote_path", "local_path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "remote_agent",
      description:
        'Delegate a coding task to nex-code running on a remote server. Use this when the task involves server-side projects that live on a remote host. Runs nex-code --auto on the server and streams output. Server is a profile name from .nex/servers.json or "user@host".',
      parameters: {
        type: "object",
        properties: {
          server: {
            type: "string",
            description:
              'Profile name from .nex/servers.json (e.g. "my-server") or "user@host"',
          },
          task: {
            type: "string",
            description:
              "The full task description to run on the remote nex-code",
          },
          project_path: {
            type: "string",
            description:
              "Working directory on the remote server (e.g. /home/deploy/app). Defaults to home directory.",
          },
          model: {
            type: "string",
            description:
              "Model to use on remote nex-code (e.g. glm-5.3). Defaults to server default.",
          },
        },
        required: ["server", "task"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "service_manage",
      description:
        "Manage a systemd service on a remote (or local) server. Uses systemctl. Status is read-only; start/stop/restart/reload/enable/disable require confirmation. For AlmaLinux 9: runs via SSH with sudo if configured.",
      parameters: {
        type: "object",
        properties: {
          server: {
            type: "string",
            description:
              'Profile name or "user@host". Omit or use "local" for local machine.',
          },
          service: {
            type: "string",
            description:
              'Service name (e.g. "nginx", "gunicorn", "postgresql")',
          },
          action: {
            type: "string",
            enum: [
              "status",
              "start",
              "stop",
              "restart",
              "reload",
              "enable",
              "disable",
            ],
            description: "systemctl action to perform",
          },
        },
        required: ["service", "action"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "service_logs",
      description:
        "Fetch systemd service logs via journalctl. Works on AlmaLinux 9 and any systemd Linux. Read-only, no confirmation needed.",
      parameters: {
        type: "object",
        properties: {
          server: {
            type: "string",
            description:
              'Profile name or "user@host". Omit or use "local" for local machine.',
          },
          service: {
            type: "string",
            description: 'Service name (e.g. "nginx", "gunicorn")',
          },
          lines: {
            type: "number",
            description: "Number of recent log lines to fetch. Default: 50",
          },
          since: {
            type: "string",
            description:
              'Time filter, e.g. "1 hour ago", "today", "2024-01-01 12:00". Optional.',
          },
          follow: {
            type: "boolean",
            description: "Tail logs in real-time (follow mode). Default: false",
          },
        },
        required: ["service"],
      },
    },
  },
  // ─── Docker Tools ─────────────────────────────────────────────
  {
    type: "function",
    function: {
      name: "container_list",
      description:
        "List Docker containers on a server (or locally). Shows container ID, name, image, status, and ports. Read-only, no confirmation needed.",
      parameters: {
        type: "object",
        properties: {
          server: {
            type: "string",
            description:
              'Profile name or "user@host". Omit or use "local" for local machine.',
          },
          all: {
            type: "boolean",
            description:
              "Show all containers including stopped ones. Default: false (running only).",
          },
        },
        required: [],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "container_logs",
      description:
        "Fetch logs from a Docker container on a server (or locally). Read-only, no confirmation needed.",
      parameters: {
        type: "object",
        properties: {
          server: {
            type: "string",
            description:
              'Profile name or "user@host". Omit or use "local" for local machine.',
          },
          container: { type: "string", description: "Container name or ID." },
          lines: {
            type: "number",
            description: "Number of recent log lines. Default: 50.",
          },
          since: {
            type: "string",
            description:
              'Time filter, e.g. "1h", "30m", "2024-01-01T12:00:00". Optional.',
          },
        },
        required: ["container"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "container_exec",
      description:
        "Execute a command inside a running Docker container. Destructive or state-changing commands require confirmation.",
      parameters: {
        type: "object",
        properties: {
          server: {
            type: "string",
            description:
              'Profile name or "user@host". Omit or use "local" for local machine.',
          },
          container: { type: "string", description: "Container name or ID." },
          command: {
            type: "string",
            description:
              'Command to run inside the container (e.g. "cat /etc/nginx/nginx.conf").',
          },
        },
        required: ["container", "command"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "container_manage",
      description:
        'Start, stop, restart, or remove a Docker container. All actions except "inspect" require confirmation.',
      parameters: {
        type: "object",
        properties: {
          server: {
            type: "string",
            description:
              'Profile name or "user@host". Omit or use "local" for local machine.',
          },
          container: { type: "string", description: "Container name or ID." },
          action: {
            type: "string",
            enum: ["start", "stop", "restart", "remove", "inspect"],
            description: "Action to perform on the container.",
          },
        },
        required: ["container", "action"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "frontend_recon",
      description:
        "MANDATORY first step before creating or significantly modifying any frontend file (HTML template, Vue/React component, CSS). Scans the project and returns: (1) design tokens — CSS variables, Tailwind theme colors/fonts, (2) main layout/index page structure, (3) a reference component of the same type, (4) detected JS/CSS framework stack. Call this BEFORE writing any markup or styles. Never skip it for frontend tasks.",
      parameters: {
        type: "object",
        properties: {
          type: {
            type: "string",
            description:
              'Type of frontend file you are about to create. Used to find a relevant reference component. Examples: "list", "form", "detail", "dashboard", "modal", "component". Optional but improves reference quality.',
          },
        },
        required: [],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "deploy",
      description:
        'Deploy to a remote server. Supports two methods: "rsync" (sync local files) and "git" (git pull on remote). Can use a named config from .nex/deploy.json. Requires confirmation before executing.',
      parameters: {
        type: "object",
        properties: {
          config: {
            type: "string",
            description:
              'Named deploy config from .nex/deploy.json (e.g. "prod"). Overrides all other params if provided.',
          },
          method: {
            type: "string",
            enum: ["rsync", "git"],
            description:
              'Deploy method: "rsync" syncs local files (default), "git" runs git pull on the remote.',
          },
          server: {
            type: "string",
            description: 'Profile name or "user@host". Required if no config.',
          },
          remote_path: {
            type: "string",
            description:
              "Remote project directory. Required for git method; destination path for rsync.",
          },
          local_path: {
            type: "string",
            description:
              "Local directory or file to sync. Required for rsync method.",
          },
          branch: {
            type: "string",
            description:
              "Branch to pull (git method only). Defaults to current remote branch.",
          },
          deploy_script: {
            type: "string",
            description:
              'Shell command(s) to run on the remote after sync/pull (e.g. "npm ci && systemctl restart myapp"). Optional.',
          },
          health_check: {
            type: "string",
            description:
              "URL (HTTP GET) or shell command to verify the service is healthy after deploy. If it fails, the deploy is marked as failed. Optional.",
          },
          exclude: {
            type: "array",
            items: { type: "string" },
            description: "Paths to exclude from rsync. Optional.",
          },
          dry_run: {
            type: "boolean",
            description:
              "Show what would happen without executing. Default: false.",
          },
        },
        required: [],
      },
    },
  },
  // ─── Deployment Status Tool ──────────────────────────────────────
  {
    type: "function",
    function: {
      name: "deployment_status",
      description:
        "Check deployment status across all configured servers. Reads .nex/deploy.json configs and checks service health on each server. Returns a status summary table.",
      parameters: {
        type: "object",
        properties: {
          config: {
            type: "string",
            description:
              "Specific deploy config name to check (optional — checks all if omitted)",
          },
        },
        required: [],
      },
    },
  },
  // ─── Sysadmin Tool ────────────────────────────────────────────
  {
    type: "function",
    function: {
      name: "sysadmin",
      description:
        "Senior sysadmin operations on a remote (or local) Linux server. Covers: system audit, disk_usage, process_list, network_status, package management (dnf/apt), user management, firewall (firewalld/ufw/iptables), cron, SSL cert checks, log tailing, large file discovery, systemd service management, process kill, journalctl log querying. Read-only actions run without confirmation; state-changing actions require user approval.",
      parameters: {
        type: "object",
        properties: {
          server: {
            type: "string",
            description:
              'Profile name or "user@host". Omit or use "local" for local machine.',
          },
          action: {
            type: "string",
            enum: [
              "audit",
              "disk_usage",
              "process_list",
              "network_status",
              "package",
              "user_manage",
              "firewall",
              "cron",
              "ssl_check",
              "log_tail",
              "find_large",
              "service",
              "kill_process",
              "journalctl",
            ],
            description:
              "Sysadmin operation. audit=full health overview; disk_usage=df+du; process_list=top procs; network_status=open ports; package=dnf/apt (package_action: check|list|install|remove|update|upgrade); user_manage=users/keys; firewall=rules; cron=crontab; ssl_check=cert expiry+days; log_tail=tail any log; find_large=big files; service=systemd unit management; kill_process=kill by PID or name; journalctl=query system journal.",
          },
          path: {
            type: "string",
            description:
              "File or directory path. For disk_usage (default /), log_tail (required), find_large (default /).",
          },
          lines: {
            type: "number",
            description:
              "Lines to tail for log_tail or journalctl. Default: 100.",
          },
          limit: {
            type: "number",
            description:
              "Result count for process_list (default 20) or find_large (default 20).",
          },
          sort_by: {
            type: "string",
            enum: ["cpu", "mem"],
            description: "Sort order for process_list. Default: cpu.",
          },
          min_size: {
            type: "string",
            description:
              'Minimum file size for find_large. Default: "100M". Examples: "50M", "1G".',
          },
          package_action: {
            type: "string",
            enum: ["install", "remove", "update", "list", "upgrade"],
            description: "Package sub-action for action=package.",
          },
          packages: {
            type: "array",
            items: { type: "string" },
            description: "Package name(s) for install/remove/update.",
          },
          user_action: {
            type: "string",
            enum: ["list", "create", "delete", "add_ssh_key", "info"],
            description: "User sub-action for action=user_manage.",
          },
          user: {
            type: "string",
            description: "Linux username for user_manage or cron.",
          },
          groups: {
            type: "array",
            items: { type: "string" },
            description:
              'Groups to assign on user create (e.g. ["sudo", "docker"]).',
          },
          ssh_key: {
            type: "string",
            description:
              "SSH public key string to add for user_action=add_ssh_key.",
          },
          firewall_action: {
            type: "string",
            enum: ["status", "allow", "deny", "remove", "reload"],
            description: "Firewall sub-action for action=firewall.",
          },
          port: {
            type: "string",
            description:
              'Port/protocol for firewall rules, e.g. "80/tcp", "443", "8080/udp".',
          },
          cron_action: {
            type: "string",
            enum: ["list", "add", "remove"],
            description: "Cron sub-action for action=cron.",
          },
          schedule: {
            type: "string",
            description:
              'Cron schedule expression for cron add, e.g. "0 2 * * *".',
          },
          command: {
            type: "string",
            description:
              "Command for cron add, or substring to match for cron remove.",
          },
          domain: {
            type: "string",
            description:
              'Domain for ssl_check (e.g. "example.com"). Auto-detects Let\'s Encrypt cert on server; falls back to live TLS probe.',
          },
          cert_path: {
            type: "string",
            description:
              'Explicit path to cert file on server for ssl_check (e.g. "/etc/letsencrypt/live/x/cert.pem").',
          },
          service_name: {
            type: "string",
            description:
              'Systemd unit name for action=service (e.g. "nginx", "my-api", "gunicorn"). .service suffix optional.',
          },
          service_action: {
            type: "string",
            enum: [
              "status",
              "start",
              "stop",
              "restart",
              "reload",
              "enable",
              "disable",
              "list_failed",
            ],
            description:
              "Sub-action for action=service. list_failed shows all failed units.",
          },
          pid: {
            type: "number",
            description: "Process ID to kill for action=kill_process.",
          },
          process_name: {
            type: "string",
            description:
              "Process name to kill (uses pkill) for action=kill_process. Use with pid for safety.",
          },
          signal: {
            type: "string",
            enum: ["SIGTERM", "SIGKILL", "SIGHUP", "SIGINT"],
            description: "Signal for kill_process. Default: SIGTERM.",
          },
          unit: {
            type: "string",
            description:
              'Systemd unit to filter for journalctl (e.g. "nginx", "my-api"). Omit for system-wide.',
          },
          since: {
            type: "string",
            description:
              'Time filter for journalctl, e.g. "1 hour ago", "today", "2026-03-17 10:00". Default: last 200 lines.',
          },
          priority: {
            type: "string",
            enum: [
              "emerg",
              "alert",
              "crit",
              "err",
              "warning",
              "notice",
              "info",
              "debug",
            ],
            description:
              "Minimum log priority for journalctl. Default: no filter.",
          },
        },
        required: ["action"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "save_memory",
      description:
        "Save a typed memory for cross-session persistence. Use this to remember user preferences, feedback, project context, or external references.",
      parameters: {
        type: "object",
        properties: {
          type: {
            type: "string",
            enum: ["user", "feedback", "project", "reference"],
            description:
              "Memory type: user (role/prefs), feedback (approach guidance), project (ongoing work), reference (external pointers)",
          },
          name: {
            type: "string",
            description:
              "Short slug identifier for this memory (e.g. 'testing-preference', 'deploy-workflow')",
          },
          content: {
            type: "string",
            description: "Markdown content of the memory",
          },
          description: {
            type: "string",
            description:
              "One-line description for the memory index (optional, defaults to first line of content)",
          },
        },
        required: ["type", "name", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "delete_memory",
      description:
        "Delete a typed memory entry. Use this to prune outdated or incorrect memories.",
      parameters: {
        type: "object",
        properties: {
          type: {
            type: "string",
            enum: ["user", "feedback", "project", "reference"],
            description: "Memory type to delete from",
          },
          name: {
            type: "string",
            description: "Slug identifier of the memory to delete",
          },
        },
        required: ["type", "name"],
      },
    },
  },
];

// ─── Kubernetes Helper ────────────────────────────────────────
/**
 * Build a kubectl command string, optionally tunnelled over SSH.
 * @param {string} kubectlArgs - Everything after `kubectl`, e.g. "get pods -A"
 * @param {{ server?: string, context?: string }} opts
 * @returns {string} Shell command string
 */
function buildKubectlCmd(kubectlArgs, { server, context } = {}) {
  // Sanitize: only allow safe characters for server (user@host) and context names
  const safeServer = server ? server.replace(/[^a-zA-Z0-9@._-]/g, "") : null;
  const safeContext = context ? context.replace(/[^a-zA-Z0-9._/-]/g, "") : null;

  let kubectl = "kubectl";
  if (safeContext) kubectl += ` --context ${safeContext}`;
  kubectl += ` ${kubectlArgs}`;

  if (safeServer) {
    // Escape double-quotes inside the remote command
    const escaped = kubectl.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    return `ssh -o ConnectTimeout=10 -o BatchMode=yes ${safeServer} "${escaped}"`;
  }
  return kubectl;
}

// ─── Tool Implementations ─────────────────────────────────────
async function _executeToolInner(name, args, options = {}) {
  switch (name) {
    case "bash": {
      const cmd = args.command;
      const builtinInstall = getNodeBuiltinInstallAttempt(cmd);
      if (builtinInstall) {
        return `BLOCKED: ${builtinInstall} is a Node.js built-in module and must not be installed. Import it directly instead.`;
      }
      const forbidden = isForbidden(cmd);
      if (forbidden) {
        const hint = getBlockedHint(cmd);
        return `BLOCKED: Command matches forbidden pattern: ${forbidden}${hint ? `\nHINT: ${hint}` : ""}`;
      }

      // Block destructive operations on protected paths (even in --auto mode)
      const pathViolation = isBashPathForbidden(cmd);
      if (pathViolation) {
        return `BLOCKED: Destructive operation on protected path: ${pathViolation}\nHINT: Protected files (.env, credentials, venv, .ssh, etc.) cannot be deleted or moved via bash. Override with NEX_UNPROTECT=1 if intentional.`;
      }

      const needsPrompt = options.autoConfirm
        ? isCritical(cmd)
        : isDangerous(cmd);
      if (needsPrompt) {
        const icon = isCritical(cmd) ? "⛔" : "⚠";
        const ok = await confirm(`  ${icon} bash: \`${cmd}\``, {
          toolName: "bash",
        });
        if (!ok) return "CANCELLED: User declined to execute this command.";
      }

      // Resolve a safe working directory: if the current directory was deleted during the session,
      // exec() would fail with a confusing "spawn /bin/sh ENOENT" error. Fall back to $HOME.
      // process.cwd() itself throws ENOENT when the directory has been deleted, so wrap both calls.
      let safeCwd;
      try {
        safeCwd = process.cwd();
        fsSync.accessSync(safeCwd);
      } catch {
        safeCwd = require("os").homedir();
        if (!options.silent)
          console.log(
            `${C.yellow}  ⚠ Working directory no longer exists — running in ${safeCwd}${C.reset}`,
          );
      }

      // Interactive commands (vim, top, etc.) need a real TTY — spawn with stdio:inherit.
      // SSH with a remote command (e.g. ssh host "cmd") is non-interactive: capture output normally.
      const isSSHLogin =
        SSH_INTERACTIVE_RE.test(cmd.trim()) &&
        !SSH_HAS_REMOTE_CMD_RE.test(cmd.trim());

      // Background execution: long-running processes (dev servers, watchers)
      // run without timeout; output is polled via bash_output.
      if (args.run_in_background) {
        if (INTERACTIVE_CMDS.test(cmd.trim()) || isSSHLogin) {
          return `ERROR: Interactive commands cannot run in the background (they need a TTY). Run it in the foreground instead.`;
        }
        const { startShell } = require("../shell-jobs");
        const started = startShell(cmd, { cwd: safeCwd });
        if (started.error) return `ERROR: ${started.error}`;
        if (!options.silent)
          console.log(
            `${C.dim}  ▶ background shell ${started.id}: ${cmd.substring(0, 72)}${C.reset}`,
          );
        return `Started background shell ${started.id}: ${cmd}\nNo timeout applies. Read new output with bash_output(shell_id="${started.id}"); terminate with kill_shell(shell_id="${started.id}"). Continue with other work while it runs.`;
      }

      if (INTERACTIVE_CMDS.test(cmd.trim()) || isSSHLogin) {
        if (!options.silent)
          console.log(`${C.dim}  ▶ interactive: ${cmd}${C.reset}`);
        const result = spawnSync("sh", ["-c", cmd], {
          stdio: "inherit",
          cwd: safeCwd,
        });
        if (result.error) return `ERROR: ${result.error.message}`;
        return result.status === 0
          ? `(interactive command completed successfully)`
          : `(interactive command exited with code ${result.status})`;
      }

      const timeoutMs = getBashTimeoutMs(args.timeout_seconds);
      const { ToolProgress: BashProgress } = require("../spinner");
      const bProgress = options.silent
        ? null
        : new BashProgress("bash", `$ ${cmd.substring(0, 72)}`);
      if (bProgress) bProgress.start();
      try {
        const { stdout, stderr } = await exec(cmd, {
          cwd: safeCwd,
          timeout: timeoutMs,
          maxBuffer: 5 * 1024 * 1024,
        });
        if (bProgress) bProgress.stop();
        return stdout || stderr || "(no output)";
      } catch (e) {
        if (bProgress) bProgress.stop();
        const enriched = enrichBashError(formatFailedOutput(e), cmd);
        if (e.killed && e.signal === "SIGTERM") {
          return `EXIT 124\n${enriched}\nHINT: Command stopped after ${timeoutMs / 1000}s. Pass a higher timeout_seconds (max ${MAX_BASH_TIMEOUT_S}) or use run_in_background.`;
        }
        return `EXIT ${e.code || 1}\n${enriched}`;
      }
    }

    case "bash_output": {
      const { readShellOutput } = require("../shell-jobs");
      return readShellOutput(args.shell_id, { filter: args.filter });
    }

    case "kill_shell": {
      const { killShell } = require("../shell-jobs");
      return killShell(args.shell_id);
    }

    case "read_file": {
      const readProgress = new ToolProgress("read_file", "Reading file...");
      readProgress.start();
      try {
        let fp = resolvePath(args.path);
        if (!fp)
          return `ERROR: Access denied — path outside project: ${args.path}`;
        const exists = await fileExists(fp);
        if (!exists) {
          // Auto-fix: try to find the file
          const fix = await autoFixPath(args.path);
          if (fix.fixedPath) {
            fp = fix.fixedPath;
            console.log(
              `${C.dim}  ✓ auto-fixed path: ${args.path} → ${path.relative(process.cwd(), fp)}${C.reset}`,
            );
            readProgress.update({
              message: "Resolved path",
              detail: path.relative(process.cwd(), fp),
            });
          } else {
            return `ERROR: File not found: ${args.path}${fix.message ? "\n" + fix.message : ""}`;
          }
        }

        const shortPath = path.relative(process.cwd(), fp);
        readProgress.update({
          message: "Scanning",
          detail: shortPath,
        });

        // Binary file detection: check first 8KB for null bytes
        const buf = Buffer.alloc(8192);
        const fd = await fsSync.promises.open(fp, "r");
        const { bytesRead } = await fd.read(buf, 0, 8192, 0);
        await fd.close();
        for (let b = 0; b < bytesRead; b++) {
          if (buf[b] === 0)
            return `ERROR: ${fp} is a binary file (not readable as text)`;
        }

        const content = await fs.readFile(fp, "utf-8");
        if (!content && (await fs.stat(fp)).size > 0)
          return `WARNING: ${fp} is empty or unreadable`;
        const lines = content.split("\n");
        const stats = await fs.stat(fp);
        const lineCount = lines.length;

        // Hard cap: unbounded reads are limited to 350 lines to protect context window.
        // This prevents large files from flooding the context window and causing 400 errors.
        // The model must use line_start/line_end to read specific sections of large files.
        const FULL_READ_CAP = 350;
        const isFullRead = !args.line_start && !args.line_end;
        const isTruncated = isFullRead && lineCount > FULL_READ_CAP;

        const start = (args.line_start || 1) - 1;
        const end = isTruncated ? FULL_READ_CAP : args.line_end || lines.length;
        const visibleStart = start + 1;
        const visibleEnd = end;
        readProgress.update({
          count: Math.max(0, end - start),
          total: lineCount,
          detail: `${shortPath}  lines ${visibleStart}-${visibleEnd}`,
          message: isTruncated ? "Reading excerpt" : "Reading",
        });

        const rangeLabel = isTruncated
          ? `showing lines 1-${FULL_READ_CAP} of ${lineCount}`
          : args.line_start || args.line_end
            ? `lines ${start + 1}-${end} of ${lineCount}`
            : `${lineCount} lines`;
        const completeMarker = isTruncated ? "" : " [FULL FILE — complete contents below]";
        const summary = `File: ${shortPath} (${rangeLabel}, ${stats.size} bytes)${completeMarker}`;

        const numberedLines = lines
          .slice(start, end)
          .map((l, i) => `${start + i + 1}: ${l}`)
          .join("\n");

        const truncationNote = isTruncated
          ? `\n\n[🚨 FILE TRUNCATED: You are only seeing lines 1-${FULL_READ_CAP} of ${lineCount} total lines. The rest of the file is HIDDEN. You MUST use line_start and line_end to read further down (e.g. line_start=${FULL_READ_CAP + 1}), or use grep_search to find specific keywords.]`
          : !isFullRead && lineCount > end
            ? `\n\n[🚨 FILE CONTINUES: This is only lines ${start + 1} to ${end} of ${lineCount} total. The rest is HIDDEN. Use line_start=${end + 1} to read the next section, or grep_search for keywords.]`
            : "";
        return `${summary}\n${numberedLines}${truncationNote}`;
      } finally {
        readProgress.stop();
      }
    }

    case "write_file": {
      const writeProgress = new ToolProgress("write_file", "Preparing write...");
      writeProgress.start();
      try {
        await ensureCheckpoint();
        const fp = resolvePath(args.path);
        if (!fp)
          return `ERROR: Access denied — path outside project: ${args.path}`;
        const exists = await fileExists(fp);
        let oldContent = null;
        const lineCount = String(args.content || "").split("\n").length;
        writeProgress.update({
          count: lineCount,
          detail: `${path.relative(process.cwd(), fp)}  ${lineCount} lines`,
          message: exists ? "Overwriting" : "Creating",
        });

        if (!options.autoConfirm) {
          if (exists) {
            oldContent = await fs.readFile(fp, "utf-8");
            const annotations = await runDiagnostics(fp, args.content);
            showDiff(fp, oldContent, args.content, { annotations });
            const ok = await confirmFileChange("Overwrite");
            if (!ok) return "CANCELLED: User declined to overwrite file.";
          } else {
            const annotations = await runDiagnostics(fp, args.content);
            showNewFile(fp, args.content, { annotations });
            const ok = await confirmFileChange("Create");
            if (!ok) return "CANCELLED: User declined to create file.";
          }
        } else if (exists) {
          oldContent = await fs.readFile(fp, "utf-8");
        }

        const dir = path.dirname(fp);
        const dirExists = await fileExists(dir);
        if (!dirExists) await fs.mkdir(dir, { recursive: true });
        writeProgress.update({
          message: "Writing",
          detail: `${path.relative(process.cwd(), fp)}  ${lineCount} lines`,
        });
        await fs.writeFile(fp, args.content, "utf-8");
        const needsExec =
          /[/\\]\.git[/\\]hooks[/\\]/.test(fp) ||
          fp.endsWith(".sh") ||
          args.content.startsWith("#!");
        if (needsExec) {
          writeProgress.update({
            message: "Chmod",
            detail: path.relative(process.cwd(), fp),
          });
          await fs.chmod(fp, 0o755);
        }
        recordChange("write_file", fp, oldContent, args.content);
        const execNote = needsExec ? " [chmod +x applied]" : "";
        const syntaxWarn = await checkSyntaxAfterWrite(fp, args.content);
        return `Written: ${fp} (${args.content.length} chars)${execNote}${syntaxWarn}`;
      } finally {
        writeProgress.stop();
      }
    }

    case "edit_file": {
      const editProgress = new ToolProgress("edit_file", "Preparing edit...");
      editProgress.start();
      try {
        await ensureCheckpoint();
        let fp = resolvePath(args.path);
        if (!fp)
          return `ERROR: Access denied — path outside project: ${args.path}`;
        const exists = await fileExists(fp);
        if (!exists) {
        // Auto-fix: try to find the file
          const fix = await autoFixPath(args.path);
          if (fix.fixedPath) {
            fp = fix.fixedPath;
            console.log(
              `${C.dim}  ✓ auto-fixed path: ${args.path} → ${path.relative(process.cwd(), fp)}${C.reset}`,
            );
          } else {
            return `ERROR: File not found: ${args.path}${fix.message ? "\n" + fix.message : ""}`;
          }
        }
        editProgress.update({
          message: "Loading",
          detail: path.relative(process.cwd(), fp),
        });
        const content = await fs.readFile(fp, "utf-8");

        let matchText = args.old_text;
        let fuzzyMatched = false;
        let autoFixed = false;

        if (!content.includes(args.old_text)) {
          editProgress.update({
            message: "Matching target",
            detail: `${path.relative(process.cwd(), fp)}  ${String(args.old_text || "").trim().split("\n")[0].slice(0, 40)}`,
          });
          const {
            getActiveModelId,
            getActiveProviderName,
          } = require("../providers/registry");
          const editMode = getEditMode(
            getActiveModelId(),
            getActiveProviderName(),
          );

          if (editMode === "strict") {
            // Strict mode: exact match only, no fuzzy fallback
            const similar = findMostSimilar(content, args.old_text);
            if (similar) {
              return `ERROR: old_text not found in ${fp} (strict mode — exact match required)\nMost similar text (line ${similar.line}, distance ${similar.distance}):\n${similar.text}`;
            }
            return `ERROR: old_text not found in ${fp} (strict mode — exact match required)`;
          }

          // Fuzzy mode: try whitespace-normalized match → auto-fix → error
          const fuzzyResult = fuzzyFindText(content, args.old_text);
          if (fuzzyResult) {
            matchText = fuzzyResult;
            fuzzyMatched = true;
            editProgress.update({
              message: "Matched target",
              detail: `${path.relative(process.cwd(), fp)}  whitespace-normalized`,
            });
            console.log(`${C.dim}  ✓ fuzzy whitespace match applied${C.reset}`);
          } else {
            // Try auto-fix: apply close matches automatically (≤5% distance)
            const fix = autoFixEdit(content, args.old_text, args.new_text);
            if (fix) {
              if (!options.autoConfirm) {
                const annotations = await runDiagnostics(fp, fix.content);
                showDiff(fp, content, fix.content, { annotations });
                const ok = await confirmFileChange(
                  `Apply (auto-fix, line ${fix.line}, distance ${fix.distance})`,
                );
                if (!ok) return "CANCELLED: User declined to apply edit.";
              }
              await fs.writeFile(fp, fix.content, "utf-8");
              if (
                /[/\\]\.git[/\\]hooks[/\\]/.test(fp) ||
                fp.endsWith(".sh") ||
                fix.content.startsWith("#!")
              )
                await fs.chmod(fp, 0o755);
              recordChange("edit_file", fp, content, fix.content);
              const matchPreview =
                fix.matchText.length > 80
                  ? fix.matchText.substring(0, 77) + "..."
                  : fix.matchText;
              console.log(
                `${C.dim}  ✓ auto-fixed edit: line ${fix.line}, distance ${fix.distance}${C.reset}`,
              );
              const autoFixSyntaxWarn = await checkSyntaxAfterWrite(
                fp,
                fix.content,
              );
              return `Edited: ${fp} (auto-fixed, line ${fix.line}, distance ${fix.distance}, matched: "${matchPreview}")${autoFixSyntaxWarn}`;
            }
            // Provide helpful error with surrounding context so LLM can fix old_text without re-reading.
            // Include ±10 lines around the most similar match — this is often enough to correct the edit
            // directly without needing another read_file call (which may be blocked or flood context).
            const similar = findMostSimilar(content, args.old_text);
            if (similar) {
              const allFileLines = content.split("\n");
              const ctxStart = Math.max(0, similar.line - 6);
              const ctxEnd = Math.min(allFileLines.length, similar.line + 10);
              const surroundingCtx = allFileLines
                .slice(ctxStart, ctxEnd)
                .map((l, i) => `${ctxStart + i + 1}: ${l}`)
                .join("\n");
              const reReadHint = `line_start=${Math.max(1, similar.line - 5)} line_end=${Math.min(allFileLines.length, similar.line + 15)}`;
              return `ERROR: old_text not found in ${fp} (most similar at line ${similar.line}, distance ${similar.distance})\n\nActual file content around line ${similar.line} — use this to correct old_text:\n${surroundingCtx}\n\nFix: update old_text to match the exact lines above, then retry. If you need more context: read_file with ${reReadHint}`;
            }
            const firstLine = (args.old_text || "")
              .trim()
              .split("\n")[0]
              .slice(0, 60);
            const grepHint = firstLine
              ? `\nRecovery: grep -n "${firstLine.replace(/"/g, '\\"')}" <file> to find the line, then re-read that section with line_start/line_end.`
              : "\nRecovery: use grep -n to locate the text, then re-read that section with line_start/line_end.";
            return `ERROR: old_text not found in ${fp}${grepHint}`;
          }
        }

        // Ambiguity guard: split/join replaces EVERY occurrence, so a
        // non-unique old_text would silently change unintended locations.
        const occurrences = countOccurrences(content, matchText);
        if (occurrences > 1 && !args.replace_all) {
          const lineNums = matchLineNumbers(content, matchText);
          const lineList =
            lineNums.join(", ") + (occurrences > lineNums.length ? ", ..." : "");
          return `ERROR: old_text matches ${occurrences} locations in ${fp} (lines ${lineList}). The edit is ambiguous — include more surrounding lines in old_text to pinpoint ONE location, or set replace_all=true to intentionally change all ${occurrences} occurrences.`;
        }

        if (!options.autoConfirm) {
          editProgress.update({
            message: "Previewing edit",
            detail: `${path.relative(process.cwd(), fp)}  ${String(args.new_text || "").trim().split("\n")[0].slice(0, 40)}`,
          });
          const preview = content.split(matchText).join(args.new_text);
          const annotations = await runDiagnostics(fp, preview);
          showDiff(fp, content, preview, { annotations });
          const label = fuzzyMatched ? "Apply (fuzzy match)" : "Apply";
          const ok = await confirmFileChange(label);
          if (!ok) return "CANCELLED: User declined to apply edit.";
        }

        // Use split/join for literal replacement (no regex interpretation)
        const updated = content.split(matchText).join(args.new_text);
        editProgress.update({
          message: "Applying edit",
          detail: `${path.relative(process.cwd(), fp)}  ${String(args.new_text || "").trim().split("\n")[0].slice(0, 40)}`,
        });
        await fs.writeFile(fp, updated, "utf-8");
        if (
          /[/\\]\.git[/\\]hooks[/\\]/.test(fp) ||
          fp.endsWith(".sh") ||
          updated.startsWith("#!")
        ) {
          editProgress.update({
            message: "Chmod",
            detail: path.relative(process.cwd(), fp),
          });
          await fs.chmod(fp, 0o755);
        }
        recordChange("edit_file", fp, content, updated);
        const occurrenceNote =
          occurrences > 1 ? ` (replaced ${occurrences} occurrences)` : "";
        const editSyntaxWarn = await checkSyntaxAfterWrite(fp, updated);
        return fuzzyMatched
          ? `Edited: ${fp} (fuzzy match)${occurrenceNote}${editSyntaxWarn}`
          : `Edited: ${fp}${occurrenceNote}${editSyntaxWarn}`;
      } finally {
        editProgress.stop();
      }
    }

    case "list_directory": {
      let dp = resolvePath(args.path);
      if (!dp)
        return `ERROR: Access denied — path outside project: ${args.path}`;
      const exists = await fileExists(dp);
      if (!exists) {
        // Auto-fix: normalize path
        const normalized = args.path
          .replace(/\/+/g, "/")
          .replace(/^~\//, `${require("os").homedir()}/`);
        const np = resolvePath(normalized);
        const npExists = await fileExists(np);
        if (np && npExists) {
          dp = np;
        } else {
          return `ERROR: Directory not found: ${args.path}`;
        }
      }
      const depth = args.max_depth || 2;
      let pattern = null;
      if (args.pattern) {
        try {
          // Escape regex specials, convert glob * to .*
          const safe = args.pattern
            .replace(/[.+^${}()|[\]\\]/g, "\\$&")
            .replace(/\*/g, ".*");
          pattern = new RegExp(`^${safe}$`);
        } catch {
          return `ERROR: Invalid pattern: ${args.pattern}`;
        }
      }
      const result = [];

      const walk = async (dir, level, prefix) => {
        if (level > depth) return;
        let entries;
        try {
          entries = await fs.readdir(dir, { withFileTypes: true });
        } catch {
          return;
        }
        entries = entries.filter(
          (e) => !e.name.startsWith(".") && !isIgnoredProjectDir(e.name),
        );
        for (const entry of entries) {
          if (pattern && !entry.isDirectory() && !pattern.test(entry.name))
            continue;
          const marker = entry.isDirectory() ? "/" : "";
          result.push(`${prefix}${entry.name}${marker}`);
          if (entry.isDirectory())
            await walk(path.join(dir, entry.name), level + 1, prefix + "  ");
        }
      };

      await walk(dp, 1, "");
      return result.join("\n") || "(empty)";
    }

    case "search_files": {
      const dp = resolvePath(args.path);
      if (!dp)
        return `ERROR: Access denied — path outside project: ${args.path}`;
      const rgArgs = [
        "--line-number",
        "--with-filename",
        "--color",
        "never",
        "--hidden",
        ...RG_EXCLUDE_GLOB_ARGS,
      ];
      if (args.file_pattern) rgArgs.push("--glob", args.file_pattern);
      rgArgs.push(args.pattern, dp);
      try {
        const { stdout } = await execFile("rg", rgArgs, {
          cwd: process.cwd(),
          timeout: 10000,
          maxBuffer: 2 * 1024 * 1024,
        });
        const results = normalizeGrepLinePaths(
          parseGrepStdout(stdout),
          dp,
        ).slice(0, 50);
        const ranked = await rankLineResults(results, {
          query: args.pattern,
          basePath: dp,
        });
        return ranked.join("\n") || "(no matches)";
      } catch (err) {
        if (err && err.code !== "ENOENT") return "(no matches)";
        const grepArgs = ["-rn", "-H"];
        if (args.file_pattern) grepArgs.push(`--include=${args.file_pattern}`);
        grepArgs.push(...GREP_EXCLUDE_DIR_ARGS);
        grepArgs.push(args.pattern, dp);
        try {
          const { stdout } = await execFile("grep", grepArgs, {
            cwd: process.cwd(),
            timeout: 30000,
            maxBuffer: 2 * 1024 * 1024,
          });
          const results = normalizeGrepLinePaths(
            parseGrepStdout(stdout),
            dp,
          ).slice(0, 50);
          const ranked = await rankLineResults(results, {
            query: args.pattern,
            basePath: dp,
          });
          return ranked.join("\n") || "(no matches)";
        } catch {
          return "(no matches)";
        }
      }
    }

    case "glob": {
      const GLOB_LIMIT = 200;
      const currentCwd = process.cwd();
      const basePath = args.path ? resolvePath(args.path) : currentCwd;
      const pattern = args.pattern;

      const globToRegex = (g) => {
        const escaped = g
          .replace(/[.+^${}()|[\]\\]/g, "\\$&")
          .replace(/\*\*\//g, "(.*\/)?")
          .replace(/\*\*/g, ".*")
          .replace(/\*/g, "[^/]*")
          .replace(/\?/g, ".");
        return new RegExp(`^${escaped}$`);
      };

      const fullRegex = globToRegex(pattern);
      const namePattern = pattern.split("/").pop();
      const nameRegex = globToRegex(namePattern);

      const { ToolProgress: GlobProgress } = require("../spinner");
      const gProgress = new GlobProgress("glob", "Finding files...");
      gProgress.start();

      let allFiles = getFileIndex();

      // Refresh if index is invalid (empty, wrong cwd, or expired)
      if (!isIndexValid(basePath)) {
        await refreshIndex(basePath);
        allFiles = getFileIndex();
      }

      const matches = allFiles
        .filter((f) => fullRegex.test(f) || nameRegex.test(path.basename(f)))
        .map((f) => path.join(basePath, f));

      if (matches.length === 0) {
        gProgress.stop();
        return "(no matches)" + noMatchHint(args.path);
      }

      // Sort by modification time (most recent first)
      const withStats = await Promise.all(
        matches.slice(0, GLOB_LIMIT + 10).map(async (f) => {
          try {
            const stat = await fs.stat(f);
            return { path: f, mtime: stat.mtimeMs };
          } catch {
            return { path: f, mtime: 0 };
          }
        }),
      );
      const mtimeByPath = new Map(withStats.map((entry) => [entry.path, entry.mtime]));
      const definitionScores = await buildDefinitionScoreMap(pattern, basePath);
      const sortedMatches = rankPathCandidates(
        withStats.map((s) => s.path),
        {
          query: pattern,
          basePath,
          definitionScores,
          mtimeByPath,
        },
      );

      const truncated = matches.length > GLOB_LIMIT;
      const result = sortedMatches.slice(0, GLOB_LIMIT).join("\n");

      gProgress.update({ count: matches.length, detail: args.pattern });
      gProgress.stop();
      return truncated
        ? `${result}\n\n⚠ Results truncated at ${GLOB_LIMIT}. Use a more specific pattern.`
        : result;
    }

    case "grep": {
      const searchPath = args.path ? resolvePath(args.path) : process.cwd();

      // Handle staged content search
      if (args.staged) {
        const { getDiff } = require("../git");
        const stagedDiff = await getDiff(true);
        if (!stagedDiff.trim()) {
          return "(no staged changes)";
        }

        // Extract files from staged diff
        const stagedFiles = new Set();
        const diffLines = stagedDiff.split("\n");
        for (const line of diffLines) {
          if (line.startsWith("diff --git")) {
            const match = line.match(/diff --git a\/(.+) b\/(.+)/);
            if (match) {
              stagedFiles.add(match[2]);
            }
          }
        }

        // Search only staged files, excluding comments
        const grepArgs2 = [
          "-rn",
          "-E",
          "-H",
          "--exclude=*.md",
          "--exclude=*.txt",
          "--exclude=*.json",
          "--exclude=*.yaml",
          "--exclude=*.yml",
        ];
        if (args.ignore_case) grepArgs2.push("-i");
        if (args.include) grepArgs2.push(`--include=${args.include}`);
        if (args.type) grepArgs2.push(`--include=*.${args.type}`);
        if (args.context) grepArgs2.push(`-C`, String(args.context));
        else {
          if (args.before_context)
            grepArgs2.push(`-B`, String(args.before_context));
          if (args.after_context)
            grepArgs2.push(`-A`, String(args.after_context));
        }
        if (args.output_mode === "files_with_matches") grepArgs2.push("-l");
        else if (args.output_mode === "count") grepArgs2.push("-c");
        grepArgs2.push(...GREP_EXCLUDE_DIR_ARGS);

        const { ToolProgress } = require("../spinner");
        const grepProgress = new ToolProgress(
          "grep",
          "Searching staged content...",
        );
        grepProgress.start();

        let results = [];
        for (const file of stagedFiles) {
          try {
            const filePath = path.join(process.cwd(), file);
            if (await fileExists(filePath)) {
              const fileGrepArgs = [...grepArgs2];
              fileGrepArgs.push(args.pattern, filePath);
              const { stdout } = await execFile("grep", fileGrepArgs, {
                cwd: process.cwd(),
                timeout: 30000,
                maxBuffer: 2 * 1024 * 1024,
              });

              if (
                args.output_mode === "files_with_matches" ||
                args.output_mode === "count"
              ) {
                const fileResults = parseGrepStdout(stdout, args.output_mode);
                results = results.concat(fileResults);
              } else {
                results = results.concat(parseGrepStdout(stdout));
              }
            }
          } catch (e) {
            // Ignore errors for individual files
          }
        }

        results = await rankLineResults(results, {
          query: args.pattern,
          basePath: process.cwd(),
          outputMode: args.output_mode,
        });

        grepProgress.update({
          count: results.length,
          detail: `in staged files`,
        });
        grepProgress.stop();
        return results.join("\n").trim() || "(no matches in staged files)";
      }

      // Original non-staged search logic
      const grepArgs2 = ["-rn", "-E", "-H"];
      if (args.ignore_case) grepArgs2.push("-i");
      if (args.include) grepArgs2.push(`--include=${args.include}`);
      // type filter maps to --include
      if (args.type) grepArgs2.push(`--include=*.${args.type}`);
      // Context lines — cap at 20 to prevent flooding LLM context
      const MAX_CTX = 20;
      if (args.context)
        grepArgs2.push(`-C`, String(Math.min(Number(args.context), MAX_CTX)));
      else {
        if (args.before_context)
          grepArgs2.push(
            `-B`,
            String(Math.min(Number(args.before_context), MAX_CTX)),
          );
        if (args.after_context)
          grepArgs2.push(
            `-A`,
            String(Math.min(Number(args.after_context), MAX_CTX)),
          );
      }
      // Output mode
      if (args.output_mode === "files_with_matches") grepArgs2.push("-l");
      else if (args.output_mode === "count") grepArgs2.push("-c");
      grepArgs2.push(...GREP_EXCLUDE_DIR_ARGS);
      grepArgs2.push(args.pattern, searchPath);
      const { ToolProgress } = require("../spinner");
      const grepProgress = new ToolProgress("grep", "Searching...");
      grepProgress.start();
      try {
        const { stdout } = await execFile("grep", grepArgs2, {
          cwd: process.cwd(),
          timeout: 30000,
          maxBuffer: 2 * 1024 * 1024,
        });

        let results;
        if (
          args.output_mode === "files_with_matches" ||
          args.output_mode === "count"
        ) {
          results = parseGrepStdout(stdout, args.output_mode);
        } else {
          results = parseGrepStdout(stdout);
        }

        // Apply offset and head_limit
        const offset = args.offset || 0;
        const limit =
          args.head_limit ||
          (args.output_mode === "files_with_matches" ? 200 : 100);
        results = await rankLineResults(results, {
          query: args.pattern,
          basePath: searchPath,
          outputMode: args.output_mode,
        });
        results = results.slice(offset, offset + limit);

        grepProgress.update({
          count: results.length,
          detail: `in ${searchPath}`,
        });
        grepProgress.stop();
        const joined = results.join("\n").trim();
        return joined || ("(no matches)" + noMatchHint(args.path));
      } catch (e) {
        grepProgress.stop();
        if (e.code === 2) {
          // Exit code 2 = grep error (bad regex, missing dir, permission denied, etc.)
          const stderr = (e.stderr || e.message || "").toString().trim();
          if (stderr.includes("No such file or directory")) {
            return `ERROR: Directory not found: ${searchPath}`;
          }
          if (stderr.includes("Invalid") || stderr.includes("Unmatched") || stderr.includes("unterminated") || stderr.includes("unclosed") || stderr.includes("parse error") || stderr.includes("brackets") || stderr.includes("not balanced")) {
            return `ERROR: Invalid regex pattern: ${args.pattern}`;
          }
          return `ERROR: grep failed: ${stderr.slice(0, 200) || "exit code 2"}`;
        }
        return "(no matches)" + noMatchHint(args.path);
      }
    }

    case "patch_file": {
      const patchProgress = new ToolProgress("patch_file", "Preparing patches...");
      patchProgress.start();
      try {
        await ensureCheckpoint();
        let fp = resolvePath(args.path);
        if (!fp)
          return `ERROR: Access denied — path outside project: ${args.path}`;
        const exists = await fileExists(fp);
        if (!exists) {
          // Auto-fix: try to find the file
          const fix = await autoFixPath(args.path);
          if (fix.fixedPath) {
            fp = fix.fixedPath;
            console.log(
              `${C.dim}  ✓ auto-fixed path: ${args.path} → ${path.relative(process.cwd(), fp)}${C.reset}`,
            );
          } else {
            return `ERROR: File not found: ${args.path}${fix.message ? "\n" + fix.message : ""}`;
          }
        }

        const patches = args.patches;
        if (!Array.isArray(patches) || patches.length === 0)
          return "ERROR: No patches provided";
        patchProgress.update({
          count: 0,
          total: patches.length,
          detail: `${path.relative(process.cwd(), fp)}  ${patches.length} patches`,
          message: "Validating patches",
        });

        let content = await fs.readFile(fp, "utf-8");

        // Determine edit mode for current model
        const {
          getActiveModelId: getPatchModelId,
          getActiveProviderName: getPatchProviderName,
        } = require("../providers/registry");
        const patchEditMode = getEditMode(
          getPatchModelId(),
          getPatchProviderName(),
        );

        // Validate all patches first (exact → fuzzy → auto-fix → error)
        const resolvedPatches = [];
        let anyFuzzy = false;
        let anyAutoFixed = false;
        for (let i = 0; i < patches.length; i++) {
          patchProgress.update({
            count: i + 1,
            total: patches.length,
            detail: `${path.relative(process.cwd(), fp)}  patch ${i + 1}/${patches.length}`,
            message: "Matching patches",
          });
          const { old_text, new_text, replace_all } = patches[i];
          if (content.includes(old_text)) {
            resolvedPatches.push({ old_text, new_text });
          } else if (patchEditMode === "strict") {
            // Strict mode: exact match only, no fuzzy fallback
            const similar = findMostSimilar(content, old_text);
            if (similar) {
              return `ERROR: Patch ${i + 1} old_text not found in ${fp} (strict mode — exact match required)\nMost similar text (line ${similar.line}, distance ${similar.distance}):\n${similar.text}`;
            }
            return `ERROR: Patch ${i + 1} old_text not found in ${fp} (strict mode — exact match required)`;
          } else {
            const fuzzyResult = fuzzyFindText(content, old_text);
            if (fuzzyResult) {
              resolvedPatches.push({ old_text: fuzzyResult, new_text });
              anyFuzzy = true;
            } else {
              // Auto-fix: try close match (≤5% distance)
              const similar = findMostSimilar(content, old_text);
              if (similar) {
                const threshold = Math.max(3, Math.ceil(old_text.length * 0.05));
                if (similar.distance <= threshold) {
                  resolvedPatches.push({ old_text: similar.text, new_text });
                  anyAutoFixed = true;
                } else {
                  return `ERROR: Patch ${i + 1} old_text not found in ${fp}\nMost similar text (line ${similar.line}, distance ${similar.distance}):\n${similar.text}`;
                }
              } else {
                return `ERROR: Patch ${i + 1} old_text not found in ${fp}`;
              }
            }
          }

          // Ambiguity guard: every branch above either pushed a resolved
          // patch or returned. split/join replaces EVERY occurrence, so a
          // non-unique old_text would silently change unintended locations.
          const resolved = resolvedPatches[resolvedPatches.length - 1];
          const occ = countOccurrences(content, resolved.old_text);
          if (occ > 1 && !replace_all) {
            const lineNums = matchLineNumbers(content, resolved.old_text);
            const lineList =
              lineNums.join(", ") + (occ > lineNums.length ? ", ..." : "");
            return `ERROR: Patch ${i + 1} old_text matches ${occ} locations in ${fp} (lines ${lineList}). Include more surrounding lines in old_text to pinpoint ONE location, or set replace_all=true on this patch to intentionally change all ${occ} occurrences. No patches were applied (atomic).`;
          }
        }

        // Apply to a copy first (atomic — validate all patches succeed before writing)
        let preview = content;
        for (const { old_text, new_text } of resolvedPatches) {
          preview = preview.split(old_text).join(new_text);
        }
        if (!options.autoConfirm) {
          patchProgress.update({
            message: "Previewing patch set",
            count: resolvedPatches.length,
            total: patches.length,
            detail: `${path.relative(process.cwd(), fp)}  ${resolvedPatches.length} matched`,
          });
          const annotations = await runDiagnostics(fp, preview);
          showDiff(fp, content, preview, { annotations });
          const label = anyFuzzy
            ? "Apply patches (fuzzy match)"
            : "Apply patches";
          const ok = await confirmFileChange(label);
          if (!ok) return "CANCELLED: User declined to apply patches.";
        }

        // Write the fully-validated preview (atomic — no partial application)
        patchProgress.update({
          message: "Applying patches",
          count: resolvedPatches.length,
          total: patches.length,
          detail: `${path.relative(process.cwd(), fp)}  ${resolvedPatches.length} matched`,
        });
        await fs.writeFile(fp, preview, "utf-8");
        const needsExecP =
          /[/\\]\.git[/\\]hooks[/\\]/.test(fp) ||
          fp.endsWith(".sh") ||
          preview.startsWith("#!");
        if (needsExecP) {
          patchProgress.update({
            message: "Chmod",
            detail: path.relative(process.cwd(), fp),
          });
          await fs.chmod(fp, 0o755);
        }
        recordChange("patch_file", fp, content, preview);
        const suffix = anyAutoFixed
          ? " (auto-fixed)"
          : anyFuzzy
            ? " (fuzzy match)"
            : "";
        const execNoteP = needsExecP ? " [chmod +x applied]" : "";
        const patchSyntaxWarn = await checkSyntaxAfterWrite(fp, preview);
        return `Patched: ${fp} (${patches.length} replacements)${suffix}${execNoteP}${patchSyntaxWarn}`;
      } finally {
        patchProgress.stop();
      }
    }

    case "web_fetch": {
      const url = args.url;
      const maxLen = args.max_length || 10000;
      try {
        // SSRF protection: block private/internal IP ranges
        const parsedUrl = new URL(url);
        const host = parsedUrl.hostname;
        if (/^(127\.|10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.|169\.254\.|0\.|localhost$|\[::1?\]|\[fd|fc)/i.test(host)) {
          return "ERROR: Fetching private/internal addresses is not allowed.";
        }
        const resp = await axios.get(url, {
          timeout: 15000,
          maxContentLength: 1048576,
          responseType: "text",
          headers: { "User-Agent": "nex-code/0.2.0" },
        });
        const out =
          typeof resp.data === "string" ? resp.data : JSON.stringify(resp.data);
        // Strip HTML tags for cleaner output
        const text = out
          .replace(/<script[\s\S]*?<\/script>/gi, "")
          .replace(/<style[\s\S]*?<\/style>/gi, "")
          .replace(/<[^>]+>/g, " ")
          .replace(/\s+/g, " ")
          .trim();
        return text.substring(0, maxLen) || "(empty response)";
      } catch (e) {
        return `ERROR: Failed to fetch ${url}: ${e.message}`;
      }
    }

    case "web_search": {
      const maxResults = args.max_results || 5;
      // Perplexity grounded search (if API key available)
      if (process.env.PERPLEXITY_API_KEY) {
        try {
          const resp = await axios.post(
            "https://api.perplexity.ai/chat/completions",
            {
              model: "sonar",
              messages: [{ role: "user", content: args.query }],
              max_tokens: 1024,
              search_recency_filter: "month",
              return_citations: true,
            },
            {
              timeout: 20000,
              headers: {
                Authorization: `Bearer ${process.env.PERPLEXITY_API_KEY}`,
                "Content-Type": "application/json",
              },
            },
          );
          const answer = resp.data?.choices?.[0]?.message?.content || "";
          const citations = resp.data?.citations || [];
          let out = `[Perplexity grounded search]\n\n${answer}`;
          if (citations.length > 0) {
            out +=
              "\n\nSources:\n" +
              citations
                .slice(0, maxResults)
                .map((c, i) => `${i + 1}. ${c}`)
                .join("\n");
          }
          return out;
        } catch (e) {
          // Fall through to DuckDuckGo on error
          console.error(
            `${C.dim}  Perplexity search failed (${e.message}), falling back to DuckDuckGo${C.reset}`,
          );
        }
      }
      // DuckDuckGo fallback
      try {
        const resp = await axios.get("https://html.duckduckgo.com/html/", {
          params: { q: args.query },
          timeout: 10000,
          responseType: "text",
          headers: { "User-Agent": "nex-code/0.2.0" },
        });
        const out = resp.data;
        // Parse results from DuckDuckGo HTML
        const results = [];
        const regex =
          /<a[^>]*class="result__a"[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi;
        let match;
        while (
          (match = regex.exec(out)) !== null &&
          results.length < maxResults
        ) {
          const href = match[1].replace(/.*uddg=/, "").split("&")[0];
          const title = match[2].replace(/<[^>]+>/g, "").trim();
          try {
            results.push({ title, url: decodeURIComponent(href) });
          } catch {
            results.push({ title, url: href });
          }
        }
        if (results.length === 0) return "(no results)";
        return results
          .map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}`)
          .join("\n\n");
      } catch {
        return "ERROR: Web search failed";
      }
    }

    case "browser_open": {
      const { browserNavigate } = require("../browser");
      try {
        const result = await browserNavigate(args.url, {
          waitFor: args.wait_for,
        });
        const linkStr =
          result.links.length > 0
            ? "\n\nLinks:\n" +
              result.links.map((l) => `  ${l.text} → ${l.href}`).join("\n")
            : "";
        return `Title: ${result.title}\nURL: ${result.url}\n\n${result.text}${linkStr}`;
      } catch (e) {
        return `ERROR: ${e.message}`;
      }
    }

    case "browser_screenshot": {
      const { browserScreenshot } = require("../browser");
      try {
        const result = await browserScreenshot(args.url, {
          width: args.width,
          height: args.height,
          fullPage: args.full_page,
        });
        return `Screenshot saved: ${result.path}\nTitle: ${result.title}\nURL: ${result.url}\n\nTo analyze visually, paste the path into your next message: ${result.path}`;
      } catch (e) {
        return `ERROR: ${e.message}`;
      }
    }

    case "visual_review": {
      const { browserScreenshot } = require("../browser");
      try {
        const result = await browserScreenshot(args.url, {
          width: args.width || 1280,
          height: args.height || 800,
          fullPage: args.full_page || false,
        });
        const focus = args.focus || "general layout, spacing, typography, colors, and usability";
        let output =
          `VISUAL REVIEW — Screenshot captured\n` +
          `URL: ${result.url}\n` +
          `Title: ${result.title}\n` +
          `Screenshot: ${result.path}\n` +
          `Viewport: ${args.width || 1280}×${args.height || 800}${args.full_page ? " (full page)" : ""}\n\n` +
          `Focus area: ${focus}\n\n` +
          `[Screenshot image is attached for visual analysis]\n\n` +
          `Analyze the screenshot above and provide structured feedback:\n` +
          `1. Layout issues (alignment, spacing, overflow)\n` +
          `2. Visual hierarchy (typography, contrast, colors)\n` +
          `3. Consistency (margins, padding patterns)\n` +
          `4. Responsiveness concerns at this viewport\n` +
          `5. Specific issues related to: ${focus}`;

        if (args.compare_with && fsSync.existsSync(args.compare_with)) {
          output += `\n\nCOMPARISON: Previous screenshot at ${args.compare_with} — describe what changed.`;
        }

        // Return result with embedded image for vision-capable models
        return {
          text: output,
          images: [{ path: result.path, base64: result.base64, media_type: "image/png" }],
          compare_with: args.compare_with || null,
        };
      } catch (e) {
        return `ERROR: ${e.message}`;
      }
    }

    case "clipboard_image": {
      try {
        const { _grabClipboardImage } = require("../agent");
        const clip = _grabClipboardImage();
        if (!clip) {
          return "No image found in clipboard. Copy a screenshot first (Cmd+Shift+4 on macOS), then try again.";
        }
        return {
          text: `Clipboard image captured: ${clip.path}\nSize: ${Math.round(Buffer.from(clip.data, "base64").length / 1024)} KB\n\n[Clipboard image is attached for visual analysis]`,
          images: [{ path: clip.path, base64: clip.data, media_type: clip.media_type }],
        };
      } catch (e) {
        return `ERROR: ${e.message}`;
      }
    }

    case "browser_click": {
      const { browserClick } = require("../browser");
      try {
        return await browserClick(args.url, {
          selector: args.selector,
          text: args.text,
        });
      } catch (e) {
        return `ERROR: ${e.message}`;
      }
    }

    case "browser_fill": {
      const { browserFill } = require("../browser");
      try {
        return await browserFill(args.url, {
          selector: args.selector,
          value: args.value,
          submit: args.submit,
        });
      } catch (e) {
        return `ERROR: ${e.message}`;
      }
    }

    // ─── Visual Development Tools ────────────────────────────

    case "visual_diff": {
      try {
        const { pixelDiff } = require("../visual");
        const result = pixelDiff(args.before, args.after, {
          threshold: args.threshold,
        });
        const topRegions = result.regionSummary.slice(0, 5);
        const regionText = topRegions.length
          ? topRegions
              .map((r) => `  ${r.name}: ${r.changedPercent}% changed`)
              .join("\n")
          : "  No significant regional changes";

        return {
          text:
            `VISUAL DIFF — ${result.diffPercent}% of pixels changed\n` +
            `Changed: ${result.changedPixels.toLocaleString()} / ${result.totalPixels.toLocaleString()} pixels\n` +
            `Canvas: ${result.width}×${result.height}\n` +
            `Diff image: ${result.diffPath}\n\n` +
            `Regional breakdown:\n${regionText}\n\n` +
            `[Diff image attached — red/magenta pixels indicate changes]`,
          images: [
            { path: result.diffPath, base64: fsSync.readFileSync(result.diffPath).toString("base64"), media_type: "image/png" },
          ],
        };
      } catch (e) {
        return `ERROR: ${e.message}`;
      }
    }

    case "responsive_sweep": {
      try {
        const { responsiveSweep } = require("../visual");
        const results = await responsiveSweep(args.url, {
          viewports: args.viewports,
          fullPage: args.full_page,
        });

        const summary = results
          .map((r) => `  ${r.label} (${r.width}px): ${r.path}`)
          .join("\n");

        return {
          text:
            `RESPONSIVE SWEEP — ${results.length} viewports captured\n` +
            `URL: ${args.url}\n\n` +
            `Screenshots:\n${summary}\n\n` +
            `[All ${results.length} screenshots attached for breakpoint analysis]\n\n` +
            `Analyze these screenshots for:\n` +
            `1. Layout breakpoint issues (overflow, collapse, stacking)\n` +
            `2. Typography scaling (text too small on mobile, too large on desktop)\n` +
            `3. Navigation pattern changes across viewports\n` +
            `4. Image/media sizing and aspect ratio issues\n` +
            `5. Touch target sizes on mobile viewports`,
          images: results.map((r) => ({
            path: r.path,
            base64: r.base64,
            media_type: r.media_type,
          })),
        };
      } catch (e) {
        return `ERROR: ${e.message}`;
      }
    }

    case "visual_annotate": {
      try {
        const { annotateImage } = require("../visual");
        const result = annotateImage(args.image, args.annotations);
        const count = args.annotations.length;
        const types = [...new Set(args.annotations.map((a) => a.type))].join(", ");

        return {
          text:
            `ANNOTATED IMAGE — ${count} annotation(s) added (${types})\n` +
            `Source: ${args.image}\n` +
            `Output: ${result.path}\n\n` +
            `[Annotated image attached with visual markers]`,
          images: [{ path: result.path, base64: result.base64, media_type: result.media_type }],
        };
      } catch (e) {
        return `ERROR: ${e.message}`;
      }
    }

    case "visual_watch": {
      try {
        const { visualWatch } = require("../visual");
        const gen = visualWatch(args.url, args.watch, {
          maxIterations: args.max_iterations || 10,
          hmrDelay: args.hmr_delay || 1500,
        });

        // Collect first result (baseline) and then wait for one change cycle
        const baseline = await gen.next();
        if (baseline.value?.type === "error") {
          return `ERROR: ${baseline.value.message}`;
        }

        const output = [];
        output.push(
          `VISUAL WATCH — monitoring ${args.watch.length} path(s)`,
          `URL: ${args.url}`,
          `Baseline screenshot: ${baseline.value?.path}`,
          "",
          "Watching for file changes... (will capture up to " +
            (args.max_iterations || 10) +
            " iterations)",
        );

        // Wait for the first change
        const first = await gen.next();
        if (!first.done && first.value) {
          const v = first.value;
          output.push(
            "",
            `--- Iteration ${v.iteration} ---`,
            `Screenshot: ${v.path}`,
          );
          if (v.diff) {
            output.push(
              `Diff: ${v.diff.diffPercent}% changed (${v.diff.changedPixels} pixels)`,
              `Regions: ${v.diff.regions.map((r) => `${r.name}:${r.changedPercent}%`).join(", ")}`,
            );
          }

          const images = [
            { path: v.path, base64: v.base64, media_type: v.media_type },
          ];
          if (v.diff?.diffPath) {
            images.push({
              path: v.diff.diffPath,
              base64: fsSync.readFileSync(v.diff.diffPath).toString("base64"),
              media_type: "image/png",
            });
          }

          return { text: output.join("\n"), images };
        }

        return {
          text: output.join("\n") + "\n\nNo changes detected within timeout.",
          images: baseline.value?.base64
            ? [{ path: baseline.value.path, base64: baseline.value.base64, media_type: "image/png" }]
            : [],
        };
      } catch (e) {
        return `ERROR: ${e.message}`;
      }
    }

    case "design_tokens": {
      try {
        const { extractDesignTokens } = require("../visual");
        const tokens = extractDesignTokens(args.image, {
          sampleRate: args.sample_rate,
        });

        const colorTable = tokens.colors
          .slice(0, 12)
          .map(
            (c) =>
              `  ${c.hex}  ${c.rgb.padEnd(20)} ${c.frequency.toString().padStart(5)}%  ${c.category}`,
          )
          .join("\n");

        const spacingTable = tokens.spacing.length
          ? tokens.spacing
              .map((s) => `  ${s.px}px  (${s.occurrences} occurrences)`)
              .join("\n")
          : "  No clear spacing pattern detected";

        return (
          `DESIGN TOKENS — extracted from ${tokens.dimensions.width}×${tokens.dimensions.height} image\n` +
          `Source: ${tokens.imagePath}\n\n` +
          `Dominant Colors:\n${colorTable}\n\n` +
          `Detected Vertical Spacing:\n${spacingTable}\n\n` +
          `Use these values to:\n` +
          `- Compare against CSS variables / design system tokens\n` +
          `- Identify inconsistent colors or spacing\n` +
          `- Generate a color palette from the rendered output`
        );
      } catch (e) {
        return `ERROR: ${e.message}`;
      }
    }

    case "design_compare": {
      try {
        const { designCompare } = require("../visual");
        const result = await designCompare(args.url, args.reference, {
          width: args.width,
          height: args.height,
          threshold: args.threshold,
        });

        const regionText = result.regions
          .filter((r) => r.changedPercent > 0.5)
          .slice(0, 6)
          .map((r) => `  ${r.name}: ${r.changedPercent}% deviation`)
          .join("\n") || "  All regions match within tolerance";

        return {
          text:
            `DESIGN COMPARISON — ${result.diffPercent}% deviation from reference\n` +
            `Reference: ${result.referencePath}\n` +
            `Live: ${result.livePath}\n` +
            `Diff: ${result.diffPath}\n` +
            `Annotated: ${result.annotatedPath}\n\n` +
            `Pixel deviation: ${result.changedPixels.toLocaleString()} / ${result.totalPixels.toLocaleString()}\n\n` +
            `Regional breakdown:\n${regionText}\n\n` +
            `[Three images attached: live screenshot, pixel diff, annotated deviation map]`,
          images: [
            { path: result.livePath, base64: result.liveBase64, media_type: "image/png" },
            { path: result.diffPath, base64: result.diffBase64, media_type: "image/png" },
            { path: result.annotatedPath, base64: result.annotatedBase64, media_type: "image/png" },
          ],
        };
      } catch (e) {
        return `ERROR: ${e.message}`;
      }
    }

    case "ask_user": {
      const { question, options = [] } = args;
      if (_askUserFn) {
        return new Promise((resolve) => {
          _cancelAskUser = () => resolve("CANCELLED");
          _askUserFn(question, options).then((answer) => {
            _cancelAskUser = null;
            resolve(answer || "User did not answer");
          });
        });
      }
      // Fallback: plain readline prompt (non-TTY / no handler registered)
      return new Promise((resolve) => {
        const rl = require("readline").createInterface({
          input: process.stdin,
          output: process.stdout,
        });
        _cancelAskUser = () => {
          rl.close();
          resolve("CANCELLED");
        };
        const optText =
          options.length > 0
            ? `\n${options.map((o, i) => `  ${i + 1}. ${o}`).join("\n")}\n`
            : "";
        console.log(`\n${C.cyan}${C.bold}  ? ${question}${C.reset}${optText}`);
        rl.question(`${C.cyan}  > ${C.reset}`, (answer) => {
          _cancelAskUser = null;
          rl.close();
          resolve(answer.trim() || "(no response)");
        });
      });
    }

    case "git_status": {
      if (!(await isGitRepo())) return "ERROR: Not a git repository";
      const branch = (await getCurrentBranch()) || "(detached)";
      const status = await getStatus();
      if (status.length === 0)
        return `Branch: ${branch}\nClean working tree (no changes)`;
      const lines = [`Branch: ${branch}`, `Changed files (${status.length}):`];
      for (const s of status) {
        const label =
          s.status === "M"
            ? "modified"
            : s.status === "A"
              ? "added"
              : s.status === "D"
                ? "deleted"
                : s.status === "??"
                  ? "untracked"
                  : s.status;
        lines.push(`  ${label}: ${s.file}`);
      }
      return lines.join("\n");
    }

    case "git_diff": {
      if (!(await isGitRepo())) return "ERROR: Not a git repository";
      let diff;
      if (args.file) {
        const gitArgs = ["diff"];
        if (args.staged) gitArgs.push("--cached");
        gitArgs.push("--", args.file);
        try {
          diff = execFileSync("git", gitArgs, {
            cwd: process.cwd(),
            encoding: "utf-8",
            timeout: 15000,
            stdio: "pipe",
          }).trim();
        } catch {
          diff = "";
        }
      } else {
        diff = await getDiff(!!args.staged);
      }
      return diff || "(no diff)";
    }

    case "git_log": {
      if (!(await isGitRepo())) return "ERROR: Not a git repository";
      const count = Math.min(args.count || 10, 50);
      const gitLogArgs = ["log", "--oneline", `-${count}`];
      if (args.file) gitLogArgs.push("--", args.file);
      try {
        const out = execFileSync("git", gitLogArgs, {
          cwd: process.cwd(),
          encoding: "utf-8",
          timeout: 15000,
          stdio: "pipe",
        }).trim();
        return out || "(no commits)";
      } catch {
        return "(no commits)";
      }
    }

    case "task_list": {
      const {
        createTasks,
        updateTask,
        getTaskList,
        renderTaskList,
        hasActiveTasks,
      } = require("../tasks");
      const { getActiveTaskProgress } = require("../ui");
      const liveDisplay = getActiveTaskProgress();
      switch (args.action) {
        case "create": {
          if (!args.name || !args.tasks)
            return "ERROR: task_list create requires name and tasks";
          const created = createTasks(args.name, args.tasks);
          if (!liveDisplay) console.log("\n" + renderTaskList());
          return (
            `Created task list "${args.name}" with ${created.length} tasks:\n` +
            created.map((t) => `  ${t.id}: ${t.description}`).join("\n")
          );
        }
        case "update": {
          if (!args.task_id || !args.status)
            return "ERROR: task_list update requires task_id and status";
          const updated = updateTask(args.task_id, args.status, args.result);
          if (!updated) return `ERROR: Task not found: ${args.task_id}`;
          if (!liveDisplay) console.log("\n" + renderTaskList());
          return `Updated ${args.task_id}: ${args.status}${args.result ? " — " + args.result : ""}`;
        }
        case "get": {
          const list = getTaskList();
          if (list.tasks.length === 0) return "No active tasks";
          if (!liveDisplay) console.log("\n" + renderTaskList());
          return JSON.stringify(list, null, 2);
        }
        default:
          return `ERROR: Unknown task_list action: ${args.action}. Use: create, update, get`;
      }
    }

    case "spawn_agents": {
      const { executeSpawnAgents, executeSpawnAgentsBackground } = require("../sub-agent");
      if (args.agents?.some((a) => a.background)) {
        return executeSpawnAgentsBackground(args, options);
      }
      return executeSpawnAgents(args, 0, options);
    }

    case "switch_model": {
      const {
        setActiveModel,
        getActiveProviderName,
        getActiveModelId,
      } = require("../providers/registry");
      if (setActiveModel(args.model)) {
        return `Switched to ${getActiveProviderName()}:${getActiveModelId()}`;
      }
      return `ERROR: Unknown model: ${args.model}. Use /providers to see available models.`;
    }

    case "gh_run_list": {
      const limit = Math.min(args.limit || 10, 30);
      const ghArgs = [
        "run",
        "list",
        "--limit",
        String(limit),
        "--json",
        "databaseId,status,conclusion,name,headBranch,createdAt,updatedAt,event",
      ];
      if (args.workflow) ghArgs.push("--workflow", args.workflow);
      if (args.branch) ghArgs.push("--branch", args.branch);
      if (args.status) ghArgs.push("--status", args.status);
      try {
        const { stdout } = await execFile("gh", ghArgs, {
          cwd: process.cwd(),
          timeout: 30000,
        });
        const runs = JSON.parse(stdout || "[]");
        if (runs.length === 0) return "No workflow runs found.";
        const lines = runs.map((r) => {
          const status = r.conclusion || r.status || "unknown";
          const icon =
            status === "success"
              ? "✓"
              : status === "failure"
                ? "✗"
                : status === "in_progress"
                  ? "⠿"
                  : "○";
          const age = r.updatedAt
            ? new Date(r.updatedAt).toISOString().slice(0, 16).replace("T", " ")
            : "";
          return `${icon} [${r.databaseId}] ${r.name} · ${r.headBranch} · ${status} · ${age}`;
        });
        return lines.join("\n");
      } catch (e) {
        const msg = (e.stderr || e.message || "").toString();
        if (msg.includes("not found") || msg.includes("not logged"))
          return "ERROR: gh CLI not found or not authenticated. Run: gh auth login";
        return `ERROR: ${msg.split("\n")[0]}`;
      }
    }

    case "gh_run_view": {
      if (!args.run_id) return "ERROR: run_id is required";
      if (!/^\d+$/.test(String(args.run_id))) return "ERROR: run_id must be numeric";
      try {
        if (args.log) {
          const { stdout } = await execFile("gh", ["run", "view", String(args.run_id), "--log"], {
            cwd: process.cwd(),
            timeout: 60000,
            maxBuffer: 5 * 1024 * 1024,
          });
          return (
            stdout.substring(0, 8000) +
            (stdout.length > 8000 ? "\n...(truncated)" : "")
          );
        }
        const { stdout } = await execFile(
          "gh", ["run", "view", String(args.run_id), "--json", "status,conclusion,name,headBranch,createdAt,updatedAt,jobs"],
          { cwd: process.cwd(), timeout: 30000 },
        );
        const run = JSON.parse(stdout);
        const lines = [
          `Run: ${run.name} [${args.run_id}]`,
          `Branch: ${run.headBranch}  Status: ${run.conclusion || run.status}`,
          `Started: ${run.createdAt}  Finished: ${run.updatedAt || "—"}`,
          "",
          "Jobs:",
        ];
        for (const job of run.jobs || []) {
          const icon =
            job.conclusion === "success"
              ? "✓"
              : job.conclusion === "failure"
                ? "✗"
                : "○";
          lines.push(`  ${icon} ${job.name} (${job.conclusion || job.status})`);
          for (const step of job.steps || []) {
            if (step.conclusion === "failure" || step.conclusion === "skipped")
              continue;
            const sIcon =
              step.conclusion === "success"
                ? "  ✓"
                : step.conclusion === "failure"
                  ? "  ✗"
                  : "  ○";
            lines.push(`    ${sIcon} ${step.name}`);
          }
        }
        return lines.join("\n");
      } catch (e) {
        return `ERROR: ${(e.stderr || e.message || "").toString().split("\n")[0]}`;
      }
    }

    case "gh_workflow_trigger": {
      if (!args.workflow) return "ERROR: workflow is required";
      if (!/^[\w./-]+$/.test(args.workflow)) return "ERROR: invalid workflow name";
      const { confirm: confirmTrigger } = require("../safety");
      const branch = args.branch || (await getCurrentBranch()) || "main";
      if (!/^[\w./-]+$/.test(branch)) return "ERROR: invalid branch name";
      const ghArgs = ["workflow", "run", args.workflow, "--ref", branch];
      if (args.inputs) {
        for (const [k, v] of Object.entries(args.inputs)) {
          if (!/^[\w-]+$/.test(k)) return `ERROR: invalid input key: ${k}`;
          ghArgs.push("-f", `${k}=${v}`);
        }
      }
      console.log(
        `\n${C.yellow}  ⚠ Trigger workflow: ${args.workflow} on ${branch}${C.reset}`,
      );
      const ok = await confirmTrigger("  Trigger?");
      if (!ok) return "CANCELLED: User declined to trigger workflow.";
      try {
        await execFile("gh", ghArgs, { cwd: process.cwd(), timeout: 30000 });
        return `Workflow "${args.workflow}" triggered on branch "${branch}". Check status with gh_run_list.`;
      } catch (e) {
        return `ERROR: ${(e.stderr || e.message || "").toString().split("\n")[0]}`;
      }
    }

    case "k8s_pods": {
      const nsFlag = args.namespace ? `-n ${args.namespace}` : "-A";
      const labelFlag = args.label ? `-l ${args.label}` : "";
      const cmd = buildKubectlCmd(
        `get pods ${nsFlag} ${labelFlag} -o wide`.trim(),
        args,
      );
      try {
        const { stdout, stderr } = await exec(cmd, {
          timeout: 30000,
          maxBuffer: 2 * 1024 * 1024,
        });
        return (stdout || stderr || "(no pods)").trim();
      } catch (e) {
        const msg = (e.stderr || e.message || "").toString().split("\n")[0];
        if (msg.includes("command not found"))
          return "ERROR: kubectl not found. Install kubectl or provide a server with kubectl.";
        return `ERROR: ${msg}`;
      }
    }

    case "k8s_logs": {
      if (!args.pod) return "ERROR: pod is required";
      const ns = args.namespace || "default";
      const tail = args.tail || 100;
      let kubectlArgs = `logs ${args.pod} -n ${ns} --tail=${tail}`;
      if (args.since) kubectlArgs += ` --since=${args.since}`;
      if (args.container) kubectlArgs += ` -c ${args.container}`;
      const cmd = buildKubectlCmd(kubectlArgs, args);
      try {
        const { stdout, stderr } = await exec(cmd, {
          timeout: 60000,
          maxBuffer: 5 * 1024 * 1024,
        });
        const out = (stdout || stderr || "(no logs)").trim();
        return (
          out.substring(0, 20000) +
          (out.length > 20000 ? "\n...(truncated)" : "")
        );
      } catch (e) {
        const msg = (e.stderr || e.message || "").toString().split("\n")[0];
        return `ERROR: ${msg}`;
      }
    }

    case "k8s_exec": {
      if (!args.pod) return "ERROR: pod is required";
      if (!args.command) return "ERROR: command is required";
      const ns = args.namespace || "default";
      console.log(
        `\n${C.yellow}  ⚠ kubectl exec into pod: ${args.pod} (ns: ${ns})${C.reset}`,
      );
      console.log(`${C.dim}  Command: ${args.command}${C.reset}`);
      const ok = await confirm("  Execute in pod?");
      if (!ok) return "CANCELLED: User declined.";
      let kubectlArgs = `exec ${args.pod} -n ${ns}`;
      if (args.container) kubectlArgs += ` -c ${args.container}`;
      kubectlArgs += ` -- sh -c ${JSON.stringify(args.command)}`;
      const cmd = buildKubectlCmd(kubectlArgs, args);
      try {
        const { stdout, stderr } = await exec(cmd, {
          timeout: 60000,
          maxBuffer: 2 * 1024 * 1024,
        });
        return (stdout || stderr || "(no output)").trim();
      } catch (e) {
        const msg = (e.stderr || e.message || "").toString().split("\n")[0];
        return `ERROR: ${msg}`;
      }
    }

    case "k8s_apply": {
      if (!args.file) return "ERROR: file is required";
      const isDryRun = !!args.dry_run;
      if (!isDryRun) {
        const manifestPath = args.file;
        console.log(
          `\n${C.yellow}  ⚠ kubectl apply: ${manifestPath}${args.namespace ? ` (ns: ${args.namespace})` : ""}${C.reset}`,
        );
        const ok = await confirm("  Apply to cluster?");
        if (!ok) return "CANCELLED: User declined.";
      }
      let kubectlArgs = `apply -f ${args.file}`;
      if (args.namespace) kubectlArgs += ` -n ${args.namespace}`;
      if (isDryRun) kubectlArgs += " --dry-run=client";
      const cmd = buildKubectlCmd(kubectlArgs, args);
      try {
        const { stdout, stderr } = await exec(cmd, {
          timeout: 120000,
          maxBuffer: 2 * 1024 * 1024,
        });
        return (stdout || stderr || "(no output)").trim();
      } catch (e) {
        const msg = (e.stderr || e.message || "").toString();
        return `ERROR: ${msg.split("\n")[0]}`;
      }
    }

    case "k8s_rollout": {
      if (!args.action) return "ERROR: action is required";
      if (!args.deployment) return "ERROR: deployment is required";
      const ns = args.namespace || "default";
      const needsConfirm = args.action === "restart" || args.action === "undo";
      if (needsConfirm) {
        const label =
          args.action === "restart" ? "Rolling restart" : "Rollback (undo)";
        console.log(
          `\n${C.yellow}  ⚠ ${label}: deployment/${args.deployment} (ns: ${ns})${C.reset}`,
        );
        const ok = await confirm(`  ${label}?`);
        if (!ok) return "CANCELLED: User declined.";
      }
      const kubectlArgs = `rollout ${args.action} deployment/${args.deployment} -n ${ns}`;
      const cmd = buildKubectlCmd(kubectlArgs, args);
      try {
        const { stdout, stderr } = await exec(cmd, {
          timeout: 120000,
          maxBuffer: 2 * 1024 * 1024,
        });
        return (stdout || stderr || "(no output)").trim();
      } catch (e) {
        const msg = (e.stderr || e.message || "").toString().split("\n")[0];
        return `ERROR: ${msg}`;
      }
    }

    case "brain_write": {
      if (!args.name) return "ERROR: name is required";
      if (!args.content) return "ERROR: content is required";
      if (!args.mode) return "ERROR: mode is required (create, update, append)";
      const {
        writeDocument: brainWrite,
        readDocument: brainRead,
      } = require("../brain");
      const { name: docName, content: docContent, mode: docMode } = args;

      if (docMode === "create") {
        const existing = brainRead(docName);
        if (existing.content) {
          return `ERROR: Document "${docName}" already exists. Use mode "update" to overwrite.`;
        }
      }

      if (docMode === "append") {
        const existing = brainRead(docName);
        const combined = existing.content
          ? existing.content + "\n\n" + docContent
          : docContent;
        brainWrite(docName, combined);
        return `Appended to brain document: ${docName}.md`;
      }

      brainWrite(docName, docContent);
      return `${docMode === "create" ? "Created" : "Updated"} brain document: ${docName}.md`;
    }

    case "ssh_exec": {
      if (!args.server) return "ERROR: server is required";
      if (!args.command) return "ERROR: command is required";

      let profile;
      try {
        profile = resolveProfile(args.server);
      } catch (e) {
        return `ERROR: ${e.message}`;
      }

      let cmd = args.command;
      const useSudo = Boolean(args.sudo);
      const timeoutMs = (args.timeout || 30) * 1000;

      // Block secret-exposure commands on remote hosts.
      // cat/grep of .env, credentials, private keys, etc. dump secrets directly into
      // LLM tool-result context — equivalent to printing them in the chat.
      const sshForbidden = isSSHForbidden(cmd);
      if (sshForbidden) {
        // Give a specific, actionable hint based on which pattern matched
        const isSedN = /\bsed\s+-n\s+['"]?\d+,\d+p/.test(cmd);
        const hint = isSedN
          ? `BLOCKED: sed -n line-range is blocked (floods context). To read specific lines from a remote file use:\n  grep -n "pattern" /path/to/file -A 50\nor to read the whole file:\n  cat /path/to/file\nNEVER use sed -n again — it will always be blocked.`
          : `BLOCKED: Remote command matches SSH secret-exposure pattern: ${sshForbidden}\nHINT: Do not read .env, credentials, or private key files via ssh_exec — secrets would appear in tool output. Reference variable names or file paths instead.`;
        return hint;
      }

      // Cap grep context flags in ssh_exec commands — mirrors the grep tool's own 20-line cap.
      // Without this an agent can bypass the cap by using ssh_exec with grep -B100.
      cmd = cmd.replace(/(-[BAC])\s*(\d+)/g, (_, flag, n) => {
        const capped = Math.min(Number(n), 20);
        return `${flag} ${capped}`;
      });
      cmd = cmd.replace(/(--(?:before|after|context)=)(\d+)/g, (_, flag, n) => {
        return flag + Math.min(Number(n), 20);
      });

      // Require confirmation for destructive/modifying remote commands
      const isDestructive =
        /\b(rm|rmdir|mv|cp|chmod|chown|dd|mkfs|systemctl\s+(start|stop|restart|reload|enable|disable)|dnf\s+(install|remove|update|upgrade)|yum\s+(install|remove)|apt(-get)?\s+(install|remove|purge)|pip\s+install|pip3\s+install|firewall-cmd\s+--permanent|semanage|setsebool|passwd|userdel|useradd|nginx\s+-s\s+(reload|stop)|service\s+\w+\s+(start|stop|restart))\b/.test(
          cmd,
        );

      if (isDestructive) {
        const target = profile.user
          ? `${profile.user}@${profile.host}`
          : profile.host;
        console.log(
          `\n${C.yellow}  ⚠ Remote command on ${target}: ${cmd}${C.reset}`,
        );
        const ok = await confirm("  Execute on remote server?");
        if (!ok) return "CANCELLED: User declined to execute remote command.";
      }

      const { stdout, stderr, exitCode, error } = await sshExec(profile, cmd, {
        timeout: timeoutMs,
        sudo: useSudo,
      });

      const output = [stdout, stderr].filter(Boolean).join("\n").trim();
      if (exitCode !== 0) {
        // Auto-fix: detect "No such file or directory" and try remote path resolution
        const noSuchFile = /no such file or directory/i.test(output);
        if (noSuchFile) {
          // Extract the failed path from the error or the command
          const pathFromError = output.match(/['"]?([/\w._-]+\.\w+)['"]?:\s*No such file/i);
          const pathFromCmd = cmd.match(/(?:cat|head|tail|less|grep\s+\S+\s+|ls\s+|stat\s+|wc\s+|file\s+)['"]?([/\w._-]+)['"]?/);
          const failedPath = (pathFromError && pathFromError[1]) || (pathFromCmd && pathFromCmd[1]);

          if (failedPath) {
            try {
              const { remoteAutoFixPath } = require("../ssh");
              // Determine remote cwd from the failed path or use home
              const remoteCwd = failedPath.startsWith("/")
                ? failedPath.split("/").slice(0, -1).join("/").replace(/\/[^/]+$/, "") || "/"
                : "/home/" + (profile.user || "root");
              const fix = await remoteAutoFixPath(profile, remoteCwd, failedPath);
              if (fix.fixedPath) {
                // Re-run the command with the fixed path
                const fixedCmd = cmd.replace(failedPath, fix.fixedPath);
                console.log(`${C.dim}  ✓ remote auto-fix: ${failedPath} → ${fix.fixedPath}${C.reset}`);
                const retry = await sshExec(profile, fixedCmd, { timeout: timeoutMs, sudo: useSudo });
                const retryOutput = [retry.stdout, retry.stderr].filter(Boolean).join("\n").trim();
                if (retry.exitCode === 0) {
                  // Continue to output processing below with the retried output
                  return `${fix.message}\n${retryOutput}` || "(command completed, no output)";
                }
              } else if (fix.message) {
                return `EXIT ${exitCode}\n${error || output}\n\n${fix.message}`;
              }
            } catch {
              /* remote auto-fix failed, fall through to normal error */
            }
          }
        }
        return `EXIT ${exitCode}\n${error || output || "(no output)"}`;
      }
      // For grep commands with large -B or -A context: remove '--' separator lines (they
      // waste context without adding information) and enforce a tighter line cap.
      const isGrepCmd = /\bgrep\b/.test(cmd);
      let processedOutput = output;
      if (isGrepCmd) {
        // Strip grep '--' context separator lines entirely
        processedOutput = processedOutput
          .split("\n")
          .filter((line) => line !== "--")
          .join("\n");
      }

      // Cap SSH output to save context — keeps last N lines (most relevant for log commands).
      // Grep commands with -B or -A get a tighter cap because context blocks multiply quickly.
      // Previously 200/100 — reduced to 100/60 to prevent context overflow on multi-SSH tasks.
      const SSH_MAX_LINES = isGrepCmd ? 60 : 100;
      const outputLines = processedOutput.split("\n");
      if (outputLines.length > SSH_MAX_LINES) {
        const dropped = outputLines.length - SSH_MAX_LINES;
        processedOutput =
          `(${dropped} earlier lines omitted — showing last ${SSH_MAX_LINES})\n` +
          outputLines.slice(-SSH_MAX_LINES).join("\n");
      }

      // Deduplicate repeated lines — log files often have 100+ identical error lines
      // (e.g., "Cannot find module" firing every minute). These flood the LLM context
      // with zero additional information. Collapse runs of >4 identical lines.
      const SSH_DEDUP_THRESHOLD = 4;
      const dedupLines = processedOutput.split("\n");
      const deduped = [];
      let i = 0;
      while (i < dedupLines.length) {
        let j = i + 1;
        while (j < dedupLines.length && dedupLines[j] === dedupLines[i]) j++;
        const count = j - i;
        deduped.push(dedupLines[i]);
        if (count > SSH_DEDUP_THRESHOLD) {
          deduped.push(`... (${count - 1} identical lines omitted)`);
        } else {
          for (let k = 1; k < count; k++) deduped.push(dedupLines[i]);
        }
        i = j;
      }
      return deduped.join("\n") || "(command completed, no output)";
    }

    case "ssh_upload": {
      if (!args.server || !args.local_path || !args.remote_path) {
        return "ERROR: server, local_path, and remote_path are required";
      }

      let profile;
      try {
        profile = resolveProfile(args.server);
      } catch (e) {
        return `ERROR: ${e.message}`;
      }

      const target = profile.user
        ? `${profile.user}@${profile.host}`
        : profile.host;
      console.log(
        `\n${C.yellow}  ⚠ Upload: ${args.local_path} → ${target}:${args.remote_path}${C.reset}`,
      );
      const ok = await confirm("  Upload to remote server?");
      if (!ok) return "CANCELLED: User declined upload.";

      try {
        const result = await scpUpload(
          profile,
          args.local_path,
          args.remote_path,
        );
        // Invalidate remote index — filesystem changed
        try { require("../ssh").clearRemoteIndex(); } catch { /* ok */ }
        return result;
      } catch (e) {
        return `ERROR: ${e.message}`;
      }
    }

    case "ssh_download": {
      if (!args.server || !args.remote_path || !args.local_path) {
        return "ERROR: server, remote_path, and local_path are required";
      }

      let profile;
      try {
        profile = resolveProfile(args.server);
      } catch (e) {
        return `ERROR: ${e.message}`;
      }

      try {
        const result = await scpDownload(
          profile,
          args.remote_path,
          args.local_path,
        );
        return result;
      } catch (e) {
        // Auto-fix: if download fails with "not found", try remote path resolution
        if (/no such file|not found/i.test(e.message)) {
          try {
            const { remoteAutoFixPath } = require("../ssh");
            const remoteCwd = args.remote_path.split("/").slice(0, -1).join("/") || "/";
            const fix = await remoteAutoFixPath(profile, remoteCwd, args.remote_path);
            if (fix.fixedPath) {
              console.log(`${C.dim}  ✓ remote auto-fix: ${args.remote_path} → ${fix.fixedPath}${C.reset}`);
              const retryResult = await scpDownload(profile, fix.fixedPath, args.local_path);
              return `${fix.message}\n${retryResult}`;
            }
            if (fix.message) return `ERROR: ${e.message}\n\n${fix.message}`;
          } catch { /* fall through */ }
        }
        return `ERROR: ${e.message}`;
      }
    }

    case "remote_agent": {
      // Read SSH profile from servers.json
      const serversPath = require("path").join(
        process.cwd(),
        ".nex",
        "servers.json",
      );
      let profile = null;
      try {
        const servers = JSON.parse(
          require("fs").readFileSync(serversPath, "utf-8"),
        );
        profile = servers[args.server] || null;
      } catch {
        /* file not found */
      }

      // Support "user@host" format directly
      const target = profile
        ? `${profile.user || "root"}@${profile.host}`
        : args.server;
      const sshKey = profile?.key ? ["-i", profile.key] : [];
      const workDir = (args.project_path || profile?.home || "~").replace(/[^a-zA-Z0-9_/~.-]/g, "");
      const model = (args.model || "").replace(/[^a-zA-Z0-9_:.-]/g, "");

      // Write task to temp file on remote, run nex-code, stream output
      const taskB64 = Buffer.from(args.task).toString("base64");
      const remoteScript = [
        `TMPFILE=$(mktemp /tmp/nexcode-XXXXXX.txt) && chmod 600 "$TMPFILE"`,
        `echo "${taskB64}" | base64 -d > "$TMPFILE"`,
        `cd "${workDir}" 2>/dev/null || true`,
        model
          ? `nex-code --prompt-file "$TMPFILE" --auto --model "${model}" 2>&1`
          : `nex-code --prompt-file "$TMPFILE" --auto 2>&1`,
        `EXIT_CODE=$?`,
        `rm -f "$TMPFILE"`,
        `exit $EXIT_CODE`,
      ].join(" && ");

      const { spawnSync } = require("child_process");
      const result = spawnSync(
        "ssh",
        [
          ...sshKey,
          "-o",
          "StrictHostKeyChecking=yes",
          "-o",
          "ConnectTimeout=10",
          target,
          `bash -c '${remoteScript}'`,
        ],
        { encoding: "utf-8", maxBuffer: 10 * 1024 * 1024, timeout: 300000 },
      );

      if (result.error)
        return `ERROR: SSH connection failed: ${result.error.message}`;
      const output = (result.stdout || "") + (result.stderr || "");
      if (result.status !== 0)
        return `Remote nex-code exited with code ${result.status}.\n${output.slice(-2000)}`;
      return output.slice(-5000) || "Remote nex-code completed (no output)";
    }

    case "service_manage": {
      if (!args.service) return "ERROR: service is required";
      if (!args.action) return "ERROR: action is required";
      const serviceValidation = validateSystemdUnit(args.service);
      if (serviceValidation) return serviceValidation;

      const validActions = [
        "status",
        "start",
        "stop",
        "restart",
        "reload",
        "enable",
        "disable",
      ];
      if (!validActions.includes(args.action)) {
        return `ERROR: invalid action "${args.action}". Valid: ${validActions.join(", ")}`;
      }

      const isLocal =
        !args.server || args.server === "local" || args.server === "localhost";
      const isReadOnly = args.action === "status";

      let profile = null;
      if (!isLocal) {
        try {
          profile = resolveProfile(args.server);
        } catch (e) {
          return `ERROR: ${e.message}`;
        }
      }

      // Confirmation for non-status actions
      if (!isReadOnly) {
        const location = isLocal
          ? "local machine"
          : profile.user
            ? `${profile.user}@${profile.host}`
            : profile.host;
        console.log(
          `\n${C.yellow}  ⚠ Service: systemctl ${args.action} ${args.service} on ${location}${C.reset}`,
        );
        const ok = await confirm("  Execute?");
        if (!ok) return "CANCELLED: User declined service action.";
      }

      const serviceUnit = args.service.includes(".")
        ? args.service
        : `${args.service}.service`;
      const cmd = `systemctl ${args.action} ${shellQuote(serviceUnit)}`;

      if (isLocal) {
        // Local execution
        const needsSudo = args.action !== "status";
        const localCmd = needsSudo ? `sudo ${cmd}` : cmd;
        try {
          const { stdout, stderr } = await exec(localCmd, { timeout: 15000 });
          return (
            stdout ||
            stderr ||
            `systemctl ${args.action} ${args.service}: OK`
          ).trim();
        } catch (e) {
          const errMsg = (e.stderr || e.message || "").toString().trim();
          if (/not found|loaded.*not-found/i.test(errMsg)) {
            return `ERROR: Service "${args.service}" not found. Check: systemctl list-units --type=service`;
          }
          return `EXIT ${e.code || 1}\n${errMsg}`;
        }
      } else {
        const { stdout, stderr, exitCode, error } = await sshExec(
          profile,
          cmd,
          { timeout: 15000, sudo: true },
        );
        const output = [stdout, stderr].filter(Boolean).join("\n").trim();
        if (exitCode !== 0) {
          if (/not found|loaded.*not-found/i.test(output)) {
            return `ERROR: Service "${args.service}" not found on ${profile.host}. Check: ssh_exec to run "systemctl list-units --type=service"`;
          }
          return `EXIT ${exitCode}\n${error || output || "(no output)"}`;
        }
        return output || `systemctl ${args.action} ${args.service}: OK`;
      }
    }

    case "service_logs": {
      if (!args.service) return "ERROR: service is required";
      const serviceValidation = validateSystemdUnit(args.service);
      if (serviceValidation) return serviceValidation;

      const isLocal =
        !args.server || args.server === "local" || args.server === "localhost";
      const lines = args.lines || 50;
      const serviceUnit = args.service.includes(".")
        ? args.service
        : `${args.service}.service`;
      const sinceFlag = args.since ? `--since ${shellQuote(args.since)}` : "";
      const followFlag = args.follow ? "-f" : "";
      const cmd =
        `journalctl -u ${shellQuote(serviceUnit)} -n ${lines} ${sinceFlag} ${followFlag} --no-pager`
          .trim()
          .replace(/\s+/g, " ");

      if (isLocal) {
        try {
          const { stdout, stderr } = await exec(cmd, { timeout: 15000 });
          return (stdout || stderr || "(no log output)").trim();
        } catch (e) {
          return `EXIT ${e.code || 1}\n${(e.stderr || e.message || "").toString().trim()}`;
        }
      }

      let profile;
      try {
        profile = resolveProfile(args.server);
      } catch (e) {
        return `ERROR: ${e.message}`;
      }

      const { stdout, stderr, exitCode, error } = await sshExec(profile, cmd, {
        timeout: 20000,
      });
      const output = [stdout, stderr].filter(Boolean).join("\n").trim();
      if (exitCode !== 0)
        return `EXIT ${exitCode}\n${error || output || "(no output)"}`;
      return output || "(no log output)";
    }

    // ─── Docker Tools ─────────────────────────────────────────

    case "container_list": {
      const isLocal =
        !args.server || args.server === "local" || args.server === "localhost";
      const allFlag = args.all ? "-a" : "";
      const cmd =
        `docker ps ${allFlag} --format "table {{.ID}}\\t{{.Names}}\\t{{.Image}}\\t{{.Status}}\\t{{.Ports}}"`
          .trim()
          .replace(/\s+/g, " ");

      if (isLocal) {
        try {
          const { stdout, stderr } = await exec(cmd, { timeout: 10000 });
          return (stdout || stderr || "(no containers)").trim();
        } catch (e) {
          return `EXIT ${e.code || 1}\n${(e.stderr || e.message || "").toString().trim()}`;
        }
      }

      let profile;
      try {
        profile = resolveProfile(args.server);
      } catch (e) {
        return `ERROR: ${e.message}`;
      }
      const { stdout, stderr, exitCode, error } = await sshExec(profile, cmd, {
        timeout: 15000,
      });
      const out = [stdout, stderr].filter(Boolean).join("\n").trim();
      if (exitCode !== 0) return `EXIT ${exitCode}\n${error || out}`;
      return out || "(no containers)";
    }

    case "container_logs": {
      if (!args.container) return "ERROR: container is required";
      const isLocal =
        !args.server || args.server === "local" || args.server === "localhost";
      const lines = args.lines || 50;
      const sinceFlag = args.since ? `--since "${args.since}"` : "";
      const cmd =
        `docker logs --tail ${lines} ${sinceFlag} ${args.container} 2>&1`
          .trim()
          .replace(/\s+/g, " ");

      if (isLocal) {
        try {
          const { stdout, stderr } = await exec(cmd, { timeout: 15000 });
          return (stdout || stderr || "(no log output)").trim();
        } catch (e) {
          return `EXIT ${e.code || 1}\n${(e.stderr || e.message || "").toString().trim()}`;
        }
      }

      let profile;
      try {
        profile = resolveProfile(args.server);
      } catch (e) {
        return `ERROR: ${e.message}`;
      }
      const { stdout, stderr, exitCode, error } = await sshExec(profile, cmd, {
        timeout: 20000,
      });
      const out = [stdout, stderr].filter(Boolean).join("\n").trim();
      if (exitCode !== 0) return `EXIT ${exitCode}\n${error || out}`;
      return out || "(no log output)";
    }

    case "container_exec": {
      if (!args.container) return "ERROR: container is required";
      if (!args.command) return "ERROR: command is required";
      const isLocal =
        !args.server || args.server === "local" || args.server === "localhost";

      // Confirm non-trivial / state-changing commands
      const DOCKER_SAFE_RE =
        /^(cat|ls|echo|env|printenv|df|du|ps|id|whoami|uname|hostname|date|pwd|which|find\s|head\s|tail\s|grep\s|curl\s+-[A-Za-z]*G|curl\s+https?:\/\/[^\s]+$)/;
      const needsConfirm =
        !options.autoConfirm && !DOCKER_SAFE_RE.test(args.command.trim());
      if (needsConfirm) {
        const where = isLocal ? "local" : args.server;
        console.log(
          `\n${C.yellow}  ⚠ docker exec in ${args.container} on ${where}: ${args.command}${C.reset}`,
        );
        const ok = await confirm("  Execute?");
        if (!ok) return "CANCELLED: User declined.";
      }

      const safeContainer = (args.container || "").replace(
        /[^a-zA-Z0-9._\/-]/g,
        "",
      );
      if (!safeContainer) return "ERROR: Invalid container name";
      const cmd = `docker exec ${safeContainer} sh -c ${JSON.stringify(args.command)}`;

      if (isLocal) {
        try {
          const { stdout, stderr } = await exec(cmd, { timeout: 30000 });
          return (stdout || stderr || "(no output)").trim();
        } catch (e) {
          return `EXIT ${e.code || 1}\n${(e.stderr || e.message || "").toString().trim()}`;
        }
      }

      let profile;
      try {
        profile = resolveProfile(args.server);
      } catch (e) {
        return `ERROR: ${e.message}`;
      }
      const { stdout, stderr, exitCode, error } = await sshExec(profile, cmd, {
        timeout: 35000,
      });
      const out = [stdout, stderr].filter(Boolean).join("\n").trim();
      if (exitCode !== 0) return `EXIT ${exitCode}\n${error || out}`;
      return out || "(no output)";
    }

    case "container_manage": {
      if (!args.container) return "ERROR: container is required";
      if (!args.action) return "ERROR: action is required";
      const VALID_ACTIONS = ["start", "stop", "restart", "remove", "inspect"];
      if (!VALID_ACTIONS.includes(args.action))
        return `ERROR: invalid action "${args.action}". Valid: ${VALID_ACTIONS.join(", ")}`;

      const isLocal =
        !args.server || args.server === "local" || args.server === "localhost";
      const isReadOnly = args.action === "inspect";

      if (!isReadOnly && !options.autoConfirm) {
        const where = isLocal ? "local" : args.server;
        console.log(
          `\n${C.yellow}  ⚠ docker ${args.action} ${args.container} on ${where}${C.reset}`,
        );
        const ok = await confirm("  Execute?");
        if (!ok) return "CANCELLED: User declined.";
      }

      const dockerAction = args.action === "remove" ? "rm" : args.action;
      const cmd =
        args.action === "inspect"
          ? `docker inspect ${args.container}`
          : `docker ${dockerAction} ${args.container}`;

      if (isLocal) {
        try {
          const { stdout, stderr } = await exec(cmd, { timeout: 30000 });
          return (
            stdout ||
            stderr ||
            `docker ${args.action} ${args.container}: OK`
          ).trim();
        } catch (e) {
          return `EXIT ${e.code || 1}\n${(e.stderr || e.message || "").toString().trim()}`;
        }
      }

      let profile;
      try {
        profile = resolveProfile(args.server);
      } catch (e) {
        return `ERROR: ${e.message}`;
      }
      const { stdout, stderr, exitCode, error } = await sshExec(profile, cmd, {
        timeout: 35000,
      });
      const out = [stdout, stderr].filter(Boolean).join("\n").trim();
      if (exitCode !== 0) return `EXIT ${exitCode}\n${error || out}`;
      return out || `docker ${args.action} ${args.container}: OK`;
    }

    // ─── Deploy Tool ──────────────────────────────────────────

    case "deploy": {
      // Resolve named config from .nex/deploy.json if provided
      if (args.config) {
        try {
          const cfg = resolveDeployConfig(args.config);
          // Merge: explicit args override config values (except config itself)
          args = { ...cfg, ...args };
          delete args.config;
          delete args._name;
        } catch (e) {
          return `ERROR: ${e.message}`;
        }
      }

      if (!args.server)
        return 'ERROR: server is required (or use config: "<name>")';
      if (!args.remote_path) return "ERROR: remote_path is required";

      const method = args.method || "rsync";
      if (method === "rsync" && !args.local_path)
        return "ERROR: local_path is required for rsync method";

      let profile;
      try {
        profile = resolveProfile(args.server);
      } catch (e) {
        return `ERROR: ${e.message}`;
      }

      const target = profile.user
        ? `${profile.user}@${profile.host}`
        : profile.host;

      // ── Confirmation ──────────────────────────────────────────
      if (!args.dry_run && !options.autoConfirm) {
        if (method === "git") {
          const branchLabel = args.branch ? ` (branch: ${args.branch})` : "";
          console.log(
            `\n${C.yellow}  ⚠ Deploy [git pull]: ${target}:${args.remote_path}${branchLabel}${C.reset}`,
          );
        } else {
          const localPath = args.local_path.endsWith("/")
            ? args.local_path
            : `${args.local_path}/`;
          console.log(
            `\n${C.yellow}  ⚠ Deploy [rsync]: ${localPath} → ${target}:${args.remote_path}${C.reset}`,
          );
        }
        if (args.deploy_script)
          console.log(`${C.yellow}  Then run: ${args.deploy_script}${C.reset}`);
        if (args.health_check)
          console.log(
            `${C.yellow}  Health check: ${args.health_check}${C.reset}`,
          );
        const ok = await confirm("  Proceed with deployment?");
        if (!ok) return "CANCELLED: User declined.";
      }

      let syncOutput = "";

      // ── Sync step ─────────────────────────────────────────────
      if (method === "git") {
        const safeBranch = (args.branch || "").replace(
          /[^a-zA-Z0-9._\/-]/g,
          "",
        );
        if (args.branch && safeBranch !== args.branch)
          return `ERROR: Invalid branch name: ${args.branch}`;
        const safeRemotePath = (args.remote_path || "").replace(/'/g, "'\\''");
        const pullCmd = safeBranch
          ? `cd '${safeRemotePath}' && git fetch origin && git checkout '${safeBranch}' && git pull origin '${safeBranch}'`
          : `cd '${safeRemotePath}' && git pull`;
        if (args.dry_run) {
          return `DRY RUN [git]: would run on ${target}:\n  ${pullCmd}${args.deploy_script ? `\n  ${args.deploy_script}` : ""}`;
        }
        const { stdout, stderr, exitCode, error } = await sshExec(
          profile,
          pullCmd,
          { timeout: 120000 },
        );
        syncOutput = [stdout, stderr].filter(Boolean).join("\n").trim();
        if (exitCode !== 0) {
          return `ERROR (git pull, exit ${exitCode}):\n${error || syncOutput}`;
        }
      } else {
        const sshFlags = profile.key
          ? `-e "ssh -i ${profile.key.replace(/^~/, require("os").homedir())}${profile.port && Number(profile.port) !== 22 ? ` -p ${profile.port}` : ""}"`
          : profile.port && Number(profile.port) !== 22
            ? `-e "ssh -p ${profile.port}"`
            : "";
        const excludeFlags = (args.exclude || [])
          .map((e) => `--exclude="${e}"`)
          .join(" ");
        const dryRunFlag = args.dry_run ? "--dry-run" : "";
        const localPath = args.local_path.endsWith("/")
          ? args.local_path
          : `${args.local_path}/`;
        const rsyncCmd =
          `rsync -avz --delete ${dryRunFlag} ${excludeFlags} ${sshFlags} ${localPath} ${target}:${args.remote_path}`
            .trim()
            .replace(/\s+/g, " ");
        try {
          const { stdout, stderr } = await exec(rsyncCmd, { timeout: 120000 });
          syncOutput = (stdout || stderr || "").trim();
        } catch (e) {
          return `ERROR (rsync): ${(e.stderr || e.message || "").toString().trim()}`;
        }
        if (args.dry_run)
          return `DRY RUN [rsync]:\n${syncOutput || "(nothing to sync)"}`;
      }

      // ── Post-deploy script ────────────────────────────────────
      let scriptOutput = "";
      if (args.deploy_script) {
        const { stdout, stderr, exitCode, error } = await sshExec(
          profile,
          args.deploy_script,
          { timeout: 120000 },
        );
        const out = [stdout, stderr].filter(Boolean).join("\n").trim();
        if (exitCode !== 0) {
          return `${method === "git" ? "git pull" : "rsync"} OK\n\nERROR (deploy_script, exit ${exitCode}):\n${error || out}`;
        }
        scriptOutput = `\n\nDeploy script output:\n${out || "(no output)"}`;
      }

      // ── Health check ──────────────────────────────────────────
      let healthOutput = "";
      if (args.health_check) {
        const hc = args.health_check.trim();
        const isUrl = /^https?:\/\//.test(hc);
        if (isUrl) {
          try {
            const fetch = require("node-fetch");
            const res = await Promise.race([
              fetch(hc),
              new Promise((_, rej) =>
                setTimeout(() => rej(new Error("timeout")), 15000),
              ),
            ]);
            if (res.ok) {
              healthOutput = `\n\nHealth check: ✓ ${hc} → ${res.status}`;
            } else {
              healthOutput = `\n\nHealth check FAILED: ${hc} → HTTP ${res.status}`;
              return (
                (method === "git" ? `git pull OK` : `rsync OK`) +
                syncOutput +
                scriptOutput +
                healthOutput
              );
            }
          } catch (e) {
            healthOutput = `\n\nHealth check FAILED: ${hc} → ${e.message}`;
            return (
              (method === "git" ? `git pull OK` : `rsync OK`) +
              syncOutput +
              scriptOutput +
              healthOutput
            );
          }
        } else {
          // Treat as remote shell command
          const { stdout, stderr, exitCode } = await sshExec(profile, hc, {
            timeout: 15000,
          });
          const out = [stdout, stderr].filter(Boolean).join("\n").trim();
          if (exitCode !== 0) {
            healthOutput = `\n\nHealth check FAILED (exit ${exitCode}): ${out}`;
            return (
              (method === "git" ? `git pull OK` : `rsync OK`) +
              syncOutput +
              scriptOutput +
              healthOutput
            );
          }
          healthOutput = `\n\nHealth check: ✓ ${out || "(exit 0)"}`;
        }
      }

      const methodLabel =
        method === "git"
          ? `${target}:${args.remote_path}`
          : `${args.local_path} → ${target}:${args.remote_path}`;
      return `Deployed [${method}] ${methodLabel}\n${syncOutput}${scriptOutput}${healthOutput}`.trim();
    }

    case "deployment_status": {
      const configs = loadDeployConfigs();
      const names = args.config ? [args.config] : Object.keys(configs);

      if (names.length === 0)
        return "No deploy configs found. Create .nex/deploy.json to configure deployments.";

      const results = [];
      for (const name of names) {
        const cfg = configs[name];
        if (!cfg) {
          results.push(`${name}: NOT FOUND`);
          continue;
        }

        try {
          const profile = resolveProfile(cfg.server || name);
          // Check if server is reachable
          const pingResult = await sshExec(profile, "echo OK", {
            timeout: 10000,
          });
          const reachable = pingResult.stdout.trim() === "OK";

          let serviceStatus = "unknown";
          if (reachable && cfg.deploy_script) {
            // Extract service name from deploy_script if it's a systemctl command
            const svcMatch = cfg.deploy_script.match(/systemctl\s+\w+\s+(\S+)/);
            if (svcMatch) {
              try {
                const svcResult = await sshExec(
                  profile,
                  `systemctl is-active ${svcMatch[1]}`,
                  { timeout: 10000 },
                );
                serviceStatus = svcResult.stdout.trim();
              } catch {
                serviceStatus = "inactive";
              }
            }
          }

          let healthStatus = "N/A";
          if (cfg.health_check) {
            const hc = cfg.health_check.trim();
            if (/^https?:\/\//.test(hc)) {
              try {
                const fetch = require("node-fetch");
                const res = await Promise.race([
                  fetch(hc),
                  new Promise((_, rej) =>
                    setTimeout(() => rej(new Error("timeout")), 10000),
                  ),
                ]);
                healthStatus = res.ok ? "healthy" : `HTTP ${res.status}`;
              } catch (e) {
                healthStatus = `unhealthy: ${e.message.substring(0, 50)}`;
              }
            } else {
              // Treat as remote shell command
              try {
                const hcResult = await sshExec(profile, hc, { timeout: 10000 });
                healthStatus =
                  hcResult.exitCode === 0 ? "healthy" : "unhealthy";
              } catch {
                healthStatus = "unhealthy";
              }
            }
          }

          results.push(
            `${name}: server=${reachable ? "reachable" : "unreachable"} service=${serviceStatus} health=${healthStatus}`,
          );
        } catch (e) {
          results.push(`${name}: ERROR — ${e.message}`);
        }
      }

      return `Deployment Status:\n${results.join("\n")}`;
    }

    case "frontend_recon": {
      const cwd = process.cwd();
      const targetType = (args.type || "").toLowerCase();
      const sections = [];

      // Helper: read first N lines of a file, return null on error
      const tryRead = async (fp, maxLines = 120) => {
        try {
          const abs = path.isAbsolute(fp) ? fp : path.join(cwd, fp);
          const content = await fs.readFile(abs, "utf8");
          const lines = content.split("\n");
          const preview = lines.slice(0, maxLines).join("\n");
          return lines.length > maxLines
            ? preview +
                `\n... (${lines.length - maxLines} more lines — use read_file for full content)`
            : preview;
        } catch {
          return null;
        }
      };

      // Helper: find files by name pattern, skip noisy dirs
      // Each dir needs its own -not -path clause; alternation (|) is not valid in find glob patterns.
      const SKIP_DIRS = [
        "node_modules",
        ".git",
        "dist",
        "build",
        "vendor",
        ".next",
        "__pycache__",
        "venv",
        ".venv",
      ];
      const skipFlags = SKIP_DIRS.map((d) => `-not -path "*/${d}/*"`).join(" ");
      const findByName = async (name) => {
        try {
          const { stdout } = await exec(
            `find "${cwd}" -type f -name "${name}" ${skipFlags} 2>/dev/null | head -10`,
            { timeout: 8000 },
          );
          return stdout.trim().split("\n").filter(Boolean);
        } catch {
          return [];
        }
      };

      // Helper: grep for pattern across file type
      const grepForPattern = async (pattern, include) => {
        try {
          const { stdout } = await exec(
            `grep -rl "${pattern}" "${cwd}" --include="${include}" --exclude-dir=node_modules --exclude-dir=.git --exclude-dir=dist --exclude-dir=build 2>/dev/null | head -5`,
            { timeout: 8000 },
          );
          return stdout.trim().split("\n").filter(Boolean);
        } catch {
          return [];
        }
      };

      // ── STEP 1: Design Tokens ──────────────────────────────────
      sections.push("## STEP 1: Design Tokens\n");

      // Tailwind config
      const tailwindFiles = [
        ...(await findByName("tailwind.config.js")),
        ...(await findByName("tailwind.config.ts")),
        ...(await findByName("tailwind.config.mjs")),
      ];
      if (tailwindFiles.length > 0) {
        const content = await tryRead(tailwindFiles[0], 80);
        if (content)
          sections.push(
            `### Tailwind config (${path.relative(cwd, tailwindFiles[0])})\n\`\`\`js\n${content}\n\`\`\``,
          );
      } else {
        sections.push("(no tailwind.config found)");
      }

      // CSS custom properties (:root)
      const cssCandidates = [
        "variables.css",
        "_variables.scss",
        "tokens.css",
        "base.css",
        "global.css",
        "main.css",
        "index.css",
        "app.css",
        "style.css",
        "styles.css",
      ];
      let foundCssVars = false;
      for (const name of cssCandidates) {
        const files = await findByName(name);
        for (const fp of files) {
          const content = await tryRead(fp, 100);
          if (content && content.includes(":root")) {
            sections.push(
              `### CSS Variables (${path.relative(cwd, fp)})\n\`\`\`css\n${content}\n\`\`\``,
            );
            foundCssVars = true;
            break;
          }
        }
        if (foundCssVars) break;
      }
      if (!foundCssVars) {
        const rootFiles = await grepForPattern(":root", "*.css");
        if (rootFiles.length > 0) {
          const content = await tryRead(rootFiles[0], 100);
          if (content)
            sections.push(
              `### CSS Variables (${path.relative(cwd, rootFiles[0])})\n\`\`\`css\n${content}\n\`\`\``,
            );
          foundCssVars = true;
        }
      }
      if (!foundCssVars)
        sections.push("(no CSS custom properties / :root found)");

      // ── STEP 2: Main Layout / Index Page ──────────────────────
      sections.push("\n## STEP 2: Main Layout / Index Page\n");

      const indexCandidates = [
        "base.html",
        "_base.html",
        "layout.html",
        "base.jinja",
        "App.vue",
        "App.jsx",
        "App.tsx",
        "_app.jsx",
        "_app.tsx",
        "_app.js",
        "layout.vue",
        "index.html",
      ];
      let foundIndex = false;
      for (const name of indexCandidates) {
        const files = await findByName(name);
        if (files.length > 0) {
          const content = await tryRead(files[0], 150);
          if (content) {
            sections.push(
              `### Main layout: ${path.relative(cwd, files[0])}\n\`\`\`html\n${content}\n\`\`\``,
            );
            foundIndex = true;
            break;
          }
        }
      }
      if (!foundIndex)
        sections.push(
          "(no main layout/index file found — try read_file on your root template manually)",
        );

      // ── STEP 3: Reference Component ────────────────────────────
      sections.push("\n## STEP 3: Reference Component (same type)\n");

      let refFiles = [];
      // Try to find files matching the type hint
      if (targetType) {
        for (const ext of ["*.html", "*.vue", "*.jsx", "*.tsx"]) {
          refFiles = await grepForPattern(targetType, ext);
          if (refFiles.length > 0) break;
        }
      }
      // Fallback: find recently modified frontend files, excluding layout/base files
      if (refFiles.length === 0) {
        try {
          const { stdout } = await exec(
            `find "${cwd}" -type f \\( -name "*.html" -o -name "*.vue" -o -name "*.jsx" -o -name "*.tsx" \\) ` +
              `-not -path "*/node_modules/*" -not -path "*/.git/*" -not -path "*/dist/*" -not -path "*/build/*" ` +
              `-not -name "base.html" -not -name "_base.html" -not -name "layout.html" -not -name "App.vue" -not -name "App.jsx" ` +
              `2>/dev/null | head -20`,
            { timeout: 8000 },
          );
          refFiles = stdout.trim().split("\n").filter(Boolean);
        } catch {
          refFiles = [];
        }
      }

      if (refFiles.length > 0) {
        const fp = refFiles[0];
        const content = await tryRead(fp, 150);
        if (content)
          sections.push(
            `### Reference: ${path.relative(cwd, fp)}\n\`\`\`html\n${content}\n\`\`\``,
          );
        else sections.push("(reference file found but could not be read)");
      } else {
        sections.push(
          "(no reference component found — check manually with glob or list_directory)",
        );
      }

      // ── STEP 4: Framework Stack Detection ─────────────────────
      sections.push("\n## STEP 4: Framework Stack\n");

      const stackParts = [];

      // package.json
      const pkgContent = await tryRead(path.join(cwd, "package.json"), 999);
      if (pkgContent) {
        if (pkgContent.includes('"react"') || pkgContent.includes("'react'"))
          stackParts.push("React");
        if (pkgContent.includes('"vue"') || pkgContent.includes("'vue'")) {
          const vueVer = pkgContent.match(/"vue":\s*"[\^~]?(\d+)/);
          stackParts.push(vueVer ? `Vue.js v${vueVer[1]}` : "Vue.js");
        }
        const alpineVer = pkgContent.match(/"alpinejs":\s*"[\^~]?(\d+)/);
        if (alpineVer)
          stackParts.push(
            `Alpine.js v${alpineVer[1]} (⚠ v2 vs v3 API differs!)`,
          );
        if (pkgContent.includes('"htmx') || pkgContent.includes("'htmx"))
          stackParts.push("HTMX");
        if (pkgContent.includes('"tailwindcss"'))
          stackParts.push("Tailwind CSS");
        if (pkgContent.includes('"bootstrap"')) stackParts.push("Bootstrap");
      }

      // Django / Python detection (manage.py or requirements.txt)
      const hasDjango =
        (await fileExists(path.join(cwd, "manage.py"))) ||
        (
          (await tryRead(path.join(cwd, "requirements.txt"), 50)) || ""
        ).includes("Django");
      if (hasDjango) stackParts.push("Django (server-rendered templates)");

      // Alpine.js / HTMX via CDN (not in package.json)
      if (!stackParts.some((s) => s.includes("Alpine"))) {
        const alpineCdn = await grepForPattern("alpinejs", "*.html");
        if (alpineCdn.length > 0) {
          // Try to detect version from CDN URL
          const sampleContent = (await tryRead(alpineCdn[0], 30)) || "";
          const v = sampleContent.match(/alpinejs[@/]v?(\d)/);
          stackParts.push(
            v
              ? `Alpine.js v${v[1]} (via CDN — ⚠ v2 vs v3 API differs!)`
              : "Alpine.js (via CDN — check version!)",
          );
        }
      }
      if (!stackParts.some((s) => s.includes("HTMX"))) {
        const htmxCdn = await grepForPattern("htmx", "*.html");
        if (htmxCdn.length > 0) stackParts.push("HTMX (via CDN)");
      }

      if (stackParts.length > 0) {
        sections.push(stackParts.map((s) => `- ${s}`).join("\n"));
        sections.push(
          "\n⚠ Use ONLY the frameworks listed above. Do NOT mix (e.g. no fetch() when HTMX is used for the same action).",
        );
      } else {
        sections.push(
          "(framework not detected — check package.json or script tags manually)",
        );
      }

      sections.push(
        "\n---\n✅ Design recon complete. Now build consistently with the patterns above.",
      );
      return sections.join("\n");
    }

    // ─── Sysadmin Tool ────────────────────────────────────────
    case "sysadmin": {
      if (!args.action) return "ERROR: action is required";

      const isLocal =
        !args.server || args.server === "local" || args.server === "localhost";
      let sysProfile;
      if (!isLocal) {
        try {
          sysProfile = resolveProfile(args.server);
        } catch (e) {
          return `ERROR: ${e.message}`;
        }
      }

      // Helper: run command locally or via SSH
      const sysRun = async (cmd, timeout = 30000) => {
        if (isLocal) {
          try {
            const { stdout, stderr } = await exec(cmd, { timeout });
            return { out: (stdout || stderr || "").trim(), exitCode: 0 };
          } catch (e) {
            return {
              out: (e.stderr || e.message || "").toString().trim(),
              exitCode: e.code || 1,
            };
          }
        } else {
          const { stdout, stderr, exitCode, error } = await sshExec(
            sysProfile,
            cmd,
            { timeout },
          );
          const out = [stdout, stderr].filter(Boolean).join("\n").trim();
          // Only prepend the SSH error when stdout is empty — if stdout has content,
          // the command produced useful output despite a non-zero exit (e.g. openssl
          // s_client pipeline in ssl_check exits 1 even when cert data was extracted).
          // Prepending the full SSH error+script in that case floods the tool result
          // with multi-KB noise and causes the script to appear twice in context.
          return {
            out:
              error && exitCode !== 0 && !stdout.trim()
                ? (error + "\n" + out).trim()
                : out,
            exitCode,
          };
        }
      };

      const READ_ONLY_ACTIONS = [
        "audit",
        "disk_usage",
        "process_list",
        "network_status",
        "ssl_check",
        "log_tail",
        "find_large",
        "journalctl",
      ];
      const isReadOnly =
        READ_ONLY_ACTIONS.includes(args.action) ||
        (args.action === "package" && args.package_action === "list") ||
        (args.action === "user_manage" &&
          ["list", "info"].includes(args.user_action)) ||
        (args.action === "firewall" && args.firewall_action === "status") ||
        (args.action === "cron" && args.cron_action === "list") ||
        (args.action === "service" &&
          ["status", "list_failed"].includes(args.service_action));

      if (!isReadOnly && !options.autoConfirm) {
        const target = isLocal ? "local" : args.server;
        const ok = await confirm(
          `sysadmin [${args.action}] on ${target} — proceed?`,
        );
        if (!ok) return "Cancelled.";
      }

      switch (args.action) {
        case "audit": {
          const cmd = [
            "echo '=== OS / KERNEL ==='",
            "cat /etc/os-release 2>/dev/null | grep -E '^(NAME|VERSION)=' || uname -a",
            "echo '=== UPTIME / LOAD ==='",
            "uptime",
            "echo '=== MEMORY / SWAP ==='",
            "free -h",
            "echo '=== DISK ==='",
            "df -h --output=target,size,used,avail,pcent 2>/dev/null || df -h",
            "echo '=== TOP 10 PROCESSES (CPU) ==='",
            "ps aux --sort=-%cpu | head -11",
            "echo '=== FAILED SYSTEMD UNITS ==='",
            "systemctl list-units --state=failed --no-legend 2>/dev/null || echo '(systemctl not available)'",
            "echo '=== RECENT ERRORS (journalctl) ==='",
            "journalctl -p err --no-pager -n 15 2>/dev/null || echo '(journalctl not available)'",
            "echo '=== LISTENING PORTS ==='",
            "ss -tlnp 2>/dev/null || netstat -tlnp 2>/dev/null || echo '(ss/netstat not available)'",
          ].join(" && ");
          const { out, exitCode } = await sysRun(cmd, 45000);
          return out || `EXIT ${exitCode}\n(no output)`;
        }

        case "disk_usage": {
          const p = args.path || "/";
          const quotedPath = shellQuote(p);
          // Use --max-depth=1 via du -d1 for safety on large filesystems; -x to stay on same fs
          const cmd = `df -h ${quotedPath}; echo '--- Top subdirs ---'; du -d1 -x -h ${quotedPath} 2>/dev/null | sort -rh | head -20`;
          const { out, exitCode } = await sysRun(cmd, 30000);
          return exitCode !== 0 ? `EXIT ${exitCode}\n${out}` : out;
        }

        case "process_list": {
          const sortCol = args.sort_by === "mem" ? "4" : "3"; // ps aux col 3=CPU%, 4=MEM%
          const limit = (args.limit || 20) + 1;
          // Try GNU ps --sort first (Linux), fall back to awk sort (BSD/BusyBox)
          const cmd = `ps aux --sort=-${args.sort_by === "mem" ? "%mem" : "%cpu"} 2>/dev/null | head -${limit} || ps aux | awk 'NR==1{print; next} {print | "sort -k${sortCol} -rn"}' | head -${limit}`;
          const { out, exitCode } = await sysRun(cmd, 15000);
          return exitCode !== 0 ? `EXIT ${exitCode}\n${out}` : out;
        }

        case "network_status": {
          const cmd = `ss -tlnp 2>/dev/null || netstat -tlnp 2>/dev/null; echo '--- Active connections ---'; ss -tnp 2>/dev/null | head -30`;
          const { out, exitCode } = await sysRun(cmd, 15000);
          return exitCode !== 0 ? `EXIT ${exitCode}\n${out}` : out;
        }

        case "package": {
          if (!args.package_action)
            return "ERROR: package_action is required for action=package";
          const { out: pmOut } = await sysRun(
            "which dnf 2>/dev/null && echo dnf || (which apt-get 2>/dev/null && echo apt) || echo unknown",
            10000,
          );
          const pm = pmOut.includes("dnf")
            ? "dnf"
            : pmOut.includes("apt")
              ? "apt"
              : null;
          if (!pm) return "ERROR: No supported package manager found (dnf/apt)";
          const packages = args.packages || [];
          if (!packages.every(isSafePackageName)) {
            return "ERROR: package names contain unsafe characters";
          }
          const pkgList = packages.map(shellQuote).join(" ");
          let pkgCmd;
          switch (args.package_action) {
            case "list":
              pkgCmd =
                pm === "dnf"
                  ? "dnf list installed 2>/dev/null | head -60"
                  : "dpkg -l | head -60";
              break;
            case "check": {
              // dnf check-update exits 100 (updates available), 0 (up to date), or other on error.
              // apt-get -s upgrade exits 0 always; we parse output for "upgraded" count.
              const checkCmd =
                pm === "dnf"
                  ? 'dnf check-update 2>/dev/null; EC=$?; [ $EC -eq 100 ] && echo "EXIT_STATUS: updates_available" || ([ $EC -eq 0 ] && echo "EXIT_STATUS: up_to_date" || echo "EXIT_STATUS: error $EC")'
                  : "apt-get -s upgrade 2>/dev/null | tail -5";
              const { out: checkOut } = await sysRun(checkCmd, 60000);
              return checkOut || "(no output from package check)";
            }
            case "install":
              if (!pkgList) return "ERROR: packages required for install";
              pkgCmd =
                pm === "dnf"
                  ? `dnf install -y ${pkgList}`
                  : `apt-get install -y ${pkgList}`;
              break;
            case "remove":
              if (!pkgList) return "ERROR: packages required for remove";
              pkgCmd =
                pm === "dnf"
                  ? `dnf remove -y ${pkgList}`
                  : `apt-get remove -y ${pkgList}`;
              break;
            case "update":
              if (!pkgList)
                return "ERROR: packages required for update (use upgrade for full system upgrade)";
              pkgCmd =
                pm === "dnf"
                  ? `dnf update -y ${pkgList}`
                  : `apt-get install -y --only-upgrade ${pkgList}`;
              break;
            case "upgrade":
              pkgCmd =
                pm === "dnf"
                  ? "dnf upgrade -y"
                  : "DEBIAN_FRONTEND=noninteractive apt-get upgrade -y";
              break;
            default:
              return `ERROR: Unknown package_action: ${args.package_action}`;
          }
          const { out, exitCode } = await sysRun(pkgCmd, 120000);
          return exitCode !== 0
            ? `EXIT ${exitCode}\n${out}`
            : out || `${args.package_action} OK`;
        }

        case "user_manage": {
          if (!args.user_action)
            return "ERROR: user_action is required for action=user_manage";
          switch (args.user_action) {
            case "list": {
              const cmd =
                'awk -F: \'$3 >= 1000 && $1 != "nobody" {print $1, "uid="$3, "gid="$4, "shell="$7}\' /etc/passwd';
              const { out, exitCode } = await sysRun(cmd, 10000);
              return exitCode !== 0
                ? `EXIT ${exitCode}\n${out}`
                : out || "(no regular users)";
            }
            case "info": {
              if (!args.user)
                return "ERROR: user is required for user_action=info";
              const userValidation = validateUnixUser(args.user);
              if (userValidation) return userValidation;
              const quotedUser = shellQuote(args.user);
              const cmd = `id ${quotedUser} && echo '--- Groups ---' && groups ${quotedUser} && echo '--- Last login ---' && lastlog -u ${quotedUser} 2>/dev/null`;
              const { out, exitCode } = await sysRun(cmd, 10000);
              return exitCode !== 0 ? `EXIT ${exitCode}\n${out}` : out;
            }
            case "create": {
              if (!args.user)
                return "ERROR: user is required for user_action=create";
              const userValidation = validateUnixUser(args.user);
              if (userValidation) return userValidation;
              if (!(args.groups || []).every(isSafeUnixUserOrGroup)) {
                return "ERROR: groups contain unsafe characters";
              }
              const groupFlags = (args.groups || [])
                .map((g) => `-G ${shellQuote(g)}`)
                .join(" ");
              const quotedUser = shellQuote(args.user);
              const cmd = `useradd -m ${groupFlags} ${quotedUser} && echo "User ${args.user} created"`;
              const { out, exitCode } = await sysRun(cmd, 15000);
              return exitCode !== 0 ? `EXIT ${exitCode}\n${out}` : out;
            }
            case "delete": {
              if (!args.user)
                return "ERROR: user is required for user_action=delete";
              const userValidation = validateUnixUser(args.user);
              if (userValidation) return userValidation;
              const quotedUser = shellQuote(args.user);
              const cmd = `userdel -r ${quotedUser} && echo "User ${args.user} deleted"`;
              const { out, exitCode } = await sysRun(cmd, 15000);
              return exitCode !== 0 ? `EXIT ${exitCode}\n${out}` : out;
            }
            case "add_ssh_key": {
              if (!args.user)
                return "ERROR: user is required for user_action=add_ssh_key";
              if (!args.ssh_key)
                return "ERROR: ssh_key is required for user_action=add_ssh_key";
              const userValidation = validateUnixUser(args.user);
              if (userValidation) return userValidation;
              const homeDir = `/home/${args.user}`;
              const sshDir = `${homeDir}/.ssh`;
              const authKeys = `${sshDir}/authorized_keys`;
              const quotedUser = shellQuote(args.user);
              const cmd = `mkdir -p ${shellQuote(sshDir)} && chmod 700 ${shellQuote(sshDir)} && printf '%s\n' ${shellQuote(args.ssh_key)} >> ${shellQuote(authKeys)} && chmod 600 ${shellQuote(authKeys)} && chown -R ${shellQuote(`${args.user}:${args.user}`)} ${shellQuote(sshDir)} && echo "SSH key added for ${args.user}"`;
              const { out, exitCode } = await sysRun(cmd, 15000);
              return exitCode !== 0 ? `EXIT ${exitCode}\n${out}` : out;
            }
            default:
              return `ERROR: Unknown user_action: ${args.user_action}`;
          }
        }

        case "firewall": {
          if (!args.firewall_action)
            return "ERROR: firewall_action is required for action=firewall";
          const { out: fwDetect } = await sysRun(
            "which firewall-cmd 2>/dev/null && echo firewalld || (which ufw 2>/dev/null && echo ufw) || echo iptables",
            10000,
          );
          const fw = fwDetect.includes("firewalld")
            ? "firewalld"
            : fwDetect.includes("ufw")
              ? "ufw"
              : "iptables";
          let fwCmd;
          switch (args.firewall_action) {
            case "status":
              fwCmd =
                fw === "firewalld"
                  ? "firewall-cmd --state && firewall-cmd --list-all"
                  : fw === "ufw"
                    ? "ufw status verbose"
                    : "iptables -L -n --line-numbers | head -60";
              break;
            case "allow":
              if (!args.port)
                return 'ERROR: port is required for firewall allow (e.g. "80/tcp")';
              if (!isSafePortSpec(args.port))
                return "ERROR: port contains unsafe characters";
              fwCmd =
                fw === "firewalld"
                  ? `firewall-cmd --permanent --add-port=${args.port} && firewall-cmd --reload`
                  : fw === "ufw"
                    ? `ufw allow ${shellQuote(args.port)}`
                    : `iptables -A INPUT -p ${args.port.includes("/") ? args.port.split("/")[1] : "tcp"} --dport ${args.port.split("/")[0]} -j ACCEPT`;
              break;
            case "deny":
              if (!args.port)
                return "ERROR: port is required for firewall deny";
              if (!isSafePortSpec(args.port))
                return "ERROR: port contains unsafe characters";
              fwCmd =
                fw === "firewalld"
                  ? `firewall-cmd --permanent --remove-port=${args.port} && firewall-cmd --reload`
                  : fw === "ufw"
                    ? `ufw deny ${shellQuote(args.port)}`
                    : `iptables -A INPUT -p ${args.port.includes("/") ? args.port.split("/")[1] : "tcp"} --dport ${args.port.split("/")[0]} -j DROP`;
              break;
            case "remove":
              if (!args.port)
                return "ERROR: port is required for firewall remove";
              if (!isSafePortSpec(args.port))
                return "ERROR: port contains unsafe characters";
              fwCmd =
                fw === "firewalld"
                  ? `firewall-cmd --permanent --remove-port=${args.port} && firewall-cmd --reload`
                  : fw === "ufw"
                    ? `ufw delete allow ${shellQuote(args.port)}`
                    : `iptables -D INPUT -p ${args.port.includes("/") ? args.port.split("/")[1] : "tcp"} --dport ${args.port.split("/")[0]} -j ACCEPT 2>/dev/null || true`;
              break;
            case "reload":
              fwCmd =
                fw === "firewalld"
                  ? "firewall-cmd --reload"
                  : fw === "ufw"
                    ? "ufw reload"
                    : 'iptables-restore < /etc/iptables/rules.v4 2>/dev/null || echo "iptables: manual reload not available"';
              break;
            default:
              return `ERROR: Unknown firewall_action: ${args.firewall_action}`;
          }
          const { out, exitCode } = await sysRun(fwCmd, 30000);
          return exitCode !== 0
            ? `EXIT ${exitCode}\n${out}`
            : out || `firewall ${args.firewall_action} OK`;
        }

        case "cron": {
          if (!args.cron_action)
            return "ERROR: cron_action is required for action=cron";
          if (args.user) {
            const userValidation = validateUnixUser(args.user);
            if (userValidation) return userValidation;
          }
          const cronFlag = args.user ? `-u ${shellQuote(args.user)}` : "";
          switch (args.cron_action) {
            case "list": {
              const cmd = `crontab ${cronFlag} -l 2>/dev/null || echo '(no crontab for ${args.user || "current user"})'`;
              const { out } = await sysRun(cmd, 10000);
              return out || "(empty crontab)";
            }
            case "add": {
              if (!args.schedule)
                return "ERROR: schedule is required for cron add";
              if (!args.command)
                return "ERROR: command is required for cron add";
              const entry = `${args.schedule} ${args.command}`;
              const cmd = `(crontab ${cronFlag} -l 2>/dev/null; printf '%s\n' ${shellQuote(entry)}) | crontab ${cronFlag} - && echo "Cron entry added: ${entry}"`;
              const { out, exitCode } = await sysRun(cmd, 15000);
              return exitCode !== 0 ? `EXIT ${exitCode}\n${out}` : out;
            }
            case "remove": {
              if (!args.command)
                return "ERROR: command (substring to match) is required for cron remove";
              const escaped = args.command.replace(
                /[.*+?^${}()|[\]\\]/g,
                "\\$&",
              );
              const cmd = `crontab ${cronFlag} -l 2>/dev/null | grep -v "${escaped}" | crontab ${cronFlag} - && echo "Matching cron entries removed"`;
              const { out, exitCode } = await sysRun(cmd, 15000);
              return exitCode !== 0 ? `EXIT ${exitCode}\n${out}` : out;
            }
            default:
              return `ERROR: Unknown cron_action: ${args.cron_action}`;
          }
        }

        case "ssl_check": {
          if (!args.domain && !args.cert_path)
            return "ERROR: domain or cert_path is required for ssl_check";
          // Build a script that: 1) reads the cert (file or live TLS), 2) extracts dates, 3) calculates days remaining
          let sslCmd;
          if (args.cert_path) {
            const quotedCertPath = shellQuote(args.cert_path);
            sslCmd = `
CERT=${quotedCertPath}
openssl x509 -in "$CERT" -noout -subject -issuer -startdate -enddate -ext subjectAltName 2>&1 && \
EXPIRY=$(openssl x509 -in "$CERT" -noout -enddate 2>/dev/null | cut -d= -f2) && \
DAYS=$(( ( $(date -d "$EXPIRY" +%s 2>/dev/null || date -j -f "%b %d %T %Y %Z" "$EXPIRY" +%s 2>/dev/null) - $(date +%s) ) / 86400 )) && \
echo "Days until expiry: $DAYS"
`.trim();
          } else {
            const domain = shellQuote(args.domain);
            // 1st try: read cert directly from Let's Encrypt path on server
            // 2nd try: live TLS probe via openssl s_client
            sslCmd = `
DOMAIN=${domain}
LECP="/etc/letsencrypt/live/$DOMAIN/cert.pem"
if [ -f "$LECP" ]; then
  echo "Source: Let's Encrypt $LECP"
  openssl x509 -in "$LECP" -noout -subject -issuer -startdate -enddate -ext subjectAltName 2>&1
  EXPIRY=$(openssl x509 -in "$LECP" -noout -enddate 2>/dev/null | cut -d= -f2)
else
  echo "Source: live TLS probe"
  CERT=$(echo | openssl s_client -connect "$DOMAIN":443 -servername "$DOMAIN" 2>/dev/null)
  if [ -z "$CERT" ]; then echo "ERROR: Could not connect to $DOMAIN:443 (port closed or DNS unresolvable)"; exit 1; fi
  echo "$CERT" | openssl x509 -noout -subject -issuer -startdate -enddate -ext subjectAltName 2>&1
  EXPIRY=$(echo "$CERT" | openssl x509 -noout -enddate 2>/dev/null | cut -d= -f2)
fi
if [ -n "$EXPIRY" ]; then
  DAYS=$(( ( $(date -d "$EXPIRY" +%s 2>/dev/null || date -j -f "%b %d %T %Y %Z" "$EXPIRY" +%s 2>/dev/null) - $(date +%s) ) / 86400 ))
  echo "Days until expiry: $DAYS"
  [ "$DAYS" -lt 14 ] && echo "WARNING: Certificate expires in less than 14 days!"
  [ "$DAYS" -lt 0 ] && echo "CRITICAL: Certificate has EXPIRED!"
fi
`.trim();
          }
          const { out, exitCode } = await sysRun(sslCmd, 25000);
          // openssl s_client pipelines often exit non-zero even when cert data was
          // successfully extracted (e.g. the pipe to openssl x509 exits 1 because
          // s_client wrote extra text).  If the output contains actual cert fields
          // (notAfter= or "Days until expiry:") treat it as success regardless.
          const hasCertData = /notAfter=|Days until expiry:/i.test(out);
          return exitCode !== 0 && !hasCertData
            ? `EXIT ${exitCode}\n${out}`
            : out || "(no cert info returned)";
        }

        case "log_tail": {
          if (!args.path) return "ERROR: path is required for log_tail";
          const lines = args.lines || 100;
          const cmd = `tail -n ${lines} ${shellQuote(args.path)} 2>&1`;
          const { out, exitCode } = await sysRun(cmd, 15000);
          return exitCode !== 0
            ? `EXIT ${exitCode}\n${out}`
            : out || "(empty log)";
        }

        case "find_large": {
          const p = args.path || "/";
          const limit = args.limit || 20;
          const minSize = args.min_size || "100M";
          const cmd = `find ${shellQuote(p)} -xdev -type f -size +${shellQuote(minSize)} 2>/dev/null | xargs du -sh 2>/dev/null | sort -rh | head -${limit}`;
          const { out, exitCode } = await sysRun(cmd, 60000);
          return exitCode !== 0
            ? `EXIT ${exitCode}\n${out}`
            : out || `(no files larger than ${minSize} in ${p})`;
        }

        case "service": {
          if (!args.service_action)
            return "ERROR: service_action is required for action=service";
          if (args.service_action !== "list_failed" && !args.service_name)
            return "ERROR: service_name is required (except for list_failed)";
          if (args.service_name) {
            const serviceValidation = validateSystemdUnit(
              args.service_name,
              "service_name",
            );
            if (serviceValidation) return serviceValidation;
          }
          const unit = args.service_name
            ? args.service_name.includes(".")
              ? args.service_name
              : `${args.service_name}.service`
            : "";
          let svcCmd;
          switch (args.service_action) {
            case "status":
              svcCmd = `systemctl status ${unit} --no-pager -l 2>&1 | head -40`;
              break;
            case "list_failed":
              svcCmd =
                "systemctl list-units --state=failed --no-legend 2>/dev/null";
              break;
            case "start":
              svcCmd = `systemctl start ${unit} && systemctl status ${unit} --no-pager -l 2>&1 | head -20`;
              break;
            case "stop":
              svcCmd = `systemctl stop ${unit} && echo "${unit} stopped"`;
              break;
            case "restart":
              svcCmd = `systemctl restart ${unit} && systemctl status ${unit} --no-pager -l 2>&1 | head -20`;
              break;
            case "reload":
              svcCmd = `systemctl reload ${unit} 2>&1 || systemctl reload-or-restart ${unit} 2>&1`;
              break;
            case "enable":
              svcCmd = `systemctl enable ${unit} && echo "${unit} enabled"`;
              break;
            case "disable":
              svcCmd = `systemctl disable ${unit} && echo "${unit} disabled"`;
              break;
            default:
              return `ERROR: Unknown service_action: ${args.service_action}`;
          }
          const { out, exitCode } = await sysRun(svcCmd, 30000);
          // systemctl status exits 3 for inactive/dead units and 4 for "not found" —
          // exit 3 is still useful output (the status block), not a tool error.
          // exit 4 means the unit genuinely doesn't exist.
          const svcIsOk =
            exitCode === 0 ||
            (args.service_action === "status" && exitCode === 3);
          return !svcIsOk
            ? `EXIT ${exitCode}\n${out}`
            : out || `service ${args.service_action} OK`;
        }

        case "kill_process": {
          if (!args.pid && !args.process_name)
            return "ERROR: pid or process_name is required for kill_process";
          const sig = args.signal || "SIGTERM";
          if (!isSafeSignal(sig)) return "ERROR: signal contains unsafe characters";
          let killCmd;
          if (args.pid) {
            // Kill by PID — show process info first for context
            if (!/^\d+$/.test(String(args.pid)))
              return "ERROR: pid must be numeric";
            killCmd = `ps -p ${args.pid} -o pid,user,%cpu,%mem,etime,cmd 2>/dev/null && kill -${sig} ${args.pid} && echo "Sent ${sig} to PID ${args.pid}"`;
          } else {
            // Kill by name via pkill
            killCmd = `pgrep -a ${shellQuote(args.process_name)} 2>/dev/null | head -5 && pkill -${sig} ${shellQuote(args.process_name)} && echo "Sent ${sig} to all '${args.process_name}' processes"`;
          }
          const { out, exitCode } = await sysRun(killCmd, 15000);
          return exitCode !== 0 ? `EXIT ${exitCode}\n${out}` : out;
        }

        case "journalctl": {
          const lines = args.lines || 100;
          const parts = ["journalctl", "--no-pager", "-n", String(lines)];
          if (args.unit)
            parts.push(
              "-u",
              args.unit.includes(".") ? args.unit : `${args.unit}.service`,
            );
          if (args.priority) parts.push("-p", args.priority);
          if (args.since) parts.push(`--since="${args.since}"`);
          parts.push('2>/dev/null || echo "(journalctl not available)"');
          const { out, exitCode } = await sysRun(parts.join(" "), 20000);
          return exitCode !== 0
            ? `EXIT ${exitCode}\n${out}`
            : out || "(no log entries)";
        }

        default:
          return `ERROR: Unknown sysadmin action: ${args.action}`;
      }
    }

    case "save_memory": {
      const { saveMemory } = require("../memory");
      const result = saveMemory(args.type, args.name, args.content, args.description);
      if (result.ok) {
        return result.updated === false
          ? `Memory unchanged (duplicate): ${args.type}/${args.name}`
          : `Memory saved: ${args.type}/${args.name} → ${result.path}`;
      }
      return `ERROR: ${result.error}`;
    }

    case "delete_memory": {
      const { deleteMemory } = require("../memory");
      const deleted = deleteMemory(args.type, args.name);
      return deleted
        ? `Memory deleted: ${args.type}/${args.name}`
        : `Memory not found: ${args.type}/${args.name}`;
    }

    default: {
      // Check if it's a plugin tool
      const { executePluginTool } = require("../plugins");
      const pluginResult = await executePluginTool(name, args, options);
      if (pluginResult !== null) return pluginResult;

      return `ERROR: Unknown tool: ${name}`;
    }
  }
}

// ─── Spinner Wrapper ──────────────────────────────────────────
async function executeTool(name, args, options = {}) {
  const { emit } = require("../plugins");
  const { logToolExecution } = require("../audit");
  const startTime = Date.now();
  const spinnerText = options.silent ? null : getToolSpinnerText(name, args);
  if (!spinnerText) {
    const result = await _executeToolInner(name, args, options);
    logToolExecution({
      tool: name,
      args,
      result,
      duration: Date.now() - startTime,
      success: !result.startsWith?.("ERROR"),
    });
    await emit("onToolResult", { tool: name, args, result });
    return result;
  }

  const spinner = new Spinner(spinnerText);
  spinner.start();
  try {
    const result = await _executeToolInner(name, args, options);
    spinner.stop();
    logToolExecution({
      tool: name,
      args,
      result,
      duration: Date.now() - startTime,
      success: !result.startsWith?.("ERROR"),
    });
    await emit("onToolResult", { tool: name, args, result });
    return result;
  } catch (err) {
    spinner.stop();
    logToolExecution({
      tool: name,
      args,
      result: err.message,
      duration: Date.now() - startTime,
      success: false,
    });
    throw err;
  }
}

module.exports = {
  TOOL_DEFINITIONS,
  executeTool,
  resolvePath,
  autoFixPath,
  autoFixEdit,
  enrichBashError,
  getNodeBuiltinInstallAttempt,
  cancelPendingAskUser,
  setAskUserHandler,
  fileExists,
};
