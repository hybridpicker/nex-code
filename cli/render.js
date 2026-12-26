/**
 * cli/render.js — Rich Terminal Rendering
 * Markdown rendering, syntax highlighting, table formatting
 * Zero dependencies — uses ANSI escape codes directly
 */

const { C } = require("./ui");

// Terminal capability detection — UTF-8 support for box-drawing glyphs
let _unicodeOk = null;
function hasUnicode() {
  if (_unicodeOk !== null) return _unicodeOk;
  // Check locale environment variables for UTF-8
  const lang = (process.env.LANG || process.env.LC_ALL || process.env.LC_CTYPE || "").toLowerCase();
  if (lang.includes("utf-8") || lang.includes("utf8")) {
    _unicodeOk = true;
  } else {
    // Fallback: test if stdout handles multi-byte by writing a test char
    // (non-invasive — only when locale doesn't advertise UTF-8)
    try {
      if (process.stdout.isTTY && process.stdout.columns > 0) {
        _unicodeOk = true; // modern TTYs are overwhelmingly UTF-8
      } else {
        _unicodeOk = process.env.TERM ? !/^(vt100|vt220|ansi|xterm)$/.test(process.env.TERM) : true;
      }
    } catch {
      _unicodeOk = false;
    }
  }
  return _unicodeOk;
}

// Glyph helpers — return Unicode or ASCII fallback based on terminal capability
const G = {
  // Box-drawing
  tl: () => hasUnicode() ? "┌" : "+",
  tr: () => hasUnicode() ? "┐" : "+",
  bl: () => hasUnicode() ? "└" : "+",
  br: () => hasUnicode() ? "┘" : "+",
  h:  () => hasUnicode() ? "─" : "-",
  v:  () => hasUnicode() ? "│" : "|",
  // Blockquote
  bq: () => hasUnicode() ? "▎" : "|",
  // Icons
  dot:   () => hasUnicode() ? "●" : "*",
  error: () => hasUnicode() ? "✖" : "x",
  diamond: () => hasUnicode() ? "◆" : "#",
  doutline: () => hasUnicode() ? "◇" : "o",
  dcircle: () => hasUnicode() ? "◎" : "@",
  circle: () => hasUnicode() ? "○" : "o",
  bullet: () => hasUnicode() ? "•" : "-",
  todo: () => hasUnicode() ? "☐" : "[ ]",
  done: () => hasUnicode() ? "☑" : "[x]",
};

function getTerminalWidth() {
  return Math.max(10, (process.stdout.columns || 80) - 2);
}

/**
 * Line-based markdown renderer shared by renderMarkdown() and StreamRenderer.
 * Table rows are held back until the table ends, because column widths depend
 * on every row.
 */
class MarkdownRenderer {
  constructor() {
    this.inCodeBlock = false;
    this.codeBlockLang = "";
    this.tableLines = [];
  }

  /** Render one source line. Returns zero or more output blocks. */
  line(line) {
    if (!this.inCodeBlock && /^\s*\|.*\|\s*$/.test(line)) {
      this.tableLines.push(line);
      return [];
    }
    return [...this._endTable(), this._renderLine(line)];
  }

  /** Emit whatever is still open at the end of the text. */
  end() {
    const out = this._endTable();
    if (this.inCodeBlock) {
      out.push(this._codeFooter());
      this.inCodeBlock = false;
      this.codeBlockLang = "";
    }
    return out;
  }

  _endTable() {
    const lines = this.tableLines;
    if (lines.length === 0) return [];
    this.tableLines = [];
    const isTable =
      lines.length >= 2 && /^\s*\|(\s*:?-+:?\s*\|)+\s*$/.test(lines[1]);
    if (!isTable) return lines.map((l) => this._renderLine(l));
    const [headers, , ...rows] = lines.map(splitTableRow);
    return [
      renderTable(
        headers.map(renderInline),
        rows.map((row) => row.map(renderInline)),
        getTerminalWidth(),
      ),
    ];
  }

