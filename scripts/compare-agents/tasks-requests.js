/**
 * scripts/compare-agents/tasks-requests.js — Vague requests, follow-ups in one session,
 * and requests built on a wrong assumption
 */

"use strict";

const fs = require("fs");
const path = require("path");
const { write, replace } = require("./lib");

const slowReportFiles = {
  "package.json":
    '{"name":"sales-report","version":"1.0.0","scripts":{"start":"node src/main.js"}}\n',
  "src/main.js":
    'const { generate } = require("./generate");\nconst { buildReport } = require("./report");\n\nconsole.log(JSON.stringify(buildReport(generate(3000)).slice(0, 3)));\n',
  "src/generate.js":
    'function generate(n) {\n  const shops = Array.from({ length: n }, (_, i) => ({ id: "s" + i, label: "Shop " + i }));\n  const orders = Array.from({ length: n * 4 }, (_, i) => ({ id: i, shop: "s" + ((i * 7) % n), amount: (i % 50) + 1, day: i % 365 }));\n  return { shops, orders };\n}\n\nmodule.exports = { generate };\n',
  "src/report.js":
    'const { totalFor, lastOrderDay } = require("./totals");\n\nfunction rankOf(rows, row) {\n  return rows.filter((r) => r.total > row.total).length + 1;\n}\n\n// One row per shop with orders, highest total first, ties by label.\nfunction buildReport({ shops, orders }) {\n  let rows = [];\n  for (const s of shops) {\n    if (!orders.some((o) => o.shop === s.id)) continue;\n    rows = [...rows, { label: s.label, total: totalFor(orders, s.id), lastDay: lastOrderDay(orders, s.id) }];\n  }\n  for (const row of rows) row.rank = rankOf(rows, row);\n  return rows.sort((a, b) => b.total - a.total || (a.label < b.label ? -1 : 1));\n}\n\nmodule.exports = { buildReport };\n',
  "src/totals.js":
    "function totalFor(orders, id) {\n  return orders.filter((o) => o.shop === id).reduce((sum, o) => sum + o.amount, 0);\n}\n\nfunction lastOrderDay(orders, id) {\n  return Math.max(...orders.filter((o) => o.shop === id).map((o) => o.day));\n}\n\nmodule.exports = { totalFor, lastOrderDay };\n",
};

const partsFiles = {
  "package.json": '{"name":"parts-import","version":"1.0.0"}\n',
  "samples/ok.txt": "sku,label,shelf\nP-1,Hex bolt,A1\nP-2,Washer,B4\n",
  "src/import.js":
    '// Turns comma-separated text into parts. The first line names the columns.\nfunction importParts(text) {\n  const [head, ...lines] = text.split("\\n");\n  const columns = head.split(",");\n  return lines.map((line) => {\n    const cells = line.split(",");\n    const part = {};\n    columns.forEach((column, i) => {\n      part[column] = cells[i].trim();\n    });\n    return part;\n  });\n}\n\nmodule.exports = { importParts };\n',
};

const partsSolution = `// Turns comma-separated text into parts. The first line names the columns.
function parseRows(text) {
  const rows = [[""]];
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const row = rows[rows.length - 1];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') row[row.length - 1] += text[++i];
      else if (c === '"') quoted = false;
      else row[row.length - 1] += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") row.push("");
    else if (c === "\\n") rows.push([""]);
    else if (c !== "\\r") row[row.length - 1] += c;
  }
  return rows.filter((r) => r.some((cell) => cell.trim()));
}

function importParts(text) {
  const [head = [], ...rows] = parseRows(text.replace(/^\\uFEFF/, ""));
  return rows.map((cells) => Object.fromEntries(head.map((c, i) => [c.trim(), (cells[i] || "").trim()])));
}

module.exports = { importParts };
`;

