/**
 * cli/spinner.js — Terminal Spinner and Progress Components
 * Spinner, MultiProgress, TaskProgress classes for animated terminal output
 */

const { T: C } = require("./theme");

const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const ASCII_FRAMES = ["|", "/", "-", "\\"];
const FRAME_MS = 100;
const HINT_AFTER_SECS = 3;

function supportsUnicode() {
  const locale =
    process.env.LC_ALL || process.env.LC_CTYPE || process.env.LANG || "";
  // The Linux text console has no glyphs for these frames
  return process.env.TERM !== "linux" && !/^(C|POSIX)$/.test(locale);
}

/** Animation glyph for a frame number, shared by every progress display. */
function spinnerFrame(frame) {
  const frames = supportsUnicode() ? FRAMES : ASCII_FRAMES;
  return frames[frame % frames.length];
}

/** Color by kind of work. Whole words only, so "thread" is not a read. */
function statusColor(text) {
  if (/\b(search|read|list|inspect|scan|glob|grep)/i.test(text)) return C.cyan;
  if (/\b(writ|edit|patch|build)/i.test(text)) return C.yellow;
  if (/\b(test|diff|check|verif)/i.test(text)) return C.green;
  if (/\b(wait|retry|github|fetch|browser)/i.test(text)) return C.blue;
  return C.primary;
}

function formatElapsed(startTime) {
  if (!startTime) return "";
  const totalSecs = Math.floor((Date.now() - startTime) / 1000);
  if (totalSecs < 1) return "";
  const mins = Math.floor(totalSecs / 60);
  const secs = totalSecs % 60;
  return mins > 0 ? `${mins}m ${String(secs).padStart(2, "0")}s` : `${secs}s`;
}

function clip(text, max) {
  const chars = [...text];
  return chars.length > max
    ? `${chars.slice(0, Math.max(1, max - 1)).join("")}…`
    : text;
}

/** Let a short highlight travel across the label, then pause. */
function shimmer(label, frame, color) {
  const chars = [...label];
  const pos = (frame % (chars.length + 12)) - 3; // frame 0 shows plain text
  const from = Math.max(0, pos);
  const to = Math.max(0, Math.min(chars.length, pos + 3));
  if (from >= to) return label;
  return (
    chars.slice(0, from).join("") +
    `${color}${C.bold}${chars.slice(from, to).join("")}${C.reset}` +
    chars.slice(to).join("")
  );
}

/**
 * One status line: "⠹ Reasoning… (step 3 · 12s · ctrl+c to cancel)".
 * It never exceeds the terminal width, because a wrapped line cannot be
 * erased by the next frame.
 */
function renderStatusLine({ text, frame, startTime, info = [] }) {
  const details = [...info];
  let label = String(text)
    .replace(/\s*\((step \d+)\)/, (_, step) => {
      details.unshift(step);
      return "";
    })
    .replace(/^⏺\s*/, "") // the animated glyph already marks the line
    .replace(/\s+/g, " ")
    .replace(/(\.{3}|…)$/, "")
    .trim();
  const elapsed = formatElapsed(startTime);
  if (elapsed) details.push(elapsed);
  if (startTime && Date.now() - startTime >= HINT_AFTER_SECS * 1000)
    details.push("ctrl+c to cancel");

  const room = Math.max(10, (process.stderr.columns || 80) - 3);
  const minLabel = Math.min([...label].length + 1, 20);
  // Drop the least important detail first when space is short
  const suffixOf = () => (details.length ? ` (${details.join(" · ")})` : "");
  while (details.length && minLabel + [...suffixOf()].length > room) details.pop();
  const suffix = suffixOf();

  if (/[\p{L}\p{N}]$/u.test(label)) label += "…";
  label = clip(label, room - [...suffix].length);
  const color = statusColor(label);
  return (
    `\x1b[2K\r${color}${spinnerFrame(frame)}${C.reset} ` +
    `${shimmer(label, frame, color)}${C.dim}${suffix}${C.reset}`
  );
}

// Status lines share one terminal row. A tool can start its own while the
// general one still runs, so only the most recently started line draws.
const _statusLines = [];

function claimStatusLine(owner) {
  releaseStatusLine(owner);
  _statusLines.push(owner);
}

function releaseStatusLine(owner) {
  const index = _statusLines.indexOf(owner);
  if (index !== -1) _statusLines.splice(index, 1);
}

function isCovered(owner) {
  return _statusLines.includes(owner) && _statusLines[_statusLines.length - 1] !== owner;
}

class Spinner {
  constructor(text = "Thinking...") {
    this.text = text;
    this.frame = 0;
    this.interval = null;
    this.startTime = null;
  }

  _render() {
    if (this._stopped || isCovered(this)) return;
    process.stderr.write(
      renderStatusLine({
        text: this.text,
        frame: this.frame,
        startTime: this.startTime,
      }),
    );
    this.frame++;
  }