  _codeFooter() {
    const bar = G.h().repeat(Math.min(getTerminalWidth() - 1, 50));
    return `${C.dim}${G.bl()}${bar}${C.reset}`;
  }

  _renderLine(line) {
    const cols = getTerminalWidth();

    // Code block toggle
    if (line.trim().startsWith("```")) {
      if (this.inCodeBlock) {
        this.inCodeBlock = false;
        this.codeBlockLang = "";
        return this._codeFooter();
      }
      this.inCodeBlock = true;
      this.codeBlockLang = line.trim().substring(3).trim();
      const label = this.codeBlockLang ? ` ${this.codeBlockLang} ` : " code ";
      const bar = G.h().repeat(
        Math.max(0, Math.min(cols - label.length - 2, 50)),
      );
      return `${C.dim}${G.tl()}${label}${bar}${C.reset}`;
    }
    if (this.inCodeBlock) {
      return `${C.dim}${G.v()}${C.reset} ${highlightCode(line, this.codeBlockLang)}`;
    }

    // Headings: weight and color carry the level, so text stays left-aligned
    const heading = line.match(/^(#{1,6}) (.*)/);
    if (heading) {
      const level = heading[1].length;
      const text = stripHeadingMarkers(heading[2]);
      if (level === 1) {
        const bar = G.h().repeat(Math.min(displayWidth(text), cols));
        return `\n${C.bold}${C.primary}${text}${C.reset}\n${C.dim}${bar}${C.reset}`;
      }
      if (level === 2) return `${C.bold}${C.primary}${text}${C.reset}`;
      if (level === 3) return `${C.bold}${C.cyan}${text}${C.reset}`;
      return `${C.dim}${C.bold}${text}${C.reset}`;
    }

    // Horizontal rule
    if (/^(\s*)(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      return `${C.dim}${G.h().repeat(Math.min(cols, 50))}${C.reset}`;
    }

    // Blockquote
    const quote = line.match(/^(\s*)>\s?(.*)/);
    if (quote) {
      return wrapAnsi(
        `${quote[1]}${C.dim}${G.bq()}${C.reset} ${C.dim}${renderInline(quote[2])}${C.reset}`,
        cols,
        quote[1] + "  ",
      );
    }

    // Lists, including task lists
    const item = line.match(/^(\s*)[-*]\s(?:\[([ xX])\]\s)?(.*)/);
    if (item) {
      const [, indent, check, content] = item;
      let marker = `${C.cyan}${G.bullet()}${C.reset}`;
      if (check === " ") marker = `${C.dim}${G.todo()}${C.reset}`;
      else if (check) marker = `${C.green}${G.done()}${C.reset}`;
      return wrapAnsi(
        `${indent}${marker} ${renderInline(content)}`,
        cols,
        indent + "  ",
      );
    }

    // Numbered lists
    const numbered = line.match(/^(\s*)(\d+)\.\s(.*)/);
    if (numbered) {
      const [, indent, num, content] = numbered;
      return wrapAnsi(
        `${indent}${C.cyan}${num}.${C.reset} ${renderInline(content)}`,
        cols,
        indent + " ".repeat(num.length + 2),
      );
    }

    return wrapAnsi(renderInline(line), cols);
  }
}

/** Split "| a | b \\| c |" into trimmed cells. Pipes in code spans stay. */
function splitTableRow(line) {
  const cells = [];
  let cell = "";
  let inCode = false;
  const inner = line.trim().slice(1, -1);
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === "\\" && inner[i + 1] === "|") {
      cell += "|";
      i++;
    } else if (ch === "|" && !inCode) {
      cells.push(cell.trim());
      cell = "";
    } else {
      if (ch === "`") inCode = !inCode && inner.includes("`", i + 1);
      cell += ch;
    }
  }
  cells.push(cell.trim());
  return cells;
}

/**
 * Render markdown-like text for terminal output
 * Supports: headings, bold, italic, code, code blocks, lists, tables, links
 * @param {string} text
 * @returns {string}
 */
function renderMarkdown(text) {
  if (!text) return "";
  const md = new MarkdownRenderer();
  const out = [];
  for (const line of text.split("\n")) out.push(...md.line(line));
  out.push(...md.end());
  return out.join("\n");
}

/**
 * Strip inline markdown markers from heading text.
 * Headings are already bold+colored, so **bold** and *italic* markers
 * are redundant and look like noise in the terminal.
 */
function stripHeadingMarkers(text) {
  return text
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/_([^_]+)_/g, "$1")
    .replace(/`([^`]+)`/g, "$1");
}

/**
 * Render inline markdown (bold, italic, code, links)
 * @param {string} text
 * @returns {string}
 */
function renderInline(text) {
  if (!text) return "";

  // Code spans are literal, so format only the text between them
  return text
    .split(/(`[^`]+`)/)
    .map((part) =>
      /^`[^`]+`$/.test(part)
        ? `${C.cyan}${part.slice(1, -1)}${C.reset}`
        : renderEmphasis(part),
    )
    .join("");
}

function renderEmphasis(text) {
  return (
    text
      // Bold **text**
      .replace(/\*\*([^*]+)\*\*/g, `${C.bold}$1${C.reset}`)
      // Italic *text*, but not arithmetic such as 2 * 3 * 4
      .replace(/\*([^\s*](?:[^*]*[^\s*])?)\*/g, `${C.dim}$1${C.reset}`)
      // Links [text](url)
      .replace(
        /\[([^\]]+)\]\(([^)]+)\)/g,
        `${C.cyan}$1${C.reset} ${C.dim}($2)${C.reset}`,
      )
  );
}

/**
 * Basic syntax highlighting for code
 * @param {string} line
 * @param {string} lang
 * @returns {string}
 */
function highlightCode(line, lang) {
  if (!line) return "";

  const jsLangs = ["js", "javascript", "ts", "typescript", "jsx", "tsx"];
  if (jsLangs.includes(lang) || !lang) {
    return highlightJS(line);
  }
  if (lang === "bash" || lang === "sh" || lang === "shell" || lang === "zsh") {
    return highlightBash(line);
  }
  if (lang === "json" || lang === "jsonc") {
    return highlightJSON(line);
  }
  if (lang === "python" || lang === "py") {
    return highlightPython(line);
  }
  if (lang === "go" || lang === "golang") {
    return highlightGo(line);
  }
  if (lang === "rust" || lang === "rs") {
    return highlightRust(line);
  }
  if (lang === "css" || lang === "scss" || lang === "less") {
    return highlightCSS(line);
  }
  if (lang === "html" || lang === "xml" || lang === "svg" || lang === "htm") {
    return highlightHTML(line);
  }

  if (lang === "diff" || lang === "patch") {
    return highlightDiff(line);
  }

  // Default: no highlighting
  return line;
}

/**
 * Color a line in a single pass. The first rule that matches at a position
 * wins, so keywords inside strings and digits inside color codes stay intact.
 * Rule patterns must not contain capture groups.
 */
function paint(line, rules) {
  const pattern = new RegExp(
    rules.map(([re]) => `(${re.source})`).join("|"),
    "g",
  );
  return line.replace(pattern, (match, ...groups) => {
    const rule = rules[groups.findIndex((g) => g !== undefined)];
    return match && rule ? `${rule[1]}${match}${C.reset}` : match;
  });
}

const SLASH_COMMENT = /\/\/.*$|\/\*.*?(?:\*\/|$)/;
const HASH_COMMENT = /(?<!\S)#.*$/;
const QUOTED = /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/;
const QUOTED_OR_TEMPLATE = new RegExp(`${QUOTED.source}|${/`(?:[^`\\]|\\.)*`/.source}`);
const NUMBER = /\b\d+(?:\.\d+)?\b/;