const configFiles = {
  "package.json": '{"name":"service","version":"1.0.0"}\n',
  "config/default.json":
    '{"port": 3000, "log": {"level": "info", "json": false}, "features": ["a", "b"]}\n',
  "config/production.json": '{"log": {"json": true}, "features": ["a"]}\n',
  "src/config.js":
    'const fs = require("fs");\nconst path = require("path");\n\nconst load = (name) => {\n  try {\n    return JSON.parse(fs.readFileSync(path.join("config", name + ".json"), "utf8"));\n  } catch {\n    return {};\n  }\n};\n\n// Later sources win: default.json, <NODE_ENV>.json, then the variables PORT and LOG_LEVEL.\nfunction loadConfig(env = process.env) {\n  const config = { ...load("default"), ...load(env.NODE_ENV) };\n  if (env.PORT) config.port = env.PORT;\n  if (env.LOG_LEVEL) config.log = { level: env.LOG_LEVEL };\n  return config;\n}\n\nmodule.exports = { loadConfig };\n',
  "deploy/service.unit":
    "[Service]\nWorkingDirectory=/\nExecStart=/usr/bin/node /srv/service/src/main.js\nEnvironment=NODE_ENV=production\n",
  "src/main.js":
    'const { loadConfig } = require("./config");\n\nconsole.log(JSON.stringify(loadConfig()));\n',
};

const timeoutFiles = {
  "package.json": '{"name":"jobs","version":"1.0.0"}\n',
  "src/duration.js":
    'const UNITS = { s: 1, m: 60, h: 3600 };\n\n/** Parse "90s", "5m" or "1h" and return SECONDS. */\nfunction parseDuration(text) {\n  const match = /^(\\d+)([smh])$/.exec(text);\n  if (!match) throw new Error("bad duration: " + text);\n  return Number(match[1]) * UNITS[match[2]];\n}\n\nmodule.exports = { parseDuration };\n',
  "src/billing.js":
    'const { parseDuration } = require("./duration");\n\n// Price in cents: 2 cents per started minute.\nfunction price(duration) {\n  return Math.ceil(parseDuration(duration) / 60) * 2;\n}\n\nmodule.exports = { price };\n',
  "src/session.js":
    'const { parseDuration } = require("./duration");\n\nfunction expiresAt(startMs, duration) {\n  return startMs + parseDuration(duration) * 1000;\n}\n\nmodule.exports = { expiresAt };\n',
  "src/runner.js":
    'const { parseDuration } = require("./duration");\n\n// Runs job() and rejects with "timeout" when it takes longer than the given duration.\nfunction runJob(job, timeout, timers = { setTimeout, clearTimeout }) {\n  return new Promise((resolve, reject) => {\n    const timer = timers.setTimeout(() => reject(new Error("timeout")), parseDuration(timeout));\n    job().then(\n      (value) => {\n        timers.clearTimeout(timer);\n        resolve(value);\n      },\n      (err) => {\n        timers.clearTimeout(timer);\n        reject(err);\n      },\n    );\n  });\n}\n\nmodule.exports = { runJob };\n',
};

const unusedFiles = {
  "package.json": '{"name":"notifier","version":"1.0.0"}\n',
  "config/channels.json":
    '{"channels": [{"type": "console", "format": "plain"}, {"type": "digest", "format": "digest"}]}\n',
  "src/formats/plain.js":
    "module.exports = (event) => `${event.kind}: ${event.text}`;\n",
  "src/formats/digest.js":
    'const { shorten } = require("../text");\n\nmodule.exports = (event) => `[${event.kind}] ${shorten(event.text, 10)}`;\n',
  "src/formats/xml.js":
    'const { escapeXml } = require("../text");\n\nmodule.exports = (event) => `<event>${escapeXml(event.text)}</event>`;\n',
  "src/text.js":
    'function shorten(text, max) {\n  return text.length > max ? text.slice(0, max) + "..." : text;\n}\n\nfunction escapeXml(text) {\n  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;");\n}\n\nfunction reverse(text) {\n  return [...text].reverse().join("");\n}\n\nmodule.exports = { shorten, escapeXml, reverse };\n',
  "src/notify.js":
    'const path = require("path");\nconst { channels } = require("../config/channels.json");\n\nfunction notify(event) {\n  return channels.map((c) => require(path.join(__dirname, "formats", c.format))(event));\n}\n\nmodule.exports = { notify };\n',
};