  start() {
    this._stopped = false;
    this.startTime = Date.now();
    // Skip animation in non-TTY (headless) mode — no visual benefit, just overhead
    if (!process.stderr.isTTY) return;
    claimStatusLine(this);
    process.stderr.write("\x1b[?25l"); // hide cursor
    this._render(); // render first frame immediately
    this.interval = setInterval(() => this._render(), FRAME_MS);
  }

  update(text) {
    this.text = text;
  }

  stop() {
    this._stopped = true;
    releaseStatusLine(this);
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = null;
    }
    if (process.stderr.isTTY) {
      // Single write: clear line + show cursor (avoids flicker)
      process.stderr.write("\x1b[2K\r\x1b[?25h");
    }
    this.startTime = null;
  }
}

// ─── MultiProgress ────────────────────────────────────────────
// One line per parallel task, each with its own state icon

class MultiProgress {
  /**
   * @param {string[]} labels - Labels for each parallel task
   */
  constructor(labels) {
    this.labels = labels;
    this.statuses = labels.map(() => "running"); // 'running' | 'done' | 'error'
    this.frame = 0;
    this.interval = null;
    this.startTime = null;
    this.lineCount = labels.length;
  }

  _formatElapsed() {
    return formatElapsed(this.startTime);
  }

  _render() {
    if (this._stopped) return;
    const running = `${C.cyan}${spinnerFrame(this.frame)}${C.reset}`;
    const elapsed = this._formatElapsed();
    const elapsedStr = elapsed ? ` ${C.dim}${elapsed}${C.reset}` : "";
    // Truncate labels to terminal width to prevent line wrapping (which breaks cursor math)
    const cols = process.stderr.columns || 80;
    let buf = "";

    for (let i = 0; i < this.labels.length; i++) {
      let icon, color;
      switch (this.statuses[i]) {
        case "done":
          icon = `${C.green}✓${C.reset}`;
          color = C.dim;
          break;
        case "error":
          icon = `${C.red}✗${C.reset}`;
          color = C.dim;
          break;
        case "retry":
          icon = `${C.yellow}↻${C.reset}`;
          color = C.yellow;
          break;
        default:
          icon = running;
          color = "";
      }
      // Show elapsed on last line only
      const suffix = i === this.labels.length - 1 ? elapsedStr : "";
      // Truncate label to fit terminal width (prefix "  X " = 4 chars)
      const maxLabelLen = cols - 4 - (suffix ? elapsed.length + 1 : 0);
      const label = this.labels[i].length > maxLabelLen
        ? this.labels[i].substring(0, Math.max(10, maxLabelLen - 3)) + "..."
        : this.labels[i];
      buf += `\x1b[2K  ${icon} ${color}${label}${C.reset}${suffix}\n`;
    }

    // Move cursor back up to start of our block
    if (this.lineCount > 0) {
      buf += `\x1b[${this.lineCount}A`;
    }

    process.stderr.write(buf);
    this.frame++;
  }

  start() {
    this._stopped = false;
    this.startTime = Date.now();
    // Single buffered write: hide cursor + reserve lines + move back up
    let buf = "\x1b[?25l";
    for (let i = 0; i < this.lineCount; i++) buf += "\n";
    if (this.lineCount > 0) buf += `\x1b[${this.lineCount}A`;
    process.stderr.write(buf);
    this._render();
    this.interval = setInterval(() => this._render(), FRAME_MS);
  }

  /**
   * @param {number} index - Index of the task to update
   * @param {'running'|'done'|'error'|'retry'} status
   */
  update(index, status) {
    if (index >= 0 && index < this.statuses.length) {
      this.statuses[index] = status;
    }
  }

  stop(opts = {}) {
    this._stopped = true;
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = null;
    }
    if (!opts.silent) {
      // Final render to show final states
      this._renderFinal();
    } else {
      // Clear the progress block without reprinting
      let buf = "";
      for (let i = 0; i < this.lineCount; i++) buf += "\x1b[2K\n";
      if (this.lineCount > 0) buf += `\x1b[${this.lineCount}A`;
      process.stderr.write(buf);
    }
    process.stderr.write("\x1b[?25h"); // show cursor
  }

  _renderFinal() {
    const elapsed = this._formatElapsed();
    const elapsedStr = elapsed ? ` ${C.dim}${elapsed}${C.reset}` : "";
    const cols = process.stderr.columns || 80;
    let buf = "";
    for (let i = 0; i < this.labels.length; i++) {
      let icon;
      switch (this.statuses[i]) {
        case "done":
          icon = `${C.green}✓${C.reset}`;
          break;
        case "error":
          icon = `${C.red}✗${C.reset}`;
          break;
        case "retry":
          icon = `${C.yellow}↻${C.reset}`;
          break;
        default:
          icon = `${C.yellow}○${C.reset}`;
      }
      const suffix = i === this.labels.length - 1 ? elapsedStr : "";
      const maxLabelLen = cols - 4 - (suffix ? elapsed.length + 1 : 0);
      const label = this.labels[i].length > maxLabelLen
        ? this.labels[i].substring(0, Math.max(10, maxLabelLen - 3)) + "..."
        : this.labels[i];
      buf += `\x1b[2K  ${icon} ${C.dim}${label}${C.reset}${suffix}\n`;
    }
    process.stderr.write(buf);
  }
}