function highlightJS(line) {
  return paint(line, [
    [SLASH_COMMENT, C.dim],
    [QUOTED_OR_TEMPLATE, C.green],
    [
      /\b(?:const|let|var|function|return|if|else|for|while|class|import|export|from|require|async|await|new|this|throw|try|catch|switch|case|break|default|typeof|instanceof)\b/,
      C.magenta,
    ],
    [NUMBER, C.yellow],
  ]);
}

function highlightBash(line) {
  return paint(line, [
    [HASH_COMMENT, C.dim],
    [QUOTED, C.yellow],
    [/(?<=^\s*|[|;&]\s*)[\w./-]+/, C.green],
    [/(?<=\s)--?\w[\w-]*/, C.cyan],
  ]);
}

function highlightJSON(line) {
  return paint(line, [
    [/"(?:[^"\\]|\\.)*"(?=\s*:)/, C.cyan],
    [/"(?:[^"\\]|\\.)*"/, C.green],
    [/\b(?:true|false|null)\b/, C.magenta],
    [/-?\b\d+(?:\.\d+)?\b/, C.yellow],
  ]);
}

function highlightPython(line) {
  return paint(line, [
    [/"""[\s\S]*?"""|'''[\s\S]*?'''/, C.green],
    [QUOTED, C.green],
    [/#.*$/, C.dim],
    [/(?<=^\s*)@[\w.]+/, C.cyan],
    [
      /\b(?:def|class|if|elif|else|for|while|return|import|from|as|try|except|finally|raise|with|yield|lambda|pass|break|continue|and|or|not|in|is|None|True|False|self|async|await|nonlocal|global)\b/,
      C.magenta,
    ],
    [NUMBER, C.yellow],
  ]);
}

function highlightGo(line) {
  return paint(line, [
    [SLASH_COMMENT, C.dim],
    [QUOTED_OR_TEMPLATE, C.green],
    [
      /\b(?:func|package|import|var|const|type|struct|interface|map|chan|go|defer|return|if|else|for|range|switch|case|default|break|continue|select|fallthrough|nil|true|false|make|new|len|cap|append|copy|delete|panic|recover)\b/,
      C.magenta,
    ],
    [
      /\b(?:string|int|int8|int16|int32|int64|uint|uint8|uint16|uint32|uint64|float32|float64|bool|byte|rune|error|any)\b/,
      C.cyan,
    ],
    [NUMBER, C.yellow],
  ]);
}

function highlightRust(line) {
  return paint(line, [
    [SLASH_COMMENT, C.dim],
    // A lone quote starts a lifetime, so only match complete char literals
    [/"(?:[^"\\]|\\.)*"|'(?:\\.|[^'\\])'/, C.green],
    [/\b\w+!(?!=)/, C.yellow],
    [
      /\b(?:fn|let|mut|const|struct|enum|impl|trait|pub|use|mod|crate|self|super|match|if|else|for|while|loop|return|break|continue|where|as|in|ref|move|async|await|unsafe|extern|type|static|dyn)\b/,
      C.magenta,
    ],
    [
      /\b(?:i8|i16|i32|i64|i128|u8|u16|u32|u64|u128|f32|f64|bool|char|str|String|Vec|Option|Result|Box|Rc|Arc|Self|Some|None|Ok|Err|true|false)\b/,
      C.cyan,
    ],
    [NUMBER, C.yellow],
  ]);
}

