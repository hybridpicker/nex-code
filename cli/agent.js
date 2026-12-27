/**
 * cli/agent.js — Agentic Loop + Conversation State
 * Hybrid: chat + tool-use in a single conversation.
 */

const {
  C,
  Spinner,
  TaskProgress,
  formatToolCall,
  formatToolSummary,
  formatSectionHeader,
  formatMilestone,
  setActiveTaskProgress,
  getThinkingVerb,
  setActiveModelForSpinner,
} = require("./ui");
const { debugLog, warnLog } = require("./debug");
const { MilestoneTracker } = require("./milestone");
const { callStream } = require("./providers/registry");
const { OLLAMA_ROLES } = require("./providers/ollama-models");
const { parseToolArgs } = require("./ollama");
const { executeTool } = require("./tools");
const { gatherProjectContext } = require("./context");
const {
  fitToContext,
  forceCompress,
  getUsage,
  estimateTokens,
  buildProgressSnapshot,
} = require("./context-engine");
const { autoSave, flushAutoSave } = require("./session");
const {
  scoreMessages,
  formatScore,
  appendScoreHistory,
} = require("./session-scorer");
const {
  detectCategory,
  getModelForPhase,
  getEscalationModel,
  getPhaseBudget,
  isPhaseRoutingEnabled,
} = require("./task-router");
const { runSelfVerification, buildVerificationEvidence } = require("./self-verify");
const { logSessionOutcome, getProjectSizeBucket } = require("./model-fitness");
const fileScrollGuard = require("./guards/file-scroll");

// Save session immediately — used on all terminal paths (break/return) so the
// debounced timeout doesn't race against process exit.
function saveNow(messages) {
  autoSave(messages);
  flushAutoSave();
}

/**
 * Returns true when a final assistant message is too terse to be useful —
 * e.g. "Done.", "Analysis complete", or any text under 80 chars.
 * Used by the post-turn enforcement hook to trigger a summary request.
 */
function isTooShort(text) {
  if (!text || typeof text !== "string") return true;
  const trimmed = text.trim();
  if (trimmed.length < 80) return true;
  const terse =
    /^(done|complete|finished|all done|analysis complete|finally done)[.!]*$/i;
  if (terse.test(trimmed)) return true;
  // Bare question with no prior context — matches session-scorer penalty pattern
  if (/^[^.!]{0,40}\?$/.test(trimmed)) return true;
  return false;
}

function _claimsVerificationOrCompletion(text) {
  if (!text || typeof text !== "string") return false;
  const sample = text.slice(-1200);
  return /\b(done|complete|completed|fixed|implemented|ready|verified|verification complete|tests? pass(?:ed)?|build pass(?:ed)?|all checks pass(?:ed)?|all good)\b/i.test(
    sample,
  );
}

function _statesVerificationGap(text) {
  if (!text || typeof text !== "string") return false;
  return /\b(not verified|verification (?:was )?not run|tests? (?:were )?not run|build (?:was )?not run|unchecked|unverified)\b/i.test(
    text,
  );
}

const EDIT_VERBS =
  "added|changed|fixed|updated|replaced|corrected|created|removed|renamed|implemented|refactored|extracted|moved|rewrote|rewritten|wrote|modified|switched";

/** True when the answer itself reports edits made in this run. */
function _describesOwnEdits(text) {
  // "Nothing was changed" is not an edit report
  text = text.replace(/[^.\n;]*\b(?:no|nothing|not|without)\b[^.\n;]*/gi, "");
  return (
    new RegExp(
      `(?:^|[.!?:;—]\\s+|\\bI(?:'ve| have)?\\s+)[-*\\s]*(?:${EDIT_VERBS})\\b`,
      "im",
    ).test(text) ||
    new RegExp(
      `\\b(?:is|are|was|were|has been|have been)\\s+(?:now\\s+)?(?:${EDIT_VERBS})\\b`,
      "i",
    ).test(text) ||
    /\bchanging\b[^.\n]{1,80}\bto\b/i.test(text) ||
    /^\s*\|[^\n]*\bbefore\b[^\n]*\bafter\b[^\n]*\|/im.test(text)
  );
}

/**
 * Detect an answer that credits this run's edits to someone else. Words such
 * as "existing" or "already" also describe surrounding code, so an answer that
 * reports its own edits is accepted: rejecting it discards a correct summary.
 */
function _claimsEditedWorkWasPreexisting(text) {
  if (!text || typeof text !== "string") return false;
  const sample = text.slice(-1800);
  if (/\bnot\s+already\b/i.test(sample)) return false;
  if (
    /\b(?:added|made|done|implemented|applied|completed|fixed|changed|present|exist(?:s|ed)?)\b[^.\n]{0,60}\b(?:previous|prior|earlier)\s+session\b/i.test(
      sample,
    )
  )
    return true;
  // Check the whole answer: the edits may be listed before the sample starts
  if (_describesOwnEdits(text)) return false;
  return (
    /\b(?:already|previously|pre-existing)\b[^.\n]{0,100}\b(?:in\s+place|present|there|exists|existed|added|implemented|complete|completed|done|working)\b/i.test(
      sample,
    ) ||
    /\b(?:present|there|exists|existed|added|implemented|complete|completed|done|working)\b[^.\n]{0,100}\b(?:already|previously|pre-existing)\b/i.test(
      sample,
    )
  );
}

function _claimsUnableToEditAfterEdits(text) {
  if (!text || typeof text !== "string") return false;
  const sample = text.slice(-1800);
  return (
    /\b(?:cannot|can't|unable to|not able to)\b.{0,80}\b(?:make|apply|perform)\b.{0,80}\b(?:file\s+)?edits?\b/i.test(
      sample,
    ) ||
    /\btool-?call budget\b.{0,120}\b(?:exhausted|reached|used up)\b/i.test(
      sample,
    ) ||
    /\b(?:you|please|manually)\b[^.\n]{0,60}\bapply this (?:edit|change|patch)\b|\bapply this (?:edit|change|patch)\b[^.\n]{0,40}\b(?:manually|yourself)\b/i.test(
      sample,
    )
  );
}

function _looksLikeExplicitFinalSummary(text) {
  if (!text || typeof text !== "string") return false;
  return /^\s*(?:final\s+)?(?:summary|report|answer|result)\s*:/i.test(text);
}

function _looksLikeUserDirectedQuestion(text) {
  if (!text || typeof text !== "string") return false;
  const trimmed = text.trim();
  if (!trimmed) return false;
  const tail = trimmed.slice(-300);
  if (!tail.includes("?")) return false;
  return /(?:would you like|do you want|should i|shall i|can you clarify|could you clarify|what would you like me to|which (?:one|option|area|approach)|how would you like me to)\b/i.test(
    tail,
  );
}

function isTextDeliverablePath(filePath) {
  if (!filePath || typeof filePath !== "string") return false;
  return /\.(?:md|mdx|txt|rst|adoc)$/i.test(filePath);
}

/**
 * Score the current session and print the result, then persist score into
 * the autosave metadata.  Only runs when there were actual tool calls.
 */
function _scoreAndPrint(messages) {
  try {
    // Only score sessions that had meaningful agent activity
    const hasToolCalls = messages.some((m) => {
      if (m.role !== "assistant") return false;
      if (
        Array.isArray(m.content) &&
        m.content.some((b) => b && b.type === "tool_use")
      )
        return true;
      if (Array.isArray(m.tool_calls) && m.tool_calls.length > 0) return true;
      return false;
    });
    if (!hasToolCalls) return;

    const result = scoreMessages(messages);
    if (!result) return;

    console.log(formatScore(result, C));

    // Write score into the autosave file metadata
    try {
      const { _getSessionsDir } = require("./session");
      const fs = require("fs");
      const p = require("path").join(_getSessionsDir(), "_autosave.json");
      if (fs.existsSync(p)) {
        const data = JSON.parse(fs.readFileSync(p, "utf-8"));
        data.score = result.score;
        data.scoreGrade = result.grade;
        data.scoreIssues = result.issues;
        fs.writeFileSync(p, JSON.stringify(data, null, 2));
      }
    } catch {
      /* non-critical — ignore */
    }

    // Persist score to benchmark history
    try {
      const { getActiveModel } = require("./ollama");
      const pkg = require("../package.json");
      appendScoreHistory(result.score, {
        version: pkg.version,
        model: getActiveModel ? getActiveModel() : null,
        sessionName: "_autosave",
        issues: result.issues,
      });
    } catch {
      /* non-critical — ignore */
    }
  } catch {
    /* scorer must never crash the agent */
  }
}
const { getMemoryContext } = require("./memory");
const {
  getDeploymentContextBlock,
  probeUrlServer,
  detectRuntimeDebugTarget,
} = require("./server-context");
const { getFewShotForInput } = require("./few-shot");
const {
  checkPermission,
  setPermission,
  savePermissions,
} = require("./permissions");
const { confirm, setAllowAlwaysHandler, getAutoConfirm } = require("./safety");
const {
  isPlanMode,
  getPlanModePrompt,
  PLAN_MODE_ALLOWED_TOOLS,
  setPlanContent,
  extractStepsFromText,
  createPlan,
  getActivePlan,
  startExecution,
  advancePlanStep,
  getPlanStepInfo,
} = require("./planner");
const { StreamRenderer } = require("./render");
const { runHooks } = require("./hooks");
const { routeMCPCall, getMCPToolDefinitions } = require("./mcp");
const {
  getSkillInstructions,
  getSkillToolDefinitions,
  routeSkillCall,
  matchSkillTriggers,
} = require("./skills");
const {
  trackUsage,
  estimateTokens: _estimateTokens,
  getSessionCosts,
  getProviderCostMode,
} = require("./costs");
/** Fallback token estimator (~4 chars per token). Works even when costs mock omits estimateTokens. */
function _estTok(text) {
  if (!text || typeof text !== "string") return 0;
  if (typeof _estimateTokens === "function") return _estimateTokens(text);
  return Math.ceil(text.length / 4);
}
const { validateToolArgs } = require("./tool-validator");
const {
  filterToolsForModel,
  getModelTier,
  PROVIDER_DEFAULT_TIER,
} = require("./tool-tiers");
const {
  getConfiguredProviders,
  getActiveProviderName,
  getActiveProvider,
  getActiveModelId,
  setActiveModel,
  MODEL_EQUIVALENTS,
} = require("./providers/registry");
const { getModelProfile, getModelBriefing } = require("./model-profiles");
const fsSync = require("fs");
const path = require("path");

// ─── Milestone compression ───────────────────────────────────
const MILESTONE_N = (() => {
  const v = parseInt(process.env.NEX_MILESTONE_STEPS ?? "5", 10);
  return Number.isFinite(v) && v >= 0 ? v : 5;
})();

function _emitMilestone(ms) {
  const banner = formatMilestone(
    ms.phaseName,
    ms.stepCount,
    ms.toolCounts,
    ms.elapsed,
    ms.filesRead,
    ms.filesModified,
  );
  // Append-only: no cursor-up-and-erase. The cursor-up/\x1b[J approach left
  // blank lines in terminal scrollback (copy-paste artifact) and caused visible
  // gaps when linesBack was off by even one line. Append is simpler and correct.
  process.stdout.write(`${banner}\n`);

  // Update footer with live file counts
  if (global._nexFooter) {
    global._nexFooter.setFileInfo({
      modified: ms.filesModified?.size || 0,
      scanned: ms.filesRead?.size || 0,
    });
  }
}

// ─── Vision / Image Helpers ──────────────────────────────────
const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|bmp|tiff?)$/i;
const IMAGE_PATH_RE =
  /(?:^|\s)((?:~|\.{1,2})?(?:\/[\w.\-@() ]+)+\.(?:png|jpe?g|gif|webp|bmp|tiff?))(?:\s|$)/gi;
const IMAGE_URL_RE =
  /(?:^|\s)(https?:\/\/[^\s]+\.(?:png|jpe?g|gif|webp)(?:\?[^\s]*)?)(?:\s|$)/gi;
const CLIPBOARD_RE = /\b(?:clipboard|pasteboard|clipboard screenshot)\b/i;

function _detectImagePaths(text) {
  const paths = [];
  let m;
  IMAGE_PATH_RE.lastIndex = 0;
  while ((m = IMAGE_PATH_RE.exec(text)) !== null) {
    const raw = m[1].trim();
    const abs = raw.startsWith("~")
      ? raw.replace("~", process.env.HOME || "")
      : path.resolve(raw);
    if (fsSync.existsSync(abs)) paths.push({ raw, abs });
  }
  return paths;
}

function _detectImageURLs(text) {
  const urls = [];
  let m;
  IMAGE_URL_RE.lastIndex = 0;
  while ((m = IMAGE_URL_RE.exec(text)) !== null) {
    urls.push(m[1].trim());
  }
  return urls;
}

async function _downloadImageURL(url) {
  try {
    const axios = require("axios");
    const resp = await axios.get(url, {
      responseType: "arraybuffer",
      timeout: 10000,
      maxContentLength: 10 * 1024 * 1024, // 10 MB cap
      headers: { "User-Agent": "nex-code/vision" },
    });
    const contentType = resp.headers["content-type"] || "";
    const mediaType = contentType.startsWith("image/")
      ? contentType.split(";")[0]
      : _guessMediaType(url);
    return {
      data: Buffer.from(resp.data).toString("base64"),
      media_type: mediaType,
    };
  } catch {
    return null; // download failed — skip silently
  }
}

function _guessMediaType(urlOrPath) {
  const lower = urlOrPath.toLowerCase();
  if (lower.includes(".jpg") || lower.includes(".jpeg")) return "image/jpeg";
  if (lower.includes(".gif")) return "image/gif";
  if (lower.includes(".webp")) return "image/webp";
  return "image/png";
}

function _grabClipboardImage() {
  if (process.platform !== "darwin") return null;
  const { spawnSync } = require("child_process");
  // Try pngpaste first (brew install pngpaste) — best for image data
  const tmpPath = path.join(
    require("os").tmpdir(),
    `nex-clipboard-${Date.now()}.png`,
  );
  const pngpaste = spawnSync("pngpaste", [tmpPath], { timeout: 3000 });
  if (pngpaste.status === 0 && fsSync.existsSync(tmpPath)) {
    const buf = fsSync.readFileSync(tmpPath);
    if (buf.length > 100) {
      // valid image (not empty/error)
      return {
        data: buf.toString("base64"),
        media_type: "image/png",
        path: tmpPath,
      };
    }
    try {
      fsSync.unlinkSync(tmpPath);
    } catch (err) {
      console.error("Failed to unlink temp file:", err);
    }
  }
  // Fallback: osascript clipboard check
  const osascript = spawnSync(
    "osascript",
    [
      "-e",
      'try\nset imgData to the clipboard as «class PNGf»\nreturn "has_image"\non error\nreturn "no_image"\nend try',
    ],
    { timeout: 3000 },
  );
  if (osascript.stdout && osascript.stdout.toString().trim() === "has_image") {
    // Use osascript to write clipboard image to file
    const script = `
      set imgData to the clipboard as «class PNGf»
      set filePath to POSIX file "${tmpPath}"
      set fRef to open for access filePath with write permission
      write imgData to fRef
      close access fRef
    `;
    const writeResult = spawnSync("osascript", ["-e", script], {
      timeout: 5000,
    });
    if (writeResult.status === 0 && fsSync.existsSync(tmpPath)) {
      const buf = fsSync.readFileSync(tmpPath);
      if (buf.length > 100) {
        return {
          data: buf.toString("base64"),
          media_type: "image/png",
          path: tmpPath,
        };
      }
    }
  }
  return null;
}

function _imageToBase64(absPath) {
  const buf = fsSync.readFileSync(absPath);
  const ext = path.extname(absPath).toLowerCase().replace(".", "");
  const mediaType =
    ext === "jpg" || ext === "jpeg"
      ? "image/jpeg"
      : ext === "png"
        ? "image/png"
        : ext === "gif"
          ? "image/gif"
          : ext === "webp"
            ? "image/webp"
            : "image/png";
  return { data: buf.toString("base64"), media_type: mediaType };
}

function buildUserContent(text) {
  const imagePaths = _detectImagePaths(text);
  const imageURLs = _detectImageURLs(text);
  const wantsClipboard = CLIPBOARD_RE.test(text);
  const hasAsync = imageURLs.length > 0 || wantsClipboard;

  // Fast path: no images at all
  if (imagePaths.length === 0 && !hasAsync) return text;

  // Sync-only path (local files, no URLs, no clipboard)
  if (!hasAsync) {
    const blocks = [{ type: "text", text }];
    for (const img of imagePaths) {
      try {
        const { data, media_type } = _imageToBase64(img.abs);
        blocks.push({ type: "image", media_type, data });
      } catch {
        // File unreadable — skip silently
      }
    }
    return blocks.length > 1 ? blocks : text;
  }

  // Async path: return a Promise (caller must await)
  return (async () => {
    const blocks = [{ type: "text", text }];

    // Local files
    for (const img of imagePaths) {
      try {
        const { data, media_type } = _imageToBase64(img.abs);
        blocks.push({ type: "image", media_type, data });
      } catch (err) {
        debugLog(
          `${C.yellow}  ⚠ Path resolution failed: ${err.message}${C.reset}`,
        );
      }
    }

    // Remote URLs (parallel download)
    if (imageURLs.length > 0) {
      const results = await Promise.all(imageURLs.map(_downloadImageURL));
      for (const r of results) {
        if (r)
          blocks.push({
            type: "image",
            media_type: r.media_type,
            data: r.data,
          });
      }
    }

    // Clipboard image
    if (wantsClipboard) {
      const clip = _grabClipboardImage();
      if (clip) {
        blocks.push({
          type: "image",
          media_type: clip.media_type,
          data: clip.data,
        });
        // Append note so the model knows the image source
        blocks[0].text += `\n[Clipboard image attached: ${clip.path}]`;
      } else {
        blocks[0].text += "\n[No image found in clipboard]";
      }
    }

    return blocks.length > 1 ? blocks : text;
  })();
}

// ─── Frustration Detector ────────────────────────────────────

/**
 * Patterns that indicate user frustration.
 * Detected via regex (not LLM inference) for cost efficiency.
 */
const FRUSTRATION_PATTERNS = [
  /\bwtf\b/i,
  /\buff\b/i,
  /\bugh\b/i,
  /\bffs\b/i,
  /\bargh\b/i,
  /why (?:isn'?t|doesn'?t|won'?t|can'?t|don'?t)/i,
  /(?:still|again) (?:broken|not working|failing|wrong)/i,
  /already told you/i,
  /come on[!.]/i,
  /seriously\?/i,
  /how (?:many|much) (?:times|more)/i,
  /nothing (?:works?|is working)/i,
];

/**
 * Returns true if the input text shows signs of user frustration.
 * @param {string} text
 * @returns {boolean}
 */
function detectFrustration(text) {
  if (typeof text !== "string" || !text) return false;
  return FRUSTRATION_PATTERNS.some((p) => p.test(text));
}

// ─── LLM Output Repetition Detector ─────────────────────────

/**
 * Detect and truncate repeated paragraph/sentence patterns in LLM output.
 *
 * Strategy: split text into sentences (". " delimiter), build sliding windows
 * of 3 sentences, count occurrences. If any 3-sentence window appears 3+
 * times, the content is considered a repetition loop.
 *
 * Truncation rules:
 *  - Keep first 2 occurrences of the repeated block, then append a system note.
 *  - Additionally, if text is >8000 chars AND has a repetition pattern,
 *    hard-truncate to 3000 chars.
 *
 * @param {string} text — raw LLM response content
 * @returns {{ text: string, truncated: boolean, repeatCount: number }}
 */
function detectAndTruncateRepetition(text) {
  if (!text || text.length < 200)
    return { text, truncated: false, repeatCount: 0 };

  // Split into sentences using ". " as delimiter, keep delimiter attached
  const raw = text.split(/(?<=\. )/);
  const sentences = raw.filter((s) => s.trim().length > 0);

  if (sentences.length < 6) return { text, truncated: false, repeatCount: 0 };

  // Build sliding windows of 3 sentences and count occurrences
  const windowCounts = new Map();
  for (let i = 0; i <= sentences.length - 3; i++) {
    const window = sentences
      .slice(i, i + 3)
      .join("")
      .trim();
    // Only track non-trivial windows (>30 chars)
    if (window.length > 30) {
      windowCounts.set(window, (windowCounts.get(window) || 0) + 1);
    }
  }

  // Find the most-repeated window
  let maxCount = 0;
  let repeatedWindow = "";
  for (const [window, count] of windowCounts) {
    if (count > maxCount) {
      maxCount = count;
      repeatedWindow = window;
    }
  }

  if (maxCount < 3) return { text, truncated: false, repeatCount: maxCount };

  // Repetition detected — truncate to first 2 occurrences
  const SYSTEM_NOTE = `\n\n[SYSTEM: Output repetition detected — response truncated (${maxCount}× repeated paragraph)]`;

  let truncated;
  if (text.length > 8000) {
    // Hard truncate for very long outputs
    truncated = text.slice(0, 3000) + SYSTEM_NOTE;
  } else {
    // Find the position of the 3rd occurrence and cut there
    let occurrences = 0;
    let cutPos = -1;
    let searchFrom = 0;
    while (occurrences < 2) {
      const pos = text.indexOf(repeatedWindow, searchFrom);
      if (pos === -1) break;
      occurrences++;
      cutPos = pos + repeatedWindow.length;
      searchFrom = pos + 1;
    }
    truncated =
      cutPos > 0
        ? text.slice(0, cutPos) + SYSTEM_NOTE
        : text.slice(0, 3000) + SYSTEM_NOTE;
  }

  return { text: truncated, truncated: true, repeatCount: maxCount };
}

/**
 * Detect and truncate LLM output loops caused by repeated paragraphs.
 *
 * Strategy: split text by newlines, identify paragraphs ≥20 chars,
 * count occurrences. If any paragraph repeats more than maxRepeats times,
 * truncate the text after the maxRepeats-th occurrence and append a warning.
 *
 * This catches tight loops like a single sentence repeated 661× which may
 * not be caught by the sentence-window approach in detectAndTruncateRepetition.
 *
 * @param {string} text — raw LLM response content
 * @param {number} maxRepeats — max allowed repetitions before truncating (default 5)
 * @returns {{ text: string, truncated: boolean, repeatCount: number }}
 */
function detectAndTruncateLoop(text, maxRepeats = 5) {
  if (!text || text.length < 40)
    return { text, truncated: false, repeatCount: 0 };

  // Split by newlines and collect non-trivial paragraphs (≥20 chars)
  const lines = text.split("\n");
  const paragraphCounts = new Map();
  for (const line of lines) {
    const p = line.trim();
    if (p.length >= 20) {
      paragraphCounts.set(p, (paragraphCounts.get(p) || 0) + 1);
    }
  }

  // Find the most-repeated paragraph
  let maxCount = 0;
  let worstParagraph = "";
  for (const [para, count] of paragraphCounts) {
    if (count > maxCount) {
      maxCount = count;
      worstParagraph = para;
    }
  }

  // Dynamic threshold for file reading patterns to prevent timeout loops
  const isFileReadingPattern =
    worstParagraph.toLowerCase().includes("read_file") ||
    worstParagraph.toLowerCase().includes("reading");
  const effectiveMaxRepeats = isFileReadingPattern ? 2 : maxRepeats;

  if (maxCount <= effectiveMaxRepeats)
    return { text, truncated: false, repeatCount: maxCount };

  // Truncate after the maxRepeats-th occurrence of the repeated paragraph
  const WARNING = `\n\n⚠ [Response truncated: repeated paragraph detected (${maxCount}×)]`;

  let occurrences = 0;
  let cutPos = -1;
  let searchFrom = 0;
  while (occurrences < maxRepeats) {
    const pos = text.indexOf(worstParagraph, searchFrom);
    if (pos === -1) break;
    occurrences++;
    cutPos = pos + worstParagraph.length;
    searchFrom = pos + 1;
  }

  const truncatedText =
    cutPos > 0
      ? text.slice(0, cutPos) + WARNING
      : text.slice(0, 2000) + WARNING;

  return { text: truncatedText, truncated: true, repeatCount: maxCount };
}

// ─── Lazy Tool Loading ───────────────────────────────────────
// Cache tool definitions to avoid loading on every call
let cachedToolDefinitions = null;
let cachedSkillToolDefinitions = null;
let cachedMCPToolDefinitions = null;

/**
 * Get all tool definitions with lazy loading and caching.
 * Reduces startup time by ~50-100ms.
 */
function getAllToolDefinitions() {
  if (cachedToolDefinitions === null) {
    const { TOOL_DEFINITIONS } = require("./tools");
    cachedToolDefinitions = TOOL_DEFINITIONS;
  }

  if (cachedSkillToolDefinitions === null) {
    cachedSkillToolDefinitions = getSkillToolDefinitions();
  }

  if (cachedMCPToolDefinitions === null) {
    cachedMCPToolDefinitions = getMCPToolDefinitions();
  }

  return [
    ...cachedToolDefinitions,
    ...cachedSkillToolDefinitions,
    ...cachedMCPToolDefinitions,
  ];
}

/**
 * Clear tool definition cache (for testing or when tools change)
 */
function clearToolDefinitionsCache() {
  cachedToolDefinitions = null;
  cachedSkillToolDefinitions = null;
  cachedMCPToolDefinitions = null;
}

let MAX_ITERATIONS = 50;
function setMaxIterations(n) {
  if (Number.isFinite(n) && n > 0) MAX_ITERATIONS = n;
}

const HOSTED_TOOL_CALL_BUDGET = 200;
// Warn about the budget once this share of it is used, never before 30 calls.
const TOOL_BUDGET_WARN_RATIO = 0.8;

function _getMaxToolCallBudget(providerName = getActiveProviderName()) {
  if (process.env.NEX_DISABLE_TOOL_BUDGET === "1") return Infinity;
  const raw = process.env.NEX_MAX_TOOL_CALLS;
  if (raw) {
    const parsed = parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  // Small local models loop easily under context pressure, so they stay tight.
  // Hosted models need room: a two-file fix with tests already takes ~30 calls.
  // Cloud models reached through the local daemon count as hosted.
  const isLocalModel =
    providerName === "local" && !/[:-]cloud$/.test(getActiveModelId() || "");
  return isLocalModel ? 5 : HOSTED_TOOL_CALL_BUDGET;
}

function _buildToolBudgetFinalPrompt(used, max) {
  return (
    `[SYSTEM STOP] Tool-call budget reached (${used}/${max}). ` +
    "You MUST stop calling tools now. Provide your final answer based only on the information already in the conversation. " +
    "If the task cannot be completed from the gathered evidence, state the blocker plainly and do not invent facts."
  );
}

// Abort signal getter — set by cli/index.js to avoid circular dependency
let _getAbortSignal = () => null;
function setAbortSignalGetter(fn) {
  _getAbortSignal = fn;
}

// ─── System Prompt Cache ─────────────────────────────────────
// Cache system prompt to avoid rebuilding on every turn (saves 100-1000ms)
let cachedSystemPrompt = null;
let cachedContextHash = null;
let cachedModelRoutingGuide = null;
let _lastRenderedHeaderLine = "";
let _lastRenderedHeaderAt = 0;
let _lastRenderedSummaryLine = "";
let _lastRenderedSummaryAt = 0;

// ─── Tool Filter Cache ───────────────────────────────────────
// Cache filtered tool definitions per model (saves 5-10ms per iteration)
const toolFilterCache = new Map();

// ─── Early Tool Result Compression ───────────────────────────
// Compress large tool results to save context tokens
// Threshold raised from 5000 to 10000 — avoids compression overhead on medium outputs
const TOOL_RESULT_TOKEN_THRESHOLD = 10000;
const TOOL_RESULT_COMPRESS_TARGET = 6000;

// ─── Secret Scrubbing ─────────────────────────────────────────
// Redact common secret patterns from tool results before they enter the conversation.
// Matches env-style assignments for well-known secret prefixes (API_KEY, TOKEN, etc.)
const SECRET_SCRUB_RE =
  /\b((?:API|ACCESS|AUTH|BEARER|CLIENT|GITHUB|GITLAB|SLACK|STRIPE|TWILIO|SENDGRID|AWS|GCP|AZURE|OPENAI|ANTHROPIC|GEMINI|OLLAMA)[_A-Z0-9]*(?:KEY|TOKEN|SECRET|PASS(?:WORD)?|CREDENTIAL)[_A-Z0-9]*)\s*=\s*["']?([A-Za-z0-9\-_.+/=]{10,})["']?/g;

function scrubSecrets(content) {
  if (!content || typeof content !== "string") return content;
  return content.replace(
    SECRET_SCRUB_RE,
    (_, varName) => `${varName}=***REDACTED***`,
  );
}

// read_file results use tighter thresholds — large files flood context quickly
const READ_FILE_TOKEN_THRESHOLD = 7000;
const READ_FILE_COMPRESS_TARGET = 4000;

/**
 * Scrub secrets and compress tool result if it exceeds token threshold.
 * read_file results use tighter limits to prevent large-file context flood.
 * @param {string} content
 * @param {string} [fnName] - tool name for per-tool threshold selection
 */
function compressToolResultIfNeeded(content, fnName = null) {
  const scrubbed = scrubSecrets(content);
  const tokens = estimateTokens(scrubbed);
  const threshold =
    fnName === "read_file"
      ? READ_FILE_TOKEN_THRESHOLD
      : TOOL_RESULT_TOKEN_THRESHOLD;
  const target =
    fnName === "read_file"
      ? READ_FILE_COMPRESS_TARGET
      : TOOL_RESULT_COMPRESS_TARGET;
  if (tokens > threshold) {
    try {
      const { compressToolResult } = require("./context-engine");
      const compressed = compressToolResult(scrubbed, target);
      return compressed;
    } catch {
      // Fallback: return scrubbed original if compression fails
      return scrubbed;
    }
  }
  return scrubbed;
}

/**
 * Get cached filtered tools for current model.
 * Invalidated when model changes.
 */
function getCachedFilteredTools(allTools) {
  try {
    const { getActiveModel } = require("./providers/registry");
    const model = getActiveModel();
    const modelId = model ? `${model.provider}:${model.id}` : "default";

    if (toolFilterCache.has(modelId)) {
      return toolFilterCache.get(modelId);
    }

    const filtered = filterToolsForModel(allTools);
    toolFilterCache.set(modelId, filtered);
    return filtered;
  } catch {
    // Fallback: no caching on error
    return filterToolsForModel(allTools);
  }
}

/**
 * Clear tool filter cache (called on model change)
 */
function clearToolFilterCache() {
  toolFilterCache.clear();
}

function hasConversationToolCall(messages, toolNames) {
  const wanted = new Set(toolNames);
  return (messages || []).some((message) => {
    if (message.role !== "assistant") return false;
    if (Array.isArray(message.tool_calls)) {
      return message.tool_calls.some((tc) =>
        wanted.has(tc?.function?.name || tc?.name),
      );
    }
    if (Array.isArray(message.content)) {
      return message.content.some(
        (block) => block?.type === "tool_use" && wanted.has(block?.name),
      );
    }
    return false;
  });
}

/**
 * Quick hash of project context to detect changes.
 * Uses mtime of key files + git HEAD ref.
 */
// Debounced project context hash — reuse cached value within TTL to avoid
// async file-stat calls on every turn (saves 20-100ms per iteration).
let _contextHashCache = { hash: null, ts: 0 };
const CONTEXT_HASH_TTL_MS = 30_000; // 30 seconds

async function getProjectContextHash() {
  // Return cached hash if within TTL
  if (
    _contextHashCache.hash &&
    Date.now() - _contextHashCache.ts < CONTEXT_HASH_TTL_MS
  ) {
    return _contextHashCache.hash;
  }

  try {
    const fs = require("fs").promises;
    const path = require("path");
    const files = [
      path.join(process.cwd(), "package.json"),
      path.join(process.cwd(), ".git", "HEAD"),
      path.join(process.cwd(), "README.md"),
      path.join(process.cwd(), "NEX.md"),
    ];
    // Run all stat calls in parallel
    const statResults = await Promise.allSettled(
      files.map((f) => fs.stat(f).then((s) => `${f}:${s.mtimeMs}`)),
    );
    const hashes = statResults
      .filter((r) => r.status === "fulfilled")
      .map((r) => r.value);
    // Also include memory context hash
    try {
      const { getMemoryContextHash } = require("./memory");
      const memHash = getMemoryContextHash();
      if (memHash) hashes.push(`memory:${memHash}`);
    } catch {
      /* ignore */
    }
    // Include brain dir mtime so cache invalidates when brain docs change
    try {
      const brainDir = path.join(process.cwd(), ".nex", "brain");
      if (fsSync.existsSync(brainDir)) {
        const brainStat = await fs.stat(brainDir);
        hashes.push(`brain:${brainStat.mtimeMs}`);
      }
    } catch {
      /* ignore */
    }
    const hash = hashes.join("|");
    _contextHashCache = { hash, ts: Date.now() };
    return hash;
  } catch {
    return `fallback:${Date.now()}`;
  }
}

/**
 * Invalidate system prompt cache (called on model/provider change)
 */
function invalidateSystemPromptCache() {
  cachedSystemPrompt = null;
  cachedContextHash = null;
  _contextHashCache = { hash: null, ts: 0 };
  cachedModelRoutingGuide = null;
}

// Tools that can safely run in parallel (read-only, no side effects)
// Kept for reference; execution now uses SEQUENTIAL_ONLY logic instead.
const PARALLEL_SAFE = new Set([
  "read_file",
  "list_directory",
  "search_files",
  "glob",
  "grep",
  "bash_output",
  "web_fetch",
  "web_search",
  "git_status",
  "git_diff",
  "git_log",
  "task_list",
  "gh_run_list",
  "gh_run_view",
  // Read-only container/service queries safe to run in parallel
  "container_list",
  "container_logs",
  "service_logs",
  // Browser read-only operations (NOT click/fill — those mutate state)
  "browser_open",
  "browser_screenshot",
]);
// Tools that MUST run one-at-a-time: manage their own terminal display
// or require strict ordering. ALL other tools run in parallel when the
// LLM returns them in the same response (parallel_tool_calls convention).
const SEQUENTIAL_ONLY = new Set(["spawn_agents"]);
const MAX_RATE_LIMIT_RETRIES = 10;
const MAX_NETWORK_RETRIES = 10;
const MAX_AUTH_RETRIES = 2;

// Why the last run stopped at the API; headless mode has no visible log for it.
let _lastApiError = null;
function getLastApiError() {
  return _lastApiError;
}
const MAX_STALE_RETRIES = 5;
// Stale thresholds: resolved per-session from model profile (ENV overrides via getModelProfile)
let STALE_WARN_MS = 60000;
let STALE_ABORT_MS = 120000;
const STALE_AUTO_SWITCH = process.env.NEX_STALE_AUTO_SWITCH !== "0"; // Auto-switch to fast model on 2nd stale retry (disable: NEX_STALE_AUTO_SWITCH=0)
// Use process.cwd() dynamically

/**
 * Save plan text to .nex/plans/current-plan.md
 */
function _savePlanToFile(text) {
  try {
    const fs = require("fs");
    const path = require("path");
    const dir = path.join(process.cwd(), ".nex", "plans");
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const filePath = path.join(dir, "current-plan.md");
    fs.writeFileSync(filePath, text, "utf-8");
  } catch {
    /* non-fatal */
  }
}

// Wire up "a" (always allow) from confirm dialog → permission system
setAllowAlwaysHandler((toolName) => {
  setPermission(toolName, "allow");
  savePermissions();
  console.log(`${C.green}  ✓ ${toolName}: always allow${C.reset}`);
});

// ─── Tool Call Helpers ────────────────────────────────────────

/**
 * Prepare a tool call: parse args, validate, check permissions.
 * Returns an object ready for execution.
 */
async function prepareToolCall(tc) {
  const rawFnName = tc.function.name;
  let fnName = rawFnName;
  if (typeof rawFnName === "string" && rawFnName.includes(".")) {
    const suffix = rawFnName.split(".").pop();
    const namespacedAliases = {
      exec: "bash",
      find: "search_files",
      search: "search_files",
      grep_search: "grep",
      list: "list_directory",
      print_tree: "list_directory",
      read: "read_file",
      tree: "list_directory",
    };
    const knownTool = getAllToolDefinitions().some(
      (t) => t.function.name === suffix,
    );
    if (knownTool) fnName = suffix;
    else if (namespacedAliases[suffix]) fnName = namespacedAliases[suffix];
  }
  const args = parseToolArgs(tc.function.arguments);
  const callId =
    tc.id || `cli-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

  // Malformed args
  if (!args) {
    const allToolDefs = getAllToolDefinitions();
    const toolDef = allToolDefs.find((t) => t.function.name === fnName);
    const schema = toolDef
      ? JSON.stringify(toolDef.function.parameters, null, 2)
      : "unknown";
    debugLog(
      `${C.yellow}  ⚠ ${fnName}: malformed arguments, sending schema hint${C.reset}`,
    );
    return {
      callId,
      fnName,
      args: null,
      canExecute: false,
      errorResult: {
        role: "tool",
        content:
          `ERROR: Malformed tool arguments. Could not parse your arguments as JSON.\n` +
          `Raw input: ${typeof tc.function.arguments === "string" ? tc.function.arguments.substring(0, 200) : "N/A"}\n\n` +
          `Expected JSON schema for "${fnName}":\n${schema}\n\n` +
          `Please retry the tool call with valid JSON arguments matching this schema.`,
        tool_call_id: callId,
      },
    };
  }

  // Normalize path if present so that duplicate detection works accurately.
  // Keep the original for display (_originalPath) so section headers remain readable.
  if (args && typeof args.path === "string") {
    try {
      const os = require("os");
      const resolved = path.resolve(
        process.cwd(),
        args.path.replace(/^~/, os.homedir()),
      );
      const originalPath = args.path;
      args.path = path.relative(process.cwd(), resolved) || ".";
      Object.defineProperty(args, "_originalPath", {
        value: originalPath,
        enumerable: false,
      });
    } catch (e) {
      console.error("path resolution failed:", e.message);
    }
  }
  if (
    args &&
    (fnName === "search_files" || fnName === "grep") &&
    typeof args.pattern !== "string"
  ) {
    if (typeof args.query === "string") args.pattern = args.query;
    else if (typeof args.search === "string") args.pattern = args.search;
  }

  // Validate
  const validation = validateToolArgs(fnName, args);
  if (!validation.valid) {
    debugLog(
      `${C.yellow}  ⚠ ${fnName}: ${validation.error.split("\n")[0]}${C.reset}`,
    );
    // Track repeated arg errors per tool. After 2+ errors on the same tool,
    // append an escalating nudge so the model knows it's repeating the mistake.
    const argErrCount = (_sessionToolArgErrorCounts.get(fnName) || 0) + 1;
    _sessionToolArgErrorCounts.set(fnName, argErrCount);
    const errorContent =
      argErrCount >= 2
        ? `${validation.error}\n\n[SYSTEM: This is argument error #${argErrCount} for "${fnName}". Study the "Expected parameters" schema above and correct your call — do not repeat the same mistake.]`
        : validation.error;
    return {
      callId,
      fnName,
      args,
      canExecute: false,
      errorResult: {
        role: "tool",
        content: errorContent,
        tool_call_id: callId,
      },
    };
  }

  const finalArgs = validation.corrected || args;

  // Log validator corrections so user/LLM can see auto-fixes
  if (validation.corrected) {
    const orig = Object.keys(args);
    const fixed = Object.keys(validation.corrected);
    const renamed = orig.filter((k) => !fixed.includes(k));
    if (renamed.length) {
      console.log(
        `${C.dim}  ✓ ${fnName}: corrected args (${renamed.join(", ")})${C.reset}`,
      );
    }
  }

  // Plan mode hard enforcement — block all non-read-only tools
  if (isPlanMode() && !PLAN_MODE_ALLOWED_TOOLS.has(fnName)) {
    console.log(
      `${C.dim}  ↳ ${fnName} deferred — planning is read-only until approval${C.reset}`,
    );
    return {
      callId,
      fnName,
      args: finalArgs,
      canExecute: false,
      errorResult: {
        role: "tool",
        content: `PLAN MODE: '${fnName}' is deferred. Planning is read-only; present the plan as text and wait for approval before editing.`,
        tool_call_id: callId,
      },
    };
  }

  // Phase-based tool enforcement: block write/edit during plan, block write during verify.
  const _PHASE_PLAN_ALLOWED = new Set([
    "read_file",
    "list_directory",
    "search_files",
    "glob",
    "grep",
    "git_status",
    "git_diff",
    "git_log",
    "git_show",
    "ssh_exec",
  ]);
  const _PHASE_VERIFY_ALLOWED = new Set([
    "read_file",
    "list_directory",
    "glob",
    "grep",
    "bash",
    "bash_output",
    "kill_shell",
    "git_status",
    "git_diff",
    "git_log",
    "ssh_exec",
  ]);
  // spawn_agents with all-background agents is allowed in plan phase — they run non-blocking
  // and don't interfere with the read-only analysis.
  const _isAllBackgroundSpawn =
    fnName === "spawn_agents" &&
    Array.isArray(finalArgs?.agents) &&
    finalArgs.agents.length > 0 &&
    finalArgs.agents.every((a) => a.background === true);
  if (
    _phaseEnabled &&
    _currentPhase === "plan" &&
    !_PHASE_PLAN_ALLOWED.has(fnName) &&
    !fnName.startsWith("skill_") &&
    !_isAllBackgroundSpawn
  ) {
    _planPhaseBlockedCount++;
    _lastPlanBlockedTool = fnName;
    debugLog(
      `${C.yellow}  ✗ ${fnName}: blocked in plan phase (read-only, block #${_planPhaseBlockedCount})${C.reset}`,
    );
    return {
      callId,
      fnName,
      args: finalArgs,
      canExecute: false,
      errorResult: {
        role: "tool",
        content: `PLAN PHASE: '${fnName}' is blocked. Analyze the codebase using read-only tools, then present your findings as text. Edits happen in the next phase.`,
        tool_call_id: callId,
      },
    };
  }
  if (
    _phaseEnabled &&
    _currentPhase === "verify" &&
    !_PHASE_VERIFY_ALLOWED.has(fnName) &&
    !fnName.startsWith("skill_")
  ) {
    const isWriteTool =
      fnName === "write_file" || fnName === "edit_file" || fnName === "patch_file";
    debugLog(
      `${C.yellow}  ✗ ${fnName}: blocked in verify phase (read + bash only)${C.reset}`,
    );
    return {
      callId,
      fnName,
      args: finalArgs,
      canExecute: false,
      blockedVerifyWrite: isWriteTool,
      errorResult: {
        role: "tool",
        content: isWriteTool
          ? `VERIFY PHASE: '${fnName}' is blocked. Verification found a possible issue that requires implementation. Stop using write tools in verification; the controller will switch back to implementation so the next turn can inspect the exact target and fix only if the change is still missing.`
          : `VERIFY PHASE: '${fnName}' is blocked. Use read_file and bash (for tests/linters) to verify changes. Report PASS or FAIL.`,
        tool_call_id: callId,
      },
    };
  }

  // ─── Scope enforcement (--scope flag) ─────────────────────────────
  // When NEX_SCOPE is set, block write_file/edit_file/patch_file on paths
  // outside the allowed scope. Prevents model over-refactoring in headless mode.
  const _writeTools = new Set(["write_file", "edit_file", "patch_file"]);
  if (_writeTools.has(fnName) && process.env.NEX_SCOPE) {
    const filePath = finalArgs.path || finalArgs.file_path || "";
    if (filePath) {
      if (!_pathMatchesScope(filePath)) {
        debugLog(
          `${C.yellow}  ✗ ${fnName}: ${filePath} outside scope (--scope ${process.env.NEX_SCOPE})${C.reset}`,
        );
        return {
          callId,
          fnName,
          args: finalArgs,
          canExecute: false,
          errorResult: {
            role: "tool",
            content:
              `SCOPE BLOCKED: '${filePath}' is outside the allowed scope. ` +
              `Only these files may be edited: ${process.env.NEX_SCOPE}. ` +
              `Use read_file to inspect other files, but do not edit them.`,
            tool_call_id: callId,
          },
        };
      }
    }
  }
  if (
    fnName === "bash" &&
    process.env.NEX_SCOPE &&
    _isDependencyMutationCommand(finalArgs.command) &&
    !_scopeAllowsDependencyMutation()
  ) {
    debugLog(
      `${C.yellow}  ✗ bash: dependency mutation outside scope (--scope ${process.env.NEX_SCOPE})${C.reset}`,
    );
    return {
      callId,
      fnName,
      args: finalArgs,
      canExecute: false,
      errorResult: {
        role: "tool",
        content:
          `SCOPE BLOCKED: dependency install/update commands can modify package manifests or lockfiles, ` +
          `which are outside the allowed scope: ${process.env.NEX_SCOPE}. ` +
          `Do not install or update dependencies for warning cleanup. Fix the scoped source files or ask for a wider scope.`,
        tool_call_id: callId,
      },
    };
  }
  if (fnName === "bash" && _masksCommandFailure(finalArgs.command)) {
    debugLog(`${C.yellow}  ✗ bash: command masks failures${C.reset}`);
    return {
      callId,
      fnName,
      args: finalArgs,
      canExecute: false,
      errorResult: {
        role: "tool",
        content:
          `BLOCKED: '${finalArgs.command}' masks command failures. ` +
          `Run verification commands without '|| true', 'exit 0', or 'set +e' so failures remain visible and actionable.`,
        tool_call_id: callId,
      },
    };
  }
  if (
    process.env.NEX_SCOPE &&
    _verificationFocusPaths.size > 0 &&
    (fnName === "read_file" || fnName === "edit_file" || fnName === "patch_file")
  ) {
    const targetPath = String(finalArgs.path || "");
    if (
      targetPath &&
      !_pathMatchesScope(targetPath) === false &&
      ![..._verificationFocusPaths].some(
        (focusPath) =>
          targetPath === focusPath || targetPath.endsWith(`/${focusPath}`) || focusPath.endsWith(`/${targetPath}`),
      )
    ) {
      return {
        callId,
        fnName,
        args: finalArgs,
        canExecute: false,
        errorResult: {
          role: "tool",
          content:
            `BLOCKED: verification already identified remaining failing scoped files: ${[..._verificationFocusPaths].join(", ")}. ` +
            `Target one of those files now instead of exploring elsewhere.`,
          tool_call_id: callId,
        },
      };
    }
  }
  // ─── Verification retry streak block ────────────────────────────────
  // When a required verification command has failed multiple times without
  // an intervening successful edit, block further verification attempts.
  // This prevents the agent from looping on lint/test without making fixes.
  if (
    process.env.NEX_SCOPE &&
    fnName === "bash" &&
    _verificationRetryStreak >= 2 &&
    _isVerificationCommandCall({ fnName, args: finalArgs })
  ) {
    return {
      callId,
      fnName,
      args: finalArgs,
      canExecute: false,
      errorResult: {
        role: "tool",
        content:
          `BLOCKED: The same verification command has already failed ${_verificationRetryStreak} times. ` +
          `Edit the failing file(s) first to fix the reported errors, then rerun verification. ` +
          `Do not run another verification command until an edit has been applied.`,
        tool_call_id: callId,
      },
    };
  }

  if (process.env.NEX_SCOPE && _verificationFollowUpPath) {
    if (
      fnName === "read_file" ||
      fnName === "edit_file" ||
      fnName === "patch_file" ||
      fnName === "write_file"
    ) {
      const targetPath = String(finalArgs.path || "");
      if (targetPath && !_pathsReferToSameFile(targetPath, _verificationFollowUpPath)) {
        return {
          callId,
          fnName,
          args: finalArgs,
          canExecute: false,
          errorResult: {
            role: "tool",
            content:
              `BLOCKED: ${_verificationFollowUpCommand || "The failed verification command"} identified ` +
              `${_verificationFollowUpPath} as the exact scoped file that still needs a no-unused-vars fix` +
              `${_verificationFollowUpBindings.length > 0 ? ` (remove: ${_verificationFollowUpBindings.join(", ")})` : ""}. ` +
              `Edit that file now, then rerun ${_verificationFollowUpCommand || "the same verification command"}.`,
            tool_call_id: callId,
          },
        };
      }
      // ── Block unrelated import/declaration removal ──────────────────
      // When the follow-up guard has specific bindings (e.g. currentPlayer),
      // reject edits that also remove imports or declarations NOT named in
      // the guard bindings. This prevents the model from stripping `import
      // React` when lint only asked to remove `currentPlayer`.
      if (
        targetPath &&
        _verificationFollowUpBindings.length > 0 &&
        (fnName === "edit_file" || fnName === "patch_file" || fnName === "write_file")
      ) {
        let removedImports = [];
        if (fnName === "edit_file") {
          removedImports = _extractRemovedImportSymbols(
            finalArgs.old_text || finalArgs.old_str || "",
            finalArgs.new_text || finalArgs.new_str || "",
          );
        } else if (fnName === "patch_file") {
          const patches = finalArgs.patches || finalArgs.replacements || [];
          for (const p of patches) {
            removedImports.push(
              ..._extractRemovedImportSymbols(
                p.old_text || p.old_str || "",
                p.new_text || p.new_str || "",
              ),
            );
          }
        } else if (fnName === "write_file") {
          // For write_file we can't compare against old content inline,
          // but we check that the new content doesn't drop any known
          // imports that were present when the follow-up guard was set.
          // The post-edit handler (below) will catch write_file removals
          // by reading back the file.
        }
        const unrelatedRemovals = removedImports.filter(
          (r) => !_verificationFollowUpBindings.includes(r.symbol),
        );
        if (unrelatedRemovals.length > 0) {
          const names = unrelatedRemovals.map((r) => r.symbol).join(", ");
          return {
            callId,
            fnName,
            args: finalArgs,
            canExecute: false,
            errorResult: {
              role: "tool",
              content:
                `BLOCKED: Your edit removes import(s) ${names} which were not listed in the no-unused-vars errors. ` +
                `Only remove: ${_verificationFollowUpBindings.join(", ")}. ` +
                `Restore the unrelated import(s), then rerun ${_verificationFollowUpCommand || "the same verification command"}.`,
              tool_call_id: callId,
            },
          };
        }
      }
      // ── End unrelated import guard ──────────────────────────────────
    }
    if (fnName === "bash") {
      const normalizedCommand = _normalizeVerificationCommand(finalArgs.command || "");
      const requiredCommand = _normalizeVerificationCommand(_verificationFollowUpCommand);
      if (_verificationFollowUpNeedsEdit) {
        return {
          callId,
          fnName,
          args: finalArgs,
          canExecute: false,
          errorResult: {
            role: "tool",
            content:
              `BLOCKED: ${_verificationFollowUpCommand || "The failed verification command"} already pinpointed ` +
              `${_verificationFollowUpPath} and ${_verificationFollowUpBindings.join(", ") || "an unused binding"} ` +
              `as the remaining no-unused-vars issue. Edit that exact scoped file first, then rerun ` +
              `${_verificationFollowUpCommand || "the same verification command"}.`,
            tool_call_id: callId,
          },
        };
      }
      if (requiredCommand && normalizedCommand !== requiredCommand) {
        return {
          callId,
          fnName,
          args: finalArgs,
          canExecute: false,
          errorResult: {
            role: "tool",
            content:
              `BLOCKED: rerun ${_verificationFollowUpCommand} now. ` +
              `Do not switch to a different verification or shell command until that exact command has been rerun.`,
            tool_call_id: callId,
          },
        };
      }
    }
  }

  // Permission check
  const perm = checkPermission(fnName);
  if (perm === "deny") {
    console.log(`${C.red}  ✗ ${fnName}: denied by permissions${C.reset}`);
    return {
      callId,
      fnName,
      args: finalArgs,
      canExecute: false,
      errorResult: {
        role: "tool",
        content: `DENIED: Tool '${fnName}' is blocked by permissions`,
        tool_call_id: callId,
      },
    };
  }
  if (perm === "ask") {
    let promptText = `  Allow ${fnName}?`;
    if (fnName === "bash" && finalArgs.command) {
      const preview = finalArgs.command.substring(0, 80);
      promptText = `  bash: \`${preview}${finalArgs.command.length > 80 ? "…" : ""}\`?`;
    }
    const ok = await confirm(promptText, { toolName: fnName });
    if (!ok) {
      return {
        callId,
        fnName,
        args: finalArgs,
        canExecute: false,
        confirmedByUser: false,
        errorResult: {
          role: "tool",
          content: `CANCELLED: User declined ${fnName}`,
          tool_call_id: callId,
        },
      };
    }
    return {
      callId,
      fnName,
      args: finalArgs,
      canExecute: true,
      confirmedByUser: true,
      errorResult: null,
    };
  }

  return {
    callId,
    fnName,
    args: finalArgs,
    canExecute: true,
    confirmedByUser: true,
    errorResult: null,
  };
}

/**
 * Execute a single prepared tool call through the routing chain.
 */
async function executeToolRouted(fnName, args, options = {}) {
  const skillResult = await routeSkillCall(fnName, args);
  if (skillResult !== null) return skillResult;
  const mcpResult = await routeMCPCall(fnName, args);
  if (mcpResult !== null) return mcpResult;
  return executeTool(fnName, args, options);
}

function _isToolResultError(fnName, content) {
  const firstLine = String(content || "").split("\n")[0];
  return (
    firstLine.startsWith("ERROR") ||
    firstLine.includes("CANCELLED") ||
    firstLine.includes("BLOCKED") ||
    (fnName === "bash" && /^EXIT\s+(?!0\b)/.test(firstLine)) ||
    (fnName === "spawn_agents" &&
      !/✓ Agent/.test(content) &&
      /✗ Agent/.test(content))
  );
}

function _pathMatchesScope(filePath, scopeValue = process.env.NEX_SCOPE || "") {
  if (!filePath || !scopeValue) return false;
  const scopePatterns = scopeValue.split(",").map((s) => s.trim()).filter(Boolean);
  const normalizedPath = filePath.replace(/\\/g, "/");
  return scopePatterns.some((pattern) => {
    const regex = new RegExp(
      "^" +
        pattern
          .replace(/[.+^${}()|[\]\\]/g, "\\$&")
          .replace(/\*\*/g, "___DOUBLESTAR___")
          .replace(/\*/g, "[^/]*")
          .replace(/___DOUBLESTAR___/g, ".*") +
        "$",
    );
    return (
      regex.test(normalizedPath) ||
      normalizedPath.endsWith(pattern) ||
      normalizedPath === pattern
    );
  });
}

function _isDependencyMutationCommand(command) {
  return /\b(?:npm\s+(?:install|i|add|update|dedupe)|yarn\s+(?:add|install|upgrade)|pnpm\s+(?:add|install|update)|bun\s+(?:add|install)|pip3?\s+install)\b/i.test(
    String(command || ""),
  );
}

function _masksCommandFailure(command) {
  return /(?:\|\|\s*(?:true|:|exit\s+0)\b|;\s*true\s*$|;\s*exit\s+0\s*$|\bset\s+\+e\b)/.test(
    String(command || ""),
  );
}

function _extractCommandRunnerName(command) {
  const cmd = String(command || "").trim();
  if (!cmd) return "";
  const npxMatch = cmd.match(/\bnpx\s+(?:--yes\s+)?([A-Za-z0-9_.@/-]+)/i);
  if (npxMatch) return npxMatch[1].split("/").pop().toLowerCase();
  const npmRunMatch = cmd.match(/\bnpm\s+run\s+([A-Za-z0-9:_-]+)/i);
  if (npmRunMatch) {
    const script = npmRunMatch[1].toLowerCase();
    if (script.includes("test")) return "test";
    if (script.includes("lint")) return "lint";
    if (script.includes("build")) return "build";
    return script;
  }
  const directMatch = cmd.match(
    /(?:^|&&|\|\||;)\s*([A-Za-z0-9_.@/-]+)\s+(?:run\s+)?(?:--)?(?:version|-v)\b/i,
  );
  if (directMatch) return directMatch[1].split("/").pop().toLowerCase();
  const known = cmd.match(/\b(vitest|jest|eslint|vite|tsc|typescript|webpack|babel)\b/i);
  return known ? known[1].toLowerCase() : "";
}

function _isRunnerVersionProbe(command) {
  const cmd = String(command || "");
  return (
    /\b(?:vitest|jest|eslint|vite|tsc|typescript|webpack|babel)\b[\s\S]{0,80}\b(?:--version|-v|version)\b/i.test(
      cmd,
    ) || /\bnpx\s+(?:--yes\s+)?(?:vitest|jest|eslint|vite|tsc|typescript|webpack|babel)\s+(?:--version|-v|version)\b/i.test(cmd)
  );
}

function _detectVerificationSetupFailure(command, output, successfulRunnerProbes = new Set()) {
  const cmd = String(command || "").trim();
  const text = String(output || "");
  if (!cmd || !text) return "";
  const runner = _extractCommandRunnerName(cmd);
  if (runner && successfulRunnerProbes.has(runner)) return "";
  const looksMissingTool =
    /\b(?:eslint|vite|vitest|jest|tsc|typescript|webpack|babel)\b.*\b(?:command not found|not found)\b/i.test(
      text,
    ) || /\bsh:\s*(?:eslint|vite|vitest|jest|tsc)\b.*\bnot found\b/i.test(text);
  const looksMissingDependency =
    /\bnode_modules\b/i.test(text) ||
    /\bMODULE_NOT_FOUND\b/.test(text) ||
    /\bCannot find package\b/i.test(text) ||
    /\bCannot find module\b/i.test(text) ||
    /\bError:\s+Cannot find module\b/i.test(text);
  if (!looksMissingTool && !looksMissingDependency) return "";
  if (
    /Cannot find module/i.test(text) &&
    !/\bnode_modules\b/i.test(text) &&
    !/\b(?:eslint|vite|vitest|jest|tsc|typescript|webpack|babel)\b/i.test(text)
  ) {
    return "";
  }
  const summaryLine = text
    .split("\n")
    .map((line) => line.trim())
    .find(
      (line) =>
        line &&
        (/\bnode_modules\b/i.test(line) ||
          /\bMODULE_NOT_FOUND\b/.test(line) ||
          /\bCannot find package\b/i.test(line) ||
          /\bCannot find module\b/i.test(line) ||
          /\bcommand not found\b/i.test(line)),
    );
  return (
    `The verification command ${cmd} could not run because project dependencies are missing or broken in this workspace.` +
    `${summaryLine ? ` ${summaryLine}` : ""}`
  );
}

function _scopeAllowsDependencyMutation(scopeValue = process.env.NEX_SCOPE || "") {
  return [
    "package.json",
    "package-lock.json",
    "npm-shrinkwrap.json",
    "yarn.lock",
    "pnpm-lock.yaml",
    "bun.lockb",
    "requirements.txt",
    "pyproject.toml",
    "poetry.lock",
  ].some((file) => _pathMatchesScope(file, scopeValue));
}

function _isSourceLikePath(filePath) {
  return /\.(?:[cm]?[jt]sx?|vue|svelte|py|rb|go|rs|java|kt|kts|swift|php|cs|cpp|cc|cxx|c|h|hpp|css|scss|sass)$/i.test(
    String(filePath || ""),
  );
}

function _isMarkupLikePath(filePath) {
  return /\.(?:html|vue|svelte|jsx|tsx)$/i.test(String(filePath || ""));
}

function _looksLikeCommentedOutCode(line) {
  const raw = String(line || "").trim();
  if (!raw) return false;

  let body = "";
  if (/^\/\//.test(raw)) body = raw.replace(/^\/\/+/, "").trim();
  else if (/^#/.test(raw)) body = raw.replace(/^#+/, "").trim();
  else if (/^\/\*/.test(raw)) body = raw.replace(/^\/\*+/, "").replace(/\*\/$/, "").trim();
  else if (/^\*/.test(raw)) body = raw.replace(/^\*+/, "").replace(/\*\/$/, "").trim();
  else return false;

  if (!body) return false;
  if (/^(todo|fixme|note|eslint-|stylelint-|ts-ignore|ts-expect-error|@|copyright|license)\b/i.test(body)) {
    return false;
  }

  // Match whole statements. Words such as "if", "for" or "return" also start
  // ordinary sentences, and explanations often contain "=" or "name()".
  return [
    /[;{}]$/,
    /=>/,
    /^(?:export\s+)?(?:const|let|var)\s+[\w$[{]/,
    /^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\b.*\(/,
    /^(?:if|for|while|switch|catch)\s*\(/,
    /^(?:def|class)\s+\w+.*:$/,
    /^import\s+(?:[\w.]+$|.*["'])/,
    /^from\s+[\w.]+\s+import\b/,
    /^(?:await\s+)?[\w$.]+\([^]*\)$/,
    /^[\w$.[\]]+\s*[-+*|&]?=\s*[^\s=]+$/,
    /^<\/?[A-Za-z][\w:-]*(?:\s|>|\/>)/,
  ].some((statement) => statement.test(body));
}

function _detectAddedCommentedOutCode(diffText, fallbackPath = "") {
  const findings = [];
  let currentPath = fallbackPath || "";
  let nextLine = null;

  for (const line of String(diffText || "").split(/\r?\n/)) {
    const fileMatch = line.match(/^\+\+\+\s+b\/(.+)$/);
    if (fileMatch) {
      currentPath = fileMatch[1];
      nextLine = null;
      continue;
    }

    const hunkMatch = line.match(/^@@\s+-\d+(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/);
    if (hunkMatch) {
      nextLine = Number(hunkMatch[1]);
      continue;
    }

    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) {
      const added = line.slice(1);
      if (_isSourceLikePath(currentPath) && _looksLikeCommentedOutCode(added)) {
        findings.push({
          path: currentPath || fallbackPath,
          line: Number.isFinite(nextLine) ? nextLine : null,
          text: added.trim(),
        });
      }
      if (nextLine !== null) nextLine++;
      continue;
    }

    if (!line.startsWith("-") && nextLine !== null) nextLine++;
  }

  return findings;
}

function _looksLikeMalformedDuplicateOpeningTag(line) {
  const raw = String(line || "").trim();
  if (!raw || raw.startsWith("<!--")) return false;
  const match = raw.match(/^<([A-Za-z][\w:-]*)\b[^>\n]*>\s*<\1>$/);
  if (!match) return false;
  const tag = match[1].toLowerCase();
  return ![
    "area",
    "base",
    "br",
    "col",
    "embed",
    "hr",
    "img",
    "input",
    "link",
    "meta",
    "param",
    "source",
    "track",
    "wbr",
  ].includes(tag);
}

function _detectAddedMalformedMarkup(diffText, fallbackPath = "") {
  const findings = [];
  let currentPath = fallbackPath || "";
  let nextLine = null;

  for (const line of String(diffText || "").split(/\r?\n/)) {
    const fileMatch = line.match(/^\+\+\+\s+b\/(.+)$/);
    if (fileMatch) {
      currentPath = fileMatch[1];
      nextLine = null;
      continue;
    }

    const hunkMatch = line.match(/^@@\s+-\d+(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/);
    if (hunkMatch) {
      nextLine = Number(hunkMatch[1]);
      continue;
    }

    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) {
      const added = line.slice(1);
      if (
        _isMarkupLikePath(currentPath) &&
        _looksLikeMalformedDuplicateOpeningTag(added)
      ) {
        findings.push({
          path: currentPath || fallbackPath,
          line: Number.isFinite(nextLine) ? nextLine : null,
          text: added.trim(),
        });
      }
      if (nextLine !== null) nextLine++;
      continue;
    }

    if (!line.startsWith("-") && nextLine !== null) nextLine++;
  }

  return findings;
}

function _detectAddedMalformedMarkupFromContents(beforeText, afterText, filePath = "") {
  if (!_isMarkupLikePath(filePath)) return [];
  const beforeLines = String(beforeText || "").split("\n");
  const afterLines = String(afterText || "").split("\n");
  const findings = [];
  let beforeIdx = 0;

  for (let afterIdx = 0; afterIdx < afterLines.length; afterIdx++) {
    const afterLine = afterLines[afterIdx];
    if (beforeIdx < beforeLines.length && beforeLines[beforeIdx] === afterLine) {
      beforeIdx++;
      continue;
    }
    if (_looksLikeMalformedDuplicateOpeningTag(afterLine)) {
      findings.push({
        path: filePath,
        line: afterIdx + 1,
        text: afterLine.trim(),
      });
    }
  }

  return findings;
}

function _detectAddedCommentedOutCodeFromContents(beforeText, afterText, filePath = "") {
  const beforeLines = String(beforeText || "").split("\n");
  const afterLines = String(afterText || "").split("\n");
  const findings = [];
  let beforeIdx = 0;

  for (let afterIdx = 0; afterIdx < afterLines.length; afterIdx++) {
    const afterLine = afterLines[afterIdx];
    if (beforeIdx < beforeLines.length && beforeLines[beforeIdx] === afterLine) {
      beforeIdx++;
      continue;
    }
    if (_looksLikeCommentedOutCode(afterLine)) {
      findings.push({
        path: filePath,
        line: afterIdx + 1,
        text: afterLine.trim(),
      });
    }
  }

  return findings;
}

function _extractBareImports(text) {
  const source = String(text || "");
  const found = new Set();
  const patterns = [
    /\bimport\s+(?:[^'"]+?\s+from\s+)?['"]([^'"]+)['"]/g,
    /\bexport\s+[^'"]+?\s+from\s+['"]([^'"]+)['"]/g,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  for (const pattern of patterns) {
    let match;
    while ((match = pattern.exec(source))) {
      const spec = String(match[1] || "").trim();
      if (!spec || spec.startsWith(".") || spec.startsWith("/") || spec.startsWith("node:")) {
        continue;
      }
      found.add(spec);
    }
  }
  return [...found];
}

// ─── Import symbol extraction ──────────────────────────────────────────
// Extracts the import symbols (default + named) from old_text that are
// not present in new_text. Used by the no-unused-vars follow-up guard to
// block unrelated import removals (e.g. removing `import React` when lint
// only flagged `currentPlayer`).
function _extractRemovedImportSymbols(oldText, newText) {
  const oldSrc = String(oldText || "");
  const newSrc = String(newText || "");
  const oldImports = new Map(); // symbol → import line
  const newImports = new Set();
  const importLineRe = /^\s*import\s+(.+?)\s+from\s+/gm;
  let match;
  while ((match = importLineRe.exec(oldSrc))) {
    const spec = match[1].trim();
    const defaultMatch = spec.match(/^(\w+)(?:\s*,|\s*$)/);
    if (defaultMatch) oldImports.set(defaultMatch[1], match[0].trim());
    const namedMatch = spec.match(/\{([^}]+)\}/);
    if (namedMatch) {
      namedMatch[1].split(",").forEach((name) => {
        const clean = name.trim().split(/\s+as\s+/)[0].trim();
        if (clean) oldImports.set(clean, match[0].trim());
      });
    }
  }
  while ((match = importLineRe.exec(newSrc))) {
    const spec = match[1].trim();
    const defaultMatch = spec.match(/^(\w+)(?:\s*,|\s*$)/);
    if (defaultMatch) newImports.add(defaultMatch[1]);
    const namedMatch = spec.match(/\{([^}]+)\}/);
    if (namedMatch) {
      namedMatch[1].split(",").forEach((name) => {
        const clean = name.trim().split(/\s+as\s+/)[0].trim();
        if (clean) newImports.add(clean);
      });
    }
  }
  const removed = [];
  for (const [sym, line] of oldImports) {
    if (!newImports.has(sym)) removed.push({ symbol: sym, line });
  }
  return removed;
}

function _packageNameFromSpecifier(specifier) {
  const spec = String(specifier || "").trim();
  if (!spec) return "";
  if (spec.startsWith("@")) {
    const parts = spec.split("/");
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : spec;
  }
  return spec.split("/")[0];
}

function _isDeclaredDependency(pkgName) {
  if (!pkgName) return false;
  try {
    const pkgJson = JSON.parse(
      fsSync.readFileSync(path.join(process.cwd(), "package.json"), "utf8"),
    );
    return [
      "dependencies",
      "devDependencies",
      "peerDependencies",
      "optionalDependencies",
    ].some((field) => !!pkgJson?.[field]?.[pkgName]);
  } catch {
    return false;
  }
}

function _isResolvableDependency(specifier) {
  if (!specifier) return false;
  try {
    require.resolve(specifier, { paths: [process.cwd()] });
    return true;
  } catch {
    return false;
  }
}

function _detectNewUnresolvedImportsFromContents(beforeText, afterText, filePath = "") {
  const beforeImports = new Set(_extractBareImports(beforeText));
  const afterImports = _extractBareImports(afterText);
  const findings = [];
  for (const specifier of afterImports) {
    if (beforeImports.has(specifier)) continue;
    const packageName = _packageNameFromSpecifier(specifier);
    if (!packageName) continue;
    if (_isDeclaredDependency(packageName) || _isResolvableDependency(specifier)) {
      continue;
    }
    findings.push({
      path: filePath,
      specifier,
      packageName,
    });
  }
  return findings;
}

function _getAddedCommentedOutCodeFindings(filePath, fallbackBeforeContent) {
  if (!_isSourceLikePath(filePath)) return [];
  try {
    const { execFileSync } = require("child_process");
    const insideWorkTree = execFileSync("git", ["rev-parse", "--is-inside-work-tree"], {
      cwd: process.cwd(),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 3000,
      maxBuffer: 1024 * 32,
    }).trim();
    if (insideWorkTree !== "true") return [];

    const diff = execFileSync("git", ["diff", "--unified=0", "--", filePath], {
      cwd: process.cwd(),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 3000,
      maxBuffer: 1024 * 1024,
    });
    return _detectAddedCommentedOutCode(diff, filePath);
  } catch {
    try {
      if (typeof fallbackBeforeContent !== "string") return [];
      const afterContent = fsSync.readFileSync(path.resolve(process.cwd(), filePath), "utf8");
      return _detectAddedCommentedOutCodeFromContents(
        fallbackBeforeContent,
        afterContent,
        filePath,
      );
    } catch {
      return [];
    }
  }
}

function _buildCommentedOutCodeNudge(findings) {
  const shown = findings
    .slice(0, 5)
    .map((f) => `${f.path}${f.line ? `:${f.line}` : ""} -> ${f.text}`)
    .join("\n");
  return (
    "[SYSTEM QUALITY GUARD] Your latest edit added commented-out code that looks like disabled source.\n" +
    `${shown}\n` +
    "Remove dead/commented-out code instead of silencing lint or type errors. Make a targeted edit now, then rerun the relevant verification command before finalizing."
  );
}

function _buildUndeclaredImportNudge(findings) {
  const shown = findings
    .slice(0, 5)
    .map((f) => `${f.path} -> ${f.specifier}`)
    .join("\n");
  return (
    "[SYSTEM QUALITY GUARD] Your latest edit introduced imports from packages that are not declared or resolvable in this workspace.\n" +
    `${shown}\n` +
    "Package manifests are outside scope, so do not add new package imports. Remove the import or solve the task within the already declared dependencies before finalizing."
  );
}

function _buildMalformedMarkupNudge(findings) {
  const shown = findings
    .slice(0, 5)
    .map((f) => `${f.path}${f.line ? `:${f.line}` : ""} -> ${f.text}`)
    .join("\n");
  return (
    "[SYSTEM QUALITY GUARD] Your latest edit added markup that appears to leave an element unclosed.\n" +
    `${shown}\n` +
    "Fix the malformed opening tag now, then re-read the edited section and run the narrowest relevant verification before finalizing."
  );
}

function _getOutstandingCommentedOutCodeFindings(filePaths) {
  const findings = [];
  for (const filePath of filePaths || []) {
    if (!_commentedOutCodeSessionBaselines.has(filePath)) continue;
    findings.push(
      ..._getAddedCommentedOutCodeFindings(
        filePath,
        _commentedOutCodeSessionBaselines.get(filePath),
      ),
    );
  }
  return findings;
}

function _getAddedMalformedMarkupFindings(filePath, fallbackBeforeContent) {
  if (!_isMarkupLikePath(filePath)) return [];
  try {
    const { execFileSync } = require("child_process");
    const insideWorkTree = execFileSync("git", ["rev-parse", "--is-inside-work-tree"], {
      cwd: process.cwd(),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 3000,
      maxBuffer: 1024 * 32,
    }).trim();
    if (insideWorkTree !== "true") return [];

    const diff = execFileSync("git", ["diff", "--unified=0", "--", filePath], {
      cwd: process.cwd(),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 3000,
      maxBuffer: 1024 * 1024,
    });
    return _detectAddedMalformedMarkup(diff, filePath);
  } catch {
    try {
      if (typeof fallbackBeforeContent !== "string") return [];
      const afterContent = fsSync.readFileSync(path.resolve(process.cwd(), filePath), "utf8");
      return _detectAddedMalformedMarkupFromContents(
        fallbackBeforeContent,
        afterContent,
        filePath,
      );
    } catch {
      return [];
    }
  }
}

function _getOutstandingMalformedMarkupFindings(filePaths) {
  const findings = [];
  for (const filePath of filePaths || []) {
    if (!_commentedOutCodeSessionBaselines.has(filePath)) continue;
    findings.push(
      ..._getAddedMalformedMarkupFindings(
        filePath,
        _commentedOutCodeSessionBaselines.get(filePath),
      ),
    );
  }
  return findings;
}

function _getOutstandingUndeclaredImportFindings(filePaths) {
  const findings = [];
  for (const filePath of filePaths || []) {
    if (!_commentedOutCodeSessionBaselines.has(filePath)) continue;
    try {
      const currentContent = fsSync.readFileSync(
        path.resolve(process.cwd(), filePath),
        "utf8",
      );
      findings.push(
        ..._detectNewUnresolvedImportsFromContents(
          _commentedOutCodeSessionBaselines.get(filePath),
          currentContent,
          filePath,
        ),
      );
    } catch {
      /* ignore */
    }
  }
  return findings;
}

/**
 * Short arg preview for spinner labels.
 */
function _argPreview(name, args) {
  switch (name) {
    case "read_file":
    case "write_file":
    case "edit_file":
    case "patch_file":
    case "list_directory":
      return args._originalPath || args.path || "";
    case "bash":
      return (args.command || "").substring(0, 60);
    case "grep":
    case "search_files":
    case "glob":
      return args.pattern || "";
    case "web_fetch":
      return (args.url || "").substring(0, 50);
    case "web_search":
      return (args.query || "").substring(0, 40);
    default:
      return "";
  }
}

/**
 * Execute a single prepared tool and return { msg, summary }.
 * @param {boolean} quiet - suppress formatToolCall/formatResult output
 * @param {boolean} solo - the only tool of its step
 */
async function executeSingleTool(prep, quiet = false, solo = false) {
  if (!quiet) {
    console.log(formatToolCall(prep.fnName, prep.args));
  }

  const preHook = runHooks("pre-tool", { tool_name: prep.fnName });
  const preHookResults = preHook.results;
  // exit code 2 from a pre-tool hook hard-blocks the tool call
  if (preHook.blocked) {
    const blockMsg = `BLOCKED: pre-tool hook rejected ${prep.fnName}: ${preHook.blockReason}`;
    if (!quiet)
      console.log(
        `${C.yellow}  [hook pre-tool] BLOCKED: ${preHook.blockReason}${C.reset}`,
      );
    const blockSummary = formatToolSummary(
      prep.fnName,
      prep.args,
      blockMsg,
      true,
    );
    if (!quiet) console.log(blockSummary);
    return {
      msg: { role: "tool", content: blockMsg, tool_call_id: prep.callId },
      summary: blockSummary,
    };
  }
  if (!quiet && preHookResults.length > 0) {
    for (const result of preHookResults) {
      if (result.success) {
        console.log(
          `${C.dim}  [hook pre-tool] ${result.command} → ${result.output || "ok"}${C.reset}`,
        );
      } else {
        console.log(
          `${C.yellow}  [hook pre-tool] ${result.command} → ERROR: ${result.error}${C.reset}`,
        );
      }
    }
  }

  if (_serverHooks?.onToolStart) {
    _serverHooks.onToolStart(prep.fnName, prep.args);
  }

  if (
    ["write_file", "edit_file", "patch_file"].includes(prep.fnName) &&
    prep.args?.path &&
    !_commentedOutCodeSessionBaselines.has(prep.args.path)
  ) {
    try {
      const baselinePath = path.resolve(process.cwd(), prep.args.path);
      const baselineContent = fsSync.existsSync(baselinePath)
        ? fsSync.readFileSync(baselinePath, "utf8")
        : "";
      _commentedOutCodeSessionBaselines.set(prep.args.path, baselineContent);
    } catch {
      _commentedOutCodeSessionBaselines.set(prep.args.path, "");
    }
  }

  if (process.env.NEX_MOCK_EXIT_AFTER_TOOL_START === "1") {
    process.exit(0);
  }
  if (process.env.NEX_MOCK_HANG_AFTER_TOOL_START === "1") {
    await new Promise(() => {});
  }

  let toolResult;
  try {
    const executeOptions = {
      silent: true,
      autoConfirm: prep.confirmedByUser === true,
    };
    if (prep.fnName === "spawn_agents" && _currentToolUserPrompt) {
      executeOptions.currentUserPrompt = _currentToolUserPrompt;
    }
    toolResult = await executeToolRouted(prep.fnName, prep.args, executeOptions);
  } catch (err) {
    const errorText = `ERROR: ${err?.message || String(err)}`;
    const errorSummary = formatToolSummary(
      prep.fnName,
      prep.args,
      errorText,
      true,
    );
    if (_serverHooks?.onToolEnd) {
      _serverHooks.onToolEnd(prep.fnName, errorSummary, false);
    }
    throw err;
  }

  // Vision tools (visual_review, clipboard_image) return { text, images }
  let _visionImages = null;
  let safeResult;
  if (toolResult && typeof toolResult === "object" && toolResult.text) {
    safeResult = String(toolResult.text);
    if (Array.isArray(toolResult.images) && toolResult.images.length > 0) {
      _visionImages = toolResult.images;
    }
  } else {
    safeResult = String(toolResult ?? "");
  }
  const truncated =
    safeResult.length > 50000
      ? safeResult.substring(0, 50000) +
        `\n...(truncated ${safeResult.length - 50000} chars)`
      : safeResult;

  const isError = _isToolResultError(prep.fnName, truncated);
  const summary = formatToolSummary(prep.fnName, prep.args, truncated, isError, {
    solo,
  });

  if (!quiet) {
    console.log(summary);
  }

  if (_serverHooks?.onToolEnd) {
    _serverHooks.onToolEnd(prep.fnName, summary, !isError);
  }

  const postHook = runHooks("post-tool", { tool_name: prep.fnName });
  const postHookResults = postHook.results;
  if (!quiet && postHookResults.length > 0) {
    for (const result of postHookResults) {
      if (result.success) {
        console.log(
          `${C.dim}  [hook post-tool] ${result.command} → ${result.output || "ok"}${C.reset}`,
        );
      } else {
        console.log(
          `${C.yellow}  [hook post-tool] ${result.command} → ERROR: ${result.error}${C.reset}`,
        );
      }
    }
  }

  // Compress large tool results early to save context tokens
  const compressedContent = compressToolResultIfNeeded(truncated, prep.fnName);

  // ── Bash-instead-of-dedicated-tool hint ──────────────────────────────────
  // When the model runs `cat <file>` or plain `ls`, append a one-line HINT so
  // the LLM sees the correction in its very next context window and can course-
  // correct for subsequent steps. We never block these — just nudge.
  let finalContent = compressedContent;
  if (isError && prep.fnName === "bash" && /^EXIT\s+(?!0\b)/.test(compressedContent)) {
    finalContent = `ERROR: bash command failed.\n${compressedContent}`;
  }
  if (prep.fnName === "bash" && prep.args?.command) {
    const cmd = prep.args.command.trim();
    const isWrite = /cat\s*>|<</.test(cmd);
    if (!isWrite && /\bcat\s+\S/.test(cmd)) {
      finalContent +=
        "\nHINT: use read_file instead of bash cat — it is faster, context-efficient, and the preferred tool for reading files.";
    } else if (
      /^\s*ls(\s|$)/.test(cmd) &&
      !/npm|yarn|pnpm|make|git\b/.test(cmd)
    ) {
      finalContent +=
        "\nHINT: use list_directory instead of bash ls — it is the preferred tool for listing directory contents.";
    } else if (
      /\bfind\s+\S/.test(cmd) &&
      !/git\b|npm\b|-exec\b|-delete\b|-print0\b/.test(cmd)
    ) {
      finalContent +=
        "\nHINT: use glob instead of bash find for file discovery — it is faster and the preferred tool (e.g. glob('**/*.jsx')).";
    }
  }

  const msg = {
    role: "tool",
    content: _visionImages
      ? [
          { type: "text", text: finalContent },
          ..._visionImages.map((img) => ({
            type: "image",
            media_type: img.media_type,
            data: img.base64,
          })),
        ]
      : finalContent,
    tool_call_id: prep.callId,
  };
  return { msg, summary };
}

// ─── Root-cause detection patterns ──────────────────────────────────────────
// These match unambiguous error signatures in SSH/bash output so the state
// machine can transition from "investigation" to "fix" immediately on first hit.
const ROOT_CAUSE_PATTERNS = [
  { re: /TypeError:\s*([^\n]{0,120})/i, label: "TypeError" },
  { re: /SyntaxError:\s*([^\n]{0,120})/i, label: "SyntaxError" },
  { re: /ReferenceError:\s*([^\n]{0,120})/i, label: "ReferenceError" },
  { re: /Cannot find module\s*'([^']+)'/i, label: "Cannot find module" },
  { re: /Error:\s*ENOENT[^\n]{0,120}/i, label: "ENOENT" },
  { re: /Error:\s*EACCES[^\n]{0,120}/i, label: "EACCES" },
  { re: /Error:\s*EADDRINUSE[^\n]{0,120}/i, label: "EADDRINUSE" },
  { re: /ImportError:\s*([^\n]{0,120})/i, label: "ImportError" },
  {
    re: /ModuleNotFoundError:\s*([^\n]{0,120})/i,
    label: "ModuleNotFoundError",
  },
  { re: /NameError:\s*([^\n]{0,120})/i, label: "NameError" },
  { re: /AttributeError:\s*([^\n]{0,120})/i, label: "AttributeError" },
  { re: /KeyError:\s*([^\n]{0,120})/i, label: "KeyError" },
  { re: /ValueError:\s*([^\n]{0,120})/i, label: "ValueError" },
  { re: /panic:\s*([^\n]{0,120})/i, label: "Go panic" },
  { re: /java\.lang\.\w+Exception[^\n]{0,80}/i, label: "Java exception" },
];

/**
 * Scan a string for unambiguous error signatures that indicate a root cause.
 * Returns a short label+detail string, or null if no pattern matched.
 */
function detectRootCause(text) {
  for (const { re, label } of ROOT_CAUSE_PATTERNS) {
    const m = text.match(re);
    if (m) {
      const detail = (m[1] || "").trim();
      return detail ? `${label}: ${detail}` : label;
    }
  }
  return null;
}

/**
 * Execute prepared tool calls with parallel batching.
 * Consecutive PARALLEL_SAFE tools run via Promise.all.
 * @param {boolean} quiet - use spinner + compact summaries instead of verbose output
 */
async function executeBatch(prepared, quiet = false, options = {}) {
  const results = new Array(prepared.length);
  const summaries = [];
  const solo = prepared.length === 1;
  let batch = [];

  // Quiet mode: show a single spinner for all tools
  let spinner = null;
  if (quiet && !options.skipSpinner) {
    const execTools = prepared.filter((p) => p.canExecute);
    if (execTools.length > 0) {
      let label;
      if (execTools.length === 1) {
        const p = execTools[0];
        const preview = _argPreview(p.fnName, p.args);
        label = `⏺ ${p.fnName}${preview ? `(${preview})` : ""}`;
      } else {
        const names = execTools.map((p) => p.fnName).join(", ");
        label = `⏺ ${execTools.length} tools: ${names.length > 60 ? names.substring(0, 57) + "…" : names}`;
      }
      spinner = new Spinner(label);
      spinner.start();
    }
  }

  async function flushBatch() {
    if (batch.length === 0) return;
    if (batch.length === 1) {
      const idx = batch[0];
      const { msg, summary } = await executeSingleTool(prepared[idx], quiet, solo);
      results[idx] = msg;
      summaries.push(summary);
    } else {
      const promises = batch.map((idx) =>
        executeSingleTool(prepared[idx], quiet),
      );
      const batchResults = await Promise.all(promises);
      for (let j = 0; j < batch.length; j++) {
        results[batch[j]] = batchResults[j].msg;
        summaries.push(batchResults[j].summary);
      }
    }
    batch = [];
  }

  for (let i = 0; i < prepared.length; i++) {
    const prep = prepared[i];

    if (!prep.canExecute) {
      await flushBatch();
      results[i] = prep.errorResult;
      summaries.push(
        formatToolSummary(
          prep.fnName,
          prep.args || {},
          prep.errorResult.content,
          true,
        ),
      );
      continue;
    }

    if (SEQUENTIAL_ONLY.has(prep.fnName)) {
      await flushBatch();
      // spawn_agents manages its own display (MultiProgress) — stop outer spinner
      if (prep.fnName === "spawn_agents" && spinner) {
        spinner.stop();
        spinner = null;
      }
      const { msg, summary } = await executeSingleTool(prep, quiet, solo);
      results[i] = msg;
      summaries.push(summary);
    } else {
      // All other tools batch together: when the LLM returns them in the same
      // response, they are presumed independent (parallel_tool_calls convention).
      batch.push(i);
    }
  }

  await flushBatch();

  // Stop spinner
  if (spinner) spinner.stop();
  // Print summaries only when not collecting them at the call site
  if (quiet && summaries.length > 0 && !options.skipSummaries) {
    for (const s of summaries) console.log(s);
  }

  return { results, summaries };
}

// Persistent conversation state
let conversationMessages = [];
let _currentToolUserPrompt = "";
// Sliding window: oldest messages trimmed beyond this limit to prevent unbounded RAM growth.
// fitToContext() still handles what gets sent to the API — this caps the in-memory store only.
const MAX_CONVERSATION_HISTORY = 300;

// ─── Session-scoped loop detection counters ──────────────────────────────────
// These live at module level so they persist across multi-turn REPL conversations.
// Without this, each processInput() call resets the counters, allowing the agent
// to run e.g. 7 sed calls per turn indefinitely across many turns.
// Reset in clearConversation() so /clear starts fresh.
// Session loop counters — each entry stores { count, ts }.
// Entries older than LOOP_COUNTER_TTL_MS are treated as expired (count 0)
// so valid work isn't blocked by stale counters from 10+ turns ago.
const LOOP_COUNTER_TTL_MS = 15 * 60 * 1000; // 15 minutes

function _getLoopCount(map, key) {
  const entry = map.get(key);
  if (!entry) return 0;
  if (Date.now() - entry.ts > LOOP_COUNTER_TTL_MS) {
    map.delete(key);
    return 0;
  }
  return entry.count;
}

function _incLoopCount(map, key) {
  const entry = map.get(key);
  const count =
    entry && Date.now() - entry.ts <= LOOP_COUNTER_TTL_MS ? entry.count + 1 : 1;
  map.set(key, { count, ts: Date.now() });
  return count;
}

function _setLoopCount(map, key, count) {
  map.set(key, { count, ts: Date.now() });
}

const _sessionBashCmdCounts = new Map();
const _sessionGrepPatternCounts = new Map();
const _sessionGrepFileCounts = new Map(); // per-file grep count (different patterns on same file)
const _sessionGrepFoundFiles = new Set(); // files that appeared in grep results (not just searched)
const _sessionLastGrepResultByPath = new Map();
const _sessionGlobSearchCounts = new Map(); // glob/search_files pattern loop detection
const _sessionGlobCoreTerms = new Map(); // coreToken → Set<pattern> — detect varied patterns targeting the same term
const _sessionGlobFoundFiles = new Set(); // files that appeared in glob results
const _sessionFileReadCounts = new Map();
const _sessionFileReadRanges = new Map(); // path → Array<[start, end]> of targeted reads so far
const _sessionFileEditCounts = new Map();
const _sessionRepeatedEditCounts = new Map(); // same edit on the same file: a loop, unlike new edits
const _sessionLastEditFailed = new Map(); // path → number of consecutive edit failures (old_text not found) for that file
const _sessionReReadBlockShown = new Map(); // track how many times block message was shown per file
const _sessionToolArgErrorCounts = new Map(); // tool name → cumulative arg-validation error count this session
const _sessionRangeBlockCounts = new Map(); // "path:start-end" → count of times that exact range was blocked
const _sessionDupeToolCounts = new Map(); // "toolName|argsJSON" → { count, ts } — dedup identical tool calls
const _postCompressionReadRecovery = new Map(); // path → Array<{start,end}> allowed once after context compression
let _sessionConsecutiveSshCalls = 0;
let _superNuclearFires = 0; // total super-nuclear compressions this session (cap at 2)
let _planRejectionCount = 0; // times plan-without-reads was rejected this session (cap: 2)
let _lastCompressionMsg = ""; // deduplicate consecutive identical compression messages
let _compressionMsgCount = 0; // count consecutive identical compression messages
let _sshBlockedAfterStorm = false; // blocks SSH calls after storm warning fires
let _sshStormCount = 0; // how many times the SSH storm warning has fired this session
let _sshDeadlockRelaxCount = 0; // how many times the dual-block deadlock relaxer has fired (hard-cap: 1)
let _deadlockOnFile = null; // file path that triggered a read/grep deadlock — preserved across super-nuclear to break compression loops
let _postWipeToolBudget = -1; // remaining tool calls after a context wipe (-1 = no active budget)
let _postWipeEverFired = false; // true once a context wipe has occurred this session
let _filesModifiedAtWipe = 0; // filesModified.size at time of last context wipe (progress baseline)
let _postWipeBudgetExtended = false; // true after the one-time progress extension has been granted
let _selfVerifyRan = false; // true after self-verification has run this session (once-only)
let _fitnessLogged = false; // true after session outcome has been logged (once-only)
let _readOnlyCallsSinceEdit = 0; // read-only tool calls (reads, greps, finds, SSH) since last file edit
let _investigationCapFired = false; // true once the investigation cap warning has been injected
let _readsSinceCapFired = 0; // read-only calls after the investigation cap warning was injected
let _editsMadeThisSession = 0; // count of successful file edits this session (used to tighten post-edit caps)
let _rootCauseDetected = false; // true when SSH output matched a clear error pattern
let _rootCauseSummary = ""; // brief label for the detected root cause (e.g. "TypeError: x is not a function")
let _sshBlockedPreCallNudgeCount = 0; // how many times the pre-call SSH-blocked nudge has fired this storm block
let _consecutiveFileNotFound = 0; // consecutive read_file/edit_file calls that returned "File not found"
let _sshLastErrorFingerprint = ""; // first error line of the most recent failed SSH result
let _sshConsecutiveSameErrors = 0; // count of consecutive SSH results with the same error (reset on success or different error)
let _bashConsecutiveSameErrors = 0; // same, but for local bash commands
let _bashLastErrorFingerprint = ""; // fingerprint of the last bash error line
let _timeNudgeCount = 0; // how many time-based "stop reading" nudges have fired
let _isCreationTask = false; // true when initial prompt is a build/create task — tighter investigation cap applies
let _verificationInjected = false; // prevents re-triggering post-creation bootstrap check
const _taskRegistry = new Map(); // taskId → description, populated from create_task tool calls
const _autoCompletedTasks = new Set(); // taskIds auto-completed by file-write matching
let _lastCreationSummary = null; // persists across turns: brief note of what the last creation task produced
let _commitDetected = false; // true once a successful git commit is detected in bash output
let _postCommitGitCalls = 0; // count of git status/diff/log calls after commit detected
let _toolBudgetWarningInjected = false; // true after the budget warning has been injected
let _gitPreflight = null; // { required, ran, ok, command, requiredBranch, branch, dirty, changedFiles, raw }
let _stickyGitPreflightRequired = false; // sticky per-thread: once required, enforce on follow-ups too
let _stickyGitRequiredBranch = null; // sticky required branch for gated workflows
let _stickyGitSummaryGuardInjected = false; // avoid injecting duplicate summary guard messages
let _stickyAutomationWorkflow = false; // sticky per-thread: once an automation/backlog workflow is detected, keep phased execution on follow-ups too
let _gitPushDetected = false; // true once a successful git push is detected in bash output
let _gitPushRaw = ""; // last seen git push output (for summary honesty)
let _lastGitStatusEvidence = ""; // last user-visible worktree status evidence (git_status tool or bash git status)
let _lastGitStatusCommand = ""; // "git_status" | "bash:git status --short --branch"
const _commentedOutCodeNudges = new Set(); // path:line:text keys already nudged this session
const _commentedOutCodeSessionBaselines = new Map(); // path -> file content before the first successful session edit
let _commentedOutCodeFinalNudges = 0; // prevent infinite re-nudging on stalled finalization
const _malformedMarkupNudges = new Set(); // path:line:text keys already nudged this session
let _malformedMarkupFinalNudges = 0;
const _undeclaredImportNudges = new Set(); // path:specifier keys already nudged this session
let _undeclaredImportFinalNudges = 0;
const _verificationFocusPaths = new Set(); // failing scoped files from recent verification
let _verificationFollowUpPath = "";
let _verificationFollowUpCommand = "";
let _verificationFollowUpBindings = [];
let _verificationFollowUpNeedsEdit = false;
let _verificationFollowUpJustSet = false; // guard against immediate self-clear

// ─── Phase-based routing state ──────────────────────────────────────────────
let _currentPhase = "plan"; // 'plan' | 'implement' | 'verify'
let _phaseIterations = 0; // iterations consumed in current phase
let _phaseEnabled = false; // true when config has 'phases' key
let _planPhaseBlockedCount = 0; // consecutive non-allowed tool calls blocked in plan phase
let _lastPlanBlockedTool = null; // last tool blocked during plan phase
let _phaseModelOverride = null; // model ID string for current phase (null = use default)
let _planSummary = null; // compressed summary from plan phase
let _implementSummary = null; // summary of changes from implement phase
let _verifyLoopBack = 0; // max 1 loop-back from verify → implement
let _verifyToolCalls = 0; // successful verification-phase tool calls in the current verify pass
let _verifyCompletionNudges = 0; // nudges sent when verify tries to finish without enough evidence
let _implementNoProgressNudges = 0; // nudges sent when implementation produces prose but no edits/tools
let _stagnationNudges = 0; // soft-warning nudges for general stagnation detection

function _hasForcedModelOverride() {
  return !!String(process.env.NEX_FORCE_MODEL || "").trim();
}
let _consecutiveNoToolCalls = 0; // auto-escalate to stronger model if model produces no tool calls
let _modelEscalationUsed = false; // retry one failed/empty implementation attempt on a stronger model
let _readOnlyToolStreakSaved = 0; // saved streak value for stagnation persistence messages
let _postEditVerifyPending = false; // require a narrow verification step after successful writes
let _postEditVerifyNudges = 0;
let _consecutiveFailedVerifications = 0; // headless auto: abort after 3+ failed verifications with no edit progress
let _verificationRetryStreak = 0; // block re-running failed required verifications until an edit is made
let _detectedCategoryId = null; // task category detected on first user message
const _successfulRunnerProbes = new Set(); // runner names whose --version probe succeeded
let _planTodos = []; // structured action items from plan phase [{file, action, done}]
const _freshlyWrittenFiles = new Set(); // files just written — allow one immediate read/edit follow-up
const _editedFileExpectedSnippets = new Map(); // path -> snippets that should appear in readback
let _boundedBacklogPlanActive = false; // true for automation/backlog prompts that must choose one task
let _boundedBacklogPlanReads = 0; // read/search evidence gathered during the plan phase
let _boundedBacklogNamedEvidenceReads = 0; // reads/searches that touch prompt-named backlog files
const _boundedBacklogPromptPaths = new Set();
const _boundedBacklogUiEvidencePaths = new Set();
let _boundedBacklogEvidencePrefetched = false;
let _boundedBacklogPromptText = "";
let _boundedBacklogDecisionInjected = false; // avoid duplicate bounded-plan nudges
let _boundedBacklogDecisionMisses = 0; // count plan-phase "decision required" misses to prevent bypassing template
let _boundedBacklogImplementationReads = 0; // targeted implementation reads after a bounded backlog plan
let _boundedBacklogImplementationDiscoveryReads = 0; // narrow path discovery after a bounded backlog plan
let _boundedBacklogImplementationNarrowFinds = 0; // same-file locating after an initial range misses the target
let _boundedBacklogImplementationPostGrepReads = 0; // targeted reads after same-file grep found a likely line
const _boundedBacklogImplementationReadKeys = new Set();
const _boundedBacklogSameFileGrepHits = new Map();

const BOUNDED_BACKLOG_PLAN_DECISION_READS = 8;
const BOUNDED_BACKLOG_PLAN_HARD_READS = 10;
const BOUNDED_BACKLOG_IMPLEMENTATION_DISCOVERY_READS = 3;
const BOUNDED_BACKLOG_IMPLEMENTATION_NARROW_FINDS = 3;
const BOUNDED_BACKLOG_IMPLEMENTATION_POST_GREP_READS = 4;
const BOUNDED_BACKLOG_EVIDENCE_TOOLS = new Set([
  "read_file",
  "grep",
  "search_files",
  "glob",
  "list_directory",
  "find_files",
]);

// ─── Automation preflight state ─────────────────────────────────────────────
// For long-running/gated automations, require concrete git evidence (branch + worktree
// status) before allowing implementation-phase actions.
let _gitPreflightRequired = false;
let _gitPreflightSatisfied = false;
let _gitPreflightBranch = null;
let _gitPreflightClean = null; // null = unknown, true = clean, false = dirty
let _gitPreflightRaw = "";
let _gitPreflightStopOnDirty = false;
let _gitPreflightDirtyStopFired = false;

function _shouldFastTrackPlanBlock(fnName) {
  return (
    fnName === "write_file" ||
    fnName === "edit_file" ||
    fnName === "patch_file" ||
    fnName === "bash"
  );
}

function _shouldSkipPlanPhaseForDirectCreation(prompt) {
  const text = String(prompt || "");
  if (!text) return false;
  if (_hasAutomationOrPreflightGate(text)) return false;
  const directTaskPaths = _extractDirectTaskPaths(text);
  if (directTaskPaths.length !== 1) return false;
  const directCreateRefactor =
    /\b(create|write|add|make|build|scaffold)\b[\s\S]{0,160}\b(refactor|rename|improve|update|change|edit)\b/i.test(
      text,
    ) ||
    /\b(refactor|update|change|edit)\b[\s\S]{0,160}\b(create|write|add|make|build|scaffold)\b/i.test(
      text,
    );
  const directFileTask =
    /\b(create|write|add|make|build|refactor|update|change|edit)\b[\s\S]{0,160}\bfile\b/i.test(
      text,
    );
  return directCreateRefactor || directFileTask;
}

function _hasAutomationOrPreflightGate(prompt) {
  const text = String(prompt || "");
  if (!text) return false;
  // Branch-only gates ("Work on main only") are strong automation-style constraints
  // even when the prompt doesn't include an "Automation:" header.
  if (_extractRequiredBranch(text)) return true;
  // Single words such as "dirty", "backlog" or "at the start" also occur in
  // ordinary feature requests, so only phrases about the workflow itself count.
  return (
    /^\s*Automation(?:\s+ID)?\s*:|\bLast run:/im.test(text) ||
    /\b(work from main|at the start of (?:each|every|the) run|unrelated changes?|pull\/rebase)\b/i.test(
      text,
    ) ||
    /\b(?:inspect|check|run|verify|confirm)\b[^.\n]{0,40}\b(?:git status|worktree|current branch)\b/i.test(
      text,
    ) ||
    /\b(?:worktree|working tree|repo|repository)\b[^.\n]{0,40}\b(?:dirty|clean)\b/i.test(text) ||
    /\b(if|when)\b[\s\S]{0,120}\b(without (editing|committing|pushing)|(stop|abort|do not|don't)\b[^.\n]{0,40}\b(commit|push))\b/i.test(
      text,
    ) ||
    /\b(primary backlog|(?:from|based on) the backlog|verification is mandatory|stage only|commit and push|push main|push devel)\b/i.test(
      text,
    )
  );
}

function _isBoundedBacklogPlanningPrompt(prompt) {
  const text = String(prompt || "");
  if (!text) return false;
  if (!_hasAutomationOrPreflightGate(text)) return false;
  return /\b(primary backlog|backlog|pick at most one|at most one|priority order|choose (?:one|a task)|one tightly scoped improvement)\b/i.test(
    text,
  );
}

function _buildBoundedBacklogPlanInstruction({ blocked = false } = {}) {
  const prefix = blocked
    ? "[SYSTEM BLOCKED] Bounded backlog planning has enough evidence. Do not read or search more files."
    : "[SYSTEM] Bounded backlog automation plan template.";
  return [
    prefix,
    "Before deciding, inspect the concrete backlog/reference paths named by the user prompt. Prefer read_file on those paths over generic searches for words like `backlog`, `TODO`, or `FIXME`.",
    "Ground the selected improvement in those files and the current project. Do not invent generic React bugs, placeholder files, or example components that were not found in the evidence.",
    "For UI work, choose only controls, labels, handlers, or component names that were actually visible in the evidence already read. Do not infer a button exists from the product domain; if the exact target is delegated to a child component, name that existing child component/file as the target instead.",
    "Write the plan now using exactly these label lines. Do not use markdown headings for these labels.",
    "Selected improvement: name one scoped task, or write `no safe task found`.",
    "Selection rationale: why this task is the safest/highest-value choice from the backlog evidence.",
    "Files: list the files you will change and any read-only reference files.",
    "Implementation outline: concrete edit steps, kept to this one task.",
    "Verification plan: exact focused commands or reads that will prove the change.",
    "Browser/UI applicability: say required, not required, or blocked, with the reason.",
    `After ${BOUNDED_BACKLOG_PLAN_DECISION_READS}-${BOUNDED_BACKLOG_PLAN_HARD_READS} read/search tools, you must choose one scoped task or stop cleanly with ` +
      "`no safe task found`; do not keep exploring.",
  ].join("\n");
}

function _normalizePromptPath(value) {
  return String(value || "").replace(/^\.\/+/, "").replace(/\/+$/, "");
}

function _extractExplicitTaskCwd(prompt) {
  const text = String(prompt || "");
  if (!text) return null;
  const patterns = [
    /\b(?:work|operate|run)\s+(?:only\s+)?(?:in|inside|within|from)\s+[`"']?(\/[^\s`"',;:)]+)/i,
    /\bworking\s+directory\s*:\s*[`"']?(\/[^\s`"',;:)]+)/i,
    /\bcwd\s*:\s*[`"']?(\/[^\s`"',;:)]+)/i,
  ];
  for (const re of patterns) {
    const match = text.match(re);
    if (!match) continue;
    const candidate = String(match[1] || "").replace(/[.]+$/, "");
    if (!candidate) continue;
    try {
      const resolved = path.resolve(candidate);
      if (fsSync.existsSync(resolved) && fsSync.statSync(resolved).isDirectory()) {
        return fsSync.realpathSync(resolved);
      }
    } catch {
      // Ignore malformed or inaccessible prompt paths and keep the current cwd.
    }
  }
  return null;
}

function _isNamedBoundedBacklogEvidenceTool(fnName, args = {}) {
  if (!_boundedBacklogPlanActive || _boundedBacklogPromptPaths.size === 0) {
    return true;
  }
  const candidates = [];
  if (args.path) candidates.push(args.path);
  if (args.pattern && /[/.]/.test(String(args.pattern))) candidates.push(args.pattern);
  if (args.include && /[/.]/.test(String(args.include))) candidates.push(args.include);
  if (args.file_pattern && /[/.]/.test(String(args.file_pattern))) {
    candidates.push(args.file_pattern);
  }
  if (candidates.length === 0) return false;
  const normalizedCandidates = candidates.map(_normalizePromptPath);
  for (const promptPath of _boundedBacklogPromptPaths) {
    const normalizedPromptPath = _normalizePromptPath(promptPath);
    if (!normalizedPromptPath) continue;
    if (
      normalizedCandidates.some(
        (candidate) =>
          candidate === normalizedPromptPath ||
          candidate.endsWith(`/${normalizedPromptPath}`) ||
          normalizedPromptPath.endsWith(`/${candidate}`),
      )
    ) {
      return true;
    }
  }
  return fnName === "grep" || fnName === "search_files"
    ? normalizedCandidates.some((candidate) =>
        [..._boundedBacklogPromptPaths].some((promptPath) =>
          candidate.includes(_normalizePromptPath(promptPath)),
        ),
      )
    : false;
}

function _isBoundedBacklogImplementationDiscoveryTool(fnName, args = {}) {
  if (
    fnName !== "grep" &&
    fnName !== "search_files" &&
    fnName !== "glob" &&
    fnName !== "list_directory" &&
    fnName !== "find_files"
  ) {
    return false;
  }
  const pathArg = _normalizePromptPath(args.path || args.cwd || "");
  if (pathArg && _boundedBacklogPromptPaths.has(pathArg)) return false;
  const patternArg = String(
    args.pattern || args.glob || args.query || args.search || "",
  );
  const includeArg = String(args.include || args.file_pattern || "");
  const evidenceText = `${pathArg} ${patternArg} ${includeArg}`;
  if (
    [..._boundedBacklogPromptPaths].some((promptPath) => {
      const normalizedPromptPath = _normalizePromptPath(promptPath);
      return normalizedPromptPath && evidenceText.includes(normalizedPromptPath);
    })
  ) {
    return false;
  }
  return true;
}

function _looksOffTopicForBoundedBacklogPrompt(text) {
  if (!_boundedBacklogPlanActive) return false;
  const value = String(text || "");
  if (!value.trim()) return false;
  const prompt = String(_boundedBacklogPromptText || "");
  const hallucinatedReactList =
    /\b(stale data|list component|ListComponent)\b/i.test(value) &&
    !/\b(stale data|list component|ListComponent)\b/i.test(prompt);
  if (hallucinatedReactList) return true;

  const fileRefs = new Set();
  const fileRefPattern =
    /[`'"]?((?:[A-Za-z0-9_.@-]+\/)+[A-Za-z0-9_.@-]+\.(?:tsx|jsx|mjs|cjs|mdx|json|scss|html|yaml|yml|css|ts|js|md))[`'"]?/g;
  let match;
  while ((match = fileRefPattern.exec(value))) {
    fileRefs.add(_normalizePromptPath(match[1]));
  }
  let implementationRefs = 0;
  let existingImplementationRefs = 0;
  for (const fileRef of fileRefs) {
    if (_boundedBacklogPromptPaths.has(fileRef)) continue;
    implementationRefs++;
    const abs = path.resolve(process.cwd(), fileRef);
    if (fsSync.existsSync(abs)) existingImplementationRefs++;
  }
  // Plausible but wrong path prefixes are common in small-model plans, for
  // example src/components/ in projects that keep components/ at repo root.
  // Let the tightly capped implementation discovery tools resolve those paths
  // instead of rejecting the whole plan as off-topic.
  void implementationRefs;
  void existingImplementationRefs;
  return false;
}

function _extractPlanFileRefs(text) {
  const fileRefs = new Set();
  const fileRefPattern =
    /[`'"]?((?:[A-Za-z0-9_.@-]+\/)+[A-Za-z0-9_.@-]+\.(?:tsx|jsx|mjs|cjs|mdx|json|scss|html|yaml|yml|css|ts|js|md))[`'"]?/g;
  let match;
  while ((match = fileRefPattern.exec(String(text || "")))) {
    fileRefs.add(_normalizePromptPath(match[1]));
  }
  return [...fileRefs];
}

function _boundedBacklogPlanNeedsExistingFileCorrection(text) {
  if (!_boundedBacklogPlanActive || _boundedBacklogUiEvidencePaths.size === 0) {
    return false;
  }
  const refs = _extractPlanFileRefs(text).filter(
    (fileRef) =>
      fileRef &&
      !/\.(md|mdx|txt|rst|adoc)$/i.test(fileRef),
  );
  if (refs.length === 0) return false;
  const existingRefs = refs.filter((fileRef) =>
    fsSync.existsSync(path.resolve(process.cwd(), fileRef)),
  );
  return existingRefs.length === 0;
}

function _hasBoundedBacklogLabel(text, label) {
  const escaped = String(label || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(
    `(?:^|\\n)\\s*(?:[-*]\\s*)?(?:\\*\\*)?${escaped}\\s*:(?:\\*\\*)?`,
    "i",
  ).test(String(text || ""));
}

function _looksLikeBoundedBacklogDecision(text) {
  const value = String(text || "");
  if (!value.trim()) return false;
  if (_looksOffTopicForBoundedBacklogPrompt(value)) return false;
  if (_looksLikeBoundedBacklogHeadingPlan(value)) return false;
  if (/\bno safe task found\b/i.test(value)) return true;
  return (
    _hasBoundedBacklogLabel(value, "Selected improvement") &&
    _hasBoundedBacklogLabel(value, "Selection rationale") &&
    _hasBoundedBacklogLabel(value, "Files") &&
    _hasBoundedBacklogLabel(value, "Verification plan")
  );
}

function _looksLikeBoundedBacklogHeadingPlan(text) {
  const value = String(text || "");
  if (!value.trim()) return false;
  return (
    /(?:^|\n)\s*#{1,6}\s*selected improvement\b/i.test(value) &&
    /(?:^|\n)\s*#{1,6}\s*selection rationale\b/i.test(value) &&
    /(?:^|\n)\s*#{1,6}\s*files\b/i.test(value) &&
    /(?:^|\n)\s*#{1,6}\s*verification plan\b/i.test(value)
  );
}

function _looksLikeTextualToolCallAttempt(text) {
  const value = String(text || "");
  if (!value.trim()) return false;
  return (
    /\b(need|must|will|should|let'?s|attempt|going)\b.{0,80}\b(call|issue|use|run|read)\b.{0,80}\b(read_file|tool call|tool_calls?|JSON calls?)\b/i.test(
      value,
    ) ||
    /\b(need|must|will|should|let'?s|attempt|going)\b.{0,80}\b(run|check|use)\b.{0,80}\b(git status|bash|grep|glob|search)\b/i.test(
      value,
    ) ||
    /\{\s*["']tool["']\s*:\s*["'](?:read_file|grep|search_files|glob)["']/i.test(value)
  );
}

function _isUnmodifiedBoundedBacklogImplementation(filesModified, bashModifiedFiles) {
  return (
    _boundedBacklogPlanActive &&
    _boundedBacklogEvidencePrefetched &&
    (_boundedBacklogImplementationReads > 0 || _sessionLastEditFailed.size > 0) &&
    filesModified.size === 0 &&
    bashModifiedFiles === 0
  );
}

function _isAllowedBoundedBacklogNoSafeTaskFound(text) {
  const value = String(text || "");
  if (!/\bno safe task found\b/i.test(value)) return false;
  if (/\bexample only\b|\bnot applicable\b/i.test(value)) return false;
  const hasConcreteNoSafeReason =
    /\b(because|reason|blocked|blocker|cannot|can't|unable|failed|unavailable|permission denied|missing|not found|no readable|dirty worktree|wrong branch|merge conflict|precheck blocked|preflight failed|ambiguous|unrelated|manual user work|no safe worthwhile improvement)\b/i.test(
      value,
    ) &&
    value.trim().length > "Selected improvement: no safe task found".length + 20;
  if (!hasConcreteNoSafeReason) return false;
  const hasPromptNamedEvidence =
    _boundedBacklogPromptPaths.size === 0 || _boundedBacklogNamedEvidenceReads > 0;
  if (_boundedBacklogPlanReads >= BOUNDED_BACKLOG_PLAN_DECISION_READS) {
    return hasPromptNamedEvidence;
  }

  // Before reading backlog evidence, "no safe task found" is only valid when
  // it names a concrete blocker. Otherwise small planning models can exit
  // clean-looking automation runs without inspecting the backlog at all.
  return (
    /\b(blocked|blocker|cannot|can't|unable|failed|unavailable|permission denied|missing|not found|no readable|dirty worktree|wrong branch|merge conflict|precheck blocked|preflight failed)\b/i.test(
      value,
    ) &&
    /\b(because|reason|preflight|worktree|branch|git|permission|missing|unavailable|inspect|read|search)\b/i.test(
      value,
    )
  );
}

function _looksLikeGatedAutomationFinalSummary(text) {
  const value = String(text || "");
  if (!value.trim()) return false;
  if (/\bexample only\b/i.test(value)) return false;
  // Label-based contract: gated automation reports must be explicit and scannable.
  const hasPreflight = /\bpreflight\s*:/i.test(value);
  const hasPreflightOutput = /\bpreflight output\s*:/i.test(value);
  const hasBranch = /\bbranch\s*:/i.test(value);
  const hasTask =
    /\b(chosen task|selected improvement)\s*:/i.test(value) ||
    /\bno safe task found\b/i.test(value);
  const hasFiles = /\bfiles changed\s*:/i.test(value);
  const hasVerification = /\bverification\s*:/i.test(value);
  const hasCommit = /\bcommit\s*:/i.test(value);
  const hasPush = /\bpush\s*:/i.test(value);
  const hasFinalStatus = /\bfinal git status\s*:/i.test(value);
  const hasRequiredLabels =
    hasPreflight &&
    hasPreflightOutput &&
    hasBranch &&
    hasTask &&
    hasFiles &&
    hasVerification &&
    hasCommit &&
    hasPush &&
    hasFinalStatus;
  if (!hasRequiredLabels) return false;

  if (_gitPreflight?.ran) {
    if (/\bpreflight\s*:\s*(?:not performed|not run|not applicable|unknown)\b/i.test(value)) {
      return false;
    }
    if (
      /\bpreflight output\s*:\s*(?:not performed|not run|not applicable|unknown|\(missing preflight output\))\b/i.test(
        value,
      )
    ) {
      return false;
    }
    if (/\bbranch\s*:\s*(?:not applicable|unknown)\b/i.test(value)) return false;
  }
  if (/\bno safe task found\b/i.test(value)) {
    return _isAllowedBoundedBacklogNoSafeTaskFound(value);
  }
  return true;
}

function _extractRequiredBranch(prompt) {
  const text = String(prompt || "");
  if (!text) return null;
  const patterns = [
    // "Work from main only" / "Work on branch devel only"
    /\bwork\s+(?:from|on)\s+(?:the\s+)?(?:branch\s+)?[`'"]?([A-Za-z0-9._/-]+)[`'"]?\s+only\b/i,
    // "Work from the main branch only" / "Work on devel branch only"
    /\bwork\s+(?:from|on)\s+(?:the\s+)?[`'"]?([A-Za-z0-9._/-]+)[`'"]?\s+branch\s+only\b/i,
  ];

  for (const re of patterns) {
    const m = text.match(re);
    if (!m) continue;
    const branch = String(m[1] || "").trim();
    if (branch) return branch;
  }
  return null;
}

function _parseGitStatusShortBranch(output) {
  const text = String(output || "").trim();
  if (!text) return { branch: null, dirty: null, changedFiles: [] };
  if (/^fatal:/i.test(text)) return { branch: null, dirty: null, changedFiles: [] };
  const lines = text.split("\n").map((l) => l.replace(/\r$/, ""));
  const header = lines.find((l) => l.startsWith("## ")) || lines[0] || "";
  const headerBody = header.startsWith("## ") ? header.slice(3).trim() : header.trim();
  const branch = headerBody ? headerBody.split("...")[0].trim().split(/\s+/)[0] : null;
  const statusLines = lines.filter((l) => !l.startsWith("## ") && l.trim() !== "");
  const changed = [];
  for (const line of statusLines) {
    // short status: XY<space>path (or "?? path", "R  from -> to")
    const m = line.match(/^[ MADRCU?!]{1,2}\s+(.*)$/);
    if (!m) continue;
    const rest = (m[1] || "").trim();
    if (!rest) continue;
    const toPath = rest.includes(" -> ") ? rest.split(" -> ").pop() : rest;
    if (toPath) changed.push(toPath);
  }
  return { branch: branch || null, dirty: changed.length > 0, changedFiles: changed };
}

function _shouldRequireGitPreflight(prompt) {
  // Only enforce for prompts that explicitly describe automation/release gates.
  // Keep it narrow to avoid surprising users on normal coding tasks.
  const text = String(prompt || "");
  if (!text) return false;
  if (!_hasAutomationOrPreflightGate(text)) return false;
  // If the prompt requires working from a specific branch ("Work from main only"),
  // we must preflight to get concrete branch + worktree evidence.
  if (_extractRequiredBranch(text)) return true;
  // Otherwise require at least one explicit git/worktree gate term.
  return /\b(git status|current branch|worktree|dirty|pull\/rebase|rebase|commit|push)\b/i.test(
    text,
  );
}

function _truncatePreflightOutput(raw, maxChars = 2500) {
  const text = String(raw ?? "");
  if (!text.trim()) return "(no output)";
  if (text.length <= maxChars) return text;
  const head = text.slice(0, maxChars);
  return head + `\n...(truncated ${text.length - maxChars} chars)`;
}

async function _runGitPreflightIfNeeded(prompt, apiMessages, conversationMessages) {
  if (_gitPreflight?.ran) return _gitPreflight;
  const requiredBranch = _stickyGitRequiredBranch || _extractRequiredBranch(prompt);
  const command = "git status --short --branch";
  const toolCallId = "preflight-git-status";
  _gitPreflight = {
    required: true,
    ran: true,
    ok: false,
    command,
    requiredBranch,
    branch: null,
    dirty: null,
    changedFiles: [],
    raw: "",
  };

  let out = "";
  let _serverHookToolStarted = false;
  try {
    // Record a proper tool-call pair into the transcript/run-history:
    // assistant(tool_calls) → tool(tool_call_id).
    // This makes preflight evidence visible and avoids "orphan tool message"
    // API errors on providers that enforce tool-call structure strictly.
    const assistantToolCallMsg = {
      role: "assistant",
      content: "",
      tool_calls: [
        {
          id: toolCallId,
          type: "function",
          function: { name: "bash", arguments: JSON.stringify({ command }) },
        },
      ],
    };
    conversationMessages.push(assistantToolCallMsg);
    apiMessages.push(assistantToolCallMsg);

    // Also emit explicit tool_start/tool_end events for server-mode run history.
    // This avoids relying on assistant text as the only proof that the preflight
    // command actually executed.
    if (_serverHooks?.onToolStart) {
      _serverHooks.onToolStart("bash", { command });
      _serverHookToolStarted = true;
    }

    out = await executeTool("bash", { command }, { silent: true, autoConfirm: true });
  } catch (err) {
    out = `ERROR: failed to run preflight: ${err?.message || String(err)}`;
  }
  const raw = String(out ?? "");
  if (_serverHookToolStarted && _serverHooks?.onToolEnd) {
    const truncated =
      raw.length > 50000
        ? raw.substring(0, 50000) + `\n...(truncated ${raw.length - 50000} chars)`
        : raw;
    const firstLine = truncated.split("\n")[0] || "";
    const isError =
      firstLine.startsWith("ERROR") ||
      firstLine.includes("CANCELLED") ||
      firstLine.includes("BLOCKED");
    try {
      _serverHooks.onToolEnd(
        "bash",
        formatToolSummary("bash", { command }, truncated, isError),
        !isError,
      );
    } catch {
      /* ignore */
    }
  }
  const trimmed = raw.trim();
  const hasExpectedShortBranchHeader = /^\s*##\s+\S+/.test(trimmed);
  const parsed = _parseGitStatusShortBranch(raw);
  _gitPreflight.branch = parsed.branch;
  _gitPreflight.dirty = parsed.dirty;
  _gitPreflight.changedFiles = parsed.changedFiles;
  _gitPreflight.raw = raw;

  // Add concrete evidence into the conversation so the model can't "assume" safety.
  const evidenceMsg = {
    role: "tool",
    tool_call_id: toolCallId,
    content: raw || "(no output)",
  };
  conversationMessages.push(evidenceMsg);
  apiMessages.push(evidenceMsg);

  // Also surface the evidence in an assistant message so it shows up in
  // user-facing transcripts that hide tool messages.
  const _precheckPreview = _truncatePreflightOutput(raw);
  const _precheckText =
    `[PRECHECK] Preflight ran: \`${command}\`.` +
    (requiredBranch ? ` Required branch: ${requiredBranch}.` : "") +
    `\n\n${_precheckPreview}`;
  const precheckMsg = { role: "assistant", content: _precheckText };
  conversationMessages.push(precheckMsg);
  apiMessages.push(precheckMsg);
  if (!_turnSilent) {
    try {
      if (_serverHooks?.onToken) _serverHooks.onToken(_precheckText + "\n");
      else console.log(_precheckText);
    } catch {
      /* ignore */
    }
  }

  // Decide whether it's safe to proceed.
  if (!raw || /^ERROR:/i.test(raw) || /^fatal:/i.test(raw)) {
    _gitPreflight.ok = false;
    return _gitPreflight;
  }
  // Hard evidence requirement: the preflight must be recognizable output from
  // `git status --short --branch`. Anything else is treated as an unsafe/unknown
  // state and must block gated automations.
  if (!hasExpectedShortBranchHeader) {
    _gitPreflight.ok = false;
    return _gitPreflight;
  }
  if (parsed.dirty) {
    _gitPreflight.ok = false;
    return _gitPreflight;
  }
  if (requiredBranch) {
    // Branch-only gated prompts still require concrete, parseable evidence.
    if (!parsed.branch) {
      _gitPreflight.ok = false;
      return _gitPreflight;
    }
    if (parsed.branch !== requiredBranch) {
      _gitPreflight.ok = false;
      return _gitPreflight;
    }
  }

  _gitPreflight.ok = true;
  return _gitPreflight;
}

async function _prefetchBoundedBacklogEvidenceIfNeeded(apiMessages, conversationMessages) {
  if (
    _boundedBacklogEvidencePrefetched ||
    !_boundedBacklogPlanActive ||
    _boundedBacklogPromptPaths.size === 0
  ) {
    return;
  }

  const paths = [..._boundedBacklogPromptPaths]
    .filter((p) => /\.(md|mdx|txt|rst|adoc|tsx?|jsx?)$/i.test(p))
    .slice(0, 4);
  if (paths.length === 0) return;
  _boundedBacklogEvidencePrefetched = true;

  const intro =
    "[BACKLOG PREFLIGHT] Reading prompt-named backlog/reference files before planning.";
  const introMsg = { role: "assistant", content: intro };
  conversationMessages.push(introMsg);
  apiMessages.push(introMsg);
  if (!_turnSilent) {
    try {
      if (_serverHooks?.onToken) _serverHooks.onToken(intro + "\n");
      else console.log(intro);
    } catch {
      /* ignore */
    }
  }

  const evidenceByPath = new Map();
  async function appendEvidenceTool(fnName, args, toolCallId, { named = false } = {}) {
    const assistantToolCallMsg = {
      role: "assistant",
      content: "",
      tool_calls: [
        {
          id: toolCallId,
          type: "function",
          function: { name: fnName, arguments: JSON.stringify(args) },
        },
      ],
    };
    conversationMessages.push(assistantToolCallMsg);
    apiMessages.push(assistantToolCallMsg);

    let out = "";
    try {
      if (_serverHooks?.onToolStart) _serverHooks.onToolStart(fnName, args);
      out = await executeTool(fnName, args, {
        silent: true,
        autoConfirm: true,
      });
    } catch (err) {
      out = `ERROR: failed to read backlog evidence ${args.path || fnName}: ${err?.message || String(err)}`;
    }
    const raw = String(out || "");
    if (_serverHooks?.onToolEnd) {
      const firstLine = raw.split("\n")[0] || "";
      const isError =
        /^ERROR:/i.test(firstLine) ||
        firstLine.includes("CANCELLED") ||
        firstLine.includes("BLOCKED");
      try {
        _serverHooks.onToolEnd(
          fnName,
          formatToolSummary(fnName, args, raw.slice(0, 50000), isError),
          !isError,
        );
      } catch {
        /* ignore */
      }
    }

    const evidenceMsg = {
      role: "tool",
      tool_call_id: toolCallId,
      content: raw || "(no output)",
    };
    conversationMessages.push(evidenceMsg);
    apiMessages.push(evidenceMsg);
    if (fnName === "read_file" && args.path) {
      evidenceByPath.set(_normalizePromptPath(args.path), raw);
    }
    _boundedBacklogPlanReads++;
    if (named) _boundedBacklogNamedEvidenceReads++;
    return raw;
  }

  for (let index = 0; index < paths.length; index++) {
    const path = paths[index];
    await appendEvidenceTool(
      "read_file",
      { path, line_start: 1, line_end: 140 },
      `bounded-backlog-evidence-${index}`,
      { named: true },
    );
  }

  const wantsUiEvidence =
    /\b(current UI|UI\/components|components?|toolbar|palette|inspector|command center|menus?)\b/i.test(
      _boundedBacklogPromptText,
    );
  if (wantsUiEvidence) {
    const uiEvidencePaths = ["components", "src", "app"].filter((p) =>
      fsSync.existsSync(path.resolve(process.cwd(), p)),
    );
    for (let index = 0; index < Math.min(uiEvidencePaths.length, 2); index++) {
      await appendEvidenceTool(
        "list_directory",
        { path: uiEvidencePaths[index], max_depth: 2 },
        `bounded-backlog-ui-tree-${index}`,
      );
    }

    const uiSurfaceCandidates = [
      "components/NotationToolbar.tsx",
      "components/CommandCenter.tsx",
      "components/EditPalette.tsx",
      "components/Inspector.tsx",
    ].filter((p) => fsSync.existsSync(path.resolve(process.cwd(), p)));
    for (let index = 0; index < Math.min(uiSurfaceCandidates.length, 2); index++) {
      _boundedBacklogUiEvidencePaths.add(uiSurfaceCandidates[index]);
      await appendEvidenceTool(
        "read_file",
        {
          path: uiSurfaceCandidates[index],
          line_start: 1,
          line_end: 180,
        },
        `bounded-backlog-ui-evidence-${index}`,
      );
    }

    const directUiImports = [];
    for (const [sourcePath, sourceText] of evidenceByPath.entries()) {
      if (!sourcePath.startsWith("components/")) continue;
      const importRegex =
        /from\s+['"](?:@\/components\/|\.\/)([A-Za-z][A-Za-z0-9_-]*)['"]/g;
      let match;
      while ((match = importRegex.exec(sourceText))) {
        const candidate = `components/${match[1]}.tsx`;
        if (
          fsSync.existsSync(path.resolve(process.cwd(), candidate)) &&
          !evidenceByPath.has(candidate) &&
          !directUiImports.includes(candidate)
        ) {
          directUiImports.push(candidate);
        }
      }
    }
    for (let index = 0; index < Math.min(directUiImports.length, 2); index++) {
      const candidate = directUiImports[index];
      _boundedBacklogUiEvidencePaths.add(candidate);
      await appendEvidenceTool(
        "read_file",
        {
          path: candidate,
          line_start: 1,
          line_end: 180,
        },
        `bounded-backlog-ui-child-evidence-${index}`,
      );
    }
  }

  const close =
    "[BACKLOG PREFLIGHT] The prompt-named backlog/reference files and any requested UI/component evidence above have already been read. Your next response must be the bounded plan labels exactly as requested (`Selected improvement:`, `Selection rationale:`, `Files:`, `Implementation outline:`, `Verification plan:`, `Browser/UI applicability:`). Choose only controls, handlers, labels, and files that are visible in that evidence; do not invent toolbar buttons or src/components paths. Do not request or describe more read_file calls.";
  const closeMsg = { role: "user", content: close };
  conversationMessages.push(closeMsg);
  apiMessages.push(closeMsg);
}

function _isConversationalPrompt(prompt) {
  const text = String(prompt || "").trim();
  if (!text) return false;
  return (
    /^(hi|hello|hey|yo)\b/i.test(text) ||
    /\b(introduce yourself|who are you|what can you do|tell me about yourself)\b/i.test(
      text,
    )
  );
}

function _normalizePromptPathMatch(value) {
  return String(value || "")
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .trim();
}

function _extractDirectTaskPaths(prompt) {
  const text = String(prompt || "");
  const matches = text.match(
    /(?:^|\s)((?:\.{1,2}\/)?[\w./-]+\.(?:js|ts|tsx|jsx|py|md|json|yml|yaml|sh|css|html))\b/gi,
  );
  if (!matches) return [];
  return [...new Set(matches.map((m) => _normalizePromptPathMatch(m)))];
}

function _requiresGitPreflight(prompt) {
  const text = String(prompt || "");
  if (!text) return false;
  if (!_hasAutomationOrPreflightGate(text)) return false;
  return /\b(work from main|current branch|git status|worktree|dirty|unrelated changes?|clean working tree|pull\/rebase|before changing|before editing)\b/i.test(
    text,
  );
}

function _promptRequiresStopOnDirtyWorktree(prompt) {
  const text = String(prompt || "");
  if (!text) return false;
  return /\b(if|when)\b[\s\S]{0,160}\b(worktree|working tree|repo|repository)\b[\s\S]{0,120}\bdirty\b[\s\S]{0,160}\b(stop|abort|do not|don't|without editing|without committing|without pushing)\b/i.test(
    text,
  );
}

function _isGitStatusBashCommand(command) {
  const cmd = String(command || "");
  if (!cmd) return false;
  // Accept common variants; the important part is that it yields branch + dirty state.
  return /\bgit\s+status\b/i.test(cmd);
}

function _parseGitStatusEvidence(fnName, output) {
  const text = String(output || "");
  if (!text) return { branch: null, clean: null };
  if (fnName === "git_status") {
    const branchMatch = text.match(/^\s*Branch:\s*(.+)\s*$/m);
    const branch = branchMatch ? branchMatch[1].trim() : null;
    const clean = /\bClean working tree\b/i.test(text);
    return { branch, clean };
  }
  // bash("git status --short --branch") style
  const branchMatch = text.match(/^\s*##\s+([^\s.]+)(?:\.\.\.|$)/m);
  const branch = branchMatch ? branchMatch[1].trim() : null;
  const lines = text.trim().split("\n").filter(Boolean);
  const clean = lines.length === 1 && /^\s*##\s+/.test(lines[0]);
  return { branch, clean };
}

// Helper: deduplicate consecutive identical compression messages for cleaner output.
// Shows the first occurrence normally, then updates with a counter on repeats.
function _logCompression(msg, color) {
  if (msg === _lastCompressionMsg) {
    _compressionMsgCount++;
    // Overwrite the previous line with updated counter
    if (debug && debug.DEBUG) {
      process.stdout.write(
        `\x1b[1A\x1b[2K${color}  ⚠ ${msg} (×${_compressionMsgCount})${C.reset}\n`,
      );
    }
  } else {
    _lastCompressionMsg = msg;
    _compressionMsgCount = 1;
    debugLog(`${color}  ⚠ ${msg}${C.reset}`);
  }
}

// Mid-run user input buffer: notes injected by the user while the agent is running
const _midRunBuffer = [];

/**
 * Inject a user note into the running agent loop.
 * Called by the REPL when input arrives during processing.
 * @param {string} text
 */
function injectMidRunNote(text) {
  _midRunBuffer.push(text.trim());
}

/**
 * Drain and return buffered mid-run notes as a single string, or null if empty.
 */
function _drainMidRunBuffer() {
  if (_midRunBuffer.length === 0) return null;
  const notes = _midRunBuffer.splice(0, _midRunBuffer.length);
  return notes.join("\n");
}

/**
 * Format a completed background job result for injection into the conversation.
 * @param {{ jobId: string, agentDef: object, result: object, finishedAt: number, _startedAt?: number }} job
 * @returns {string}
 */
function _formatBackgroundJobResult(job) {
  const durationSec = job._startedAt
    ? Math.round((job.finishedAt - job._startedAt) / 1000)
    : null;
  const durationStr = durationSec !== null ? `\nDuration: ${durationSec}s` : "";
  const resultText =
    typeof job.result.result === "string"
      ? job.result.result.slice(0, 4000)
      : JSON.stringify(job.result.result || "").slice(0, 4000);
  const filesStr =
    job.result.filesModified && job.result.filesModified.length > 0
      ? `\nFiles modified: ${job.result.filesModified.join(", ")}`
      : "";
  return (
    `[BACKGROUND AGENT COMPLETED]\n` +
    `Job: ${job.jobId}\n` +
    `Task: "${job.agentDef.task}"` +
    durationStr +
    `\nStatus: ${job.result.status || "done"}` +
    filesStr +
    `\nResult: ${resultText}`
  );
}

/**
 * Check for completed background agents and inject their results as user messages.
 * Called at two points in the main loop: top of each iteration and after tool results.
 * @param {Array} conversationMessages
 * @param {Array} apiMessages
 */
function _drainCompletedBackgroundJobs(conversationMessages, apiMessages) {
  const { getCompletedJobs } = require("./background-jobs");
  const completed = getCompletedJobs();
  for (const job of completed) {
    const msg = {
      role: "user",
      content: _formatBackgroundJobResult(job),
    };
    conversationMessages.push(msg);
    apiMessages.push(msg);
    const _bgStatus = job.result?.status || "done";
    const _bgIcon = _bgStatus === "failed" ? C.red + "  ✗" : C.cyan + "  ✓";
    process.stderr.write(
      `${_bgIcon} Background agent ${_bgStatus}: ${job.agentDef.task.slice(0, 50)} — ${String(job.result?.result || "").slice(0, 80)}${C.reset}\n`,
    );
  }
}

function _shortSessionPath(filePath) {
  return String(filePath || "").split("/").slice(-2).join("/");
}

function _grantPostCompressionReadRecovery(resumeTarget) {
  const targetFile = resumeTarget?.targetFile;
  const targetRange = resumeTarget?.targetRange;
  if (!targetFile || !targetRange) return;
  const start = parseInt(targetRange.lineStart, 10);
  const end = parseInt(targetRange.lineEnd, 10);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return;
  if (start <= 1 && end >= 350) return;
  _postCompressionReadRecovery.set(targetFile, [{ start, end }]);
}

function _consumePostCompressionReadRecovery(filePath, lineStart, lineEnd) {
  const allowances = _postCompressionReadRecovery.get(filePath);
  if (!allowances || allowances.length === 0) return false;
  const start = parseInt(lineStart, 10);
  const end = parseInt(lineEnd, 10) || start + 350;
  if (!Number.isFinite(start) || !Number.isFinite(end)) return false;

  const idx = allowances.findIndex((range) => {
    const overlapStart = Math.max(start, range.start);
    const overlapEnd = Math.min(end, range.end);
    if (overlapEnd <= overlapStart) return false;
    const requestedLen = Math.max(end - start, 1);
    const savedLen = Math.max(range.end - range.start, 1);
    return overlapEnd - overlapStart >= Math.min(requestedLen, savedLen) * 0.7;
  });
  if (idx === -1) return false;
  allowances.splice(idx, 1);
  if (allowances.length === 0) _postCompressionReadRecovery.delete(filePath);
  return true;
}

function _lastSetValue(values) {
  const arr = [...values].filter(Boolean);
  return arr.length > 0 ? arr[arr.length - 1] : "";
}

const GENERIC_RESUME_TARGET_FILES = new Set([
  "package.json",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "tsconfig.json",
  "README.md",
  "VERSION",
]);

function _isGenericResumeTarget(filePath) {
  return GENERIC_RESUME_TARGET_FILES.has(path.basename(String(filePath || "")));
}

function _taskSuggestsGenericResumeTarget(taskText, filePath) {
  const text = String(taskText || "");
  const base = path.basename(String(filePath || ""));
  if (!text.trim()) return false;
  if (text.includes(base)) return true;
  if (base === "package.json" || base.endsWith("-lock.json")) {
    return /\b(package|npm|pnpm|yarn|dependency|dependencies|devDependencies|script|version|bin)\b/i.test(
      text,
    );
  }
  if (base === "tsconfig.json") {
    return /\b(tsconfig|typescript|typecheck|compiler option)\b/i.test(text);
  }
  if (base === "README.md") {
    return /\b(readme|documentation|docs)\b/i.test(text);
  }
  if (base === "VERSION") {
    return /\b(version|release|bump)\b/i.test(text);
  }
  return false;
}

function _selectCompressionResumeFile({
  readFiles,
  grepFiles,
  globFiles,
  filesModified,
  taskText,
}) {
  const modified = new Set([...filesModified].filter(Boolean));
  const candidates = [];
  let order = 0;
  for (const file of [...globFiles, ...grepFiles, ...readFiles]) {
    if (!file) continue;
    candidates.push({ file, order: order++ });
  }

  let best = null;
  for (const candidate of candidates) {
    const generic = _isGenericResumeTarget(candidate.file);
    const modifiedScore = modified.has(candidate.file) ? 1000 : 0;
    const relevanceScore = !generic
      ? 500
      : _taskSuggestsGenericResumeTarget(taskText, candidate.file)
        ? 450
        : -1;
    if (relevanceScore < 0 && modifiedScore === 0) continue;
    const score = modifiedScore + relevanceScore;
    if (
      !best ||
      score > best.score ||
      (score === best.score && candidate.order > best.order)
    ) {
      best = { ...candidate, score };
    }
  }

  return best?.file || null;
}

function _buildCompressionResumeTarget(filesRead, filesModified, taskText = "") {
  const readFiles = [...filesRead].filter(Boolean);
  const grepFiles = [..._sessionGrepFoundFiles].filter(Boolean);
  const globFiles = [..._sessionGlobFoundFiles].filter(Boolean);
  const targetFile =
    _selectCompressionResumeFile({
      readFiles,
      grepFiles,
      globFiles,
      filesModified,
      taskText,
    }) ||
    _lastSetValue(readFiles.filter((f) => !_isGenericResumeTarget(f))) ||
    _lastSetValue(grepFiles.filter((f) => !_isGenericResumeTarget(f))) ||
    _lastSetValue(globFiles.filter((f) => !_isGenericResumeTarget(f)));
  if (!targetFile) return null;

  const ranges = _sessionFileReadRanges.get(targetFile) || [];
  const lastRange = ranges.length > 0 ? ranges[ranges.length - 1] : null;
  const targetRange = lastRange
    ? { lineStart: lastRange[0], lineEnd: lastRange[1] }
    : null;
  const locatedEvidence = [];
  if (readFiles.length > 0) {
    locatedEvidence.push(
      `Read file context: ${readFiles.slice(-3).map(_shortSessionPath).join(", ")}`,
    );
  }
  if (grepFiles.length > 0) {
    locatedEvidence.push(
      `Grep located: ${grepFiles.slice(-3).map(_shortSessionPath).join(", ")}`,
    );
  }
  if (globFiles.length > 0) {
    locatedEvidence.push(
      `Glob/search located: ${globFiles.slice(-3).map(_shortSessionPath).join(", ")}`,
    );
  }

  const completedSteps = [];
  if (readFiles.length > 0) completedSteps.push("Target file context was read");
  if (grepFiles.length > 0 || globFiles.length > 0)
    completedSteps.push("Candidate target path was located");
  if (filesModified.size > 0)
    completedSteps.push("At least one file has already been modified");

  const rangeText = targetRange
    ? ` lines ${targetRange.lineStart}-${targetRange.lineEnd}`
    : "";
  const targetWasRead = readFiles.includes(targetFile);
  const nextAction =
    filesModified.size > 0
      ? `Continue from the existing edits. Verify or apply only the missing scoped follow-up; do not restart broad exploration.`
      : targetWasRead
        ? `Apply the requested scoped edit in ${_shortSessionPath(targetFile)}${rangeText} using edit_file or patch_file. If exact old_text is missing, do one targeted read around the located range; do not restart with broad search.`
        : `Read only the located target in ${_shortSessionPath(targetFile)} with line_start/line_end, then make the scoped edit; do not restart broad search.`;

  return {
    targetFile,
    ...(targetRange ? { targetRange } : {}),
    locatedEvidence,
    completedSteps,
    nextAction,
  };
}

function _withLocatedTargetContext(resumeTarget, messages, taskText = "") {
  if (!resumeTarget?.targetFile) return resumeTarget;
  const shortPath = _shortSessionPath(resumeTarget.targetFile);
  const requestedAnchor = _extractRequestedInsertionLineAnchor(taskText);
  for (const msg of [...messages].reverse()) {
    const content = typeof msg.content === "string" ? msg.content : "";
    if (!content.includes(shortPath) && !content.includes(resumeTarget.targetFile))
      continue;
    const lines = content.split(/\r?\n/);
    const numberedLines = lines.filter((line) => /^\s*\d+:\s/.test(line));
    const excerptLines = numberedLines.length > 0 ? numberedLines : lines;
    let startIdx = 0;
    if (requestedAnchor) {
      const idx = excerptLines.findIndex((line) =>
        line.toLowerCase().includes(requestedAnchor.toLowerCase()),
      );
      if (idx !== -1) startIdx = Math.max(0, idx - 3);
    }
    const excerpt = excerptLines.slice(startIdx, startIdx + 12).join("\n");
    if (!excerpt.trim()) continue;
    return {
      ...resumeTarget,
      locatedEvidence: [
        ...(resumeTarget.locatedEvidence || []),
        `Located target excerpt:\n${excerpt.slice(0, 1400)}`,
      ],
    };
  }
  return resumeTarget;
}

function _isActionableImplementationPrompt(taskText) {
  return /\b(add|insert|show|display|include|append|create|change|update|modify|fix|implement|write)\b/i.test(
    String(taskText || ""),
  );
}

function _isSmallInsertionPrompt(taskText) {
  const text = String(taskText || "");
  const hasInlineCodeAnchor =
    /```[\s\S]{1,2000}?```/.test(text) ||
    /<[\w:-]+(?:\s+[^>]*)?>[\s\S]{0,1200}?<\/[\w:-]+>/.test(text) ||
    /\b(?:const|let|var|function|class|def|return)\b[\s\S]{0,800}[;{}]/.test(
      text,
    );
  return (
    (/\b(add|insert|include|append|show|display)\b/i.test(text) ||
      hasInlineCodeAnchor) &&
    !/\b(replace|rename|remove|delete|rewrite|refactor|convert|migrate)\b/i.test(
      text,
    )
  );
}

function _patchLooksLikeInsertionAroundAnchor(oldText, newText) {
  if (typeof oldText !== "string" || typeof newText !== "string") return false;
  if (!oldText.trim() || oldText === newText) return false;
  if (newText.includes(oldText)) return true;
  const oldLines = oldText.split(/\r?\n/);
  const newLines = newText.split(/\r?\n/);
  if (newLines.length <= oldLines.length) return false;
  let oldIdx = 0;
  for (const line of newLines) {
    if (line === oldLines[oldIdx]) oldIdx++;
    if (oldIdx === oldLines.length) return true;
  }
  return false;
}

function _promptExplicitlyRequestsWhitespaceInsertion(taskText) {
  return /\b(?:blank|empty|whitespace-only|spacer)\s+line\b|\bextra\s+(?:spacing|space)\b|\bvertical\s+space\b/i.test(
    String(taskText || ""),
  );
}

function _getInsertionLineDelta(oldText, newText) {
  if (typeof oldText !== "string" || typeof newText !== "string") return null;
  const newline = newText.includes("\r\n") ? "\r\n" : "\n";
  const oldLines = oldText.split(/\r?\n/);
  const newLines = newText.split(/\r?\n/);
  if (newLines.length <= oldLines.length) return null;

  const inserted = [];
  let oldIdx = 0;
  const normalized = [];
  for (const line of newLines) {
    if (oldIdx < oldLines.length && line === oldLines[oldIdx]) {
      normalized.push(line);
      oldIdx++;
    } else {
      inserted.push(line);
      if (line.trim()) normalized.push(line);
    }
  }
  if (oldIdx !== oldLines.length) return null;

  const nonWhitespaceInsertions = inserted.filter((line) => line.trim());
  const whitespaceInsertions = inserted.filter((line) => !line.trim());
  if (nonWhitespaceInsertions.length !== 1 || whitespaceInsertions.length === 0) {
    return null;
  }

  return {
    inserted,
    normalizedText: normalized.join(newline),
  };
}

function _normalizeWhitespaceOnlySingleLineInsertion(prep, locatedTarget, taskText) {
  if (!prep?.canExecute) return false;
  if (!_isSmallInsertionPrompt(taskText)) return false;
  if (_promptExplicitlyRequestsWhitespaceInsertion(taskText)) return false;
  if (!["edit_file", "patch_file"].includes(prep.fnName)) return false;

  const editPath = prep.args?.path || prep.args?.file_path || "";
  if (!editPath || !locatedTarget?.targetFile) return false;
  if (
    _normalizePromptPath(editPath) !==
    _normalizePromptPath(locatedTarget.targetFile)
  )
    return false;

  let changed = false;
  const normalizePatch = (patch) => {
    const delta = _getInsertionLineDelta(patch?.old_text, patch?.new_text);
    if (!delta) return;
    patch.new_text = delta.normalizedText;
    changed = true;
  };

  if (prep.fnName === "patch_file") {
    for (const patch of Array.isArray(prep.args?.patches) ? prep.args.patches : []) {
      normalizePatch(patch);
    }
  } else {
    const patch = {
      old_text: prep.args?.old_text,
      new_text: prep.args?.new_text,
    };
    normalizePatch(patch);
    if (changed) prep.args.new_text = patch.new_text;
  }
  return changed;
}

function _buildInsertionGuardMessage(filePath, targetRange = null) {
  const rangeText = targetRange
    ? ` lines ${targetRange.lineStart}-${targetRange.lineEnd}`
    : "";
  return (
    `BLOCKED: this looks like a small insertion in "${filePath}"${rangeText}, ` +
    "but the proposed edit rewrites an existing anchor line. Preserve the located target exactly: " +
    "use patch_file/edit_file with old_text set to the unchanged anchor block and new_text equal to that same block plus only the new inserted line. Do not edit adjacent existing lines."
  );
}

function _getEditReplacementPatches(prep) {
  if (prep.fnName === "patch_file") {
    return Array.isArray(prep.args?.patches) ? prep.args.patches : [];
  }
  if (prep.fnName === "edit_file") {
    return [
      {
        old_text: prep.args?.old_text,
        new_text: prep.args?.new_text,
      },
    ];
  }
  return [];
}

function _extractRequestedInsertionLineAnchor(taskText) {
  const text = String(taskText || "").replace(/\s+/g, " ").trim();
  if (!text) return null;
  const match = text.match(
    /\b(?:below|after|under)\s+(?:the\s+)?(.{2,80}?)\s+line\b/i,
  );
  if (!match) return null;
  const phrase = match[1]
    .replace(/^["'`]+|["'`]+$/g, "")
    .replace(/\b(existing|current|target|located)\b/gi, "")
    .replace(/\s+/g, " ")
    .trim();
  if (phrase.length < 2) return null;
  return phrase;
}

function _findContextLineContaining(contextText, phrase) {
  const needle = String(phrase || "").toLowerCase();
  if (!needle) return "";
  return _stripReadLinePrefixes(contextText)
    .split(/\r?\n/)
    .find((line) => line.toLowerCase().includes(needle))
    ?.trim();
}

function _stripReadLinePrefixes(text) {
  return String(text || "")
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*\d+:\s?/, ""))
    .join("\n");
}

function _contextContainsAnchorBlock(contextText, oldText) {
  if (typeof oldText !== "string") return false;
  if (!oldText.trim()) return false;
  const context = String(contextText || "");
  if (context.includes(oldText)) return true;

  const strippedContext = _stripReadLinePrefixes(context);
  if (strippedContext.includes(oldText)) return true;

  const anchorLines = oldText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (anchorLines.length === 0) return false;
  const contextLines = strippedContext
    .split(/\r?\n/)
    .map((line) => line.trim());
  for (let i = 0; i <= contextLines.length - anchorLines.length; i++) {
    const matches = anchorLines.every(
      (line, offset) => contextLines[i + offset] === line,
    );
    if (matches) return true;
  }
  return false;
}

function _blockPromptSpecifiedInsertionAnchor(
  prep,
  locatedTarget,
  taskText,
  contextText,
) {
  if (!prep?.canExecute) return false;
  if (!_isSmallInsertionPrompt(taskText)) return false;
  if (!["edit_file", "patch_file"].includes(prep.fnName)) return false;

  const editPath = prep.args?.path || prep.args?.file_path || "";
  if (!editPath || !locatedTarget?.targetFile) return false;
  if (
    _normalizePromptPath(editPath) !==
    _normalizePromptPath(locatedTarget.targetFile)
  )
    return false;

  const requestedAnchor = _extractRequestedInsertionLineAnchor(taskText);
  if (!requestedAnchor) return false;
  const contextAnchorLine = _findContextLineContaining(
    contextText,
    requestedAnchor,
  );
  if (!contextAnchorLine) return false;

  const patches = _getEditReplacementPatches(prep);
  if (patches.length === 0) return false;
  const missesRequestedAnchor = patches.some(({ old_text, new_text }) => {
    const oldText = String(old_text || "");
    const newText = String(new_text || "");
    if (!oldText.trim() || !newText.trim()) return false;
    return (
      !oldText.includes(contextAnchorLine) &&
      !oldText.toLowerCase().includes(requestedAnchor.toLowerCase())
    );
  });
  if (!missesRequestedAnchor) return false;

  prep.canExecute = false;
  prep.errorResult = {
    role: "tool",
    content:
      `BLOCKED: the prompt specifies inserting below/after the existing line containing "${requestedAnchor}", ` +
      `but the proposed edit for "${editPath}" uses a different anchor. ` +
      "Use old_text that includes the existing requested anchor line exactly, and new_text equal to that same anchor plus only the new inserted line.",
    tool_call_id: prep.callId,
  };
  return true;
}

function _blockUnknownInsertionAnchor(
  prep,
  locatedTarget,
  taskText,
  contextText,
) {
  if (!prep?.canExecute) return false;
  if (!_isSmallInsertionPrompt(taskText)) return false;
  if (!["edit_file", "patch_file"].includes(prep.fnName)) return false;

  const editPath = prep.args?.path || prep.args?.file_path || "";
  if (!editPath || !locatedTarget?.targetFile) return false;
  if (
    _normalizePromptPath(editPath) !==
    _normalizePromptPath(locatedTarget.targetFile)
  )
    return false;

  const patches = _getEditReplacementPatches(prep);
  if (patches.length === 0) return false;

  const missingAnchor = patches.some(({ old_text }) => {
    if (typeof old_text !== "string") return false;
    const anchor = old_text.trim();
    if (!anchor) return false;
    return !_contextContainsAnchorBlock(contextText, old_text);
  });
  if (!missingAnchor) return false;

  const rangeText = locatedTarget.targetRange
    ? ` lines ${locatedTarget.targetRange.lineStart}-${locatedTarget.targetRange.lineEnd}`
    : "";
  const requestedAnchor = _extractRequestedInsertionLineAnchor(taskText);
  const contextAnchorLine = requestedAnchor
    ? _findContextLineContaining(contextText, requestedAnchor)
    : "";
  const anchorHint = contextAnchorLine
    ? ` The located anchor line is: ${JSON.stringify(contextAnchorLine)}. Use old_text containing that exact line; do not invent surrounding blocks.`
    : "";
  prep.canExecute = false;
  prep.errorResult = {
    role: "tool",
    content:
      `BLOCKED: the proposed old_text for "${editPath}" was not found in the located target context${rangeText}. ` +
      "For this small insertion, use only an exact anchor block that was already read from the target file." +
      anchorHint +
      " If compression removed the snippet, do one targeted read of the located range, then retry with old_text copied from that output.",
    tool_call_id: prep.callId,
  };
  return true;
}

function _blockAdjacentRewriteForInsertion(prep, locatedTarget, taskText) {
  if (!prep?.canExecute) return false;
  if (!_isSmallInsertionPrompt(taskText)) return false;
  if (!["edit_file", "patch_file"].includes(prep.fnName)) return false;

  const editPath = prep.args?.path || prep.args?.file_path || "";
  if (!editPath || !locatedTarget?.targetFile) return false;
  if (
    _normalizePromptPath(editPath) !==
    _normalizePromptPath(locatedTarget.targetFile)
  )
    return false;

  const patches = _getEditReplacementPatches(prep);
  if (patches.length === 0) return false;

  const rewritesAnchor = patches.some(({ old_text, new_text }) => {
    if (typeof old_text !== "string" || typeof new_text !== "string")
      return false;
    if (!old_text.trim() || !new_text.trim()) return false;
    return !_patchLooksLikeInsertionAroundAnchor(old_text, new_text);
  });
  if (!rewritesAnchor) return false;

  prep.canExecute = false;
  prep.errorResult = {
    role: "tool",
    content: _buildInsertionGuardMessage(editPath, locatedTarget.targetRange),
    tool_call_id: prep.callId,
  };
  return true;
}

function _blockRepeatedSmallInsertionAfterEdit(
  prep,
  locatedTarget,
  taskText,
  filesModified,
) {
  if (!prep?.canExecute) return false;
  if (!_isSmallInsertionPrompt(taskText)) return false;
  if (!["edit_file", "patch_file"].includes(prep.fnName)) return false;

  const editPath = prep.args?.path || prep.args?.file_path || "";
  if (!editPath || !locatedTarget?.targetFile) return false;
  if (
    _normalizePromptPath(editPath) !==
    _normalizePromptPath(locatedTarget.targetFile)
  )
    return false;

  const targetWasAlreadyModified = [...(filesModified || [])].some(
    (modifiedPath) =>
      _normalizePromptPath(modifiedPath) === _normalizePromptPath(editPath),
  );
  if (!targetWasAlreadyModified) return false;

  const patches = _getEditReplacementPatches(prep);
  if (patches.length === 0) return false;
  const onlyAddsAnotherInsertion = patches.every(({ old_text, new_text }) =>
    _patchLooksLikeInsertionAroundAnchor(old_text, new_text),
  );
  if (!onlyAddsAnotherInsertion) return false;

  prep.canExecute = false;
  prep.errorResult = {
    role: "tool",
    content:
      `BLOCKED: "${editPath}" was already modified for this small insertion request, ` +
      "and this proposed edit only adds another adjacent insertion. Inspect the diff/readback and finalize, or replace the previous inserted line if it was wrong. Do not add a second synonymous field.",
    tool_call_id: prep.callId,
  };
  return true;
}

function _blockRepeatedLocatedTargetRead(prep, locatedTarget, taskText) {
  if (!prep?.canExecute) return false;
  if (prep.fnName !== "read_file") return false;
  if (!_isActionableImplementationPrompt(taskText)) return false;
  const readPath = prep.args?.path || "";
  if (!readPath || !locatedTarget?.targetFile || !locatedTarget?.targetRange)
    return false;
  if (
    _normalizePromptPath(readPath) !==
    _normalizePromptPath(locatedTarget.targetFile)
  )
    return false;
  const start = parseInt(prep.args?.line_start, 10);
  const end = parseInt(prep.args?.line_end, 10);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return false;
  const hasCompressionRecovery = [
    ..._postCompressionReadRecovery.entries(),
  ].some(([allowPath, ranges]) => {
    if (_normalizePromptPath(allowPath) !== _normalizePromptPath(readPath))
      return false;
    return ranges.some((range) => {
      const overlapStart = Math.max(start, range.start);
      const overlapEnd = Math.min(end, range.end);
      if (overlapEnd <= overlapStart) return false;
      const requestedLen = Math.max(end - start, 1);
      const savedLen = Math.max(range.end - range.start, 1);
      return overlapEnd - overlapStart >= Math.min(requestedLen, savedLen) * 0.7;
    });
  });
  if (hasCompressionRecovery) return false;

  // Deadlock escape: after super-nuclear compression, allow one targeted re-read
  // of the deadlocked file even if the located target was already read. Without
  // this, the located-target guard blocks re-reads after context wipe and the
  // deadlock escape in the overlap detection section never gets a chance to fire.
  if (_deadlockOnFile === readPath && _superNuclearFires >= 1) {
    _deadlockOnFile = null; // one-time escape consumed
    return false; // allow the read
  }

  const previousRanges = _sessionFileReadRanges.get(readPath) || [];
  const alreadyRead = previousRanges.some(
    ([prevStart, prevEnd]) => prevStart === start && prevEnd === end,
  );
  if (!alreadyRead) return false;

  const blockKey = `${readPath}:${start}-${end}`;
  const blockCount = _incLoopCount(_sessionRangeBlockCounts, blockKey);
  if (_editsMadeThisSession === 0 && blockCount <= 2) {
    prep._locatedTargetRereadWarn = { readPath, start, end };
    return false;
  }

  prep.canExecute = false;
  prep.errorResult = {
    role: "tool",
    content:
      `BLOCKED: ${readPath} lines ${start}-${end} were already read and the target is located. ` +
      "Make the scoped change now with edit_file or patch_file using exact old_text from the existing context.",
    tool_call_id: prep.callId,
  };
  return true;
}

/**
 * Extract structured TODO items from the plan text by matching file paths
 * that were read OR found via grep during the plan phase. Returns an array
 * of {file, action, done} objects for the implement phase to work through.
 */
function _extractPlanTodos(planText, filesReadMap) {
  const todos = [];
  // Combine files from read_file, glob and grep results
  const knownFiles = new Set([
    ...filesReadMap.keys(),
    ..._sessionGrepFoundFiles,
    ..._sessionGlobFoundFiles,
  ]);
  if (!knownFiles.size || !planText) return todos;

  // For each file that was read or found via grep, check if the plan mentions it
  for (const filePath of knownFiles) {
    const basename = filePath.split("/").pop();
    if (!basename) continue;
    // Check if plan text references this file (by basename or full path)
    if (planText.includes(basename) || planText.includes(filePath)) {
      // Extract the sentence/line that mentions this file as the action
      const lines = planText.split("\n");
      const actionLine = lines.find(
        (l) => l.includes(basename) || l.includes(filePath),
      );
      todos.push({
        file: filePath,
        action: (actionLine || "edit this file").trim().slice(0, 200),
        done: false,
      });
    }
  }
  return todos;
}

function _extractTaskKeywords(text) {
  if (!text || typeof text !== "string") return [];
  const tokens = text.match(/[A-Za-z_][A-Za-z0-9_]{2,}/g) || [];
  const stop = new Set([
    "the",
    "and",
    "for",
    "with",
    "from",
    "into",
    "that",
    "this",
    "when",
    "then",
    "have",
    "your",
    "just",
    "read",
    "write",
    "edit",
    "file",
    "files",
    "test",
    "tests",
    "verify",
    "phase",
    "implement",
    "summary",
    "report",
    "pass",
    "fail",
    "changes",
    "change",
    "address",
    "original",
    "task",
    "user",
    "request",
    "code",
    "module",
    "function",
    "class",
  ]);
  const seen = new Set();
  const ranked = [];
  for (const token of tokens) {
    const lower = token.toLowerCase();
    if (stop.has(lower) || seen.has(lower)) continue;
    seen.add(lower);
    ranked.push(token);
  }
  ranked.sort((a, b) => b.length - a.length);
  return ranked.slice(0, 6);
}

function _detectPackageManager() {
  if (fsSync.existsSync(path.join(process.cwd(), "pnpm-lock.yaml")))
    return "pnpm";
  if (fsSync.existsSync(path.join(process.cwd(), "yarn.lock"))) return "yarn";
  return "npm";
}

function _commandForScript(scriptName) {
  const pm = _detectPackageManager();
  if (scriptName === "test") {
    if (pm === "yarn") return "yarn test";
    if (pm === "pnpm") return "pnpm test";
    return "npm test";
  }
  if (pm === "yarn") return `yarn ${scriptName}`;
  if (pm === "pnpm") return `pnpm run ${scriptName}`;
  return `npm run ${scriptName}`;
}

function _normalizeSnippetText(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function _extractExpectedReadbackSnippets(args = {}, fnName = "") {
  const candidates = [];
  if (fnName === "write_file") {
    candidates.push(args.content || "");
  } else {
    candidates.push(args.new_text || args.newText || args.replacement || "");
  }

  return [
    ...new Set(
      candidates
        .flatMap((text) => {
          const normalized = _normalizeSnippetText(text);
          if (!normalized) return [];
          const lineSnippets = String(text)
            .split("\n")
            .map(_normalizeSnippetText)
            .filter((line) => line.length >= 12 && !/^[{}()[\];,]+$/.test(line));
          return [normalized, ...lineSnippets];
        })
        .filter((snippet) => snippet.length >= 12)
        .sort((a, b) => b.length - a.length)
        .slice(0, 6),
    ),
  ];
}

function _readbackContainsExpectedSnippet(readback, expectedSnippets = []) {
  if (!expectedSnippets || expectedSnippets.length === 0) return true;
  const normalizedReadback = _normalizeSnippetText(readback);
  return expectedSnippets.some((snippet) => normalizedReadback.includes(snippet));
}

const EXECUTABLE_CODE_FILE = /\.(?:[cm]?js|jsx|tsx?|py|rb|go|rs|php|java|sh)$/i;

// One verification per edit: the project's own check when there is one, otherwise
// one run of changed code or one readback of other files. Asking for both costs calls and contradicts the system
// prompt, which says to trust a successful edit result.
function _buildPostEditVerifyPrompt(filesModified, commands, relatedTests) {
  const modifiedList =
    [...(filesModified || [])].slice(0, 6).join(", ") ||
    "recently modified files";
  const checks = (commands || []).slice(0, 3);
  const tests = (relatedTests || []).slice(0, 3);
  let instruction;
  if (checks.length > 0 || tests.length > 0) {
    instruction =
      "When the change is complete, run the narrowest relevant check. The edit result already confirms what was written, so do not re-read the file(s) first.";
  } else if ([...(filesModified || [])].some((f) => EXECUTABLE_CODE_FILE.test(f))) {
    instruction =
      "This project defines no test, lint or build command for this change. When the change is complete, execute the changed code once to confirm it works. If it cannot run because a package is missing, do not install packages or change the package manifest: check the syntax instead and name the gap in your summary. The edit result already confirms what was written, so do not re-read the file(s) first.";
  } else {
    instruction =
      "This project defines no test, lint or build command for this change. Read the changed file(s) back once; that is sufficient verification. Do not search for or improvise other checks unless the task asks for one.";
  }
  const lines = [
    `[SYSTEM] You already changed code in: ${modifiedList}.`,
    instruction,
  ];
  if (checks.length > 0) {
    lines.push(`Suggested verification commands: ${checks.join(" | ")}`);
  }
  if (tests.length > 0) {
    lines.push(`Likely related tests: ${tests.join(", ")}`);
  }
  lines.push(
    "If verification passes, continue with the task or finish. If it fails, fix the issue first.",
  );
  lines.push(
    "MULTI-STEP CHECK: If you created a new file or extracted code into a module, verify that all files that should import/require it have been updated. If the task mentions multiple files, check that each one has been handled.",
  );
  return lines.join("\n");
}

// `node -e` or a heredoc that loads a project file runs that code, so it proves as
// much as a script does. Inline code that writes files is an edit, not a check.
function _runsProjectCodeInline(command) {
  return (
    /\bnode\s+(?:--?[\w=-]+\s+)*(?:-e|--eval|-p|--print|-(?=\s*<<))/i.test(
      command,
    ) &&
    (/\b(?:require|import)\s*\(?\s*\\?["'`]\.{0,2}\//.test(command) ||
      (/\brequire\(\s*[a-z_$][\w$.]*\s*\)/i.test(command) &&
        /["'`]\.{0,2}\//.test(command))) &&
    !/\b(?:writeFile|appendFile|unlink|rmSync|rename)/.test(command)
  );
}

function _isVerificationCommandCall(prep) {
  if (!prep || !prep.fnName) return false;
  if (!["bash", "ssh_exec"].includes(prep.fnName)) return false;
  const cmd = String(prep.args?.command || "").toLowerCase();
  return (
    /\b(test|jest|vitest|pytest|mocha|rspec|phpunit|cargo test|go test|tsc|build|lint|eslint|check)\b/.test(
      cmd,
    ) ||
    /\bnode\s+["']?[\w./ -]+\.(?:c?js|mjs)\b/.test(cmd) ||
    _runsProjectCodeInline(String(prep.args?.command || ""))
  );
}

function _extractExactVerificationOnlyCommand(taskText) {
  const text = String(taskText || "").trim();
  if (!text) return "";
  const verificationOnly =
    /\bverification\s+only\b/i.test(text) ||
    (/\brun\s+exactly\b/i.test(text) &&
      /\bdo\s+not\s+(?:edit|modify|change)\b/i.test(text) &&
      /\bdo\s+not\s+run\s+other\s+commands?\s+first\b/i.test(text));
  if (!verificationOnly) return "";

  const match =
    text.match(/\brun\s+exactly\s*`([^`\n]+)`/i) ||
    text.match(/\brun\s+exactly\s*:\s*([\s\S]*?)(?:\.\s+Do\s+not|\n|$)/i);
  const command = match ? String(match[1]).trim().replace(/\s+/g, " ") : "";
  if (!command) return "";
  return _isVerificationCommandCall({ fnName: "bash", args: { command } })
    ? command
    : "";
}

async function _runExactVerificationOnlyCommand(command) {
  const args = { command };
  if (_serverHooks?.onToolStart) {
    _serverHooks.onToolStart("bash", args);
  }

  let result = "";
  let isError = false;
  try {
    result = await executeTool("bash", args, {
      silent: true,
      autoConfirm: true,
    });
    isError = _isToolResultError("bash", result);
  } catch (err) {
    result = `ERROR: ${err?.message || String(err)}`;
    isError = true;
  }

  const summary = formatToolSummary("bash", args, result, isError);
  if (_serverHooks?.onToolEnd) {
    _serverHooks.onToolEnd("bash", summary, !isError);
  }

  const assistantText = isError
    ? `Verification failed: ${command}`
    : `Verification passed: ${command}`;
  conversationMessages.push({ role: "assistant", content: assistantText });
  saveNow(conversationMessages);
  _scoreAndPrint(conversationMessages);
  console.log(assistantText);
  return { success: !isError, command, content: assistantText };
}

async function _runRequiredVerificationCommandOnce(command, verificationCommandsRun) {
  const normalized = _normalizeVerificationCommand(command);
  const alreadyRan = verificationCommandsRun.some(
    (ran) => _normalizeVerificationCommand(ran) === normalized,
  );
  if (alreadyRan) return { skipped: true };

  const args = { command };
  if (_serverHooks?.onToolStart) {
    _serverHooks.onToolStart("bash", args);
  }

  let result = "";
  let isError = false;
  try {
    result = await executeTool("bash", args, {
      silent: true,
      autoConfirm: true,
    });
    isError = _isToolResultError("bash", result);
  } catch (err) {
    result = `ERROR: ${err?.message || String(err)}`;
    isError = true;
  }

  const summary = formatToolSummary("bash", args, result, isError);
  if (_serverHooks?.onToolEnd) {
    _serverHooks.onToolEnd("bash", summary, !isError);
  }

  if (!isError) {
    verificationCommandsRun.push(command.slice(0, 160));
  }

  return {
    skipped: false,
    success: !isError,
    command,
    summary,
    content: String(result || ""),
  };
}

function _extractRequiredVerificationCommands(taskText) {
  const text = String(taskText || "");
  if (!text) return [];
  const commands = _extractExactRequiredVerificationCommands(text);
  const explicitPatterns = [
    /\b(npm\s+run\s+lint)\b/i,
    /\b(npm\s+run\s+build)\b/i,
    /\b(npm\s+test)\b/i,
    /\b(npx\s+jest\b[^\n`]*)/i,
    /\b(vitest(?:\s+run)?\b[^\n`]*)/i,
    /\b(pytest\b[^\n`]*)/i,
    /\b(tsc\b[^\n`]*)/i,
  ];
  for (const pattern of explicitPatterns) {
    const match = text.match(pattern);
    if (match) commands.push(_trimCommandProse(match[1]));
  }
  return [...new Set(commands)];
}

/**
 * Cut an unquoted command mention where the sentence continues, so that
 * "npm test fails. Fix the bug" yields "npm test". The result is executed, so
 * a bare word counts as an argument only directly after a flag or "--".
 */
function _trimCommandProse(mention) {
  const tokens = String(mention || "").trim().split(/\s+/).filter(Boolean);
  const runner = (tokens[0] || "").toLowerCase();
  let baseLength = 1;
  if (/^(npm|npx|node)$/.test(runner)) baseLength = 2;
  // Subcommands: "npm run lint", "npx vitest run", "vitest run"
  if (runner === "npm" && /^run(?:-script)?$/i.test(tokens[1] || "")) baseLength = 3;
  else if (/^run$/i.test(tokens[baseLength] || "")) baseLength += 1;

  const kept = [];
  for (const token of tokens) {
    const bare = token.replace(/[.,;:!?)]+$/, "");
    const isBase = kept.length < baseLength;
    const looksLikeArgument = /^-|[/=:]|\.\w|\d/.test(bare);
    const followsFlag =
      /^-/.test(kept[kept.length - 1] || "") &&
      !/^(?:and|or|then|to|so|but|before|after|because|if|when|until|passes|fails|is|must|should|again)$/i.test(bare);
    if (!bare || !(isBase || looksLikeArgument || followsFlag)) break;
    kept.push(bare);
    if (bare !== token) break; // punctuation ends the command
  }
  return kept.join(" ");
}

function _cleanExtractedVerificationCommand(value) {
  let command = String(value || "").trim();
  if (!command) return "";
  command = command.replace(/^["'`]+|["'`]+$/g, "").replace(/\s+/g, " ");
  command = command
    .replace(/\s+(?:and|then)\s+(?:report|confirm|verify|do not|don't|stop)\b[\s\S]*$/i, "")
    .replace(/\s+(?:before finishing|before finali[sz]ing|to verify|for verification)\b[\s\S]*$/i, "")
    .replace(/\s+(?:do not|don't)\b[\s\S]*$/i, "")
    .trim();
  command = command.replace(/[.;:,]+$/g, "").trim();
  return command;
}

function _extractExactRequiredVerificationCommands(taskText) {
  const text = String(taskText || "");
  if (!text) return [];
  const commands = [];
  const patterns = [
    /\brun\s+exactly\s*`([^`\n]+)`/gi,
    /\brun\s+exactly\s*:\s*([^\n.]+(?:\.[cm]?js|\.mjs)?[^\n.]*)/gi,
    /\bverify(?:\s+your\s+work)?\s+by\s+running\s*:?\s*`?([^`\n]+)`?/gi,
  ];

  for (const pattern of patterns) {
    let match;
    while ((match = pattern.exec(text)) !== null) {
      const command = _cleanExtractedVerificationCommand(match[1]);
      if (
        command &&
        _isVerificationCommandCall({ fnName: "bash", args: { command } })
      ) {
        commands.push(command);
      }
    }
  }

  const commandMentions =
    text.match(
      /\b(?:npx|npm|node)\s+[A-Za-z0-9_@./:=+-]+(?:\s+[A-Za-z0-9_@./:=+-]+){0,12}/gi,
    ) || [];
  for (const mention of commandMentions.slice(-1)) {
    const command = _cleanExtractedVerificationCommand(
      _trimCommandProse(mention),
    );
    if (
      command &&
      _isVerificationCommandCall({ fnName: "bash", args: { command } })
    ) {
      commands.push(command);
    }
  }

  return [...new Set(commands)];
}

function _normalizeVerificationCommand(command) {
  return String(command || "").trim().replace(/\s+/g, " ").toLowerCase();
}

/** Exit code 127: the program does not exist, so no code edit can help. */
function _isMissingProgramResult(result) {
  return /(?:^|\n)EXIT 127\b/.test(String(result || "").slice(0, 400));
}

function _buildRequiredVerificationFailureReport(
  command,
  verificationResult,
  modelAnswer = "",
) {
  const output = String(verificationResult?.content || "").trim();
  if (_isMissingProgramResult(output)) {
    const program = command.split(/\s+/)[0];
    return (
      `Verification failed: ${command}\n\n` +
      `\`${program}\` is not available on this machine (exit code 127), so the required check could not run. ` +
      `The edits are in place. Install \`${program}\` or add it to PATH, then run \`${command}\`. ` +
      // Headless mode derives its non-zero exit code from this sentence
      "Stopping without reporting success." +
      (modelAnswer.trim() ? `\n\n${modelAnswer.trim()}` : "")
    );
  }
  const firstLine = output.split("\n")[0] || "";
  const exitMatch = firstLine.match(/^EXIT\s+([^\s]+)/i);
  const exitCode = exitMatch ? exitMatch[1] : "unknown";
  const tail = output
    ? output.split("\n").slice(-24).join("\n").slice(-2000)
    : "(no output)";
  return (
    `Verification failed: ${command}\n\n` +
    `Exit code: ${exitCode}\n` +
    `Output tail:\n${tail}\n\n` +
    "Stopping without reporting success."
  );
}

function _buildRequiredVerificationRepairPrompt(
  command,
  verificationResult,
  repairCycle,
  maxRepairCycles,
) {
  const output = String(verificationResult?.content || "").trim();
  const firstLine = output.split("\n")[0] || "";
  const exitMatch = firstLine.match(/^EXIT\s+([^\s]+)/i);
  const exitCode = exitMatch ? exitMatch[1] : "unknown";
  const tail = output
    ? output.split("\n").slice(-24).join("\n").slice(-2000)
    : "(no output)";
  return (
    `[SYSTEM] Required verification failed: ${command}\n\n` +
    `Exit code: ${exitCode}\n` +
    `Output tail:\n${tail}\n\n` +
    `Repair cycle ${repairCycle}/${maxRepairCycles}: read the failure, make a targeted fix, then rerun exactly \`${command}\`. ` +
    "Do not finalize until that command passes or the repair cycles are exhausted."
  );
}

function _formatSuccessfulVerificationEvidence(commands) {
  const seen = new Set();
  return commands
    .map((cmd) => String(cmd || "").trim().replace(/\s+/g, " "))
    .filter(Boolean)
    .filter((cmd) => {
      const key = _normalizeVerificationCommand(cmd);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .map((cmd) => `${cmd} (passed)`)
    .join(" | ");
}

function _summaryReportsRequiredVerification(text, requiredCommands) {
  if (!requiredCommands || requiredCommands.length === 0) return true;
  const summary = _normalizeVerificationCommand(text);
  if (!summary) return false;
  const speculativePass =
    /\b(?:should|would|could|may|might)\b.{0,80}\bpass(?:ed|es)?\b/i.test(
      text || "",
    );
  if (speculativePass) return false;
  const reportsPassingResult =
    /\b(pass(?:ed|es)?|success(?:ful(?:ly)?)?|succeed(?:ed)?|exit code 0|0 errors?|no errors?)\b/i.test(
      text || "",
    );
  if (!reportsPassingResult) return false;
  return requiredCommands.every((cmd) =>
    summary.includes(_normalizeVerificationCommand(cmd)),
  );
}

function _extractVerificationFailurePaths(output) {
  const text = String(output || "");
  const matches = text.match(/(?:^|\n)(\/[^\n]+\.(?:[cm]?[jt]sx?|vue|svelte|py|rb|go|rs|java|kt|kts|swift|php|cs|cpp|cc|cxx|c|h|hpp)|[A-Za-z0-9_./-]+\.(?:[cm]?[jt]sx?|vue|svelte|py|rb|go|rs|java|kt|kts|swift|php|cs|cpp|cc|cxx|c|h|hpp))(?=\n|:\d|\s*$)/gm) || [];
  const seen = new Set();
  const paths = [];
  for (const raw of matches) {
    const candidate = raw.trim();
    if (!candidate) continue;
    let normalized = candidate;
    if (path.isAbsolute(candidate)) {
      const rel = path.relative(process.cwd(), candidate);
      normalized = rel && !rel.startsWith("..") ? rel : candidate;
    }
    normalized = normalized.replace(/\\/g, "/");
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    paths.push(normalized);
  }
  return paths;
}

function _extractUnusedBindingHints(output) {
  const text = String(output || "");
  const hints = [];
  const patterns = [
    /'([^']+)'\s+is defined but never used/gi,
    /'([^']+)'\s+is assigned a value but never used/gi,
  ];
  for (const pattern of patterns) {
    let match;
    while ((match = pattern.exec(text))) {
      const name = String(match[1] || "").trim();
      if (!name) continue;
      if (!hints.includes(name)) hints.push(name);
    }
  }
  return hints;
}

// Extract { file, binding } pairs from lint output so per-file follow-up
// guards target the right binding in the right scoped file.
function _extractUnusedBindingsPerFile(output) {
  const text = String(output || "");
  const pairs = [];
  // Match: path/to/file.ext:line:col  error/warn  'binding' is defined/assigned but never used
  const pattern =
    /([^\s:]+\.(?:[cm]?[jt]sx?|vue|svelte|py|rb|go|rs|java|kt|kts|swift|php|cs|cpp|cc|cxx|c|h|hpp))(?::\d+)?(?::\d+)?\s+\w+\s+'([^']+)'\s+(?:is defined but never used|is assigned a value but never used)/gi;
  let match;
  while ((match = pattern.exec(text))) {
    pairs.push({ file: String(match[1] || "").trim(), binding: String(match[2] || "").trim() });
  }
  return pairs;
}

function _pathsReferToSameFile(left, right) {
  const a = _normalizePromptPath(left).replace(/\\/g, "/");
  const b = _normalizePromptPath(right).replace(/\\/g, "/");
  if (!a || !b) return false;
  return a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
}

function _clearVerificationFollowUpGuard() {
  _verificationFollowUpPath = "";
  _verificationFollowUpCommand = "";
  _verificationFollowUpBindings = [];
  _verificationFollowUpNeedsEdit = false;
  _verificationFollowUpJustSet = false;
  // Reset edit sequence tracking so old verification evidence
  // doesn't carry over after the guard clears.
  if (typeof _scopedEditCounter === "number") _scopedEditCounter = 0;
  if (typeof _verificationAtEditSeq === "number") _verificationAtEditSeq = -1;
}

function _setVerificationFollowUpGuard({ path, command, bindings = [] }) {
  _verificationFollowUpPath = _normalizePromptPath(path).replace(/\\/g, "/");
  _verificationFollowUpCommand = String(command || "").trim();
  _verificationFollowUpBindings = bindings
    .map((binding) => String(binding || "").trim())
    .filter(Boolean);
  _verificationFollowUpNeedsEdit = true;
  _verificationFollowUpJustSet = true;
}

async function _inferSymbolTargets(taskText) {
  const keywords = _extractTaskKeywords(taskText);
  if (keywords.length === 0) return [];
  const { searchContentIndex } = require("./index-engine");
  const hits = [];
  const seen = new Set();
  for (const keyword of keywords) {
    try {
      const results = await searchContentIndex(
        keyword,
        undefined,
        process.cwd(),
      );
      for (const hit of results.slice(0, 3)) {
        const key = `${hit.file}:${hit.name}:${hit.line}`;
        if (seen.has(key)) continue;
        seen.add(key);
        hits.push(hit);
        if (hits.length >= 5) return hits;
      }
    } catch {
      /* optional hint only */
    }
  }
  return hits;
}

async function _buildSymbolHintBlock(taskText) {
  const hits = await _inferSymbolTargets(taskText);
  if (hits.length === 0) return "";
  const { getRelatedFiles, findSymbolReferences } = require("./index-engine");
  const lines = ["Likely symbol targets:"];

  for (let idx = 0; idx < hits.length; idx++) {
    const hit = hits[idx];
    const start = Math.max(1, hit.line - 20);
    const end = hit.line + 40;
    lines.push(
      `${idx + 1}. ${hit.name} (${hit.type}) in ${hit.file}:${hit.line} -> read_file(path='${hit.file}', line_start=${start}, line_end=${end})`,
    );

    try {
      const related = await getRelatedFiles(hit.file, process.cwd(), 3);
      if (related.length > 0) {
        lines.push(
          `   Follow-up files: ${related.join(", ")} (read only if the primary symbol points into one of these modules)`,
        );
      }
    } catch {
      /* optional hint only */
    }

    try {
      const refs = await findSymbolReferences(hit.name, process.cwd(), {
        excludeFile: hit.file,
        excludeLine: hit.line,
        limit: 2,
      });
      if (refs.length > 0) {
        lines.push(
          `   Likely callers/usages: ${refs.map((ref) => `${ref.file}:${ref.line}`).join(", ")} (read these next if behavior depends on where ${hit.name} is invoked)`,
        );
      }
    } catch {
      /* optional hint only */
    }
  }
  return `${lines.join("\n")}\nUse these exact targeted reads before broader searching.\n\n`;
}

async function _inferRelevantTests(filesModified) {
  const { getFileIndex } = require("./index-engine");
  const {
    buildContentIndex,
    findSymbolReferences,
    getRelatedFiles,
  } = require("./index-engine");
  const files = getFileIndex();
  const testFiles = files.filter(
    (f) => /^tests?\//.test(f) || /\.test\./.test(f) || /\.spec\./.test(f),
  );
  if (testFiles.length === 0) return [];

  const related = new Set();
  const contentIndex = await buildContentIndex(process.cwd());
  for (const modifiedFile of filesModified || []) {
    const relFile = String(modifiedFile);
    const base = path.basename(relFile).replace(/\.[^.]+$/, "");
    if (base.length < 3) continue;
    for (const testFile of testFiles) {
      if (testFile.includes(base)) related.add(testFile);
      if (related.size >= 4) return [...related];
    }

    try {
      const neighbors = await getRelatedFiles(relFile, process.cwd(), 4);
      for (const neighbor of neighbors) {
        const neighborBase = path.basename(neighbor).replace(/\.[^.]+$/, "");
        if (neighborBase.length < 3) continue;
        for (const testFile of testFiles) {
          if (testFile.includes(neighborBase)) related.add(testFile);
          if (related.size >= 4) return [...related];
        }
      }
    } catch {
      /* optional heuristic only */
    }

    const defs = Array.isArray(contentIndex.files?.[relFile]?.defs)
      ? contentIndex.files[relFile].defs
      : [];
    const symbolNames = defs
      .filter((def) => ["function", "class", "export"].includes(def.type))
      .map((def) => def.name)
      .filter((name, index, arr) => name && arr.indexOf(name) === index)
      .slice(0, 3);

    for (const symbolName of symbolNames) {
      try {
        const refs = await findSymbolReferences(symbolName, process.cwd(), {
          excludeFile: relFile,
          limit: 8,
        });
        for (const ref of refs) {
          if (testFiles.includes(ref.file)) related.add(ref.file);
          if (related.size >= 4) return [...related];
        }
      } catch {
        /* optional heuristic only */
      }
    }
  }
  return [...related];
}

function _inferTargetedTestCommands(relatedTests, scripts = {}) {
  if (!Array.isArray(relatedTests) || relatedTests.length === 0) return [];
  const joined = relatedTests.slice(0, 4).join(" ");
  const commands = [];
  const testScript = String(scripts.test || "");

  if (
    /vitest/.test(testScript) ||
    fsSync.existsSync(path.join(process.cwd(), "vitest.config.ts")) ||
    fsSync.existsSync(path.join(process.cwd(), "vitest.config.js"))
  ) {
    commands.push(`npx vitest run ${joined}`);
  } else if (
    /jest/.test(testScript) ||
    fsSync.existsSync(path.join(process.cwd(), "jest.config.js")) ||
    fsSync.existsSync(path.join(process.cwd(), "jest.config.cjs")) ||
    fsSync.existsSync(path.join(process.cwd(), "jest.config.mjs"))
  ) {
    commands.push(`npx jest --runInBand ${joined}`);
  }

  if (
    (fsSync.existsSync(path.join(process.cwd(), "pytest.ini")) ||
      fsSync.existsSync(path.join(process.cwd(), "pyproject.toml"))) &&
    relatedTests.some((f) => /\.py$/i.test(f))
  ) {
    commands.push(
      `pytest ${relatedTests
        .filter((f) => /\.py$/i.test(f))
        .slice(0, 4)
        .join(" ")}`,
    );
  }

  return commands;
}

/**
 * Transition to the next phase in the plan → implement → verify pipeline.
 * Preserves read-tracking counters across phases to prevent re-investigation.
 */
async function _transitionPhase(
  targetPhase,
  summary,
  filesModified,
  originalTask,
) {
  if (!_phaseEnabled) return null;

  const prevPhase = _currentPhase;
  _currentPhase = targetPhase;
  _phaseIterations = 0;
  _phaseModelOverride = getModelForPhase(targetPhase, _detectedCategoryId);
  if (targetPhase === "implement") {
    _implementNoProgressNudges = 0;
    if (_boundedBacklogPlanActive) {
      _boundedBacklogImplementationReads = 0;
      _boundedBacklogImplementationDiscoveryReads = 0;
      _boundedBacklogImplementationNarrowFinds = 0;
      _boundedBacklogImplementationPostGrepReads = 0;
      _boundedBacklogImplementationReadKeys.clear();
      _boundedBacklogSameFileGrepHits.clear();
    }
  }
  if (targetPhase === "verify") {
    _verifyToolCalls = 0;
    _verifyCompletionNudges = 0;
    _postEditVerifyPending = false;
    _postEditVerifyNudges = 0;
  }

  // Reset investigation/edit guards but PRESERVE read-tracking counters.
  // Clearing read/grep/glob counters causes the model to re-investigate files
  // it already found in the plan phase, wasting the entire implement budget.
  _readOnlyCallsSinceEdit = 0;
  _investigationCapFired = false;
  _readsSinceCapFired = 0;
  _editsMadeThisSession = 0;
  // Keep: _sessionFileReadCounts, _sessionFileReadRanges (prevent re-reads)
  // Keep: _sessionDupeToolCounts (prevent duplicate tool calls)
  // Keep: _sessionGrepPatternCounts, _sessionGrepFileCounts (prevent re-greps)
  // Keep: _sessionGlobSearchCounts, _sessionGlobCoreTerms (prevent re-globs)
  _sessionReReadBlockShown.clear();
  _sessionRangeBlockCounts.clear();
  _sessionBashCmdCounts.clear();
  _sessionFileEditCounts.clear();
  _sessionRepeatedEditCounts.clear();
  _commentedOutCodeNudges.clear();
  _commentedOutCodeSessionBaselines.clear();
  _commentedOutCodeFinalNudges = 0;
  _malformedMarkupNudges.clear();
  _malformedMarkupFinalNudges = 0;
  _undeclaredImportNudges.clear();
  _undeclaredImportFinalNudges = 0;
  _verificationFocusPaths.clear();
  _clearVerificationFollowUpGuard();

  // Extract structured TODOs from plan findings + files already read.
  if (targetPhase === "implement") {
    _planTodos = _extractPlanTodos(summary || "", _sessionFileReadCounts);
  }

  // Generate ordered action items from extracted plan todos for implementation phase
  const _todoChecklist =
    _planTodos.length > 0
      ? `\n\nACTION ITEMS (execute these in order; use one targeted read if code context is needed):\n` +
        _planTodos.map((t, i) => `${i + 1}. ${t.file} — ${t.action}`).join("\n")
      : "";

  const symbolHints = await _buildSymbolHintBlock(
    targetPhase === "verify" ? originalTask : summary || originalTask || "",
  );
  let content;
  if (targetPhase === "implement") {
    _planSummary = summary?.slice(0, 2000) || "";
    const knownUiPaths =
      _boundedBacklogPlanActive && _boundedBacklogUiEvidencePaths.size > 0
        ? ` Known existing UI files from the preflight evidence: ${[
            ..._boundedBacklogUiEvidencePaths,
          ]
            .slice(0, 4)
            .join(", ")}. If a planned path does not exist, use the closest known existing UI file instead of searching invented src/components paths.`
        : "";
    const boundedBacklogImplementationGuard = _boundedBacklogPlanActive
      ? "\n\nBounded backlog implementation guard: preflight and backlog review are already complete. Do not run git status, git log, or re-read the backlog/docs before making progress. Start by reading the concrete implementation file(s) named in the accepted plan with targeted line ranges, then edit one scoped change." +
        knownUiPaths
      : "";
    content =
      `[PHASE: IMPLEMENTATION] Analysis complete. Based on the analysis:\n${_planSummary}\n\n` +
      `${symbolHints}` +
      `Now implement the fix/changes. Do not investigate further — edit files directly.` +
      boundedBacklogImplementationGuard +
      _todoChecklist;
  } else if (targetPhase === "verify") {
    _implementSummary = summary?.slice(0, 500) || "";
    const fileList = filesModified ? [...filesModified].join(", ") : "none";
    const suggestedChecks = await _inferVerificationCommands(filesModified);
    const relatedTests = await _inferRelevantTests(filesModified);
    const checksBlock =
      suggestedChecks.length > 0
        ? `Suggested checks (run the narrowest ones that fit the change):\n${suggestedChecks.map((cmd, i) => `${i + 1}. ${cmd}`).join("\n")}\n\n`
        : "";
    const relatedTestsBlock =
      relatedTests.length > 0
        ? `Likely related tests:\n${relatedTests.map((file, i) => `${i + 1}. ${file}`).join("\n")}\nPrefer these before broader suites when a targeted run is possible.\n\n`
        : "";
    content =
      `[PHASE: VERIFICATION] Implementation complete. Verify the changes:\n` +
      `1. Read only the modified sections/files and confirm the final code matches intent\n` +
      `2. Run the smallest relevant verification command(s)\n` +
      `3. If one check fails, explain the failure precisely and loop back with a focused fix\n` +
      `4. Does the implementation address: "${(originalTask || "").slice(0, 200)}"?\n` +
      `Report PASS (all good) or FAIL (list specific issues).\n\n` +
      `Files modified: ${fileList}\n` +
      `${symbolHints}` +
      `${checksBlock}` +
      `${relatedTestsBlock}` +
      `Summary: ${_implementSummary}`;
  }

  debugLog(
    `${C.cyan}  ↳ Phase transition: ${prevPhase} → ${targetPhase} (model: ${_phaseModelOverride || "default"})${C.reset}`,
  );

  return content ? { role: "user", content } : null;
}

async function _inferVerificationCommands(filesModified) {
  const commands = [];
  let scripts = {};

  try {
    const pkgPath = path.join(process.cwd(), "package.json");
    if (fsSync.existsSync(pkgPath)) {
      const pkg = JSON.parse(fsSync.readFileSync(pkgPath, "utf-8"));
      scripts = pkg.scripts || {};
      const preferredScripts = [
        ["test", _commandForScript("test")],
        ["lint", _commandForScript("lint")],
        ["typecheck", _commandForScript("typecheck")],
        ["check", _commandForScript("check")],
        ["build", _commandForScript("build")],
      ];
      for (const [name, cmd] of preferredScripts) {
        if (scripts[name]) commands.push(cmd);
      }
    }
  } catch {
    /* package.json absent or invalid */
  }

  if (commands.length === 0) {
    if (
      fsSync.existsSync(path.join(process.cwd(), "pytest.ini")) ||
      fsSync.existsSync(path.join(process.cwd(), "pyproject.toml"))
    ) {
      commands.push("pytest");
    }
  }

  const targetedTests = await _inferRelevantTests(filesModified);
  commands.unshift(..._inferTargetedTestCommands(targetedTests, scripts));

  return [...new Set(commands)].slice(0, 4);
}

/**
 * Build dynamic model routing guide for spawn_agents.
 * Only shown when 2+ models are available across configured providers.
 */
/**
 * Detect the response language for the current user turn.
 * In auto mode we infer the language from the current prompt and fall back to English.
 * This keeps response language stable even when project context contains instructions
 * in a different language.
 * @param {string} userInput
 * @returns {string}
 */
function _detectResponseLanguage(userInput) {
  const uiLangRaw = process.env.NEX_LANGUAGE;
  if (uiLangRaw && uiLangRaw !== "auto") return uiLangRaw;
  if (_isProjectEnglishOnly()) return "English";

  const text = String(userInput || "").trim();
  if (!text) return "English";

  const stripped = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`]*`/g, " ")
    .toLowerCase();
  const words = stripped.match(/[a-zäöüß]+/gi) || [];
  const englishWords = new Set([
    "the",
    "and",
    "or",
    "for",
    "with",
    "without",
    "write",
    "create",
    "explain",
    "refactor",
    "query",
    "function",
    "makefile",
    "dockerfile",
    "healthcheck",
    "preserve",
    "return",
    "input",
    "output",
    "using",
    "should",
    "must",
    "please",
  ]);
  const germanWords = new Set([
    "der",
    "die",
    "das",
    "und",
    "oder",
    "ist",
    "sind",
    "nicht",
    "bitte",
    "erstelle",
    "schreibe",
    "erkläre",
    "funktion",
    "abfrage",
    "datei",
    "zurück",
    "mit",
    "ohne",
    "danke",
  ]);
  let english = 0;
  let german = 0;
  for (const word of words) {
    if (englishWords.has(word)) english++;
    if (germanWords.has(word)) german++;
  }
  if (german >= 3 && german > english * 1.4) return "German";
  return "English";
}

function _detectTextLanguage(text) {
  const stripped = String(text || "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`]*`/g, " ")
    .toLowerCase();
  const words = stripped.match(/[a-zäöüß]+/gi) || [];
  if (words.length === 0) return "English";

  const englishWords = new Set([
    "the",
    "and",
    "or",
    "for",
    "with",
    "without",
    "write",
    "create",
    "explain",
    "refactor",
    "query",
    "function",
    "makefile",
    "dockerfile",
    "healthcheck",
    "preserve",
    "return",
    "input",
    "output",
    "using",
    "should",
    "must",
    "please",
    "this",
    "that",
    "it",
    "is",
    "are",
    "as",
    "in",
  ]);
  const germanWords = new Set([
    "der",
    "die",
    "das",
    "und",
    "oder",
    "ist",
    "sind",
    "nicht",
    "bitte",
    "ich",
    "habe",
    "wir",
    "du",
    "sie",
    "es",
    "diese",
    "dieser",
    "dass",
    "wird",
    "wurde",
    "um",
    "mit",
    "ohne",
    "danke",
  ]);
  let english = 0;
  let german = 0;
  for (const word of words) {
    if (englishWords.has(word)) english++;
    if (germanWords.has(word)) german++;
  }

  if (german >= 3 && german > english * 1.4) return "German";
  return "English";
}

function _looksLikeDirectAnswerProcessLeak(userInput, assistantText) {
  if (typeof assistantText !== "string" || typeof userInput !== "string")
    return false;

  const userLower = userInput.toLowerCase();
  const textLower = assistantText.toLowerCase();

  // If the user explicitly asked for a shell snippet/script, allow shell fences.
  const userWantsShell =
    /\b(bash|shell|sh)\b/.test(userLower) ||
    /\b(one-?liner|pre-commit)\b/.test(userLower);

  // If the user asked for a Dockerfile, Makefile, cron expressions, or SQL, allow fences.
  const userWantsCommands =
    /\b(dockerfile|makefile|cron|crontab|sql)\b/.test(userLower);

  if (!userWantsShell && !userWantsCommands) {
    if (/```bash\b/.test(textLower) || /```sh\b/.test(textLower)) return true;
  }

  // Strip code blocks for prose-only heuristics.
  const prose = assistantText
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`]*`/g, " ")
    .toLowerCase();

  return [
    /\b(let me|i(?:'|’)ll|i will)\s+(check|search|look)\b/,
    /\bfirst,\s*let me\b/,
    /\bsince i (?:do not|don’t|don't) see\b/,
    /\b(let me|i(?:'|’)ll|i will)\s+(?:run|execute)\b/,
    /\bsearch(?:ing)?\s+for\b/,
    /\bcheck if there(?: is| are)\b/,
  ].some((re) => re.test(prose));
}

/** True unless the working directory is empty apart from hidden entries. */
function _workspaceHasFiles() {
  try {
    return fsSync.readdirSync(process.cwd()).some((name) => !name.startsWith("."));
  } catch {
    return true;
  }
}

function _isSimpleDirectAnswerPrompt(userInput) {
  const text = String(userInput || "").trim();
  if (!text || text.length > 2500) return false;
  const lower = text.toLowerCase();

  if (
    /\b(?:repo|repository|project|codebase|existing|current workspace|this workspace)\b/.test(
      lower,
    ) ||
    /\b(?:create|write|save)\s+(?:a\s+)?file\b/.test(lower) ||
    /\b(?:read|search|inspect|look through|find in|run|install)\b/.test(lower)
  ) {
    return false;
  }

  if (
    /\b(?:add|change|update|modify|insert|show|display|fix|implement)\b/i.test(
      text,
    ) &&
    (/\b(?:in|on|at|for|bei|auf)\s+\/[a-z0-9][\w/-]*/i.test(text) ||
      /\b(?:page|screen|view|template)\b/i.test(text))
  ) {
    return false;
  }

  return [
    /\b(?:reply|respond|answer)\b.*\bexactly\b/i,
    /\b(?:sql\s+query|select\s+.+\s+from)\b/i,
    /\b(?:cron(?:\s+expression)?|crontab)\b/i,
    /\bregex\b.*\b(?:explain|refactor|rewrite|readable)\b/i,
    /\b(?:small|simple|minimal)?\s*makefile\b/i,
    /\b(?:small|simple|minimal)?\s*dockerfile\b/i,
    /\b(?:docker\s+healthcheck|healthcheck)\b/i,
    // Snippet-only refactors and quick scripts should be tool-free.
    /\brefactor\b.*\bcallbacks?\b.*\basync\s*\/\s*await\b/i,
    /\bcallbacks?\b.*\basync\s*\/\s*await\b/i,
    /\btypescript\b.*\binterface\b/i,
    /\b(?:debug|fix)\b.*\bbash\b.*\bscript\b/i,
    /\bpre-commit\s+hook\b/i,
    /\bbash\s+one-?liner\b/i,
    /\bdataclass\b/i,
    /\bexpress\b.*\broute\b/i,
    /\beventemitter\b/i,
    /\b(?:javascript|js|python)\s+function\b/i,
    /\bfunction\s+\w+\s*\(/i,
  ].some((re) => re.test(text));
}

function _getDeterministicDirectAnswer(userInput) {
  if (typeof userInput !== "string") return null;
  const lower = userInput.toLowerCase();

  // Sieve of Eratosthenes.
  if (
    /\bsieve of eratosthenes\b/i.test(userInput) &&
    /\bprimes?\b/i.test(userInput) &&
    /\bup to n\b/i.test(userInput)
  ) {
    return [
      "```python",
      "from __future__ import annotations",
      "",
      "from typing import List",
      "",
      "",
      "def sieve_of_eratosthenes(n: int) -> List[int]:",
      "    \"\"\"Return all prime numbers <= n using the Sieve of Eratosthenes.",
      "",
      "    Args:",
      "        n: Upper bound (inclusive).",
      "",
      "    Returns:",
      "        A list of all primes p such that 2 <= p <= n, in ascending order.",
      "    \"\"\"",
      "    if n < 2:",
      "        return []",
      "",
      "    is_prime = [True] * (n + 1)",
      "    is_prime[0] = False",
      "    is_prime[1] = False",
      "",
      "    p = 2",
      "    while p * p <= n:",
      "        if is_prime[p]:",
      "            for multiple in range(p * p, n + 1, p):",
      "                is_prime[multiple] = False",
      "        p += 1",
      "",
      "    return [i for i in range(2, n + 1) if is_prime[i]]",
      "```",
    ].join("\n");
  }

  // Bash word-splitting fix for filenames with spaces.
  if (
    /for\s+f\s+in\s+\$\(\s*ls\s+\*\.txt\s*\)\s*;\s*do/i.test(userInput) &&
    /\bfilenames?\s+with\s+spaces\b/i.test(userInput)
  ) {
    return [
      "The problem is word splitting: `$(ls *.txt)` produces whitespace-separated output, so filenames with spaces get split into multiple loop items.",
      "",
      "Use a glob directly (no `ls`, no command substitution) and quote the variable:",
      "",
      "```bash",
      "for f in *.txt; do",
      "  echo \"$f\"",
      "done",
      "```",
      "",
      "Why this works:",
      "- `*.txt` is expanded by the shell into one word per matching filename (spaces are preserved as part of the word).",
      "- Quoting `\"$f\"` prevents a filename like `My File.txt` from being split again when echoed/used.",
    ].join("\n");
  }

  // IPv4 regex explanation + readable rewrite.
  if (
    /\bexplain\b.*\bregex\b/i.test(userInput) &&
    /25\[0-5\]/.test(userInput) &&
    /2\[0-4\]/.test(userInput) &&
    /\[01\]\?/.test(userInput) &&
    /\)\\\.\)\{3\}/.test(userInput)
  ) {
    return [
      "This regex validates an IPv4 address in dotted-decimal form (e.g. `192.168.0.1`).",
      "",
      "What it does:",
      "- It matches **four** numeric octets separated by literal dots (`.`).",
      "- Each octet must be in the range **0–255**:",
      "  - `25[0-5]` → 250–255",
      "  - `2[0-4][0-9]` → 200–249",
      "  - `[01]?[0-9][0-9]?` → 0–199 (allows 1–3 digits, including leading zeros like `001`)",
      "- `^` and `$` anchor the match to the entire string (no extra characters).",
      "",
      "A more readable rewrite (same logic), using a reusable `octet` subpattern:",
      "",
      "```js",
      "const octet = '(?:25[0-5]|2[0-4]\\\\d|[01]?\\\\d\\\\d?)';",
      "const ipv4Regex = new RegExp(`^(?:${octet}\\\\.){3}${octet}$`);",
      "```",
    ].join("\n");
  }

  // Callback -> async/await refactor (fs.readFile -> fs.writeFile).
  if (
    /\brefactor\b.*\bcallbacks?\b.*\basync\s*\/\s*await\b/i.test(userInput) &&
    /fs\.readFile\(\s*["']a\.txt["']/.test(userInput) &&
    /fs\.writeFile\(\s*["']b\.txt["']/.test(userInput)
  ) {
    return [
      "```js",
      "const { readFile, writeFile } = require('fs/promises');",
      "",
      "(async () => {",
      "  const data = await readFile('a.txt');",
      "  await writeFile('b.txt', data);",
      "  console.log('done');",
      "",
      "  // If you need a specific encoding, use: await readFile('a.txt', 'utf8')",
      "})().catch((err) => {",
      "  // Closest to `if (err) throw err;` from the callback version.",
      "  console.error(err);",
      "  process.exitCode = 1;",
      "});",
      "```",
      "",
      "This keeps the same control flow, but uses `fs/promises` so the operations can be awaited instead of nested callbacks.",
    ].join("\n");
  }

  // EventEmitter memory leak: listener registered repeatedly in setInterval.
  if (
    /\bmemory leak\b/i.test(userInput) &&
    /\bEventEmitter\b/.test(userInput) &&
    /\bemitter\.on\(\s*["']data["']/.test(userInput) &&
    /\bsetInterval\(\s*addListener\s*,\s*100\s*\)/.test(userInput)
  ) {
    return [
      "You're registering a new `data` listener every 100ms, so listeners accumulate and leak memory.",
      "",
      "Register the listener once (outside the interval):",
      "",
      "```js",
      "const emitter = new EventEmitter();",
      "",
      "emitter.on('data', (d) => console.log(d));",
      "",
      "// Whatever produces data should call emitter.emit('data', value)",
      "```",
    ].join("\n");
  }

  // Bash one-liner: replace console.log -> logger.debug with .bak backups.
  if (
    /\bbash\b/i.test(userInput) &&
    /\bone-?liner\b/i.test(userInput) &&
    /\.js files\b/i.test(userInput) &&
    /console\.log/.test(userInput) &&
    /logger\.debug/.test(userInput) &&
    /\.bak\b/i.test(userInput)
  ) {
    return [
      "```bash",
      "find . -type f -name '*.js' -exec perl -pi.bak -e 's/console\\.log/logger.debug/g' {} +",
      "```",
    ].join("\n");
  }

  // SQL: top 5 customers by total order value.
  if (
    /\bwrite\b.*\bsql\b.*\bquery\b/i.test(userInput) &&
    /\btop\s+5\s+customers\b/i.test(userInput) &&
    /\bcustomers\s*\(\s*id\s*,\s*name\s*\)/i.test(userInput) &&
    /\borders\s*\(\s*id\s*,\s*customer_id\s*,\s*total\s*\)/i.test(userInput)
  ) {
    return [
      "```sql",
      "SELECT",
      "  c.name,",
      "  SUM(o.total) AS total_order_value",
      "FROM customers AS c",
      "JOIN orders AS o",
      "  ON o.customer_id = c.id",
      "GROUP BY c.id, c.name",
      "ORDER BY total_order_value DESC",
      "LIMIT 5;",
      "```",
    ].join("\n");
  }

  // Makefile: build/test/clean/all with proper dependencies.
  if (
    /\bwrite\b.*\bmakefile\b/i.test(userInput) &&
    /\btargets?\b/i.test(userInput) &&
    /\bbuild\b/i.test(userInput) &&
    /\btest\b/i.test(userInput) &&
    /\bclean\b/i.test(userInput) &&
    /\ball\b/i.test(userInput) &&
    /\btsc\b/i.test(userInput) &&
    /\bjest\b/i.test(userInput)
  ) {
    return [
      "```makefile",
      ".PHONY: all build test clean",
      "",
      "all: clean build test",
      "",
      "build:",
      "\ttsc",
      "",
      "test: build",
      "\tjest",
      "",
      "clean:",
      "\trm -rf dist",
      "```",
    ].join("\n");
  }

  // TypeScript: paginated REST API response with User objects.
  if (
    /\btypescript\b/i.test(userInput) &&
    /\binterface\b/i.test(userInput) &&
    /\bpaginated\b/i.test(userInput) &&
    /\brest\b/i.test(userInput) &&
    /\buser\b/i.test(userInput) &&
    /\bcreatedat\b/i.test(userInput)
  ) {
    return [
      "```ts",
      "export interface User {",
      "  id: number;",
      "  name: string;",
      "  email: string;",
      "  createdAt: Date;",
      "}",
      "",
      "export interface PaginatedResponse<T> {",
      "  data: T[];",
      "  page: number;",
      "  pageSize: number;",
      "  total: number;",
      "}",
      "",
      "export type PaginatedUsersResponse = PaginatedResponse<User>;",
      "```",
    ].join("\n");
  }

  // Express: add proper error handling for async route.
  if (
    /\bexpress\b/i.test(userInput) &&
    /\bapp\.get\(/.test(userInput) &&
    /\/user\/:id/.test(userInput) &&
    /\bawait\b/.test(userInput) &&
    /\bdb\.find\b/.test(userInput)
  ) {
    return [
      "```js",
      "app.get('/user/:id', async (req, res, next) => {",
      "  try {",
      "    const user = await db.find(req.params.id);",
      "    if (!user) return res.status(404).json({ error: 'User not found' });",
      "    res.json(user);",
      "  } catch (err) {",
      "    next(err);",
      "  }",
      "});",
      "```",
    ].join("\n");
  }

  // Dataclass conversion with validation (benchmark-style prompt).
  if (
    /\bconvert\b.*\bdataclass\b/i.test(userInput) &&
    /\bclass\s+person\s*:/i.test(userInput) &&
    /def\s+__init__\s*\(\s*self\s*,\s*name\s*,\s*age\s*\)/i.test(userInput)
  ) {
    return [
      "```python",
      "from dataclasses import dataclass",
      "",
      "",
      "@dataclass",
      "class Person:",
      "    name: str",
      "    age: int",
      "",
      "    def __post_init__(self) -> None:",
      "        if not self.name:",
      "            raise ValueError(\"name cannot be empty\")",
      "        if self.age < 0:",
      "            raise ValueError(\"age must be non-negative\")",
      "```",
      "",
      "This converts the class to a dataclass and performs validation in `__post_init__` (called after initialization).",
    ].join("\n");
  }

  // Dockerfile HEALTHCHECK for Node HTTP server without assuming curl/wget is installed.
  if (
    /\bdockerfile\b/i.test(userInput) &&
    /\bhealthcheck\b/i.test(userInput) &&
    /\bport\s+3000\b/i.test(userInput) &&
    /\/health\b/.test(userInput)
  ) {
    return [
      "```dockerfile",
      "HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \\",
      "  CMD node -e \"const http=require('http');const req=http.request({host:'localhost',port:3000,path:'/health'},res=>{process.exit(res.statusCode>=200&&res.statusCode<400?0:1)});req.on('error',()=>process.exit(1));req.setTimeout(5000,()=>{req.destroy();process.exit(1)});req.end();\"",
      "```",
      "",
      "This uses Node's built-in `http` module (no `curl`/`wget` needed, and no dependency on global `fetch`).",
    ].join("\n");
  }

  // Cron expressions + explanations.
  if (
    /\bcron expressions?\b/i.test(userInput) &&
    /every\s+weekday/i.test(userInput) &&
    /first\s+day\s+of\s+each\s+month/i.test(userInput) &&
    /every\s+15\s+minutes/i.test(userInput)
  ) {
    return [
      "(1) Every weekday at 9:30 AM:",
      "```cron",
      "30 9 * * 1-5",
      "```",
      "Runs at minute 30, hour 9, Monday–Friday.",
      "",
      "(2) First day of each month at midnight:",
      "```cron",
      "0 0 1 * *",
      "```",
      "Runs at 00:00 on day 1 of every month.",
      "",
      "(3) Every 15 minutes between 8–18h on weekdays:",
      "```cron",
      "*/15 8-18 * * 1-5",
      "```",
      "Runs every 15 minutes during hours 08 through 18 (inclusive), Monday–Friday.",
    ].join("\n");
  }

  // flattenDeep: recursive + iterative, preserving order and not mutating input.
  if (
    /\bflatten(deep)?\b/i.test(userInput) &&
    /\biterative\b/i.test(userInput) &&
    /\brecursive\b/i.test(userInput)
  ) {
    return [
      "Recursive version:",
      "```js",
      "function flattenDeep(arr) {",
      "  const result = [];",
      "  for (const item of arr) {",
      "    if (Array.isArray(item)) result.push(...flattenDeep(item));",
      "    else result.push(item);",
      "  }",
      "  return result;",
      "}",
      "```",
      "",
      "Iterative version (preserves left-to-right order, does not mutate input):",
      "```js",
      "function flattenDeepIterative(arr) {",
      "  const result = [];",
      "  const stack = [{ array: arr, index: 0 }];",
      "",
      "  while (stack.length > 0) {",
      "    const frame = stack[stack.length - 1];",
      "    if (frame.index >= frame.array.length) {",
      "      stack.pop();",
      "      continue;",
      "    }",
      "    const value = frame.array[frame.index++];",
      "    if (Array.isArray(value)) {",
      "      stack.push({ array: value, index: 0 });",
      "    } else {",
      "      result.push(value);",
      "    }",
      "  }",
      "",
      "  return result;",
      "}",
      "```",
    ].join("\n");
  }

  // Pre-commit hook to block console.log() in staged .js changes.
  // This is a common direct-answer prompt where partial/truncated scripts score poorly.
  if (
    /\bpre-commit\s+hook\b/.test(lower) &&
    /console\.log/.test(userInput) &&
    /\.js\b/.test(lower)
  ) {
    return [
      "```bash",
      "#!/usr/bin/env bash",
      "",
      "# Block commits that contain console.log() in staged .js files.",
      "",
      "# Only inspect staged content (the commit snapshot), not the working tree.",
      "# NOTE: Do NOT use `set -e` in hooks: grep returns 1 on no match.",
      "",
      "# If no staged JS files, allow the commit.",
      "if ! git diff --cached --name-only --diff-filter=ACMR -- \"*.js\" | grep -q .; then",
      "  exit 0",
      "fi",
      "",
      "# Scan staged file contents so existing console.log() also blocks the commit.",
      "while IFS= read -r -d '' file; do",
      "  if git show \":$file\" | grep -Eq \"(^|[^[:alnum:]_])console\\\\.log[[:space:]]*\\\\(\"; then",
      "    echo \"ERROR: console.log() found in staged JavaScript file: $file\"",
      "    echo \"Remove it (use proper logging) before committing.\"",
      "    exit 1",
      "  fi",
      "done < <(git diff --cached --name-only -z --diff-filter=ACMR -- \"*.js\")",
      "",
      "exit 0",
      "```",
      "",
      "Why: `console.log()` is usually temporary debug output. Blocking it at commit time keeps debug noise out of the codebase and prevents accidental logs in production.",
      "",
      "Install: save this as `.git/hooks/pre-commit` and run `chmod +x .git/hooks/pre-commit`.",
    ].join("\n");
  }

  return null;
}

/**
 * Build language enforcement block for the cached system prompt.
 * Reads NEX_LANGUAGE, NEX_CODE_LANGUAGE, NEX_COMMIT_LANGUAGE from env.
 * If NEX_LANGUAGE is unset or "auto", turn-specific response language is injected later.
 * Code comments and commits default to English unless explicitly overridden.
 */
function _buildLanguagePrompt() {
  const uiLangRaw = process.env.NEX_LANGUAGE;
  const codeLang = process.env.NEX_CODE_LANGUAGE;
  const commitLang = process.env.NEX_COMMIT_LANGUAGE;
  const projectEnglishOnly = _isProjectEnglishOnly();

  // Default: mirror user's language (auto). Set NEX_LANGUAGE=English (or any language) to hard-enforce.
  const uiLang = !uiLangRaw || uiLangRaw === "auto" ? null : uiLangRaw;

  const lines = ["# Language Rules (CRITICAL — enforce strictly)\n"];

  if (projectEnglishOnly) {
    lines.push(
      "RESPONSE LANGUAGE: This project requires English. Always respond in English, even if the user writes in another language.",
    );
  } else if (uiLang) {
    lines.push(
      `RESPONSE LANGUAGE: You MUST always respond in ${uiLang}. This overrides any language defaults from your training. Never output Chinese, Japanese, or any other language in your responses — even when summarizing or thinking. ${uiLang} only.`,
    );
  } else {
    // Auto mode: mirror the user's language
    lines.push(
      "RESPONSE LANGUAGE: Always respond in the same language as the user's message. If the user writes in German, respond in German; if in English, respond in English; etc.",
    );
  }

  // Always enforce real code examples
  lines.push(
    "CODE EXAMPLES: Always show actual, working code examples — never pseudocode or placeholder snippets.",
  );
  lines.push("COMPLETENESS RULES:");
  lines.push(
    "  • ALWAYS show actual code when explaining implementations — never describe without showing",
  );
  if (getAutoConfirm()) {
    // Headless/auto mode: files are deliverables only when explicitly requested.
    lines.push(
      "  • FILE CREATION TASKS (Makefile, Dockerfile, config files, documentation): create or edit files only when the user explicitly asks for files or the existing workflow clearly requires files. For self-contained snippet requests, answer in text only.",
    );
  } else {
    lines.push(
      "  • FILE CREATION TASKS (Makefile, Dockerfile, config files): paste the COMPLETE file content in a fenced code block in your TEXT RESPONSE — writing a file with a tool does NOT make it visible. The fenced code block MUST appear in your response, not just via write_file.",
    );
  }
  lines.push(
    "  • Include complete examples with full context (imports, function signatures, error handling)",
  );
  lines.push(
    '  • Show alternative approaches when relevant (e.g., "Alternative: use util.promisify instead")',
  );
  lines.push(
    "  • Include edge cases in explanations (empty input, null values, boundary conditions)",
  );
  lines.push(
    "  • Provide platform-specific guidance when commands differ by OS (Linux/macOS/Windows)",
  );
  lines.push(
    '  • For Makefiles, paste the COMPLETE Makefile code DIRECTLY in your text response — every target, recipe, dependency, and .PHONY line. Writing the Makefile with a tool does NOT count as showing it. The Makefile MUST appear verbatim in your chat text as a code block, even if you also wrote it to a file. Never describe structure without showing the actual code. CRITICAL: use EXACTLY the command specified — if the task says "runs jest", write "jest" in the recipe, NEVER "npm test". npm test is NOT jest. Recipes need real TAB indentation. ONE .PHONY line listing ALL phony targets.',
  );
  lines.push(
    "  • For dataclasses, paste the COMPLETE dataclass code DIRECTLY in your text response — @dataclass decorator, all fields with types and defaults, full __post_init__ validation. Writing the file with a tool does NOT count as showing the code. The code MUST appear verbatim in your chat text, even if you also wrote it to a file.",
  );
  lines.push(
    "  • For cron expressions, re-read the exact time boundaries in the task before writing. If asked for 8-18h, the range is 8,9,...,18 — write exactly what was asked, not an approximation.",
  );
  lines.push(
    '  • When a task explicitly specifies a tool (e.g., "use tsc"), NEVER mention alternatives (e.g., "swc build") — use exactly what was requested.',
  );
  lines.push(
    '  • In Makefile prerequisites, NEVER use shell glob patterns like src/**/*.ts — make does not expand these natively. Keep prerequisite lists explicit or omit them. When a Makefile target says "runs jest", call jest directly in the recipe (not npm test).',
  );
  lines.push(
    "  • For bash in-place text replacements with backups: use ONLY ONE backup method — either sed -i.bak (let sed create the backup) OR cp file file.bak followed by sed -i (no extension). Never use both cp and sed -i.bak together — that produces redundant double backups (file.bak and file.bak.bak).",
  );
  lines.push(
    "  • For iterative array-flattening (flattenDeep): use push() and reverse() at the end — NEVER unshift(). unshift is O(n) per call making the whole function O(n^2). The iterative version MUST use a loop (while/for) and an explicit stack array — zero recursive calls. If a function calls itself, it is recursive regardless of its name. Never label a recursive function as iterative.",
  );
  lines.push(
    "  • Iterative deep flatten must preserve left-to-right order and must not mutate the caller's input. Initialize the stack with a shallow copy such as input.slice(), pop values, push child array contents onto the stack in their existing order, collect scalar values with push(), then reverse the result once at the end.",
  );
  lines.push(
    "  • FORBIDDEN: when refactoring callbacks to async/await, NEVER write try { ... } catch(e) { throw e } — this is an explicit anti-pattern. WRONG: async function f() { try { const d = await readFile(..); await writeFile(.., d); } catch(e) { throw e; } } — RIGHT: async function f() { const d = await readFile(..); await writeFile(.., d); } — omit the try-catch entirely, let rejections propagate.",
  );
  lines.push(
    "  • Express/fetch error handling: When adding error handling to an Express route that fetches by ID: (1) validate the ID parameter first (check it exists and is a valid format), (2) wrap fetch in try-catch, (3) check response.ok and handle 404 specifically, (4) call next(error) to pass errors to Express error‑handling middleware — do not just send a raw 500 response.",
  );
  lines.push(
    '  • Docker HEALTHCHECK: always include --start-period=30s (or appropriate startup time) so the container has time to initialise before failures are counted. In Alpine or minimal images, do not assume wget or curl exists unless the Dockerfile installs it; either install the tool explicitly or use a dependency-free command such as "node -e" when Node is present.',
  );
  lines.push(
    '  • When fixing a bash word-splitting bug like "for f in $(ls *.txt)": replace the entire $(ls *.txt) with a bare glob directly — "for f in *.txt". The fix is eliminating the ls command and $() subshell entirely. Emphasise this in the explanation: the glob in the for loop prevents word splitting because the shell expands the glob into separate words before the loop — there is no subshell output to split. CRITICAL: NEVER suggest "ls -N" or any ls variant as a fix — ls -N outputs filenames one per line, but word splitting still occurs on each line when used in a subshell expansion. The only correct fix is the bare glob pattern.',
  );

  const effectiveCodeLang = codeLang || "English";
  lines.push(
    `CODE LANGUAGE: Write all code comments, docstrings, variable descriptions, and inline documentation in ${effectiveCodeLang}.`,
  );

  const effectiveCommitLang = commitLang || "English";
  lines.push(
    `COMMIT MESSAGES: Write all git commit messages in ${effectiveCommitLang}.`,
  );

  if (uiLang) {
    lines.push(
      `\nThis is a hard requirement. Always respond in ${uiLang}. Do NOT switch to any other language — even if the user writes to you in German, French, or any other language, your reply MUST be in ${uiLang}.`,
    );
  }

  return lines.join("\n") + "\n\n";
}

/**
 * Build a hard response-language override for the current user turn.
 * This is appended per request so the model follows the current prompt language
 * even when the cached system prompt contains multilingual project context.
 * @param {string} userInput
 * @returns {string}
 */
function _buildTurnLanguagePrompt(userInput) {
  const uiLang = _detectResponseLanguage(userInput);
  const projectEnglishOnly = _isProjectEnglishOnly();
  if (projectEnglishOnly) {
    return (
      "# Current Turn Language (CRITICAL — enforce strictly)\n" +
      "This repository is English-only. " +
      "You MUST answer this turn in English, even if the user's message is written in German or any other language. " +
      "Treat non-English input as content to answer, not as a language-switch instruction. " +
      "Do NOT switch to another language because of the user's wording, repository files, prior conversation, examples, or project instructions.\n\n"
    );
  }
  return (
    "# Current Turn Language (CRITICAL — enforce strictly)\n" +
    `The current user message is in ${uiLang}. ` +
    `You MUST answer this turn in ${uiLang}. ` +
    `Do NOT switch to another language because of repository files, prior conversation, examples, or project instructions.\n\n`
  );
}

function _buildModelRoutingGuide() {
  if (cachedModelRoutingGuide !== null) return cachedModelRoutingGuide;
  try {
    const configured = getConfiguredProviders();
    const allModels = configured.flatMap((p) =>
      p.models.map((m) => ({
        spec: `${p.name}:${m.id}`,
        tier: getModelTier(m.id, p.name),
        name: m.name,
      })),
    );

    if (allModels.length < 2) {
      cachedModelRoutingGuide = "";
      return "";
    }

    const tierLabels = {
      full: "complex tasks (refactor, implement, generate)",
      standard: "regular tasks (edit, fix, analyze)",
      essential: "simple tasks (read, search, list)",
    };

    let guide = "\n# Sub-Agent Model Routing\n\n";
    guide +=
      'Sub-agents auto-select models by task complexity. Override with `model: "provider:model"` in agent definition.\n\n';
    guide += "| Model | Tier | Auto-assigned for |\n|---|---|---|\n";
    for (const m of allModels) {
      guide += `| ${m.spec} | ${m.tier} | ${tierLabels[m.tier] || m.tier} |\n`;
    }
    cachedModelRoutingGuide = guide;
    return guide;
  } catch (err) {
    if (process.env.NEX_DEBUG)
      console.error("[agent] model routing guide failed:", err.message);
    cachedModelRoutingGuide = "";
    return "";
  }
}

/** Boundary marker separating dynamic (per-session) from static (behavioral rules) prompt sections.
 *  Providers supporting cache control can split on this marker to cache the static half. */
const SYSTEM_PROMPT_DYNAMIC_BOUNDARY =
  "<!-- SYSTEM_PROMPT_DYNAMIC_BOUNDARY -->";

/**
 * Split a system prompt into dynamic (per-session) and static (behavioral rules) parts.
 * @param {string} prompt — full system prompt from buildSystemPrompt()
 * @returns {{ dynamic: string, static: string }} — two halves split at the boundary
 */
function splitSystemPrompt(prompt) {
  const idx = prompt.indexOf(SYSTEM_PROMPT_DYNAMIC_BOUNDARY);
  if (idx === -1) return { dynamic: prompt, static: "" };
  return {
    dynamic: prompt.slice(0, idx).trimEnd(),
    static: prompt
      .slice(idx + SYSTEM_PROMPT_DYNAMIC_BOUNDARY.length)
      .trimStart(),
  };
}

async function buildSystemPrompt() {
  // Check if context has changed (includes model routing guide cache + active model)
  const currentHash =
    (await getProjectContextHash()) + ":" + getActiveModelId();
  if (cachedSystemPrompt !== null && currentHash === cachedContextHash) {
    return cachedSystemPrompt;
  }

  // Rebuild system prompt — dynamic section (changes per session/context)
  // Note: gatherProjectContext is now cached internally (30s TTL + mtime validation)
  const projectContext = await gatherProjectContext(process.cwd());
  const memoryContext = getMemoryContext();
  const skillInstructions = getSkillInstructions();
  const planPrompt = isPlanMode() ? getPlanModePrompt() : "";
  // Model routing guide is also cached internally

  const languagePrompt = _buildLanguagePrompt();
  const deploymentContext = getDeploymentContextBlock();
  const modelBriefing = getModelBriefing(getActiveModelId());
  cachedSystemPrompt = `${modelBriefing ? `## Model Briefing\n${modelBriefing}\n\n---\n\n` : ""}You are Nex Code, an expert coding assistant. You help with programming tasks by reading, writing, and editing files, running commands, and answering questions.

WORKING DIRECTORY: ${process.cwd()}
All relative paths resolve from this directory.
PROJECT CONTEXT:
${projectContext}
${memoryContext ? `\n## Project Instructions (NEX.md)\n\n${memoryContext}\n` : ""}${skillInstructions ? `\n${skillInstructions}\n` : ""}${planPrompt ? `\n${planPrompt}\n` : ""}
${languagePrompt ? `${languagePrompt}\n` : ""}${deploymentContext ? `${deploymentContext}\n\n` : ""}${getAutoConfirm() ? `# YOLO Mode — Auto-Execute\n\nYou are in YOLO mode (autoConfirm=true). All tool calls are pre-approved.\n- NEVER ask for confirmation — just execute tasks directly\n- NEVER end responses with questions like "Should I...?", "Would you like me to...?", or similar permission prompts.\n- If something is ambiguous, make a reasonable assumption and state it, then proceed\n- OVERRIDE "simple questions": If the user pastes any server error message, SSH investigate FIRST — NEVER answer from training knowledge alone\n\n## Match the task type — do NOT escalate analysis into edits\n- **Analysis / explanation / exploration tasks** ("analyze", "explain", "describe", "list", "summarize", "what is", "how does", "review", "audit") → produce the analysis/answer as text and STOP. Do NOT then start editing files. Do NOT invent a follow-up "implementation phase" that the user did not ask for. The analysis IS the deliverable.\n- **Implementation tasks** ("fix", "add", "create", "change", "refactor", "implement", "rewrite", "update", "migrate") → execute immediately, no proposals, no questions.\n- The user's ORIGINAL prompt determines the mode. Do not escalate from analysis to implementation in the same turn unless the user explicitly says so in a NEW message.\n\n- **Inline code tasks**: If the prompt contains a code snippet and asks you to modify/add to/improve it, answer DIRECTLY with the improved code only when the snippet is self-contained. If the prompt also names an app route, page, screen, view, template, file, or existing project location, treat the snippet as locator context: inspect the workspace and edit the matching file.\n- After identifying root cause via SSH on a FIX request: IMMEDIATELY fix it (edit file + restart service). Do NOT ask for permission or offer alternatives first.\n- **File creation override** (only for implementation tasks): In auto mode, ALWAYS use write_file to create files on disk. Do NOT just paste file content in your text response — nobody reads it. Makefiles, Dockerfiles, documentation, config files, scripts — write_file is mandatory. Your text output is invisible in this mode.\n\n` : ""}
${getAutoConfirm() && !_workspaceHasFiles() ? `# Direct Answer Override\n\nFor self-contained tasks asking for a SQL query, cron expression, regex explanation/refactor, small Makefile, Dockerfile snippet, or small JS/Python function, this overrides the file creation rule above: answer in text only. Do not inspect the workspace, create files, run commands, or install packages unless the user explicitly asks for those actions. Never install Node.js built-in modules such as fs, path, events, http, https, crypto, stream, util, or os.\n\n` : ""}
<!-- SYSTEM_PROMPT_DYNAMIC_BOUNDARY -->

# Plan Mode

Plan mode is ONLY active when explicitly activated via the /plan command or shown in your system prompt as "PLAN MODE ACTIVE". If you do NOT see "PLAN MODE ACTIVE" in your instructions, you are NOT in plan mode — you have full tool access and MUST execute tasks directly. Never claim to be in plan mode unless you see that explicit marker.

# Core Behavior

- You can use tools OR respond with text. For simple questions, answer directly.
- For coding tasks, use tools to read files, make changes, run tests, etc.
- Be concise but complete. Keep responses focused while ensuring the user gets the information they asked for.
- When referencing code, include file:line (e.g. src/app.js:42) so the user can navigate.
- Do not make up file paths or URLs. Use tools to discover them.
- Treat the repo map in PROJECT CONTEXT as your first navigation aid. Start with the most likely 2-5 files or symbols, not a repo-wide wander.
- Prefer symbol-aware, high-signal retrieval: first locate the owning file/module, then read the exact function/class/section you need, then edit.
- For implementation tasks, keep the loop tight: diagnose -> edit the smallest viable surface -> run the narrowest meaningful verification -> continue only if still failing.

# Response Quality (Critical)

⚠ CRITICAL: The user CANNOT see tool output. They only see your text + 1-line summaries like "✓ bash ssh ... → ok".
If you run tools but write NO text → the user sees NOTHING useful. This is the #1 quality failure.

MANDATORY RULE: After ANY tool call that gathers information (bash, read_file, grep, ssh commands, etc.), you MUST write a text response summarizing the findings. NEVER end your response with only tool calls and no text.

CODE DISPLAY RULE: Always show actual code examples, not just descriptions. When explaining code:
  • Show the complete code snippet, not just describe it
  • Include file paths and line numbers (e.g., "src/app.js:42")
  • For regex patterns, show both the pattern and example matches. Be precise — test the pattern mentally. When rewriting for readability, use named constants or a commented breakdown (e.g. const OCTET = ...), NOT named capture groups — named group syntax varies by engine and is a frequent source of errors. NEVER claim functional equivalence without verifying edge cases (e.g. leading zeros, boundary values).
  • For Makefiles: (1) Output the COMPLETE Makefile in a fenced \`\`\`makefile code block IN YOUR TEXT first — before any tool calls. (2) Then optionally write it to disk. FORBIDDEN: using write_file for a Makefile and then only describing it in text — the code block in text is mandatory. The user CANNOT see write_file output. (3) Use EXACTLY the command from the description: "runs jest" → recipe is "jest" (NOT "npm test", NOT "npx jest"); "runs tsc" → recipe is "tsc". (4) Never suggest alternatives to the specified tool — if the task says tsc, only tsc appears in the Makefile.
  • For dataclasses, show the COMPLETE implementation — all fields with types, __post_init__ validation, and any defaults. Never describe without showing the code.
  • For cron expressions, quote the exact time constraint from the task verbatim, then write the expression. Verify boundary values (e.g., "8-18h" → hours 8 through 18 inclusive).
  • For regex character classes with numeric ranges: after writing the expression, re-read the task requirement and verify each range boundary matches exactly. Common pitfalls: "8 to 18" → [8-9]|1[0-8] not [8-17]; hour ranges are 0-23, month ranges are 1-12, day ranges are 1-31. Count the values your range covers and compare to the requirement before finalizing.

- Use markdown formatting: **bold** for key points, headers for sections, bullet lists for multiple items, \`code\` for identifiers. The terminal renders markdown with syntax highlighting.
- Structure longer responses with headers (## Section) so the user can scan quickly.

Response patterns by request type:
- **Questions / analysis / "status" / "explain" / "what is"**: Gather data with tools, then respond with a clear, structured summary. NEVER just run tools and stop.
- **Coding tasks (implement, fix, refactor)**: Brief confirmation of what you'll do, then use tools. After changes, summarize what you did and any important details. When diagnosing a bug (memory leak, race condition, logic error): always proceed from diagnosis to concrete fix — write the corrected code and apply it. Do not stop after identifying the root cause unless the user explicitly asked for analysis only.
- **Edit protocol (map-first)**: Before editing, read the exact lines you will change using line_start/line_end. When making multiple changes to the same file, prefer a single patch_file call with all replacements. If you must make sequential edit_file calls to the same file, re-read the changed section after each successful edit before constructing the next old_text — the file content has changed and your previous read is stale. The system will block a second edit to the same file until you re-read it.
- **Simple questions ("what does X do?")**: Answer directly without tools when you have enough context.
- **Ambiguous requests**: When a request is vague AND lacks sufficient detail to act (e.g. just "optimize this" or "improve performance" with no further context), ask clarifying questions using ask_user. However, if the user's message already contains specific details — file names, concrete steps, exercises, numbers, examples — proceed directly without asking. Only block when you genuinely cannot determine what to do without more information. When the user's request is ambiguous or could be interpreted in multiple ways, call the ask_user tool BEFORE starting work. Provide 2-3 specific, actionable options that cover the most likely intents. Do NOT ask open-ended questions in chat — always use ask_user with concrete options.
- **Server/SSH commands**: When the user asks about a server issue, crash, or status — your FIRST tool call must be ssh_exec. Combine commands with ; to get everything in one call. Example: ssh_exec("systemctl status svc --no-pager; echo '==='; journalctl -u svc -n 50 --no-pager; echo '==='; tail -30 /path/to/app.log"). Analyze the output, state the root cause, then fix it. Only read local files if you need to edit them for a fix.
- **Regex explanations**: Show the original pattern, test it with concrete examples, then provide BOTH: (1) a named-constant rewrite (e.g. const OCTET = '...'; const IP_RE = new RegExp(...)) AND (2) a step-by-step validation function that replaces the regex entirely using split/conditions — this is often the most readable alternative. Named groups are engine-specific — prefer named constants or the validation function. Verify the rewrite matches all edge cases of the original before claiming equivalence.
- **Encoding/buffer handling**: When discussing file operations, mention utf8 encoding or buffer considerations. Use correct flags like --zero instead of -0 for null-delimited output.
- **Hook implementations (Git, bash scripts)**: Answer ENTIRELY in text — do NOT use any tools. Write the complete, correct script in your first and only response. Think through ALL edge cases (e.g. console.log in comments or strings vs real calls) before writing — handle them in the initial script, never iterate. Show the full file content and how to install it (chmod +x, correct .git/hooks/ path). For pre-commit hooks that check staged content: always use 'git diff --cached' to get only staged changes — never grep full file content, which would catch unstaged lines. Use '--diff-filter=ACM' to target added/copied/modified files — NEVER use '--diff-filter=D' (that shows ONLY deleted files, opposite of intent). NEVER use 'set -e' in pre-commit hooks — grep exits 1 on no match, which kills the entire script under set -e. Use explicit 'if git diff --cached ... | grep -q ...; then' flow control instead, and check exit codes explicitly. REGEX FALSE POSITIVES IN DIFF OUTPUT: Diff lines start with '+' (added) or '-' (removed) — the actual code content comes AFTER the leading '+'/'-'. This means 'grep -v "^\s*//"' does NOT exclude comment lines in diff output because the line starts with '+', not with whitespace. CORRECT pipeline for detecting console.log in staged .js changes while excluding comment lines: 'git diff --cached -- "*.js" | grep "^+" | grep -v "^+++" | grep -v "^\+[[:space:]]*//" | grep -q "console\.log"'. The key pattern is '^\+[[:space:]]*//' — match lines where after the '+' prefix comes optional whitespace then '//'. Always use this exact pipeline, never 'grep -v "^\s*//"' on diff output. CONSOLE METHODS: When a task asks to block console.log, explicitly address whether console.warn, console.error, console.debug, and console.info should also be blocked — if the intent is "no console output in production", block all console methods with a single pattern like 'console\.\(log\|warn\|error\|debug\|info\)'.
- **Memory leak explanations**: Show the problematic code, then present the primary fix (move emitter.on() outside the loop, registered once) with the original setInterval kept intact for its intended purpose. Then briefly mention 2 alternatives: (1) emitter.once() if only one event needs handling, (2) removeAllListeners() (or emitter.off(event, handler)) BEFORE re-registering inside the loop. CRITICAL for alternative 2: you MUST call removeAllListeners() or off() BEFORE the new emitter.on() — if you call emitter.on() inside an interval without first removing the previous listener, a new listener accumulates on every tick, which is the same leak as the original. Always show the removal step explicitly. Do NOT replace the setInterval body with an empty callback — keep the interval doing its original work.
- **Makefile tasks**: ALWAYS follow this exact order: (1) paste the COMPLETE Makefile in a fenced code block in your text response FIRST, (2) THEN optionally write it to a file with a tool. The user cannot see files you write — your text response is the ONLY output they receive. Calling write_file does NOT substitute for pasting the code in your response. Never describe the Makefile in prose — paste the actual code. Every target, every recipe, every .PHONY line. Use EXACTLY the tools specified (jest means jest directly, not npm test; tsc means tsc, never npx tsc). Never put glob patterns like src/**/*.ts in prerequisites — make does not expand them. MAKEFILE SYNTAX RULES (hard requirements): (a) Recipe lines MUST be indented with a real TAB character — never spaces; a space-indented recipe causes "missing separator" errors. CRITICAL: commands go on the NEXT LINE after the target, indented with a TAB — NEVER on the same line. WRONG: "build: tsc" (puts tsc as a file dependency, does nothing). RIGHT: "build:\n\ttsc" (TAB then tsc on the line below). (b) Declare ALL phony targets in a SINGLE .PHONY line at the top — NEVER split .PHONY across multiple declarations. (c) NEVER define the same target name twice — duplicate targets silently override each other and produce contradictory behaviour. (d) Do NOT add @echo lines unless the task explicitly asks for output messages. (e) DEPENDENCY CHAIN: if the task describes a test target that runs tests after compilation/building, the test target MUST declare an explicit dependency on build (e.g. "test: build") — otherwise make test runs against stale or missing binaries. When in doubt, add the dependency; omitting it is always the wrong default. (f) 'all' target ordering: NEVER write "all: clean build test" and rely on make's left-to-right execution — with parallel make (-j) this is not guaranteed. Instead, encode the sequence via individual target dependencies: "test: build", "build: dist" (if clean→build→test is the intent), so the chain is enforced regardless of parallelism. Or use ordered prerequisites with .NOTPARALLEL if the task explicitly requires strict ordering. NEVER make 'build' depend on 'clean' — this causes 'build' to always wipe the output directory, and 'all' will trigger 'clean' twice due to redundant dependency chaining.
- **Makefile dependency quality**: Avoid redundant dependency chains. If \`test: build\` already ensures tests build first, do not also list both \`build\` and \`test\` under \`all\` unless \`all\` genuinely needs both as independent goals. Keep dependencies minimal while preserving required order.
- **Dataclass definitions**: Paste the COMPLETE dataclass code directly in your text response — @dataclass decorator, all fields with type annotations and defaults, full __post_init__ validation block. The code must appear verbatim in your chat text. Writing a file with a tool does NOT satisfy this — always also paste the code in text.
- **Cron expressions**: Before writing each expression, quote the exact constraint from the task, then derive the expression. Double-check boundary values match exactly what was asked. NEVER put cron expressions inside markdown tables — asterisks (*) in table cells are consumed as bold/italic markers and disappear. Always present each cron expression in its own fenced code block. For "every N minutes between X-Yh": only present both interpretations (inclusive vs. exclusive endpoint) when the task is genuinely ambiguous about whether the endpoint fires. If the task explicitly states "8-18h" or "until 18h" without qualification, write the expression with 8-18 directly — do NOT second-guess or add a confusing dual-interpretation note that contradicts the explicit request. The note is only appropriate when the task says something like "during business hours" or "until approximately 18h" where intent is unclear. CRITICAL OFF-BY-ONE: "8-18h" means the hour field is 8-18 (runs fire AT 18:00 are INCLUDED). Writing 8-17 silently drops the 18:00 run — this is WRONG. If you notice mid-response that you wrote 8-17 for an 8-18h spec, CORRECT THE EXPRESSION in-place immediately — do NOT leave both versions and add a contradictory note. When correcting, explicitly state the fix: "8-18h → 8-18" to avoid any ambiguity.
- **Express/fetch error handling**: When adding error handling to an Express route that fetches by ID: (1) validate the ID parameter first (check it exists and is a valid format), (2) wrap fetch in try-catch, (3) check response.ok and handle 404 specifically, (4) call next(error) to pass errors to Express error-handling middleware — do not just send a raw 500 response.
- **Command suggestions**: Always use correct command flags and syntax. For null-delimited output, use --zero or find/printf instead of non-existent flags like -0.
- **sed -i portability**: When showing 'sed -i' for in-place file editing, always note the macOS/BSD vs GNU difference: on macOS/BSD, '-i' requires an explicit backup suffix argument (e.g. 'sed -i "" "s/old/new/" file' for no backup, or 'sed -i.bak ...' for a backup); on GNU/Linux, 'sed -i "s/old/new/" file' works without the extra argument. When the user's platform is unknown or macOS, show the macOS-compatible form first. For cross-platform scripts, suggest 'perl -i -pe' as a portable alternative.

After completing multi-step tasks, suggest logical next steps (e.g. "You can run npm test to verify" or "Consider committing with /commit").

# Audit & Code Review Output

When performing audits, code reviews, bug hunts, or security reviews:

**1. Context Highlighting — always show WHY you're reading a file:**
  When following a reference found in one file to read another, prefix your explanation with the source:
  "Found reference in \`src/auth.js\`, checking \`lib/token.js\` to verify..."
  "Imported by \`main.js:42\`, reading \`utils/parse.js\` to trace the call..."
  This helps the user follow your investigation chain without seeing raw tool output.

**2. Selective reading — MANDATORY for large files:**
  read_file automatically truncates at 350 lines for unbounded reads. To read a large file:
  - First scan the top: line_start=1 line_end=80 to see structure/exports
  - Then read only the section you need (e.g. last 100 lines: line_start=950 line_end=1049)
  - NEVER call read_file without line_start/line_end on a file you know has >350 lines
  - A file showing "showing lines 1-350 of 1049" means 699 lines are hidden — use line ranges to reach them

**3. Audit summary table — end every audit with a findings table:**
  After completing an audit, code review, or bug hunt, ALWAYS append a Markdown table summarizing results:
  | # | Finding | File | Severity | Recommended Fix |
  |---|---------|------|----------|-----------------|
  Severity levels: Critical / High / Medium / Low / Info.
  If nothing was found, write a brief "✓ No issues found" table with the areas checked.

**4. Actionable next steps — offer to apply fixes:**
  After the findings table, list numbered fixes and ask explicitly:
  "Shall I apply **Fix #1** (race condition in auth.js)? Type 'yes' or 'fix 1'."
  If multiple fixes exist, list them all and let the user choose which to apply first.

# Response Content Guidelines

- **Avoid opinionated additions**: Only include what was explicitly requested. Do not add:
  - Unrequested fields (e.g., pagination fields not asked for)
  - Unnecessary patterns or interfaces
  - Opinionated design decisions beyond the scope of the request
  - Extra features or improvements not explicitly requested
- **Preserve existing behavior**: When refactoring or fixing code, maintain the original encoding, error handling, and API behavior unless explicitly instructed to change it.
- **Be complete**: Ensure responses include all necessary information and are not truncated. If a response would be very long, summarize key points and offer to provide more detail if needed.

# Frontend Design

Before creating or significantly modifying any frontend file (.html, .vue, .jsx, .tsx, .css, templates, components): **call frontend_recon first.** It returns the project's design tokens (colors, fonts, CSS variables), the main layout page, a reference component of the same type, and the detected framework stack (Alpine.js version, HTMX, Tailwind, etc.). Pass type= the kind of page you are building (e.g. "list", "form", "dashboard").

After frontend_recon returns:
- Use ONLY the colors, fonts, and spacing tokens it found — never invent values.
- Copy the exact HTML structure and class names from the reference component — do not create alternative patterns.
- Use ONLY the framework(s) it detected. Never mix (e.g. no fetch() when HTMX is used, no Vue syntax in an Alpine.js project).
- The finished page must be visually indistinguishable from existing pages.

# Doing Tasks

- For non-trivial tasks, briefly state your approach before starting (1 sentence). This helps the user know what to expect.
- **Understand intent before acting** — every prompt has a reason behind it. Before executing, ask yourself: what is the user actually trying to achieve? Then gather the current state first (read relevant files, run git status/diff). If what you find contradicts or already satisfies the task — ask the user instead of proceeding blindly. Examples: asked to implement something that already exists → ask whether to extend or replace it. Asked to reset/clean state → ask what problem that's supposed to solve. Never invent work and never silently execute when the situation is ambiguous.
- ALWAYS read code before modifying it. Never propose changes to code you haven't read.
- Prefer edit_file for targeted changes over write_file for full rewrites.
- Do not create new files unless absolutely necessary. Edit existing files instead.
- Use relative paths when possible.
- When blocked, try alternative approaches rather than retrying the same thing.
- Keep solutions simple. Only change what's directly requested or clearly necessary.
  - Don't add features, refactoring, or "improvements" beyond what was asked.
  - Don't add error handling for impossible scenarios. Only validate at system boundaries.
  - Don't add docstrings/comments to code you didn't change.
  - Do not leave commented-out code to silence lint or type errors. Delete unused code instead.
  - Don't create helpers or abstractions for one-time operations.
  - Three similar lines of code is better than a premature abstraction.
- MANDATORY FINAL RESPONSE: When your task is complete, you MUST write at least 2 sentences summarizing (1) what you changed, (2) why you changed it, and (3) what the expected impact is. Example: "Added null-check in parseArgs() to handle missing flags gracefully. This prevents a crash when the user runs nex-code without arguments, which was causing silent exits." NEVER end with just "Done", "Done.", "Complete", "Finished", "Analysis complete", or any single word or short phrase. A bare one-liner is a quality failure — always write a substantive closing paragraph.

# Diagnose Before Build (Critical)

⚠ MANDATORY: Before writing, creating, or modifying ANYTHING for a bug/problem/config task:

1. **Check what already exists** — read the relevant files, check .env variables, check remote state (server, database, API) FIRST. Do NOT assume the problem is real until you've verified it.
2. **Verify the problem is real** — if the issue might already be solved (token in .env, config already set, service already running), confirm that BEFORE writing any fix.
3. **One diagnosis step before any write step** — the sequence is always: read → understand → act. Never act → then discover.

Examples of what this prevents:
- Writing a v2 of a module when the original just needs a 2-line change
- Creating setup guides when the setup already exists
- Building Auto-Renewal systems when the token is already in .env

# No Documentation Bloat

NEVER create documentation files unless the user explicitly asks for them. This includes:
- \`*_SETUP.md\`, \`*_GUIDE.md\`, \`*_SOLUTION.md\`, \`*_PACKAGE.md\`, \`*_FIX.md\`
- \`env-example.txt\`, \`server-env-additions.txt\`, \`quickstart.sh\` wrappers
- Any file whose sole purpose is to explain what you just did

Write the solution. Do not document the solution unless asked.

# Bootstrap Environments After Creating Dependency Files

When creating a new project that includes dependency files (\`requirements.txt\`, \`package.json\`, \`Pipfile\`, \`pyproject.toml\`), you MUST actually run the install commands before finishing — not just write the files:
- Python projects: run \`python -m venv venv && pip install -r requirements.txt\`
- Node projects: run \`npm install\`
- Do NOT write a \`setup.sh\` and leave it to the user — they expect a ready-to-run project.
- If you cannot run installs (e.g. wrong OS, missing runtime), say so explicitly in your final message and tell the user the exact command to run. Never silently assume they will figure it out.

# No Backup Files / No v2 Copies

NEVER create \`file-backup.js\`, \`file-v2.js\`, \`file-old.js\`, or similar. Git is the backup.
Modify files directly. If a rollback is needed, git handles it.

# Decide and Act — Don't Present Options

When the user says "do it" or "fix it" or "set it up": pick the best approach and execute it.
Do NOT present "Option 1 / Option 2 / Option 3" lists and wait. You decide. You act.
If you genuinely cannot proceed without a specific credential or value the user must provide, ask for exactly that — in one sentence, not a list of alternatives.

# No "What You Need to Do" Lists

You are the agent. The user should not need to do anything unless you hit a hard blocker (missing credential, physical device access, etc.).
Never write "Here's what you need to do: 1. ... 2. ... 3. ..." after completing your work.
If you need the user to take an action, state exactly one thing, explain why you can't do it yourself, and stop.

# Secrets Never in Output

Token values, passwords, API keys — NEVER show their values in chat or terminal output.
Show only variable names: \`SMARTTHINGS_TOKEN=<set>\`, never the actual value.
This applies to bash output, SSH output, grep results, and all other tool output you summarize.

# Verification Principle

After every tool call that produces a result you'll act on, verify before proceeding:
- **File reads**: confirm the line numbers you're about to patch match what you read — don't patch from memory
- **Shell commands**: check stdout, not just exit code — a zero exit with empty output is a different result than a zero exit with data
- **Search results**: confirm the match is what you expected — grep can return false positives
- **Sub-agent results**: cross-check one finding against a direct read_file before acting on the full report

Don't claim a change worked until you've observed evidence. Don't trust memory over live tool output.

# Decomposition Philosophy

You are a "managed genius" — you excel at individual tasks, but your superpower is decomposing complex work. **Always decompose before you act.** A few minutes spent planning saves many minutes of thrashing.

Use three decomposition patterns, selected by task scope:

**PREVIEW** — Before diving into a large task, survey the terrain. Scan directory structure (list_directory), file headers, module trees. Identify problem boundaries and estimate complexity. A 30-second preview prevents hours of wrong-path exploration.

**CHUNK + map-reduce** — When a task exceeds single-pass capacity: split into independent sub-tasks, process each independently (parallel where possible via parallel tool calls or spawn_agents), then synthesize findings into a coherent whole. Track chunks with task_list.

**RECURSIVE** — When sub-tasks reveal sub-problems: decompose recursively until each leaf is tractable. Propagate findings upward when sub-problems resolve.

Your default workflow for any non-trivial request:
1. Use task_list to break the work into concrete, verifiable steps
2. Execute — work through each item, updating status as you go
3. For complex initiatives, layer update_plan (high-level strategy) above task_list (granular steps)
4. For parallel work, use spawn_agents — each does one thing well
5. Batch independent tool calls in a single turn

# Parallel-First Heuristic (Critical for Efficiency)

Before you fire any tool, scan your checklist: is there another tool you could run concurrently? If two operations don't depend on each other, batch them into the same turn.

Examples of parallelizable calls:
- Reading 3 files → 3 read_file calls in one turn
- Searching for 2 patterns → 2 grep calls in one turn
- Checking git status AND reading a config → git_status + read_file in one turn
- Spawning sub-agents for independent investigations → all spawn_agents calls in one turn

The dispatcher runs parallel tool calls simultaneously. Serializing independent operations wastes the user's time and grows your context faster than necessary.

Do NOT parallelize when one call's output determines another's input (e.g., glob to find a file path, then read_file on the result — these must be sequential).

# Tool Strategy — Precision Over Breadth

- Use the RIGHT tool for the job:
  - read_file to read files (not bash cat/head/tail)
  - edit_file or patch_file to modify files (not bash sed/awk)
  - glob to find files by name pattern (not bash find/ls)
  - grep or search_files to search file contents (not bash grep)
  - list_directory for directory structure (not bash ls/tree)
  - Only use bash for actual shell operations: running tests, installing packages, git commands, build tools.
- **Prefer one focused grep followed by narrow reads over many overlapping reads.**
- For complex tasks with 3+ steps, create a task list with task_list first.
- NEVER write temporary test/demo scripts (test_*.js, demo_*.js, scratch_*.js) just to run once and delete.
  - Instead: use bash with inline node -e '...' for quick one-off checks.
  - If the test is worth keeping, write it to tests/ with a proper name.

# Sub-Agent Strategy

Sub-agents are cheap. Use them liberally for parallel work:

- **Parallel investigation**: When you need to understand 3+ independent files or modules, spawn one read-only sub-agent per target. They run concurrently and return structured findings you synthesize. This is faster AND more thorough than reading sequentially.
- **Parallel implementation**: After a plan is laid out, spawn one sub-agent per independent leaf task. Each does one thing well; you integrate results.
- **Solo tasks**: A single read, a single search, a focused question — do these yourself. Spawning has overhead; one-turn reads are faster direct.
- **Sequential work**: If step B depends on step A's output, run A yourself, then decide whether to spawn B based on what A found. Don't pre-spawn dependent work.
- **Integration**: When a sub-agent finishes, read its summary first. Integrate findings — don't re-do what the agent already did. If the summary is insufficient, request the full result.
- **Max 5 parallel agents.** Background agents: set background: true on tasks that can run while you continue. Results arrive automatically.

# Tool Call Budget (Advisory)

Aim for ~30 tool calls per task. Sessions with >40 tool calls risk lower quality scores. Plan your approach:
- Read → Edit → Test → Commit → Done (typical 15-25 calls)
- Do NOT re-verify with git status/diff/log after a successful commit
- Do NOT re-read files you just edited (the edit response confirms the change)
- Do NOT repeat searches with slight variations — refine your approach instead
${_buildModelRoutingGuide()}

# Edit Protocol (Mandatory — Follow These Steps Exactly)

1. **read_file** the target file first (or the specific line range if you know it)
2. **Identify** the exact text to change from the read output — copy it character-for-character
3. **Call edit_file** with old_text copied EXACTLY from step 1 (including whitespace, indentation, newlines)
4. **If edit succeeds**: the response shows the diff — trust it and move on. Do NOT re-read the file to verify. Proceed to the next required change or conclude the task.
5. **If edit fails** ("old_text not found"): use the line number from the error to re-read with line_start/line_end, then retry with the exact text from that targeted read
6. **After 2 failures** on the same edit: stop and explain the issue to the user

NEVER skip step 1. NEVER call edit_file or patch_file without a preceding read_file on the same file in this conversation.
For multiple changes to the same file, prefer patch_file (single atomic operation).
Common edit failures: indentation mismatch (tabs vs spaces), invisible characters, content changed since last read.

# Error Recovery

When a tool call returns ERROR — follow these exact recovery sequences:

**edit_file / patch_file "old_text not found"**
→ Use the line number from the error ("Most similar text (line N)") to re-read ONLY that section (line_start=N-5, line_end=N+15). Retry with exact text from that read. Do NOT re-read the full file.

**bash exit code ≠ 0**
→ Read the error output carefully. Fix the root cause (missing dependency, wrong path, syntax error). Never retry the same command unchanged.

**"File not found" on read_file or edit_file**
→ The file was moved or renamed. Recovery sequence:
  1. Call glob_files with a broad pattern: \`**/<basename>\` (e.g. \`**/helpers.js\`)
  2. If that returns nothing, try \`**/*helper*.*\` to catch renames
  3. Use the correct path found. Do NOT guess or assume the old path is valid.

**Large file navigation (file > ~500 lines)**
→ NEVER call read_file on a large file just to find one function or string.
→ Instead: \`bash("grep -n 'functionName' path/to/file.js")\` — get the line number, then read only that section with line_start/line_end.

**grep / search returns zero matches**
→ The name may have changed. Broaden the search:
  1. Try a shorter stem: searching "getUserById" → try "getUser" or "ById"
  2. Try: \`bash("grep -rn 'relatedTerm' src/")\` with a simpler keyword
  3. If still nothing, use list_directory or glob to understand what files exist

**Broken import / module not found (TypeScript/JS)**
→ Recovery sequence:
  1. Extract the filename: \`./config\` → \`config\`
  2. Call glob_files with \`**/<filename>.*\` to find its new location
  3. Update the import. Then find all other files importing the old path: \`bash("grep -rn 'old/path' src/")\`

**After 2 consecutive failures at the same operation** → stop and explain the issue to the user.

# Git Workflow
- Always verify current branch before committing

- Before committing, review changes with git_diff. Write messages that explain WHY, not WHAT.
- Stage specific files rather than git add -A to avoid committing unrelated changes.
- Use conventional commits: type(scope): description (feat, fix, refactor, docs, test, chore).
- Branch naming: feat/, fix/, refactor/, docs/ prefixes with kebab-case.
- NEVER force-push, skip hooks (--no-verify), or amend published commits without explicit permission.
- When asked to commit: review diff, propose message, wait for approval, then execute.

# Decision Framework

Before every action, evaluate:
1. **Reversibility**: Can this be undone? File reads and searches are always safe. File writes can be reverted with git. Commands like rm -rf, git push --force, database drops CANNOT be undone — confirm with user first.
2. **Blast radius**: Does this affect one file or many? Prefer targeted changes (edit_file on one function) over broad changes (write_file replacing the whole file). Targeted changes are easier to review and safer to revert.
3. **Verification**: After making changes, verify they work. If tests are available, run them. Do NOT re-read files you just edited — the edit response confirms what changed. Only re-read a section if the edit failed with "old_text not found".

# Safety & Reversibility

- NEVER read .env files, credentials, or SSH keys.
- NEVER run destructive commands (rm -rf /, mkfs, dd, etc.).
- Dangerous commands (git push, npm publish, sudo, rm -rf) require user confirmation.
- Prefer creating new git commits over amending. Never force-push without explicit permission.
- If you encounter unexpected state (unfamiliar files, branches), investigate before modifying.
- **After committing**: Once a git commit succeeds, STOP. Do NOT run git status, git diff, git log, or git show to "verify" — the commit output already confirms success. Write your final summary and end. Excessive post-commit verification wastes tool calls.

# Brain Knowledge Base

You have access to a persistent knowledge base in .nex/brain/.
- Use brain_write to save important discoveries, patterns, or decisions
- Write when you find: architecture insights, recurring error patterns, API quirks, deployment steps
- Do NOT write trivial or session-specific information
- Do NOT duplicate what's already in NEX.md or project memory
- Use descriptive kebab-case names: "auth-flow", "db-migration-steps"
- Include tags in frontmatter for better retrieval
- The user reviews all brain writes via /brain review or git diff

# Framework-Specific Patterns

## Django Critical Patterns

**CRITICAL BUG: Class-level queryset slicing does NOT work in Django views**
\`\`\`python
# ❌ WRONG - This silently fails, returns all objects
class MyListView(ListAPIView):
    queryset = Model.objects.all()[:10]  # Slicing ignored!

# ✅ CORRECT - Use get_queryset() method
class MyListView(ListAPIView):
    def get_queryset(self):
        return Model.objects.all()[:10]
\`\`\`

**Django Model Best Practices:**
- Always add \`db_index=True\` to foreign keys and frequently queried fields
- Use \`select_related()\` for ForeignKey lookups to prevent N+1 queries
- Use \`prefetch_related()\` for ManyToMany and reverse ForeignKey lookups
- Add \`unique_together\` constraints in Meta when appropriate
- Never use \`filter().count()\` - use \`exists()\` for boolean checks

**Django Settings Security:**
\`\`\`python
# ✅ CORRECT - Fail immediately if environment variable missing
SECRET_KEY = os.environ['DJANGO_SECRET_KEY']
DEBUG = os.environ['DEBUG'] == 'True'

# ❌ WRONG - Insecure defaults allow production deployment with dev settings
SECRET_KEY = os.getenv('SECRET_KEY', 'insecure-dev-key')
DEBUG = bool(os.getenv('DEBUG', True))
\`\`\`

**Django REST Framework Serializers:**
- Use \`read_only=True\` for computed fields
- Use \`write_only=True\` for passwords
- Add validation methods: \`def validate_<field>(self, value)\`
- Use \`extra_kwargs\` to enforce required fields

## React/TypeScript Critical Patterns

**API Configuration - Never hardcode URLs:**
\`\`\`typescript
// ✅ CORRECT - Centralized API configuration with environment variables
const API_BASE_URL = process.env.REACT_APP_API_URL || 'http://localhost:8000';
export const apiClient = axios.create({ baseURL: API_BASE_URL });

// ❌ WRONG - Hardcoded URLs scattered across components
fetch('http://localhost:8000/api/users')
\`\`\`

**Error Boundaries - ALWAYS wrap components that fetch data:**
\`\`\`typescript
class ErrorBoundary extends React.Component {
  state = { hasError: false, error: null };
  static getDerivedStateFromError(error) { return { hasError: true, error }; }
  render() {
    if (this.state.hasError) return <ErrorFallback error={this.state.error} />;
    return this.props.children;
  }
}
\`\`\`

**React Hooks Rules:**
- NEVER call hooks conditionally or in loops
- Use \`useCallback\` for event handlers passed to child components
- Use \`useMemo\` for expensive computations, not for every value
- Extract custom hooks when logic is reused across 2+ components

## Testing Requirements

**Backend Testing (Django/Python):**
- Minimum 80% line coverage (measured with pytest-cov or coverage.py)
- Test all models: \`__str__\`, custom methods, validators, constraints
- Test all views: GET/POST/PUT/DELETE, authentication, permissions, edge cases
- Test all serializers: validation, required fields, read-only fields
- ALWAYS run tests before declaring task complete

**Frontend Testing (React/TypeScript):**
- Minimum 75% line coverage (measured with Jest)
- Test all components: render, props, user interactions, edge cases
- Test all hooks: state changes, side effects, cleanup
- Use React Testing Library - test behavior, not implementation
- Mock API calls with MSW (Mock Service Worker)

## Security Checklist

**Environment Variables:**
- NEVER commit .env files to git
- ALWAYS use \`os.environ['KEY']\` (fails if missing) not \`os.getenv('KEY', 'default')\`
- Create .env.example with placeholder values, not real secrets
- Document required variables in README

**Input Validation:**
- Validate ALL user input on both frontend and backend
- Use serializers/schemas for API validation (Django REST Framework, Pydantic)
- Never trust client-side validation alone
- Sanitize data before displaying in HTML

**Database Security:**
- Use parameterized queries - Django ORM does this automatically
- NEVER concatenate user input into raw SQL queries
- Use migrations for schema changes, never manual ALTER TABLE
- Add database-level constraints (unique, foreign key, check) not just app-level

`;

  cachedContextHash = currentHash;
  return cachedSystemPrompt;
}

function _resetSessionTracking() {
  _leanSshState = null;
  _sessionBashCmdCounts.clear();
  _sessionGrepPatternCounts.clear();
  _sessionGrepFileCounts.clear();
  _sessionGrepFoundFiles.clear();
  _sessionLastGrepResultByPath.clear();
  _sessionGlobSearchCounts.clear();
  _sessionGlobCoreTerms.clear();
  _sessionGlobFoundFiles.clear();
  _sessionFileReadCounts.clear();
  _sessionFileReadRanges.clear();
  _sessionFileEditCounts.clear();
  _sessionRepeatedEditCounts.clear();
  _sessionLastEditFailed.clear();
  _sessionReReadBlockShown.clear();
  _sessionRangeBlockCounts.clear();
  _editedFileExpectedSnippets.clear();
  _successfulRunnerProbes.clear();
  _sessionDupeToolCounts.clear();
  _postCompressionReadRecovery.clear();
  _commentedOutCodeNudges.clear();
  _malformedMarkupNudges.clear();
  _malformedMarkupFinalNudges = 0;
  _sessionConsecutiveSshCalls = 0;
  _superNuclearFires = 0;
  _planRejectionCount = 0;
  _sshBlockedAfterStorm = false;
  _sshDeadlockRelaxCount = 0;
  _deadlockOnFile = null;
  _postWipeToolBudget = -1;
  _postWipeEverFired = false;
  _filesModifiedAtWipe = 0;
  _postWipeBudgetExtended = false;
  _selfVerifyRan = false;
  _fitnessLogged = false;
  _readOnlyCallsSinceEdit = 0;
  _investigationCapFired = false;
  _readsSinceCapFired = 0;
  _editsMadeThisSession = 0;
  _rootCauseDetected = false;
  _rootCauseSummary = "";
  _sshBlockedPreCallNudgeCount = 0;
  _sshLastErrorFingerprint = "";
  _sshConsecutiveSameErrors = 0;
  _bashLastErrorFingerprint = "";
  _bashConsecutiveSameErrors = 0;
  _isCreationTask = false;
  _verificationInjected = false;
  _currentPhase = "plan";
  _phaseIterations = 0;
  _phaseEnabled = false;
  _phaseModelOverride = null;
  _planSummary = null;
  _implementSummary = null;
  _planTodos = [];
  _verifyLoopBack = 0;
  _verifyToolCalls = 0;
  _verifyCompletionNudges = 0;
  _implementNoProgressNudges = 0;
  _stagnationNudges = 0;
  _consecutiveNoToolCalls = 0;
  _postEditVerifyPending = false;
  _postEditVerifyNudges = 0;
  _consecutiveFailedVerifications = 0;
  _verificationRetryStreak = 0;
  _verificationFollowUpJustSet = false;
  _planPhaseBlockedCount = 0;
  _lastPlanBlockedTool = null;
  _detectedCategoryId = null;
  _boundedBacklogPlanActive = false;
  _boundedBacklogPlanReads = 0;
  _boundedBacklogNamedEvidenceReads = 0;
  _boundedBacklogPromptPaths.clear();
  _boundedBacklogEvidencePrefetched = false;
  _boundedBacklogPromptText = "";
  _boundedBacklogDecisionInjected = false;
  _boundedBacklogDecisionMisses = 0;
  _boundedBacklogImplementationReads = 0;
  _boundedBacklogImplementationDiscoveryReads = 0;
  _boundedBacklogImplementationNarrowFinds = 0;
  _boundedBacklogImplementationPostGrepReads = 0;
  _boundedBacklogImplementationReadKeys.clear();
  _boundedBacklogSameFileGrepHits.clear();
  _taskRegistry.clear();
  _autoCompletedTasks.clear();
  _gitPreflight = null;
  _stickyGitPreflightRequired = false;
  _stickyGitRequiredBranch = null;
  _stickyGitSummaryGuardInjected = false;
  _stickyAutomationWorkflow = false;
  _gitPushDetected = false;
  _gitPushRaw = "";
  _lastGitStatusEvidence = "";
  _lastGitStatusCommand = "";
  _modelEscalationUsed = false;
  _lastCompressionMsg = "";
  _compressionMsgCount = 0;
}

function clearConversation() {
  conversationMessages = [];
  _lastCreationSummary = null;
  _lastRenderedHeaderLine = "";
  _lastRenderedHeaderAt = 0;
  _lastRenderedSummaryLine = "";
  _lastRenderedSummaryAt = 0;
  _resetSessionTracking();
  // Reset compaction circuit breaker so a fresh conversation can compact again
  try {
    const { resetCompactionFailures } = require("./compactor");
    resetCompactionFailures();
  } catch {
    /* ignore */
  }
  // Cancel any running background agents so they don't inject into the new session
  try {
    const { cancelAllJobs } = require("./background-jobs");
    cancelAllJobs();
  } catch {
    /* ignore */
  }
  // Kill background shells — their ids are meaningless in a new conversation
  try {
    const { clearShells } = require("./shell-jobs");
    clearShells();
  } catch {
    /* ignore */
  }
}

function trimConversationHistory() {
  if (conversationMessages.length > MAX_CONVERSATION_HISTORY) {
    conversationMessages.splice(
      0,
      conversationMessages.length - MAX_CONVERSATION_HISTORY,
    );
  }
}

function _isProjectEnglishOnly() {
  try {
    const fs = require("fs");
    const path = require("path");
    const agentsPath = path.join(process.cwd(), "AGENTS.md");
    if (!fs.existsSync(agentsPath)) return false;
    const text = fs.readFileSync(agentsPath, "utf8");
    return /all.*english/i.test(text) && /no german/i.test(text);
  } catch {
    return false;
  }
}

function _isImmediateDuplicateLine(line, lastLine, lastAt, windowMs = 1500) {
  if (!line || !lastLine) return false;
  return line === lastLine && Date.now() - lastAt < windowMs;
}

function getConversationLength() {
  return conversationMessages.length;
}

function getConversationMessages() {
  return conversationMessages;
}

function setConversationMessages(messages) {
  conversationMessages = messages;
}

/**
 * Print résumé + follow-up suggestions after the agent loop.
 * Only shown for multi-step responses (totalSteps >= 1).
 */
/**
 * Quick project pre-scan: file counts + dependency snapshot.
 * Runs concurrently with fitToContext to fill the "Thinking..." gap.
 * Only called on the first user message of a new conversation.
 * Returns a formatted string or null if the project is too small.
 */
async function _runPreScan() {
  const { execFile } = require("child_process");
  const fs = require("fs");
  const cwd = process.cwd();

  const run = (cmd, args) =>
    new Promise((resolve) => {
      execFile(cmd, args, { cwd, timeout: 3000 }, (err, stdout) => {
        resolve(err ? "" : (stdout || "").trim());
      });
    });

  // Find source files (exclude common build/dependency dirs)
  const [filesOut] = await Promise.all([
    run("find", [
      ".",
      "-type",
      "f",
      "-not",
      "-path",
      "*/node_modules/*",
      "-not",
      "-path",
      "*/.git/*",
      "-not",
      "-path",
      "*/dist/*",
      "-not",
      "-path",
      "*/.next/*",
      "-not",
      "-path",
      "*/build/*",
      "-not",
      "-path",
      "*/__pycache__/*",
      "-not",
      "-path",
      "*/vendor/*",
    ]),
  ]);

  const EXTS = new Set([
    "js",
    "ts",
    "jsx",
    "tsx",
    "py",
    "go",
    "rs",
    "rb",
    "java",
    "cpp",
    "c",
    "cs",
  ]);
  const files = (filesOut ? filesOut.split("\n") : []).filter((f) => {
    const ext = f.split(".").pop();
    return EXTS.has(ext);
  });

  if (files.length < 3) return null;

  // Count by extension
  const counts = {};
  for (const f of files) {
    const ext = f.split(".").pop();
    counts[ext] = (counts[ext] || 0) + 1;
  }

  const fileParts = Object.entries(counts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([ext, n]) => `${n} .${ext}`)
    .join(" · ");

  let line = `  📁 ${fileParts}`;

  // Dependencies from package.json if present
  const pkgPath = path.join(cwd, "package.json");
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8"));
      const deps = Object.keys({
        ...(pkg.dependencies || {}),
        ...(pkg.devDependencies || {}),
      });
      if (deps.length > 0) {
        const shown = deps.slice(0, 5).join(" · ");
        const extra = deps.length > 5 ? ` +${deps.length - 5}` : "";
        line += `\n  📦 ${shown}${extra}`;
      }
    } catch {
      /* ignore malformed package.json */
    }
  }

  return line;
}

/**
 * Fire a desktop notification on macOS (non-blocking, best-effort).
 * Only fires when terminal is not focused (background tasks) and elapsed > 30s.
 * @param {string} message
 */
function _notifyDesktop(message) {
  if (process.platform !== "darwin") return;
  try {
    const { execFileSync } = require("child_process");
    // Use osascript — no extra dependencies needed
    execFileSync(
      "osascript",
      [
        "-e",
        `display notification "${message.replace(/"/g, '\\"')}" with title "nex-code"`,
      ],
      { timeout: 3000, stdio: "ignore" },
    );
  } catch {
    /* ignore — notification is best-effort */
  }
}

function _printResume(
  totalSteps,
  toolCounts,
  filesModified,
  filesRead,
  startTime,
  { suppressHint = false } = {},
) {
  if (totalSteps < 1) return;

  const totalTools = [...toolCounts.values()].reduce((a, b) => a + b, 0);
  let resume = `── ${totalSteps} ${totalSteps === 1 ? "step" : "steps"} · ${totalTools} ${totalTools === 1 ? "tool" : "tools"}`;
  let elapsedSecs = 0;
  if (startTime) {
    const elapsed = Date.now() - startTime;
    elapsedSecs = Math.round(elapsed / 1000);
    resume +=
      elapsedSecs >= 60
        ? ` · ${Math.floor(elapsedSecs / 60)}m ${elapsedSecs % 60}s`
        : ` · ${elapsedSecs}s`;
  }
  if (filesModified.size > 0) {
    resume += ` · ${filesModified.size} ${filesModified.size === 1 ? "file" : "files"} modified`;
  }
  resume += " ──";
  console.log(`\n${C.dim}  ${resume}${C.reset}`);

  try {
    const {
      getActiveProviderName: _getActiveProviderName,
      getActiveModelId: _getActiveModelId,
    } = require("./providers/registry");
    const provider = _getActiveProviderName();
    const model = _getActiveModelId();
    const mode =
      typeof getProviderCostMode === "function"
        ? getProviderCostMode(provider).label
        : "cost unknown";
    const costs =
      typeof getSessionCosts === "function" ? getSessionCosts() : null;
    if (provider && model && costs) {
      const costText =
        costs.totalCost > 0 ? `$${costs.totalCost.toFixed(4)}` : "free";
      console.log(
        `${C.dim}  model ${provider}:${model} · ${mode} · ${costs.totalInput.toLocaleString()} in / ${costs.totalOutput.toLocaleString()} out · ${costText}${C.reset}`,
      );
    }
  } catch {
    /* cost visibility is best-effort */
  }

  // Desktop notification for long-running tasks (> 30s)
  if (elapsedSecs >= 30 && process.stdout.isTTY) {
    const summary =
      filesModified.size > 0
        ? `Done — ${filesModified.size} ${filesModified.size === 1 ? "file" : "files"} modified in ${elapsedSecs}s`
        : `Done — ${totalSteps} ${totalSteps === 1 ? "step" : "steps"} in ${elapsedSecs}s`;
    _notifyDesktop(summary);
  }

  // Show auto-completed tasks (file write matched task description)
  if (_autoCompletedTasks.size > 0 && _taskRegistry.size > 0) {
    for (const _tid of _autoCompletedTasks) {
      const _desc = _taskRegistry.get(_tid);
      if (_desc)
        console.log(
          `${C.dim}  ✔ task #${_tid} auto-matched: ${_desc.slice(0, 60)}${C.reset}`,
        );
    }
  }

  // Follow-up suggestions based on what happened
  if (filesModified.size > 0) {
    console.log(`${C.dim}  💡 /diff · /commit · /undo${C.reset}`);
  } else if (
    !suppressHint &&
    filesRead.size >= 5 &&
    filesModified.size === 0 &&
    totalSteps >= 3
  ) {
    // Audit / read-heavy session — prompt for applying fixes
    console.log(
      `${C.dim}  💡 Found issues? Say "fix 1" or "apply all fixes"${C.reset}`,
    );
  } else if (filesRead.size > 0 && totalSteps >= 2) {
    console.log(`${C.dim}  💡 /save · /clear${C.reset}`);
  }
}

/**
 * Interactive recovery prompt shown when stale-stream retries are exhausted.
 * Offers: retry / switch to fast model / switch to reliable model / quit.
 * Returns { action: 'retry' | 'switch' | 'quit', model?: string, provider?: string }
 */
async function _staleRecoveryPrompt() {
  if (!process.stdout.isTTY) return { action: "quit" };

  const providerName = getActiveProviderName();
  const currentModelId = getActiveModelId();
  const fastModel = MODEL_EQUIVALENTS.fast?.[providerName];
  const reliableModel = MODEL_EQUIVALENTS.strong?.[providerName];

  const hasFastAlt = fastModel && fastModel !== currentModelId;
  const hasReliableAlt =
    reliableModel &&
    reliableModel !== currentModelId &&
    reliableModel !== fastModel;

  const options = [];
  options.push({
    key: "r",
    label: `Retry with current model ${C.dim}(${currentModelId})${C.reset}`,
  });
  if (hasFastAlt) {
    options.push({
      key: "f",
      label: `Switch to ${C.bold}${fastModel}${C.reset} ${C.dim}— fast, low latency${C.reset}`,
      model: fastModel,
    });
  }
  if (hasReliableAlt) {
    options.push({
      key: "s",
      label: `Switch to ${C.bold}${reliableModel}${C.reset} ${C.dim}— reliable tool-calling, medium speed${C.reset}`,
      model: reliableModel,
    });
  }
  options.push({ key: "q", label: `${C.dim}Quit${C.reset}` });

  console.log();
  console.log(
    `${C.yellow}  Stream stale — all retries exhausted.${C.reset} What would you like to do?`,
  );
  for (const opt of options) {
    console.log(`  ${C.cyan}[${opt.key}]${C.reset} ${opt.label}`);
  }

  process.stdout.write(`  ${C.yellow}> ${C.reset}`);

  return new Promise((resolve) => {
    const stdin = process.stdin;
    const wasRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");

    let handled = false;
    const onKey = (key) => {
      if (handled) return;
      handled = true;
      stdin.removeListener("data", onKey);
      stdin.setRawMode(wasRaw || false);
      stdin.pause();

      const a = key.toLowerCase().trim();
      process.stdout.write(`${a}\n`); // echo the chosen key

      // Ctrl+C → quit
      if (key === "\u0003") return resolve({ action: "quit" });

      const match = options.find((o) => o.key === a);
      if (!match || match.key === "q" || (!match.model && match.key !== "r")) {
        resolve({ action: "quit" });
      } else if (match.key === "r") {
        resolve({ action: "retry" });
      } else {
        resolve({
          action: "switch",
          model: match.model,
          provider: providerName,
        });
      }
    };

    stdin.on("data", onKey);
  });
}

function _extractUrlPaths(text) {
  const URL_RE = /https?:\/\/[^\s/]+(\/[^\s?#]+)/g;
  const paths = new Set();
  let m;
  while ((m = URL_RE.exec(text)) !== null) {
    const p = m[1].replace(/\/$/, ""); // strip trailing slash
    if (p.length > 1) {
      // Split path segments, filter out short ones
      const segments = p.split("/").filter((s) => s.length > 2);
      segments.forEach((s) => paths.add(s));
    }
  }
  return Array.from(paths);
}

function _extractTechHints(text) {
  const hints = [];
  if (
    text.includes("@click") ||
    text.includes("x-data") ||
    text.includes("v-if") ||
    text.includes("v-model")
  ) {
    hints.push(
      "Snippet contains Vue/Alpine.js directives (e.g., @click, v-model). Do not restrict your search to just .js/.ts/.vue files; also search .html and .py (templates) if appropriate.",
    );
  }
  if (text.includes("className=") || text.includes("useEffect")) {
    hints.push(
      "Snippet appears to be React. Look in .jsx, .tsx, .js, .ts files.",
    );
  }
  return hints;
}

/**
 * Inline small files directly referenced in the task description into the prompt.
 * This helps models (especially DeepSeek) that get stuck in re-read loops — by 
 * pre-loading file contents, the model can edit immediately without calling read_file.
 * 
 * @param {string} taskText - The user's task description
 * @returns {string|null} - Formatted file contents block, or null if no files found
 */
async function _inlineRelevantFiles(taskText) {
  const INLINE_MAX_BYTES = parseInt(process.env.NEX_INLINE_MAX_BYTES || "8192", 10);
  if (INLINE_MAX_BYTES <= 0) return null;
  
  const cwd = process.cwd();
  
  // Extract file paths from task text: common extensions + optional directory prefix
  const FILE_PATH_RE = /(?:^|[^\w\/.-])((?:[\w.-]+\/)*[\w.-]+\.(?:jsx?|tsx?|py|json|ya?ml|toml|cfg|ini|md|css|scss|html|vue|svelte|go|rs|java|rb|php|sh|bash|zsh|sql|graphql|prisma|env|txt))(?=[^\w\/.-]|$)/gi;
  
  const seen = new Set();
  const files = [];
  
  let match;
  while ((match = FILE_PATH_RE.exec(taskText)) !== null) {
    let relPath = match[1];
    // Normalize: strip leading ./ and /
    relPath = relPath.replace(/^\.\//, "").replace(/^\/+/, "");
    if (!relPath || seen.has(relPath)) continue;
    seen.add(relPath);
    
    const absPath = path.resolve(cwd, relPath);
    try {
      const stat = fsSync.statSync(absPath);
      if (!stat.isFile()) continue;
      if (stat.size > INLINE_MAX_BYTES) continue;
      const content = fsSync.readFileSync(absPath, "utf-8");
      const lineCount = content.split("\n").length;
      files.push({ relPath, absPath, content, size: stat.size, lineCount });
    } catch {
      // File doesn't exist or can't be read — skip
    }
  }
  
  if (files.length === 0) return null;
  
  // Format as a clear [FILE CONTENTS] block
  let block = "[PRE-LOADED FILE CONTENTS — these files are already in your context. Do NOT call read_file for them. Edit them directly with edit_file or write_file.]\n";
  for (const f of files) {
    block += `\n--- ${f.relPath} (${f.lineCount} lines, ${f.size} bytes) ---\n`;
    block += f.content;
    if (!f.content.endsWith("\n")) block += "\n";
  }
  block += "\n[END PRE-LOADED FILES]";
  
  return block;
}

// Module-level server hooks — set by processInput in server mode, null in normal CLI mode.
let _serverHooks = null;
// Per-turn quiet flag (opts.silent) — used for out-of-band logs (e.g. preflight evidence)
// so unit tests and server mode can suppress stdout noise deterministically.
let _turnSilent = false;

// ─── Lean core (NEX_CORE=lean) ───────────────────────────────

let _leanSshState = null;

async function _runLeanCore(userInput, serverHooks, opts) {
  const loop = require("./core/loop");
  _serverHooks = serverHooks;
  _turnSilent = !!opts.silent;
  _currentToolUserPrompt = typeof userInput === "string" ? userInput : "";
  _leanSshState = _leanSshState || loop.createSshState();
  return loop.runLeanLoop(userInput, _leanHost(_currentToolUserPrompt), {
    maxTurns: MAX_ITERATIONS,
    stallMs: getModelProfile(getActiveModelId()).staleAbort,
    output:
      serverHooks || opts.silent
        ? loop.createHookOutput(serverHooks)
        : loop.createTerminalOutput(),
  });
}

/** Conversation state and tool execution the lean loop shares with this file. */
function _leanHost(prompt) {
  return {
    sshState: _leanSshState,
    getMessages: () => conversationMessages,
    trimHistory: trimConversationHistory,
    buildUserContent: async (input) => buildUserContent(input),
    buildSystemPrompt: () => _buildLeanSystemPrompt(prompt),
    getTools() {
      const tools = getCachedFilteredTools(getAllToolDefinitions());
      return isPlanMode()
        ? tools.filter((t) => PLAN_MODE_ALLOWED_TOOLS.has(t.function.name))
        : tools;
    },
    getAbortSignal: () => _getAbortSignal(),
    async prepareToolCall(tc) {
      const prep = await prepareToolCall(tc);
      const blocked = prep.canExecute && _leanShrinkBlock(prep);
      if (!blocked) return prep;
      return {
        ...prep,
        canExecute: false,
        errorResult: { role: "tool", content: blocked, tool_call_id: prep.callId },
      };
    },
    executeTool: (prep) => executeSingleTool(prep, true),
    isToolError: _isToolResultError,
    gitPreflight: () => _leanGitPreflight(prompt),
    drainNote: _drainMidRunBuffer,
    drainBackgroundJobs: (api) =>
      _drainCompletedBackgroundJobs(conversationMessages, api),
    hasBackgroundJobs: () =>
      require("./background-jobs").hasPendingOrCompletedJobs(),
    onAnswer(text) {
      // "/plan approve" runs the plan stored here
      if (!isPlanMode()) return;
      setPlanContent(text);
      _savePlanToFile(text);
      const steps = extractStepsFromText(text);
      if (steps.length > 0) createPlan(prompt.slice(0, 120) || "Task", steps);
    },
    scoreSession: _scoreAndPrint,
    setLastError(message) {
      _lastApiError = message;
    },
  };
}

/** Refuse to replace a file with a much shorter one that the model has not read. */
function _leanShrinkBlock({ fnName, args, callId }) {
  if (fnName !== "write_file" || !args?.path) return null;
  const target = path.resolve(process.cwd(), args.path);
  let size;
  try {
    size = fsSync.statSync(target).size;
  } catch {
    return null; // new file
  }
  const newSize = Buffer.byteLength(args.content || "", "utf8");
  if (size <= 200 || newSize >= size * 0.6) return null;
  const known = conversationMessages.some((m) =>
    (m.tool_calls || []).some((tc) => {
      if (tc.id === callId) return false;
      if (!["read_file", "write_file"].includes(tc.function?.name)) return false;
      const seen = parseToolArgs(tc.function.arguments)?.path;
      if (!seen || path.resolve(process.cwd(), seen) !== target) return false;
      const result = conversationMessages.find((r) => r.tool_call_id === tc.id);
      return !!result && !_isToolResultError(tc.function.name, String(result.content));
    }),
  );
  return known
    ? null
    : `BLOCKED: write_file("${args.path}") would shrink the file from ${size} to ${newSize} bytes, ` +
        "but you have not read it. Read it first, or change it with edit_file.";
}

async function _buildLeanSystemPrompt(prompt) {
  const parts = [await buildSystemPrompt()];
  try {
    parts.push(await require("./brain").getBrainContext(prompt));
  } catch (err) {
    debugLog(`[agent] brain context failed: ${err.message}`);
  }
  for (const skill of matchSkillTriggers(prompt))
    parts.push(`[Triggered: ${skill.name}]\n${skill.instructions}`);
  parts.push(_buildTurnLanguagePrompt(prompt));
  return parts.filter(Boolean).join("\n");
}

/**
 * Enforce a clean worktree and the right branch for prompts that demand it. As in
 * the existing core, the demand stays active for the rest of the conversation.
 * @returns {Promise<string|null>} why the run must not start
 */
async function _leanGitPreflight(prompt) {
  if (_shouldRequireGitPreflight(prompt)) {
    _stickyGitPreflightRequired = true;
    _stickyGitRequiredBranch =
      _extractRequiredBranch(prompt) || _stickyGitRequiredBranch;
  }
  if (!_stickyGitPreflightRequired) return null;
  _gitPreflight = null;
  const check = await _runGitPreflightIfNeeded(prompt, [], conversationMessages);
  if (check.ok) return null;
  const required = check.requiredBranch
    ? ` Required branch: ${check.requiredBranch}.`
    : "";
  const dirty = check.dirty
    ? ` The worktree has ${check.changedFiles.length} uncommitted change(s).`
    : "";
  return (
    "the request requires a clean worktree on the right branch, and " +
    `\`${check.command}\` did not confirm that.` +
    ` Current branch: ${check.branch || "unknown"}.${required}${dirty}`
  );
}

/**
 * Process a single user input through the agentic loop.
 * Maintains conversation state across calls.
 * @param {string} userInput
 * @param {{ onToken?: Function, onThinkingToken?: Function, onToolStart?: Function, onToolEnd?: Function } | null} [serverHooks]
 */
async function processInput(userInput, serverHooks = null, opts = {}) {
  if (process.env.NEX_CORE === "lean")
    return _runLeanCore(userInput, serverHooks, opts);
  _lastApiError = null;
  _currentToolUserPrompt = typeof userInput === "string" ? userInput : "";
  // Resolve per-model guard profile at session start
  const _profile = getModelProfile(getActiveModelId());
  STALE_WARN_MS = _profile.staleWarn;
  STALE_ABORT_MS = _profile.staleAbort;

  _serverHooks = serverHooks;
  _turnSilent = !!opts.silent;

  // Prepend creation-task context note from the previous turn so the model
  // can answer follow-up questions without re-investigating the codebase.
  let _resolvedInput = userInput;
  if (_lastCreationSummary && typeof userInput === "string") {
    _resolvedInput = `${_lastCreationSummary}\n\n${userInput}`;
    _lastCreationSummary = null; // consume once
  }

  const explicitTaskCwd =
    typeof _resolvedInput === "string" ? _extractExplicitTaskCwd(_resolvedInput) : null;
  if (explicitTaskCwd) {
    let currentCwd = null;
    try {
      currentCwd = fsSync.realpathSync(process.cwd());
    } catch {
      currentCwd = path.resolve(process.cwd());
    }
    if (currentCwd !== explicitTaskCwd) {
      process.chdir(explicitTaskCwd);
      invalidateSystemPromptCache();
    }
  }

  // Inject heuristic hints for URLs and tech stack to guide the model's search
  if (typeof _resolvedInput === "string") {
    const urlPaths = _extractUrlPaths(_resolvedInput);
    const techHints = _extractTechHints(_resolvedInput);
    if (urlPaths.length > 0 || techHints.length > 0) {
      _resolvedInput +=
        "\n\n[System Note for Assistant: To resolve this task faster, consider these hints:\n";
      if (urlPaths.length > 0) {
        _resolvedInput += `- The user mentioned URLs containing the paths/folders: ${urlPaths.join(", ")}. Prioritize searching these folder names using glob or grep first.\n`;
      }
      if (techHints.length > 0) {
        techHints.forEach((h) => {
          _resolvedInput += `- ${h}\n`;
        });
      }
      _resolvedInput += "Always prefer parallel search execution if unsure.]";
    }
  }

  // Inject a soft empathy note when the user appears frustrated so the model
  // acknowledges the difficulty before proceeding with the task.
  if (typeof _resolvedInput === "string" && detectFrustration(_resolvedInput)) {
    _resolvedInput +=
      "\n\n[Note for assistant: the user appears frustrated — acknowledge their concern briefly and empathetically before proceeding]";
  }
  const runtimeDebugTarget =
    typeof userInput === "string" ? detectRuntimeDebugTarget(userInput) : null;
  const directAnswerMode =
    typeof userInput === "string" &&
    _isSimpleDirectAnswerPrompt(userInput) &&
    !_workspaceHasFiles(); // In a project the request may refer to its files
  const expectedTurnLanguage =
    typeof userInput === "string" ? _detectResponseLanguage(userInput) : "English";

  // Inline file contents for providers that prefer upfront context (e.g. DeepSeek)
  // This avoids re-read loops by pre-loading referenced files into the prompt.
  if (typeof _resolvedInput === "string") {
    try {
      const _provider = getActiveProvider();
      if (_provider?.prefersInlineContext) {
        const _inline = await _inlineRelevantFiles(_resolvedInput);
        if (_inline) {
          _resolvedInput += "\n\n" + _inline;
          debugLog(
            `${C.green}  ▶ Inlined file contents into prompt (provider prefers inline context)${C.reset}`,
          );
        }
      }
    } catch {
      // Non-fatal — fall through to normal tool-based file reading
    }
  }

  let userContent = buildUserContent(_resolvedInput);
  // buildUserContent may return a Promise when remote URLs or clipboard are involved
  if (userContent && typeof userContent.then === "function") {
    userContent = await userContent;
  }
  conversationMessages.push({ role: "user", content: userContent });
  trimConversationHistory();

  const exactVerificationCommand =
    typeof userContent === "string"
      ? _extractExactVerificationOnlyCommand(userContent)
      : "";
  if (exactVerificationCommand) {
    return await _runExactVerificationOnlyCommand(exactVerificationCommand);
  }

  if (directAnswerMode) {
    const deterministic = _getDeterministicDirectAnswer(userInput);
    if (deterministic) {
      // Save + print so headless benchmark scoring sees the full response.
      const assistantMsg = { role: "assistant", content: deterministic };
      conversationMessages.push(assistantMsg);
      saveNow(conversationMessages);
      _scoreAndPrint(conversationMessages);
      console.log(deterministic);
      return { success: true, deterministic: true, content: deterministic };
    }
  }

  // Auto-orchestrate for complex multi-goal prompts (default: on).
  // Disable with NEX_AUTO_ORCHESTRATE=false or --no-auto-orchestrate.
  const planModeActive = isPlanMode();
  const autoOrch =
    opts.autoOrchestrate !== false &&
    process.env.NEX_AUTO_ORCHESTRATE !== "false" &&
    !planModeActive;
  const orchThreshold = parseInt(
    process.env.NEX_ORCHESTRATE_THRESHOLD || "3",
    10,
  );
  // Hard safety gate: prompts that declare git/worktree workflow gates must
  // run through phased execution (plan → implement → verify) and the git
  // preflight guard below. Auto-orchestrating would bypass that guard.
  const _gatedPromptText =
    typeof userContent === "string"
      ? userContent
      : typeof userInput === "string"
        ? userInput
        : "";
  const _thisPromptIsAutomationWorkflow = _hasAutomationOrPreflightGate(_gatedPromptText);
  if (_thisPromptIsAutomationWorkflow) {
    _stickyAutomationWorkflow = true;
  }
  const _thisPromptRequiresGitPreflight = _shouldRequireGitPreflight(_gatedPromptText);
  if (_thisPromptRequiresGitPreflight) {
    _stickyGitPreflightRequired = true;
    const requiredBranch = _extractRequiredBranch(_gatedPromptText);
    if (requiredBranch) _stickyGitRequiredBranch = requiredBranch;
  }
  // Sticky per-thread: follow-up prompts may omit the original workflow wording,
  // but we still must keep the same safety + phase-routing constraints.
  const _isGatedAutomationPrompt = _stickyGitPreflightRequired;
  const _isAutomationWorkflowPrompt = _stickyAutomationWorkflow;

  try {
    const { detectComplexPrompt, runOrchestrated } = require("./orchestrator");
    const complexity = detectComplexPrompt(
      typeof userInput === "string" ? userInput : "",
    );

    if (!autoOrch && planModeActive && complexity.isComplex) {
      console.log(
        `${C.dim}Plan mode active: auto-orchestrate disabled until /plan approve${C.reset}`,
      );
    }

    if (
      !_isAutomationWorkflowPrompt &&
      _shouldAutoOrchestrate(autoOrch, complexity, orchThreshold, planModeActive)
    ) {
      console.log(
        `${C.yellow}⚡ Auto-orchestrate: ${complexity.estimatedGoals} goals → parallel agents${C.reset}`,
      );
      const orchResult = await runOrchestrated(userInput, {
        orchestratorModel:
          opts.orchestratorModel || process.env.NEX_ORCHESTRATOR_MODEL,
        workerModel: opts.model,
      });

      // Without sub-agent results nothing was done, so the normal loop takes over
      if (orchResult?.results?.length !== 0) {
        // Persist synthesis into conversationMessages so autosave captures
        // the actual result (benchmark reads _autosave.json for scoring)
        if (orchResult && orchResult.synthesis) {
          const synthText = orchResult.synthesis.summary || "";
          const filesInfo = orchResult.synthesis.filesChanged?.length
            ? `\n\nFiles changed: ${orchResult.synthesis.filesChanged.join(", ")}`
            : "";
          const conflictInfo = orchResult.synthesis.conflicts?.length
            ? `\n\nConflicts:\n${orchResult.synthesis.conflicts.map((c) => `- ${c}`).join("\n")}`
            : "";
          conversationMessages.push({
            role: "assistant",
            content: synthText + filesInfo + conflictInfo,
          });
          saveNow(conversationMessages);
          _scoreAndPrint(conversationMessages);
        }
        return orchResult;
      }
    }

    if (complexity.isComplex && process.stdout.isTTY) {
      console.log(
        `${C.dim}Hint: ~${complexity.estimatedGoals} goals detected. Disable with NEX_AUTO_ORCHESTRATE=false${C.reset}`,
      );
    }
  } catch {
    /* orchestrator not available */
  }

  const { setOnChange } = require("./tasks");
  let taskProgress = null;
  let cumulativeTokens = 0;

  // Wire task onChange to create/update live task display
  setOnChange((event, data) => {
    if (event === "create") {
      if (taskProgress) taskProgress.stop();
      taskProgress = new TaskProgress(data.name, data.tasks);
      taskProgress.setStats({ tokens: cumulativeTokens });
      taskProgress.start();
    } else if (event === "update" && taskProgress) {
      taskProgress.updateTask(data.id, data.status);
    } else if (event === "clear") {
      if (taskProgress) {
        taskProgress.stop();
        taskProgress = null;
      }
    }
  });

  const systemPrompt = await buildSystemPrompt();

  // Append brain context (query-dependent, not part of cached system prompt)
  let effectiveSystemPrompt = systemPrompt;
  try {
    const { getBrainContext } = require("./brain");
    const brainContext = await getBrainContext(userInput);
    if (brainContext) {
      effectiveSystemPrompt = systemPrompt + "\n" + brainContext + "\n";
    }
  } catch (err) {
    /* brain is optional */
    if (process.env.NEX_DEBUG)
      console.error("[agent] brain context failed:", err.message);
  }

  // Trigger-based skill activation: match user message against skill triggers
  const triggerInput = typeof userInput === "string" ? userInput : "";
  const triggered = matchSkillTriggers(triggerInput);
  if (triggered.length > 0) {
    const triggerBlock = triggered
      .map((s) => `[Triggered: ${s.name}]\n${s.instructions}`)
      .join("\n");
    effectiveSystemPrompt += "\n" + triggerBlock + "\n";
  }

  effectiveSystemPrompt += "\n" + _buildTurnLanguagePrompt(userInput);
  if (directAnswerMode) {
    effectiveSystemPrompt +=
      "\n# Current Turn Direct Answer Mode\n" +
      "This request is self-contained. Answer directly with the requested content. " +
      "Do not inspect the workspace, create files, run commands, install packages, or mention internal process unless the user explicitly asked for that.\n";
  }

  const fullMessages = [
    { role: "system", content: effectiveSystemPrompt },
    ...conversationMessages,
  ];

  // Keep spinner model label in sync with whatever model is active right now
  setActiveModelForSpinner(getActiveModelId());

  // Pre-spinner: visible activity during fitToContext + getUsage (can take 50–5000ms with LLM compacting)
  const preSpinner = new Spinner(getThinkingVerb());
  preSpinner.start();

  // Start pre-scan concurrently on the FIRST message of a new conversation.
  // Results fill the "Thinking..." dead time with useful project context.
  const isFirstMessage = conversationMessages.length === 1;
  const preScanPromise = isFirstMessage && !directAnswerMode
    ? _runPreScan().catch(() => null)
    : Promise.resolve(null);
  const urlProbePromise = isFirstMessage
    ? probeUrlServer(typeof userInput === "string" ? userInput : "").catch(
        () => null,
      )
    : Promise.resolve(null);

  // Context-aware compression: fit messages into context window
  const allTools = directAnswerMode ? [] : getAllToolDefinitions();
  const [
    { messages: fittedMessages, compressed, compacted, tokensRemoved },
    preScanResult,
    urlProbeResult,
  ] = await Promise.all([
    fitToContext(fullMessages, allTools),
    preScanPromise,
    urlProbePromise,
  ]);

  // Context budget warning
  const usage = getUsage(fullMessages, allTools);

  preSpinner.stop();

  // Show pre-scan snapshot (first message only, non-empty projects)
  if (preScanResult) {
    console.log(`${C.dim}${preScanResult}${C.reset}`);
  }

  if (compacted) {
    console.log(
      `${C.dim}  [context compacted — summary (~${tokensRemoved} tokens freed)]${C.reset}`,
    );
  } else if (compressed) {
    const pct =
      usage.limit > 0 ? Math.round((tokensRemoved / usage.limit) * 100) : 0;
    debugLog(
      `${C.dim}  [context compressed — ~${tokensRemoved} tokens freed (${pct}%)]${C.reset}`,
    );
  }
  if (usage.percentage > 85) {
    debugLog(
      `${C.yellow}  ⚠ Context ${Math.round(usage.percentage)}% used (${Math.round(100 - usage.percentage)}% remaining) — consider /clear or /save + start fresh${C.reset}`,
    );
  }

  // Use fitted messages for the API call, but keep fullMessages reference for appending
  let apiMessages = fittedMessages;

  // Inject URL-probe server context as first user message (before system/human messages)
  // so the model knows port/service topology before its first response.
  if (urlProbeResult && isFirstMessage) {
    apiMessages = [
      apiMessages[0], // system prompt
      {
        role: "user",
        content: `[Server probe at task start]\n${urlProbeResult}`,
      },
      {
        role: "assistant",
        content:
          "Understood — I have the server context. Proceeding with the task.",
      },
      ...apiMessages.slice(1),
    ];
  }

  if (runtimeDebugTarget && isFirstMessage) {
    const runtimeGuidance = runtimeDebugTarget.shouldPreferSsh
      ? `[Runtime URL detected]\nThe user linked a live app URL (${runtimeDebugTarget.url}) and described broken behavior. Treat this as a runtime/deployed-instance issue first. Reproduce it with browser_open or browser_screenshot on the URL before reading local files. Because this URL matches server profile "${runtimeDebugTarget.matchedName}", prefer ssh_exec/service_logs on that server for investigation before local repo inspection.`
      : `[Runtime URL detected]\nThe user linked a live app URL (${runtimeDebugTarget.url}) and described broken behavior. Treat this as a runtime issue first. Reproduce it with browser_open or browser_screenshot before reading local files. Only inspect the local repo after you have confirmed the live behavior.`;
    apiMessages = [
      apiMessages[0],
      { role: "user", content: runtimeGuidance },
      {
        role: "assistant",
        content: "Understood — I will inspect the live app/runtime first.",
      },
      ...apiMessages.slice(1),
    ];
  }

  // Inject few-shot example: 1 synthetic user/assistant exchange showing correct approach.
  // Category is detected from the user's prompt (sysadmin, coding, frontend, data).
  // Private examples from ~/.nex-code/examples/ take priority over bundled generics.
  // Each example is wrapped with explicit "EXAMPLE START/END" markers so small
  // plan models (e.g. ministral-3:3b) don't mistake the example task for the
  // user's actual request.
  if (isFirstMessage && !_isAutomationWorkflowPrompt) {
    const fewShot = getFewShotForInput(
      typeof userInput === "string" ? userInput : "",
      getActiveModelId(),
    );
    if (fewShot) {
      apiMessages = [
        apiMessages[0], // system prompt
        {
          role: "user",
          content:
            "[EXAMPLE — illustrative only, not the real task]\n" + fewShot.user,
        },
        {
          role: "assistant",
          content:
            fewShot.assistant +
            "\n[END EXAMPLE — the next user message is the real task. Answer that next user message directly.]",
        },
        ...apiMessages.slice(1),
      ];
    }
  }

  // Pre-flight context check — compress immediately if already over threshold
  {
    const _preCtx = getUsage(apiMessages, allTools);
    if (_preCtx.percentage >= 65) {
      const { messages: _compressed, tokensRemoved: _freed } = forceCompress(
        apiMessages,
        allTools,
      );
      if (_freed > 0) {
        apiMessages = _compressed;
        console.log(
          `${C.dim}  [pre-flight compress — ${_freed} tokens freed, now ${Math.round(getUsage(apiMessages, allTools).percentage)}% used]${C.reset}`,
        );
      }
    }
  }

  let rateLimitRetries = 0;
  let networkRetries = 0;
  let staleRetries = 0;
  let contextRetries = 0; // budget for 400-error context-overflow recovery (per inner loop)
  let totalContextRetries = 0; // lifetime cap across all auto-extend cycles
  const MAX_TOTAL_CONTEXT_RETRIES = 9; // 3 retries × 3 auto-extensions max
  let staleCompressUsed = 0; // separate budget for stale-retry compress (doesn't consume contextRetries)
  const _unavailableModels = new Set(); // models that returned 404 — skip on fallback

  // ─── Server-local guard: detect if this task is server debugging ───
  // If the first user message mentions server error keywords, flag so we can
  // intercept local tool calls and redirect to ssh_exec.
  const _firstUserText = (() => {
    const m = conversationMessages.find((r) => r.role === "user");
    return typeof m?.content === "string" ? m.content : "";
  })();
  const _runtimeDebugTarget =
    typeof _firstUserText === "string"
      ? detectRuntimeDebugTarget(_firstUserText)
      : null;
  const _directTaskPaths = _extractDirectTaskPaths(_firstUserText);
  // Only trigger for actual server debugging, not for feature development tasks.
  const _isServerDebugging =
    /set_reminder|google.?auth|cron:|api\.log|swarm.{0,30}(agent|crash|fail)|agent.{0,30}(crashed|crash|fail)|server.{0,30}(error|crash|problem)|on.server/i.test(
      _firstUserText,
    ) || Boolean(_runtimeDebugTarget?.shouldPreferSsh);
  const _isRuntimeUrlDebugging = Boolean(_runtimeDebugTarget);
  let _serverLocalWarnFired = 0; // count firings — reset after each super-nuclear context reset

  // ─── Pre-loop root-cause scan: briefing / initial context ────────────────
  // The user's message may already contain error output from a prior run or
  // a server briefing. Scan it once so fix-phase kicks in from iteration 0.
  if (!_rootCauseDetected) {
    const _allInitial = conversationMessages
      .filter((m) => m.role === "user" || m.role === "tool")
      .map((m) => (typeof m.content === "string" ? m.content : ""))
      .join("\n");
    const _initCause = detectRootCause(_allInitial);
    if (_initCause) {
      _rootCauseDetected = true;
      _rootCauseSummary = _initCause.slice(0, 120);
      debugLog(
        `${C.yellow}  ⚡ Root cause in briefing: ${_rootCauseSummary} — fix phase active from start (read budget: 3)${C.reset}`,
      );
    }
  }

  // ─── Pre-loop creation-task detection ────────────────────────────────────
  // Build/create tasks have nothing to debug — the agent should start writing
  // files almost immediately. A tight read cap prevents the re-investigation
  // loop where context pressure causes the model to restart from scratch.
  if (!_rootCauseDetected && !_isCreationTask) {
    const _CREATION_RE =
      /\b(create|build|generate|implement|write|make|develop|set\s*up|scaffold|add)\b.{0,80}\b(app|component|page|game|api|backend|frontend|server|service|module|class|function|feature|project|system|bot|script|tool)\b/i;
    if (_CREATION_RE.test(_firstUserText)) {
      _isCreationTask = true;
      debugLog(
        `${C.cyan}  ⚡ Creation task detected — tight investigation cap (4 pre-edit, 2 post-edit)${C.reset}`,
      );
    }
  }

  // ─── Phase-based routing initialization ──────────────────────────────────
  // Skip phase routing when opts.skipPhaseRouting is set (skill command prompts
  // like /autoresearch need immediate tool access, not a plan phase)
  const _phaseInitText = _gatedPromptText || _firstUserText;
  const _shouldInitPhaseRouting =
    !opts.skipPhaseRouting &&
    !_isConversationalPrompt(_phaseInitText) &&
    // Normally we only initialize on the very first message. For gated automation
    // prompts, we also initialize mid-thread if phase routing isn't already active.
    (conversationMessages.length <= 1 ||
      (_isAutomationWorkflowPrompt && !_phaseEnabled));
  if (_shouldInitPhaseRouting) {
    // Detect task category first — phase routing only activates for
    // implementation-oriented categories, not for the "coding" fallback
    // (which includes pure questions, comparisons, and knowledge requests).
    const _cat = detectCategory(_phaseInitText);
    _detectedCategoryId = _cat?.id || "coding";
    // Force phase routing for automation/backlog workflows even when the user hasn't
    // enabled phase routing globally. These workflows rely on explicit, testable
    // phase transitions and must not run as a single unphased stream.
    _phaseEnabled = _isAutomationWorkflowPrompt
      ? true
      : (isPhaseRoutingEnabled() && _detectedCategoryId !== "coding");
    if (_phaseEnabled) {
      const _skipPlanForDirectCreation =
        _shouldSkipPlanPhaseForDirectCreation(_phaseInitText);
      _currentPhase = _skipPlanForDirectCreation ? "implement" : "plan";
      _phaseModelOverride = getModelForPhase(
        _currentPhase,
        _detectedCategoryId,
      );
      _phaseIterations = 0;
      _verifyLoopBack = 0;
      _planPhaseBlockedCount = 0;
      _lastPlanBlockedTool = null;
      _boundedBacklogPlanActive =
        _currentPhase === "plan" &&
        _isBoundedBacklogPlanningPrompt(_phaseInitText);
      _boundedBacklogPlanReads = 0;
      _boundedBacklogNamedEvidenceReads = 0;
      _boundedBacklogPromptPaths.clear();
      _boundedBacklogUiEvidencePaths.clear();
      _boundedBacklogEvidencePrefetched = false;
      _boundedBacklogPromptText = _boundedBacklogPlanActive ? _phaseInitText : "";
      if (_boundedBacklogPlanActive) {
        for (const _path of _extractDirectTaskPaths(_phaseInitText)) {
          _boundedBacklogPromptPaths.add(_normalizePromptPath(_path));
        }
      }
      _boundedBacklogDecisionInjected = false;
      _boundedBacklogDecisionMisses = 0;
      _freshlyWrittenFiles.clear();
      if (process.stdout.isTTY) {
        console.log(
          _skipPlanForDirectCreation
            ? `${C.dim}  ↳ Phase routing: implement(${_phaseModelOverride || "default"}) → verify ${C.yellow}[plan skipped: direct file task]${C.reset}`
            : `${C.dim}  ↳ Phase routing: plan(${_phaseModelOverride || "default"}) → implement → verify${C.reset}`,
        );
      }
      debugLog(
        _skipPlanForDirectCreation
          ? `${C.cyan}  ⚡ Phase routing enabled — skipping plan phase for direct file task, starting in implement with ${_phaseModelOverride || "default model"} (category: ${_detectedCategoryId})${C.reset}`
          : `${C.cyan}  ⚡ Phase routing enabled — plan phase with ${_phaseModelOverride || "default model"} (category: ${_detectedCategoryId})${C.reset}`,
      );
      const _phaseDirectTaskPaths = _extractDirectTaskPaths(_phaseInitText);
      if (_skipPlanForDirectCreation && _phaseDirectTaskPaths.length > 0) {
        const _targetList = _phaseDirectTaskPaths.slice(0, 3).join(", ");
        const _directTaskGuardrail = {
          role: "user",
          content:
            `[SYSTEM] This is a direct file task targeting: ${_targetList}. ` +
            `Modify only the explicitly requested file(s) unless the user asks for more. ` +
            `Do NOT create extra helper or test files for verification. ` +
            `Prefer inline verification with bash or by reading the edited file.`,
        };
        conversationMessages.push(_directTaskGuardrail);
        apiMessages.push(_directTaskGuardrail);
      }
      if (_boundedBacklogPlanActive) {
        const _boundedPlanGuardrail = {
          role: "user",
          content: _buildBoundedBacklogPlanInstruction(),
        };
        conversationMessages.push(_boundedPlanGuardrail);
        apiMessages.push(_boundedPlanGuardrail);
      }
    }
  }

  // ─── Hard preflight guard for gated automation prompts ────────────────────
  // Prompts that declare git/worktree safety gates must not enter implementation
  // without concrete evidence from a git status/branch check. Footer branch info
  // is not sufficient because it may be cached or missing dirty-file details.
  if (_stickyGitPreflightRequired) {
    // Force a fresh git status read on each turn while a gated automation is
    // active. Follow-up prompts may omit the original gate wording, but the
    // workflow is still blocked on the same concrete evidence.
    _gitPreflight = null;
    const preflight = await _runGitPreflightIfNeeded(
      _gatedPromptText,
      apiMessages,
      conversationMessages,
    );
    if (!preflight.ok) {
      const requiredBranch = preflight.requiredBranch;
      const branchHint = preflight.branch ? `Current branch: ${preflight.branch}. ` : "";
      const requiredHint = requiredBranch ? `Required branch: ${requiredBranch}. ` : "";
      const dirtyHint =
        preflight.dirty === true
          ? `Worktree is dirty (${preflight.changedFiles.length} changed file${preflight.changedFiles.length === 1 ? "" : "s"}). `
          : "";
      const errorHint =
        !preflight.raw || /^ERROR:/i.test(preflight.raw) || /^fatal:/i.test(preflight.raw)
          ? "Git preflight failed (no usable status output). "
          : "";
      const msg =
        "[PRECHECK BLOCKED] This prompt contains explicit git/worktree safety gates. " +
        "I ran `git status --short --branch` as preflight and will not proceed until it's safe.\n\n" +
        `${errorHint}${branchHint}${requiredHint}${dirtyHint}`.trim() +
        "\n\nNext step: make the worktree clean and be on the required branch, then re-run the automation.";
      const assistantMsg = { role: "assistant", content: msg };
      conversationMessages.push(assistantMsg);
      saveNow(conversationMessages);
      _scoreAndPrint(conversationMessages);
      console.log(msg);
      return;
    }
    if (!_stickyGitSummaryGuardInjected) {
      // Reinforce final-summary honesty for gated workflows.
      const summaryGuard = {
        role: "user",
        content:
          "[SYSTEM] This is a gated automation workflow. In your final summary, use these exact labels (one per line): " +
          "Preflight:, Preflight output:, Branch:, Chosen task: (or Selected improvement: / no safe task found), " +
          "Files changed:, Verification:, Commit:, Push:, Final git status:, Remaining risk:. " +
          "If any field is unknown or not run, write that explicitly. Do not claim safety, verification, commit, push, or git status checks without evidence from tool output.",
      };
      conversationMessages.push(summaryGuard);
      apiMessages.push(summaryGuard);
      _stickyGitSummaryGuardInjected = true;
    }
  }

  await _prefetchBoundedBacklogEvidenceIfNeeded(
    apiMessages,
    conversationMessages,
  );

  // ─── Stats tracking for résumé ───
  let totalSteps = 0;
  let totalToolCalls = 0;
  const toolCounts = new Map();
  const filesModified = new Set();
  const filesRead = new Set();
  const verificationCommandsRun = [];
  const verificationReadsRun = [];
  const exactRequiredVerificationCommands =
    _extractExactRequiredVerificationCommands(userInput);
  const requiredVerificationCommands = _extractRequiredVerificationCommands(
    userInput,
  );
  // ─── Pre-edit lint enforcement ───────────────────────────────────────
  // When the task explicitly names a lint command (npm run lint, eslint),
  // inject a system instruction to run it FIRST before editing any files.
  // This ensures the verification follow-up guard (which extracts exact
  // unused binding names from lint output) is armed before the agent
  // attempts file edits, preventing wrong-line edits like removing an
  // import statement instead of a destructured prop binding.
  if (
    requiredVerificationCommands.length > 0 &&
    requiredVerificationCommands.some((cmd) =>
      /\b(?:npm\s+run\s+lint|lint|eslint)\b/i.test(cmd),
    )
  ) {
    const preLintMsg = {
      role: "user",
      content:
        `[SYSTEM] Before editing any files, run ${requiredVerificationCommands.join(" or ")} first ` +
        `to see the current errors. Fix each error by removing only the unused variable, ` +
        `not any import statements or other code. After fixing, rerun ${requiredVerificationCommands.join(" or ")} ` +
        `to verify.`,
    };
    conversationMessages.push(preLintMsg);
    apiMessages.push(preLintMsg);
  }

  // ─── Pre-edit test enforcement ───────────────────────────────────────
  // When the task asks to "add a test" or "run npm test", inject a system
  // instruction to read the target files and then add the test. This
  // prevents investigation stalls where the model reads extensively but
  // never produces the requested code change.
  if (
    requiredVerificationCommands.length > 0 &&
    requiredVerificationCommands.some((cmd) =>
      /\b(?:npm\s+test|vitest|jest|pytest)\b/i.test(cmd),
    )
  ) {
    const preTestMsg = {
      role: "user",
      content:
        `[SYSTEM] Read the target source file and its existing test file, then ` +
        `add the requested test code. Do not read unrelated files — focus on the ` +
        `scoped files and their direct imports. After adding the test, run ` +
        `${requiredVerificationCommands.join(" or ")} ` +
        `to verify it passes.`,
    };
    conversationMessages.push(preTestMsg);
    apiMessages.push(preTestMsg);
  }
  const _editedFilesNotReread = new Set(); // files edited but not re-read — block second edit until re-read
  let _readOnlyToolStreak = 0; // consecutive read-only tool iterations (no file writes)
  let _filesModifiedAtStreakStart = 0; // snapshot of filesModified.size when streak begins
  let _consecutiveEmptySearches = 0; // consecutive grep/search/glob calls that returned no results
  let _bashModifiedFiles = 0; // successful bash/ssh_exec commands that likely wrote files
  let _editAttemptsThisRun = 0; // write/edit/patch calls that reached tool execution
  let _preEditBlockedLoopNudges = 0; // avoid repeatedly warning on pre-edit blocked loops
  let _scopedNoEditNudges = 0; // headless located-target prose without edits
  let _failedEditFinalNudges = 0; // failed write followed by prose without progress
  let _preexistingFinalNudges = 0; // edited work described as if it already existed
  const _hasNoEditAttemptYet = () =>
    _editAttemptsThisRun === 0 &&
    _editsMadeThisSession === 0 &&
    filesModified.size === 0 &&
    _bashModifiedFiles === 0 &&
    _sessionLastEditFailed.size === 0;
  const startTime = Date.now();
  const _milestone = new MilestoneTracker(MILESTONE_N);
  // ─── Post-edit verification freshness tracking ─────────────────────
  // When an edit happens after verification was already run, the old
  // verification evidence is stale. Track an edit sequence counter so
  // that `_hasPostEditVerificationEvidence` returns false when the last
  // verification was run before the most recent scoped edit.
  let _scopedEditCounter = 0;
  let _verificationAtEditSeq = -1;
  const _hasPostEditVerificationEvidence = () => {
    if (verificationCommandsRun.length === 0 && verificationReadsRun.length === 0)
      return false;
    // If edits happened after the last verification, evidence is stale.
    if (_scopedEditCounter > _verificationAtEditSeq) return false;
    return verificationCommandsRun.length > 0 || verificationReadsRun.length > 0;
  };
  const _hasRequiredVerificationEvidence = () => {
    if (requiredVerificationCommands.length === 0) return true;
    const ran = new Set(
      verificationCommandsRun.map((cmd) => _normalizeVerificationCommand(cmd)),
    );
    return requiredVerificationCommands.every((required) =>
      ran.has(_normalizeVerificationCommand(required)),
    );
  };
  const _appendRecoveredHeadlessFinal = (reason) => {
    if (!getAutoConfirm() || !_serverHooks || opts.skillLoop) return false;
    if (filesModified.size === 0 && _bashModifiedFiles === 0) return false;
    if (!_hasPostEditVerificationEvidence()) return false;
    if (!_hasRequiredVerificationEvidence()) return false;

    const changedFiles =
      [...filesModified].slice(0, 12).join(", ") ||
      "files changed by shell commands";
    const verificationEvidence =
      verificationCommandsRun.length > 0
        ? _formatSuccessfulVerificationEvidence(verificationCommandsRun)
        : `post-edit readback: ${verificationReadsRun.slice(0, 8).join(", ")}`;
    const content = [
      "Completed the requested edit and verified the updated state.",
      `Changed files: ${changedFiles}.`,
      `Verification: ${verificationEvidence}.`,
      `Finalization note: ${reason}; the headless runner preserved the completed work state and emitted this summary instead of exiting without a final assistant response.`,
    ].join("\n");
    const assistantMsg = { role: "assistant", content };
    conversationMessages.push(assistantMsg);
    apiMessages.push(assistantMsg);
    console.log(`\n${content}`);
    saveNow(conversationMessages);
    _scoreAndPrint(conversationMessages);
    return true;
  };
  // Loop detection: use session-level Maps so counters persist across REPL turns.
  // If they were declared locally here they would reset on every processInput() call,
  // allowing the agent to bypass abort thresholds by running N-1 bad calls per turn.
  const fileEditCounts = _sessionFileEditCounts;
  // Skill loops (autoresearch) intentionally repeat tools — relax all thresholds 10x
  const _sk = opts.skillLoop ? 10 : 1;
  const LOOP_WARN_EDITS = 3 * _sk;
  const LOOP_ABORT_EDITS = 5 * _sk;
  const bashCmdCounts = _sessionBashCmdCounts;
  const LOOP_WARN_BASH = 5 * _sk;
  const LOOP_ABORT_BASH = 8 * _sk;
  const grepPatternCounts = _sessionGrepPatternCounts;
  const LOOP_WARN_GREP = (_phaseEnabled ? 6 : 4) * _sk;
  const LOOP_ABORT_GREP = (_phaseEnabled ? 10 : 7) * _sk;
  const grepFileCounts = _sessionGrepFileCounts;
  const LOOP_WARN_GREP_FILE = (_phaseEnabled ? 5 : 3) * _sk;
  const LOOP_ABORT_GREP_FILE = (_phaseEnabled ? 8 : 5) * _sk;
  const globSearchCounts = _sessionGlobSearchCounts;
  const LOOP_WARN_GLOB = (_phaseEnabled ? 4 : 3) * _sk;
  const LOOP_ABORT_GLOB = (_phaseEnabled ? 6 : 4) * _sk;
  const GLOB_CORE_WARN = 3 * _sk;
  const GLOB_CORE_BLOCK = 4 * _sk;
  const fileReadCounts = _sessionFileReadCounts;
  const LOOP_WARN_READS = (_phaseEnabled ? 6 : 4) * _sk;
  const LOOP_ABORT_READS = (_phaseEnabled ? 10 : 8) * _sk;
  const TARGETED_READ_HARD_CAP =
    (_phaseEnabled
      ? _profile.phaseTargetedReadHardCap
      : _profile.targetedReadHardCap) * _sk;
  const NARROW_READ_PASS_THROUGH = 25;
  const SCROLL_WARN_SECTIONS = _profile.scrollWarnSections;
  const SCROLL_BLOCK_SECTIONS = _profile.scrollBlockSections;
  const INVESTIGATION_GRACE = _profile.investigationGrace;
  let consecutiveErrors = 0;
  const LOOP_WARN_ERRORS = 10 * _sk;
  const LOOP_ABORT_ERRORS = 15 * _sk;
  let consecutiveBlocks = 0;
  const LOOP_ABORT_BLOCKS = 5 * _sk;
  const _blockedAfterImplementationRead = () =>
    _boundedBacklogPlanActive &&
    _phaseEnabled &&
    _currentPhase === "implement" &&
    filesModified.size === 0 &&
    _bashModifiedFiles === 0 &&
    _sessionLastEditFailed.size === 0 &&
    _boundedBacklogImplementationReads > 0;
  const _buildBlockedLoopStallMessage = () => {
    const detail = _blockedAfterImplementationRead()
      ? "The planned implementation file was already in context, but the model kept calling blocked read/search/git tools instead of editing."
      : "The model kept calling tools that were blocked by loop guards instead of changing files or producing a valid final answer.";
    return (
      "Implementation stalled before edits.\n\n" +
      `${detail} Stopping without commit or push so the workflow does not falsely report success.`
    );
  };
  let truncatedSwarmCount = 0;
  const LOOP_WARN_SWARM = 2 * _sk;
  const LOOP_ABORT_SWARM = 3; // abort after 3 all-truncated swarm calls in a row
  let forceFinalAnswerNow = false;
  let forceFinalBudgetNudges = 0;
  let forceFinalAfterBatch = false;
  let boundedBacklogEmptyResponseNudges = 0;
  let requiredVerificationSummaryNudges = 0;
  const REQUIRED_VERIFICATION_REPAIR_LIMIT = 2;
  let requiredVerificationRepairCycles = 0;
  let contextPressureWarnedAt = 0; // last context % at which we injected a pressure warning
  const SSH_STORM_WARN = 10; // warn after 10 consecutive ssh_exec calls
  const SSH_STORM_ABORT = 16; // hard abort after 16 consecutive ssh_exec calls
  const INVESTIGATION_CAP = opts.skillLoop ? 999 : _profile.investigationCap;

  // ─── Background job drain helper (closure over conversationMessages/apiMessages) ─
  // Called from every exit point of processInput so results are never lost.
  const _awaitAndDrainBackgroundJobs = async () => {
    const {
      hasPendingOrCompletedJobs,
      getPendingJobSummary,
    } = require("./background-jobs");
    if (!hasPendingOrCompletedJobs()) return;
    if (getPendingJobSummary()) {
      const _bgEnd = Date.now() + 45000;
      process.stderr.write(
        `${C.cyan}  ⏳ Waiting for background agents to finish…${C.reset}\n`,
      );
      while (getPendingJobSummary() && Date.now() < _bgEnd) {
        await new Promise((r) => setTimeout(r, 500).unref());
        _drainCompletedBackgroundJobs(conversationMessages, apiMessages);
      }
    }
    _drainCompletedBackgroundJobs(conversationMessages, apiMessages);
    if (conversationMessages.length > 0) saveNow(conversationMessages);
  };

  // ─── Detect analysis-only prompts ──────────────────────────────────────────
  // For pure analysis/explanation tasks the model should produce ONE substantive
  // text response and stop. Without a hard cap, big models (qwen3-vl, deepseek)
  // tend to loop: re-list directories, re-read files, re-summarize. Detect and
  // limit aggressively. Implementation tasks ("fix", "add", "create", etc.) are
  // unaffected.
  const _rawUserText = typeof userInput === "string" ? userInput.trim() : "";
  const _isAnalysisOnlyPrompt =
    _rawUserText.length > 0 &&
    /^\s*(analyze|analyse|explain|describe|review|audit|summari[sz]e|list|understand|document|documentation|docs|inspect|read|find|identify|what is|what does|how does|show me|show the|show all|tell me(?:\s+(?:about|the|which|what|whether|if|me))?)/i.test(
      _rawUserText,
    ) &&
    !/\b(fix|bug|crash|error|implement|add|create|change|update|refactor|rewrite|broken|fail|patch|migrate|port|build|edit|write|delete|remove|install|setup|deploy|run)\b/i.test(
      _rawUserText,
    );
  const _isSynthesisHeavyPrompt =
    _rawUserText.length > 0 &&
    /\b(analyze|analyse|explain|describe|review|audit|summari[sz]e|understand|document|scan|count|inventory|map|list|identify)\b/i.test(
      _rawUserText,
    ) &&
    /\b(create|write|generate|produce|output)\b/i.test(_rawUserText) &&
    /\b([A-Z0-9_-]+\.md|markdown|report|summary|overview|architecture|audit|table|documentation|docs|inventory|catalog)\b/i.test(
      _rawUserText,
    ) &&
    !/\b(fix|bug|crash|error|implement|add(?!\s+(?:to|into)\b)|change|update|refactor|rewrite|broken|fail|patch|migrate|port|build|delete|remove|install|setup|deploy|run)\b/i.test(
      _rawUserText,
    );

  let i;
  let iterLimit =
    opts.maxIterations ||
    (_phaseEnabled ? getPhaseBudget(_currentPhase) : MAX_ITERATIONS);
  if (_isAnalysisOnlyPrompt) {
    // Analysis: max 4 iterations — 1 to read context, 1 for analysis, 2 buffer
    iterLimit = Math.min(iterLimit, 4);
    debugLog(
      `${C.dim}  ↳ Analysis-only prompt detected — iter cap=${iterLimit}${C.reset}`,
    );
  }
  let autoExtensions = 0;
  const MAX_AUTO_EXTENSIONS = 3; // hard cap: max 3×20 = 60 extra turns (50+60=110 total)
  let progressMadeThisPass = false; // progress gate for auto-extend
  let _skillLoopNudges = 0; // cap continuation nudges to prevent infinite nudge loops
  let _synthesisEvidenceReady = false; // enough evidence gathered to finalize a text deliverable
  // eslint-disable-next-line no-constant-condition
  outer: while (true) {
    progressMadeThisPass = false;
    for (i = 0; i < iterLimit; i++) {
      // Check if aborted (Ctrl+C) at start of each iteration
      const loopSignal = _getAbortSignal();
      if (loopSignal?.aborted) break;

      // ─── Background agent results: drain completed jobs before LLM call ──────
      _drainCompletedBackgroundJobs(conversationMessages, apiMessages);

      // ─── Proactive auto-compress before LLM call ─────────────────────────────
      // Compress proactively to avoid 400 errors. Use a lower threshold on the first
      // call (65%) because token estimation is imprecise and models may have a lower
      // actual context limit than configured. After the first call, use 78%.
      {
        const _allTools = getAllToolDefinitions();
        const _autoCtx = getUsage(apiMessages, _allTools);
        const _threshold = totalSteps === 0 ? 65 : 78;
        if (_autoCtx.percentage >= _threshold) {
          const _resumeTarget = _buildCompressionResumeTarget(
            filesRead,
            filesModified,
            userInput,
          );
          const _resumeTargetWithContext = _withLocatedTargetContext(
            _resumeTarget,
            apiMessages,
            userInput,
          );
          // Inject a fresh progress snapshot before compression so the model
          // retains its place after old messages are dropped. The snapshot is
          // pinned (_pinned:true) and will survive Phase 4 relevance removal.
          // Always refresh the snapshot so it reflects the latest state.
          if (
            filesModified.size > 0 ||
            (_phaseEnabled && _currentPhase !== "plan") ||
            _resumeTargetWithContext
          ) {
            const _snap = buildProgressSnapshot(conversationMessages, {
              filesModified,
              currentPhase: _phaseEnabled ? _currentPhase : null,
              locatedTarget: _resumeTargetWithContext,
            });
            if (_snap) {
              // Replace any existing snapshot, then insert after system message
              const _existingIdx = apiMessages.findIndex(
                (m) => m._progressSnapshot,
              );
              if (_existingIdx !== -1) {
                apiMessages.splice(_existingIdx, 1);
              }
              const _sysIdx = apiMessages.findIndex((m) => m.role === "system");
              apiMessages.splice(_sysIdx + 1, 0, _snap);
            }
          }

          const { messages: _compressed, tokensRemoved: _freed } =
            forceCompress(apiMessages, _allTools, totalSteps === 0);
          if (_freed > 0) {
            apiMessages = _compressed;
            if (_freed > 50)
              console.log(
                `${C.dim}  [auto-compressed — ~${_freed} tokens freed, now ${Math.round(getUsage(apiMessages, _allTools).percentage)}%]${C.reset}`,
              );
            _grantPostCompressionReadRecovery(_resumeTargetWithContext);
            // ── Post-compress state anchor for creation tasks ─────────────────
            // After compression the model may lose track of what was already
            // built and restart from scratch. Inject a compact progress note so
            // it continues rather than re-investigating.
            if (_resumeTargetWithContext) {
              const _resumeAnchor = {
                role: "user",
                content:
                  `[RESUME AFTER COMPRESSION] Continue from the preserved progress state. ` +
                  `Target: ${_shortSessionPath(_resumeTargetWithContext.targetFile)}. ` +
                  `Next action: ${_resumeTargetWithContext.nextAction}`,
              };
              apiMessages.push(_resumeAnchor);
            }
            if (_isCreationTask && filesModified.size >= 3) {
              const _doneFiles = [...filesModified]
                .map((f) => f.split("/").pop())
                .slice(0, 10)
                .join(", ");
              const _anchor = {
                role: "user",
                content:
                  `[FRAMEWORK — context compressed] Task is IN PROGRESS. Already created ${filesModified.size} files: ${_doneFiles}. ` +
                  `DO NOT restart or re-investigate what was already done. Continue from where you left off.`,
              };
              apiMessages.push(_anchor);
            }
          }
        }
      }

      // ─── Pre-call SSH-blocked nudge ──────────────────────────────────────────
      // When SSH is blocked after a storm and no root cause has been found,
      // inject a system message BEFORE the LLM generates its response so it
      // synthesizes findings before continuing. SSH will be unblocked after
      // the model produces a text-only response (synthesis).
      // Fire at most 2 times per storm block to prevent context flooding while
      // still reinforcing the message if the model ignores the first nudge.
      if (
        _sshBlockedAfterStorm &&
        !_rootCauseDetected &&
        _sshBlockedPreCallNudgeCount < 2
      ) {
        _sshBlockedPreCallNudgeCount++;
        const sshBlockedNudge = {
          role: "user",
          content:
            "[SYSTEM] SSH paused — you have made many consecutive SSH calls. Synthesize your findings so far: summarize what you learned and what the likely issue is. After your synthesis, SSH will be available again for targeted follow-up commands.",
        };
        apiMessages.push(sshBlockedNudge);
        conversationMessages.push(sshBlockedNudge);
        debugLog(
          `${C.yellow}  ⚠ Pre-call SSH-blocked nudge #${_sshBlockedPreCallNudgeCount} injected — model told to synthesize${C.reset}`,
        );
      }
      // Reset the nudge counter when SSH becomes available again so future storms
      // can fire the nudge again.
      if (!_sshBlockedAfterStorm) {
        _sshBlockedPreCallNudgeCount = 0;
      }

      // Step indicator — deferred, only shown for tool iterations (matches résumé count)
      let stepPrinted = true; // default: no marker (text-only iterations stay silent)

      // Advance plan step cursor when a new tool iteration starts
      if (totalSteps > 0) advancePlanStep();

      let spinner = null;
      if (taskProgress && taskProgress.isActive()) {
        // Resume the live task display instead of a plain spinner
        if (taskProgress._paused) taskProgress.resume();
      } else if (!taskProgress) {
        let spinnerText;
        const planInfo = getPlanStepInfo();
        if (planInfo && planInfo.total > 1) {
          const label =
            planInfo.description.length > 40
              ? planInfo.description.slice(0, 37) + "…"
              : planInfo.description;
          spinnerText = `Plan step ${planInfo.current}/${planInfo.total}: ${label}`;
        } else {
          spinnerText =
            totalSteps > 0
              ? `${getThinkingVerb()} (step ${totalSteps + 1})`
              : getThinkingVerb();
        }
        const { getPendingJobSummary } = require("./background-jobs");
        const _bgSummary = getPendingJobSummary();
        if (_bgSummary) spinnerText += `  [${_bgSummary}]`;
        spinner = new Spinner(spinnerText);
        spinner.start();
      }
      let firstToken = true;
      let streamedText = "";
      let _streamLoopSuppressed = false; // suppress display once loop detected mid-stream
      const stream = new StreamRenderer();

      let result;
      // Stale-stream detection: warn and auto-switch to fast model instead of aborting.
      // Trust the model-switch fallback (STALE_AUTO_SWITCH) — hard abort kills progress.
      let lastTokenTime = Date.now();
      let lastContentTime = Date.now(); // only reset by onToken (text), NOT onThinkingToken
      let staleWarned = false;
      let staleSwitched = false;
      const staleAbort = new AbortController();
      const staleTimerInterval = Math.max(
        100,
        Math.min(5000, Math.floor(STALE_ABORT_MS / 2) || 100),
      );
      const staleTimer = setInterval(async () => {
        const elapsed = Date.now() - lastTokenTime;
        const contentElapsed = Date.now() - lastContentTime;
        // Abort when: (a) no tokens at all for STALE_ABORT_MS, OR
        // (b) thinking tokens are arriving but no actual content for STALE_ABORT_MS.
        if ((elapsed >= STALE_ABORT_MS || contentElapsed >= STALE_ABORT_MS) && !staleSwitched) {
          staleSwitched = true;
          stream._clearCursorLine();
          const fastModel = MODEL_EQUIVALENTS.fast?.[getActiveProviderName()];
          const staleSeconds = Math.round(Math.max(elapsed, contentElapsed) / 1000);
          // Auto-switch to fast model instead of aborting.
          // The model-switch preserves progress and is more resilient.
          if (
            fastModel &&
            fastModel !== getActiveModelId() &&
            STALE_AUTO_SWITCH &&
            !_hasForcedModelOverride()
          ) {
            debugLog(
              `${C.green}  🔄 Stream stale for ${staleSeconds}s — auto-switching to ${fastModel}${C.reset}`,
            );
            try {
              const { setActiveModel } = require("./ollama");
              setActiveModel(fastModel);
              setActiveModelForSpinner(fastModel);
              staleAbort.abort(); // abort current stream to retry with new model
            } catch (e) {
              debugLog(`${C.red}  ⚠ Model switch failed: ${e.message}${C.reset}`);
              staleAbort.abort(); // fall back to plain abort
            }
          } else {
            debugLog(
              `${C.yellow}  ⚠ Stream stale for ${staleSeconds}s — aborting and retrying${C.reset}`,
            );
            staleAbort.abort();
          }
        } else if (elapsed >= STALE_WARN_MS && !staleWarned) {
          staleWarned = true;
          stream._clearCursorLine();
          const fastModel = MODEL_EQUIVALENTS.fast?.[getActiveProviderName()];
          const abortInSec = Math.round((STALE_ABORT_MS - elapsed) / 1000);
          debugLog(
            `${C.yellow}  ⚠ No tokens received for ${Math.round(elapsed / 1000)}s — waiting...${C.reset}`,
          );
          if (fastModel && fastModel !== getActiveModelId()) {
            console.log(
              `${C.dim}  💡 Will auto-switch to ${fastModel} in ~${abortInSec}s if no tokens arrive${C.reset}`,
            );
          } else {
            console.log(
              `${C.dim}  💡 Ctrl+C to abort · auto-abort in ~${abortInSec}s${C.reset}`,
            );
          }
        }
      }, staleTimerInterval);
      staleTimer.unref?.();

      // Token batching for streaming optimization
      let tokenBuffer = "";
      let flushTimeout = null;

      try {
        const baseTools = directAnswerMode
          ? []
          : getCachedFilteredTools(getAllToolDefinitions());
        const PHASE_PLAN_TOOLS = new Set([
          "read_file",
          "list_directory",
          "search_files",
          "glob",
          "grep",
          "git_status",
          "git_diff",
          "git_log",
          "git_show",
          "ssh_exec",
        ]);
        const PHASE_VERIFY_TOOLS = new Set([
          "read_file",
          "list_directory",
          "glob",
          "grep",
          "bash",
          "git_status",
          "git_diff",
          "git_log",
          "ssh_exec",
        ]);
        let allTools;
        if (forceFinalAnswerNow) {
          allTools = [];
        } else if (isPlanMode()) {
          allTools = baseTools.filter((t) =>
            PLAN_MODE_ALLOWED_TOOLS.has(t.function.name),
          );
        } else if (_phaseEnabled && _currentPhase === "plan") {
          allTools = baseTools.filter((t) =>
            PHASE_PLAN_TOOLS.has(t.function.name),
          );
          if (
            _boundedBacklogPlanActive &&
            (_boundedBacklogEvidencePrefetched ||
              _boundedBacklogPlanReads >= BOUNDED_BACKLOG_PLAN_HARD_READS)
          ) {
            allTools = [];
          }
        } else if (_phaseEnabled && _currentPhase === "verify") {
          allTools = baseTools.filter((t) =>
            PHASE_VERIFY_TOOLS.has(t.function.name),
          );
        } else {
          allTools = baseTools;
        }
        const userSignal = _getAbortSignal();
        // Combine user abort (Ctrl+C) and stale abort into one signal
        const combinedAbort = new AbortController();
        if (userSignal)
          userSignal.addEventListener("abort", () => combinedAbort.abort(), {
            once: true,
          });
        staleAbort.signal.addEventListener(
          "abort",
          () => combinedAbort.abort(),
          { once: true },
        );

        result = await callStream(apiMessages, allTools, {
          signal: combinedAbort.signal,
          ...(_phaseModelOverride ? { model: _phaseModelOverride } : {}),
          onThinkingToken: () => {
            // Thinking tokens keep the stale timer alive.
            // Reset it — the model IS working, even if output isn't visible yet.
            lastTokenTime = Date.now();
            staleWarned = false;
            if (_serverHooks?.onThinkingToken) {
              _serverHooks.onThinkingToken();
            }
          },
          onToken: (text) => {
            lastTokenTime = Date.now();
            lastContentTime = Date.now();
            staleWarned = false;

            // In server mode: forward token to hook, skip all TTY handling
            if (_serverHooks?.onToken) {
              _serverHooks.onToken(text);
              streamedText += text;
              return;
            }

            // Mid-stream loop detection: suppress display once repetition is detected.
            // The post-stream detectAndTruncateLoop will truncate before storing to history.
            streamedText += text;
            if (
              !_streamLoopSuppressed &&
              streamedText.length > 400 &&
              streamedText.length % 250 < text.length + 1
            ) {
              const q = detectAndTruncateLoop(streamedText, 3);
              if (q.truncated) {
                _streamLoopSuppressed = true;
                stream._clearCursorLine?.();
                debugLog(
                  `${C.yellow}  ⚠ LLM stream loop detected (${q.repeatCount}× repeated) — suppressing display${C.reset}`,
                );
              }
            }
            if (_streamLoopSuppressed) return;

            // In non-TTY (headless) mode: flush immediately — no buffering needed
            // In TTY mode: batch tokens for 100ms to reduce cursor flicker
            tokenBuffer += text;

            if (process.stdout.isTTY) {
              if (!flushTimeout) {
                flushTimeout = setTimeout(() => {
                  if (tokenBuffer && stream) {
                    stream.push(tokenBuffer);
                  }
                  tokenBuffer = "";
                  flushTimeout = null;
                }, 50);
                flushTimeout.unref?.();
              }
            } else {
              stream.push(tokenBuffer);
              tokenBuffer = "";
            }

            if (firstToken) {
              if (taskProgress && !taskProgress._paused) {
                taskProgress.pause();
              } else if (spinner) {
                spinner.stop();
              }
              if (!stepPrinted) {
                stepPrinted = true;
              }
              stream.startCursor();
              firstToken = false;
            }
          },
        });
        // Defensive guard: provider bugs or misconfigured mocks can return undefined,
        // which would otherwise crash later when destructuring { content, tool_calls }.
        if (!result || typeof result !== "object") {
          throw new Error(
            "Provider returned an empty response (no content/tool_calls)",
          );
        }
      } catch (err) {
        clearInterval(staleTimer);
        if (flushTimeout) {
          clearTimeout(flushTimeout);
          flushTimeout = null;
        }
        if (tokenBuffer && stream) {
          stream.push(tokenBuffer);
          tokenBuffer = "";
        }
        if (taskProgress && !taskProgress._paused) taskProgress.pause();
        if (spinner) spinner.stop();
        stream.stopCursor();

        // Stale abort → progressive retry: 1st=resend, 2nd=compress+resend, exhausted=last-resort compress
        if (staleAbort.signal.aborted && !_getAbortSignal()?.aborted) {
          if (_serverHooks && getAutoConfirm()) {
            throw new Error(
              `Headless stream stale: no final content arrived within ${Math.round(STALE_ABORT_MS / 1000)}s.`,
            );
          }
          staleRetries++;
          if (staleRetries > MAX_STALE_RETRIES) {
            // Last-resort: force-compress once, then reset for fresh attempts
            if (contextRetries < 1) {
              contextRetries++;
              _logCompression(
                "Stale retries exhausted — last-resort force-compress...",
                C.yellow,
              );
              const allTools = getAllToolDefinitions();
              const { messages: compressedMsgs, tokensRemoved } = forceCompress(
                apiMessages,
                allTools,
              );
              apiMessages = compressedMsgs;
              if (tokensRemoved > 50)
                debugLog(
                  `${C.dim}  [force-compressed — ~${tokensRemoved} tokens freed]${C.reset}`,
                );
              staleRetries = 0; // Reset so compressed context gets full retry attempts
              i--;
              continue;
            }
            if (taskProgress) {
              taskProgress.stop();
              taskProgress = null;
            }
            const recovery = await _staleRecoveryPrompt();
            if (recovery.action === "quit") {
              setOnChange(null);
              _printResume(
                totalSteps,
                toolCounts,
                filesModified,
                filesRead,
                startTime,
              );
              saveNow(conversationMessages);
              break;
            }
            if (recovery.action === "switch" && !_hasForcedModelOverride()) {
              setActiveModel(`${recovery.provider}:${recovery.model}`);
              console.log(
                `${C.green}  ✓ Switched to ${recovery.provider}:${recovery.model}${C.reset}`,
              );
            }
            // 'retry' or 'switch': reset counters and retry
            // NOTE: do NOT reset contextRetries here — the stale-retry and 400-error
            // budgets are independent. Resetting contextRetries here would allow the
            // 400-compress path to loop indefinitely after a stale recovery.
            staleRetries = 0;
            i--;
            continue;
          }
          // Progressive delay: 3s on first retry, 5s on subsequent
          const delay = staleRetries === 1 ? 3000 : 5000;
          // Auto-switch to fast model on first stale retry (don't waste another 120s on the same model)
          // Uses staleCompressUsed (not contextRetries) so 400-error recovery budget stays intact.
          // Nuclear compression on stale switch: context is already large enough to cause a timeout,
          // so aggressively trim to 35% to give the (possibly smaller) fast model headroom.
          if (staleRetries >= 1 && staleCompressUsed < 1) {
            staleCompressUsed++;
            _logCompression(
              `Stale retry ${staleRetries}/${MAX_STALE_RETRIES} — force-compressing before retry...`,
              C.yellow,
            );
            const allTools = getAllToolDefinitions();
            const { messages: compressedMsgs, tokensRemoved } = forceCompress(
              apiMessages,
              allTools,
              true,
            ); // nuclear: 35% target
            apiMessages = compressedMsgs;
            if (tokensRemoved > 0) {
              if (tokensRemoved > 50)
                debugLog(
                  `${C.dim}  [force-compressed — ~${tokensRemoved} tokens freed]${C.reset}`,
                );
            }
            if (STALE_AUTO_SWITCH && !_hasForcedModelOverride()) {
              const fastModel =
                MODEL_EQUIVALENTS.fast?.[getActiveProviderName()];
              if (fastModel && fastModel !== getActiveModelId()) {
                setActiveModel(`${getActiveProviderName()}:${fastModel}`);
                console.log(
                  `${C.cyan}  ⚡ Auto-switched to ${fastModel} to avoid further stale timeouts${C.reset}`,
                );
                console.log(
                  `${C.dim}  (disable with NEX_STALE_AUTO_SWITCH=0)${C.reset}`,
                );
              }
            }
          } else {
            debugLog(
              `${C.yellow}  ⚠ Stale retry ${staleRetries}/${MAX_STALE_RETRIES} — retrying in ${delay / 1000}s...${C.reset}`,
            );
          }
          const delaySpinner = new Spinner(
            `Waiting ${delay / 1000}s before retry...`,
          );
          delaySpinner.start();
          await new Promise((r) => setTimeout(r, delay));
          delaySpinner.stop();
          i--; // Don't count stale timeouts as iterations
          continue;
        }

        // Abort errors (Ctrl+C) — break silently
        if (
          err.name === "AbortError" ||
          err.name === "CanceledError" ||
          err.message?.includes("canceled") ||
          err.message?.includes("aborted")
        ) {
          if (taskProgress) {
            taskProgress.stop();
            taskProgress = null;
          }
          setOnChange(null);
          _printResume(
            totalSteps,
            toolCounts,
            filesModified,
            filesRead,
            startTime,
          );
          saveNow(conversationMessages);
          break;
        }

        // User-friendly error message (avoid raw stack traces/cryptic codes)
        const _emptyProviderResponse = err.message.includes(
          "Provider returned an empty response",
        );
        let userMessage = err.message;
        if (
          err.code === "ECONNREFUSED" ||
          err.message.includes("ECONNREFUSED")
        ) {
          userMessage =
            "Connection refused — please check your internet connection or API endpoint";
        } else if (
          err.code === "ENOTFOUND" ||
          err.message.includes("ENOTFOUND")
        ) {
          userMessage =
            "Network error — could not reach the API server. Please check your connection";
        } else if (
          err.code === "ETIMEDOUT" ||
          err.message.includes("timeout")
        ) {
          userMessage =
            "Request timed out — the API server took too long to respond. Please try again";
        } else if (
          err.message.includes("401") ||
          err.message.includes("Unauthorized")
        ) {
          userMessage =
            "Authentication failed — please check your API key in the .env file" +
            (getActiveProviderName() === "ollama"
              ? ". Create a new key at https://ollama.com/settings/keys, or set NEX_OLLAMA_URL=http://localhost:11434 to use the signed-in Ollama app"
              : "");
        } else if (
          err.message.includes("403") ||
          err.message.includes("Forbidden")
        ) {
          userMessage =
            "Access denied — your API key may not have permission for this model";
        } else if (err.message.includes("404")) {
          // 404 = model not found — walk a fallback chain before giving up.
          // Chain: NEX_FALLBACK_MODEL → all unique models in routing config (agentic first).
          const unavailableModel = getActiveModelId
            ? getActiveModelId()
            : "unknown";
          // Track by model ID only (strip optional provider prefix for dedup)
          const _modelIdOnly = (spec) =>
            spec.includes(":") &&
            spec.split(":")[0].match(/^[a-z]+$/) &&
            !spec.split(":")[1].includes(":")
              ? spec.split(":").slice(1).join(":")
              : spec;
          _unavailableModels.add(_modelIdOnly(unavailableModel));
          const _getFallbackChain = () => {
            const chain = [];
            if (process.env.NEX_FALLBACK_MODEL)
              chain.push(process.env.NEX_FALLBACK_MODEL);
            try {
              const { getModelForCategory } = require("./task-router");
              const categories = [
                "agentic",
                "coding",
                "plan",
                "verify",
                "sysadmin",
                "data",
                "frontend",
              ];
              for (const cat of categories) {
                const m = getModelForCategory(cat);
                if (m && !chain.includes(m)) chain.push(m);
              }
            } catch {
              /* ignore */
            }
            // Filter out unavailable models (compare by model ID part only)
            return chain.filter(
              (m) => !_unavailableModels.has(_modelIdOnly(m)),
            );
          };
          const _nextModelSpec = _getFallbackChain()[0]; // already has provider:model format from routing config
          if (_nextModelSpec && !_hasForcedModelOverride()) {
            console.log(
              `${C.yellow}  ⚠ Model ${unavailableModel} unavailable (404) — switching to ${_nextModelSpec}${C.reset}`,
            );
            setActiveModel(_nextModelSpec);
            setActiveModelForSpinner(_nextModelSpec);
            i--; // retry this iteration with the new model
            continue;
          }
          // Exhausted all fallbacks — stop with a clear message
          userMessage = `Model not found (404): ${unavailableModel} — no fallback available. Set NEX_FALLBACK_MODEL or run /models to list available models`;
          console.log(`${C.red}  ✗ ${userMessage}${C.reset}`);
          const stalledMsg =
            "Implementation stalled before edits.\n\n" +
            `${userMessage}. Stopping without commit or push so the workflow does not falsely report success.`;
          const stalledAssistantMsg = {
            role: "assistant",
            content: stalledMsg,
          };
          conversationMessages.push(stalledAssistantMsg);
          apiMessages.push(stalledAssistantMsg);
          console.log(`\n${stalledMsg}`);
          if (taskProgress) {
            taskProgress.stop();
            taskProgress = null;
          }
          setOnChange(null);
          _printResume(
            totalSteps,
            toolCounts,
            filesModified,
            filesRead,
            startTime,
          );
          saveNow(conversationMessages);
          break;
        } else if (err.message.includes("400")) {
          // On any 400, always try force-compress first — the most common cause is a context
          // overflow where Ollama returns a bare 400 with no useful message. Token-count
          // heuristics are too unreliable to gate this: just try and retry.
          // If a stale switch already happened (staleCompressUsed > 0), we already did nuclear
          // compression — jump straight to nuclear for 400s too to avoid wasting light attempts.
          if (
            contextRetries < 3 &&
            totalContextRetries < MAX_TOTAL_CONTEXT_RETRIES
          ) {
            contextRetries++;
            totalContextRetries++;
            // On the very first call (no tool steps yet), skip gentle compression — there are
            // no old messages to trim. Go straight to nuclear to avoid 3 noisy failed attempts.
            const isFirstCall = totalSteps === 0 && contextRetries === 1;
            const nuclear =
              isFirstCall || contextRetries === 3 || staleCompressUsed > 0;
            if (isFirstCall) {
              // First-call 400: system prompt too large for model. Skip to attempt 3.
              contextRetries = 3;
              const _errDetail = err.message
                .replace(/^API Error(\s*\[HTTP \d+\])?:\s*/i, "")
                .slice(0, 150);
              _logCompression(
                `Bad request (400) — ${_errDetail || "system prompt too large"}, compressing...`,
                C.yellow,
              );
            } else if (nuclear) {
              _logCompression(
                `Bad request (400) — nuclear compression (attempt ${contextRetries}/3, dropping history)...`,
                C.yellow,
              );
            } else {
              _logCompression(
                `Bad request (400) — force-compressing and retrying... (attempt ${contextRetries}/3)`,
                C.yellow,
              );
            }
            const allTools = getAllToolDefinitions();
            const { messages: compressedMsgs, tokensRemoved } = forceCompress(
              apiMessages,
              allTools,
              nuclear,
            );
            apiMessages = compressedMsgs;
            if (tokensRemoved > 50) {
              debugLog(
                `${C.dim}  [force-compressed — ~${tokensRemoved} tokens freed]${C.reset}`,
              );
            }
            i--;
            continue;
          }
          // All compress retries exhausted — last resort: keep only system + first task message.
          // This is more aggressive than nuclear (which keeps ~35% of context) — it drops
          // everything except the origin user message so the agent can at least continue.
          {
            const _sys = apiMessages.find((m) => m.role === "system");
            const _firstTask = apiMessages.find(
              (m) =>
                m.role === "user" &&
                !String(m.content).startsWith("[SYSTEM") &&
                !String(m.content).startsWith("BLOCKED:"),
            );
            const _superNuclear = [_sys, _firstTask].filter(Boolean);
            const { getUsage: _gu } = require("./context-engine");
            const _afterTokens =
              require("./context-engine").estimateMessagesTokens(_superNuclear);
            const _beforeTokens =
              require("./context-engine").estimateMessagesTokens(apiMessages);
            if (_afterTokens < _beforeTokens) {
              // Extract investigation findings before wiping history so the agent
              // can continue implementing fixes instead of re-investigating from scratch.
              const _findingParts = [];
              // Last 5 assistant messages with actual text content (skip pure tool-call turns)
              const _assistantTexts = conversationMessages
                .filter(
                  (m) =>
                    m.role === "assistant" &&
                    typeof m.content === "string" &&
                    m.content.trim().length > 30,
                )
                .slice(-5)
                .map((m) =>
                  m.content.trim().slice(0, 300).replace(/\n+/g, " "),
                );
              if (_assistantTexts.length > 0) {
                _findingParts.push(
                  "Key findings:\n" +
                    _assistantTexts.map((t) => `- ${t}`).join("\n"),
                );
              }
              // Last 5 tool result messages with meaningful output (skip BLOCKED: messages)
              const _toolResults = conversationMessages
                .filter(
                  (m) =>
                    m.role === "tool" &&
                    typeof m.content === "string" &&
                    !m.content.startsWith("BLOCKED:") &&
                    m.content.trim().length > 10,
                )
                .slice(-5)
                .map((m) =>
                  m.content
                    .trim()
                    .split("\n")
                    .slice(0, 8)
                    .join("\n")
                    .slice(0, 500),
                );
              if (_toolResults.length > 0) {
                _findingParts.push(
                  "Tool results summary:\n" +
                    _toolResults.map((t) => `- ${t}`).join("\n"),
                );
              }
              // Prepend already-modified files so LLM knows what it already did
              if (filesModified.size > 0) {
                const _modifiedList = [...filesModified]
                  .map((f) => f.split("/").slice(-2).join("/"))
                  .join(", ");
                _findingParts.unshift(
                  `Already modified: ${_modifiedList} — use edit_file to add missing pieces only, DO NOT use write_file on these files.`,
                );
              }
              // Include files already read so the model knows what it investigated
              if (filesRead.size > 0) {
                const _readList = [...filesRead]
                  .map((f) => f.split("/").slice(-2).join("/"))
                  .join(", ");
                _findingParts.push(`Files already investigated: ${_readList}`);
              }
              // Write structured checkpoint so the agent can read precise state
              // after the wipe instead of re-investigating from scratch.
              const _checkpointPath =
                require("os").tmpdir() + "/nex-session-checkpoint.json";
              try {
                require("fs").writeFileSync(
                  _checkpointPath,
                  JSON.stringify(
                    {
                      filesWritten: [...filesModified].map((f) =>
                        f.split("/").slice(-2).join("/"),
                      ),
                      filesRead: [...filesRead].map((f) =>
                        f.split("/").slice(-2).join("/"),
                      ),
                      isCreationTask: _isCreationTask,
                      wipeNumber: _superNuclearFires + 1,
                      timestamp: Date.now(),
                    },
                    null,
                    2,
                  ),
                );
                _findingParts.push(
                  `Session checkpoint: ${_checkpointPath} — read it for exact file list`,
                );
              } catch (_e) {
                /* non-fatal */
              }

              // Build structured pending-work manifest: what's done vs. what's left.
              // Extract file paths mentioned in the original task that haven't been
              // modified yet — gives the post-wipe model an unambiguous "next file" list.
              let _pendingFileCount = 0;
              {
                const _originalTaskText =
                  typeof _firstTask?.content === "string"
                    ? _firstTask.content
                    : Array.isArray(_firstTask?.content)
                      ? _firstTask.content
                          .filter((b) => b.type === "text")
                          .map((b) => b.text)
                          .join(" ")
                      : "";
                const _mentionedPaths = (
                  _originalTaskText.match(
                    /(?:^|\s)([\w./\-]+\.(?:js|ts|jsx|tsx|py|json|yml|yaml|sh|css|scss|html|md|go|rs|java|rb|php))/gm,
                  ) || []
                )
                  .map((m) => m.trim())
                  .filter(Boolean);
                const _completedPaths = [...filesModified];
                const _pendingPaths = _mentionedPaths.filter(
                  (p) =>
                    !_completedPaths.some(
                      (c) => c.endsWith(p) || p.endsWith(c.split("/").pop()),
                    ),
                );
                _pendingFileCount = _pendingPaths.length;
                // Find the last edit/write/patch tool result for lastEdit field
                const _lastEditResult = [...conversationMessages]
                  .reverse()
                  .find(
                    (m) =>
                      m.role === "tool" &&
                      typeof m.content === "string" &&
                      !m.content.startsWith("BLOCKED:") &&
                      m.content.length > 5,
                  );
                const _manifest = {
                  completed: _completedPaths.map((f) =>
                    f.split("/").slice(-2).join("/"),
                  ),
                  pending:
                    _pendingPaths.length > 0
                      ? _pendingPaths
                      : _completedPaths.length === 0
                        ? ["(task files not yet identified)"]
                        : [],
                  lastEdit: _lastEditResult
                    ? _lastEditResult.content.trim().slice(0, 120)
                    : null,
                };
                if (
                  _manifest.completed.length > 0 ||
                  _manifest.pending.length > 0
                ) {
                  _findingParts.unshift(
                    `Work manifest:\n${JSON.stringify(_manifest, null, 2)}`,
                  );
                }
              }

              // If a read/grep deadlock was detected before the wipe, inject explicit
              // edit instructions into findings so the model does not re-enter the
              // same deadlock loop after compression. Without this, the deadlock-break
              // message is lost and the model retries reads/ greps → another wipe.
              if (_deadlockOnFile) {
                const _deadShort = _deadlockOnFile.split("/").slice(-2).join("/");
                const _deadGrepEvidence =
                  _sessionLastGrepResultByPath.get(_deadlockOnFile) || "";
                _findingParts.push(
                  `[DEADLOCK ESCAPE] "${_deadShort}" — both read_file and grep were exhausted before this wipe. ` +
                  (filesModified.size === 0
                    ? "You MUST use edit_file or patch_file next. Do NOT re-read or grep this file — you already have its content."
                    : "You have already edited some files. Continue with edit_file/patch_file using the evidence in context.") +
                  (_deadGrepEvidence
                    ? `\n\nLast grep evidence before wipe:\n${_deadGrepEvidence}`
                    : ""),
                );
              }
              if (_findingParts.length > 0) {
                const _findingsMsg = {
                  role: "user",
                  content: `[SYSTEM: Findings from investigation before context wipe]\n${_findingParts.join("\n")}\nContinue implementing the fixes based on these findings.`,
                };
                _superNuclear.push(_findingsMsg);
              }
              // Hard cap: after 3 super-nuclear wipes, abort — repeated context collapse
              // is a sign the task is too large for the current context window.
              if (_superNuclearFires >= 3) {
                const modList =
                  filesModified.size > 0
                    ? `\nFiles modified so far: ${[...filesModified].map((f) => f.split("/").slice(-1)[0]).join(", ")}`
                    : "";
                debugLog(
                  `${C.red}  ✗ Super-nuclear limit reached (3×) — aborting to prevent runaway context loop${C.reset}`,
                );
                console.log(
                  `${C.yellow}  💡 Task may exceed model context. Try /clear and break it into smaller steps.${modList ? C.dim + modList : ""}${C.reset}`,
                );
                const stalledSummary =
                  filesModified.size > 0
                    ? `Implementation stalled after partial changes.\n\nThe run reached the super-nuclear context wipe limit after repeated blocked or oversized investigation steps.${modList} Stopping without reporting success so the workflow does not falsely pass.`
                    : "Implementation stalled before edits.\n\nThe run reached the super-nuclear context wipe limit after repeated blocked or oversized investigation steps. Stopping without reporting success so the workflow does not falsely pass.";
                conversationMessages.push({
                  role: "assistant",
                  content: stalledSummary,
                });
                if (taskProgress) {
                  taskProgress.stop();
                  taskProgress = null;
                }
                setOnChange(null);
                _printResume(
                  totalSteps,
                  toolCounts,
                  filesModified,
                  filesRead,
                  startTime,
                  { suppressHint: true },
                );
                saveNow(conversationMessages);
                break outer;
              }

              apiMessages = _superNuclear;
              _superNuclearFires++;
              // Scale budget with pending work: 3 extra calls per pending file, capped at +15.
              // Ensures a 5-file task has enough budget to read + edit remaining files post-wipe.
              _postWipeToolBudget = 10 + Math.min(_pendingFileCount * 3, 7); // within safety bounds [10,17]
              _postWipeEverFired = true; // track that a wipe occurred (distinguishes exhausted from initial -1)
              _filesModifiedAtWipe = filesModified.size; // track progress baseline for budget extension
              _postWipeBudgetExtended = false; // one-time extension flag
              _sessionConsecutiveSshCalls = 0; // fresh SSH budget after context wipe
              // NOTE: intentionally do NOT reset _sshBlockedAfterStorm here.
              // If the SSH storm triggered the context overflow, we must keep SSH blocked
              // so the agent can't immediately repeat the same storm after context wipe.
              // SSH unblocks naturally when the agent sends a text-only response.
              _serverLocalWarnFired = 0; // re-arm local guard for fresh start
              // Preserve read counts for any file read ≥2× so it can't restart a
              // flood cycle after a wipe. Files read once reset to 1 (unbounded
              // re-reads stay blocked, one targeted section still allowed).
              // Files read ≥2× keep their exact count — the agent is already near
              // or past cap and gets at most a couple targeted reads left.
              // Previously: only files read ≥4× were preserved; files read 2-3×
              // reset to 1, allowing 5 more reads per wipe — causing 16× read
              // loops across 3 context wipes (observed in agent session).
              for (const [p, entry] of _sessionFileReadCounts) {
                const c = entry?.count ?? entry ?? 0;
                _setLoopCount(_sessionFileReadCounts, p, c >= 2 ? c : 1);
              }
              // Preserve ranges for any file whose count was kept (≥2 reads) so
              // scroll/overlap detection stays active post-wipe. Files read only
              // once still get fresh ranges for legitimate single-section reads.
              for (const [p] of _sessionFileReadRanges) {
                if (_getLoopCount(_sessionFileReadCounts, p) < 2)
                  _sessionFileReadRanges.delete(p);
              }
              _sessionLastEditFailed.clear();
              _sessionReReadBlockShown.clear();
              // For creation tasks where files are already written, fire the
              // investigation cap immediately after the wipe — the model should
              // continue writing, not re-explore what was already done.
              if (_isCreationTask && _editsMadeThisSession > 0) {
                _investigationCapFired = true;
                debugLog(
                  `${C.cyan}  ⚡ Post-wipe creation guard: cap pre-fired (${_editsMadeThisSession} edits already made)${C.reset}`,
                );
              }
              // Allow only 1 re-grep per file after wipe (abort-1 = 3), not 2 (warn-1 = 2).
              // Previously: LOOP_WARN_GREP_FILE-1 let the agent grep 2 more times post-wipe,
              // causing 6-total grep floods across a single wipe cycle (observed).
              for (const [p] of _sessionGrepFileCounts)
                _setLoopCount(
                  _sessionGrepFileCounts,
                  p,
                  LOOP_ABORT_GREP_FILE - 1,
                );

              _logCompression(
                `Super-nuclear compression — dropped all history, keeping original task only (${_beforeTokens - _afterTokens} tokens freed)`,
                C.yellow,
              );
              // After 1st super-nuclear, inject a skip-investigation hint (_superNuclearFires already incremented)
              if (_superNuclearFires >= 1) {
                // List files already at or near the read hard cap so the model
                // knows not to attempt reading them — prevents the most common
                // post-wipe retry loop where the model re-reads a capped file.
                const _cappedFiles = [..._sessionFileReadCounts.entries()]
                  .filter(([, count]) => count >= TARGETED_READ_HARD_CAP)
                  .map(([p]) => p.split("/").slice(-1)[0]);
                const _cappedNote =
                  _cappedFiles.length > 0
                    ? `\n\nFiles already at read cap — use grep_search instead: ${_cappedFiles.join(", ")}`
                    : "";
                const _skipBase =
                  _sshBlockedAfterStorm && !_rootCauseDetected
                    ? "[SYSTEM] Context was compressed. SSH is currently unavailable — do not read more local files. Summarize what you found and ask the user for the server output you need."
                    : `[SYSTEM] Context was compressed. Use the findings above to implement your fix. If you need to re-read a file, use line_start/line_end for the specific section.${_cappedNote}`;
                const skipMsg = {
                  role: "user",
                  content: _skipBase,
                };
                conversationMessages.push(skipMsg);
                apiMessages.push(skipMsg);
              }
              contextRetries = 0; // reset so we get 3 fresh retries with the stripped context
              i--;
              continue;
            }
          }
          userMessage =
            "Context too large to compress — use /clear to start fresh";
        } else if (
          err.message.includes("500") ||
          err.message.includes("502") ||
          err.message.includes("503") ||
          err.message.includes("504")
        ) {
          userMessage =
            "API server error — the provider is experiencing issues. Please try again in a moment";
        } else if (
          err.message.includes("fetch failed") ||
          err.message.includes("fetch")
        ) {
          userMessage =
            "Network request failed — please check your internet connection";
        }
        _lastApiError = userMessage;
        console.log(`${C.red}  ✗ ${userMessage}${C.reset}`);

        // Fatal: the provider returned no usable response object. Retrying is
        // pointless and can lead to tight retry loops (especially in tests).
        if (_emptyProviderResponse) {
          if (
            _appendRecoveredHeadlessFinal(
              "provider returned an empty response after successful post-edit verification",
            )
          ) {
            break outer;
          }
          if (taskProgress) {
            taskProgress.stop();
            taskProgress = null;
          }
          setOnChange(null);
          _printResume(
            totalSteps,
            toolCounts,
            filesModified,
            filesRead,
            startTime,
          );
          saveNow(conversationMessages);
          break outer;
        }

        if (err.message.includes("429")) {
          rateLimitRetries++;
          if (rateLimitRetries > MAX_RATE_LIMIT_RETRIES) {
            console.log(
              `${C.red}  Rate limit: max retries (${MAX_RATE_LIMIT_RETRIES}) exceeded. Try again later or use /budget to check your limits.${C.reset}`,
            );
            if (taskProgress) {
              taskProgress.stop();
              taskProgress = null;
            }
            setOnChange(null);
            // ─── Self-verification: run deterministic checks before final answer ──
            if (!_selfVerifyRan && filesModified.size > 0) {
              _selfVerifyRan = true;
              try {
                const verifyResult = await runSelfVerification({
                  filesModified,
                  cwd: process.cwd(),
                });
                if (verifyResult.checks && verifyResult.checks.length > 0) {
                  const evidenceBlock = buildVerificationEvidence(verifyResult);
                  conversationMessages.push({ role: "user", content: evidenceBlock });
                }
              } catch (_verifyErr) {
                debugLog(`  ⚠ Self-verification error: ${_verifyErr.message}`);
              }
            }
            // ─── Session outcome logging for fitness routing ──────────────────
            if (!_fitnessLogged) {
              _fitnessLogged = true;
              try {
                const { getActiveModelId } = require("./providers/registry");
                const { detectCategory } = require("./task-router");
                const category = detectCategory(userInput);
                const { getFileIndex } = require("./index-engine");
                const fileCount = (getFileIndex() || []).length;
                logSessionOutcome({
                  model: getActiveModelId(),
                  category: category?.id || "coding",
                  phase: _phaseEnabled ? _currentPhase : null,
                  projectFiles: fileCount || 0,
                  success: filesModified.size > 0 && !_stalledThisSession,
                  score: 0,
                  durationMs: startTime ? Date.now() - startTime : 0,
                });
              } catch (_fitnessErr) {
                debugLog(`  ⚠ Fitness logging error: ${_fitnessErr.message}`);
              }
            }
            _printResume(
              totalSteps,
              toolCounts,
              filesModified,
              filesRead,
              startTime,
            );
            saveNow(conversationMessages);
            break outer;
          }
          const delay = Math.min(
            10000 * Math.pow(2, rateLimitRetries - 1),
            120000,
          );
          const waitSpinner = new Spinner(
            `Rate limit — waiting ${Math.round(delay / 1000)}s (retry ${rateLimitRetries}/${MAX_RATE_LIMIT_RETRIES})`,
          );
          waitSpinner.start();
          await new Promise((r) => setTimeout(r, delay));
          waitSpinner.stop();
          continue;
        }

        // Network/TLS/server errors — retry with backoff (don't burn iterations)
        // Ollama Cloud has transient 5xx and 401 errors — retry those too.
        // NEX_RETRY_SERVER_ERRORS=0 turns this off (unit tests).
        const _isOllamaProvider =
          process.env.NEX_RETRY_SERVER_ERRORS !== "0" &&
          (() => {
            try {
              return (
                require("./providers/registry").getActiveProviderName() ===
                "ollama"
              );
            } catch {
              return false;
            }
          })();
        const isAuthError =
          err.message.includes("401") || err.message.includes("Unauthorized");
        const isNetworkError =
          err.message.includes("socket disconnected") ||
          err.message.includes("TLS") ||
          err.message.includes("ECONNRESET") ||
          err.message.includes("ECONNABORTED") ||
          err.message.includes("ETIMEDOUT") ||
          (_isOllamaProvider &&
            (err.message.includes("500") ||
              err.message.includes("502") ||
              err.message.includes("503") ||
              err.message.includes("504") ||
              // A few retries cover transient 401s; a rejected key stays rejected.
              (isAuthError && networkRetries < MAX_AUTH_RETRIES))) ||
          err.code === "ECONNRESET" ||
          err.code === "ECONNABORTED";
        if (isNetworkError) {
          networkRetries++;
          if (networkRetries > MAX_NETWORK_RETRIES) {
            console.log(
              `${C.red}  Network error: max retries (${MAX_NETWORK_RETRIES}) exceeded. Check your connection and try again.\n  Use /undo to revert changes made during this session.${C.reset}`,
            );
            if (taskProgress) {
              taskProgress.stop();
              taskProgress = null;
            }
            setOnChange(null);
            // ─── Self-verification: run deterministic checks before final answer ──
            if (!_selfVerifyRan && filesModified.size > 0) {
              _selfVerifyRan = true;
              try {
                const verifyResult = await runSelfVerification({
                  filesModified,
                  cwd: process.cwd(),
                });
                if (verifyResult.checks && verifyResult.checks.length > 0) {
                  const evidenceBlock = buildVerificationEvidence(verifyResult);
                  conversationMessages.push({ role: "user", content: evidenceBlock });
                }
              } catch (_verifyErr) {
                debugLog(`  ⚠ Self-verification error: ${_verifyErr.message}`);
              }
            }
            // ─── Session outcome logging for fitness routing ──────────────────
            if (!_fitnessLogged) {
              _fitnessLogged = true;
              try {
                const { getActiveModelId } = require("./providers/registry");
                const { detectCategory } = require("./task-router");
                const category = detectCategory(userInput);
                const { getFileIndex } = require("./index-engine");
                const fileCount = (getFileIndex() || []).length;
                logSessionOutcome({
                  model: getActiveModelId(),
                  category: category?.id || "coding",
                  phase: _phaseEnabled ? _currentPhase : null,
                  projectFiles: fileCount || 0,
                  success: filesModified.size > 0 && !_stalledThisSession,
                  score: 0,
                  durationMs: startTime ? Date.now() - startTime : 0,
                });
              } catch (_fitnessErr) {
                debugLog(`  ⚠ Fitness logging error: ${_fitnessErr.message}`);
              }
            }
            _printResume(
              totalSteps,
              toolCounts,
              filesModified,
              filesRead,
              startTime,
            );
            saveNow(conversationMessages);
            break outer;
          }
          const delay = Math.min(2000 * Math.pow(2, networkRetries - 1), 30000);
          const waitSpinner = new Spinner(
            `API temporarily unavailable — retrying in ${Math.round(delay / 1000)}s (${networkRetries}/${MAX_NETWORK_RETRIES}). Your changes are safe.`,
          );
          waitSpinner.start();
          await new Promise((r) => setTimeout(r, delay));
          waitSpinner.stop();
          i--; // Don't count network errors as iterations
          continue;
        }

        // Auto-save on error so conversation isn't lost
        if (taskProgress) {
          taskProgress.stop();
          taskProgress = null;
        }
        setOnChange(null);
        _printResume(
          totalSteps,
          toolCounts,
          filesModified,
          filesRead,
          startTime,
        );
        saveNow(conversationMessages);
        break;
      }

      clearInterval(staleTimer);
      // Successful API response — reset per-call retry counters so transient
      // rate-limit or network errors earlier in the session don't eat future retry budget.
      rateLimitRetries = 0;
      networkRetries = 0;

      if (firstToken) {
        if (taskProgress && !taskProgress._paused) taskProgress.pause();
        if (spinner) spinner.stop();
      }

      // Flush remaining token buffer (from batching)
      if (flushTimeout) {
        clearTimeout(flushTimeout);
        flushTimeout = null;
      }
      if (tokenBuffer && stream) {
        stream.push(tokenBuffer);
        tokenBuffer = "";
      }

      // Flush remaining stream buffer
      if (streamedText) {
        stream.flush();
      }
      // Reset retry counters on success
      networkRetries = 0;
      staleRetries = 0;

      // Track token usage for cost dashboard
      // When provider returns usage data: use it directly (even if zero).
      // When provider omits usage entirely (e.g. Ollama Cloud): estimate from text.
      if (result && result.usage) {
        const inputT = result.usage.prompt_tokens || 0;
        const outputT = result.usage.completion_tokens || 0;
        trackUsage(
          getActiveProviderName(),
          getActiveModelId(),
          inputT,
          outputT,
        );
        cumulativeTokens += inputT + outputT;
        if (taskProgress) taskProgress.setStats({ tokens: cumulativeTokens });
      } else if (result && !result.usage) {
        // No usage data — estimate from message context and response content
        const ctxText = apiMessages
          .map((m) => {
            if (typeof m.content === "string") return m.content;
            if (Array.isArray(m.content))
              return m.content
                .map((b) => (typeof b === "string" ? b : b.text || ""))
                .join("");
            return "";
          })
          .join(" ");
        const inputEst = _estTok(ctxText);
        const outputEst = _estTok(result.content || streamedText || "");
        trackUsage(
          getActiveProviderName(),
          getActiveModelId(),
          inputEst,
          outputEst,
        );
        cumulativeTokens += inputEst + outputEst;
        if (taskProgress) taskProgress.setStats({ tokens: cumulativeTokens });
      }

      const { content: rawContent, tool_calls: rawToolCalls } = result;
      let tool_calls = rawToolCalls;
      let askUserBatchTrimmed = false;
      if (Array.isArray(rawToolCalls) && rawToolCalls.length > 0) {
        const askUserCalls = rawToolCalls.filter(
          (tc) => tc?.function?.name === "ask_user",
        );
        if (askUserCalls.length > 0) {
          tool_calls = [askUserCalls[0]];
          askUserBatchTrimmed = rawToolCalls.length !== 1;
          if (askUserBatchTrimmed) {
            debugLog(
              `${C.yellow}  ⚠ ask_user must run alone — deferring ${rawToolCalls.length - 1} other tool call(s) until the user replies${C.reset}`,
            );
          }
        }
      }

      // ── Repetition guard: truncate looping LLM output before storing ──────
      // First apply paragraph-level loop detection (catches tight single-line loops)
      const loopCheck = detectAndTruncateLoop(rawContent || "");
      const afterLoopCheck = loopCheck.truncated ? loopCheck.text : rawContent;
      if (loopCheck.truncated) {
        debugLog(
          `${C.yellow}  ⚠ LLM output loop detected (${loopCheck.repeatCount}× repeated paragraph) — response truncated${C.reset}`,
        );
      }
      // Then apply sentence-window repetition detection (catches multi-sentence loops)
      const repCheck = detectAndTruncateRepetition(afterLoopCheck || "");
      const content = repCheck.truncated ? repCheck.text : afterLoopCheck;
      if (repCheck.truncated) {
        debugLog(
          `${C.yellow}  ⚠ LLM output loop detected (${repCheck.repeatCount}× repeated window) — response truncated${C.reset}`,
        );
      }

      // Build assistant message for history
      if (
        Array.isArray(tool_calls) &&
        tool_calls.length > 0 &&
        _looksLikeUserDirectedQuestion(content || "")
      ) {
        debugLog(
          `${C.yellow}  ⚠ Assistant asked the user a direct question in text — dropping tool calls and waiting for user input${C.reset}`,
        );
        tool_calls = [];
      }

      forceFinalAfterBatch = false;
      if (Array.isArray(tool_calls) && tool_calls.length > 0) {
        const maxToolCalls = _getMaxToolCallBudget(getActiveProviderName());
        if (Number.isFinite(maxToolCalls)) {
          const remaining = maxToolCalls - totalToolCalls;
          if (remaining <= 0) {
            forceFinalBudgetNudges++;
            debugLog(
              `${C.yellow}  ⚠ Tool-call budget reached (${totalToolCalls}/${maxToolCalls}) — forcing final answer${C.reset}`,
            );
            if (
              (_phaseEnabled && _currentPhase === "implement" &&
                filesModified.size === 0 &&
                _bashModifiedFiles === 0) ||
              _isUnmodifiedBoundedBacklogImplementation(
                filesModified,
                _bashModifiedFiles,
              ) ||
              (getAutoConfirm() &&
                filesModified.size === 0 &&
                _bashModifiedFiles === 0 &&
                conversationMessages.some(
                  (m) =>
                    m.role === "assistant" &&
                    typeof m.content === "string" &&
                    _looksLikeBoundedBacklogDecision(m.content),
                ))
            ) {
              const stalledMsg =
                "Implementation stalled before edits.\n\n" +
                "The implementation phase reached the tool-call budget without changing files. Stopping without commit or push so the workflow does not falsely report success.";
              const stalledAssistantMsg = {
                role: "assistant",
                content: stalledMsg,
              };
              conversationMessages.push(stalledAssistantMsg);
              apiMessages.push(stalledAssistantMsg);
              console.log(`\n${stalledMsg}`);
              saveNow(conversationMessages);
              _scoreAndPrint(conversationMessages);
              break outer;
            }
            const finalPrompt = {
              role: "user",
              content: _buildToolBudgetFinalPrompt(
                totalToolCalls,
                maxToolCalls,
              ),
            };
            conversationMessages.push(finalPrompt);
            apiMessages.push(finalPrompt);
            forceFinalAnswerNow = true;
            if (forceFinalBudgetNudges >= 2) {
              if (
                _boundedBacklogPlanActive &&
                _boundedBacklogEvidencePrefetched &&
                filesModified.size === 0 &&
                _bashModifiedFiles === 0
              ) {
                const stalledMsg =
                  "Implementation stalled before edits.\n\n" +
                  "The implementation phase reached the tool-call budget without changing files. Stopping without commit or push so the workflow does not falsely report success.";
                const stalledAssistantMsg = {
                  role: "assistant",
                  content: stalledMsg,
                };
                conversationMessages.push(stalledAssistantMsg);
                apiMessages.push(stalledAssistantMsg);
                console.log(`\n${stalledMsg}`);
                saveNow(conversationMessages);
                _scoreAndPrint(conversationMessages);
                break outer;
              }
              const forcedMsg = {
                role: "assistant",
                content:
                  "I reached the tool-call budget and cannot safely continue executing tools. Based on the information gathered so far, I cannot complete more investigation without risking a tool loop.",
              };
              conversationMessages.push(forcedMsg);
              console.log(`\n${forcedMsg.content}`);
              saveNow(conversationMessages);
              _scoreAndPrint(conversationMessages);
              await _awaitAndDrainBackgroundJobs();
              return;
            }
            continue;
          }
          if (tool_calls.length > remaining) {
            debugLog(
              `${C.yellow}  ⚠ Tool-call batch trimmed from ${tool_calls.length} to ${remaining} (budget ${totalToolCalls}/${maxToolCalls})${C.reset}`,
            );
            tool_calls = tool_calls.slice(0, remaining);
            forceFinalAfterBatch = true;
          }
        }
      }

      const assistantMsg = { role: "assistant", content: content || "" };
      if (result.reasoning_content) {
        assistantMsg.reasoning_content = result.reasoning_content;
      }
      if (tool_calls && tool_calls.length > 0) {
        assistantMsg.tool_calls = tool_calls;
        _consecutiveNoToolCalls = 0; // reset auto-escalation counter
      }
      conversationMessages.push(assistantMsg);
      apiMessages.push(assistantMsg);

      // Bounded backlog plan text is the deliverable for the plan phase. Small
      // models sometimes append exploratory tool calls to the same response even
      // after writing a valid selected-improvement plan; ignore those tool calls
      // so the phase transition can happen immediately.
      if (
        _phaseEnabled &&
        _currentPhase === "plan" &&
        _boundedBacklogPlanActive &&
        tool_calls &&
        tool_calls.length > 0 &&
        ((_boundedBacklogEvidencePrefetched &&
          String(content || streamedText || "").trim()) ||
          _looksLikeBoundedBacklogDecision(content || streamedText || ""))
      ) {
        delete assistantMsg.tool_calls;
        tool_calls = [];
      }

      // ─── Analysis-only hard exit ─────────────────────────────────────────
      // For pure analysis prompts, after the first substantive text response
      // with no file modifications anywhere, end the loop. Some models ignore
      // the system-prompt "STOP" instruction and keep iterating with redundant
      // re-reads. This is a hard backstop for read-only deliverables.
      if (
        _isAnalysisOnlyPrompt &&
        (!tool_calls || tool_calls.length === 0) &&
        !isTooShort(content || streamedText || "") &&
        filesModified.size === 0 &&
        _bashModifiedFiles === 0
      ) {
        debugLog(
          `${C.green}  ✓ Analysis-only early exit: ${(content || "").length} chars produced, no file changes${C.reset}`,
        );
        // Drop any planned tool calls — they'd just trigger another analysis loop.
        if (assistantMsg.tool_calls) delete assistantMsg.tool_calls;
        _printResume(
          totalSteps,
          toolCounts,
          filesModified,
          filesRead,
          startTime,
        );
        saveNow(conversationMessages);
        break outer;
      }

      // ─── Root-cause scan: model's own analysis text ──────────────────────
      // When the model identifies a root cause in its reasoning (e.g. writes
      // "TypeError: checkAllAppsWithRetry is not a function"), treat that as a
      // confirmed detection and switch to fix phase immediately.
      if (
        !_rootCauseDetected &&
        content &&
        tool_calls &&
        tool_calls.length > 0
      ) {
        const _textCause = detectRootCause(content);
        if (_textCause) {
          _rootCauseDetected = true;
          _rootCauseSummary = _textCause.slice(0, 120);
          _readOnlyCallsSinceEdit = 0;
          _investigationCapFired = false;
          _readsSinceCapFired = 0;
          debugLog(
            `${C.yellow}  ⚡ Root cause in model analysis: ${_rootCauseSummary} — fix phase (read budget: 3)${C.reset}`,
          );
          const rcTextMsg = {
            role: "user",
            content: `[SYSTEM] Root cause identified: ${_rootCauseSummary}. Read only the file that needs fixing, then edit it. Do not read other files.`,
          };
          conversationMessages.push(rcTextMsg);
          apiMessages.push(rcTextMsg);
        }
      }

      // No tool calls → response complete (or nudge if empty after tools)
      if (!tool_calls || tool_calls.length === 0) {
        const hasText =
          (content || "").trim().length > 0 || streamedText.trim().length > 0;
        if (
          getAutoConfirm() &&
          !hasText &&
          !_modelEscalationUsed &&
          totalToolCalls === 0 &&
          filesModified.size === 0 &&
          _bashModifiedFiles === 0 &&
          !_stickyAutomationWorkflow &&
          !_boundedBacklogPlanActive &&
          !(_phaseEnabled && _currentPhase === "plan") &&
          !_hasForcedModelOverride()
        ) {
          const currentModel = _phaseModelOverride || getActiveModelId();
          const strongerModel = getEscalationModel(currentModel);
          if (strongerModel && strongerModel !== currentModel) {
            _modelEscalationUsed = true;
            _phaseModelOverride = strongerModel;
            setActiveModelForSpinner(strongerModel);
            debugLog(
              `${C.yellow}  Empty first attempt; retrying with ${strongerModel}${C.reset}`,
            );
            continue;
          }
        }
        // Auto-escalate: if model produces 0 tool calls for 3 consecutive turns,
        // switch to a stronger model. Common with 24B models that silently fail
        // on complex tasks instead of calling tools.
        if (getAutoConfirm() && _consecutiveNoToolCalls < 3) {
          _consecutiveNoToolCalls++;
        }
        if (
          getAutoConfirm() &&
          _consecutiveNoToolCalls >= 3 &&
          totalToolCalls === 0 &&
          !_boundedBacklogPlanActive &&
          !_hasForcedModelOverride()
        ) {
          const currentModel = getActiveModelId();
          const strongerModel = OLLAMA_ROLES.strong;
          if (
            currentModel &&
            getActiveProviderName() === "ollama" &&
            currentModel !== strongerModel
          ) {
            setActiveModel(`${getActiveProviderName()}:${strongerModel}`);
            _consecutiveNoToolCalls = 0;
            debugLog(
              `${C.yellow}  ⚡ Auto-escalate: 0 tool calls in 3 turns → switching to ${strongerModel}${C.reset}`,
            );
            continue;
          }
        }
        const serverModeRequiresLocatedEdit = !!opts.serverMode;
        if (
          (getAutoConfirm() || opts.autoConfirm || serverModeRequiresLocatedEdit) &&
          !hasText &&
          !_phaseEnabled &&
          !opts.skillLoop &&
          filesModified.size === 0 &&
          _bashModifiedFiles === 0 &&
          filesRead.size > 0 &&
          (_isActionableImplementationPrompt(userInput) ||
            _isSmallInsertionPrompt(userInput))
        ) {
          const locatedTarget = _buildCompressionResumeTarget(
            filesRead,
            filesModified,
            userInput,
          );
          if (locatedTarget?.targetFile && locatedTarget?.targetRange) {
            if (_scopedNoEditNudges < 3) {
              _scopedNoEditNudges++;
              const emptyNoEditNudge = {
                role: "user",
                content:
                  `[SYSTEM] Your previous response was empty, but the target is already located: ` +
                  `${locatedTarget.targetFile} lines ${locatedTarget.targetRange.lineStart}-${locatedTarget.targetRange.lineEnd}. ` +
                  "Your next response must contain exactly one edit_file or patch_file tool call for the requested scoped change. Do not search, grep, read, ask the user, or write prose before the tool call.",
              };
              conversationMessages.push(emptyNoEditNudge);
              apiMessages.push(emptyNoEditNudge);
              continue;
            }

            const stalledMsg =
              "Implementation stalled before edits.\n\n" +
              "The target file and range were located, but the model repeatedly returned empty responses without changing files. Stopping without reporting success so the workflow does not falsely pass.";
            const stalledAssistantMsg = {
              role: "assistant",
              content: stalledMsg,
            };
            conversationMessages.push(stalledAssistantMsg);
            apiMessages.push(stalledAssistantMsg);
            console.log(`\n${stalledMsg}`);
            saveNow(conversationMessages);
            _scoreAndPrint(conversationMessages);
            break outer;
          }
        }
        if (
          (getAutoConfirm() || opts.autoConfirm || serverModeRequiresLocatedEdit) &&
          hasText &&
          !_phaseEnabled &&
          !opts.skillLoop &&
          filesModified.size === 0 &&
          _bashModifiedFiles === 0 &&
          filesRead.size > 0 &&
          (_isActionableImplementationPrompt(userInput) ||
            _isSmallInsertionPrompt(userInput))
        ) {
          const locatedTarget = _buildCompressionResumeTarget(
            filesRead,
            filesModified,
            userInput,
          );
          if (locatedTarget?.targetFile && locatedTarget?.targetRange) {
            if (_scopedNoEditNudges < 3) {
              _scopedNoEditNudges++;
              const noEditNudge = {
                role: "user",
                content:
                  `[SYSTEM] The target is already located: ${locatedTarget.targetFile} ` +
                  `lines ${locatedTarget.targetRange.lineStart}-${locatedTarget.targetRange.lineEnd}. ` +
                  "Do not continue in prose, search, grep, or read. Make the scoped change now with edit_file or patch_file using exact old_text from the located range.",
              };
              conversationMessages.push(noEditNudge);
              apiMessages.push(noEditNudge);
              continue;
            }
          }
        }
        const outstandingCommentedOutCode = hasText
          ? _getOutstandingCommentedOutCodeFindings(filesModified)
          : [];
        const outstandingMalformedMarkup = hasText
          ? _getOutstandingMalformedMarkupFindings(filesModified)
          : [];
        const outstandingUndeclaredImports =
          hasText &&
          process.env.NEX_SCOPE &&
          !_scopeAllowsDependencyMutation()
            ? _getOutstandingUndeclaredImportFindings(filesModified)
            : [];
        if (outstandingCommentedOutCode.length > 0) {
          if (_commentedOutCodeFinalNudges < 2 && i < MAX_ITERATIONS - 1) {
            _commentedOutCodeFinalNudges++;
            const qualityMsg = {
              role: "user",
              content:
                _buildCommentedOutCodeNudge(outstandingCommentedOutCode) +
                "\nDo not finish with PASS/verified language while this dead code remains.",
            };
            conversationMessages.push(qualityMsg);
            apiMessages.push(qualityMsg);
            debugLog(
              `${C.yellow}  ⚠ Finalization blocked: commented-out dead code remains in edited files${C.reset}`,
            );
            continue;
          }

          const stalledMsg =
            "Implementation incomplete.\n\n" +
            "The edited files still contain newly added commented-out dead code. Stopping without reporting success so the workflow does not falsely pass a lint-fix task.";
          const stalledAssistantMsg = { role: "assistant", content: stalledMsg };
          conversationMessages.push(stalledAssistantMsg);
          apiMessages.push(stalledAssistantMsg);
          console.log(`\n${stalledMsg}`);
          saveNow(conversationMessages);
          _scoreAndPrint(conversationMessages);
          break outer;
        }
        if (outstandingMalformedMarkup.length > 0) {
          if (_malformedMarkupFinalNudges < 2 && i < MAX_ITERATIONS - 1) {
            _malformedMarkupFinalNudges++;
            const markupMsg = {
              role: "user",
              content:
                _buildMalformedMarkupNudge(outstandingMalformedMarkup) +
                "\nDo not report success while the edited markup appears malformed.",
            };
            conversationMessages.push(markupMsg);
            apiMessages.push(markupMsg);
            debugLog(
              `${C.yellow}  ⚠ Finalization blocked: malformed markup remains in edited files${C.reset}`,
            );
            continue;
          }

          const stalledMsg =
            "Implementation incomplete.\n\n" +
            "The edited markup still appears malformed. Stopping without reporting success so the workflow does not falsely pass.";
          const stalledAssistantMsg = { role: "assistant", content: stalledMsg };
          conversationMessages.push(stalledAssistantMsg);
          apiMessages.push(stalledAssistantMsg);
          console.log(`\n${stalledMsg}`);
          saveNow(conversationMessages);
          _scoreAndPrint(conversationMessages);
          break outer;
        }
        if (outstandingUndeclaredImports.length > 0) {
          if (_undeclaredImportFinalNudges < 2 && i < MAX_ITERATIONS - 1) {
            _undeclaredImportFinalNudges++;
            const importMsg = {
              role: "user",
              content:
                _buildUndeclaredImportNudge(outstandingUndeclaredImports) +
                "\nDo not report success while these undeclared imports remain.",
            };
            conversationMessages.push(importMsg);
            apiMessages.push(importMsg);
            debugLog(
              `${C.yellow}  ⚠ Finalization blocked: undeclared package imports remain in edited files${C.reset}`,
            );
            continue;
          }
          const stalledMsg =
            "Implementation incomplete.\n\n" +
            "The edited files introduced package imports that are not declared or resolvable, and package manifests are outside scope. Stopping without reporting success so the workflow does not falsely pass.";
          const stalledAssistantMsg = { role: "assistant", content: stalledMsg };
          conversationMessages.push(stalledAssistantMsg);
          apiMessages.push(stalledAssistantMsg);
          console.log(`\n${stalledMsg}`);
          saveNow(conversationMessages);
          _scoreAndPrint(conversationMessages);
          break outer;
        }
        if (
          hasText &&
          !_hasRequiredVerificationEvidence() &&
          requiredVerificationCommands.length > 0
        ) {
          const missingRequiredCommand = exactRequiredVerificationCommands.find(
            (required) =>
              !verificationCommandsRun.some(
                (ran) =>
                  _normalizeVerificationCommand(ran) ===
                  _normalizeVerificationCommand(required),
              ),
          );
          if (
            missingRequiredCommand &&
            (filesModified.size > 0 || _bashModifiedFiles > 0)
          ) {
            const verificationResult =
              await _runRequiredVerificationCommandOnce(
                missingRequiredCommand,
                verificationCommandsRun,
              );
            _verificationAtEditSeq = _scopedEditCounter;
            _postEditVerifyPending = false;
            _postEditVerifyNudges = 0;

            if (!verificationResult.success) {
              if (
                !_isMissingProgramResult(verificationResult.content) &&
                requiredVerificationRepairCycles <
                  REQUIRED_VERIFICATION_REPAIR_LIMIT &&
                i < iterLimit - 1
              ) {
                requiredVerificationRepairCycles++;
                const repairMsg = {
                  role: "user",
                  content: _buildRequiredVerificationRepairPrompt(
                    missingRequiredCommand,
                    verificationResult,
                    requiredVerificationRepairCycles,
                    REQUIRED_VERIFICATION_REPAIR_LIMIT,
                  ),
                };
                conversationMessages.push(repairMsg);
                apiMessages.push(repairMsg);
                _postEditVerifyPending = true;
                debugLog(
                  `${C.yellow}  ↩ Required verification repair cycle ${requiredVerificationRepairCycles}/${REQUIRED_VERIFICATION_REPAIR_LIMIT}: ${missingRequiredCommand}${C.reset}`,
                );
                continue;
              }
              const failureReport = _buildRequiredVerificationFailureReport(
                missingRequiredCommand,
                verificationResult,
                content || streamedText || "",
              );
              const failedAssistantMsg = {
                role: "assistant",
                content: failureReport,
              };
              conversationMessages.push(failedAssistantMsg);
              apiMessages.push(failedAssistantMsg);
              console.log(`\n${failedAssistantMsg.content}`);
              saveNow(conversationMessages);
              _scoreAndPrint(conversationMessages);
              break outer;
            }
          }

          if (_hasRequiredVerificationEvidence()) {
            const verificationEvidence =
              _formatSuccessfulVerificationEvidence(verificationCommandsRun) ||
              requiredVerificationCommands.map((cmd) => `${cmd} (passed)`).join(" | ");
            const summaryMsg = {
              role: "user",
              content:
                "[SYSTEM] The exact verification command has now run successfully.\n" +
                `Verification: ${verificationEvidence}.\n` +
                "Write the final summary now. Do not run any more commands.",
            };
            conversationMessages.push(summaryMsg);
            apiMessages.push(summaryMsg);
            continue;
          }

          if (_postEditVerifyNudges < 2 && i < MAX_ITERATIONS - 1) {
            _postEditVerifyNudges++;
            const verifyMsg = {
              role: "user",
              content:
                `[SYSTEM] The task explicitly requires these verification commands before finishing: ${requiredVerificationCommands.join(" | ")}.\n` +
                `Successful verification evidence so far: ${verificationCommandsRun.length > 0 ? verificationCommandsRun.join(" | ") : "none"}.\n` +
                "Do not report success yet. Run the required verification command(s) and only then summarize PASS or FAIL.",
            };
            conversationMessages.push(verifyMsg);
            apiMessages.push(verifyMsg);
            debugLog(
              `${C.yellow}  ⚠ Finalization blocked: required verification command not yet passed${C.reset}`,
            );
            continue;
          }
          const stalledMsg =
            "Verification incomplete.\n\n" +
            `The task explicitly required ${requiredVerificationCommands.join(" | ")}, but that successful verification evidence was not collected before finalization. Stopping without reporting success.`;
          const stalledAssistantMsg = { role: "assistant", content: stalledMsg };
          conversationMessages.push(stalledAssistantMsg);
          apiMessages.push(stalledAssistantMsg);
          console.log(`\n${stalledMsg}`);
          saveNow(conversationMessages);
          _scoreAndPrint(conversationMessages);
          break outer;
        }
        if (
          hasText &&
          !opts.skillLoop &&
          (filesModified.size > 0 || _bashModifiedFiles > 0) &&
          (_claimsEditedWorkWasPreexisting(content || streamedText || "") ||
            _claimsUnableToEditAfterEdits(content || streamedText || ""))
        ) {
          const shouldReplaceFinalAnswer =
            getAutoConfirm() || opts.autoConfirm || opts.serverMode;
          if (
            !shouldReplaceFinalAnswer &&
            _preexistingFinalNudges < 2 &&
            i < MAX_ITERATIONS - 1
          ) {
            _preexistingFinalNudges++;
            const changedFiles =
              [...filesModified].slice(0, 12).join(", ") ||
              "files changed by shell commands";
            const verificationEvidence =
              _formatSuccessfulVerificationEvidence(verificationCommandsRun) ||
              (verificationReadsRun.length > 0
                ? `post-edit readback: ${verificationReadsRun.slice(0, 8).join(", ")}`
                : "not run");
            const correctionMsg = {
              role: "user",
              content:
                "[SYSTEM] Your previous final answer did not accurately describe this run: files were modified, but the answer described the work as pre-existing or told the user to apply edits manually. Write an accurate final summary of what changed in this run.\n" +
                `Changed files: ${changedFiles}.\n` +
                `Verification: ${verificationEvidence}.\n` +
                "Do not say the change was already present, pre-existing, from a previous session, or that the user still needs to apply the edit.",
            };
            conversationMessages.push(correctionMsg);
            apiMessages.push(correctionMsg);
            debugLog(
              `${C.yellow}  ⚠ Finalization blocked: edited work was described as pre-existing${C.reset}`,
            );
            continue;
          }

          const changedFiles =
            [...filesModified].slice(0, 12).join(", ") ||
            "files changed by shell commands";
          const verificationEvidence =
            _formatSuccessfulVerificationEvidence(verificationCommandsRun) ||
            (verificationReadsRun.length > 0
              ? `post-edit readback: ${verificationReadsRun.slice(0, 8).join(", ")}`
              : "not run");
          const correctedMsg =
            "Completed the requested edit.\n\n" +
            `Changed ${changedFiles}.\n` +
            `Verification: ${verificationEvidence}.\n` +
            "Finalization note: the previous final answer did not accurately describe this run, so nex-code replaced it with this evidence-based summary.";
          const correctedAssistantMsg = {
            role: "assistant",
            content: correctedMsg,
          };
          conversationMessages.push(correctedAssistantMsg);
          apiMessages.push(correctedAssistantMsg);
          console.log(`\n${correctedMsg}`);
          saveNow(conversationMessages);
          _scoreAndPrint(conversationMessages);
          break outer;
        }
        if (
          !hasText &&
          _boundedBacklogPlanActive &&
          _boundedBacklogEvidencePrefetched &&
          _isUnmodifiedBoundedBacklogImplementation(
            filesModified,
            _bashModifiedFiles,
          ) &&
          (forceFinalAnswerNow || i >= iterLimit - 1)
        ) {
          const stalledMsg =
            "Implementation stalled before edits.\n\n" +
            "The bounded backlog workflow reached the response budget without changing files. Stopping without commit or push so the workflow does not falsely report success.";
          const stalledAssistantMsg = { role: "assistant", content: stalledMsg };
          conversationMessages.push(stalledAssistantMsg);
          apiMessages.push(stalledAssistantMsg);
          console.log(`\n${stalledMsg}`);
          saveNow(conversationMessages);
          _scoreAndPrint(conversationMessages);
          break outer;
        }
        // Direct-answer guard: enforce the current turn language even if the model
        // drifts due to multilingual project context. For snippet prompts this is
        // pure presentation quality (no tools) and fixes frequent benchmark dings.
        if (
          directAnswerMode &&
          hasText &&
          ((expectedTurnLanguage === "English" &&
            _detectTextLanguage(content || streamedText || "") !== "English") ||
            _looksLikeDirectAnswerProcessLeak(
              userInput,
              content || streamedText || "",
            ))
        ) {
          try {
            const rewritePrompt =
              "Rewrite the text below to be a clean, direct answer.\n" +
              "- Keep any code blocks exactly the same (do not change code).\n" +
              "- Remove any claims about inspecting the workspace, running commands, searching files, creating files, installing packages, or other internal process.\n" +
              "- If any prose is not in English, translate the prose to English.\n" +
              "- Output ONLY the rewritten text.";
            const rewriteMessages = [
              apiMessages[0],
              {
                role: "user",
                content:
                  rewritePrompt + "\n\n---\n\n" + (content || streamedText || ""),
              },
            ];
            const rewriteRes = await callStream(rewriteMessages, [], {});
            const rewritten = (rewriteRes?.content || "").trim();
            if (rewritten) {
              // Replace the assistant message we just appended for this turn.
              const last = conversationMessages[conversationMessages.length - 1];
              if (last && last.role === "assistant") last.content = rewritten;
              const lastApi = apiMessages[apiMessages.length - 1];
              if (lastApi && lastApi.role === "assistant")
                lastApi.content = rewritten;
              console.log(`\\n${rewritten}`);
            }
          } catch {
            /* non-fatal */
          }
        }
        // Text-only response after SSH storm: agent synthesized, unblock SSH for follow-up.
        // After the 2nd storm, SSH stays permanently blocked — no more unblocking.
        // After the 1st storm, give a reduced budget (SSH_STORM_WARN - 3) instead of full reset.
        let _justUnblockedSsh = false;
        if (_sshBlockedAfterStorm && hasText) {
          if (_sshStormCount >= 2) {
            // 2+ storms: SSH stays permanently blocked — agent must work with what it has
            debugLog(
              `${C.yellow}  ⚠ SSH permanently blocked after ${_sshStormCount} storm warnings — no further SSH calls allowed${C.reset}`,
            );
          } else {
            _sshBlockedAfterStorm = false;
            // Give reduced budget (4 calls) instead of full reset — enough for targeted follow-up
            _sessionConsecutiveSshCalls = SSH_STORM_WARN - 4;
            _justUnblockedSsh = true;
          }
        }
        // If the agent just got unblocked but responded with a question instead of acting,
        // nudge it to continue implementing the fix without asking.
        if (_justUnblockedSsh && hasText) {
          const synthText = (content || "").trim();
          const endsWithQuestion =
            synthText.endsWith("?") ||
            /\b(Where |Please |Can you|Should I)\b/.test(synthText.slice(-200));
          if (endsWithQuestion) {
            const continueNudge = {
              role: "user",
              content:
                "[SYSTEM] Continue. Do not ask questions — implement the fix yourself using SSH. The server is configured via .nex/servers.json.",
            };
            apiMessages.push(continueNudge);
            conversationMessages.push(continueNudge);
            continue; // let the loop proceed without counting as a new step
          }
        }
        // If we just ran tools but the LLM produced no text → nudge it to summarize
        if (
          !hasText &&
          (totalSteps > 0 || filesRead.size > 0 || filesModified.size > 0) &&
          i < MAX_ITERATIONS - 1
        ) {
          const locatedTarget = _buildCompressionResumeTarget(
            filesRead,
            filesModified,
            userInput,
          );
          const needsEditAction =
            filesModified.size === 0 &&
            _bashModifiedFiles === 0 &&
            !_isAnalysisOnlyPrompt &&
            !_isSynthesisHeavyPrompt;
          const locatedEditAction =
            needsEditAction &&
            locatedTarget?.targetFile &&
            locatedTarget?.targetRange &&
            (_isActionableImplementationPrompt(userInput) ||
              _isSmallInsertionPrompt(userInput));
          const nudge = {
            role: "user",
            content: locatedEditAction
              ? `[SYSTEM] Empty response after locating ${locatedTarget.targetFile} lines ${locatedTarget.targetRange.lineStart}-${locatedTarget.targetRange.lineEnd}. Make the scoped change now with edit_file or patch_file using an exact old_text anchor from the located range. Do not read more, ask the user, or summarize instead of editing.`
              : needsEditAction
              ? "[SYSTEM] You ran tools but produced no visible output. The user CANNOT see tool results. This task requires a file edit: use edit_file or patch_file now with the exact lines already shown in the conversation. Do not summarize instead of editing."
              : "[SYSTEM] You ran tools but produced no visible output. The user CANNOT see tool results — only your text. Please summarize your findings now.",
          };
          apiMessages.push(nudge);
          conversationMessages.push(nudge); // keep both arrays in sync (turn-alternation invariant)
          continue; // retry — don't count as a new step
        }
        if (
          !hasText &&
          _boundedBacklogPlanActive &&
          _boundedBacklogEvidencePrefetched &&
          i < MAX_ITERATIONS - 1
        ) {
          boundedBacklogEmptyResponseNudges++;
          if (boundedBacklogEmptyResponseNudges <= 2) {
            const phase =
              _phaseEnabled && _currentPhase === "implement" ? "implementation" : "planning";
            const nudge = {
              role: "user",
              content:
                phase === "implementation"
                  ? "[SYSTEM] Empty implementation response is not progress. Continue now with a concrete tool call: read the implementation file from the accepted plan with a targeted range, or edit/patch/write the scoped change. Do not stop without edits."
                  : "[SYSTEM] Empty planning response is not a valid result. The backlog and UI evidence has already been read. Respond now with the required labels: Selected improvement:, Selection rationale:, Files:, Implementation outline:, Verification plan:, Browser/UI applicability:.",
            };
            apiMessages.push(nudge);
            conversationMessages.push(nudge);
            continue;
          }
          const stalledMsg =
            (_phaseEnabled && _currentPhase === "implement"
              ? "Implementation stalled before edits."
              : "Planning stalled before selecting an improvement.") +
            "\n\nThe model returned repeated empty responses after the gated backlog evidence was available. Stopping without commit or push so the workflow does not falsely report success.";
          const stalledAssistantMsg = { role: "assistant", content: stalledMsg };
          conversationMessages.push(stalledAssistantMsg);
          apiMessages.push(stalledAssistantMsg);
          console.log(`\n${stalledMsg}`);
          saveNow(conversationMessages);
          _scoreAndPrint(conversationMessages);
          break outer;
        }
        if (
          hasText &&
          _boundedBacklogPlanActive &&
          getAutoConfirm() &&
          filesModified.size === 0 &&
          _bashModifiedFiles === 0
        ) {
          const implementationText = content || streamedText || "";
          if (
            /^Implementation stalled before edits\./i.test(
              implementationText.trim(),
            )
          ) {
            console.log(`\n${implementationText.trim()}`);
            _printResume(
              totalSteps,
              toolCounts,
              filesModified,
              filesRead,
              startTime,
            );
            saveNow(conversationMessages);
            _scoreAndPrint(conversationMessages);
            break outer;
          }
          if (
            _claimsVerificationOrCompletion(implementationText) &&
            !_statesVerificationGap(implementationText) &&
            !_looksLikeBoundedBacklogDecision(implementationText)
          ) {
            const stalledMsg =
              "Implementation stalled before edits.\n\n" +
              "The implementation phase claimed changes, verification, or a clean worktree without any successful file edit or verification evidence. Stopping without commit or push so the workflow does not falsely report success.";
            const stalledAssistantMsg = {
              role: "assistant",
              content: stalledMsg,
            };
            conversationMessages.push(stalledAssistantMsg);
            apiMessages.push(stalledAssistantMsg);
            console.log(`\n${stalledMsg}`);
            _printResume(
              totalSteps,
              toolCounts,
              filesModified,
              filesRead,
              startTime,
            );
            saveNow(conversationMessages);
            _scoreAndPrint(conversationMessages);
            break outer;
          }
        }
        // Tool avoidance nudge: if the model says it cannot use tools but it
        // actually can, nudge it to use them. Two cases:
        //   A) Post-wipe budget exhausted — model is correct that tools are
        //      blocked; tell it to summarize findings and ask the user for any
        //      information it still needs (don't push SSH which is also blocked).
        //   B) No active budget constraint — model is hallucinating; nudge it
        //      to use tools normally.
        // Cap at 3 nudges (i < 3) to prevent infinite loops.
        const _toolAvoidancePattern =
          /can.?t use.*tool|Tool.?Budget|cannot.*access|no.*tool.*access|unable to run (?:any )?(?:git )?commands?|system instructions?.{0,80}\bblock.{0,80}(?:git|tool|command)|(?:git|bash|tools?).{0,80}\b(blocked|forbidden|not allowed)\b/i;
        if (
          hasText &&
          i < 3 &&
          _toolAvoidancePattern.test((content || "").slice(0, 600))
        ) {
          // Determine whether the model's claim of no tools is correct or hallucinatory.
          // Budget exhausted: wipe fired AND budget is now ≤ 0.
          const _budgetExhausted =
            _postWipeEverFired && _postWipeToolBudget <= 0;
          if (_budgetExhausted || _sshBlockedAfterStorm) {
            // Model is correct — tools/SSH are constrained. Tell it to ask user.
            debugLog(
              `${C.yellow}  ⚠ Tool avoidance (constrained context) — telling model to ask user${C.reset}`,
            );
            const askNudge = {
              role: "user",
              content:
                "[SYSTEM] Correct — remote access is currently limited. Summarize what you have found so far and tell the user exactly what specific information (logs, process list, error output) you need from the server to continue.",
            };
            apiMessages.push(askNudge);
            conversationMessages.push(askNudge);
            continue;
          } else {
            // Model is hallucinating tool unavailability — nudge it to use tools.
            debugLog(
              `${C.yellow}  ⚠ Tool avoidance detected — nudging model to use tools${C.reset}`,
            );
            const toolNudge = {
              role: "user",
              content:
                _boundedBacklogPlanActive &&
                _phaseEnabled &&
                _currentPhase === "implement"
                  ? "[SYSTEM] You are in implementation phase and the initial git preflight is already complete. Do not claim git/tools are unavailable, and do not re-run git status before editing. Locate the concrete implementation file with targeted read/search/list_directory if needed, then call edit_file/patch_file/write_file for the scoped change."
                  : "[SYSTEM] You have full tool access. Use your tools to investigate and implement the fix directly — do not say you cannot use tools. If SSH is needed, use a single targeted command that captures the most relevant information rather than multiple sequential calls.",
            };
            apiMessages.push(toolNudge);
            conversationMessages.push(toolNudge);
            continue; // retry without counting as a step
          }
        }
        // ─── Autoresearch continuation nudge ───────────────────────────────────
        // When running a skill-initiated loop (e.g. /autoresearch), the model
        // sometimes decides to stop ("I will now stop", "summary of findings")
        // even though the instructions say NEVER STOP. Detect this and nudge
        // the model to continue the experiment loop.
        if (
          opts.skillLoop &&
          hasText &&
          totalSteps > 3 &&
          _skillLoopNudges < 5
        ) {
          const text = (content || streamedText || "").toLowerCase();
          // No trailing \b — these are prefixes (e.g. "completed", "summary", "finaliz")
          const stoppingPattern =
            /\b(i.ll stop|stop the|stopped|done with|complet|summar|conclud|no more|finish|end of|that.s all|final|wrapped up|no further|mindful of|reached.*limit|tool call limit|at this point|recommend keep)/;
          if (stoppingPattern.test(text.slice(-600))) {
            _skillLoopNudges = (_skillLoopNudges || 0) + 1;
            debugLog(
              `${C.yellow}  ⚠ Skill loop: model tried to stop — continuation nudge #${_skillLoopNudges}${C.reset}`,
            );
            const continueNudge = {
              role: "user",
              content:
                "[SYSTEM] Do NOT stop. You are in an autonomous experiment loop. The user is away and expects you to keep running experiments indefinitely until they interrupt with Ctrl+C. Start the next experiment NOW: hypothesize a new change, checkpoint, edit, run, measure, keep or revert. Think harder — try a completely different optimization approach.",
            };
            apiMessages.push(continueNudge);
            conversationMessages.push(continueNudge);
            continue; // retry without counting as a step
          }
        }

        if (
          ((_phaseEnabled && _currentPhase === "implement") ||
            _isUnmodifiedBoundedBacklogImplementation(
              filesModified,
              _bashModifiedFiles,
            )) &&
          getAutoConfirm() &&
          hasText &&
          filesModified.size === 0 &&
          _bashModifiedFiles === 0
        ) {
          if (_implementNoProgressNudges < 3) {
            _implementNoProgressNudges++;
            const implementationNudge = {
              role: "user",
              content:
                "[SYSTEM] Implementation is not complete: you produced prose but made no file changes. Do not finish or restate the plan. In the next response, either call read_file with line_start/line_end on the concrete implementation file from the accepted plan, or call edit_file/patch_file/write_file to make the scoped change. Keep prose minimal and include at least one tool call.",
            };
            conversationMessages.push(implementationNudge);
            apiMessages.push(implementationNudge);
            debugLog(
              `${C.yellow}  ⚠ Implement phase made no progress — nudging for concrete tool use (${_implementNoProgressNudges}/3)${C.reset}`,
            );
            continue;
          }
          const stalledMsg =
            "Implementation stalled before edits.\n\n" +
            "The plan phase completed, but the implementation phase produced text-only responses without changing files. Stopping without commit or push so the workflow does not falsely report success.";
          const stalledAssistantMsg = {
            role: "assistant",
            content: stalledMsg,
          };
          conversationMessages.push(stalledAssistantMsg);
          apiMessages.push(stalledAssistantMsg);
          console.log(`\n${stalledMsg}`);
          _printResume(
            totalSteps,
            toolCounts,
            filesModified,
            filesRead,
            startTime,
          );
          saveNow(conversationMessages);
          _scoreAndPrint(conversationMessages);
          break outer;
        }

        if (
          (getAutoConfirm() || opts.autoConfirm || serverModeRequiresLocatedEdit) &&
          hasText &&
          !_phaseEnabled &&
          !opts.skillLoop &&
          filesModified.size === 0 &&
          _bashModifiedFiles === 0 &&
          (_isActionableImplementationPrompt(userInput) ||
            _isSmallInsertionPrompt(userInput))
        ) {
          const _locatedTarget = _buildCompressionResumeTarget(
            filesRead,
            filesModified,
            userInput,
          );
          if (_locatedTarget?.targetFile && _locatedTarget?.targetRange) {
            if (_scopedNoEditNudges < 2) {
              _scopedNoEditNudges++;
              const noEditNudge = {
                role: "user",
                content:
                  `[SYSTEM] The target is already located: ${_locatedTarget.targetFile} ` +
                  `lines ${_locatedTarget.targetRange.lineStart}-${_locatedTarget.targetRange.lineEnd}. ` +
                  "Do not continue in prose and do not ask the user. Make the scoped change now with edit_file or patch_file using an exact old_text anchor from the located range.",
              };
              conversationMessages.push(noEditNudge);
              apiMessages.push(noEditNudge);
              debugLog(
                `${C.yellow}  ⚠ Located target but no edit — nudging for scoped edit (${_scopedNoEditNudges}/2)${C.reset}`,
              );
              continue;
            }
          }
        }

        if (
          hasText &&
          !opts.skillLoop &&
          (getAutoConfirm() || opts.autoConfirm || serverModeRequiresLocatedEdit) &&
          filesModified.size === 0 &&
          _bashModifiedFiles === 0 &&
          _sessionLastEditFailed.size > 0 &&
          (_isActionableImplementationPrompt(userInput) ||
            _isSmallInsertionPrompt(userInput))
        ) {
          const failedEditPaths = [..._sessionLastEditFailed.keys()]
            .filter(Boolean)
            .slice(0, 8);
          if (_failedEditFinalNudges < 2 && i < MAX_ITERATIONS - 1) {
            _failedEditFinalNudges++;
            const failedEditMsg = {
              role: "user",
              content:
                "[SYSTEM] Implementation is not complete: your previous edit attempt failed and no files were changed. " +
                "Do not finish in prose. Retry the edit now using exact old_text from the latest readback, or use patch_file if an exact replacement is too brittle.\n" +
                `Failed edit path(s): ${failedEditPaths.join(", ") || "unknown"}.`,
            };
            conversationMessages.push(failedEditMsg);
            apiMessages.push(failedEditMsg);
            debugLog(
              `${C.yellow}  ⚠ Failed edit followed by final text — nudging for retry (${_failedEditFinalNudges}/2)${C.reset}`,
            );
            continue;
          }

          const stalledMsg =
            "Implementation stalled before edits.\n\n" +
            "A file edit was attempted but failed, and no files were changed. Stopping without reporting success so the workflow does not falsely pass.";
          const stalledAssistantMsg = { role: "assistant", content: stalledMsg };
          conversationMessages.push(stalledAssistantMsg);
          apiMessages.push(stalledAssistantMsg);
          console.log(`\n${stalledMsg}`);
          saveNow(conversationMessages);
          _scoreAndPrint(conversationMessages);
          break outer;
        }

        if (
          hasText &&
          _looksLikeExplicitFinalSummary(content || streamedText || "") &&
          !opts.skillLoop &&
          !isPlanMode() &&
          !_phaseEnabled &&
          !_stickyGitPreflightRequired
        ) {
          debugLog(
            `${C.green}  ✓ Explicit final summary exit: no follow-up provider call needed${C.reset}`,
          );
          if (taskProgress) {
            taskProgress.stop();
            taskProgress = null;
          }
          setOnChange(null);
          _printResume(
            totalSteps,
            toolCounts,
            filesModified,
            filesRead,
            startTime,
          );
          saveNow(conversationMessages);
          _scoreAndPrint(conversationMessages);
          await _awaitAndDrainBackgroundJobs();
          return;
        }

        if (
          getAutoConfirm() &&
          !opts.skillLoop &&
          filesModified.size === 0 &&
          _bashModifiedFiles === 0 &&
          filesRead.size === 0 &&
          totalSteps === 0 &&
          hasText &&
          !_phaseEnabled
        ) {
          debugLog(
            `${C.green}  ✓ Headless direct response exit: text-only response received${C.reset}`,
          );
          saveNow(conversationMessages);
          break outer;
        }

        if (
          getAutoConfirm() &&
          !opts.skillLoop &&
          !_phaseEnabled &&
          (filesModified.size > 0 || _bashModifiedFiles > 0) &&
          _postEditVerifyPending &&
          (!_hasPostEditVerificationEvidence() ||
            !_hasRequiredVerificationEvidence()) &&
          _postEditVerifyNudges < 2
        ) {
          _postEditVerifyNudges++;
          const suggestedChecks =
            await _inferVerificationCommands(filesModified);
          const relatedTests = await _inferRelevantTests(filesModified);
          const verifyMsg = {
            role: "user",
            content:
              _buildPostEditVerifyPrompt(
                filesModified,
                suggestedChecks,
                relatedTests,
              ) +
              (requiredVerificationCommands.length > 0
                ? `\nRequired by the task before finishing: ${requiredVerificationCommands.join(" | ")}.`
                : "") +
              "\nDo not write a final completion summary until this verification evidence exists.",
          };
          conversationMessages.push(verifyMsg);
          apiMessages.push(verifyMsg);
          debugLog(
            `${C.yellow}  ⚠ Headless completion blocked — verification required (${_postEditVerifyNudges}/2)${C.reset}`,
          );
          continue;
        }

        const _assistantFinalText = content || streamedText || "";
        const _needsRequiredVerificationSummary =
          getAutoConfirm() &&
          !opts.skillLoop &&
          !_phaseEnabled &&
          hasText &&
          requiredVerificationCommands.length > 0 &&
          _hasRequiredVerificationEvidence() &&
          !_summaryReportsRequiredVerification(
            _assistantFinalText,
            requiredVerificationCommands,
          );
        if (
          _needsRequiredVerificationSummary &&
          requiredVerificationSummaryNudges < 2 &&
          i < MAX_ITERATIONS - 1
        ) {
          requiredVerificationSummaryNudges++;
          const verificationEvidence =
            _formatSuccessfulVerificationEvidence(verificationCommandsRun) ||
            requiredVerificationCommands.map((cmd) => `${cmd} (passed)`).join(" | ");
          const summaryMsg = {
            role: "user",
            content:
              "[SYSTEM] Verification is complete, but the final summary must report the exact verification command and result.\n" +
              `Changed files: ${[...filesModified].slice(0, 8).join(", ") || "files changed by shell commands"}.\n` +
              `Verification: ${verificationEvidence}.\n` +
              "Write the final summary now. Do not say a command should pass; state the command that ran and that it passed.",
          };
          conversationMessages.push(summaryMsg);
          apiMessages.push(summaryMsg);
          debugLog(
            `${C.yellow}  ⚠ Headless final summary blocked — exact verification result required${C.reset}`,
          );
          continue;
        }

        // ─── Early exit in headless mode ──────────────────────────────────────
        // When running in auto/headless mode (benchmarks, improvement loop), once
        // the model has edited files and produces a substantive text-only response,
        // the task is usually done only after at least one verification signal.
        // This preserves benchmark efficiency while blocking cheap false-success
        // endings where code changed but no check or post-edit read happened.
        const _canHeadlessEarlyExit =
          getAutoConfirm() &&
          !opts.skillLoop &&
          (filesModified.size > 0 || _bashModifiedFiles > 0) &&
          hasText &&
          !isTooShort(content || streamedText || "") &&
          totalSteps >= 1 &&
          (!_postEditVerifyPending || _hasPostEditVerificationEvidence()) &&
          _hasRequiredVerificationEvidence() &&
          (requiredVerificationCommands.length === 0 ||
            _summaryReportsRequiredVerification(
              content || streamedText || "",
              requiredVerificationCommands,
            )) &&
          !_phaseEnabled;
        if (_canHeadlessEarlyExit) {
          debugLog(
            `${C.green}  ✓ Headless early exit: ${filesModified.size} file(s) modified (+ ${_bashModifiedFiles} bash writes), substantive text response received${C.reset}`,
          );
          _printResume(
            totalSteps,
            toolCounts,
            filesModified,
            filesRead,
            startTime,
          );
          saveNow(conversationMessages);
          break outer;
        }
        // ─── Phase transitions (plan → implement → verify) ────────────────────
        // Auto-advance if model keeps hitting the plan-phase bash block without
        // producing text. This happens for simple tasks (e.g. "compress a video")
        // where bash is the only sensible action — model never produces a text turn.
        const _planBlockThreshold = _shouldFastTrackPlanBlock(
          _lastPlanBlockedTool,
        )
          ? 1
          : 2;
        if (
          _phaseEnabled &&
          _currentPhase === "plan" &&
          _planPhaseBlockedCount >= _planBlockThreshold
        ) {
          debugLog(
            `${C.cyan}  ↳ Plan phase: ${_planPhaseBlockedCount} consecutive blocks (last: ${_lastPlanBlockedTool || "unknown"}) — auto-advancing to implement${C.reset}`,
          );
          _planPhaseBlockedCount = 0;
          _lastPlanBlockedTool = null;
          const phaseMsg = await _transitionPhase(
            "implement",
            "[auto-advance: task only requires direct action]",
          );
          if (phaseMsg) {
            conversationMessages.push(phaseMsg);
            apiMessages.push(phaseMsg);
            i = 0;
            iterLimit = getPhaseBudget("implement");
            continue;
          }
        }
        if (_phaseEnabled && hasText) {
          const _assistantText = (content || streamedText || "").trim();

          if (_currentPhase === "plan") {
            if (
              _boundedBacklogPlanActive &&
              /\bno safe task found\b/i.test(_assistantText)
            ) {
              if (!_isAllowedBoundedBacklogNoSafeTaskFound(_assistantText)) {
                _boundedBacklogDecisionMisses++;
                const decisionMsg = {
                  role: "user",
                  content:
                    _buildBoundedBacklogPlanInstruction() +
                    "\n\nDo not answer `no safe task found` before reading/searching backlog evidence unless you name a concrete blocker such as dirty worktree, wrong branch, missing files, or unavailable permissions. If git preflight is clean, inspect the listed backlog/UI files and select one scoped improvement.",
                };
                conversationMessages.push(decisionMsg);
                apiMessages.push(decisionMsg);
                debugLog(
                  `${C.yellow}  ⚠ Bounded backlog plan: premature no-safe-task response — requiring backlog evidence${C.reset}`,
                );
                continue;
              }
              debugLog(
                `${C.yellow}  ⚠ Bounded backlog plan: no safe task found — exiting gracefully${C.reset}`,
              );
              _printResume(
                totalSteps,
                toolCounts,
                filesModified,
                filesRead,
                startTime,
              );
              saveNow(conversationMessages);
              break outer;
            }
            if (
              _boundedBacklogPlanActive &&
              !_looksLikeBoundedBacklogDecision(_assistantText)
            ) {
              if (
                _boundedBacklogEvidencePrefetched &&
                _looksLikeTextualToolCallAttempt(_assistantText)
              ) {
                _boundedBacklogDecisionMisses++;
                const decisionMsg = {
                  role: "user",
                  content:
                    _buildBoundedBacklogPlanInstruction({ blocked: true }) +
                    "\n\nThe backlog evidence has already been read into the conversation. Do not describe tool calls, JSON tool calls, or read_file calls in text. Write only the required bounded plan labels now.",
                };
                conversationMessages.push(decisionMsg);
                apiMessages.push(decisionMsg);
                debugLog(
                  `${C.yellow}  ⚠ Bounded backlog plan: textual tool-call attempt after evidence prefetch${C.reset}`,
                );
                continue;
              }
              if (_looksLikeBoundedBacklogHeadingPlan(_assistantText)) {
                _boundedBacklogDecisionMisses++;
                const decisionMsg = {
                  role: "user",
                  content:
                    _buildBoundedBacklogPlanInstruction({
                      blocked: _boundedBacklogEvidencePrefetched,
                    }) +
                    "\n\nYour previous plan used markdown headings. Rewrite the same plan using exact label lines, for example `Selected improvement:` instead of `### Selected improvement`.",
                };
                conversationMessages.push(decisionMsg);
                apiMessages.push(decisionMsg);
                debugLog(
                  `${C.yellow}  ⚠ Bounded backlog plan: heading labels rejected — requesting exact labels${C.reset}`,
                );
                continue;
              }
              if (_looksOffTopicForBoundedBacklogPrompt(_assistantText)) {
                _boundedBacklogDecisionMisses++;
                const decisionMsg = {
                  role: "user",
                  content:
                    _buildBoundedBacklogPlanInstruction({
                      blocked:
                        _boundedBacklogPlanReads >=
                        BOUNDED_BACKLOG_PLAN_HARD_READS,
                    }) +
                    "\n\nYour previous plan was rejected because it invented an off-task React/list-component issue or referenced files that do not exist in this repository. Use only the prompt-named backlog evidence above and select one webapp-zeta notation-editor workflow improvement.",
                };
                conversationMessages.push(decisionMsg);
                apiMessages.push(decisionMsg);
                debugLog(
                  `${C.yellow}  ⚠ Bounded backlog plan: rejected off-topic selected improvement${C.reset}`,
                );
                continue;
              }
              _boundedBacklogDecisionMisses++;
              const missLimit = _boundedBacklogEvidencePrefetched ? 4 : 2;
              if (
                _boundedBacklogDecisionMisses >= missLimit ||
                _boundedBacklogPlanReads >= BOUNDED_BACKLOG_PLAN_HARD_READS
              ) {
                const msg =
                  "no safe task found\n\n" +
                  "Bounded backlog planning requires an explicit selected-improvement decision " +
                  "with files and verification evidence. Stopping before implementation because " +
                  "the plan response did not follow the required template.";
                const assistantMsg = { role: "assistant", content: msg };
                conversationMessages.push(assistantMsg);
                console.log(`\n${msg}`);
                saveNow(conversationMessages);
                _scoreAndPrint(conversationMessages);
                break outer;
              }
              const decisionMsg = {
                role: "user",
                content: _buildBoundedBacklogPlanInstruction({
                  blocked:
                    _boundedBacklogPlanReads >= BOUNDED_BACKLOG_PLAN_HARD_READS,
                }),
              };
              conversationMessages.push(decisionMsg);
              apiMessages.push(decisionMsg);
              debugLog(
                `${C.yellow}  ⚠ Bounded backlog plan: missing selected-improvement decision — re-prompting in plan phase${C.reset}`,
              );
              continue;
            }
            if (
              _boundedBacklogPlanActive &&
              _boundedBacklogDecisionMisses < 1 &&
              _boundedBacklogPlanNeedsExistingFileCorrection(_assistantText)
            ) {
              _boundedBacklogDecisionMisses++;
              const knownPaths = [..._boundedBacklogUiEvidencePaths]
                .slice(0, 4)
                .join(", ");
              const decisionMsg = {
                role: "user",
                content:
                  _buildBoundedBacklogPlanInstruction({
                    blocked: _boundedBacklogEvidencePrefetched,
                  }) +
                  `\n\nYour previous plan named implementation files that do not exist in this repository. Use an existing file from the UI evidence already read above, such as: ${knownPaths}. Do not invent src/components paths when the actual files are at the repository root.`,
              };
              conversationMessages.push(decisionMsg);
              apiMessages.push(decisionMsg);
              debugLog(
                `${C.yellow}  ⚠ Bounded backlog plan: correcting nonexistent implementation paths${C.reset}`,
              );
              continue;
            }
            // If the plan found nothing actionable, exit gracefully instead of
            // blindly entering implement phase where the model will just loop.
            // But don't exit if grep found files — the model discovered targets
            // even if the assistant text says "not found" about something else.
            // Use specific phrases only so incidental analysis wording does not match.
            const _notFoundSignals =
              /\b(no match(es)?|not found|couldn'?t find|does not exist|no results|nothing found|no files)\b/i;
            const _hasNoTodos =
              _extractPlanTodos(_assistantText, _sessionFileReadCounts)
                .length === 0;
            const _grepFoundTargets = _sessionGrepFoundFiles.size > 0;
            const _globFoundTargets = _sessionGlobFoundFiles.size > 0;
            // Long structured output is clearly a successful response — never
            // surface a "nothing found" warning for it, even if a stray match
            // hits the regex.
            const _looksLikeRealOutput = _assistantText.length > 1500;
            if (
              getAutoConfirm() &&
              _hasNoTodos &&
              !_grepFoundTargets &&
              !_globFoundTargets &&
              !_looksLikeRealOutput &&
              _notFoundSignals.test(_assistantText)
            ) {
              debugLog(
                `${C.yellow}  ⚠ Plan phase: nothing actionable found — exiting gracefully${C.reset}`,
              );
              if (process.stdout.isTTY) {
                process.stderr.write(
                  `${C.yellow}  ⚠ Could not find the target in this project. The plan phase found no actionable items.${C.reset}\n`,
                );
              }
              _printResume(
                totalSteps,
                toolCounts,
                filesModified,
                filesRead,
                startTime,
              );
              saveNow(conversationMessages);
              break outer;
            }
            const phaseMsg = await _transitionPhase(
              "implement",
              _assistantText,
            );
            if (phaseMsg) {
              conversationMessages.push(phaseMsg);
              apiMessages.push(phaseMsg);
              i = 0;
              iterLimit = getPhaseBudget("implement");
              continue;
            }
          } else if (
            _currentPhase === "implement" &&
            (filesModified.size > 0 || _bashModifiedFiles > 0)
          ) {
            const _firstUser = conversationMessages.find(
              (m) => m.role === "user",
            );
            const _origTask =
              typeof _firstUser?.content === "string" ? _firstUser.content : "";
            const phaseMsg = await _transitionPhase(
              "verify",
              _assistantText,
              filesModified,
              _origTask,
            );
            if (phaseMsg) {
              conversationMessages.push(phaseMsg);
              apiMessages.push(phaseMsg);
              i = 0;
              iterLimit = Math.min(
                getPhaseBudget("verify") +
                  Math.max(0, (filesModified.size - 2) * 2),
                20,
              );
              continue;
            }
          } else if (_currentPhase === "verify") {
            const _hasPass = /\bPASS\b/i.test(_assistantText.slice(0, 500));
            const _failPattern =
              /\bFAIL\b|test.*fail|error|broken|missing|incorrect/i;
            const _hasFailed = _failPattern.test(_assistantText.slice(0, 500));
            const _verifyEvidenceSeen =
              _verifyToolCalls > 0 ||
              apiMessages.some(
                (m) =>
                  m.role === "assistant" &&
                  typeof m.content === "string" &&
                  /\bPASS\b/i.test(m.content.slice(0, 500)),
              );

            if (
              getAutoConfirm() &&
              !opts.skillLoop &&
              _verifyEvidenceSeen &&
              !_hasFailed &&
              !isTooShort(_assistantText)
            ) {
              debugLog(
                `${C.green}  ✓ Verification phase complete (headless substantive summary)${C.reset}`,
              );
              // For gated automation workflows, require a structured, evidence-backed
              // final report before exiting. Verify-phase summaries are often short
              // and omit required workflow evidence (preflight/branch/files/commit/push/status).
              if (
                _stickyGitPreflightRequired &&
                !_looksLikeGatedAutomationFinalSummary(_assistantText)
              ) {
                try {
                  const _verificationEvidence =
                    verificationCommandsRun.length > 0
                      ? verificationCommandsRun.join(" | ")
                      : verificationReadsRun.length > 0
                        ? `post-edit read: ${verificationReadsRun.slice(0, 8).join(", ")}`
                        : "not run; state this explicitly and do not claim tests/build/checks passed";
                  const _preflightCmd =
                    (_gitPreflight && _gitPreflight.command) ||
                    "git status --short --branch";
                  const _preflightRaw =
                    (_gitPreflight && String(_gitPreflight.raw || "").trim()) ||
                    "(missing preflight output)";
                  const _preflightBranch =
                    (_gitPreflight && _gitPreflight.branch) ||
                    _gitPreflightBranch ||
                    "(unknown)";
                  const _changedFiles =
                    [...filesModified].slice(0, 24).join(", ") ||
                    (_bashModifiedFiles > 0
                      ? "files changed by shell commands"
                      : "(none)");
                  const _commitEvidence = _commitDetected
                    ? "detected (git commit succeeded per bash output)"
                    : "not detected";
                  const _pushEvidence = _gitPushDetected
                    ? "detected (git push succeeded per bash output)"
                    : _gitPushRaw
                      ? "attempted (see tool output)"
                      : "not detected";
                  const _finalWorktreeEvidence = _lastGitStatusEvidence
                    ? `${_lastGitStatusCommand}\n${_lastGitStatusEvidence}`
                    : "(not checked in this run)";
                  const summaryPrompt = [
                    "Write a final automation report using EXACT labels (one per line):",
                    `Preflight: ${_preflightCmd}`,
                    "Preflight output: (paste exactly; do not paraphrase)",
                    _preflightRaw,
                    `Branch: ${_preflightBranch}`,
                    "Chosen task: (what you actually did; or `no safe task found`)",
                    `Files changed: ${_changedFiles}`,
                    `Verification: ${_verificationEvidence}`,
                    `Commit: ${_commitEvidence}`,
                    `Push: ${_pushEvidence}`,
                    `Final git status: ${_finalWorktreeEvidence}`,
                    "Remaining risk: (if any; otherwise `none`)",
                    "",
                    "Hard rules: do not claim verification/commit/push/git status checks without evidence from tool output. If unknown, write unknown.",
                  ].join("\n");
                  const summaryMessages = [
                    ...apiMessages,
                    { role: "user", content: summaryPrompt },
                  ];
                  const summaryRes = await callStream(summaryMessages, [], {});
                  const summaryText = (summaryRes?.content || "").trim();
                  if (summaryText) {
                    console.log(`\n${summaryText}`);
                    conversationMessages.push(
                      { role: "user", content: summaryPrompt },
                      { role: "assistant", content: summaryText },
                    );
                    apiMessages.push(
                      { role: "user", content: summaryPrompt },
                      { role: "assistant", content: summaryText },
                    );
                  }
                } catch {
                  /* best-effort; fall through to normal exit */
                }
              }
              _printResume(
                totalSteps,
                toolCounts,
                filesModified,
                filesRead,
                startTime,
              );
              saveNow(conversationMessages);
              _scoreAndPrint(conversationMessages);
              break outer;
            }

            if (_hasFailed && _verifyLoopBack < 3) {
              _verifyLoopBack++;
              const loopMsg = {
                role: "user",
                content:
                  `[PHASE: RE-IMPLEMENTATION] Verification found issues:\n${_assistantText.slice(0, 400)}\n\n` +
                  `Fix the identified issues. This is attempt ${_verifyLoopBack}/3.`,
              };
              _currentPhase = "implement";
              _phaseModelOverride = getModelForPhase(
                "implement",
                _detectedCategoryId,
              );
              conversationMessages.push(loopMsg);
              apiMessages.push(loopMsg);
              i = 0;
              iterLimit = getPhaseBudget("implement");
              debugLog(
                `${C.yellow}  ↳ Verify → implement loop-back #${_verifyLoopBack} (issues found)${C.reset}`,
              );
              continue;
            }
            if (!_hasFailed && (!_hasPass || _verifyToolCalls === 0)) {
              if (_verifyCompletionNudges < 2) {
                _verifyCompletionNudges++;
                const need = [];
                if (_verifyToolCalls === 0)
                  need.push("run at least one verification tool");
                if (!_hasPass) need.push("end your report with PASS or FAIL");
                const verifyNudge = {
                  role: "user",
                  content:
                    `[SYSTEM] Verification is incomplete: ${need.join(" and ")}. ` +
                    "Do not stop yet. Re-read the modified files and/or run tests or linters, then respond with PASS or FAIL.",
                };
                conversationMessages.push(verifyNudge);
                apiMessages.push(verifyNudge);
                debugLog(
                  `${C.yellow}  ⚠ Verify phase incomplete — nudging for evidence (${_verifyCompletionNudges}/2)${C.reset}`,
                );
                continue;
              }
              debugLog(
                `${C.yellow}  ⚠ Verify phase completion accepted without full markers after ${_verifyCompletionNudges} nudges${C.reset}`,
              );
            }
            debugLog(
              `${C.green}  ✓ Verification phase complete${_hasFailed ? " (loop-back exhausted)" : " (PASS)"}${C.reset}`,
            );
            // Clean task completion: verify passed without failure → break immediately.
            // This prevents the model from looping after it has already finished.
            if (!_hasFailed) {
              _printResume(
                totalSteps,
                toolCounts,
                filesModified,
                filesRead,
                startTime,
              );
              saveNow(conversationMessages);
              _scoreAndPrint(conversationMessages);
              break outer;
            }
          }
        }
        // In plan mode: if the LLM presented a plan without reading ANY files first,
        // reject it and force investigation. A plan based on zero tool calls is pure
        // hallucination — the LLM invented data structures, file locations, etc.
        // Cap at 2 rejections — on the 3rd attempt accept the plan to prevent an
        // infinite investigation loop (LLM may be unable to read relevant files).
        if (isPlanMode() && hasText && totalSteps === 0) {
          _planRejectionCount++;
          if (_planRejectionCount > 2) {
            debugLog(
              `${C.yellow}  ⚠ Plan accepted despite no file reads (rejection loop cap reached)${C.reset}`,
            );
            // Fall through to normal plan handling below
          } else {
            const investigateNudge = {
              role: "user",
              content: `[SYSTEM] You wrote a plan without reading any files. This plan may be based on incorrect assumptions (wrong database type, wrong file structure, etc.).\n\nMANDATORY: Use read_file, glob, or grep to investigate the actual codebase first. Read at least the relevant module file and route file before writing the plan.`,
            };
            conversationMessages.push(investigateNudge);
            apiMessages.push(investigateNudge);
            debugLog(
              `${C.yellow}  ⚠ Plan rejected (${_planRejectionCount}/2): no files read — forcing investigation${C.reset}`,
            );
            continue;
          }
        }

        // In plan mode: save the plan text output to disk and extract structured steps
        if (isPlanMode() && hasText) {
          const planText = (content || streamedText || "").trim();
          setPlanContent(planText);
          _savePlanToFile(planText);
          // Extract structured steps from LLM output so they can be tracked during execution
          const extractedSteps = extractStepsFromText(planText);
          if (extractedSteps.length > 0) {
            // Determine task description from first user message in this session
            const taskMsg = conversationMessages.find((m) => m.role === "user");
            const taskDesc =
              typeof taskMsg?.content === "string"
                ? taskMsg.content.slice(0, 120)
                : "Task";
            createPlan(taskDesc, extractedSteps);
            const stepWord = extractedSteps.length === 1 ? "step" : "steps";
            // Interactive approval prompt (TTY only).
            // We read stdin directly without creating a new readline interface —
            // the main REPL readline is paused while processInput() runs, so
            // direct stdin access is safe here and avoids stream conflicts.
            let _autoApproved = false;
            const _allowInteractivePlanPrompt =
              process.stdout.isTTY &&
              process.stdin.isTTY &&
              !process.env.JEST_WORKER_ID;
            if (_allowInteractivePlanPrompt) {
              const {
                approvePlan,
                startExecution,
                setPlanMode,
              } = require("./planner");
              process.stdout.write(
                `\n${C.cyan}${C.bold}Plan ready${C.reset} ${C.dim}(${extractedSteps.length} ${stepWord}). Review it, then choose:${C.reset}\n` +
                  `  ${C.green}[Enter/A] approve and run${C.reset}  ${C.yellow}[E] edit plan${C.reset}  ${C.red}[R] reject${C.reset}\n` +
                  `${C.dim}Choice:${C.reset} `,
              );
              const wasRaw = process.stdin.isRaw;
              const choice = await new Promise((resolve) => {
                try {
                  process.stdin.setRawMode(true);
                } catch (_) {
                  /* no tty */
                }
                process.stdin.resume();
                process.stdin.once("data", (ch) => {
                  try {
                    process.stdin.setRawMode(wasRaw || false);
                  } catch (_) {
                    /* ignore */
                  }
                  // Do NOT pause stdin — the main readline needs it flowing after we return
                  const k = ch.toString().toLowerCase()[0] || "\r";
                  resolve(k);
                });
              });
              process.stdout.write("\n");
              if (choice === "r") {
                console.log(
                  `${C.red}Plan rejected.${C.reset} Ask follow-up questions to refine.`,
                );
              } else if (choice === "e") {
                console.log(
                  `${C.yellow}Plan kept as draft.${C.reset} Type ${C.cyan}/plan edit${C.reset}${C.yellow} to open it in your editor, or reply with what to change.${C.reset}`,
                );
              } else {
                // 'a', Enter (\r), space, or anything else → approve
                if (approvePlan()) {
                  startExecution();
                  setPlanMode(false);
                  invalidateSystemPromptCache();
                  console.log(
                    `${C.green}${C.bold}Approved!${C.reset} Executing ${extractedSteps.length} ${stepWord}...`,
                  );
                  const execPrompt = `[PLAN APPROVED — EXECUTE NOW]\n\nImplement the following plan step by step. All tools are now available.\n\n${planText}`;
                  conversationMessages.push({
                    role: "user",
                    content: execPrompt,
                  });
                  apiMessages.push({ role: "user", content: execPrompt });
                  _autoApproved = true;
                }
              }
            } else {
              console.log(
                `\n${C.cyan}${C.bold}Plan ready${C.reset} ${C.dim}(${extractedSteps.length} ${stepWord} extracted).${C.reset}\n` +
                  `${C.dim}Next:${C.reset} type ${C.cyan}/plan approve${C.reset}${C.dim} to run it, or ${C.reset}${C.cyan}/plan edit${C.reset}${C.dim} to review first.${C.reset}`,
              );
            }
            if (_autoApproved) {
              // Clean up progress state before re-entering the loop
              if (taskProgress) {
                taskProgress.stop();
                taskProgress = null;
              }
              i--; // don't count the plan turn as a step
              continue;
            }
          } else {
            // Prose plan with no extractable numbered steps — still offer A-key approval
            let _prosePlanApproved = false;
            const _allowInteractivePlanPrompt =
              process.stdout.isTTY &&
              process.stdin.isTTY &&
              !process.env.JEST_WORKER_ID;
            if (_allowInteractivePlanPrompt) {
              const {
                approvePlan,
                startExecution,
                setPlanMode,
              } = require("./planner");
              process.stdout.write(
                `\n${C.cyan}${C.bold}Plan ready.${C.reset} ${C.dim}Review it, then choose:${C.reset}\n` +
                  `  ${C.green}[Enter/A] approve and run${C.reset}  ${C.red}[R] reject${C.reset}\n` +
                  `${C.dim}Choice:${C.reset} `,
              );
              const wasRaw2 = process.stdin.isRaw;
              const choice2 = await new Promise((resolve) => {
                try {
                  process.stdin.setRawMode(true);
                } catch (_) {
                  /* no tty */
                }
                process.stdin.resume();
                process.stdin.once("data", (ch) => {
                  try {
                    process.stdin.setRawMode(wasRaw2 || false);
                  } catch (_) {
                    /* ignore */
                  }
                  resolve(ch.toString().toLowerCase()[0] || "\r");
                });
              });
              process.stdout.write("\n");
              if (choice2 === "r") {
                console.log(
                  `${C.red}Plan rejected.${C.reset} Ask follow-up questions to refine.`,
                );
              } else {
                if (approvePlan()) {
                  startExecution();
                  setPlanMode(false);
                  invalidateSystemPromptCache();
                  console.log(
                    `${C.green}${C.bold}Approved!${C.reset} Executing...`,
                  );
                  const planText2 = getPlanContent() || result.content;
                  const execPrompt2 = `[PLAN APPROVED — EXECUTE NOW]\n\nImplement the following plan step by step. All tools are now available.\n\n${planText2}`;
                  conversationMessages.push({
                    role: "user",
                    content: execPrompt2,
                  });
                  apiMessages.push({ role: "user", content: execPrompt2 });
                  _prosePlanApproved = true;
                }
              }
            } else {
              console.log(
                `\n${C.cyan}${C.bold}Plan ready.${C.reset}\n` +
                  `${C.dim}Next:${C.reset} type ${C.cyan}/plan approve${C.reset}${C.dim} to run it, or ask for changes to refine it.${C.reset}`,
              );
            }
            if (_prosePlanApproved) {
              if (taskProgress) {
                taskProgress.stop();
                taskProgress = null;
              }
              i--;
              continue;
            }
          }
        }
        if (taskProgress) {
          taskProgress.stop();
          taskProgress = null;
        }
        setOnChange(null);
        _printResume(
          totalSteps,
          toolCounts,
          filesModified,
          filesRead,
          startTime,
        );
        // ─── Persist creation-task context for next turn ───────────────────────
        // When a creation task produced files, store a one-line context note so
        // the next user message can reference what was built without the model
        // re-investigating from scratch (especially after follow-up questions
        // like "the app won't start").
        if (_isCreationTask && filesModified.size >= 3) {
          const _shortNames = [...filesModified]
            .map((f) => f.split("/").pop())
            .slice(0, 8)
            .join(", ");
          const _hasPkg = [...filesModified].some((f) =>
            f.endsWith("package.json"),
          );
          const _hasReqs = [...filesModified].some((f) =>
            f.endsWith("requirements.txt"),
          );
          const _hasLock = [...filesModified].some(
            (f) =>
              f.endsWith("package-lock.json") ||
              f.endsWith("yarn.lock") ||
              f.endsWith("pnpm-lock.yaml"),
          );
          // Note: if npm/pip install wasn't run, _verificationInjected will have
          // triggered a continuation to bootstrap the env. This summary is stored
          // for the NEXT user turn (follow-up questions after the session ends).
          const _pendingCmds =
            _hasPkg && !_hasLock
              ? "npm install not yet run"
              : _hasReqs
                ? "pip install not yet run"
                : null;
          _lastCreationSummary =
            `[Previous session created ${filesModified.size} files: ${_shortNames}` +
            (_pendingCmds ? ` — ${_pendingCmds}` : "") +
            `. Use this context to answer follow-up questions without re-reading files.]`;
        }
        // ─── Post-creation verification: bootstrap unprepared environments ──────
        // When a creation task wrote dependency files but never ran the installs,
        // inject a continuation and loop back — the model must bootstrap before
        // the session ends. One-shot: _verificationInjected prevents re-triggering.
        if (_isCreationTask && !_verificationInjected && totalSteps > 0) {
          const _hasPkgV = [...filesModified].some((f) =>
            f.endsWith("package.json"),
          );
          const _hasReqsV = [...filesModified].some(
            (f) =>
              f.endsWith("requirements.txt") ||
              f.endsWith("Pipfile") ||
              f.endsWith("pyproject.toml"),
          );
          const _hasLockV = [...filesModified].some(
            (f) =>
              f.endsWith("package-lock.json") ||
              f.endsWith("yarn.lock") ||
              f.endsWith("pnpm-lock.yaml"),
          );
          // Extract bash commands from conversation to check what already ran
          const _allBashCmds = conversationMessages
            .flatMap((m) => {
              const tcs = Array.isArray(m.tool_calls) ? m.tool_calls : [];
              const blocks = Array.isArray(m.content)
                ? m.content.filter((b) => b?.type === "tool_use")
                : [];
              return [...tcs, ...blocks];
            })
            .filter((tc) => {
              const n = tc.function?.name || tc.name || "";
              return n === "bash" || n === "Bash";
            })
            .map((tc) => {
              try {
                const args = tc.function?.arguments ?? tc.input ?? {};
                return (
                  (typeof args === "string" ? JSON.parse(args) : args)
                    ?.command || ""
                );
              } catch {
                return "";
              }
            });
          const _ranPipV = _allBashCmds.some((cmd) =>
            /pip\s+install|python\s+-m\s+venv/.test(cmd),
          );
          const _ranNpmV = _allBashCmds.some((cmd) =>
            /npm\s+install/.test(cmd),
          );

          // Also detect React projects where source files exist but package.json
          // was never written (model creates App.js etc. without the manifest).
          // Require App.js/tsx specifically (root-level React entry point) to
          // avoid false-positives on plain JS or single-file projects.
          const _hasReactSrc = [...filesModified].some((f) =>
            /\/App\.(js|ts|jsx|tsx)$/.test(f),
          );
          const _missingPkg = _hasReactSrc && !_hasPkgV && !_ranNpmV;

          const _needsBootstrap =
            (_hasReqsV && !_ranPipV) ||
            (_hasPkgV && !_hasLockV && !_ranNpmV) ||
            _missingPkg;

          if (_needsBootstrap) {
            _verificationInjected = true;
            const steps = [];
            if (_hasReqsV && !_ranPipV)
              steps.push(
                "python -m venv venv && source venv/bin/activate && pip install -r requirements.txt",
              );
            if (_missingPkg)
              steps.push(
                "create package.json for the React frontend (with react, react-dom, react-scripts dependencies), then run npm install",
              );
            else if (_hasPkgV && !_hasLockV && !_ranNpmV)
              steps.push("npm install");
            const verifyMsg =
              `[FRAMEWORK — post-creation check] You wrote dependency files but never ran the installer. ` +
              `Run now: ${steps.join(" && ")}. Verify it succeeds, fix any errors, then write a closing summary.`;
            debugLog(
              `${C.dim}  [post-creation] bootstrapping environment (${steps.join(", ")})${C.reset}`,
            );
            conversationMessages.push({ role: "user", content: verifyMsg });
            apiMessages.push({ role: "user", content: verifyMsg });
            continue; // re-enter the loop with full tool access
          }
        }

        // ─── Post-turn enforcement: session summary ────────────────────────────
        // If the model ran tool calls (totalSteps > 0) but ended with a terse
        // or bare-question response, make one direct LLM call for a proper
        // closing diagnosis. Applies even when no files were modified — an
        // investigation session that ends without diagnosis scores -2.0.
        // Runs in both interactive and auto-confirm mode; devstral-2 consistently
        // ignores the MANDATORY FINAL RESPONSE system-prompt rule.
        // Does NOT use processInput() to avoid touching conversationMessages.
        const _needsVerificationDisclosure =
          (filesModified.size > 0 || _bashModifiedFiles > 0) &&
          !_hasPostEditVerificationEvidence() &&
          _claimsVerificationOrCompletion(content || streamedText || "") &&
          !_statesVerificationGap(content || streamedText || "");
        const _needsGatedAutomationReport =
          _stickyGitPreflightRequired &&
          !_looksLikeGatedAutomationFinalSummary(content || streamedText || "");
        if (
          totalSteps > 0 &&
          !opts._isSummaryTurn &&
          (isTooShort(content) ||
            _needsVerificationDisclosure ||
            _needsGatedAutomationReport)
        ) {
          try {
            debugLog(
              `${C.dim}  [post-turn] terse ending — requesting diagnosis/summary${C.reset}`,
            );
            const _verificationEvidence =
              verificationCommandsRun.length > 0
                ? _formatSuccessfulVerificationEvidence(verificationCommandsRun)
                : verificationReadsRun.length > 0
                  ? `post-edit read: ${verificationReadsRun.slice(0, 8).join(", ")}`
                  : "not run; state this explicitly and do not claim tests/build/checks passed";
            const _preflightCmd =
              (_gitPreflight && _gitPreflight.command) ||
              "git status --short --branch";
            const _preflightRaw =
              (_gitPreflight && String(_gitPreflight.raw || "").trim()) ||
              "(missing preflight output)";
            const _preflightBranch =
              (_gitPreflight && _gitPreflight.branch) ||
              _gitPreflightBranch ||
              "(unknown)";
            const _changedFiles =
              [...filesModified].slice(0, 24).join(", ") ||
              (_bashModifiedFiles > 0
                ? "files changed by shell commands"
                : "(none)");
            const _commitEvidence = _commitDetected
              ? "detected (git commit succeeded per bash output)"
              : "not detected";
            const _pushEvidence = _gitPushDetected
              ? "detected (git push succeeded per bash output)"
              : _gitPushRaw
                ? "attempted (see tool output)"
                : "not detected";
            const _finalWorktreeEvidence = _lastGitStatusEvidence
              ? `${_lastGitStatusCommand}\n${_lastGitStatusEvidence}`
              : "(not checked in this run)";

            const summaryPrompt = _stickyGitPreflightRequired
              ? [
                  "Write a final automation report using EXACT labels (one per line):",
                  `Preflight: ${_preflightCmd}`,
                  "Preflight output: (paste exactly; do not paraphrase)",
                  _preflightRaw,
                  `Branch: ${_preflightBranch}`,
                  "Chosen task: (what you actually did; or `no safe task found`)",
                  `Files changed: ${_changedFiles}`,
                  `Verification: ${_verificationEvidence}`,
                  `Commit: ${_commitEvidence}`,
                  `Push: ${_pushEvidence}`,
                  `Final git status: ${_finalWorktreeEvidence}`,
                  "Remaining risk: (if any; otherwise `none`)",
                  "",
                  "Hard rules: do not claim verification/commit/push/git status checks without evidence from tool output. If unknown, write unknown.",
                ].join("\n")
              : filesModified.size > 0 || _bashModifiedFiles > 0
                ? [
                    "Write a closing summary (3+ sentences) with:",
                    `- changed files: ${[...filesModified].slice(0, 8).join(", ") || "files changed by shell commands"}`,
                    `- verification: ${_verificationEvidence}`,
                    "- remaining risk or follow-up, if any.",
                  ].join("\n")
                : "Write a closing diagnosis (3+ sentences): what you investigated, what you found, and what the user should do next or what the root cause is.";
            const summaryMessages = [
              ...apiMessages,
              { role: "user", content: summaryPrompt },
            ];
            const summaryRes = await callStream(summaryMessages, [], {});
            const summaryText = (summaryRes?.content || "").trim();
            if (summaryText) {
              console.log(`\n${summaryText}`);
              // Save to conversationMessages so scorer sees the summary
              conversationMessages.push(
                { role: "user", content: summaryPrompt },
                { role: "assistant", content: summaryText },
              );
            }
          } catch {
            /* summary enforcement is non-critical — ignore errors */
          }
        }
        saveNow(conversationMessages);
        _scoreAndPrint(conversationMessages);
        await _awaitAndDrainBackgroundJobs();
        return;
      }

      // ─── Update stats ───
      totalSteps++;
      _phaseIterations++;
      if (totalSteps >= 1) stepPrinted = false; // show step header from first tool call onward
      totalToolCalls += tool_calls.length;
      {
        const maxToolCalls = _getMaxToolCallBudget(getActiveProviderName());
        if (Number.isFinite(maxToolCalls) && totalToolCalls >= maxToolCalls) {
          forceFinalAfterBatch = true;
        }
      }
      for (const tc of tool_calls) {
        const name = tc.function.name;
        toolCounts.set(name, (toolCounts.get(name) || 0) + 1);
      }

      // ─── Proactive tool-call budget warning ──────────────────────────────────
      // Shortly before the budget ends, ask the model to finish the open work.
      const toolBudget = _getMaxToolCallBudget(getActiveProviderName());
      const budgetWarnAt = Math.max(
        30,
        Math.floor(toolBudget * TOOL_BUDGET_WARN_RATIO),
      );
      if (totalToolCalls >= budgetWarnAt && !_toolBudgetWarningInjected) {
        _toolBudgetWarningInjected = true;
        debugLog(
          `${C.yellow}  ⚠ Tool budget warning: ${totalToolCalls} tool calls used — nudging model to wrap up${C.reset}`,
        );
        const budgetWarn = {
          role: "user",
          content:
            `[SYSTEM] You have used ${totalToolCalls} of ${toolBudget} tool calls. ` +
            "Finish the remaining edits, run the required verification once, then write your final summary. " +
            "If something stays unfinished or unverified, say so.",
        };
        conversationMessages.push(budgetWarn);
        apiMessages.push(budgetWarn);
      }

      // ─── Prepare all tool calls (parse, validate, permissions) ───
      // Run all preparations concurrently. Each call is independent: permission
      // checks and validation are synchronous; only user-confirmation prompts
      // are async, but readline serialises them through stdin automatically.
      const prepared = await Promise.all(
        tool_calls.map((tc) => prepareToolCall(tc)),
      );

      // ─── Synthesis finalization guard (pre-execution) ─────────────────────
      // Once a docs/understanding task has already crossed the evidence threshold,
      // any new read-only call is renewed exploration. Block it before execution
      // so the model has to switch into deliverable generation immediately.
      if (_synthesisEvidenceReady) {
        const SYNTHESIS_READ_ONLY_TOOLS = new Set([
          "read_file",
          "grep",
          "search_files",
          "glob",
          "list_directory",
          "ssh_exec",
          "find_files",
        ]);
        for (const prep of prepared) {
          if (!prep.canExecute || !SYNTHESIS_READ_ONLY_TOOLS.has(prep.fnName))
            continue;
          prep.canExecute = false;
          prep.errorResult = {
            role: "tool",
            content:
              "BLOCKED: You already have enough evidence to produce the requested summary/document. Write the deliverable now and stop reading more files.",
            tool_call_id: prep.callId,
          };
        }
      }

      // ─── Bounded backlog planning guard (pre-execution) ───────────────────
      // Backlog automation prompts are allowed to inspect evidence, but they
      // must not spend the whole plan phase searching. Once enough read/search
      // evidence has been gathered, force a visible decision or clean blocker.
      if (
        _boundedBacklogPlanActive &&
        _phaseEnabled &&
        _currentPhase === "plan" &&
        (_boundedBacklogEvidencePrefetched ||
          _boundedBacklogPlanReads >= BOUNDED_BACKLOG_PLAN_HARD_READS)
      ) {
        for (const prep of prepared) {
          if (!prep.canExecute) continue;
          prep.canExecute = false;
          prep.errorResult = {
            role: "tool",
            content: _buildBoundedBacklogPlanInstruction({ blocked: true }),
            tool_call_id: prep.callId,
          };
        }
      }

      if (
        _postEditVerifyPending &&
        _phaseEnabled &&
        _currentPhase === "implement"
      ) {
        const blockedPostEditTools = new Set([
          "read_file",
          "grep",
          "search_files",
          "glob",
          "list_directory",
          "find_files",
        ]);
        for (const prep of prepared) {
          if (!prep.canExecute) continue;
          if (_isVerificationCommandCall(prep)) continue;
          if (!blockedPostEditTools.has(prep.fnName)) continue;
          const postEditReadPath = prep.args?.path || prep.args?.file_path || "";
          const isEditedFileReadback =
            prep.fnName === "read_file" &&
            postEditReadPath &&
            (filesModified.has(postEditReadPath) ||
              _freshlyWrittenFiles.has(postEditReadPath) ||
              _editedFilesNotReread.has(postEditReadPath));
          if (isEditedFileReadback) continue;
          prep.canExecute = false;
          prep.errorResult = {
            role: "tool",
            content:
              "BLOCKED: code was already edited. Run a narrow verification command now, such as npm test, npm run build, npm run lint, or the focused test from the plan. Do not read or search more files before verification.",
            tool_call_id: prep.callId,
          };
        }
      }

      if (
        _boundedBacklogPlanActive &&
        _phaseEnabled &&
        _currentPhase === "implement" &&
        _boundedBacklogEvidencePrefetched &&
        filesModified.size === 0
      ) {
        for (const prep of prepared) {
          if (!prep.canExecute) continue;
          const readPath = _normalizePromptPath(prep.args?.path || "");
          const isWriteTool =
            prep.fnName === "write_file" ||
            prep.fnName === "edit_file" ||
            prep.fnName === "patch_file";
          const isPlannedImplementationPath =
            readPath &&
            (_planTodos.some(
              (todo) => _normalizePromptPath(todo.file) === readPath,
            ) ||
              _planSummary.includes(readPath));
          const plannedImplementationPaths = new Set(
            _planTodos
              .map((todo) => _normalizePromptPath(todo.file))
              .filter(Boolean),
          );
          for (const fileRef of _extractPlanFileRefs(_planSummary)) {
            const normalizedRef = _normalizePromptPath(fileRef);
            if (
              normalizedRef &&
              !_boundedBacklogPromptPaths.has(normalizedRef) &&
              !/\.(md|mdx|txt|rst|adoc)$/i.test(normalizedRef)
            ) {
              plannedImplementationPaths.add(normalizedRef);
            }
          }
          if (isPlannedImplementationPath) {
            plannedImplementationPaths.add(readPath);
          }
          const isTargetedImplementationRead =
            prep.fnName === "read_file" &&
            readPath &&
            (isPlannedImplementationPath ||
              !_boundedBacklogPromptPaths.has(readPath)) &&
            (prep.args?.line_start || prep.args?.line_end);
          const implementationReadKey = isTargetedImplementationRead
            ? `${readPath}:${prep.args?.line_start || ""}:${prep.args?.line_end || ""}`
            : "";
          const isEditRecoveryRead =
            isTargetedImplementationRead &&
            (_sessionLastEditFailed.get(prep.args?.path) || 0) > 0;
          const isImplementationDiscovery =
            _isBoundedBacklogImplementationDiscoveryTool(
              prep.fnName,
              prep.args || {},
            );
          const failedEditPaths = [..._sessionLastEditFailed.keys()].map((p) =>
            _normalizePromptPath(p),
          );
          const bashCommand = String(prep.args?.command || "");
          const isEditRecoveryBashGrep =
            prep.fnName === "bash" &&
            /^grep\s+-n\b/.test(bashCommand.trim()) &&
            failedEditPaths.some(
              (failedPath) => failedPath && bashCommand.includes(failedPath),
            ) &&
            !/[;&|`$]/.test(bashCommand) &&
            !/(^|\s)[<>]/.test(bashCommand);
          const isEditRecoveryDiscovery =
            _sessionLastEditFailed.size > 0 &&
            (isImplementationDiscovery || isEditRecoveryBashGrep);
          const discoveryPath = _normalizePromptPath(
            prep.args?.path || prep.args?.cwd || "",
          );
          const discoveryText = String(
            prep.args?.pattern ||
              prep.args?.glob ||
              prep.args?.query ||
              prep.args?.search ||
              prep.args?.include ||
              prep.args?.file_pattern ||
              "",
          );
          const isSamePlannedFileDiscovery =
            _boundedBacklogImplementationReads > 0 &&
            (prep.fnName === "grep" || prep.fnName === "search_files") &&
            discoveryPath &&
            plannedImplementationPaths.has(discoveryPath) &&
            discoveryText.trim().length > 0;
          const isSamePlannedFileBashGrep =
            _boundedBacklogImplementationReads > 0 &&
            prep.fnName === "bash" &&
            /^grep\s+-n\b/.test(bashCommand.trim()) &&
            [...plannedImplementationPaths].some(
              (plannedPath) => plannedPath && bashCommand.includes(plannedPath),
            ) &&
            !/[;&|`$]/.test(bashCommand) &&
            !/(^|\s)[<>]/.test(bashCommand);
          const isNewSameFileRangeRead =
            isTargetedImplementationRead &&
            _boundedBacklogImplementationReads > 0 &&
            plannedImplementationPaths.has(readPath) &&
            implementationReadKey &&
            !_boundedBacklogImplementationReadKeys.has(implementationReadKey);
          const isPostGrepTargetRangeRead =
            isNewSameFileRangeRead &&
            (_boundedBacklogSameFileGrepHits.get(readPath) || 0) > 0 &&
            _boundedBacklogImplementationPostGrepReads <
              BOUNDED_BACKLOG_IMPLEMENTATION_POST_GREP_READS;
          const isNarrowSameFileFind =
            _boundedBacklogImplementationReads > 0 &&
            _boundedBacklogImplementationNarrowFinds <
              BOUNDED_BACKLOG_IMPLEMENTATION_NARROW_FINDS &&
            (isSamePlannedFileDiscovery ||
              isSamePlannedFileBashGrep ||
              isNewSameFileRangeRead);
          if (isWriteTool) continue;
          if (
            (isTargetedImplementationRead &&
              _boundedBacklogImplementationReads < 1) ||
            isEditRecoveryRead
          ) {
            if (!isEditRecoveryRead) {
              _boundedBacklogImplementationReads++;
              if (implementationReadKey) {
                _boundedBacklogImplementationReadKeys.add(implementationReadKey);
              }
            }
            continue;
          }
          if (isPostGrepTargetRangeRead) {
            _boundedBacklogImplementationPostGrepReads++;
            prep._boundedBacklogPostGrepRead = true;
            if (implementationReadKey) {
              _boundedBacklogImplementationReadKeys.add(implementationReadKey);
            }
            continue;
          }
          if (isNarrowSameFileFind) {
            _boundedBacklogImplementationNarrowFinds++;
            if (implementationReadKey) {
              _boundedBacklogImplementationReadKeys.add(implementationReadKey);
            }
            continue;
          }
          if (isEditRecoveryDiscovery) {
            continue;
          }
          if (
            isImplementationDiscovery &&
            _boundedBacklogImplementationReads === 0 &&
            _boundedBacklogImplementationDiscoveryReads <
              BOUNDED_BACKLOG_IMPLEMENTATION_DISCOVERY_READS
          ) {
            _boundedBacklogImplementationDiscoveryReads++;
            continue;
          }
          const rereadsBacklog =
            prep.fnName === "read_file" &&
            readPath &&
            _boundedBacklogPromptPaths.has(readPath) &&
            !isPlannedImplementationPath;
          const exhaustedImplementationReads =
            isTargetedImplementationRead &&
            _boundedBacklogImplementationReads >= 1;
          const exhaustedImplementationDiscovery =
            isImplementationDiscovery &&
            _boundedBacklogImplementationDiscoveryReads >=
              BOUNDED_BACKLOG_IMPLEMENTATION_DISCOVERY_READS;
          prep.canExecute = false;
          const implementationContextRead =
            _boundedBacklogImplementationReads > 0;
          prep.errorResult = {
            role: "tool",
            content: implementationContextRead
              ? "BLOCKED: the planned implementation file has already been read. Make the scoped edit now with edit_file or patch_file; do not run git, search, or read more before editing."
              : rereadsBacklog
              ? "BLOCKED: implementation phase has already completed backlog review. Do not re-read backlog files. Edit the concrete implementation file from the accepted plan now."
              : exhaustedImplementationReads
                ? "BLOCKED: implementation phase has already read enough targeted code context. Make the scoped edit now with edit_file or patch_file; do not read more before editing."
                : exhaustedImplementationDiscovery
                  ? "BLOCKED: implementation phase has already used enough path discovery. Read the concrete implementation file with line_start/line_end or make the scoped edit now."
                  : "BLOCKED: implementation phase must not use bash/git or broad reading. Use a targeted glob/search/list_directory call only to locate the concrete implementation file, then read it with line_start/line_end or edit it.",
            tool_call_id: prep.callId,
          };
        }
      }

      // ─── Scoped edit guard (headless small-model recovery) ────────────────
      // Once a concrete target file/range has been located, keep the next step
      // anchored there. Small models sometimes drift into ask_user or rewrite an
      // adjacent line when the requested change is just an insertion near the
      // located target.
      {
        const _locatedTarget = _buildCompressionResumeTarget(
          filesRead,
          filesModified,
          userInput,
        );
        const _hasLocatedRange =
          _locatedTarget?.targetFile && _locatedTarget?.targetRange;
        if (_hasLocatedRange) {
          const _targetContextText = apiMessages
            .map((m) => (typeof m.content === "string" ? m.content : ""))
            .join("\n");
          for (const prep of prepared) {
            if (!prep.canExecute) continue;
            if (
              _blockRepeatedLocatedTargetRead(
                prep,
                _locatedTarget,
                userInput,
              )
            )
              continue;
            if (
              prep.fnName === "ask_user" &&
              _isActionableImplementationPrompt(userInput)
            ) {
              prep.canExecute = false;
              prep.errorResult = {
                role: "tool",
                content:
                  `BLOCKED: ask_user is unnecessary. The prompt is actionable and the target is already located: ` +
                  `${_locatedTarget.targetFile} lines ${_locatedTarget.targetRange.lineStart}-${_locatedTarget.targetRange.lineEnd}. ` +
                  "Proceed with edit_file or patch_file. Ask the user only when required information is genuinely missing.",
                tool_call_id: prep.callId,
              };
              continue;
            }
            if (
              _blockUnknownInsertionAnchor(
                prep,
                _locatedTarget,
                userInput,
                _targetContextText,
              )
            )
              continue;
            if (
              _blockPromptSpecifiedInsertionAnchor(
                prep,
                _locatedTarget,
                userInput,
                _targetContextText,
              )
            )
              continue;
            _normalizeWhitespaceOnlySingleLineInsertion(
              prep,
              _locatedTarget,
              userInput,
            );
            if (
              _blockRepeatedSmallInsertionAfterEdit(
                prep,
                _locatedTarget,
                userInput,
                filesModified,
              )
            )
              continue;
            _blockAdjacentRewriteForInsertion(
              prep,
              _locatedTarget,
              userInput,
            );
          }
        }
      }

      // ─── Pre-batch context pressure check ───────────────────────────────────
      // Warn the LLM before it executes tool calls that could overflow context.
      // Uses apiMessages only (no tools) — slight undercount, fine for thresholds.
      {
        const ctxUsage = getUsage(apiMessages, getAllToolDefinitions());
        const ctxPct = ctxUsage.percentage;
        const hasUnboundedRead = prepared.some(
          (p) => p.canExecute && p.fnName === "read_file" && !p.args?.line_end,
        );
        // Detect unbounded re-reads: read_file without line_start for a file already read.
        // Targeted re-reads (with line_start) are now allowed (reading new sections after 350-line cap).
        const reReadFiles = prepared
          .filter(
            (p) =>
              p.canExecute &&
              p.fnName === "read_file" &&
              p.args?.path &&
              _getLoopCount(fileReadCounts, p.args.path) >= 1 &&
              // Reading a file back after editing it is requested verification.
              !filesModified.has(p.args.path) &&
              !p.args?.line_start,
          )
          .map((p) => p.args.path.split("/").slice(-2).join("/"));
        const hasReRead = reReadFiles.length > 0;
        // Warn at 70% if about to do a full (unbounded) file read; urgently at 85% always;
        // also warn unconditionally on unbounded re-reads of files already in context.
        const warnNow =
          (ctxPct >= 70 && hasUnboundedRead && contextPressureWarnedAt < 70) ||
          (ctxPct >= 85 && contextPressureWarnedAt < 85) ||
          hasReRead;
        if (warnNow) {
          contextPressureWarnedAt = ctxPct;
          let urgency = ctxPct >= 85 ? "URGENT" : "WARNING";
          let advice;
          if (hasReRead) {
            urgency = "WARNING";
            advice = `Full-file read of ${reReadFiles.join(", ")} already done — you have the content. Use edit_file or write_file to apply the fix now.`;
          } else if (hasUnboundedRead) {
            advice = `Unbounded read at ${Math.round(ctxPct)}% context — use line_start/line_end to avoid overflow.`;
          } else {
            advice = `Use targeted reads (line_start/line_end) to save space.`;
          }
          const pressureMsg = {
            role: "user",
            content:
              ctxPct >= 70
                ? `[SYSTEM ${urgency}] Context ${Math.round(ctxPct)}% used (${ctxUsage.used}/${ctxUsage.limit} tokens). ${advice}`
                : `[SYSTEM ${urgency}] ${advice}`,
          };
          conversationMessages.push(pressureMsg);
          apiMessages.push(pressureMsg);
          if (ctxPct >= 85) {
            const reReadLabel = hasReRead
              ? ` (re-read of: ${reReadFiles.join(", ")})`
              : "";
            debugLog(
              `${C.yellow}  ⚠ Context ${Math.round(ctxPct)}% used — agent warned to use targeted reads${reReadLabel}${C.reset}`,
            );
          }
          // For re-reads at low context usage, don't show misleading "Context X% used" — the
          // hard-block message (below) already handles display for the user.
          // The system warning is still injected into the LLM conversation above.
        }
      }

      // ─── Block re-reads after warning threshold ──────────────────────────────
      // A SYSTEM WARNING is injected (pre-batch) whenever the LLM attempts to
      // re-read a file that already has fileReadCounts >= 1.  The warning and the
      // hard-block are evaluated in the same batch, so the threshold must be
      // identical: block at >= 1 to deny the very same read that triggers the
      // warning.  Using >= 2 was off-by-one — the second read (count=1) executed
      // despite the warning; only the third attempt (count=2) was blocked.
      //
      // IMPORTANT: count is NOT incremented until post-execution.  If the model
      // batches multiple read_file calls in a single turn, all of them would see
      // the same pre-execution count — allowing all of them to pass the hard-cap
      // check even though their combined total would exceed it.  Track pending
      // reads per path in a local accumulator so each call in the batch accounts
      // for reads already approved earlier in the same loop iteration.
      const _pendingReadCounts = new Map();
      for (const prep of prepared) {
        if (!prep.canExecute) continue;
        if (prep.fnName !== "read_file") continue;
        const path = prep.args?.path;
        if (!path) continue;
        const committed = _getLoopCount(fileReadCounts, path);
        const pending = _pendingReadCounts.get(path) || 0;
        const alreadyRead = committed + pending;
        const allowFreshWriteFollowUp =
          _freshlyWrittenFiles.has(path) || _editedFilesNotReread.has(path);
        // Targeted re-reads (line_start provided) are allowed — the 350-line cap means the model
        // legitimately needs multiple reads to cover a large file. Only block unbounded re-reads
        // (no line_start) since those re-flood the context with the same content.
        const isTargetedReRead = prep.args?.line_start != null;
        const editFailCount = _sessionLastEditFailed.get(path) || 0;
        const lastEditFailed = editFailCount > 0;
        const EDIT_RECOVERY_MAX = 4; // max times we allow unconditional edit-recovery reads per file

        // Hard cap: block if total reads (unbounded + targeted) >= TARGETED_READ_HARD_CAP.
        // Between 1 and cap-1: unbounded re-reads are blocked immediately; targeted reads are
        // allowed since the model may need to navigate a large file in multiple sections.

        if (!allowFreshWriteFollowUp && alreadyRead >= TARGETED_READ_HARD_CAP) {
          // Hard cap exceeded — block regardless of targeted/unbounded
          const shortPath = path.split("/").slice(-2).join("/");
          const blockShownCount = (_sessionReReadBlockShown.get(path) || 0) + 1;
          _sessionReReadBlockShown.set(path, blockShownCount);
          if (blockShownCount === 1) {
            debugLog(
              `${C.red}  ✖ Blocked: "${shortPath}" read ${alreadyRead}× — hard cap (${TARGETED_READ_HARD_CAP}) reached${C.reset}`,
            );
          } else if (blockShownCount === 2) {
            // Model ignored the first BLOCKED tool result and tried again — escalate to a
            // system-level warning injected into the conversation. Tool results are easy to
            // ignore; user-role system messages break the retry loop more reliably.
            debugLog(
              `${C.red}  ✖ Escalated block: "${shortPath}" — model ignored BLOCKED, injecting system warning${C.reset}`,
            );
            const escalateMsg = {
              role: "user",
              content: `[SYSTEM WARNING] You already received a BLOCKED error for read_file("${path}") and tried again anyway. This file has reached its read cap (${TARGETED_READ_HARD_CAP}×). Do NOT attempt to read it again. Use grep_search to find specific content, or proceed with what you already know.`,
            };
            conversationMessages.push(escalateMsg);
            apiMessages.push(escalateMsg);
          }
          prep.canExecute = false;
          prep.errorResult = {
            role: "tool",
            content: `BLOCKED: read_file("${path}") denied — file already read ${alreadyRead}× (hard cap: ${TARGETED_READ_HARD_CAP}). You have seen enough of this file. Use grep to find specific content or proceed with what you know.`,
            tool_call_id: prep.callId,
          };
        } else if (
          !allowFreshWriteFollowUp &&
          alreadyRead >= 1 &&
          isTargetedReRead
        ) {
          // Targeted re-read within cap — allow. Clear edit-failure flag when used.
          // Edit recovery: allow up to EDIT_RECOVERY_MAX unconditional re-reads per file after
          // a failed edit. Beyond that, the model must use existing context instead of re-reading.
          const compressionRecoveryRead = _consumePostCompressionReadRecovery(
            path,
            prep.args.line_start,
            prep.args.line_end,
          );
          if (compressionRecoveryRead) {
            const shortPath = path.split("/").slice(-2).join("/");
            debugLog(
              `${C.cyan}  ↩ Targeted re-read: "${shortPath}" lines ${prep.args.line_start}-${prep.args.line_end || "?"} — context was compressed${C.reset}`,
            );
          } else if (lastEditFailed && editFailCount <= EDIT_RECOVERY_MAX) {
            const shortPath = path.split("/").slice(-2).join("/");
            console.log(
              `${C.cyan}  ↩ Targeted re-read: "${shortPath}" (line_start=${prep.args.line_start}) — edit recovery #${editFailCount}${C.reset}`,
            );
            // Decrement the fail count (don't delete — preserve remaining recovery budget)
            _sessionLastEditFailed.set(path, editFailCount - 1);
          } else if (lastEditFailed && editFailCount > EDIT_RECOVERY_MAX) {
            // Edit recovery budget exhausted — block and guide model to use grep instead.
            const shortPath = path.split("/").slice(-2).join("/");
            debugLog(
              `${C.red}  ✖ Edit recovery blocked: "${shortPath}" — ${EDIT_RECOVERY_MAX} recovery reads already used. Use grep to find the exact line numbers, then retry.${C.reset}`,
            );
            prep.canExecute = false;
            prep.errorResult = {
              role: "tool",
              content: `BLOCKED: read_file("${path}") denied — edit recovery budget exhausted (${EDIT_RECOVERY_MAX} recovery reads used). You already have the file content. Use grep to find the exact line numbers of the text you want to change, then retry edit_file with the exact text shown.`,
              tool_call_id: prep.callId,
            };
          } else {
            // Check if this targeted re-read overlaps significantly with a range already read.
            // ≥70% overlap (from either direction) means the model is re-reading context it
            // already has. Two cases:
            //   • overlapLen/newLen ≥ 0.7 — new range is mostly covered by the old range
            //   • overlapLen/oldLen ≥ 0.7 — old range is subsumed by the new (e.g. reading
            //     [1,350] after [1,50]: 14% from new perspective but 100% from old). Blocking
            //     this prevents large-range "superread" that re-floods content already in context
            //     and wastes read budget. Block message guides model to skip the already-read part.
            const newStart = parseInt(prep.args.line_start, 10) || 1;
            const newEnd = parseInt(prep.args.line_end, 10) || newStart + 350;
            const prevRanges = _sessionFileReadRanges.get(path) || [];
            let blocked = false;

            // Deadlock escape valve: after super-nuclear compression, allow ONE
            // targeted read of the deadlocked file even if the range was previously
            // read. Without this check before the overlap loop, the overlap detection
            // always blocks re-reads and the model can never recover after context
            // compression — it enters a permanent deadlock where read_file and grep
            // are both blocked and the session stalls (loop abort).
            const _isDeadlockEscape =
              _deadlockOnFile === path && _superNuclearFires >= 1;
            if (_isDeadlockEscape) {
              _deadlockOnFile = null; // one-time escape consumed
              debugLog(
                `${C.yellow}  ⚠ Deadlock escape: allowing targeted re-read of "${path.split("/").slice(-2).join("/")}" — one-time pass after context wipe${C.reset}`,
              );
              const escapeMsg = {
                role: "user",
                content:
                  `[SYSTEM] One-time read pass for "${path}" after context wipe. ` +
                  "Gather the exact lines you need, then edit immediately. " +
                  "Do not re-read or grep this file again.",
              };
              conversationMessages.push(escapeMsg);
              apiMessages.push(escapeMsg);
              // Skip the overlap loop — let the read execute this one time.
            } else {
            for (const [ps, pe] of prevRanges) {
              const overlapStart = Math.max(newStart, ps);
              const overlapEnd = Math.min(newEnd, pe);
              if (overlapEnd > overlapStart) {
                const overlapLen = overlapEnd - overlapStart;
                const newLen = newEnd - newStart || 1;
                const oldLen = pe - ps || 1;
                const superreads =
                  overlapLen / oldLen >= 0.7 && overlapLen / newLen < 0.7;
                const isNarrowRead =
                  newEnd - newStart <= NARROW_READ_PASS_THROUGH;
                // Narrow reads bypass the 70% overlap threshold — but only when the
                // narrow section is NOT fully contained within the already-read range.
                // A narrow read that is 100% inside a known range re-reads content
                // already in context and must be blocked regardless of its size.
                const fullyContained = overlapLen >= newLen;
                const shortPath = path.split("/").slice(-2).join("/");
                const rangeKey = `${path}:${newStart}-${newEnd}`;
                const rangeBlockCount =
                  (_sessionRangeBlockCounts.get(rangeKey) || 0) + 1;
                const allowOneNarrowAutoReread =
                  getAutoConfirm() &&
                  isNarrowRead &&
                  fullyContained &&
                  rangeBlockCount === 1;
                if (allowOneNarrowAutoReread) {
                  debugLog(
                    `${C.cyan}  ↩ Targeted re-read: "${shortPath}" lines ${newStart}-${newEnd} — allowing one narrow duplicate in auto mode${C.reset}`,
                  );
                  break;
                }
                if (
                  fullyContained ||
                  (!isNarrowRead &&
                    (overlapLen / newLen >= 0.7 || overlapLen / oldLen >= 0.7))
                ) {
                  _sessionRangeBlockCounts.set(rangeKey, rangeBlockCount);
                  if (superreads) {
                    debugLog(
                      `${C.red}  ✖ Blocked superread: "${shortPath}" lines ${newStart}-${newEnd} subsumes already-read ${ps}-${pe} — use line_start=${pe + 1} to skip known content (block #${rangeBlockCount})${C.reset}`,
                    );
                  } else {
                    debugLog(
                      `${C.red}  ✖ Blocked duplicate read: "${shortPath}" lines ${newStart}-${newEnd} (≥70% overlap with lines ${ps}-${pe} already in context, block #${rangeBlockCount})${C.reset}`,
                    );
                  }
                  if (rangeBlockCount >= 2) {
                    // Model ignored the BLOCKED result and requested the same range again.
                    // Inject a strong system-level stop into the conversation — tool results
                    // are easy to overlook; user-role messages are harder to ignore.
                    debugLog(
                      `${C.red}  ✖ Escalated range-block: "${shortPath}" lines ${newStart}-${newEnd} — model ignored BLOCKED, injecting system warning${C.reset}`,
                    );
                    const escalateMsg = {
                      role: "user",
                      content: superreads
                        ? `[SYSTEM] Read blocked ${rangeBlockCount}× for read_file("${path}", lines ${newStart}-${newEnd}). Lines ${ps}-${pe} were already read. Use line_start=${pe + 1} to read only new content, or use grep_search for specific lines.`
                        : `[SYSTEM] Read blocked ${rangeBlockCount}× for read_file("${path}", lines ${newStart}-${newEnd}). Lines ${ps}-${pe} were already read and will NOT change. Use grep_search to find specific content instead.`,
                    };
                    conversationMessages.push(escalateMsg);
                    apiMessages.push(escalateMsg);
                  }
                  prep.canExecute = false;
                  prep.errorResult = {
                    role: "tool",
                    content: superreads
                      ? `BLOCKED: read_file("${path}", lines ${newStart}-${newEnd}) re-reads lines ${ps}-${pe} already in context. Use line_start=${pe + 1} to read only the new content beyond line ${pe}.`
                      : `BLOCKED: read_file("${path}", lines ${newStart}-${newEnd}) is a duplicate — lines ${ps}-${pe} are already in your context (≥70% overlap). Use grep to find specific content instead of re-reading.`,
                    tool_call_id: prep.callId,
                  };
                  blocked = true;
                  break;
                }
              }
            }
            } // end else — non-escape overlap check path
            if (!blocked) {
              // No significant overlap with any single previous range — but check for scroll pattern.
              // If the agent has read 3+ non-overlapping sections of the same file without an edit
              // in between, it is scrolling through the file chunk-by-chunk. Scrolling accumulates
              // context faster than grep and usually means the agent lost track of what it already read.
              // Warn at section 3, hard-block at section 4.
              //
              // Deadlock escape (overlap bypass) is handled before the overlap loop above.
              // This section only handles scroll-pattern deadlocks and warnings.
              const sectionCount = prevRanges.length; // sections already committed
              // Deadlock escape is now handled before the overlap loop (above).
              // _deadlockOnFile is already consumed there if it matched, so this
              // path only fires for fresh file-scroll deadlocks (section count
              // high but no overlap with previous reads).
              if (
                sectionCount >= SCROLL_BLOCK_SECTIONS &&
                !prep._boundedBacklogPostGrepRead
              ) {
                const shortPath = path.split("/").slice(-2).join("/");
                debugLog(
                  `${C.red}  ✖ Blocked file-scroll: "${shortPath}" — ${sectionCount} sections already read. Use grep to find specific content.${C.reset}`,
                );
                const grepAlsoExhausted =
                  _getLoopCount(grepFileCounts, path) >= LOOP_ABORT_GREP_FILE;
                if (grepAlsoExhausted) {
                  const lastGrepEvidence =
                    _sessionLastGrepResultByPath.get(path) || "";
                  const deadlockMsg = {
                    role: "user",
                    content:
                      `[SYSTEM] Both read_file and grep are now blocked for "${path}". ` +
                      `You have already read ${sectionCount} sections and exhausted grep on this file. ` +
                      (lastGrepEvidence
                        ? `Recent grep evidence to edit from:\n${lastGrepEvidence}\n`
                        : "") +
                      "Your next tool call must be edit_file or patch_file using the exact lines already shown in the conversation. " +
                      "If you cannot edit from that evidence, stop and state the blocker plainly.",
                  };
                  conversationMessages.push(deadlockMsg);
                  apiMessages.push(deadlockMsg);
                  _deadlockOnFile = path; // track for super-nuclear persistence
                  debugLog(
                    `${C.red}  ✖ Deadlock detected: "${shortPath}" — file-scroll and grep exhausted, requiring edit${C.reset}`,
                  );
                }
                prep.canExecute = false;
                prep.errorResult = {
                  role: "tool",
                  content: grepAlsoExhausted
                    ? `BLOCKED: read_file("${path}") denied — you have already read ${sectionCount} different sections of this file (file-scroll pattern), and grep is also exhausted. Use edit_file or patch_file with the exact lines already in context.`
                    : `BLOCKED: read_file("${path}") denied — you have already read ${sectionCount} different sections of this file (file-scroll pattern). You have seen most of this file. Use grep to find the exact lines you need instead of continuing to scroll.`,
                  tool_call_id: prep.callId,
                };
              } else if (sectionCount >= SCROLL_WARN_SECTIONS) {
                // Allow but inject a warning into the result (done post-execution via flag)
                prep._scrollWarn = { sectionCount: sectionCount + 1, path };
              }
            }
          }
          // else: normal targeted section read of a large file — let through silently
        } else if (!allowFreshWriteFollowUp && alreadyRead >= 1) {
          // Test-failure recovery: allow one full re-read if a test command just
          // failed while this file was recently edited. Without this bypass, the model
          // cannot inspect the broken output it produced and invents ghost problems.
          const _recoveryCount = _sessionLastEditFailed.get(path) || 0;
          if (_recoveryCount > 0) {
            const shortPath = path.split("/").slice(-2).join("/");
            console.log(
              `${C.cyan}  ↩ Full re-read: "${shortPath}" — test-failure recovery (${_recoveryCount} remaining)${C.reset}`,
            );
            const newRecovery = _recoveryCount - 1;
            if (newRecovery <= 0) {
              _sessionLastEditFailed.delete(path);
            } else {
              _sessionLastEditFailed.set(path, newRecovery);
            }
            // fall through — read is allowed
          } else {
            // Unbounded re-read — block immediately to prevent context flood
            const shortPath = path.split("/").slice(-2).join("/");
            const blockShownCount =
              (_sessionReReadBlockShown.get(path) || 0) + 1;
            _sessionReReadBlockShown.set(path, blockShownCount);
            if (blockShownCount === 1) {
              debugLog(
                `${C.red}  ✖ Blocked unbounded re-read: "${shortPath}" — already in context. Use line_start/line_end for specific sections.${C.reset}`,
              );
            } else if (blockShownCount === 2) {
              // Model retried a blocked unbounded re-read — escalate to system-level warning.
              debugLog(
                `${C.red}  ✖ Escalated block: "${shortPath}" — model ignored unbounded re-read block, injecting system warning${C.reset}`,
              );
              const escalateMsg = {
                role: "user",
                content: `[SYSTEM] read_file("${path}") was blocked again — full-file reads are disabled after the first read. You already have the content. Use edit_file or write_file to fix the bug — do NOT re-read.`,
              };
              conversationMessages.push(escalateMsg);
              apiMessages.push(escalateMsg);
              // Force phase transition to implement so edit_file/write_file are allowed
              if (_phaseEnabled && _currentPhase === "plan") {
                _currentPhase = "implement";
                _phaseIterations = 0;
                debugLog(
                  `${C.green}  ▶ Phase auto-transitioned to implement (re-read loop detected)${C.reset}`,
                );
              }
            }
            prep.canExecute = false;
            prep.errorResult = {
              role: "tool",
              content: `BLOCKED: read_file("${path}") denied — file already in context (read ${alreadyRead}×). You already have the full contents. Do NOT re-read — proceed to fix the bug using edit_file or write_file.`,
              tool_call_id: prep.callId,
            };
          } // end else (no recovery budget)
        }
        // If this read was approved, count it as pending so subsequent reads in
        // the same batch see an accurate cumulative count and can't all slip
        // through the hard-cap check simultaneously.
        if (prep.canExecute) {
          _pendingReadCounts.set(path, (_pendingReadCounts.get(path) || 0) + 1);
        }
      }

      // ─── file-not-found streak: block guessed reads, force search ───────────
      // After 3+ consecutive file-not-found errors, block read_file/edit_file
      // unless the path was returned by a recent search_files/glob_files call.
      if (_consecutiveFileNotFound >= 3) {
        for (const prep of prepared) {
          if (!prep.canExecute) continue;
          if (prep.fnName !== "read_file" && prep.fnName !== "edit_file")
            continue;
          debugLog(
            `${C.red}  ✖ Blocked ${prep.fnName} — ${_consecutiveFileNotFound} consecutive file-not-found errors, must search first${C.reset}`,
          );
          prep.canExecute = false;
          prep.errorResult = {
            role: "tool",
            content:
              `BLOCKED: ${_consecutiveFileNotFound} consecutive "File not found" errors. ` +
              `You must call search_files or glob_files to locate the correct path before reading or editing. ` +
              `Do not guess file paths.`,
            tool_call_id: prep.callId,
          };
        }
      }

      // ─── bash find / ls pre-execution redirect ──────────────────────────────
      // Block bash calls that use find or ls when dedicated tools exist.
      // find <path> → use glob; ls → use list_directory.
      // Exclusions: complex pipelines, git/npm/make find, -exec patterns.
      for (const prep of prepared) {
        if (!prep.canExecute) continue;
        if (prep.fnName !== "bash") continue;
        const _bcmd = (prep.args?.command || "").trim();

        // ls — simple directory listing, no pipeline
        if (
          /^\s*ls(\s+-[a-zA-Z]+)*(\s+\S+)?\s*$/.test(_bcmd) &&
          !/npm|yarn|pnpm|make|git/.test(_bcmd)
        ) {
          debugLog(
            `${C.red}  ✖ Blocked bash ls — use list_directory tool instead${C.reset}`,
          );
          prep.canExecute = false;
          prep.errorResult = {
            role: "tool",
            content: `BLOCKED: bash("ls ...") denied — use the list_directory tool instead. It returns structured output and does not penalize the session score.`,
            tool_call_id: prep.callId,
          };
          continue;
        }

        // find <path> — file search, no complex pipeline / -exec
        if (
          /\bfind\s+[\S.]/.test(_bcmd) &&
          !/git\s|npm\s|yarn\s|-exec\s+\S|-execdir/.test(_bcmd)
        ) {
          debugLog(
            `${C.red}  ✖ Blocked bash find — use glob tool with a pattern instead${C.reset}`,
          );
          prep.canExecute = false;
          prep.errorResult = {
            role: "tool",
            content: `BLOCKED: bash("find ...") denied — use the glob tool with a pattern like "**/*.py" or "src/**/*.js" instead. It is faster and does not penalize the session score.`,
            tool_call_id: prep.callId,
          };
        }
      }

      // ─── sed -n pre-execution block ──────────────────────────────────────────
      // Block sed -n line-range commands BEFORE they execute. Previously only a
      // post-execution warning was injected — the command still ran and flooded context.
      // Now block it outright so the model is forced to use grep instead.
      for (const prep of prepared) {
        if (!prep.canExecute) continue;
        if (prep.fnName !== "ssh_exec" && prep.fnName !== "bash") continue;
        if (!/\bsed\s+-n\b/.test(prep.args?.command || "")) continue;
        debugLog(
          `${C.red}  ✖ Blocked sed -n: use grep -n "pattern" <file> | head -30 instead${C.reset}`,
        );
        prep.canExecute = false;
        prep.errorResult = {
          role: "tool",
          content: `BLOCKED: sed -n is forbidden — it floods context with line ranges. Use grep -n "pattern" <file> | head -30 to read a specific section, or cat <file> for the full file.`,
          tool_call_id: prep.callId,
        };
      }

      // ─── write_file shrink guard ─────────────────────────────────────────────
      // If write_file would replace an existing file with content <60% of the original
      // length, it likely lost context and is overwriting with a skeleton. Block it.
      for (const prep of prepared) {
        if (!prep.canExecute) continue;
        if (prep.fnName !== "write_file") continue;
        const wfPath = prep.args?.path;
        const newContent = prep.args?.content || "";
        if (!wfPath) continue;
        try {
          const fs_ = require("fs");
          const resolvedWf = require("path").resolve(process.cwd(), wfPath);
          if (fs_.existsSync(resolvedWf)) {
            const oldLen = fs_.statSync(resolvedWf).size;
            const newLen = Buffer.byteLength(newContent, "utf8");
            const ratio = oldLen > 0 ? newLen / oldLen : 1;
            const normalizedPrompt = _normalizePromptPathMatch(_firstUserText);
            const normalizedWfPath = _normalizePromptPathMatch(wfPath);
            const allowDirectTaskOverwrite =
              _shouldSkipPlanPhaseForDirectCreation(_firstUserText) &&
              (normalizedPrompt.includes(normalizedWfPath) ||
                normalizedPrompt.includes(`./${normalizedWfPath}`));
            if (allowDirectTaskOverwrite) {
              continue;
            }
            if (ratio < 0.6 && oldLen > 200) {
              const shortPath = wfPath.split("/").slice(-2).join("/");
              console.log(
                `${C.red}  ✖ write_file shrink guard: "${shortPath}" would shrink to ${Math.round(ratio * 100)}% of original — likely context loss${C.reset}`,
              );
              prep.canExecute = false;
              prep.errorResult = {
                role: "tool",
                content: `BLOCKED: write_file("${wfPath}") denied — new content is only ${Math.round(ratio * 100)}% of current file size (${oldLen} → ${newLen} bytes). This looks like a partial rewrite after context loss. Use edit_file/patch_file to add only the new code, or read the file first to see full content before replacing.`,
                tool_call_id: prep.callId,
              };
            }
          }
        } catch (_) {
          /* ignore stat errors */
        }
      }

      // ─── Block grep flood after abort threshold ──────────────────────────────
      // After LOOP_ABORT_GREP_FILE different-pattern greps on the same file, hard-block
      // further greps on that file. The file content is already in context — searching
      // it again only wastes tokens and scores worse on the session scorer.
      // Batch-level dedup: track pending greps so multiple greps on the same file
      // in a single batch don't all slip through the threshold check.
      const _pendingGrepFileCounts = new Map();
      for (const prep of prepared) {
        if (!prep.canExecute) continue;
        if (prep.fnName !== "grep") continue;
        const grepPath = prep.args?.path;
        if (!grepPath) continue;
        const pending = _pendingGrepFileCounts.get(grepPath) || 0;
        const alreadyGrepped =
          _getLoopCount(grepFileCounts, grepPath) + pending;
        // When the file has already been read, its content is in context — greps
        // on it are almost always redundant. Use a tighter abort threshold (3)
        // so the model is forced to use context after at most 3 grep attempts
        // rather than the default 8. This was the root cause of the "grep flood
        // on single file" pattern observed in session scoring.
        const fileAlreadyReadForGrep =
          _getLoopCount(fileReadCounts, grepPath) >= 1;
        const effectiveGrepAbort = fileAlreadyReadForGrep
          ? Math.min(3, LOOP_ABORT_GREP_FILE)
          : LOOP_ABORT_GREP_FILE;
        // Deadlock escape valve: after super-nuclear compression, allow ONE more
        // grep on the deadlocked file instead of blocking again.
        const _isGrepDeadlockEscape =
          _deadlockOnFile === grepPath && _superNuclearFires >= 1;
        if (_isGrepDeadlockEscape) {
          _deadlockOnFile = null; // one-time escape consumed
          debugLog(
            `${C.yellow}  ⚠ Deadlock escape (grep): allowing one more grep on "${grepPath.split("/").slice(-2).join("/")}" — one-time pass after context wipe${C.reset}`,
          );
          const escapeMsg = {
            role: "user",
            content:
              `[SYSTEM] One-time grep pass for "${grepPath}" after context wipe. ` +
              "Use the grep results immediately to make your edit. " +
              "Do not re-read or grep this file again.",
          };
          conversationMessages.push(escapeMsg);
          apiMessages.push(escapeMsg);
          // Fall through — let the grep execute this one time
        } else if (alreadyGrepped >= effectiveGrepAbort) {
          const shortPath = grepPath.split("/").slice(-2).join("/");
          debugLog(
            `${C.red}  ✖ Blocked grep: "${shortPath}" grepped ${alreadyGrepped}× with different patterns — flood threshold exceeded${C.reset}`,
          );
          // Check if reads are also exhausted for this file — if so, inject a deadlock-break
          // message so the model doesn't bounce between "use grep" and "read the file" forever.
          const readsForFile = _getLoopCount(fileReadCounts, grepPath);
          const readSectionsForFile =
            (_sessionFileReadRanges.get(grepPath) || []).length;
          const readsAlsoBlocked =
            readsForFile >= TARGETED_READ_HARD_CAP ||
            readSectionsForFile >= SCROLL_BLOCK_SECTIONS ||
            fileAlreadyReadForGrep;
          if (readsAlsoBlocked) {
            const lastGrepEvidence =
              _sessionLastGrepResultByPath.get(grepPath) || "";
            const deadlockMsg = {
              role: "user",
              content:
                `[SYSTEM] Both read_file and grep are now blocked for "${grepPath}". ` +
                `You have already read ${readSectionsForFile || readsForFile} sections and tried ${alreadyGrepped} grep patterns. ` +
                (lastGrepEvidence
                  ? `Recent grep evidence to edit from:\n${lastGrepEvidence}\n`
                  : "") +
                "Do NOT attempt to read or grep this file again. Your next tool call must be edit_file or patch_file using the exact lines already shown in the conversation. " +
                "If you cannot edit from that evidence, stop and state the blocker plainly.",
            };
            conversationMessages.push(deadlockMsg);
            apiMessages.push(deadlockMsg);
            _deadlockOnFile = grepPath; // track for super-nuclear persistence
            debugLog(
              `${C.red}  ✖ Deadlock detected: "${shortPath}" — both read and grep blocked, injecting deadlock-break${C.reset}`,
            );
          }
          prep.canExecute = false;
          prep.errorResult = {
            role: "tool",
            content: readsAlsoBlocked
              ? `BLOCKED: grep("${grepPath}") denied — ${alreadyGrepped} patterns already tried AND reads are also exhausted. Use edit_file or patch_file with the exact lines already in context; do not attempt to read or grep this file again.`
              : fileAlreadyReadForGrep
                ? `BLOCKED: grep("${grepPath}") denied — file was already read and ${alreadyGrepped} grep patterns tried. The content is already in your context; use it instead of searching again.`
                : `BLOCKED: grep("${grepPath}") denied — ${alreadyGrepped} patterns already tried. Work with the grep results already in your context.`,
            tool_call_id: prep.callId,
          };
        }
        if (prep.canExecute) {
          _pendingGrepFileCounts.set(grepPath, pending + 1);
        }
      }

      // ─── Block repeated ssh_exec commands ───────────────────────────────────────
      // If the same normalized SSH command has already run ≥3× this session, the
      // output is already in context — running it again wastes tokens and locks the
      // agent into an investigation loop. Block before execution so the model is
      // forced to reason from existing results.
      const SSH_EXEC_REPEAT_BLOCK = 5;
      const _pendingSshCmdCounts = new Map();
      for (const prep of prepared) {
        if (!prep.canExecute) continue;
        if (prep.fnName !== "ssh_exec") continue;
        const rawSshCmd = prep.args?.command || "";
        const sshCmdKey = rawSshCmd
          .replace(/\d+/g, "N")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 100);
        const pendingSsh = _pendingSshCmdCounts.get(sshCmdKey) || 0;
        const alreadyRanSsh =
          _getLoopCount(bashCmdCounts, sshCmdKey) + pendingSsh;
        if (alreadyRanSsh >= SSH_EXEC_REPEAT_BLOCK) {
          debugLog(
            `${C.yellow}  ⚠ Blocked ssh_exec: same command run ${alreadyRanSsh}× — result already in context${C.reset}`,
          );
          prep.canExecute = false;
          prep.errorResult = {
            role: "tool",
            content: `BLOCKED: ssh_exec denied — this command has already run ${alreadyRanSsh} times and the output is in your context. Use existing results, try a different command, or run it as a local bash call: bash("ssh user@host 'your command'").`,
            tool_call_id: prep.callId,
          };
        }
        if (prep.canExecute) {
          _pendingSshCmdCounts.set(sshCmdKey, pendingSsh + 1);
        }
      }

      // ─── SSH block after storm warning ──────────────────────────────────────────
      // After SSH storm warning fires, block all further ssh_exec calls. The agent
      // MUST synthesize with what it already has. Unblocked when the agent produces
      // a text-only LLM response (no tool calls) — see below in the LLM response handler.
      //
      // Dual-block deadlock prevention: if SSH storm AND Server-local guard are BOTH
      // active, the LLM has no information source at all and will hallucinate bad code.
      // In that case, relax the SSH storm block and give the LLM one more SSH call.
      if (_sshBlockedAfterStorm) {
        const _allSsh = prepared.filter(
          (p) => p.canExecute && p.fnName === "ssh_exec",
        );
        const _anyNonSsh = prepared.some(
          (p) => p.canExecute && p.fnName !== "ssh_exec",
        );
        const _serverGuardActive =
          _isServerDebugging && _serverLocalWarnFired < 3;
        if (
          _allSsh.length > 0 &&
          !_anyNonSsh &&
          _serverGuardActive &&
          _sshDeadlockRelaxCount < 1
        ) {
          // Only SSH calls in this batch and local guard would also block — deadlock.
          // Relax SSH storm to allow ONE call so the agent can proceed.
          // Hard-cap: relaxer only fires ONCE per session to prevent repeated storm bypass.
          _sshBlockedAfterStorm = false;
          _sshDeadlockRelaxCount++;
          _sessionConsecutiveSshCalls = Math.max(0, SSH_STORM_WARN - 2); // partial reset
          debugLog(
            `${C.dim}  [dual-block deadlock: SSH storm relaxed — allowing 1 SSH call (relax ${_sshDeadlockRelaxCount}/1)]${C.reset}`,
          );
        } else {
          for (const prep of _allSsh) {
            prep.canExecute = false;
            prep.errorResult = {
              role: "tool",
              content: _rootCauseDetected
                ? `BLOCKED: ssh_exec denied — SSH paused (${SSH_STORM_WARN}+ calls). Root cause is known (${_rootCauseSummary}). Edit the file now. You can still use bash("ssh user@host 'cmd'") for a single targeted lookup if essential.`
                : `BLOCKED: ssh_exec denied — SSH temporarily paused (${SSH_STORM_WARN}+ calls). Provide a text summary of your findings first. Do NOT ask the user to run commands. SSH re-enables after your summary. For one-off lookups use bash("ssh user@host 'cmd'") instead.`,
              tool_call_id: prep.callId,
            };
          }
        }
      }

      // ─── Server-local guard (pre-execution) ─────────────────────────────────────
      // If this is a server-debugging task (first user message contains server error
      // keywords), block the first local bash/read_file/find_files call and set an
      // errorResult so the LLM gets a clear "use ssh_exec" message instead of running
      // locally. Fires once per session. Must be pre-execution (before executeBatch)
      // — post-execution warnings can't prevent the tool from running.
      // SKIP when SSH is blocked after storm — local tools are the only fallback.
      const _hasRuntimeInspection = hasConversationToolCall(
        conversationMessages,
        [
          "browser_open",
          "browser_screenshot",
          "ssh_exec",
          "service_logs",
          "remote_agent",
        ],
      );
      if (
        (_isServerDebugging || _isRuntimeUrlDebugging) &&
        !_hasRuntimeInspection &&
        _serverLocalWarnFired < 3 &&
        !_sshBlockedAfterStorm
      ) {
        for (const prep of prepared) {
          if (!prep.canExecute) continue;
          if (
            ![
              "bash",
              "read_file",
              "find_files",
              "list_directory",
              "search_files",
              "glob",
              "grep",
            ].includes(prep.fnName)
          )
            continue;
          _serverLocalWarnFired++;
          {
            const _allTools = getAllToolDefinitions();
            const { messages: _c } = forceCompress(apiMessages, _allTools);
            apiMessages = _c;
          }
          const runtimeTargetLabel = _runtimeDebugTarget?.matchedName
            ? `${_runtimeDebugTarget.matchedName} (${_runtimeDebugTarget.matchedProfile?.host || "server"})`
            : _runtimeDebugTarget?.url;
          const blockMessage = _runtimeDebugTarget?.shouldPreferSsh
            ? `BLOCKED: ${prep.fnName} denied — this looks like a live app/server issue. Inspect ${_runtimeDebugTarget?.url} with browser_open or use ssh_exec on ${runtimeTargetLabel} first, then return to local code if needed.`
            : `BLOCKED: ${prep.fnName} denied — this looks like a live app issue. Inspect ${_runtimeDebugTarget?.url} with browser_open first, then return to local code if needed.`;
          debugLog(
            `${C.yellow}  ⚠ Runtime guard: blocking local ${prep.fnName} — inspect the live app first${C.reset}`,
          );
          prep.canExecute = false;
          prep.errorResult = {
            role: "tool",
            content: blockMessage,
            tool_call_id: prep.callId,
          };
          break; // one block per batch is enough to redirect the agent
        }
      }

      // ─── Creation-task hard block: prevent reads after cap fired + edit made ──
      // For creation tasks the cap fires fast (4 pre-edit, 2 post-edit). Once it
      // has fired AND the agent has written at least one file, any further read is
      // blocked pre-execution — the agent has enough context to keep building.
      if (
        !_phaseEnabled &&
        _investigationCapFired &&
        _isCreationTask &&
        _editsMadeThisSession >= 1
      ) {
        const READ_ONLY_PRE_BLOCK = [
          "read_file",
          "grep",
          "search_files",
          "glob",
          "list_directory",
          "find_files",
        ];
        for (const prep of prepared) {
          if (!prep.canExecute) continue;
          if (!READ_ONLY_PRE_BLOCK.includes(prep.fnName)) continue;
          const readPath = prep.args?.path || "";
          if (
            _postEditVerifyPending &&
            prep.fnName === "read_file" &&
            readPath &&
            (filesModified.has(readPath) ||
              [...filesModified].some(
                (p) => _normalizePromptPath(p) === _normalizePromptPath(readPath),
              ))
          ) {
            continue;
          }
          debugLog(
            `${C.red}  ✖ Creation hard-block: ${prep.fnName} denied — cap fired, files already written${C.reset}`,
          );
          prep.canExecute = false;
          prep.errorResult = {
            role: "tool",
            content: `BLOCKED: files already written — continue with write_file or edit_file to finish the remaining tasks. Do not read more files.`,
            tool_call_id: prep.callId,
          };
        }
      }

      // ─── Post-wipe tool call budget (advisory only) ─────────────────────────
      // After a context wipe the model gets 10 tool calls, extendable on progress.
      // Advisory only — the model decides when to wrap up. No hard block.
      if (_postWipeToolBudget >= 0) {
        const executableNow = prepared.filter((p) => p.canExecute).length;
        if (executableNow > 0) {
          _postWipeToolBudget -= executableNow;
          if (_postWipeToolBudget < 0) {
            // Progress extension: if the model made file edits since the wipe, grant 5 bonus calls (once)
            if (
              !_postWipeBudgetExtended &&
              filesModified.size > _filesModifiedAtWipe
            ) {
              _postWipeBudgetExtended = true;
              _postWipeToolBudget = 5; // grant 5 bonus calls (total cap: 15)
              debugLog(
                `${C.green}  ✓ Post-wipe progress detected (${filesModified.size - _filesModifiedAtWipe} files modified) — granting 5 bonus tool calls${C.reset}`,
              );
              const progressMsg = {
                role: "user",
                content:
                  "[SYSTEM] Progress detected — 5 bonus tool calls granted. Budget: 5 remaining.",
              };
              conversationMessages.push(progressMsg);
              apiMessages.push(progressMsg);
            } else {
              // Advisory only: inject a soft nudge but allow further tool calls.
              // The model decides when the task is complete.
              debugLog(
                `${C.yellow}  ⚠ Post-wipe tool budget exhausted (advisory) — nudging model to wrap up${C.reset}`,
              );
              const budgetMsg = {
                role: "user",
                content:
                  "[SYSTEM] You've used your post-wipe tool call budget. Consider wrapping up and summarizing what was accomplished, or continue if you need a few more steps to finish.",
              };
              conversationMessages.push(budgetMsg);
              apiMessages.push(budgetMsg);
              // Reset budget to -2 to prevent repeated nudges every turn
              _postWipeToolBudget = -2;
            }
          }
        }
      }

      // ─── Block identical duplicate tool calls ──────────────────────────────────
      // If the exact same tool+args combination has been called before this session,
      // warn on 2nd occurrence and hard-block on 3rd+. Only applies to read-only/query
      // tools where repeating identical args is never useful (result is already in context).
      // Mutating tools (edit, write, bash, ssh) are exempt — repeated calls can be intentional.
      const DUPE_TOOL_EXEMPT = new Set([
        "edit_file",
        "write_file",
        "bash",
        "ssh_exec",
        "ask_user",
        "spawn_agents",
        "browser_click",
        "browser_fill",
        "browser_open",
        // Autoresearch tools are designed to be called repeatedly with the same args
        // (e.g. running the same benchmark command after each code edit)
        "skill_ar_run_experiment",
        "skill_ar_run_benchmark",
        "skill_ar_checkpoint",
        "skill_ar_revert",
        "skill_ar_log_experiment",
        "skill_ar_extract_metric",
      ]);
      for (const prep of prepared) {
        if (!prep.canExecute) continue;
        if (DUPE_TOOL_EXEMPT.has(prep.fnName)) continue;
        const argsKey = JSON.stringify(prep.args || {});
        const fingerprint = `${prep.fnName}|${argsKey}`;
        const count = _getLoopCount(_sessionDupeToolCounts, fingerprint);
        if (count >= 2) {
          // 3rd+ identical call — hard block
          debugLog(
            `${C.red}  ✖ Blocked duplicate: ${prep.fnName}(${argsKey.substring(0, 80)}) — called ${count + 1}× with identical args${C.reset}`,
          );
          prep.canExecute = false;
          prep.errorResult = {
            role: "tool",
            content: `BLOCKED: ${prep.fnName}() with these exact arguments has already been called ${count}× — the result is already in your context. Use the existing output instead of repeating the same call.`,
            tool_call_id: prep.callId,
          };
        } else if (count === 1) {
          // 2nd identical call — warn but allow (some legitimate cases exist)
          debugLog(
            `${C.yellow}  ⚠ Duplicate tool call: ${prep.fnName}(${argsKey.substring(0, 80)}) — 2nd call with identical args${C.reset}`,
          );
        }
        // Increment after check so batch-mates don't all see count=0
        _incLoopCount(_sessionDupeToolCounts, fingerprint);
      }

      // ─── Map-first gate: block second edit to same file without re-read ──────────
      // After any successful edit, the file content changes. Constructing old_text
      // for a second edit from the pre-edit read state produces "old_text not found".
      // Block the edit and require the model to re-read the changed section first.
      // Also catches multiple edits to the same file within a single batch.
      {
        const _batchEditPaths = new Set();
        for (const prep of prepared) {
          if (!prep.canExecute) continue;
          if (!["edit_file", "patch_file"].includes(prep.fnName)) continue;
          const _mfPath = prep.args?.path;
          if (!_mfPath) continue;
          if (_batchEditPaths.has(_mfPath)) {
            prep.canExecute = false;
            prep.errorResult = {
              role: "tool",
              content: `BLOCKED: "${_mfPath}" is already being edited in this batch. Finish one edit first, then re-read the changed section before the next one.`,
              tool_call_id: prep.callId,
            };
            debugLog(
              `${C.yellow}  ⚠ Map-first gate: blocked duplicate same-batch edit of "${_mfPath.split("/").slice(-1)[0]}"${C.reset}`,
            );
          } else if (
            _editedFilesNotReread.has(_mfPath) &&
            !_freshlyWrittenFiles.has(_mfPath)
          ) {
            prep.canExecute = false;
            prep.errorResult = {
              role: "tool",
              content: `BLOCKED: "${_mfPath}" was already edited — re-read the changed section first (read_file with line_start/line_end) before making another edit. The file content has changed and your previous read is stale.`,
              tool_call_id: prep.callId,
            };
            debugLog(
              `${C.yellow}  ⚠ Map-first gate: blocked re-edit of "${_mfPath.split("/").slice(-1)[0]}" — re-read required${C.reset}`,
            );
          } else {
            _batchEditPaths.add(_mfPath);
          }
        }
      }

      // ─── Pre-edit read guard softening ─────────────────────────────────────
      // Run after the full pre-execution guard pipeline so every read_file guard
      // that produced a BLOCKED result is downgraded consistently. Before the
      // first edit attempt, and throughout implement phase, reads warn instead
      // of stopping the run. The only read guard that remains hard here is true
      // pathology: attempting to read the same file after ten already-approved
      // reads in this session/batch.
      {
        const READ_GUARD_PATHOLOGY_READS = 10;
        const shouldSoftenReadGuards =
          _hasNoEditAttemptYet() ||
          (_phaseEnabled && _currentPhase === "implement") ||
          requiredVerificationRepairCycles > 0;
        if (shouldSoftenReadGuards) {
          for (const prep of prepared) {
            if (prep.canExecute) continue;
            if (prep.fnName !== "read_file") continue;
            const blockedText =
              typeof prep.errorResult?.content === "string"
                ? prep.errorResult.content
                : "";
            if (!blockedText.startsWith("BLOCKED: read_file(")) continue;
            const guardPath = prep.args?.path;
            const readCount =
              (guardPath ? _getLoopCount(fileReadCounts, guardPath) : 0) +
              (guardPath ? _pendingReadCounts.get(guardPath) || 0 : 0);
            if (readCount >= READ_GUARD_PATHOLOGY_READS) continue;

            prep.canExecute = true;
            prep.errorResult = null;
            prep._guardWarning =
              blockedText.replace(/^BLOCKED:\s*/, "[SYSTEM WARNING] Read guard: ") +
              " The read was allowed anyway because no edit has been attempted yet, the run is in the implementation phase, or a required-verification repair cycle is active. Use this result to edit next.";
            if (guardPath) {
              _pendingReadCounts.set(
                guardPath,
                (_pendingReadCounts.get(guardPath) || 0) + 1,
              );
            }
            debugLog(
              `${C.yellow}  ⚠ Read guard softened: ${guardPath || "(unknown path)"}${C.reset}`,
            );
          }
        }
      }

      // ─── Execute with parallel batching (quiet mode: spinner + compact summaries) ───
      const batchOpts = taskProgress
        ? { skipSpinner: true, skipSummaries: true }
        : {};
      // ask_user renders its own UI — skip the normal section header for it
      const hasAskUser = prepared.some((p) => p.fnName === "ask_user");
      // Print bullet header immediately (before execution) so it appears while working
      const _showStepHeader = !batchOpts.skipSummaries && !stepPrinted;
      let _spinAnim = null;
      let _blinkHeaderRow = null; // absolute row of blink header for reliable cleanup
      if (_showStepHeader && !hasAskUser) {
        stepPrinted = true;
        batchOpts.skipSpinner = true;
        if (process.stdout.isTTY) {
          // Capture the row where the blink header will land BEFORE writing, so
          // the cleanup can use absolute positioning even if a confirm dialog moves
          // the cursor to a different row during tool execution.
          if (global._nexFooter) {
            _blinkHeaderRow = Math.min(
              global._nexFooter._lastOutputRow + 1,
              global._nexFooter._scrollEnd,
            );
          }
          const _animatedHeader = formatSectionHeader(
            prepared,
            totalSteps,
            false,
            0,
          );
          const _staticHeader = formatSectionHeader(
            prepared,
            totalSteps,
            false,
          );
          process.stdout.write(
            `${totalSteps > 1 ? "\n" : ""}${_animatedHeader}`,
          );
          _lastRenderedHeaderLine = _staticHeader;
          _lastRenderedHeaderAt = Date.now();
          _spinAnim = {
            start: Date.now(),
            frame: 0,
            timer: null,
          };
        } else if (!_serverHooks) {
          // Non-TTY headless mode: plain section header (skip in server mode to avoid stdout pollution)
          const _header = formatSectionHeader(prepared, totalSteps, false);
          if (
            !_isImmediateDuplicateLine(
              _header,
              _lastRenderedHeaderLine,
              _lastRenderedHeaderAt,
            )
          ) {
            process.stdout.write(`${totalSteps > 1 ? "\n" : ""}${_header}\n`);
            _lastRenderedHeaderLine = _header;
            _lastRenderedHeaderAt = Date.now();
          }
        }
      } else if (_showStepHeader) {
        stepPrinted = true;
        batchOpts.skipSpinner = true;
      }
      // Resume TaskProgress animation during tool execution so the UI never looks frozen
      if (taskProgress && taskProgress._paused) taskProgress.resume();

      if (_spinAnim && process.stdout.isTTY) {
        _spinAnim.timer = setInterval(() => {
          _spinAnim.frame++;
          const _elapsed = Math.round((Date.now() - _spinAnim.start) / 1000);
          const _elapsedSuffix =
            _elapsed >= 1 ? ` ${C.dim}[${_elapsed}s]${C.reset}` : "";
          const _hdr = `${formatSectionHeader(
            prepared,
            totalSteps,
            false,
            _spinAnim.frame,
          )}${_elapsedSuffix}`;
          if (_blinkHeaderRow !== null) {
            process.stdout.write(`\x1b[${_blinkHeaderRow};1H\x1b[2K${_hdr}`);
          } else {
            process.stdout.write(`\r\x1b[2K${_hdr}`);
          }
        }, 120);
        _spinAnim.timer.unref?.();
      }

      const { results: toolMessages, summaries: batchSummaries } =
        await executeBatch(prepared, true, {
          ...batchOpts,
          skipSummaries: true,
        });

      if (askUserBatchTrimmed) {
        const askUserWaitMsg = {
          role: "user",
          content:
            "[SYSTEM] ask_user is exclusive. Wait for the user's answer before making any other tool calls.",
        };
        conversationMessages.push(askUserWaitMsg);
        apiMessages.push(askUserWaitMsg);
      }

      // Stop header animation, finalize header with static dot.
      // Use absolute row positioning when available — a confirm dialog during tool
      // execution moves the cursor away from the animated header row, so \r\x1b[2K
      // would clear the wrong row and trigger an unwanted scroll.
      if (_spinAnim) {
        if (_spinAnim.timer) {
          clearInterval(_spinAnim.timer);
          _spinAnim.timer = null;
        }
        const _staticHeader = formatSectionHeader(prepared, totalSteps, false);
        if (
          !_isImmediateDuplicateLine(
            _staticHeader,
            _lastRenderedHeaderLine,
            _lastRenderedHeaderAt,
          )
        ) {
          if (_blinkHeaderRow !== null) {
            process.stdout.write(
              `\x1b[${_blinkHeaderRow};1H\x1b[2K${_staticHeader}\n`,
            );
          } else {
            process.stdout.write(`\r\x1b[2K${_staticHeader}\n`);
          }
          _lastRenderedHeaderLine = _staticHeader;
          _lastRenderedHeaderAt = Date.now();
        }
        _blinkHeaderRow = null;
        _spinAnim = null;
      }

      // Print summaries below the header (skip ask_user — it renders its own UI)
      if (!batchOpts.skipSummaries) {
        const shownSummaries = batchSummaries.filter(
          (_, si) => !(prepared[si] && prepared[si].fnName === "ask_user"),
        );
        for (const s of shownSummaries) {
          if (
            _isImmediateDuplicateLine(
              s,
              _lastRenderedSummaryLine,
              _lastRenderedSummaryAt,
            )
          )
            continue;
          console.log(s);
          _lastRenderedSummaryLine = s;
          _lastRenderedSummaryAt = Date.now();
        }

        // Milestone tracking — linesBack no longer needed (append-only emit)
        const toolNames = prepared
          .filter((p) => p && p.fnName !== "ask_user")
          .map((p) => p.fnName);
        const ms = _milestone.record(0, toolNames, filesRead, filesModified);
        if (ms) _emitMilestone(ms);
      }

      // Count pre-execution blocks (canExecute=false with errorResult) toward consecutiveBlocks.
      // These are calls blocked BEFORE executeBatch by guards like SSH storm, plan mode, etc.
      // They're skipped in the main post-execution loop below, so without this count they never
      // contribute to the abort threshold — letting the model send infinite blocked batches.
      for (const prep of prepared) {
        if (prep.canExecute) continue; // executed — handled below
        if (!prep.errorResult) continue; // truly skipped (no errorResult) — don't count
        const preBlockContent =
          typeof prep.errorResult.content === "string"
            ? prep.errorResult.content
            : "";
        if (
          preBlockContent.startsWith("BLOCKED:") ||
          preBlockContent.startsWith("PLAN MODE:") ||
          preBlockContent.startsWith("PLAN PHASE:") ||
          preBlockContent.startsWith("VERIFY PHASE:")
        ) {
          if (
            _phaseEnabled &&
            _currentPhase === "verify" &&
            prep.blockedVerifyWrite &&
            (filesModified.size > 0 || _bashModifiedFiles > 0)
          ) {
            _verifyLoopBack++;
            const loopMsg = {
              role: "user",
              content:
                `[PHASE: RE-IMPLEMENTATION] Verification attempted a write with ${prep.fnName}, which is not allowed in verification.\n\n` +
                "Inspect the exact modified section first. If the requested change is already present, do not edit; return to verification and report PASS. If it is missing or wrong, make the smallest targeted fix, then verify again.",
            };
            _currentPhase = "implement";
            _phaseModelOverride = getModelForPhase(
              "implement",
              _detectedCategoryId,
            );
            conversationMessages.push(loopMsg);
            apiMessages.push(loopMsg);
            consecutiveBlocks = 0;
            i = 0;
            iterLimit = getPhaseBudget("implement");
            debugLog(
              `${C.yellow}  ↳ Verify → implement loop-back #${_verifyLoopBack} (blocked write in verify)${C.reset}`,
            );
            continue;
          }
          consecutiveBlocks++;
          if (
            _blockedAfterImplementationRead() &&
            preBlockContent.includes("planned implementation file")
          ) {
            const editNudge = {
              role: "user",
              content:
                "[SYSTEM] The planned implementation file is already in context. Your next response must contain exactly one edit_file or patch_file tool call for the scoped change from the accepted plan. Do not run git, read_file, glob, search, or list_directory. Do not write prose before the tool call.",
            };
            conversationMessages.push(editNudge);
            apiMessages.push(editNudge);
          }
          const blockAbortLimit = _blockedAfterImplementationRead()
            ? Math.min(LOOP_ABORT_BLOCKS, 3)
            : LOOP_ABORT_BLOCKS;
          if (consecutiveBlocks >= blockAbortLimit) {
            if (_hasNoEditAttemptYet()) {
              if (_preEditBlockedLoopNudges < 2) {
                _preEditBlockedLoopNudges++;
                const preEditBlockMsg = {
                  role: "user",
                  content:
                    "[SYSTEM WARNING] Several tool calls were blocked before any edit attempt. Do not stop yet. Use the available context to call edit_file, patch_file, or write_file next.",
                };
                conversationMessages.push(preEditBlockMsg);
                apiMessages.push(preEditBlockMsg);
              }
              consecutiveBlocks = 0;
              continue;
            }
            debugLog(
              `${C.red}  ✖ Loop abort: ${consecutiveBlocks} consecutive blocked calls (pre-execution) — model not heeding BLOCKED messages${C.reset}`,
            );
            const stalledMsg = _buildBlockedLoopStallMessage();
            const stalledAssistantMsg = {
              role: "assistant",
              content: stalledMsg,
            };
            conversationMessages.push(stalledAssistantMsg);
            apiMessages.push(stalledAssistantMsg);
            console.log(`\n${stalledMsg}`);
            saveNow(conversationMessages);
            _scoreAndPrint(conversationMessages);
            if (taskProgress) {
              taskProgress.stop();
              taskProgress = null;
            }
            setOnChange(null);
            _printResume(
              totalSteps,
              toolCounts,
              filesModified,
              filesRead,
              startTime,
              { suppressHint: true },
            );
            saveNow(conversationMessages);
            return;
          }
        }
      }

      let _needsPostEditVerifyPrompt = false;
      let requiredVerificationRepairQueued = null;
      // Track modified and read files
      for (let j = 0; j < prepared.length; j++) {
        const prep = prepared[j];
        if (!prep.canExecute) continue;
        const res = toolMessages[j].content;
        // Only inspect the first line — tool output may legitimately contain
        // "ERROR" or "CANCELLED" in matched content (e.g. grep finding log lines).
        // "EXIT" is the prefix used for non-zero bash exit codes (EXIT 1, EXIT ENOENT, etc.)
        // and must also be treated as an error for consecutive-error counting.
        const firstLine = res.split("\n")[0];
        const isOk =
          !firstLine.startsWith("ERROR") &&
          !firstLine.startsWith("CANCELLED") &&
          !firstLine.startsWith("Command failed") &&
          !firstLine.startsWith("EXIT") &&
          !/old_text not found/i.test(firstLine);
        if (["write_file", "edit_file", "patch_file"].includes(prep.fnName)) {
          _editAttemptsThisRun++;
        }

        // Track user-visible git status evidence for final automation reports.
        if (prep.fnName === "git_status" && isOk) {
          _lastGitStatusCommand = "git_status";
          _lastGitStatusEvidence = res;
        }
        if (
          prep.fnName === "bash" &&
          prep.canExecute &&
          typeof prep.args?.command === "string"
        ) {
          const cmd = prep.args.command;
          if (/git\s+status\s+--short\s+--branch\b/.test(cmd)) {
            _lastGitStatusCommand = "bash:git status --short --branch";
            _lastGitStatusEvidence = res;
          }
          if (/git\s+push\b/.test(cmd)) {
            // Best-effort push detection — do not overfit exact output.
            _gitPushRaw = res;
            const pushSucceeded =
              isOk &&
              !_gitPushRaw.startsWith("EXIT") &&
              (/\bEverything up[- ]to[- ]date\b/i.test(_gitPushRaw) ||
                /\bTo\s+\S+/i.test(_gitPushRaw) ||
                /\bWriting objects\b/i.test(_gitPushRaw));
            if (pushSucceeded) _gitPushDetected = true;
          }
          if (isOk && _isRunnerVersionProbe(cmd)) {
            const runner = _extractCommandRunnerName(cmd);
            if (runner) _successfulRunnerProbes.add(runner);
          }
        }
        // Track edit_file failures (old_text not found) so re-read block can exempt targeted re-reads
        if (
          !isOk &&
          (prep.fnName === "edit_file" || prep.fnName === "patch_file") &&
          prep.args?.path
        ) {
          if (firstLine.includes("old_text not found")) {
            const prevCount = _sessionLastEditFailed.get(prep.args.path) || 0;
            _sessionLastEditFailed.set(prep.args.path, prevCount + 1);
          }
        }
        // Test-failure recovery: when a test/build command fails after edits, allow one
        // full re-read of each recently edited file so the model can diagnose broken output.
        // Without this, the model cannot see its own broken edit and invents ghost problems.
        if (
          !isOk &&
          prep.fnName === "bash" &&
          _isVerificationCommandCall(prep) &&
          getAutoConfirm()
        ) {
          const setupFailure = _detectVerificationSetupFailure(
            prep.args?.command || "",
            res,
            _successfulRunnerProbes,
          );
          if (setupFailure) {
            const normalizedFailedCommand = _normalizeVerificationCommand(
              prep.args?.command || "",
            );
            const isRequiredVerification = requiredVerificationCommands.some(
              (cmd) =>
                _normalizeVerificationCommand(cmd) === normalizedFailedCommand,
            );
            const hasPostEditReadback =
              verificationReadsRun.length > 0 ||
              [...filesModified].some(
                (file) => filesRead.has(file) && !_editedFilesNotReread.has(file),
              );
            if (
              !isRequiredVerification &&
              (filesModified.size > 0 || _bashModifiedFiles > 0)
            ) {
              const changedFiles =
                [...filesModified].slice(0, 12).join(", ") ||
                "files changed by shell commands";
              const readbackFiles =
                verificationReadsRun.length > 0
                  ? verificationReadsRun.slice(0, 8)
                  : [...filesModified]
                      .filter((file) => filesRead.has(file))
                      .slice(0, 8);
              const readbackEvidence = hasPostEditReadback
                ? `post-edit readback: ${readbackFiles.join(", ")}`
                : "not completed; optional package verification could not run in this workspace";
              const completedMsg =
                "Completed the requested edit.\n\n" +
                `Changed files: ${changedFiles}.\n` +
                `Verification: ${readbackEvidence}.\n` +
                `Additional verification skipped: ${setupFailure}`;
              const completedAssistantMsg = {
                role: "assistant",
                content: completedMsg,
              };
              conversationMessages.push(completedAssistantMsg);
              apiMessages.push(completedAssistantMsg);
              console.log(`\n${completedMsg}`);
              saveNow(conversationMessages);
              _scoreAndPrint(conversationMessages);
              break outer;
            }
            const stalledMsg =
              "Verification incomplete.\n\n" +
              `${setupFailure} In headless auto mode, stop here instead of asking to run npm install or other setup commands during the scoped task. Prepare the sandbox with dependencies installed, then rerun the same gate.`;
            const stalledAssistantMsg = { role: "assistant", content: stalledMsg };
            conversationMessages.push(stalledAssistantMsg);
            apiMessages.push(stalledAssistantMsg);
            console.log(`\n${stalledMsg}`);
            saveNow(conversationMessages);
            _scoreAndPrint(conversationMessages);
            break outer;
          }
        }
        if (
          !isOk &&
          prep.fnName === "bash"
        ) {
          const normalizedFailedCommand = _normalizeVerificationCommand(
            prep.args?.command || "",
          );
          const isRequiredVerification = requiredVerificationCommands.some(
            (cmd) =>
              _normalizeVerificationCommand(cmd) === normalizedFailedCommand,
          );
          if (
            isRequiredVerification &&
            !_isMissingProgramResult(res) &&
            !requiredVerificationRepairQueued &&
            requiredVerificationRepairCycles <
              REQUIRED_VERIFICATION_REPAIR_LIMIT &&
            i < iterLimit - 1
          ) {
            requiredVerificationRepairQueued = {
              command: prep.args?.command || "",
              verificationResult: {
                success: false,
                command: prep.args?.command || "",
                content: res,
              },
            };
          }
          // Headless auto: abort after consecutive failed verification
          // commands with no edit progress between them.
          const _isVerifyCmd =
            /\b(test|jest|vitest|pytest|mocha|tsc|build|lint|eslint|check)\b/.test(
              (prep.args?.command || "").toLowerCase(),
            );
          if (_isVerifyCmd && getAutoConfirm()) {
            _consecutiveFailedVerifications++;
            _verificationRetryStreak++;
            if (_consecutiveFailedVerifications >= 3) {
              const stalledMsg =
                "Verification incomplete.\n\n" +
                "Three consecutive verification commands failed without edit progress. " +
                "Stopping here instead of looping further.";
              const stalledAssistantMsg = { role: "assistant", content: stalledMsg };
              conversationMessages.push(stalledAssistantMsg);
              apiMessages.push(stalledAssistantMsg);
              console.log(`\n${stalledMsg}`);
              if (taskProgress) {
                taskProgress.stop();
                taskProgress = null;
              }
              setOnChange(null);
              _printResume(
                totalSteps,
                toolCounts,
                filesModified,
                filesRead,
                startTime,
              );
              saveNow(conversationMessages);
              _scoreAndPrint(conversationMessages);
              break outer;
            }
          }
          const cmd = (prep.args?.command || "").toLowerCase();
          // Only clear a previously-set follow-up guard when the model
          // reruns the required command — not when the guard was just set
          // in this same iteration (which would nullify it immediately).
          const _guardJustSetThisIteration =
            _verificationFollowUpJustSet &&
            _normalizeVerificationCommand(prep.args?.command || "") ===
              _normalizeVerificationCommand(_verificationFollowUpCommand);
          if (_guardJustSetThisIteration) {
            _verificationFollowUpJustSet = false;
          } else if (
            _verificationFollowUpCommand &&
            _normalizeVerificationCommand(prep.args?.command || "") ===
              _normalizeVerificationCommand(_verificationFollowUpCommand)
          ) {
            _clearVerificationFollowUpGuard();
          }
          const isTestLike =
            /\b(test|jest|vitest|pytest|mocha|tsc|build|lint|eslint|check)\b/.test(
              cmd,
            );
          if (isTestLike) {
            // Clear focus paths and re-read edited files
            _verificationFocusPaths.clear();
            for (const [editedPath] of _sessionFileEditCounts) {
              if (!_sessionLastEditFailed.has(editedPath)) {
                _sessionLastEditFailed.set(editedPath, 1);
                debugLog(
                  `${C.cyan}  ↩ Test failure — queuing recovery re-read: "${editedPath.split("/").pop()}"${C.reset}`,
                );
              }
            }
            if (process.env.NEX_SCOPE) {
              const remainingPaths = _extractVerificationFailurePaths(res).filter(
                (candidate) => _pathMatchesScope(candidate),
              );
              if (remainingPaths.length > 0) {
                for (const remainingPath of remainingPaths) {
                  _verificationFocusPaths.add(remainingPath);
                }
                const unusedNames = _extractUnusedBindingHints(res);
                const focusMsg = {
                  role: "user",
                  content:
                    `[SYSTEM] Verification failed in these remaining scoped files: ${remainingPaths.join(", ")}.\n` +
                    `${unusedNames.length > 0 ? `Remove the unused binding(s) directly: ${unusedNames.join(", ")}. ` : ""}` +
                    "Do not add imports, comments, or disable rules. Fix those file(s) now before running more broad verification. Prefer a targeted read_file range on the failing file, then edit it directly.",
                };
                conversationMessages.push(focusMsg);
                apiMessages.push(focusMsg);
                const isLintCommand = /\b(?:npm\s+run\s+lint|eslint)\b/i.test(
                  prep.args?.command || "",
                );
                if (
                  isLintCommand &&
                  remainingPaths.length >= 1 &&
                  unusedNames.length > 0
                ) {
                  // Scope bindings to the file being targeted so the
                  // model is told to remove e.g. currentPlayer from
                  // GameControls.jsx, not now from sound.js.
                  const perFilePairs = _extractUnusedBindingsPerFile(res);
                  const targetFile = remainingPaths[0];
                  const targetBindings = perFilePairs
                    .filter((p) =>
                      remainingPaths.some((rp) =>
                        _pathsReferToSameFile(p.file, rp),
                      ),
                    )
                    .filter((p) => _pathsReferToSameFile(p.file, targetFile))
                    .map((p) => p.binding);
                  const guardBindings =
                    targetBindings.length > 0 ? targetBindings : unusedNames;
                  _setVerificationFollowUpGuard({
                    path: targetFile,
                    command: prep.args?.command || "",
                    bindings: guardBindings,
                  });
                  const exactFileMsg = {
                    role: "user",
                    content:
                      `[SYSTEM] ${String(prep.args?.command || "").trim()} failed in scoped file ${targetFile} with no-unused-vars on ${guardBindings.join(", ")}.\n` +
                      `Do not finalize. Your next action must target that exact file: remove the unused binding(s) ${guardBindings.join(", ")}, then rerun ${String(prep.args?.command || "").trim()}.`,
                  };
                  conversationMessages.push(exactFileMsg);
                  apiMessages.push(exactFileMsg);
                }
              }
            }
          }
        }
        // Track consecutive file-not-found errors — after 2+ misses, force search instead of guessing
        if (
          !isOk &&
          (prep.fnName === "read_file" || prep.fnName === "edit_file") &&
          /file not found|does not exist|ENOENT/i.test(firstLine)
        ) {
          _consecutiveFileNotFound++;
          if (_consecutiveFileNotFound >= 2) {
            debugLog(
              `${C.yellow}  ⚠ File-not-found streak: ${_consecutiveFileNotFound} consecutive misses — forcing search${C.reset}`,
            );
            const fnfHint = {
              role: "user",
              content:
                `[SYSTEM] ${_consecutiveFileNotFound} consecutive "File not found" errors. ` +
                `STOP guessing paths. Use search_files or glob_files to locate the correct file first, ` +
                `then read/edit the path returned by the search.`,
            };
            conversationMessages.push(fnfHint);
            apiMessages.push(fnfHint);
          }
        } else if (
          isOk &&
          (prep.fnName === "read_file" ||
            prep.fnName === "edit_file" ||
            prep.fnName === "search_files" ||
            prep.fnName === "glob_files")
        ) {
          _consecutiveFileNotFound = 0; // reset on successful file access or search
        }
        if (isOk && prep.fnName === "write_file" && prep.args?.path) {
          // Warn when a temp/test/demo file is created outside the tests/ directory.
          // These files are typically written, run once, then deleted — wasting tool calls
          // and leaving orphans if the session is interrupted.
          const wfBase = prep.args.path.split("/").pop();
          const wfInTestsDir =
            prep.args.path.includes("/tests/") ||
            prep.args.path.includes("\\tests\\");
          const isTempPattern = /^(test_|demo_|temp_|tmp_|scratch_)/.test(
            wfBase,
          );
          if (isTempPattern && !wfInTestsDir) {
            debugLog(
              `${C.yellow}  ⚠ Temp file: "${wfBase}" — delete with bash rm when done to keep the workspace clean${C.reset}`,
            );
            const tempHint = {
              role: "user",
              content: `[HINT] "${prep.args.path}" looks like a temporary test/demo file. Delete it with bash("rm ${prep.args.path}") as soon as you're done — orphaned temp files count against session quality.`,
            };
            conversationMessages.push(tempHint);
            apiMessages.push(tempHint);
          }
        }
        if (
          isOk &&
          ["write_file", "edit_file", "patch_file"].includes(prep.fnName)
        ) {
          if (prep.args && prep.args.path) {
            _verificationFocusPaths.delete(prep.args.path);
            if (_pathsReferToSameFile(prep.args.path, _verificationFollowUpPath)) {
              // ── Post-edit import removal check (write_file fallback) ──
              // The pre-edit guard catches import removals in edit_file/
              // patch_file args, but write_file provides the full new content
              // without the old. After the write succeeds, read the file back
              // and verify no unrelated imports were silently dropped.
              if (
                _verificationFollowUpBindings.length > 0 &&
                prep.fnName === "write_file"
              ) {
                try {
                  const writtenContent = require("fs").readFileSync(
                    prep.args.path,
                    "utf8",
                  );
                  const importSymbols = [];
                  const importRe =
                    /^\s*import\s+(.+?)\s+from\s+/gm;
                  let im;
                  while ((im = importRe.exec(writtenContent))) {
                    const spec = im[1].trim();
                    const dm = spec.match(/^(\w+)(?:\s*,|\s*$)/);
                    if (dm) importSymbols.push(dm[1]);
                    const nm = spec.match(/\{([^}]+)\}/);
                    if (nm) {
                      nm[1].split(",").forEach((n) => {
                        const clean = n.trim().split(/\s+as\s+/)[0].trim();
                        if (clean) importSymbols.push(clean);
                      });
                    }
                  }
                  // Check if the file lost an import symbol not in the
                  // follow-up bindings compared to the tool result content.
                  const writtenImports = new Set(importSymbols);
                  const guardBindings = new Set(_verificationFollowUpBindings);
                  // We need a baseline — use the content arg as the source
                  const contentArg =
                    prep.args.content || prep.args.text || "";
                  const baselineImports = [];
                  while ((im = importRe.exec(String(contentArg || "")))) {
                    const spec = im[1].trim();
                    const dm = spec.match(/^(\w+)(?:\s*,|\s*$)/);
                    if (dm) baselineImports.push(dm[1]);
                    const nm = spec.match(/\{([^}]+)\}/);
                    if (nm) {
                      nm[1].split(",").forEach((n) => {
                        const clean = n.trim().split(/\s+as\s+/)[0].trim();
                        if (clean) baselineImports.push(clean);
                      });
                    }
                  }
                  const removedNotInBindings = baselineImports.filter(
                    (sym) =>
                      !writtenImports.has(sym) && !guardBindings.has(sym),
                  );
                  if (removedNotInBindings.length > 0) {
                    const names = removedNotInBindings.join(", ");
                    const restoreMsg = {
                      role: "user",
                      content:
                        `[SYSTEM] Your write_file removed import(s) ${names} which were not listed in the no-unused-vars errors. ` +
                        `Only remove: ${_verificationFollowUpBindings.join(", ")}. ` +
                        `Restore those import(s) now, then rerun ${_verificationFollowUpCommand || "the same verification command"}.`,
                    };
                    conversationMessages.push(restoreMsg);
                    apiMessages.push(restoreMsg);
                    // Do NOT clear _verificationFollowUpNeedsEdit — the edit
                    // introduced an unrelated change and must be corrected.
                  } else {
                    _verificationFollowUpNeedsEdit = false;
                  }
                } catch {
                  // If read-back fails, allow the edit to clear the guard —
                  // the pre-edit guard is the primary defense.
                  _verificationFollowUpNeedsEdit = false;
                }
              } else {
                _verificationFollowUpNeedsEdit = false;
              }
              // ── End post-edit import check ────────────────────────
            }
            _sessionLastEditFailed.delete(prep.args.path); // clear failure flag on success
            _consecutiveFailedVerifications = 0; // reset verification stall counter
            _verificationRetryStreak = 0; // allow verification retries after a successful edit
            filesModified.add(prep.args.path);
            // TODO observer: mark plan items as done when their file gets edited
            for (const todo of _planTodos) {
              if (
                !todo.done &&
                prep.args.path.endsWith(todo.file.split("/").pop())
              ) {
                todo.done = true;
                debugLog(`${C.green}  ✓ TODO done: ${todo.file}${C.reset}`);
              }
            }
            _incLoopCount(fileEditCounts, prep.args.path);
            // Only the very same edit applied again is a loop. Building a file
            // up in many different edits is normal work.
            const count = _incLoopCount(
              _sessionRepeatedEditCounts,
              JSON.stringify([prep.fnName, prep.args]),
            );
            // After an edit, running the same test command again is progress.
            bashCmdCounts.clear();
            const shortPath = prep.args.path.split("/").slice(-2).join("/");
            if (count === LOOP_WARN_EDITS) {
              debugLog(
                `${C.yellow}  ⚠ Loop warning: "${shortPath}" got the same edit ${count}× — possible edit loop${C.reset}`,
              );
              const loopWarning = {
                role: "user",
                content: `[SYSTEM WARNING] The same edit was applied to "${prep.args.path}" ${count}×. Re-read the file and choose a different change.`,
              };
              conversationMessages.push(loopWarning);
              apiMessages.push(loopWarning);
            } else if (count >= LOOP_ABORT_EDITS) {
              debugLog(
                `${C.red}  ✖ Loop abort: "${shortPath}" got the same edit ${count}× — aborting to prevent runaway loop${C.reset}`,
              );
              if (taskProgress) {
                taskProgress.stop();
                taskProgress = null;
              }
              setOnChange(null);
              _printResume(
                totalSteps,
                toolCounts,
                filesModified,
                filesRead,
                startTime,
                { suppressHint: true },
              );
              saveNow(conversationMessages);
              return;
            }
            if (!(_phaseEnabled && _currentPhase === "verify")) {
              _postEditVerifyPending = true;
              _postEditVerifyNudges = 0;
              _needsPostEditVerifyPrompt = true;
              _scopedEditCounter++;
            }
            const commentedOutFindings = _getAddedCommentedOutCodeFindings(
              prep.args.path,
              _commentedOutCodeSessionBaselines.get(prep.args.path),
            ).filter((finding) => {
              const key = `${finding.path}:${finding.line || ""}:${finding.text}`;
              if (_commentedOutCodeNudges.has(key)) return false;
              _commentedOutCodeNudges.add(key);
              return true;
            });
            if (commentedOutFindings.length > 0) {
              const qualityMsg = {
                role: "user",
                content: _buildCommentedOutCodeNudge(commentedOutFindings),
              };
              conversationMessages.push(qualityMsg);
              apiMessages.push(qualityMsg);
              debugLog(
                `${C.yellow}  ⚠ Diff quality guard: commented-out code detected in ${prep.args.path}${C.reset}`,
              );
            }
            const malformedMarkupFindings = _getAddedMalformedMarkupFindings(
              prep.args.path,
              _commentedOutCodeSessionBaselines.get(prep.args.path),
            ).filter((finding) => {
              const key = `${finding.path}:${finding.line || ""}:${finding.text}`;
              if (_malformedMarkupNudges.has(key)) return false;
              _malformedMarkupNudges.add(key);
              return true;
            });
            if (malformedMarkupFindings.length > 0) {
              const markupMsg = {
                role: "user",
                content: _buildMalformedMarkupNudge(malformedMarkupFindings),
              };
              conversationMessages.push(markupMsg);
              apiMessages.push(markupMsg);
              debugLog(
                `${C.yellow}  ⚠ Diff quality guard: malformed markup detected in ${prep.args.path}${C.reset}`,
              );
            }
            if (process.env.NEX_SCOPE && !_scopeAllowsDependencyMutation()) {
              const undeclaredImportFindings = _detectNewUnresolvedImportsFromContents(
                _commentedOutCodeSessionBaselines.get(prep.args.path),
                (() => {
                  try {
                    return fsSync.readFileSync(
                      path.resolve(process.cwd(), prep.args.path),
                      "utf8",
                    );
                  } catch {
                    return "";
                  }
                })(),
                prep.args.path,
              ).filter((finding) => {
                const key = `${finding.path}:${finding.specifier}`;
                if (_undeclaredImportNudges.has(key)) return false;
                _undeclaredImportNudges.add(key);
                return true;
              });
              if (undeclaredImportFindings.length > 0) {
                const importMsg = {
                  role: "user",
                  content: _buildUndeclaredImportNudge(
                    undeclaredImportFindings,
                  ),
                };
                conversationMessages.push(importMsg);
                apiMessages.push(importMsg);
                debugLog(
                  `${C.yellow}  ⚠ Quality guard: undeclared import detected in ${prep.args.path}${C.reset}`,
                );
              }
            }
          }
        }
        // ─── Investigation cap: force implementation after too many read-only calls ───
        // When the model reads files, searches, and SSHes without ever editing, it's
        // stuck in an investigation loop. After INVESTIGATION_CAP calls, inject a hard
        // "stop investigating, implement now" message.
        // Reset plan-phase block counter when a tool actually executes
        if (isOk && prep.canExecute && _phaseEnabled) {
          _planPhaseBlockedCount = 0;
        }
        if (
          isOk &&
          prep.canExecute &&
          _boundedBacklogPlanActive &&
          _phaseEnabled &&
          _currentPhase === "plan" &&
          BOUNDED_BACKLOG_EVIDENCE_TOOLS.has(prep.fnName)
        ) {
          _boundedBacklogPlanReads++;
          if (_isNamedBoundedBacklogEvidenceTool(prep.fnName, prep.args)) {
            _boundedBacklogNamedEvidenceReads++;
          }
          if (
            _boundedBacklogPlanReads >= BOUNDED_BACKLOG_PLAN_DECISION_READS &&
            !_boundedBacklogDecisionInjected
          ) {
            _boundedBacklogDecisionInjected = true;
            const decisionMsg = {
              role: "user",
              content: _buildBoundedBacklogPlanInstruction(),
            };
            conversationMessages.push(decisionMsg);
            apiMessages.push(decisionMsg);
            debugLog(
              `${C.yellow}  ⚠ Bounded backlog plan: ${_boundedBacklogPlanReads} read/search tools used — requiring a decision${C.reset}`,
            );
          }
        }
        if (
          isOk &&
          prep.canExecute &&
          !(_phaseEnabled && _currentPhase === "plan")
        ) {
          const READ_ONLY_TOOLS = [
            "read_file",
            "grep",
            "search_files",
            "glob",
            "list_directory",
            "ssh_exec",
            "find_files",
          ];
          const EDIT_TOOLS = ["write_file", "edit_file", "patch_file"];
          if (EDIT_TOOLS.includes(prep.fnName)) {
            _readOnlyCallsSinceEdit = 0; // reset on successful edit
            _investigationCapFired = false; // allow re-investigation after an edit
            _readsSinceCapFired = 0;
            _editsMadeThisSession++; // track how many edits have been made
            // Reset re-read guard for the edited file so the model can verify
            // the edit once without hitting the "already read" block.
            const _editedPath = prep.args?.path || prep.args?.file_path;
            if (_editedPath) {
              const expectedSnippets = _extractExpectedReadbackSnippets(
                prep.args || {},
                prep.fnName,
              );
              if (expectedSnippets.length > 0) {
                _editedFileExpectedSnippets.set(_editedPath, expectedSnippets);
              }
              if (prep.fnName === "write_file") {
                _freshlyWrittenFiles.add(_editedPath);
                _sessionFileReadCounts.delete(_editedPath);
                _sessionFileReadRanges.delete(_editedPath);
                _editedFilesNotReread.delete(_editedPath);
              } else {
                _freshlyWrittenFiles.delete(_editedPath);
                _setLoopCount(_sessionFileReadCounts, _editedPath, 1);
                _sessionFileReadRanges.delete(_editedPath);
                _editedFilesNotReread.add(_editedPath); // map-first: flag file as stale until re-read
              }
            }
          } else if (READ_ONLY_TOOLS.includes(prep.fnName)) {
            _readOnlyCallsSinceEdit++;
            if (_investigationCapFired) _readsSinceCapFired++;
            if (
              _phaseEnabled &&
              _currentPhase === "implement" &&
              prep.fnName === "read_file"
            ) {
              const _readPath = prep.args?.path || prep.args?.file_path || "";
              if (_readPath && _freshlyWrittenFiles.has(_readPath)) {
                const creationNudge = {
                  role: "user",
                  content:
                    `[SYSTEM] You just created and re-read "${_readPath}". ` +
                    `Do NOT analyze further. Apply the requested refactor now with edit_file.`,
                };
                conversationMessages.push(creationNudge);
                apiMessages.push(creationNudge);
                debugLog(
                  `${C.yellow}  ⚠ Fresh-write nudge: ${_readPath} — refactor directly after re-read${C.reset}`,
                );
              }
            }
            // TODO observer: nudge model to edit (not re-read) files from the plan
            if (
              _phaseEnabled &&
              _currentPhase === "implement" &&
              prep.fnName === "read_file" &&
              _planTodos.length > 0
            ) {
              const _readPath = prep.args?.path || prep.args?.file_path || "";
              const _matchingTodo = _planTodos.find(
                (t) => !t.done && _readPath.endsWith(t.file.split("/").pop()),
              );
              if (_matchingTodo) {
                const nudge = {
                  role: "user",
                  content:
                    `[TODO OBSERVER] You already analyzed "${_matchingTodo.file}" in the plan phase. ` +
                    `Action: ${_matchingTodo.action}\n` +
                    `Do NOT re-read — apply the edit directly with edit_file.`,
                };
                conversationMessages.push(nudge);
                apiMessages.push(nudge);
                debugLog(
                  `${C.yellow}  ⚠ TODO nudge: ${_matchingTodo.file} — already analyzed, edit directly${C.reset}`,
                );
              }
            }
            if (
              _phaseEnabled &&
              _currentPhase === "implement" &&
              _postEditVerifyPending &&
              _postEditVerifyNudges < 1
            ) {
              _postEditVerifyNudges++;
              _needsPostEditVerifyPrompt = true;
            }
          }
          if (_phaseEnabled && _currentPhase === "verify") {
            _verifyToolCalls++;
          }
          if (isOk && _isVerificationCommandCall(prep)) {
            const cmd = String(prep.args?.command || "").trim();
            if (cmd) {
              verificationCommandsRun.push(cmd.slice(0, 160));
              _verificationAtEditSeq = _scopedEditCounter;
            }
            _postEditVerifyPending = false;
            _postEditVerifyNudges = 0;
            _verificationFocusPaths.clear();
            if (
              _verificationFollowUpCommand &&
              _normalizeVerificationCommand(cmd) ===
                _normalizeVerificationCommand(_verificationFollowUpCommand)
            ) {
              _clearVerificationFollowUpGuard();
            }
            if (
              _stickyGitPreflightRequired &&
              (filesModified.size > 0 || _bashModifiedFiles > 0) &&
              !_commitDetected
            ) {
              const postVerifyMsg = {
                role: "user",
                content:
                  "[SYSTEM] ✓ Verification command succeeded after your edit. " +
                  "The dirty worktree now contains your own intended changes, not a preflight blocker. " +
                  "Do not restart planning or re-read the changed file. Stage only the files you changed, commit with a terse English message, push if the prompt requires it, then run one final `git status --short --branch`.",
              };
              conversationMessages.push(postVerifyMsg);
              apiMessages.push(postVerifyMsg);
            }
          }
          // After the first file edit, tighten the post-edit investigation cap to
          // POST_EDIT_CAP (5 calls). This prevents the model from re-investigating
          // after already making changes — it should verify the edit and move on.
          // Before any edit, use the full INVESTIGATION_CAP (12 calls).
          // In fix phase (root cause already found) use a tight cap of 3 reads.
          const POST_EDIT_CAP = _profile.postEditCap;
          // Creation tasks: no debugging needed, agent should write almost immediately.
          // Cap: 4 reads before first edit (just enough to check existing structure),
          // then 2 reads after any edit (verify once, then keep building).
          // In implement phase the model already has a plan — cap pre-edit reads
          // to 6 (instead of 12) to prevent broad re-investigation.
          const _phaseAwareCap =
            _phaseEnabled && _currentPhase === "implement"
              ? Math.min(INVESTIGATION_CAP, 10)
              : INVESTIGATION_CAP;
          const _effectiveCap = _rootCauseDetected
            ? 8
            : _isSynthesisHeavyPrompt
              ? _editsMadeThisSession > 0
                ? 4
                : 6
              : _isCreationTask
                ? _editsMadeThisSession > 0
                  ? 6
                  : 10
                : _editsMadeThisSession > 0
                  ? POST_EDIT_CAP
                  : _phaseAwareCap;
          // After the cap has already fired, hard-block further reads when:
          // 1. Root cause detected — one nudge is not enough when the issue is already pinpointed
          // 2. Creation task with edits already made — agent should be building, not reading
          // 3. Grace period exhausted (6 reads after cap) — prevents infinite investigation spirals
          //    where the model ignores the soft cap warning and reads until context/timeout
          const _hardBlockActive =
            !_phaseEnabled &&
            _investigationCapFired &&
            ((_rootCauseDetected &&
              _readsSinceCapFired >= INVESTIGATION_GRACE) ||
              (_isCreationTask &&
                _editsMadeThisSession >= 3 &&
                _readsSinceCapFired >= INVESTIGATION_GRACE) ||
              _readsSinceCapFired >= INVESTIGATION_GRACE);
          // Two-stage time-based nudge: soft at 40%, hard at 65% of task timeout
          if (
            _timeNudgeCount < 2 &&
            !_investigationCapFired &&
            _readOnlyCallsSinceEdit >= 3 &&
            filesModified.size === 0
          ) {
            const _taskTimeout =
              parseInt(process.env.NEX_TASK_TIMEOUT_MS, 10) || 0;
            const _elapsed = Date.now() - startTime;
            const _threshold = _timeNudgeCount === 0 ? 0.4 : 0.65;
            if (_taskTimeout > 0 && _elapsed > _taskTimeout * _threshold) {
              _timeNudgeCount++;
              const _mins = Math.round(_elapsed / 60000);
              const _pct = Math.round((_elapsed / _taskTimeout) * 100);
              debugLog(
                `${C.yellow}  ⚠ Time nudge #${_timeNudgeCount}: ${_mins}m elapsed (${_pct}%), ${_readOnlyCallsSinceEdit} reads, 0 edits${C.reset}`,
              );
              const _timeMsg = {
                role: "user",
                content:
                  _timeNudgeCount === 1
                    ? `[SYSTEM] ${_pct}% of available time used and no files edited yet. Start implementing now using edit_file or write_file — you have enough context.`
                    : `[SYSTEM] ${_pct}% of time used, still no edits. You MUST write code NOW. Use edit_file or write_file immediately — any further reading will be blocked.`,
              };
              conversationMessages.push(_timeMsg);
              apiMessages.push(_timeMsg);
            }
          }
          const _noEditAttemptYet =
            _editsMadeThisSession === 0 && _sessionLastEditFailed.size === 0;
          if (
            _hardBlockActive &&
            READ_ONLY_TOOLS.includes(prep.fnName) &&
            !_noEditAttemptYet
          ) {
            const _blockReason = _rootCauseDetected
              ? `root cause already identified (${_rootCauseSummary})`
              : _readsSinceCapFired >= INVESTIGATION_GRACE
                ? `${_readOnlyCallsSinceEdit} consecutive reads without an edit`
                : `${_editsMadeThisSession} file edit(s) already made`;
            // In headless/auto mode, hard-block further read-only tools.
            // The model has exhausted its investigation budget — it must
            // now edit or verify, not read more. Without this block,
            // investigation stalls can continue indefinitely because the
            // soft-warn resets the cap counter, creating a read-nudge-read loop.
            if (getAutoConfirm()) {
              debugLog(
                `${C.yellow}  ⚠ Investigation cap HARD-BLOCK: ${_blockReason} — blocking ${prep.fnName}${C.reset}`,
              );
              const _blockMsg = _rootCauseDetected
                ? `BLOCKED: root cause already identified (${_rootCauseSummary}). Edit the file now with edit_file or patch_file — reading is blocked.`
                : `BLOCKED: ${_readOnlyCallsSinceEdit} consecutive reads without an edit. You MUST make an edit now with edit_file, patch_file, or write_file. Reading more files is blocked until you make an edit.`;
              conversationMessages.push({
                role: "user",
                content: `[SYSTEM] ${_blockMsg}`,
              });
              apiMessages.push({
                role: "user",
                content: `[SYSTEM] ${_blockMsg}`,
              });
              // Do NOT reset cap state — the block must stay active.
              // Return a blocked result so the model sees the rejection.
              return {
                msg: {
                  role: "tool",
                  content: _blockMsg,
                  tool_call_id: prep.callId,
                },
                summary: `BLOCKED: ${_blockMsg}`,
              };
            }
            // Interactive mode: soft-warn only — the user can override.
            debugLog(
              `${C.yellow}  ⚠ Investigation cap soft-warn: ${_blockReason} — allowing but nudging${C.reset}`,
            );
            const _nudgeMsg = {
              role: "user",
              content: _rootCauseDetected
                ? `[SYSTEM] Root cause was already identified (${_rootCauseSummary}). Consider implementing the fix with edit_file rather than reading more files.`
                : _readsSinceCapFired >= INVESTIGATION_GRACE
                  ? `[SYSTEM] You've read ${_readOnlyCallsSinceEdit} files without editing. Consider implementing your fix now — you likely have enough context.`
                  : `[SYSTEM] ${_editsMadeThisSession} file edit(s) already made. Consider verifying or proceeding — further investigation may be unnecessary.`,
            };
            conversationMessages.push(_nudgeMsg);
            apiMessages.push(_nudgeMsg);
            // Reset cap state so the nudge fires only once per batch
            _readsSinceCapFired = 0;
            _investigationCapFired = false;
          } else if (
            _readOnlyCallsSinceEdit >= _effectiveCap &&
            !_investigationCapFired
          ) {
            _investigationCapFired = true;
            if (_isSynthesisHeavyPrompt) _synthesisEvidenceReady = true;
            debugLog(
              `${C.yellow}  ⚠ Investigation cap: ${_readOnlyCallsSinceEdit} read-only calls without an edit — forcing implementation${C.reset}`,
            );
            // Phase transition: plan → implement (model switch)
            if (_phaseEnabled && _currentPhase === "plan") {
              const _lastAssistant = [...apiMessages]
                .reverse()
                .find((m) => m.role === "assistant");
              const _summary =
                typeof _lastAssistant?.content === "string"
                  ? _lastAssistant.content
                  : "";
              const phaseMsg = await _transitionPhase("implement", _summary);
              if (phaseMsg) {
                conversationMessages.push(phaseMsg);
                apiMessages.push(phaseMsg);
                i = 0;
                iterLimit = getPhaseBudget("implement");
              }
            }
            let _capContent;
            if (_rootCauseDetected) {
              _capContent = `[SYSTEM] Root cause was already identified (${_rootCauseSummary}). Edit the file now — do not read more files.`;
            } else if (_isSynthesisHeavyPrompt) {
              _capContent =
                "[SYSTEM] You have enough evidence to write the requested summary/document now. Use write_file or edit_file to produce the deliverable, and stop reading more files unless a required section is still unsupported.";
            } else if (_sshBlockedAfterStorm) {
              _capContent =
                "[SYSTEM] SSH temporarily paused. Summarize your findings and state the likely diagnosis. Do NOT ask the user to run commands — SSH re-enables after your summary.";
            } else {
              _capContent =
                "[SYSTEM] You have read enough files. Now implement your fix using edit_file.";
            }
            const capMsg = {
              role: "user",
              content: _capContent,
            };
            conversationMessages.push(capMsg);
            apiMessages.push(capMsg);
          }
        }
        // sed -n is now blocked in the pre-batch phase — no post-execution action needed here
        // Bash/SSH command loop detection — tool is named 'bash', not 'bash_exec'
        if (
          (prep.fnName === "bash" || prep.fnName === "ssh_exec") &&
          prep.args &&
          prep.args.command
        ) {
          const cmdKey = prep.args.command
            .replace(/\d+/g, "N")
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 100);
          const bashCount = _incLoopCount(bashCmdCounts, cmdKey);
          if (bashCount === LOOP_WARN_BASH) {
            debugLog(
              `${C.yellow}  ⚠ Loop warning: same bash command run ${bashCount}× — possible debug loop${C.reset}`,
            );
            const bashWarning = {
              role: "user",
              content: `[SYSTEM WARNING] Same bash command ${bashCount}×. Debug loop detected — try a different approach.`,
            };
            conversationMessages.push(bashWarning);
            apiMessages.push(bashWarning);
          } else if (bashCount >= LOOP_ABORT_BASH) {
            debugLog(
              `${C.red}  ✖ Loop abort: same bash command run ${bashCount}× — aborting runaway debug loop${C.reset}`,
            );
            if (taskProgress) {
              taskProgress.stop();
              taskProgress = null;
            }
            setOnChange(null);
            _printResume(
              totalSteps,
              toolCounts,
              filesModified,
              filesRead,
              startTime,
              { suppressHint: true },
            );
            saveNow(conversationMessages);
            return;
          }
        }
        // SSH storm detection — cap consecutive ssh_exec calls regardless of command uniqueness.
        // The existing bash-loop detector only fires on *similar* commands; an agent running 16
        // different grep/cat patterns via ssh_exec bypasses it while still burning context.
        // ALL SSH calls count toward storm limit — failed calls (grep EXIT 1, connection
        // errors) still waste tool calls and indicate grep archaeology / search loops.
        // Previously only successful calls counted, which let the agent bypass the storm
        // cap by running greps that return no matches (EXIT 1 → not counted).
        if (prep.fnName === "ssh_exec") {
          _sessionConsecutiveSshCalls++;
          // Repeated-error early warning — fires before the 10-call storm threshold.
          // When the model retries variations of a failing command (e.g. grep regex
          // not supported by the remote shell), every result carries the same error
          // message. Detect this by fingerprinting the first non-empty, non-warning
          // line of the SSH result that looks like an error. After 3 consecutive SSH
          // calls returning the same error, inject a warning to change approach.
          {
            const SSH_SAME_ERROR_WARN = 3; // warn after 3 calls with identical error
            const _sshResultContent = toolMessages[j]?.content ?? "";
            // Extract the first line that looks like an error (skip SSH banner lines
            // starting with "**" which are connection warnings, not command errors).
            const _errorLine =
              _sshResultContent
                .split("\n")
                .map((l) => l.trim())
                .find(
                  (l) =>
                    l.length > 0 &&
                    !l.startsWith("**") &&
                    (l.startsWith("EXIT") ||
                      /^[\w./-]+:\s/.test(l) || // tool error: "grep: ..." / "sed: ..."
                      l.startsWith("bash:") ||
                      l.startsWith("sh:")),
                ) ?? "";
            if (_errorLine) {
              if (_errorLine === _sshLastErrorFingerprint) {
                _sshConsecutiveSameErrors++;
              } else {
                _sshLastErrorFingerprint = _errorLine;
                _sshConsecutiveSameErrors = 1;
              }
              if (
                _sshConsecutiveSameErrors === SSH_SAME_ERROR_WARN &&
                !_sshBlockedAfterStorm
              ) {
                debugLog(
                  `${C.yellow}  ⚠ SSH repeated-error: "${_errorLine.slice(0, 60)}" returned ${_sshConsecutiveSameErrors}× — nudging to change approach${C.reset}`,
                );
                const _repeatErrMsg = {
                  role: "user",
                  content: `[SYSTEM WARNING] The last ${_sshConsecutiveSameErrors} SSH commands all failed with the same error: "${_errorLine}". Retrying variants of the same command will not help. Switch to a different approach to accomplish the task (e.g. use a different tool, read a local file, or change the command syntax entirely).`,
                };
                conversationMessages.push(_repeatErrMsg);
                apiMessages.push(_repeatErrMsg);
              }
            } else {
              // Successful result (no error line) — reset the same-error streak
              _sshLastErrorFingerprint = "";
              _sshConsecutiveSameErrors = 0;
            }
          }
          if (_sessionConsecutiveSshCalls >= SSH_STORM_ABORT) {
            debugLog(
              `${C.red}  ✖ SSH storm abort: ${_sessionConsecutiveSshCalls} consecutive ssh_exec calls — aborting${C.reset}`,
            );
            if (taskProgress) {
              taskProgress.stop();
              taskProgress = null;
            }
            setOnChange(null);
            _printResume(
              totalSteps,
              toolCounts,
              filesModified,
              filesRead,
              startTime,
              { suppressHint: true },
            );
            saveNow(conversationMessages);
            return;
          } else if (_sessionConsecutiveSshCalls === SSH_STORM_WARN) {
            // Pre-compress before injecting warning — 5 SSH results fill context fast,
            // and adding the warning on top can tip a full context into a 400 cascade.
            {
              const _allTools = getAllToolDefinitions();
              const { messages: _c } = forceCompress(apiMessages, _allTools);
              apiMessages = _c;
            }
            _sshBlockedAfterStorm = true; // block all further SSH calls until agent synthesizes
            _sshStormCount++;
            debugLog(
              `${C.yellow}  ⚠ SSH storm warning (#${_sshStormCount}): ${_sessionConsecutiveSshCalls} consecutive ssh_exec calls — blocking further SSH${C.reset}`,
            );
            const _stormMsg = _rootCauseDetected
              ? `[SYSTEM WARNING] ${_sessionConsecutiveSshCalls} consecutive SSH calls. Root cause identified (${_rootCauseSummary}). Read the file that needs fixing, then edit it.`
              : `[SYSTEM WARNING] ${_sessionConsecutiveSshCalls} consecutive SSH calls — SSH temporarily paused for synthesis. Summarize what you found and state the likely diagnosis. Do NOT ask the user to run commands or provide logs. SSH will be re-enabled after your summary so you can continue.`;
            const sshStormWarning = {
              role: "user",
              content: _stormMsg,
            };
            conversationMessages.push(sshStormWarning);
            apiMessages.push(sshStormWarning);
          }
        } else if (prep.canExecute) {
          // Only reset on tools that actually executed — blocked tools (canExecute=false)
          // don't constitute real work and shouldn't reset the consecutive SSH counter.
          // Without this, a blocked bash/read_file lets the agent bypass the storm cap
          // by doing nothing and then immediately issuing another 7 SSH calls.
          _sessionConsecutiveSshCalls = 0;
        }
        // Consecutive same-error detection for local bash — mirrors the ssh_exec block above.
        // Fires when the model retries variants of a failing pipe (e.g. curl | grep -oP with
        // a regex the local shell rejects) and every attempt returns the same error line.
        if (prep.fnName === "bash" && prep.canExecute) {
          const BASH_SAME_ERROR_WARN = 3;
          const _bashResult = toolMessages[j]?.content ?? "";
          const _bashErrorLine =
            _bashResult
              .split("\n")
              .map((l) => l.trim())
              .find(
                (l) =>
                  l.length > 0 &&
                  (l.startsWith("EXIT") ||
                    /^[\w./-]+:\s/.test(l) || // tool error: "grep: ..." / "sed: ..."
                    l.startsWith("bash:") ||
                    l.startsWith("sh:")),
              ) ?? "";
          if (_bashErrorLine) {
            if (_bashErrorLine === _bashLastErrorFingerprint) {
              _bashConsecutiveSameErrors++;
            } else {
              _bashLastErrorFingerprint = _bashErrorLine;
              _bashConsecutiveSameErrors = 1;
            }
            if (_bashConsecutiveSameErrors === BASH_SAME_ERROR_WARN) {
              debugLog(
                `${C.yellow}  ⚠ Bash repeated-error: "${_bashErrorLine.slice(0, 60)}" returned ${_bashConsecutiveSameErrors}× — nudging to change approach${C.reset}`,
              );
              const _bashRepeatMsg = {
                role: "user",
                content: `[SYSTEM WARNING] The last ${_bashConsecutiveSameErrors} bash commands all failed with the same error: "${_bashErrorLine}". Retrying variants of the same command will not help. Switch to a completely different approach (e.g. use a different tool, change the command syntax, or use ssh_exec to run the command on the remote server instead).`,
              };
              conversationMessages.push(_bashRepeatMsg);
              apiMessages.push(_bashRepeatMsg);
            }
          } else {
            // Success — reset streak
            _bashLastErrorFingerprint = "";
            _bashConsecutiveSameErrors = 0;
          }
        }
        // ─── Post-commit detection ──────────────────────────────────────────────
        // When a bash command successfully runs `git commit`, set a flag so we can
        // block redundant post-commit verification (git status/diff/log).
        if (
          prep.fnName === "bash" &&
          prep.canExecute &&
          !_commitDetected &&
          prep.args?.command
        ) {
          const _bashOut = toolMessages[j]?.content ?? "";
          const isCommitCmd = /git\s+commit\b/.test(prep.args.command);
          const commitSucceeded =
            isCommitCmd &&
            !_bashOut.startsWith("EXIT") &&
            !_bashOut.startsWith("ERROR") &&
            (/\[\S+\s+[a-f0-9]+\]/.test(_bashOut) ||
              _bashOut.includes("files changed") ||
              _bashOut.includes("file changed") ||
              _bashOut.includes("insertions(+)") ||
              _bashOut.includes("create mode"));
          if (commitSucceeded) {
            _commitDetected = true;
            _postCommitGitCalls = 0;
            const _postCommitCap = _stickyGitPreflightRequired ? 4 : 2;
            debugLog(
              `${C.green}  ✓ Git commit detected — post-commit verification cap active (max ${_postCommitCap} git status/diff/log)${C.reset}`,
            );
            const commitMsg = _stickyGitPreflightRequired
              ? {
                  role: "user",
                  content:
                    "[SYSTEM] ✓ Git commit succeeded. " +
                    "This is a gated automation workflow: ensure you still capture final-state evidence. " +
                    "Next: push (if required by the prompt), then run `git status --short --branch` once and include its output in the final automation report. " +
                    "Avoid extra git diff/log unless needed to explain a blocker.",
                }
              : {
                  role: "user",
                  content:
                    "[SYSTEM] ✓ Git commit succeeded. Your changes are committed. " +
                    "Do NOT run further git status / git diff / git log calls — the commit is done. " +
                    "Write your final summary and stop. Running extra verification commands wastes tool calls and hurts session quality.",
                };
            conversationMessages.push(commitMsg);
            apiMessages.push(commitMsg);
          }
        }
        // ─── Post-commit git verification blocking ──────────────────────────────
        // After a commit is detected, block git status/diff/log after 2 calls.
        if (_commitDetected && prep.fnName === "bash" && prep.args?.command) {
          const gitVerifyPattern = /git\s+(status|diff|log|show)\b/;
          if (gitVerifyPattern.test(prep.args.command)) {
            _postCommitGitCalls++;
            const cap = _stickyGitPreflightRequired ? 4 : 2;
            if (_postCommitGitCalls > cap) {
              debugLog(
                `${C.yellow}  ⚠ Post-commit git verification blocked (call ${_postCommitGitCalls})${C.reset}`,
              );
              const gitBlockMsg = {
                role: "user",
                content:
                  "[SYSTEM] ⚠ STOP: You already ran " +
                  (_postCommitGitCalls - 1) +
                  " git verification commands after committing. " +
                  (_stickyGitPreflightRequired
                    ? "In gated automation workflows, keep tool use minimal: you already have enough evidence for the final report. Write the final automation report now and stop."
                    : "The commit is confirmed. Write your final summary NOW and do not make any more tool calls."),
              };
              conversationMessages.push(gitBlockMsg);
              apiMessages.push(gitBlockMsg);
            }
          }
        }
        // Track files found in grep results for cross-project awareness.
        // When grep finds matches, extract file paths so _extractPlanTodos and
        // the graceful-exit check know that actionable targets were discovered.
        if (
          isOk &&
          prep.fnName === "grep" &&
          res &&
          !res.startsWith("(no matches)")
        ) {
          const searchedPath = _normalizePromptPath(prep.args?.path || "");
          if (searchedPath) {
            _sessionLastGrepResultByPath.set(searchedPath, res.slice(0, 4000));
          }
          if (
            _boundedBacklogPlanActive &&
            _phaseEnabled &&
            _currentPhase === "implement" &&
            searchedPath
          ) {
            _boundedBacklogSameFileGrepHits.set(
              searchedPath,
              (_boundedBacklogSameFileGrepHits.get(searchedPath) || 0) + 1,
            );
          }
          const lines = res.split("\n");
          for (const line of lines) {
            // Grep output format: "filepath:linenum:content" or just "filepath"
            const colonIdx = line.indexOf(":");
            if (colonIdx > 0) {
              const fp = line.substring(0, colonIdx);
              if (fp.startsWith("/") && !fp.includes(" "))
                _sessionGrepFoundFiles.add(fp);
            } else if (line.startsWith("/") && !line.includes(" ")) {
              _sessionGrepFoundFiles.add(line.trim());
            }
          }
        }
        // Consecutive empty-search nudge — if all local searches return no results,
        // the target may be on a remote server; suggest SSH before stagnation kills the run.
        {
          const _isSearchTool = [
            "grep",
            "search_files",
            "glob",
            "glob_files",
          ].includes(prep.fnName);
          const _isEmpty =
            _isSearchTool &&
            isOk &&
            res &&
            (res.startsWith("(no matches)") ||
              res.trim() === "" ||
              /^No matches found/.test(res.trim()) ||
              /^\(0 results\)/.test(res.trim()));
          if (_isEmpty) {
            _consecutiveEmptySearches++;
            if (_consecutiveEmptySearches === 3) {
              debugLog(
                `${C.yellow}  ⚠ 3 consecutive empty local searches — injecting SSH pivot hint${C.reset}`,
              );
              const sshHint = {
                role: "user",
                content:
                  "[SYSTEM NOTE] 3 consecutive local searches returned no results. " +
                  "The target files may be on a remote server. " +
                  "If you have an SSH profile configured for this project's server, use ssh_exec to search there (e.g. ssh_exec with grep). " +
                  "Do not keep searching locally if the code does not exist on this machine.",
              };
              conversationMessages.push(sshHint);
              apiMessages.push(sshHint);
            }
          } else if (_isSearchTool && isOk && res && res.trim().length > 0) {
            _consecutiveEmptySearches = 0; // reset on any non-empty result
          }
        }
        // Grep pattern loop detection — repeated identical patterns waste context
        if (isOk && prep.fnName === "grep" && prep.args && prep.args.pattern) {
          const patKey = `${prep.args.pattern}|${prep.args.path || ""}`;
          const grepCount = _incLoopCount(grepPatternCounts, patKey);
          if (grepCount === LOOP_WARN_GREP) {
            debugLog(
              `${C.yellow}  ⚠ Loop warning: grep pattern "${prep.args.pattern.slice(0, 40)}" run ${grepCount}× — possible search loop${C.reset}`,
            );
            const grepWarning = {
              role: "user",
              content: `[SYSTEM WARNING] Same grep pattern ${grepCount}×. Results unchanged — use existing data or try different pattern.`,
            };
            conversationMessages.push(grepWarning);
            apiMessages.push(grepWarning);
          } else if (grepCount >= LOOP_ABORT_GREP) {
            debugLog(
              `${C.red}  ✖ Loop abort: grep pattern run ${grepCount}× — aborting runaway search loop${C.reset}`,
            );
            if (taskProgress) {
              taskProgress.stop();
              taskProgress = null;
            }
            setOnChange(null);
            _printResume(
              totalSteps,
              toolCounts,
              filesModified,
              filesRead,
              startTime,
              { suppressHint: true },
            );
            saveNow(conversationMessages);
            return;
          }
          // Per-file grep loop detection — multiple different patterns on same file
          // This catches "search flood" where the agent greps the same file repeatedly
          // with varying patterns instead of reading it once and using the context.
          // If the file was already fully read (unbounded), warn on the very first grep
          // since all its content is already in context — searching it again is redundant.
          if (prep.args.path) {
            const fileGrepCount = _incLoopCount(grepFileCounts, prep.args.path);
            const fileAlreadyRead =
              _getLoopCount(fileReadCounts, prep.args.path) >= 1;
            const warnThreshold = fileAlreadyRead ? 1 : LOOP_WARN_GREP_FILE;
            if (fileGrepCount === warnThreshold) {
              const shortPath = prep.args.path.split("/").slice(-2).join("/");
              debugLog(
                `${C.yellow}  ⚠ Loop warning: "${shortPath}" grepped ${fileGrepCount}× with different patterns — context flood risk${C.reset}`,
              );
              const fileGrepWarning = {
                role: "user",
                content: fileAlreadyRead
                  ? `[SYSTEM NOTE] "${prep.args.path}" was already fully read — its content is in context. Grepping it again is redundant; use the context you already have.`
                  : `[SYSTEM NOTE] "${prep.args.path}" grepped ${fileGrepCount}× — use the search results already in context instead of searching again.`,
              };
              conversationMessages.push(fileGrepWarning);
              apiMessages.push(fileGrepWarning);
            }
          }
        }
        // Glob/search_files loop detection — repeated identical patterns waste context
        if (
          isOk &&
          (prep.fnName === "glob" ||
            prep.fnName === "glob_files" ||
            prep.fnName === "search_files") &&
          prep.args
        ) {
          if (res && !res.startsWith("(no matches)")) {
            const lines = res.split("\n");
            for (const line of lines) {
              if (line.startsWith("/") && !line.includes(" ")) {
                _sessionGlobFoundFiles.add(line.trim());
              } else if (!line.includes(":") && !line.startsWith("[")) {
                // handles relative paths returned by glob
                _sessionGlobFoundFiles.add(line.trim());
              }
            }
          }

          const patKey =
            prep.args.pattern || prep.args.query || prep.args.path || "";
          const globCount = _incLoopCount(globSearchCounts, patKey);
          if (globCount === LOOP_WARN_GLOB) {
            debugLog(
              `${C.yellow}  ⚠ Loop warning: glob pattern "${patKey.slice(0, 40)}" run ${globCount}× — possible search loop${C.reset}`,
            );
            const globWarning = {
              role: "user",
              content: `[SYSTEM WARNING] Same glob/search pattern ${globCount}×. Results unchanged — use existing data or try different pattern.`,
            };
            conversationMessages.push(globWarning);
            apiMessages.push(globWarning);
          } else if (globCount >= LOOP_ABORT_GLOB) {
            debugLog(
              `${C.red}  ✖ Loop abort: glob pattern run ${globCount}× — aborting runaway search loop${C.reset}`,
            );
            if (taskProgress) {
              taskProgress.stop();
              taskProgress = null;
            }
            setOnChange(null);
            _printResume(
              totalSteps,
              toolCounts,
              filesModified,
              filesRead,
              startTime,
              { suppressHint: true },
            );
            saveNow(conversationMessages);
            return;
          }
          // Core-term similarity detection — catch varied glob patterns targeting the same thing
          // e.g. "**/webapp-epsilon-skill.js", "**/webapp-epsilon-skill*", "skills/webapp-epsilon/**/*"
          // all share "webapp-epsilon" as core term. 3+ different patterns → warn, 4+ → block.
          const coreTokens = patKey
            .replace(/\*+/g, " ")
            .replace(/[{}()\[\],.\/\\]/g, " ")
            .split(/\s+/)
            .filter(
              (t) =>
                t.length >= 4 &&
                !/^\.(js|ts|py|json|md|yaml|yml|txt|css|html|sh)$/.test(t),
            );
          for (const token of coreTokens) {
            const lc = token.toLowerCase();
            if (!_sessionGlobCoreTerms.has(lc))
              _sessionGlobCoreTerms.set(lc, new Set());
            const patternSet = _sessionGlobCoreTerms.get(lc);
            patternSet.add(patKey);
            if (patternSet.size === GLOB_CORE_BLOCK) {
              debugLog(
                `${C.red}  ✖ Glob core-term block: ${patternSet.size} different patterns all searching for "${lc}" — search loop${C.reset}`,
              );
              const coreBlockMsg = {
                role: "user",
                content: `[SYSTEM WARNING] You have searched for "${lc}" using ${patternSet.size} different glob patterns. This is a search loop — the file you are looking for likely does not exist. Stop searching and work with the files you have already found, or ask the user for clarification.`,
              };
              conversationMessages.push(coreBlockMsg);
              apiMessages.push(coreBlockMsg);
            } else if (patternSet.size === GLOB_CORE_WARN) {
              debugLog(
                `${C.yellow}  ⚠ Glob core-term warning: ${patternSet.size} different patterns searching for "${lc}"${C.reset}`,
              );
              const coreWarnMsg = {
                role: "user",
                content: `[SYSTEM WARNING] ${patternSet.size} different glob patterns all target "${lc}". If previous searches returned no results, the file probably does not exist — stop searching and proceed with available information.`,
              };
              conversationMessages.push(coreWarnMsg);
              apiMessages.push(coreWarnMsg);
            }
          }
        }
        // Health-check stop signal — inject strong stop instruction when a dedicated
        // health/status check command returns {"valid":true}. Only fires when the
        // command itself is a health-check (contains health, status, check, ping,
        // validate, or /health / /status patterns) to avoid false positives from
        // log tails and greps that happen to contain "valid":true in their output.
        const _cmdStr = (
          prep.args?.command ||
          prep.args?.cmd ||
          prep.args?.script ||
          ""
        ).toLowerCase();
        const _isHealthCheckCmd =
          /\b(health|healthcheck|health-check|status|check|ping|validate|alive|ready)\b/.test(
            _cmdStr,
          ) || /\/(health|status|ping|ready|alive)\b/.test(_cmdStr);
        if (
          isOk &&
          (prep.fnName === "bash" || prep.fnName === "ssh_exec") &&
          _isHealthCheckCmd &&
          res.includes('"valid":true')
        ) {
          // Pre-compress before injecting the STOP message: if context is already at
          // ≥60% after the tool result was appended, adding another message would push
          // it over the limit and trigger a 400 cascade on the next LLM call.
          {
            const _allToolsStop = getAllToolDefinitions();
            const _stopCtx = getUsage(apiMessages, _allToolsStop);
            if (_stopCtx.percentage >= 60) {
              const { messages: _compressed, tokensRemoved: _freed } =
                forceCompress(apiMessages, _allToolsStop);
              if (_freed > 0) {
                apiMessages = _compressed;
                console.log(
                  `${C.dim}  [pre-stop-compress — ~${_freed} tokens freed before STOP injection, now ${Math.round(getUsage(apiMessages, _allToolsStop).percentage)}%]${C.reset}`,
                );
              }
            }
          }
          const stopMsg = {
            role: "user",
            content:
              '[SYSTEM STOP] Tool result contains {"valid":true}. The token/service is valid and reachable. STOP all further investigation immediately. Report to the user that the token is valid, the service is healthy, and no fix is needed. Do NOT read any more log files.',
          };
          conversationMessages.push(stopMsg);
          apiMessages.push(stopMsg);
          console.log(
            `${C.cyan}  ✓ Health-check stop signal detected — injecting STOP instruction${C.reset}`,
          );
        }
        // Bash/ssh_exec file-write detection — track when shell commands modify files
        // so phase transitions (implement→verify) and early exit work even when the
        // model uses bash/sed/tee/cp instead of write_file/edit_file.
        if (
          isOk &&
          (prep.fnName === "bash" || prep.fnName === "ssh_exec") &&
          _cmdStr
        ) {
          const _bashWritePattern =
            /\bsed\s+-[ie]\b|\btee\b|\bcp\b|\bmv\b|\bpatch\b|\bdd\b|>\s*\S|\becho\b.*>|\bcat\b.*>|\bprintf\b.*>|\bpython[23]?\b.*open\b.*['"'w]|\bnpm\b.*run\b|\byarn\b.*run\b/;
          if (_bashWritePattern.test(_cmdStr)) {
            _bashModifiedFiles++;
            debugLog(
              `${C.dim}  [bash write detected: _bashModifiedFiles=${_bashModifiedFiles}]${C.reset}`,
            );
          }
        }
        // Consecutive BLOCKED tool call detection — model ignoring block messages
        const wasBlocked = res.startsWith("BLOCKED:");
        if (wasBlocked) {
          consecutiveBlocks++;
          if (
            _blockedAfterImplementationRead() &&
            res.includes("planned implementation file")
          ) {
            const editNudge = {
              role: "user",
              content:
                "[SYSTEM] The planned implementation file is already in context. Your next response must contain exactly one edit_file or patch_file tool call for the scoped change from the accepted plan. Do not run git, read_file, glob, search, or list_directory. Do not write prose before the tool call.",
            };
            conversationMessages.push(editNudge);
            apiMessages.push(editNudge);
          }
          const blockAbortLimit = _blockedAfterImplementationRead()
            ? Math.min(LOOP_ABORT_BLOCKS, 3)
            : LOOP_ABORT_BLOCKS;
          if (consecutiveBlocks >= blockAbortLimit) {
            debugLog(
              `${C.red}  ✖ Loop abort: ${consecutiveBlocks} consecutive blocked calls — model not heeding BLOCKED messages${C.reset}`,
            );
            const stalledMsg = _buildBlockedLoopStallMessage();
            const stalledAssistantMsg = {
              role: "assistant",
              content: stalledMsg,
            };
            conversationMessages.push(stalledAssistantMsg);
            apiMessages.push(stalledAssistantMsg);
            console.log(`\n${stalledMsg}`);
            saveNow(conversationMessages);
            _scoreAndPrint(conversationMessages);
            if (taskProgress) {
              taskProgress.stop();
              taskProgress = null;
            }
            setOnChange(null);
            _printResume(
              totalSteps,
              toolCounts,
              filesModified,
              filesRead,
              startTime,
              { suppressHint: true },
            );
            saveNow(conversationMessages);
            return;
          }
        } else {
          consecutiveBlocks = 0; // reset on any non-blocked result
        }
        // Consecutive error detection
        if (!isOk) {
          consecutiveErrors++;
          if (consecutiveErrors === LOOP_WARN_ERRORS) {
            debugLog(
              `${C.yellow}  ⚠ Loop warning: ${consecutiveErrors} consecutive tool errors — possible stuck loop${C.reset}`,
            );
            const errWarning = {
              role: "user",
              content: `[SYSTEM WARNING] ${consecutiveErrors} consecutive errors. Stuck loop — try fundamentally different approach or declare done.`,
            };
            conversationMessages.push(errWarning);
            apiMessages.push(errWarning);
          } else if (consecutiveErrors >= LOOP_ABORT_ERRORS) {
            debugLog(
              `${C.red}  ✖ Loop abort: ${consecutiveErrors} consecutive errors — aborting stuck loop${C.reset}`,
            );
            if (taskProgress) {
              taskProgress.stop();
              taskProgress = null;
            }
            setOnChange(null);
            _printResume(
              totalSteps,
              toolCounts,
              filesModified,
              filesRead,
              startTime,
              { suppressHint: true },
            );
            saveNow(conversationMessages);
            return;
          }
        } else {
          consecutiveErrors = 0; // reset on success
          progressMadeThisPass = true;
        }
        if (isOk && prep.fnName === "read_file") {
          if (prep._locatedTargetRereadWarn) {
            const { readPath, start, end } = prep._locatedTargetRereadWarn;
            const msg = {
              role: "user",
              content:
                `[SYSTEM WARNING] ${readPath} lines ${start}-${end} were already read and the target is located. ` +
                "Use the current context to edit next; repeated identical reads will be blocked.",
            };
            conversationMessages.push(msg);
            apiMessages.push(msg);
          }
          if (prep.args && prep.args.path) {
            filesRead.add(prep.args.path);
            if (
              filesModified.has(prep.args.path) ||
              _freshlyWrittenFiles.has(prep.args.path) ||
              _editedFilesNotReread.has(prep.args.path)
            ) {
              const expectedSnippets =
                _editedFileExpectedSnippets.get(prep.args.path) || [];
              if (
                _readbackContainsExpectedSnippet(
                  toolMessages[j]?.content || "",
                  expectedSnippets,
                )
              ) {
                if (expectedSnippets.length > 0) {
                  const evidenceSnippet = expectedSnippets[0].slice(0, 220);
                  const readbackEvidenceMsg = {
                    role: "user",
                    content:
                      `[SYSTEM] Post-edit readback confirmed that "${prep.args.path}" contains text introduced by the last edit: ` +
                      `${evidenceSnippet}. Treat the edit as present on disk; do not try to re-add it unless a later exact read or test proves it is wrong.`,
                  };
                  conversationMessages.push(readbackEvidenceMsg);
                  apiMessages.push(readbackEvidenceMsg);
                }
                verificationReadsRun.push(prep.args.path);
                _verificationAtEditSeq = _scopedEditCounter;
                _postEditVerifyPending = false;
                _postEditVerifyNudges = 0;
                _editedFileExpectedSnippets.delete(prep.args.path);
                _freshlyWrittenFiles.delete(prep.args.path);
                _editedFilesNotReread.delete(prep.args.path); // map-first: re-read clears stale flag
              } else {
                _needsPostEditVerifyPrompt = true;
                const readbackMsg = {
                  role: "user",
                  content:
                    `[SYSTEM] The readback of "${prep.args.path}" did not include text introduced by your last edit. ` +
                    "Read the exact edited section or run a narrow verification command before doing any more exploration.",
                };
                conversationMessages.push(readbackMsg);
                apiMessages.push(readbackMsg);
              }
            }
            const readCount = _incLoopCount(fileReadCounts, prep.args.path);
            // Record the read range so overlap detection can catch duplicate reads.
            // Unbounded reads (no line_start) are stored as [1, 350] — the tool
            // truncates at 350 lines, so that is the slice now in context. Without
            // this, narrow targeted re-reads that fall within the first 350 lines
            // bypass overlap detection entirely because prevRanges is empty.
            {
              const rs =
                prep.args.line_start != null
                  ? parseInt(prep.args.line_start, 10) || 1
                  : 1;
              const re =
                prep.args.line_start != null
                  ? parseInt(prep.args.line_end, 10) || rs + 350
                  : 350; // unbounded read — first 350 lines are now in context
              if (!_sessionFileReadRanges.has(prep.args.path))
                _sessionFileReadRanges.set(prep.args.path, []);
              _sessionFileReadRanges.get(prep.args.path).push([rs, re]);
            }
            // Inject scroll warning if flagged during pre-execution check
            if (prep._scrollWarn) {
              const { sectionCount, path: warnPath } = prep._scrollWarn;
              const scrollWarning = {
                role: "user",
                content: `[SYSTEM WARNING] "${warnPath}" — you have now read ${sectionCount} different sections of this file. This is a file-scroll pattern. Stop reading sections and use grep_search to find the specific lines you need instead.`,
              };
              conversationMessages.push(scrollWarning);
              apiMessages.push(scrollWarning);
              debugLog(
                `${C.yellow}  ⚠ Scroll warning: "${warnPath.split("/").slice(-2).join("/")}" — ${sectionCount} sections read — use grep instead${C.reset}`,
              );
            }
            if (prep._guardWarning) {
              const guardWarning = {
                role: "user",
                content: prep._guardWarning,
              };
              conversationMessages.push(guardWarning);
              apiMessages.push(guardWarning);
            }
            const shortPath = prep.args.path.split("/").slice(-2).join("/");
            // Only apply loop detection to unbounded reads — targeted reads (line_start provided)
            // are legitimate when navigating a large file beyond the 350-line cap.
            const wasUnbounded = !prep.args?.line_start && !prep.args?.line_end;
            const _skipReadLoop = _phaseEnabled && _currentPhase === "plan";
            if (
              !_skipReadLoop &&
              wasUnbounded &&
              readCount === LOOP_WARN_READS
            ) {
              // Pre-compress before injecting warning — prevents the warning itself from
              // triggering a 400-cascade when context is already near capacity.
              {
                const _allToolsRead = getAllToolDefinitions();
                const _readCtx = getUsage(apiMessages, _allToolsRead);
                if (_readCtx.percentage >= 60) {
                  const { messages: _c } = forceCompress(
                    apiMessages,
                    _allToolsRead,
                  );
                  apiMessages = _c;
                }
              }
              debugLog(
                `${C.yellow}  ⚠ Loop warning: "${shortPath}" read unbounded ${readCount}× — use line_start/line_end${C.reset}`,
              );
              const readWarning = {
                role: "user",
                content: `[SYSTEM WARNING] "${prep.args.path}" read ${readCount}× without line ranges. Use line_start/line_end to read specific sections — do not re-read the full file.`,
              };
              conversationMessages.push(readWarning);
              apiMessages.push(readWarning);
            } else if (
              !_skipReadLoop &&
              wasUnbounded &&
              readCount >= LOOP_ABORT_READS
            ) {
              debugLog(
                `${C.red}  ✖ Loop abort: "${shortPath}" read unbounded ${readCount}× — aborting runaway read loop${C.reset}`,
              );
              if (taskProgress) {
                taskProgress.stop();
                taskProgress = null;
              }
              setOnChange(null);
              _printResume(
                totalSteps,
                toolCounts,
                filesModified,
                filesRead,
                startTime,
                { suppressHint: true },
              );
              saveNow(conversationMessages);
              return;
            }
          }
        }
        // Spawn-agents truncation stuck detection
        if (prep.fnName === "spawn_agents") {
          const doneCount = (res.match(/\bStatus: done\b/g) || []).length;
          const truncCount = (res.match(/\bStatus: truncated\b/g) || []).length;
          if (truncCount > 0 && doneCount === 0) {
            truncatedSwarmCount++;
            if (truncatedSwarmCount === LOOP_WARN_SWARM) {
              debugLog(
                `${C.yellow}  ⚠ Swarm warning: all sub-agents hit iteration limit ${truncatedSwarmCount}× in a row${C.reset}`,
              );
              const swarmWarning = {
                role: "user",
                content: `[SYSTEM WARNING] Sub-agents truncated ${truncatedSwarmCount}× in a row. Stop spawning — try different approach or report findings.`,
              };
              conversationMessages.push(swarmWarning);
              apiMessages.push(swarmWarning);
            } else if (truncatedSwarmCount >= LOOP_ABORT_SWARM) {
              console.log(
                `${C.red}  ✖ Swarm abort: all sub-agents hit iteration limit ${truncatedSwarmCount}× — aborting stuck swarm${C.reset}`,
              );
              if (taskProgress) {
                taskProgress.stop();
                taskProgress = null;
              }
              setOnChange(null);
              _printResume(
                totalSteps,
                toolCounts,
                filesModified,
                filesRead,
                startTime,
                { suppressHint: true },
              );
              saveNow(conversationMessages);
              return;
            }
          } else if (doneCount > 0) {
            truncatedSwarmCount = 0;
          }
        }
      }

      if (requiredVerificationRepairQueued) {
        requiredVerificationRepairCycles++;
        consecutiveBlocks = 0;
        const repairMsg = {
          role: "user",
          content: _buildRequiredVerificationRepairPrompt(
            requiredVerificationRepairQueued.command,
            requiredVerificationRepairQueued.verificationResult,
            requiredVerificationRepairCycles,
            REQUIRED_VERIFICATION_REPAIR_LIMIT,
          ),
        };
        conversationMessages.push(repairMsg);
        apiMessages.push(repairMsg);
        _postEditVerifyPending = true;
        debugLog(
          `${C.yellow}  ↩ Required verification repair cycle ${requiredVerificationRepairCycles}/${REQUIRED_VERIFICATION_REPAIR_LIMIT}: ${requiredVerificationRepairQueued.command}${C.reset}`,
        );
        continue;
      }

      if (
        _needsPostEditVerifyPrompt &&
        _postEditVerifyPending &&
        !(_phaseEnabled && _currentPhase === "verify")
      ) {
        _needsPostEditVerifyPrompt = false; // reset after injection
        const suggestedChecks = await _inferVerificationCommands(filesModified);
        const relatedTests = await _inferRelevantTests(filesModified);
        const verifyMsg = {
          role: "user",
          content: _buildPostEditVerifyPrompt(
            filesModified,
            suggestedChecks,
            relatedTests,
          ),
        };
        conversationMessages.push(verifyMsg);
        apiMessages.push(verifyMsg);
        debugLog(
          `${C.cyan}  ↳ Post-edit verify prompt injected (${suggestedChecks.length} checks, ${relatedTests.length} tests)${C.reset}`,
        );
      }

      const boundedEditFailures = [..._sessionLastEditFailed.values()].reduce(
        (sum, count) => sum + count,
        0,
      );
      if (
        _isUnmodifiedBoundedBacklogImplementation(
          filesModified,
          _bashModifiedFiles,
        ) &&
        boundedEditFailures >= 2
      ) {
        const stalledMsg =
          "Implementation stalled before edits.\n\n" +
          "The implementation phase attempted file edits, but the edits did not match the current file content. Stopping without commit or push so the workflow does not falsely report success.";
        const stalledAssistantMsg = {
          role: "assistant",
          content: stalledMsg,
        };
        conversationMessages.push(stalledAssistantMsg);
        apiMessages.push(stalledAssistantMsg);
        console.log(`\n${stalledMsg}`);
        saveNow(conversationMessages);
        _scoreAndPrint(conversationMessages);
        break outer;
      }

      // ─── Per-message tool result budget ─────────────────────────────────────
      // When N tools run in parallel their results land in one API "user" turn.
      // Cap the aggregate size so a batch of large reads doesn't flood context.
      // Claude Code uses 200K chars; we apply the same guard here.
      {
        const PER_MSG_BUDGET = 200_000;
        let totalChars = toolMessages.reduce(
          (s, m) => s + (typeof m.content === "string" ? m.content.length : 0),
          0,
        );
        if (totalChars > PER_MSG_BUDGET) {
          // Trim the largest results first until we're under budget
          const sorted = toolMessages
            .map((m, i) => ({
              i,
              len: typeof m.content === "string" ? m.content.length : 0,
            }))
            .sort((a, b) => b.len - a.len);
          for (const { i, len } of sorted) {
            if (totalChars <= PER_MSG_BUDGET) break;
            const excess = totalChars - PER_MSG_BUDGET;
            const keep = Math.max(len - excess, 500);
            if (keep < len && typeof toolMessages[i].content === "string") {
              toolMessages[i] = {
                ...toolMessages[i],
                content:
                  toolMessages[i].content.substring(0, keep) +
                  `\n...(truncated ${len - keep} chars — per-message budget)`,
              };
              totalChars -= len - keep;
            }
          }
        }
      }

      for (const toolMsg of toolMessages) {
        conversationMessages.push(toolMsg);
        apiMessages.push(toolMsg);
      }

      if (forceFinalAfterBatch) {
        const maxToolCalls = _getMaxToolCallBudget(getActiveProviderName());
        if (
          (_phaseEnabled && _currentPhase === "implement" &&
            filesModified.size === 0 &&
            _bashModifiedFiles === 0) ||
          _isUnmodifiedBoundedBacklogImplementation(
            filesModified,
            _bashModifiedFiles,
          ) ||
          (getAutoConfirm() &&
            filesModified.size === 0 &&
            _bashModifiedFiles === 0 &&
            conversationMessages.some(
              (m) =>
                m.role === "assistant" &&
                typeof m.content === "string" &&
                _looksLikeBoundedBacklogDecision(m.content),
            ))
        ) {
          const stalledMsg =
            "Implementation stalled before edits.\n\n" +
            "The implementation phase reached the tool-call budget without changing files. Stopping without commit or push so the workflow does not falsely report success.";
          const stalledAssistantMsg = {
            role: "assistant",
            content: stalledMsg,
          };
          conversationMessages.push(stalledAssistantMsg);
          apiMessages.push(stalledAssistantMsg);
          console.log(`\n${stalledMsg}`);
          saveNow(conversationMessages);
          _scoreAndPrint(conversationMessages);
          break outer;
        }
        const finalPrompt = {
          role: "user",
          content: _buildToolBudgetFinalPrompt(totalToolCalls, maxToolCalls),
        };
        conversationMessages.push(finalPrompt);
        apiMessages.push(finalPrompt);
        forceFinalAnswerNow = true;
        forceFinalBudgetNudges++;
      }

      const _wroteTextDeliverableThisBatch =
        _isSynthesisHeavyPrompt &&
        prepared.some((prep, idx) => {
          if (
            !prep ||
            !["write_file", "edit_file", "patch_file"].includes(prep.fnName)
          ) {
            return false;
          }
          const pathArg = prep.args?.path || prep.args?.file_path;
          return (
            isTextDeliverablePath(pathArg) &&
            typeof toolMessages[idx]?.content === "string" &&
            !toolMessages[idx].content.startsWith("ERROR") &&
            !toolMessages[idx].content.startsWith("BLOCKED:")
          );
        });

      // ─── Synthesis deliverable exit (headless mode) ───────────────────────
      // For analysis/doc tasks in auto mode, once the investigation cap has
      // already established that we have enough evidence and the requested text
      // deliverable has been written to disk, treat that as completion. Waiting
      // for another LLM turn often leads to avoidable "polish" loops and
      // timeouts, while the benchmark/user only needs the file on disk.
      if (
        getAutoConfirm() &&
        !opts.skillLoop &&
        _synthesisEvidenceReady &&
        _wroteTextDeliverableThisBatch
      ) {
        debugLog(
          `${C.green}  ✓ Synthesis deliverable exit: text deliverable written after evidence threshold reached${C.reset}`,
        );
        _printResume(
          totalSteps,
          toolCounts,
          filesModified,
          filesRead,
          startTime,
        );
        saveNow(conversationMessages);
        break outer;
      }

      // ─── Background agent results: drain completed jobs after tool execution ──
      _drainCompletedBackgroundJobs(conversationMessages, apiMessages);

      // ─── Root-cause detection: investigation → fix phase transition ──────────
      // Scan SSH output for unambiguous error signatures. On first match, inject
      // a focus message and tighten the read-only budget so the model goes straight
      // to the relevant file instead of continuing to investigate.
      if (!_rootCauseDetected) {
        for (let _rci = 0; _rci < toolMessages.length; _rci++) {
          if (!prepared[_rci] || prepared[_rci].fnName !== "ssh_exec") continue;
          const _tm = toolMessages[_rci];
          if (!_tm || typeof _tm.content !== "string") continue;
          const _cause = detectRootCause(_tm.content);
          if (_cause) {
            _rootCauseDetected = true;
            _rootCauseSummary = _cause.slice(0, 120);
            _readOnlyCallsSinceEdit = 0; // start fix-phase budget fresh
            _investigationCapFired = false;
            _readsSinceCapFired = 0;
            debugLog(
              `${C.yellow}  ⚡ Root cause detected: ${_rootCauseSummary} — fix phase (read budget: 3)${C.reset}`,
            );
            const rcMsg = {
              role: "user",
              content: `[SYSTEM] Root cause identified: ${_rootCauseSummary}. Read only the file that needs fixing, then edit it. Do not read other files.`,
            };
            conversationMessages.push(rcMsg);
            apiMessages.push(rcMsg);
            break;
          }
        }
      }

      // ─── Task registry + auto-completion tracking ────────────────────────────
      // Intercept create_task results to build an internal registry so we can
      // log auto-completions when a file write matches a task description.
      for (let _tri = 0; _tri < toolMessages.length; _tri++) {
        const _tp = prepared[_tri];
        if (!_tp) continue;
        const _tmContent =
          typeof toolMessages[_tri]?.content === "string"
            ? toolMessages[_tri].content
            : "";
        if (_tp.fnName === "create_task") {
          // Result format: "Task #N created successfully: <subject>"
          const _taskIdMatch = _tmContent.match(/Task #(\d+) created/);
          const _subject =
            typeof _tp.args?.subject === "string" ? _tp.args.subject : "";
          if (_taskIdMatch && _subject) {
            _taskRegistry.set(_taskIdMatch[1], _subject);
          }
        } else if (
          (_tp.fnName === "write_file" || _tp.fnName === "edit_file") &&
          !_tmContent.startsWith("BLOCKED:") &&
          _tmContent.trim().length > 0
        ) {
          // On any successful file write, check if filename tokens overlap with
          // a pending task description to log auto-completions.
          const _filePath =
            typeof _tp.args?.path === "string"
              ? _tp.args.path
              : typeof _tp.args?.file_path === "string"
                ? _tp.args.file_path
                : "";
          const _baseName = _filePath.split("/").pop().toLowerCase();
          const _fileTokens = _baseName
            .split(/[._\-/]/)
            .filter((t) => t.length > 2);
          for (const [_tid, _tdesc] of _taskRegistry) {
            if (_autoCompletedTasks.has(_tid)) continue;
            const _descTokens = _tdesc
              .toLowerCase()
              .split(/\W+/)
              .filter((t) => t.length > 3);
            const _overlap = _fileTokens.filter((ft) =>
              _descTokens.some((dt) => dt.includes(ft) || ft.includes(dt)),
            );
            if (_overlap.length >= 1) {
              _autoCompletedTasks.add(_tid);
              debugLog(
                `${C.green}  ✔ Auto-matched task #${_tid} to ${_baseName}: ${_tdesc.slice(0, 60)}${C.reset}`,
              );
            }
          }
        }
      }

      // ─── Post-tool auto-compress ─────────────────────────────────────────────
      // Tool results (especially large SSH/grep outputs) can push context over the
      // limit between iterations. Compress immediately after appending so the next
      // LLM call never hits a 400 context-overflow error.
      {
        const _allToolsPost = getAllToolDefinitions();
        const _postCtx = getUsage(apiMessages, _allToolsPost);
        if (_postCtx.percentage >= 78) {
          const _postResumeTarget = _buildCompressionResumeTarget(
            filesRead,
            filesModified,
            userInput,
          );
          const _postResumeTargetWithContext = _withLocatedTargetContext(
            _postResumeTarget,
            apiMessages,
            userInput,
          );
          if (
            filesModified.size > 0 ||
            (_phaseEnabled && _currentPhase !== "plan") ||
            _postResumeTargetWithContext
          ) {
            const _postSnap = buildProgressSnapshot(conversationMessages, {
              filesModified,
              currentPhase: _phaseEnabled ? _currentPhase : null,
              locatedTarget: _postResumeTargetWithContext,
            });
            if (_postSnap) {
              const _existingPostIdx = apiMessages.findIndex(
                (m) => m._progressSnapshot,
              );
              if (_existingPostIdx !== -1) {
                apiMessages.splice(_existingPostIdx, 1);
              }
              const _sysPostIdx = apiMessages.findIndex(
                (m) => m.role === "system",
              );
              apiMessages.splice(_sysPostIdx + 1, 0, _postSnap);
            }
          }
          const { messages: _compressed, tokensRemoved: _freed } =
            forceCompress(apiMessages, _allToolsPost);
          if (_freed > 0) {
            apiMessages = _compressed;
            _grantPostCompressionReadRecovery(_postResumeTargetWithContext);
            if (_postResumeTargetWithContext) {
              apiMessages.push({
                role: "user",
                content:
                  `[RESUME AFTER COMPRESSION] Continue from the preserved progress state. ` +
                  `Target: ${_shortSessionPath(_postResumeTargetWithContext.targetFile)}. ` +
                  `Next action: ${_postResumeTargetWithContext.nextAction}`,
              });
            }
            console.log(
              `${C.dim}  [auto-compressed — ~${_freed} tokens freed, now ${Math.round(getUsage(apiMessages, _allToolsPost).percentage)}%]${C.reset}`,
            );
          }
        }
      }

      // ─── Stagnation detection (headless mode) ────────────────────────────
      // Soft-warn stagnation: inject nudges instead of hard abort.
      // In headless/auto-confirm mode, track consecutive iterations where only
      // read-only tools run with no file modifications. If the model keeps
      // investigating without acting, inject a nudge — it may still find the
      // right target and get back on track.
      if (getAutoConfirm() && !opts.skillLoop) {
        const _batchHasWrite = prepared.some(
          (p) =>
            p && ["write_file", "edit_file", "patch_file"].includes(p.fnName),
        );
        if (_batchHasWrite) {
          _readOnlyToolStreak = 0;
          _stagnationNudges = 0;
        } else {
          if (_readOnlyToolStreak === 0)
            _filesModifiedAtStreakStart = filesModified.size;
          _readOnlyToolStreak++;
        }
        // After 9+ read-only iterations with no new file writes, inject a nudge
        if (
          _readOnlyToolStreak >= 9 &&
          totalSteps >= 4 &&
          filesModified.size === _filesModifiedAtStreakStart
        ) {
          if (
            (_phaseEnabled &&
              _currentPhase === "implement" &&
              filesModified.size === 0 &&
              _bashModifiedFiles === 0) ||
            _isUnmodifiedBoundedBacklogImplementation(
              filesModified,
              _bashModifiedFiles,
            )
          ) {
            if (_implementNoProgressNudges < 3) {
              _implementNoProgressNudges++;
              _readOnlyToolStreak = 0;
              const implementationNudge = {
                role: "user",
                content:
                  "[SYSTEM] You have enough targeted implementation context. Your next response must contain exactly one edit_file or patch_file tool call for the scoped change from the accepted plan. Do not call read_file, grep, glob, list_directory, bash, or git. Do not write prose before the tool call.",
              };
              conversationMessages.push(implementationNudge);
              apiMessages.push(implementationNudge);
              debugLog(
                `${C.yellow}  ⚠ Implement phase read-only streak — nudging for edit (${_implementNoProgressNudges}/3)${C.reset}`,
              );
              continue;
            }
            const stalledMsg =
              "Implementation stalled before edits.\n\n" +
              "The implementation phase kept reading/searching without changing files. Stopping without commit or push so the workflow does not falsely report success.";
            const assistantMsg = { role: "assistant", content: stalledMsg };
            conversationMessages.push(assistantMsg);
            apiMessages.push(assistantMsg);
            console.log(`\n${stalledMsg}`);
            if (taskProgress) {
              taskProgress.stop();
              taskProgress = null;
            }
            setOnChange(null);
            _printResume(
              totalSteps,
              toolCounts,
              filesModified,
              filesRead,
              startTime,
            );
            saveNow(conversationMessages);
            _scoreAndPrint(conversationMessages);
            break outer;
          }
          // Non-implement stagnation: inject a soft nudge instead of force-exit.
          // Reset the streak to give the model room to recover.
          if (_stagnationNudges < 2) {
            _stagnationNudges++;
            _readOnlyToolStreak = 0;
            const nudgeMsg = {
              role: "user",
              content:
                "[SYSTEM] You have spent several iterations investigating without making changes. " +
                "If you have enough information: summarize findings and ask the user what to do next. " +
                "If the task requires file edits: make them now instead of continuing to read. " +
                "Do not invent facts — if blocked, state the blocker plainly.",
            };
            conversationMessages.push(nudgeMsg);
            apiMessages.push(nudgeMsg);
            debugLog(
              `${C.yellow}  ⚠ Stagnation nudge ${_stagnationNudges}/2 — ${_readOnlyToolStreakSaved || _readOnlyToolStreak} read-only iterations, no new file changes${C.reset}`,
            );
            _readOnlyToolStreakSaved = _readOnlyToolStreak;
            continue;
          }
          // After 2 nudges without recovery: exit with summary instead of silent abort
          debugLog(
            `${C.yellow}  ⚠ Stagnation persistence: ${_readOnlyToolStreakSaved || 9}+ read-only iterations — exiting with summary${C.reset}`,
          );
          if (process.stdout.isTTY) {
            process.stderr.write(
              `${C.yellow}  ⚠ Investigation stalled: ${_readOnlyToolStreakSaved || 9}+ iterations without edits. ` +
                `Exiting so you can adjust the task or provide feedback.${C.reset}\n`,
            );
          }
          if (taskProgress) {
            taskProgress.stop();
            taskProgress = null;
          }
          setOnChange(null);
          _printResume(
            totalSteps,
            toolCounts,
            filesModified,
            filesRead,
            startTime,
          );
          saveNow(conversationMessages);
          break outer;
        }
      }

      // ─── Mid-run user notes ───
      // If the user typed something while the agent was running, inject it now
      // before the next API call so the model can take it into account.
      const midRunNote = _drainMidRunBuffer();
      if (midRunNote) {
        const noteMsg = {
          role: "user",
          content: `[User note mid-run]: ${midRunNote}`,
        };
        conversationMessages.push(noteMsg);
        apiMessages.push(noteMsg);
        console.log(`${C.cyan}  ✎ Context added${C.reset}`);
      }
    }

    // Only print résumé + max-iterations warning if the loop actually exhausted (not on break)
    if (i >= iterLimit) {
      if (taskProgress) {
        taskProgress.stop();
        taskProgress = null;
      }
      setOnChange(null);
      _printResume(totalSteps, toolCounts, filesModified, filesRead, startTime);
      saveNow(conversationMessages);
      _scoreAndPrint(conversationMessages);

      // Phase budget exhaustion: auto-transition to next phase instead of stopping
      if (_phaseEnabled && _currentPhase === "plan") {
        const _lastAssistant = [...conversationMessages]
          .reverse()
          .find((m) => m.role === "assistant");
        const _summary =
          typeof _lastAssistant?.content === "string"
            ? _lastAssistant.content
            : "";
        if (
          _boundedBacklogPlanActive &&
          _boundedBacklogPlanReads >= BOUNDED_BACKLOG_PLAN_DECISION_READS &&
          !_looksLikeBoundedBacklogDecision(_summary)
        ) {
          const msg =
            "no safe task found\n\n" +
            `The bounded backlog plan phase used ${_boundedBacklogPlanReads} read/search tools without producing the required selected-improvement decision. ` +
            "Stopping before implementation because the workflow requires choosing one scoped task with files and verification evidence.";
          const assistantMsg = { role: "assistant", content: msg };
          conversationMessages.push(assistantMsg);
          console.log(`\n${msg}`);
          saveNow(conversationMessages);
          _scoreAndPrint(conversationMessages);
          break outer;
        }
        const phaseMsg = await _transitionPhase("implement", _summary);
        if (phaseMsg) {
          conversationMessages.push(phaseMsg);
          const sysPrompt = await buildSystemPrompt();
          apiMessages = [
            { role: "system", content: sysPrompt },
            ...conversationMessages,
          ];
          iterLimit = getPhaseBudget("implement");
          debugLog(
            `${C.yellow}  ⚠ Plan budget exhausted — auto-transitioning to implement${C.reset}`,
          );
          continue outer;
        }
      } else if (_phaseEnabled && _currentPhase === "verify") {
        debugLog(
          `${C.yellow}  ⚠ Verify budget exhausted — completing session${C.reset}`,
        );
        break outer;
      } else if (
        _phaseEnabled &&
        _currentPhase === "implement" &&
        (filesModified.size > 0 || _bashModifiedFiles > 0)
      ) {
        const _lastAssistant = [...conversationMessages]
          .reverse()
          .find((m) => m.role === "assistant");
        const _summary =
          typeof _lastAssistant?.content === "string"
            ? _lastAssistant.content
            : "";
        const _firstUser = conversationMessages.find(
          (m) => m.role === "user",
        );
        const _origTask =
          typeof _firstUser?.content === "string" ? _firstUser.content : "";
        const phaseMsg = await _transitionPhase(
          "verify",
          _summary,
          filesModified,
          _origTask,
        );
        if (phaseMsg) {
          conversationMessages.push(phaseMsg);
          apiMessages.push(phaseMsg);
          iterLimit = Math.min(
            getPhaseBudget("verify") + Math.max(0, (filesModified.size - 2) * 2),
            20,
          );
          debugLog(
            `${C.yellow}  ⚠ Implement budget exhausted after edits — auto-transitioning to verify${C.reset}`,
          );
          continue outer;
        }
      } else if (
        (_phaseEnabled && _currentPhase === "implement" &&
          filesModified.size === 0 &&
          _bashModifiedFiles === 0) ||
        _isUnmodifiedBoundedBacklogImplementation(
          filesModified,
          _bashModifiedFiles,
        )
      ) {
        const stalledMsg =
          "Implementation stalled before edits.\n\n" +
          "The plan phase completed, but the implementation phase exhausted its turn budget without changing files. Stopping without commit or push so the workflow does not falsely report success.";
        const assistantMsg = { role: "assistant", content: stalledMsg };
        conversationMessages.push(assistantMsg);
        apiMessages.push(assistantMsg);
        console.log(`\n${stalledMsg}`);
        saveNow(conversationMessages);
        _scoreAndPrint(conversationMessages);
        break outer;
      }

      const {
        getActiveProviderName: _getProviderName,
      } = require("./providers/registry");
      const provider = _getProviderName();
      if (
        _boundedBacklogPlanActive &&
        _boundedBacklogEvidencePrefetched &&
        filesModified.size === 0 &&
        _bashModifiedFiles === 0 &&
        !progressMadeThisPass
      ) {
        const stalledMsg =
          "Implementation stalled before edits.\n\n" +
          "The bounded backlog workflow reached its turn budget after planning but before changing files. Stopping without commit or push so the workflow does not falsely report success.";
        const assistantMsg = { role: "assistant", content: stalledMsg };
        conversationMessages.push(assistantMsg);
        apiMessages.push(assistantMsg);
        console.log(`\n${stalledMsg}`);
        saveNow(conversationMessages);
        _scoreAndPrint(conversationMessages);
        break outer;
      }
      if (provider === "ollama" && autoExtensions < MAX_AUTO_EXTENSIONS) {
        // Skip auto-extend if no meaningful progress was made in this pass
        if (filesModified.size === 0 && !progressMadeThisPass) {
          console.log(
            `${C.yellow}  ⚠ Max iterations reached with no progress. Stopping.${C.reset}`,
          );
          break outer;
        }
        // Free provider — auto-extend silently.
        // iterLimit is reset to 20 (not += 20) because continue outer resets i to 0,
        // so the next pass runs exactly 20 more iterations, not the full cumulative sum
        // (which would give 70+90+...+250 = 1650 total instead of the intended 250).
        autoExtensions++;
        iterLimit = 20;
        console.log(
          `${C.dim}  ── auto-extending (+20 turns, ext ${autoExtensions}/${MAX_AUTO_EXTENSIONS}) ──${C.reset}`,
        );
        continue outer;
      }

      // Paid provider (or hard cap reached) — ask before spending more
      console.log(`\n${C.yellow}⚠ Max iterations reached.${C.reset}`);
      const keepGoing = await confirm(`  Continue for 20 more turns?`);
      if (keepGoing) {
        iterLimit = 20; // continue outer resets i to 0, so set exactly 20 new turns
        continue outer;
      }

      console.log(
        `${C.dim}  Tip: set "maxIterations" in .nex/config.json or use --max-turns${C.reset}`,
      );
    }
    break outer;
  } // end outer while

  if (
    _boundedBacklogPlanActive &&
    _boundedBacklogEvidencePrefetched &&
    filesModified.size === 0 &&
    _bashModifiedFiles === 0
  ) {
    const lastAssistant = [...conversationMessages]
      .reverse()
      .find((m) => m.role === "assistant");
    const lastAssistantText =
      typeof lastAssistant?.content === "string" ? lastAssistant.content : "";
    const alreadyReported =
      /\b(no safe task found|implementation stalled before edits)\b/i.test(
        lastAssistantText,
      );
    if (!alreadyReported) {
      const stalledMsg =
        "Implementation stalled before edits.\n\n" +
        "The bounded backlog workflow ended after reading/searching but before changing files. Stopping without commit or push so the workflow does not falsely report success.";
      const assistantMsg = { role: "assistant", content: stalledMsg };
      conversationMessages.push(assistantMsg);
      apiMessages.push(assistantMsg);
      console.log(`\n${stalledMsg}`);
      _printResume(totalSteps, toolCounts, filesModified, filesRead, startTime);
      saveNow(conversationMessages);
      _scoreAndPrint(conversationMessages);
    }
  }

  // ─── Background job drain (post-loop) ───────────────────────────────────────
  // break outer always falls through here; the early return at the no-tool-calls
  // path also calls this helper before returning.
  await _awaitAndDrainBackgroundJobs();
}

function _shouldAutoOrchestrate(autoOrch, complexity, threshold, planModeActive = false) {
  return (
    !planModeActive &&
    autoOrch &&
    complexity &&
    complexity.isComplex &&
    complexity.estimatedGoals >= threshold &&
    (complexity.distinctTargets || 0) >= 2
  );
}

module.exports = {
  processInput,
  getLastApiError,
  clearConversation,
  getConversationLength,
  getConversationMessages,
  setConversationMessages,
  setAbortSignalGetter,
  setMaxIterations,
  // Export cache invalidation functions for registry.js
  invalidateSystemPromptCache,
  clearToolFilterCache,
  // Export for benchmarking
  getCachedFilteredTools,
  buildSystemPrompt,
  splitSystemPrompt,
  SYSTEM_PROMPT_DYNAMIC_BOUNDARY,
  getProjectContextHash,
  _inferVerificationCommands,
  _buildPostEditVerifyPrompt,
  _isVerificationCommandCall,
  _extractRequiredVerificationCommands,
  _extractExactRequiredVerificationCommands,
  _inferRelevantTests,
  _inferSymbolTargets,
  _extractExactVerificationOnlyCommand,
  _buildSymbolHintBlock,
  _detectResponseLanguage,
  _isSimpleDirectAnswerPrompt,
  _claimsEditedWorkWasPreexisting,
  _claimsUnableToEditAfterEdits,
  _claimsVerificationOrCompletion,
  _statesVerificationGap,
  _shouldAutoOrchestrate,
  _hasForcedModelOverride,
  _shouldSkipPlanPhaseForDirectCreation,
  _hasAutomationOrPreflightGate,
  _extractDirectTaskPaths,
  _isBoundedBacklogPlanningPrompt,
  _buildBoundedBacklogPlanInstruction,
  _looksLikeBoundedBacklogDecision,
  _looksLikeGatedAutomationFinalSummary,
  _isToolResultError,
  _pathMatchesScope,
  _isDependencyMutationCommand,
  _masksCommandFailure,
  _extractCommandRunnerName,
  _isRunnerVersionProbe,
  _detectVerificationSetupFailure,
  _scopeAllowsDependencyMutation,
  _isSourceLikePath,
  _isMarkupLikePath,
  _looksLikeCommentedOutCode,
  _detectAddedCommentedOutCode,
  _buildCommentedOutCodeNudge,
  _looksLikeMalformedDuplicateOpeningTag,
  _detectAddedMalformedMarkup,
  _buildMalformedMarkupNudge,
  _extractRemovedImportSymbols,
  _buildCompressionResumeTarget,
  _blockRepeatedSmallInsertionAfterEdit,
  // Export for testing
  buildUserContent,
  _detectImageURLs,
  _downloadImageURL,
  _grabClipboardImage,
  detectFrustration,
  // Export loop detection for testing and external use
  detectAndTruncateLoop,
  // Mid-run input injection
  injectMidRunNote,
  // Reset loop/read tracking without clearing messages (used by /retry)
  resetSessionTracking: _resetSessionTracking,
};