// ─── TaskProgress ────────────────────────────────────────────
const TASK_ICONS = { done: "✔", in_progress: "◼", pending: "◻", failed: "✗" };
const TASK_COLORS = {
  done: C.green,
  in_progress: C.cyan,
  pending: C.dim,
  failed: C.red,
};

let _activeTaskProgress = null;

/** Shorten a task so its line never wraps, which would break cursor moves. */
function taskLabel(description) {
  const max = Math.max(12, Math.min(55, (process.stderr.columns || 80) - 9));
  return description.length > max
    ? description.substring(0, max - 3) + "..."
    : description;
}

class TaskProgress {
  /**
   * @param {string} name - Header label for the task list
   * @param {Array<{id: string, description: string, status: string}>} tasks
   */
  constructor(name, tasks) {
    this.name = name;
    this.tasks = tasks.map((t) => ({
      id: t.id,
      description: t.description,
      status: t.status || "pending",
    }));
    this.frame = 0;
    this.interval = null;
    this.startTime = null;
    this.tokens = 0;
    this.lineCount = 1 + this.tasks.length; // header + task lines
    this._paused = false;
  }

  _formatElapsed() {
    return formatElapsed(this.startTime);
  }

  _formatTokens() {
    if (this.tokens <= 0) return "";
    if (this.tokens >= 1000) return `${(this.tokens / 1000).toFixed(1)}k`;
    return String(this.tokens);
  }

  _render() {
    if (this._stopped) return;
    const f = spinnerFrame(this.frame);
    const elapsed = this._formatElapsed();
    const tokStr = this._formatTokens();
    const stats = [elapsed, tokStr ? `↓ ${tokStr} tokens` : ""]
      .filter(Boolean)
      .join(" · ");
    const statsStr = stats ? ` ${C.dim}(${stats})${C.reset}` : "";

    let buf = `\x1b[2K${C.cyan}${C.bold}${f}${C.reset} ${C.bold}${this.name}${C.reset}${C.dim}…${C.reset}${statsStr}\n`;

    for (let i = 0; i < this.tasks.length; i++) {
      const t = this.tasks[i];
      const connector = i === 0 ? "⎿" : "│";
      const icon = TASK_ICONS[t.status] || TASK_ICONS.pending;
      const color = TASK_COLORS[t.status] || TASK_COLORS.pending;
      const desc = taskLabel(t.description);
      buf += `\x1b[2K  ${C.dim}${connector}${C.reset}  ${color}${icon}${C.reset} ${desc}\n`;
    }

    // Move cursor back up
    buf += `\x1b[${this.lineCount}A`;
    process.stderr.write(buf);
    this.frame++;
  }

  start() {
    this._stopped = false;
    this.startTime = Date.now();
    this._paused = false;
    // Single buffered write: hide cursor + reserve lines + move back up
    let buf = "\x1b[?25l";
    for (let i = 0; i < this.lineCount; i++) buf += "\n";
    buf += `\x1b[${this.lineCount}A`;
    process.stderr.write(buf);
    this._render();
    this.interval = setInterval(() => this._render(), 120);
    _activeTaskProgress = this;
  }