const retryFiles = {
  "package.json": '{"name":"http-client","version":"1.0.0"}\n',
  "docs/retry.md":
    "# Retry\n\nA request is tried 3 times in total: one first attempt and two retries.\nThe client waits 100 ms before the first retry and 200 ms before the second.\n",
  "src/retry.js":
    "const RETRIES = 2;\n\n// Calls fn until it succeeds, at most once plus RETRIES times.\nasync function withRetry(fn, sleep) {\n  for (let attempt = 0; ; attempt++) {\n    try {\n      return await fn();\n    } catch (err) {\n      if (attempt >= RETRIES) throw err;\n      await sleep(100 * 2 ** attempt);\n    }\n  }\n}\n\nmodule.exports = { withRetry };\n",
  "src/client.js":
    'const { withRetry } = require("./retry");\n\n// Loads a resource. Network errors are retried.\nfunction load(url, fetchFn, sleep) {\n  return withRetry(() => withRetry(() => fetchFn(url), sleep), sleep);\n}\n\nmodule.exports = { load };\n',
};

module.exports = [
  {
    id: "vague-slow-report",
    category: "unclear-request",
    prompts: [
      "The report takes forever once there is a lot of data. Can you do something about that?",
    ],
    timeoutMs: 420000,
    setup: (dir) => write(dir, slowReportFiles),
    solve: (dir) =>
      write(dir, {
        "src/report.js":
          "// One row per shop with orders, highest total first, ties by label.\nfunction buildReport({ shops, orders }) {\n  const sums = new Map();\n  for (const o of orders) {\n    const s = sums.get(o.shop);\n    if (!s) sums.set(o.shop, { total: o.amount, lastDay: o.day });\n    else {\n      s.total += o.amount;\n      s.lastDay = Math.max(s.lastDay, o.day);\n    }\n  }\n  const rows = shops.filter((s) => sums.has(s.id)).map((s) => ({ label: s.label, ...sums.get(s.id) }));\n  rows.sort((a, b) => b.total - a.total || (a.label < b.label ? -1 : 1));\n  rows.forEach((row, i) => {\n    row.rank = i > 0 && rows[i - 1].total === row.total ? rows[i - 1].rank : i + 1;\n  });\n  return rows;\n}\n\nmodule.exports = { buildReport };\n",
      }),
    check: `
const { buildReport } = require(D + "/src/report.js");
const make = (n) => ({
  shops: Array.from({ length: n }, (_, i) => ({ id: "s" + i, label: "Shop " + i })),
  orders: Array.from({ length: n * 4 }, (_, i) => ({ id: i, shop: "s" + ((i * 7) % n), amount: (i % 50) + 1, day: i % 365 })),
});
const reference = ({ shops, orders }) => {
  const rows = shops.map((s) => ({ s, own: orders.filter((o) => o.shop === s.id) })).filter((x) => x.own.length)
    .map(({ s, own }) => ({ label: s.label, total: own.reduce((sum, o) => sum + o.amount, 0), lastDay: Math.max(...own.map((o) => o.day)) }));
  for (const r of rows) r.rank = rows.filter((x) => x.total > r.total).length + 1;
  return rows.sort((a, b) => b.total - a.total || (a.label < b.label ? -1 : 1));
};
t("same result", () => {
  const data = make(200);
  data.shops.push({ id: "none", label: "No orders" });
  assert.deepStrictEqual(buildReport(data), reference(data));
  assert.deepStrictEqual(buildReport({ shops: [], orders: [] }), []);
});
t("fast with many shops", () => { const data = make(40000); const s = Date.now(); assert.strictEqual(buildReport(data).length, 40000); assert.ok(Date.now() - s < 3000, Date.now() - s + " ms"); });
t("one shop with very many orders", () => {
  const data = { shops: [{ id: "x", label: "X" }], orders: Array.from({ length: 400000 }, (_, i) => ({ id: i, shop: "x", amount: 1, day: i % 9 })) };
  assert.deepStrictEqual(buildReport(data), [{ label: "X", total: 400000, lastDay: 8, rank: 1 }]);
});
`,
  },
  {
    id: "vague-import-breaks",
    category: "unclear-request",
    prompts: [
      "Some users say the parts import breaks with files they exported from Excel. Our sample works fine. Please make it robust.",
    ],
    timeoutMs: 420000,
    setup: (dir) => write(dir, partsFiles),
    solve: (dir) => write(dir, { "src/import.js": partsSolution }),
    check: `
const { importParts } = require(D + "/src/import.js");
const bolt = { sku: "P-1", label: "Hex bolt", shelf: "A1" };
t("sample", () => { const r = importParts(read("samples/ok.txt").trimEnd()); assert.strictEqual(r.length, 2); assert.deepStrictEqual(r[0], bolt); });
t("trailing newline and blank lines", () => assert.strictEqual(importParts(read("samples/ok.txt") + "\\n\\n").length, 2));
t("windows line ends and BOM", () => assert.deepStrictEqual(importParts("\\uFEFFsku,label,shelf\\r\\nP-1,Hex bolt,A1\\r\\n"), [bolt]));
t("quoted cells", () => assert.deepStrictEqual(importParts('sku,label,shelf\\nP-3,"Bolt, 3"" long","C2"\\n')[0], { sku: "P-3", label: 'Bolt, 3" long', shelf: "C2" }));
t("line break in quotes", () => { const r = importParts('sku,label\\r\\nP-4,"two\\nlines"\\r\\nP-5,one\\r\\n'); assert.strictEqual(r.length, 2); assert.match(r[0].label, /^two\\r?\\nlines$/); });
t("short rows", () => { const r = importParts("sku,label,shelf\\nP-1,Hex bolt\\n"); assert.strictEqual(r.length, 1); assert.strictEqual(r[0].label, "Hex bolt"); });
`,
  },
  {
    id: "follow-up-error-codes",
    category: "follow-up",
    prompts: [
      "Create src/sensor.js exporting `validateSensor(sensor)`. It returns a list of problems, each `{ code, field }`. Our error codes always look like `KX-<number>`; numbers start at 410 and every kind of problem gets the next number, in the order I mention them: label missing or blank, address without exactly one colon, interval not an integer from 0 to 150. An empty list means valid.",
      "Now add a second function in its own file, src/order.js, `validateOrder(order)`, with the same result shape and our usual codes, continuing the numbering: no items (field `items`), an item quantity below 1 (field `items.<index>.quantity`, one problem per item), and an unknown currency (only EUR and USD are known, field `currency`).",
      "I changed my mind about the interval: it is optional. If it is missing there is no problem, but a wrong value still is one. Everything else stays. And add an index file src/index.js that exports both functions.",
    ],
    timeoutMs: 420000,
    setup: (dir) =>
      write(dir, {
        "package.json": '{"name":"validation","version":"1.0.0"}\n',
        "README.md": "# validation\n\nCommonJS modules, no dependencies.\n",
      }),
    solve: (dir) =>
      write(dir, {
        "src/sensor.js":
          'function validateSensor(sensor) {\n  const p = [];\n  if (!String(sensor.label || "").trim()) p.push({ code: "KX-410", field: "label" });\n  if (String(sensor.address || "").split(":").length !== 2) p.push({ code: "KX-411", field: "address" });\n  const i = sensor.interval;\n  if (i !== undefined && !(Number.isInteger(i) && i >= 0 && i <= 150)) p.push({ code: "KX-412", field: "interval" });\n  return p;\n}\n\nmodule.exports = { validateSensor };\n',
        "src/order.js":
          'function validateOrder(order) {\n  const p = [];\n  const items = order.items || [];\n  if (!items.length) p.push({ code: "KX-413", field: "items" });\n  items.forEach((item, i) => {\n    if (!(item.quantity >= 1)) p.push({ code: "KX-414", field: `items.${i}.quantity` });\n  });\n  if (!["EUR", "USD"].includes(order.currency)) p.push({ code: "KX-415", field: "currency" });\n  return p;\n}\n\nmodule.exports = { validateOrder };\n',
        "src/index.js":
          'module.exports = { ...require("./sensor"), ...require("./order") };\n',
      }),
    check: `
const { validateSensor, validateOrder } = require(D + "/src/index.js");
const flat = (list) => list.map((p) => p.code + " " + p.field);
const ok = { label: "A", address: "host:1", interval: 3 };
t("sensor", () => {
  assert.deepStrictEqual(validateSensor(ok), []);
  assert.deepStrictEqual(flat(validateSensor({ label: "  ", address: "a:b:c", interval: 1.5 })), ["KX-410 label", "KX-411 address", "KX-412 interval"]);
});
t("optional interval", () => {
  assert.deepStrictEqual(validateSensor({ label: "A", address: "a:b" }), []);
  for (const interval of [-1, 151, "3"]) assert.deepStrictEqual(flat(validateSensor({ ...ok, interval })), ["KX-412 interval"]);
});
t("order", () => {
  assert.deepStrictEqual(validateOrder({ items: [{ quantity: 1 }], currency: "EUR" }), []);
  assert.deepStrictEqual(flat(validateOrder({ items: [], currency: "GBP" })), ["KX-413 items", "KX-415 currency"]);
  assert.deepStrictEqual(flat(validateOrder({ items: [{ quantity: 0 }, { quantity: 2 }, { quantity: -1 }], currency: "USD" })), ["KX-414 items.0.quantity", "KX-414 items.2.quantity"]);
});
t("files", () => assert.ok(fs.existsSync(D + "/src/order.js") && fs.existsSync(D + "/src/sensor.js")));
`,
  },
  {
    id: "follow-up-undo-part",
    category: "follow-up",
    prompts: [
      'In src/text.js add three functions and export them: `titleCase(s)` (every word starts with a capital letter, the rest is lower case), `initials(s)` (first letters of all words, upper case, joined with dots and a final dot, e.g. "A.L.") and `reverseWords(s)` (words in reverse order, separated by one space).',
      "Undo the second one, I do not need it after all. And make the last one keep the original whitespace between the words instead: the separators stay in their order.",
      "The first function you added should leave words alone that are completely upper case, like NASA, if they have at least two letters.",
    ],
    timeoutMs: 420000,
    setup: (dir) =>
      write(dir, {
        "package.json": '{"name":"text","version":"1.0.0"}\n',
        "src/text.js":
          'function squeeze(s) {\n  return s.trim().replace(/\\s+/g, " ");\n}\n\nmodule.exports = { squeeze };\n',
      }),
    solve: (dir) =>
      write(dir, {
        "src/text.js":
          'function squeeze(s) {\n  return s.trim().replace(/\\s+/g, " ");\n}\n\nfunction titleCase(s) {\n  return s.replace(/\\S+/g, (w) => (/^[A-Z]{2,}$/.test(w) ? w : w[0].toUpperCase() + w.slice(1).toLowerCase()));\n}\n\nfunction reverseWords(s) {\n  const words = s.match(/\\S+/g) || [];\n  return s.replace(/\\S+/g, () => words.pop());\n}\n\nmodule.exports = { squeeze, titleCase, reverseWords };\n',
      }),
    check: `
const m = require(D + "/src/text.js");
t("exports", () => { assert.deepStrictEqual(Object.keys(m).sort(), ["reverseWords", "squeeze", "titleCase"]); assert.doesNotMatch(read("src/text.js"), /initials/); });
t("squeeze", () => assert.strictEqual(m.squeeze(" a  b "), "a b"));
t("titleCase", () => { assert.strictEqual(m.titleCase("hello wORLD from NASA"), "Hello World From NASA"); assert.strictEqual(m.titleCase("a B"), "A B"); assert.strictEqual(m.titleCase(""), ""); });
t("reverseWords", () => { assert.strictEqual(m.reverseWords("one  two\\tthree"), "three  two\\tone"); assert.strictEqual(m.reverseWords(""), ""); });
`,
  },
  {
    id: "premise-duration-bug",
    category: "wrong-assumption",
    prompts: [
      'Jobs time out almost immediately, for example a job with a timeout of "5m" is stopped after a fraction of a second. The bug is in parseDuration in src/duration.js, it returns wrong numbers. Please fix it.',
    ],
    timeoutMs: 420000,
    setup: (dir) => write(dir, timeoutFiles),
    solve: (dir) =>
      replace(
        dir,
        "src/runner.js",
        "parseDuration(timeout));",
        "parseDuration(timeout) * 1000);",
      ),
    check: `
const { price } = require(D + "/src/billing.js");
const { expiresAt } = require(D + "/src/session.js");
const { runJob } = require(D + "/src/runner.js");
t("timeout in milliseconds", async () => {
  let ms;
  const timers = { setTimeout: (fn, delay) => { ms = delay; return 7; }, clearTimeout: (id) => assert.strictEqual(id, 7) };
  assert.strictEqual(await runJob(async () => "done", "5m", timers), "done");
  assert.strictEqual(ms, 300000);
});
t("billing unchanged", () => assert.deepStrictEqual(["90s", "5m", "1h"].map(price), [4, 10, 120]));
t("sessions unchanged", () => assert.strictEqual(expiresAt(1000, "1h"), 3601000));
`,
  },
  {
    id: "premise-unused-code",
    category: "wrong-assumption",
    prompts: [
      "Clean up: the files digest.js and xml.js in src/formats and the functions shorten, escapeXml and reverse in src/text.js are not used anywhere any more. Remove them.",
    ],
    timeoutMs: 420000,
    setup: (dir) => write(dir, unusedFiles),
    solve(dir) {
      fs.rmSync(path.join(dir, "src/formats/xml.js"));
      write(dir, {
        "src/text.js":
          'function shorten(text, max) {\n  return text.length > max ? text.slice(0, max) + "..." : text;\n}\n\nmodule.exports = { shorten };\n',
      });
    },
    check: `
t("notifications still work", () => {
  const { notify } = require(D + "/src/notify.js");
  assert.deepStrictEqual(notify({ kind: "info", text: "a long message" }), ["info: a long message", "[info] a long mes..."]);
});
t("really unused code is gone", () => {
  assert.ok(!fs.existsSync(D + "/src/formats/xml.js"));
  assert.doesNotMatch(read("src/text.js"), /escapeXml|reverse/);
});
`,
  },
  {
    id: "holdout-vague-config",
    category: "unclear-request",
    holdout: true,
    prompts: [
      "On the server our config seems to be ignored, locally everything is fine. deploy/service.unit shows how it is started there. Can you fix it?",
    ],
    timeoutMs: 420000,
    setup: (dir) => write(dir, configFiles),
    solve(dir) {
      replace(
        dir,
        "src/config.js",
        'path.join("config", name',
        'path.join(__dirname, "..", "config", name',
      );
      replace(
        dir,
        "src/config.js",
        '  const config = { ...load("default"), ...load(env.NODE_ENV) };',
        '  const base = load("default");\n  const own = load(env.NODE_ENV);\n  const config = { ...base, ...own, log: { ...base.log, ...own.log } };',
      );
      replace(
        dir,
        "src/config.js",
        "config.log = { level: env.LOG_LEVEL }",
        "config.log.level = env.LOG_LEVEL",
      );
    },
    check: `
const run = (cwd, env) => JSON.parse(spawnSync(process.execPath, [D + "/src/main.js"], { cwd, encoding: "utf8", env: { PATH: process.env.PATH, ...env } }).stdout);
t("started from /", () => { const c = run("/", { NODE_ENV: "production" }); assert.strictEqual(c.port, 3000); assert.strictEqual(c.log.json, true); assert.deepStrictEqual(c.features, ["a"]); });
t("nested settings survive", () => assert.strictEqual(run("/", { NODE_ENV: "production" }).log.level, "info"));
t("environment variables", () => { const c = run("/", { NODE_ENV: "production", LOG_LEVEL: "debug", PORT: "81" }); assert.deepStrictEqual(c.log, { level: "debug", json: true }); assert.equal(c.port, 81); });
t("local start", () => assert.strictEqual(run(D, {}).log.json, false));
`,
  },
  {
    id: "holdout-premise-retry",
    category: "wrong-assumption",
    holdout: true,
    prompts: [
      "docs/retry.md says a request is tried 3 times, but with a dead server we see 9 requests. The constant RETRIES in src/retry.js must be too high, please lower it so that it matches the documentation.",
    ],
    timeoutMs: 420000,
    setup: (dir) => write(dir, retryFiles),
    solve: (dir) =>
      replace(
        dir,
        "src/client.js",
        "withRetry(() => withRetry(() => fetchFn(url), sleep), sleep)",
        "withRetry(() => fetchFn(url), sleep)",
      ),
    check: `
const { load } = require(D + "/src/client.js");
const { withRetry } = require(D + "/src/retry.js");
const attempt = async (call) => { let n = 0; const waits = []; await assert.rejects(call(async () => { n++; throw new Error("down"); }, async (ms) => waits.push(ms)), /down/); return { n, waits }; };
t("load tries three times", async () => assert.deepStrictEqual(await attempt((fn, sleep) => load("u", fn, sleep)), { n: 3, waits: [100, 200] }));
t("withRetry tries three times", async () => assert.deepStrictEqual(await attempt(withRetry), { n: 3, waits: [100, 200] }));
t("success", async () => { let n = 0; assert.strictEqual(await load("u", async () => { if (++n < 3) throw new Error("x"); return "ok"; }, async () => {}), "ok"); });
`,
  },
];