function highlightCSS(line) {
  return paint(line, [
    [/\/\*.*?(?:\*\/|$)|(?<!\S)\/\/.*$/, C.dim],
    [QUOTED, C.green],
    [/(?<=:.*)#[0-9a-fA-F]{3,8}\b/, C.yellow],
    [/(?<![\w-])-?\d+(?:\.\d+)?(?:px|em|rem|%|vh|vw|s|ms|deg|fr)?(?![\w-])/, C.yellow],
    [/(?<=^\s*|[{;]\s*)[\w-]+(?=\s*:[^{]*$)/, C.cyan],
    [/[.#@][A-Za-z_-][\w-]*/, C.magenta],
  ]);
}

function highlightHTML(line) {
  return paint(line, [
    [/<!--.*?(?:-->|$)/, C.dim],
    [/(?<=<\/?)[A-Za-z][\w-]*/, C.magenta],
    [/(?<=\s)[\w:-]+(?==)/, C.cyan],
    [/(?<==\s*)(?:"[^"]*"|'[^']*')/, C.green],
    [/&#?\w+;/, C.yellow],
  ]);
}

function highlightDiff(line) {
  if (/^@@/.test(line)) return `${C.cyan}${line}${C.reset}`;
  if (/^(\+\+\+|---)/.test(line)) return `${C.bold}${line}${C.reset}`;
  if (line.startsWith("+")) return `${C.green}${line}${C.reset}`;
  if (line.startsWith("-")) return `${C.red}${line}${C.reset}`;
  return line;
}

/**
 * Word-wrap a string containing ANSI escape codes.
 * Respects terminal width.
 * @param {string} str
 * @param {number} cols
 * @param {string} hangingIndent
 * @returns {string}
 */
function wrapAnsi(str, cols, hangingIndent = "") {
  if (!cols || cols < 10) return str;
  let out = "";
  let lineLen = 0;
  let lastSpaceIdx = -1;
  let i = 0;
  let lineStart = 0;
  const len = str.length;

  while (i < len) {
    if (str[i] === "\x1b") {
      let j = i + 1;
      if (j < len && str[j] === "[") {
        j++;
        while (j < len && !/[a-zA-Z]/.test(str[j])) j++;
        if (j < len) j++;
      }
      i = j;
      continue;
    }

    if (str[i] === " ") {
      lastSpaceIdx = i;
    }

    lineLen++;

    if (lineLen > cols && lastSpaceIdx !== -1) {
      out += str.slice(lineStart, lastSpaceIdx) + "\n" + hangingIndent;
      lineStart = lastSpaceIdx + 1; // skip space
      i = lineStart;
      lineLen = hangingIndent.length;
      lastSpaceIdx = -1;
      continue;
    }

    // Hard wrap if a single word is longer than cols
    if (lineLen > cols && lastSpaceIdx === -1) {
      out += str.slice(lineStart, i) + "\n" + hangingIndent;
      lineStart = i;
      lineLen = hangingIndent.length + 1;
    }

    i++;
  }

  out += str.slice(lineStart);
  return out;
}

const SGR = /\x1b\[[0-9;]*m/g;
const ZERO_WIDTH = /[\u0300-\u036f\u200b-\u200d\ufe00-\ufe0f]/;
const WIDE =
  /[\u1100-\u115f\u2705\u274c\u26a1\u2b50\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\uff00-\uff60\u{1f300}-\u{1f6ff}\u{1f900}-\u{1f9ff}\u{20000}-\u{3fffd}]/u;

function charWidth(ch) {
  if (ZERO_WIDTH.test(ch)) return 0;
  return WIDE.test(ch) ? 2 : 1;
}

/** Number of terminal columns a string occupies, ignoring color codes. */
function displayWidth(str) {
  let width = 0;
  for (const ch of String(str).replace(SGR, "")) width += charWidth(ch);
  return width;
}

/** Wrap a styled table cell. Colors are closed and reopened per line. */
function wrapCell(str, width) {
  const lines = [];
  let line = "";
  let used = 0;
  let style = "";
  const breakLine = () => {
    lines.push(style ? line + C.reset : line);
    line = style;
    used = 0;
  };
  for (const part of str.match(/\x1b\[[0-9;]*m|\s+|[^\s\x1b]+/g) || []) {
    if (part[0] === "\x1b") {
      style = part === C.reset ? "" : style + part;
      line += part;
      continue;
    }
    const partWidth = displayWidth(part);
    if (/^\s/.test(part)) {
      if (used > 0 && used + partWidth <= width) {
        line += part;
        used += partWidth;
      }
      continue;
    }
    if (used > 0 && used + partWidth > width) breakLine();
    for (const ch of part) {
      if (used > 0 && used + charWidth(ch) > width) breakLine();
      line += ch;
      used += charWidth(ch);
    }
  }
  lines.push(line);
  return lines;
}

/**
 * Render a table in the terminal
 * @param {string[]} headers
 * @param {string[][]} rows
 * @param {number} [maxWidth] - shrink and wrap columns to fit this many columns
 * @returns {string}
 */
function renderTable(headers, rows, maxWidth = Infinity) {
  if (!headers || headers.length === 0) return "";

  const cellsOf = (row) => headers.map((_, i) => row[i] || "");
  const widths = headers.map((h, i) =>
    Math.max(1, displayWidth(h), ...rows.map((row) => displayWidth(row[i] || ""))),
  );

  // Take space from the widest column until the table fits
  const MIN_COLUMN = 8;
  const available = maxWidth - 3 * headers.length - 1;
  let total = widths.reduce((sum, w) => sum + w, 0);
  while (total > available) {
    const widest = widths.indexOf(Math.max(...widths));
    if (widths[widest] <= MIN_COLUMN) break;
    widths[widest]--;
    total--;
  }

  // Too many columns for this terminal: list each row as "header: value"
  if (total > available) {
    return rows
      .map((row) =>
        cellsOf(row)
          .map((cell, i) => wrapAnsi(`${C.bold}${headers[i]}:${C.reset} ${cell}`, maxWidth, "  "))
          .join("\n"),
      )
      .join(`\n${C.dim}${G.h().repeat(Math.min(maxWidth, 20))}${C.reset}\n`);
  }

  const uni = hasUnicode();
  const bar = `${C.dim}${G.v()}${C.reset}`;
  const rule = (left, joint, right) =>
    `${C.dim}${left}${widths.map((w) => G.h().repeat(w + 2)).join(joint)}${right}${C.reset}`;
  const renderRow = (cells, style = "") => {
    const wrapped = cells.map((cell, i) =>
      wrapCell(style ? `${style}${cell}${C.reset}` : cell, widths[i]),
    );
    const height = Math.max(...wrapped.map((c) => c.length));
    return Array.from({ length: height }, (_, n) => {
      const parts = wrapped.map((cell, i) => {
        const text = cell[n] || "";
        return ` ${text}${" ".repeat(Math.max(0, widths[i] - displayWidth(text)))} `;
      });
      return `${bar}${parts.join(bar)}${bar}`;
    }).join("\n");
  };

  return [
    rule(G.tl(), uni ? "┬" : "+", G.tr()),
    renderRow(cellsOf(headers), C.bold),
    rule(uni ? "├" : "+", uni ? "┼" : "+", uni ? "┤" : "+"),
    ...rows.map((row) => renderRow(cellsOf(row))),
    rule(G.bl(), uni ? "┴" : "+", G.br()),
  ].join("\n");
}

/**
 * Render a progress bar
 * @param {string} label
 * @param {number} current
 * @param {number} total
 * @param {number} width
 * @returns {string}
 */
function renderProgress(label, current, total, width = 30) {
  const pct = total > 0 ? Math.round((current / total) * 100) : 0;
  const filled = Math.round((pct / 100) * width);
  const empty = width - filled;
  const color = pct >= 100 ? C.green : pct > 50 ? C.yellow : C.cyan;

  return `  ${label} ${color}${"█".repeat(filled)}${C.dim}${"░".repeat(empty)}${C.reset} ${pct}% (${current}/${total})`;
}

/**
 * StreamRenderer — renders markdown line-by-line as tokens arrive.
 * Buffers partial lines, flushes complete lines with rendering.
 */
class StreamRenderer {
  constructor() {
    this.buffer = "";
    this.markdown = new MarkdownRenderer();
    this.lineCount = 0;
    // Streaming cursor state
    this._cursorTimer = null;
    this._cursorFrame = 0;
    this._cursorActive = false;
  }

  /** Write to stdout, silently ignoring EPIPE errors after abort */
  _safeWrite(data) {
    try {
      this.lineCount += (data.match(/\n/g) || []).length;
      process.stdout.write(data);
    } catch (e) {
      if (e.code !== "EPIPE") throw e;
    }
  }

  /** Write to stderr (same stream as Spinner) for cursor animation */
  _cursorWrite(data) {
    try {
      process.stderr.write(data);
    } catch (e) {
      if (e.code !== "EPIPE") throw e;
    }
  }

  startCursor() {
    // Skip cursor animation in non-TTY (headless) mode
    if (!process.stderr.isTTY) return;
    this._cursorActive = true;
    this._cursorFrame = 0;
    this._cursorWrite("\x1b[?25l"); // hide terminal cursor
    this._renderCursor();
    this._cursorTimer = setInterval(() => this._renderCursor(), 100);
  }

  _renderCursor() {
    // Bouncing ball — matches the Thinking... spinner style
    const BOUNCE_WIDTH = 5;
    const BOUNCE_POSITIONS = [0, 1, 2, 3, 4, 3, 2, 1];
    const pos = BOUNCE_POSITIONS[this._cursorFrame % BOUNCE_POSITIONS.length];
    let track = "";
    for (let i = 0; i < BOUNCE_WIDTH; i++) {
      track += i === pos ? `${require("./theme").T.cyan}●${require("./theme").T.reset}` : " ";
    }
    this._cursorWrite(`\x1b[2K\r${track}`);
    this._cursorFrame++;
  }

  _clearCursorLine() {
    if (this._cursorActive) {
      this._cursorWrite("\x1b[2K\r");
    }
  }

  stopCursor() {
    if (this._cursorTimer) {
      clearInterval(this._cursorTimer);
      this._cursorTimer = null;
    }
    if (this._cursorActive) {
      this._cursorWrite("\x1b[2K\r\x1b[?25h"); // clear line + show terminal cursor
      this._cursorActive = false;
    }
  }

  /**
   * Push a token chunk into the stream renderer.
   * Renders complete lines immediately; buffers partial lines.
   */
  push(text) {
    if (!text) return;
    this._clearCursorLine();
    this.buffer += text;

    // Process all complete lines
    let nlIdx;
    while ((nlIdx = this.buffer.indexOf("\n")) !== -1) {
      const line = this.buffer.substring(0, nlIdx);
      this.buffer = this.buffer.substring(nlIdx + 1);
      this._renderLine(line);
    }

    if (this._cursorActive) {
      this._renderCursor();
      if (this._cursorTimer) clearInterval(this._cursorTimer);
      this._cursorTimer = setInterval(() => this._renderCursor(), 100);
    }
  }

  /**
   * Flush remaining buffer content (call at end of stream).
   */
  flush() {
    this.stopCursor();
    if (this.buffer) {
      this._renderLine(this.buffer);
      this.buffer = "";
    }
    for (const block of this.markdown.end()) this._safeWrite(`${block}\n`);
  }

  _renderLine(line) {
    for (const block of this.markdown.line(line)) this._safeWrite(`${block}\n`);
  }
}

/**
 * Render a directory tree with colored entries.
 * @param {string} rootPath - absolute path to root
 * @param {object} options
 * @param {number} [options.maxDepth=4] - max directory depth
 * @param {number} [options.maxFiles=60] - max total entries
 * @param {Set<string>} [options.highlight] - files to highlight (e.g. modified)
 * @param {Set<string>} [options.dim] - files to dim (e.g. already scanned)
 * @param {boolean} [options.icons=true] - show file-type icons
 * @returns {string}
 */
function renderTree(rootPath, options = {}) {
  const { maxDepth = 4, maxFiles = 60, highlight = new Set(), dim = new Set(), icons = true } = options;
  const fs = require("fs");
  const path = require("path");
  
  // Patterns to skip
  const SKIP = new Set([
    ".git", "node_modules", ".next", "__pycache__", ".venv", "venv",
    ".cache", "dist", ".nex", "coverage", ".DS_Store", "target",
  ]);
  
  // Icon + color by extension
  function fileIcon(name, isDir) {
    if (!icons) return "";
    if (isDir) return "📁 ";
    const ext = path.extname(name).toLowerCase();
    const map = {
      ".js": "📜 ", ".ts": "🔷 ", ".jsx": "⚛ ", ".tsx": "🔶 ",
      ".py": "🐍 ", ".rs": "🦀 ", ".go": "🔵 ",
      ".css": "🎨 ", ".scss": "🎨 ", ".html": "🌐 ",
      ".md": "📝 ", ".json": "📋 ", ".toml": "⚙ ", ".yml": "⚙ ", ".yaml": "⚙ ",
      ".sh": "⚡ ", ".env": "🔒 ", ".svg": "🖼 ",
      ".test.js": "🧪 ", ".test.ts": "🧪 ", ".spec.js": "🧪 ",
    };
    return map[ext] || map[name] || "📄 ";
  }
  
  function colorByExt(name, isDir) {
    if (isDir) return C.cyan;
    const ext = path.extname(name).toLowerCase();
    if (/\.(js|ts|jsx|tsx)$/.test(ext)) return C.yellow;
    if (/\.(py|rs|go|java|rb)$/.test(ext)) return C.green;
    if (/\.(css|scss|less)$/.test(ext)) return C.magenta;
    if (/\.(html|xml|svg)$/.test(ext)) return C.primary;
    if (/\.(md|txt|rst)$/.test(ext)) return C.white;
    if (/\.(json|toml|yml|yaml)$/.test(ext)) return C.subtle;
    if (/\.(sh|bash|zsh)$/.test(ext)) return C.success;
    return C.reset;
  }
  
  const lines = [];
  let count = 0;
  const h = hasUnicode();
  const BRANCH = h ? "├── " : "|-- ";
  const LAST = h ? "└── " : "`-- ";
  const PIPE = h ? "│   " : "|   ";
  const SPACE = "    ";
  
  const relRoot = path.relative(process.cwd(), rootPath) || ".";
  lines.push(`${C.bold}${C.cyan}${relRoot}${C.reset}`);
  
  function walk(dir, depth, prefix) {
    if (depth > maxDepth || count >= maxFiles) return;
    
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      lines.push(`${prefix}${BRANCH}${C.dim}(unreadable)${C.reset}`);
      return;
    }
    
    // Sort: dirs first, then alphabetically
    entries.sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    
    // Filter skip patterns
    entries = entries.filter(e => !SKIP.has(e.name) && !e.name.startsWith("."));
    
    // Limit entries per directory
    const MAX_PER_DIR = 20;
    const overflow = entries.length - MAX_PER_DIR;
    if (overflow > 0) entries = entries.slice(0, MAX_PER_DIR);
    
    for (let i = 0; i < entries.length; i++) {
      if (count >= maxFiles) {
        lines.push(`${prefix}${BRANCH}${C.dim}… +${overflow} more${C.reset}`);
        return;
      }
      
      const entry = entries[i];
      const isLast = i === entries.length - 1 && overflow <= 0;
      const conn = isLast ? LAST : BRANCH;
      const nextPrefix = prefix + (isLast ? SPACE : PIPE);
      const fullPath = path.join(dir, entry.name);
      const relPath = path.relative(process.cwd(), fullPath);
      
      let style = C.reset;
      if (highlight.has(relPath)) style = C.yellow;
      else if (dim.has(relPath)) style = C.dim;
      else style = colorByExt(entry.name, entry.isDirectory());
      
      const icon = fileIcon(entry.name, entry.isDirectory());
      const name = entry.isDirectory() ? `${C.bold}${entry.name}/${C.reset}` : entry.name;
      
      lines.push(`${prefix}${conn}${style}${icon}${name}${C.reset}`);
      count++;
      
      if (entry.isDirectory()) {
        walk(fullPath, depth + 1, nextPrefix);
      }
    }
    
    if (overflow > 0) {
      lines.push(`${prefix}${BRANCH}${C.dim}… +${overflow} more${C.reset}`);
    }
  }
  
  walk(rootPath, 1, "");
  return lines.join("\n");
}

module.exports = {
  hasUnicode,
  G,
  renderTree,
  renderMarkdown,
  renderInline,
  stripHeadingMarkers,
  highlightCode,
  highlightJS,
  highlightBash,
  highlightJSON,
  highlightPython,
  highlightGo,
  highlightRust,
  highlightCSS,
  highlightHTML,
  renderTable,
  displayWidth,
  renderProgress,
  wrapAnsi,
  StreamRenderer,
};