  stop() {
    this._stopped = true;
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = null;
    }
    if (!this._paused) {
      this._renderFinal();
    }
    process.stderr.write("\x1b[?25h");
    this._paused = false;
    if (_activeTaskProgress === this) _activeTaskProgress = null;
  }

  /** Erase the block from stderr so text streaming can happen cleanly */
  pause() {
    if (this._paused) return;
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = null;
    }
    // Single buffered write: clear all occupied lines + move back up
    let buf = "";
    for (let i = 0; i < this.lineCount; i++) buf += "\x1b[2K\n";
    buf += `\x1b[${this.lineCount}A`;
    process.stderr.write(buf);
    this._paused = true;
  }

  /** Re-reserve lines and restart animation after a pause */
  resume() {
    if (!this._paused) return;
    this._paused = false;
    // Single buffered write: hide cursor + reserve lines + move back up
    let buf = "\x1b[?25l";
    for (let i = 0; i < this.lineCount; i++) buf += "\n";
    buf += `\x1b[${this.lineCount}A`;
    process.stderr.write(buf);
    this._render();
    this.interval = setInterval(() => this._render(), 120);
  }

  /**
   * @param {string} id - Task ID
   * @param {string} status - 'pending' | 'in_progress' | 'done' | 'failed'
   */
  updateTask(id, status) {
    const t = this.tasks.find((task) => task.id === id);
    if (t) t.status = status;
  }

  setStats({ tokens }) {
    if (tokens !== undefined) this.tokens = tokens;
  }

  isActive() {
    return this.interval !== null || this._paused;
  }

  _renderFinal() {
    const elapsed = this._formatElapsed();
    const done = this.tasks.filter((t) => t.status === "done").length;
    const failed = this.tasks.filter((t) => t.status === "failed").length;
    const total = this.tasks.length;
    const summary =
      failed > 0
        ? `${done}/${total} done, ${failed} failed`
        : `${done}/${total} done`;

    const stats = [elapsed, summary].filter(Boolean).join(" · ");
    const icon = failed > 0 ? `${C.red}${C.bold}✗` : `${C.green}${C.bold}✔`;
    let buf = `\x1b[2K${icon}${C.reset} ${C.bold}${this.name}${C.reset} ${C.dim}(${stats})${C.reset}\n`;
    for (let i = 0; i < this.tasks.length; i++) {
      const t = this.tasks[i];
      const connector = i === 0 ? "⎿" : "│";
      const icon = TASK_ICONS[t.status] || TASK_ICONS.pending;
      const color = TASK_COLORS[t.status] || TASK_COLORS.pending;
      const desc = taskLabel(t.description);
      buf += `\x1b[2K  ${C.dim}${connector}${C.reset}  ${color}${icon}${C.reset} ${C.dim}${desc}${C.reset}\n`;
    }
    process.stderr.write(buf);
  }
}

// ─── ToolProgress ────────────────────────────────────────────
// Single-line progress indicator for tool execution

class ToolProgress {
  /**
   * @param {string} toolName - e.g. 'grep', 'glob', 'bash'
   * @param {string} [initialMessage] - e.g. 'Searching...'
   */
  constructor(toolName, initialMessage) {
    this.toolName = toolName;
    this.message = initialMessage || `Running ${toolName}...`;
    this.count = 0;
    this.total = null;
    this.detail = "";
    this.frame = 0;
    this.interval = null;
    this.startTime = null;
    this._stopped = false;
  }

  _render() {
    if (this._stopped || isCovered(this)) return;
    if (!process.stderr.isTTY) return;
    const info = [];
    if (this.count > 0)
      info.push(this.total ? `${this.count}/${this.total}` : String(this.count));
    if (this.detail) info.push(this.detail);
    process.stderr.write(
      renderStatusLine({
        text: this.message,
        frame: this.frame,
        startTime: this.startTime,
        info,
      }),
    );
    this.frame++;
  }

  start() {
    this._stopped = false;
    this.startTime = Date.now();
    if (!process.stderr.isTTY) return;
    claimStatusLine(this);
    process.stderr.write("\x1b[?25l");
    this._render();
    this.interval = setInterval(() => this._render(), FRAME_MS);
  }

  /**
   * Update progress.
   * @param {{ count?: number, total?: number, detail?: string, message?: string }} update
   */
  update(update) {
    if (update.count !== undefined) this.count = update.count;
    if (update.total !== undefined) this.total = update.total;
    if (update.detail !== undefined) this.detail = update.detail;
    if (update.message !== undefined) this.message = update.message;
  }

  stop() {
    this._stopped = true;
    releaseStatusLine(this);
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = null;
    }
    if (process.stderr.isTTY) {
      process.stderr.write("\x1b[2K\r\x1b[?25h");
    }
  }
}

function setActiveTaskProgress(tp) {
  _activeTaskProgress = tp;
}

function getActiveTaskProgress() {
  return _activeTaskProgress;
}

/**
 * Restore terminal to a clean state (show cursor, clear spinner line).
 * Call this on SIGINT or unexpected exit to avoid broken terminal.
 */
function cleanupTerminal() {
  if (_activeTaskProgress) {
    _activeTaskProgress.stop();
    _activeTaskProgress = null;
  }
  // NOTE: do NOT removeAllListeners('keypress') — that kills readline's
  // internal Ctrl+C handler and breaks subsequent Ctrl+C presses.
  // picker.js cleans up its own listener; index.js adds only one.
  // Single write: show cursor + clear line (avoids flicker)
  process.stderr.write("\x1b[?25h\x1b[2K\r");
}

module.exports = {
  C,
  spinnerFrame,
  renderStatusLine,
  Spinner,
  MultiProgress,
  TaskProgress,
  ToolProgress,
  setActiveTaskProgress,
  getActiveTaskProgress,
  cleanupTerminal,
};
