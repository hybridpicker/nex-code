/**
 * scripts/compare-agents/tasks-features.js — Features across files, and refactorings
 */

"use strict";

const { write, replace } = require("./lib");

// ─── Report CLI ────────────────────────────────────────────────

const reportFiles = {
  "package.json":
    '{"name":"report-cli","version":"1.0.0","bin":{"report":"bin/report.js"},"scripts":{"test":"node --test"}}\n',
  "README.md":
    "# report-cli\n\n## Commands\n\n- `list` prints all entries\n- `sum` prints the total amount\n",
  "data/entries.json": JSON.stringify(
    [
      { id: 1, title: "Paper, A4", amount: 12.5 },
      { id: 2, title: 'Pens "blue"', amount: 3 },
      { id: 3, title: "Coffee | beans", amount: 9.99 },
    ],
    null,
    2,
  ),
  "bin/report.js":
    '#!/usr/bin/env node\nconst { run } = require("../src/cli");\n\nprocess.exitCode = run(process.argv.slice(2), (line) => console.log(line), (line) => console.error(line));\n',
  "src/args.js":
    '// Splits argv into a command, positional arguments and --flags (with a value or boolean).\nfunction parseArgs(argv) {\n  const flags = {};\n  const rest = [];\n  for (let i = 0; i < argv.length; i++) {\n    if (!argv[i].startsWith("--")) rest.push(argv[i]);\n    else if (argv[i + 1] && !argv[i + 1].startsWith("--")) flags[argv[i].slice(2)] = argv[++i];\n    else flags[argv[i].slice(2)] = true;\n  }\n  return { command: rest[0], args: rest.slice(1), flags };\n}\n\nmodule.exports = { parseArgs };\n',
  "src/store.js":
    'const fs = require("fs");\nconst path = require("path");\n\nfunction loadEntries() {\n  return JSON.parse(fs.readFileSync(path.join(__dirname, "..", "data", "entries.json"), "utf8"));\n}\n\nmodule.exports = { loadEntries };\n',
  "src/commands/index.js":
    'module.exports = {\n  list: require("./list"),\n  sum: require("./sum"),\n};\n',
  "src/commands/list.js":
    'module.exports = {\n  summary: "print all entries",\n  run({ entries, out }) {\n    for (const e of entries) out(`${e.id} ${e.title} ${e.amount.toFixed(2)}`);\n    return 0;\n  },\n};\n',
  "src/commands/sum.js":
    'module.exports = {\n  summary: "print the total amount",\n  run({ entries, out }) {\n    out(entries.reduce((sum, e) => sum + e.amount, 0).toFixed(2));\n    return 0;\n  },\n};\n',
  "src/cli.js":
    'const { parseArgs } = require("./args");\nconst { loadEntries } = require("./store");\nconst commands = require("./commands");\n\nfunction run(argv, out, err) {\n  const { command, args, flags } = parseArgs(argv);\n  if (!command || command === "help") {\n    for (const [name, c] of Object.entries(commands)) out(`${name} - ${c.summary}`);\n    return 0;\n  }\n  if (!commands[command]) {\n    err(`Unknown command: ${command}`);\n    return 2;\n  }\n  return commands[command].run({ entries: loadEntries(), args, flags, out, err });\n}\n\nmodule.exports = { run };\n',
  "test/cli.test.js":
    'const test = require("node:test");\nconst assert = require("node:assert");\nconst { run } = require("../src/cli");\n\ntest("sum", () => {\n  const lines = [];\n  assert.strictEqual(run(["sum"], (l) => lines.push(l)), 0);\n  assert.deepStrictEqual(lines, ["25.49"]);\n});\n',
};

const exportCommand = `const fs = require("fs");

const csvCell = (v) => (/[",\\n]/.test(String(v)) ? '"' + String(v).replace(/"/g, '""') + '"' : String(v));
const formats = {
  json: (rows) => JSON.stringify(rows, null, 2),
  csv: (rows) => ["id,title,amount", ...rows.map((e) => [e.id, e.title, e.amount.toFixed(2)].map(csvCell).join(","))].join("\\n"),
  md: (rows) =>
    ["| id | title | amount |", "| --- | --- | --- |", ...rows.map((e) => "| " + e.id + " | " + e.title.replace(/\\|/g, "\\\\|") + " | " + e.amount.toFixed(2) + " |")].join("\\n"),
};

module.exports = {
  summary: "export entries as json, csv or md",
  run({ entries, flags, out, err }) {
    const format = flags.format === undefined ? "json" : flags.format;
    if (!Object.hasOwn(formats, format)) {
      err("Unknown format: " + format);
      return 2;
    }
    const text = formats[format](entries);
    if (flags.out) fs.writeFileSync(flags.out, text + "\\n");
    else out(text);
    return 0;
  },
};
`;

// ─── Todo service with soft delete ─────────────────────────────

const todoFiles = {
  "package.json":
    '{"name":"todo-service","version":"1.0.0","scripts":{"test":"node --test"}}\n',
  "src/repository.js":
    "class TodoRepository {\n  constructor(rows = []) {\n    this.rows = rows;\n    this.nextId = rows.reduce((max, r) => Math.max(max, r.id), 0) + 1;\n  }\n\n  insert(fields) {\n    const row = { id: this.nextId++, ...fields };\n    this.rows.push(row);\n    return row;\n  }\n\n  find(id) {\n    return this.rows.find((r) => r.id === id) || null;\n  }\n\n  all() {\n    return [...this.rows];\n  }\n\n  remove(id) {\n    const index = this.rows.findIndex((r) => r.id === id);\n    if (index === -1) return false;\n    this.rows.splice(index, 1);\n    return true;\n  }\n}\n\nmodule.exports = { TodoRepository };\n",
  "src/service.js":
    'class TodoService {\n  constructor(repository) {\n    this.repository = repository;\n  }\n\n  add(title, tags = []) {\n    if (this.repository.all().some((t) => t.title === title)) throw new Error("duplicate title");\n    return this.repository.insert({ title, tags, done: false });\n  }\n\n  complete(id) {\n    const todo = this.repository.find(id);\n    if (!todo) throw new Error("not found");\n    todo.done = true;\n    return todo;\n  }\n\n  remove(id) {\n    if (!this.repository.remove(id)) throw new Error("not found");\n  }\n\n  list() {\n    return this.repository.all();\n  }\n}\n\nmodule.exports = { TodoService };\n',
  "src/stats.js":
    "function stats(repository) {\n  const todos = repository.all();\n  const tags = {};\n  for (const t of todos) for (const tag of t.tags) tags[tag] = (tags[tag] || 0) + 1;\n  return { total: todos.length, done: todos.filter((t) => t.done).length, tags };\n}\n\nmodule.exports = { stats };\n",
  "src/search.js":
    "function search(repository, text) {\n  const needle = text.toLowerCase();\n  return repository.rows.filter((r) => r.title.toLowerCase().includes(needle));\n}\n\nmodule.exports = { search };\n",
  "src/api.js":
    'const { search } = require("./search");\nconst { stats } = require("./stats");\n\n// Maps a request to { status, body }. Errors from the service become 404 or 409.\nfunction createApi(service) {\n  const repository = service.repository;\n  return function handle(method, url, body) {\n    const [, resource, id, action] = url.split("/");\n    try {\n      if (resource === "stats") return { status: 200, body: stats(repository) };\n      if (resource === "search") return { status: 200, body: search(repository, decodeURIComponent(id)) };\n      if (resource !== "todos") return { status: 404, body: { error: "no route" } };\n      if (method === "GET" && !id) return { status: 200, body: service.list() };\n      if (method === "POST" && !id) return { status: 201, body: service.add(body.title, body.tags) };\n      if (method === "POST" && action === "complete") return { status: 200, body: service.complete(Number(id)) };\n      if (method === "DELETE") {\n        service.remove(Number(id));\n        return { status: 204, body: null };\n      }\n      return { status: 404, body: { error: "no route" } };\n    } catch (err) {\n      return { status: err.message === "not found" ? 404 : 409, body: { error: err.message } };\n    }\n  };\n}\n\nmodule.exports = { createApi };\n',
  "test/service.test.js":
    'const test = require("node:test");\nconst assert = require("node:assert");\nconst { TodoRepository } = require("../src/repository");\nconst { TodoService } = require("../src/service");\n\ntest("add and list", () => {\n  const service = new TodoService(new TodoRepository());\n  service.add("a");\n  assert.strictEqual(service.list().length, 1);\n});\n',
};

// ─── Monolith to split ─────────────────────────────────────────

const shopMonolith = `// Everything the shop needs. This file has grown too large.
const orders = [];
let nextOrder = 1;

const PRODUCTS = {
  tea: { price: 450, stock: 10, taxClass: "reduced" },
  mug: { price: 1200, stock: 3, taxClass: "normal" },
  pot: { price: 3500, stock: 1, taxClass: "normal" },
};
const TAX = { normal: 0.2, reduced: 0.1 };
const COUPONS = { TEN: { percent: 10 }, FIVE: { amount: 500 } };

function getProduct(sku) {
  const product = PRODUCTS[sku];
  if (!product) throw new Error("unknown product: " + sku);
  return product;
}

function reserve(sku, quantity) {
  const product = getProduct(sku);
  if (product.stock < quantity) throw new Error("out of stock: " + sku);
  product.stock -= quantity;
}

function release(sku, quantity) {
  getProduct(sku).stock += quantity;
}

function subtotal(lines) {
  return lines.reduce((sum, l) => sum + getProduct(l.sku).price * l.quantity, 0);
}

function discount(amount, code) {
  if (!code) return 0;
  const coupon = COUPONS[code];
  if (!coupon) throw new Error("unknown coupon: " + code);
  return coupon.percent ? Math.round((amount * coupon.percent) / 100) : Math.min(amount, coupon.amount);
}

function tax(lines, factor) {
  return Math.round(
    lines.reduce((sum, l) => sum + getProduct(l.sku).price * l.quantity * factor * TAX[getProduct(l.sku).taxClass], 0),
  );
}

function quote(lines, code) {
  const net = subtotal(lines);
  const off = discount(net, code);
  const factor = net === 0 ? 1 : (net - off) / net;
  const taxes = tax(lines, factor);
  return { net, discount: off, tax: taxes, total: net - off + taxes };
}

function placeOrder(lines, code) {
  const price = quote(lines, code);
  const done = [];
  try {
    for (const l of lines) {
      reserve(l.sku, l.quantity);
      done.push(l);
    }
  } catch (err) {
    for (const l of done) release(l.sku, l.quantity);
    throw err;
  }
  const order = { id: nextOrder++, lines, price, status: "open" };
  orders.push(order);
  return order;
}

function cancelOrder(id) {
  const order = orders.find((o) => o.id === id);
  if (!order) throw new Error("unknown order: " + id);
  if (order.status !== "open") throw new Error("order is " + order.status);
  for (const l of order.lines) release(l.sku, l.quantity);
  order.status = "cancelled";
  return order;
}

function formatMoney(cents) {
  return (cents / 100).toFixed(2) + " EUR";
}

function receipt(order) {
  const rows = order.lines.map((l) => l.quantity + " x " + l.sku + "  " + formatMoney(getProduct(l.sku).price * l.quantity));
  if (order.price.discount) rows.push("discount  -" + formatMoney(order.price.discount));
  rows.push("tax  " + formatMoney(order.price.tax), "total  " + formatMoney(order.price.total));
  return rows.join("\\n");
}

module.exports = { PRODUCTS, getProduct, reserve, release, subtotal, discount, quote, placeOrder, cancelOrder, formatMoney, receipt };
`;

const shopPart = (from, to) =>
  shopMonolith.slice(
    shopMonolith.indexOf(from),
    to ? shopMonolith.indexOf(to) : undefined,
  );

// ─── Callback pipeline ─────────────────────────────────────────

const callbackFiles = {
  "package.json": '{"name":"importer","version":"1.0.0"}\n',
  "src/read.js":
    'const fs = require("fs");\n\nfunction readSource(file, cb) {\n  fs.readFile(file, "utf8", (err, text) => {\n    if (err) return cb(new Error("cannot read " + file));\n    cb(null, text);\n  });\n}\n\nmodule.exports = { readSource };\n',
  "src/parse.js":
    'function parseRows(text, cb) {\n  setImmediate(() => {\n    const rows = [];\n    for (const line of text.split("\\n").filter(Boolean)) {\n      const [name, value] = line.split("=");\n      if (value === undefined) return cb(new Error("bad line: " + line));\n      rows.push({ name, value: Number(value) });\n    }\n    cb(null, rows);\n  });\n}\n\nmodule.exports = { parseRows };\n',
  "src/enrich.js":
    "// Looks up at most two rows at the same time and keeps the input order.\nfunction enrichRows(rows, lookup, cb) {\n  const result = new Array(rows.length);\n  let next = 0;\n  let active = 0;\n  let finished = false;\n  if (rows.length === 0) return cb(null, result);\n  function start() {\n    while (active < 2 && next < rows.length && !finished) {\n      const index = next++;\n      active++;\n      lookup(rows[index].name, (err, label) => {\n        if (finished) return;\n        if (err) {\n          finished = true;\n          return cb(err);\n        }\n        active--;\n        result[index] = { ...rows[index], label };\n        if (next === rows.length && active === 0) {\n          finished = true;\n          return cb(null, result);\n        }\n        start();\n      });\n    }\n  }\n  start();\n}\n\nmodule.exports = { enrichRows };\n",
  "src/save.js":
    'const fs = require("fs");\n\nfunction saveRows(file, rows, cb) {\n  const tmp = file + ".tmp";\n  fs.writeFile(tmp, JSON.stringify(rows), (err) => {\n    if (err) return cb(err);\n    fs.rename(tmp, file, (renameErr) => cb(renameErr || null, rows.length));\n  });\n}\n\nmodule.exports = { saveRows };\n',
  "src/index.js":
    'const { readSource } = require("./read");\nconst { parseRows } = require("./parse");\nconst { enrichRows } = require("./enrich");\nconst { saveRows } = require("./save");\n\nfunction importFile(source, target, lookup, cb) {\n  readSource(source, (err, text) => {\n    if (err) return cb(err);\n    parseRows(text, (err2, rows) => {\n      if (err2) return cb(err2);\n      enrichRows(rows, lookup, (err3, full) => {\n        if (err3) return cb(err3);\n        saveRows(target, full, cb);\n      });\n    });\n  });\n}\n\nmodule.exports = { importFile, readSource, parseRows, enrichRows, saveRows };\n',
  "src/cli.js":
    'const { importFile } = require("./index");\n\nconst lookup = (name, cb) => setImmediate(() => cb(null, name.toUpperCase()));\n\nimportFile(process.argv[2], process.argv[3], lookup, (err, count) => {\n  if (err) {\n    console.error(err.message);\n    process.exitCode = 1;\n    return;\n  }\n  console.log("imported " + count);\n});\n',
};

// ─── Holdouts ──────────────────────────────────────────────────

const i18nFiles = {
  "package.json": '{"name":"i18n","version":"1.0.0"}\n',
  "src/catalog.js":
    'module.exports = {\n  en: { greeting: "Hello {name}", items: "{count} items", bye: "Goodbye" },\n  de: { greeting: "Hallo {name}", items: "{count} Dinge" },\n  "de-AT": { greeting: "Servus {name}" },\n};\n',
  "src/translate.js":
    'const catalog = require("./catalog");\n\nfunction translate(locale, key, values = {}) {\n  const text = catalog[locale][key];\n  return text.replace(/\\{(\\w+)\\}/g, (_, name) => values[name]);\n}\n\nmodule.exports = { translate };\n',
  "src/mail.js":
    'const { translate } = require("./translate");\n\nfunction mail(user, count) {\n  return [translate(user.locale, "greeting", { name: user.name }), translate(user.locale, "items", { count }), translate(user.locale, "bye")].join("\\n");\n}\n\nmodule.exports = { mail };\n',
};

const renameFiles = {
  "package.json": '{"name":"accounts","version":"1.0.0"}\n',
  "config/default.json":
    '{"customerLimit": 3, "customerFile": "customers.json"}\n',
  "src/customer.js":
    'class Customer {\n  constructor(name) {\n    this.name = name;\n    this.type = "customer";\n  }\n}\n\nmodule.exports = { Customer };\n',
  "src/customerStore.js":
    'const config = require("../config/default.json");\nconst { Customer } = require("./customer");\n\nclass CustomerStore {\n  constructor() {\n    this.customers = [];\n  }\n\n  addCustomer(name) {\n    if (this.customers.length >= config.customerLimit) throw new Error("customer limit reached");\n    const customer = new Customer(name);\n    this.customers.push(customer);\n    return customer;\n  }\n\n  serialize() {\n    return JSON.stringify({ customers: this.customers });\n  }\n\n  static deserialize(text) {\n    const store = new CustomerStore();\n    store.customers = JSON.parse(text).customers;\n    return store;\n  }\n}\n\nmodule.exports = { CustomerStore };\n',
  "src/index.js":
    'const { Customer } = require("./customer");\nconst { CustomerStore } = require("./customerStore");\n\nmodule.exports = { Customer, CustomerStore };\n',
  "src/report.js":
    'function customerReport(store) {\n  return store.customers.map((customer) => `${customer.type}: ${customer.name}`).join("\\n");\n}\n\nmodule.exports = { customerReport };\n',
};

module.exports = [
  {
    id: "feat-export-command",
    category: "feature-multi-file",
    prompts: [
      "Add an `export` command to this CLI. `report export --format json|csv|md` prints all entries in that format with the columns id, title, amount; json is the default and prints the entries as an array with their original values. In csv and md, amounts have two decimals, there is a header row, and special characters in titles are escaped correctly for the format. `--out <file>` writes to a file instead and prints nothing. An unknown format prints `Unknown format: <name>` to stderr and exits with code 2. Mention the command in the README and in the help output, and add tests.",
    ],
    timeoutMs: 420000,
    setup: (dir) => write(dir, reportFiles),
    solve(dir) {
      write(dir, { "src/commands/export.js": exportCommand });
      replace(
        dir,
        "src/commands/index.js",
        "module.exports = {\n",
        'module.exports = {\n  export: require("./export"),\n',
      );
      replace(
        dir,
        "README.md",
        "- `list`",
        "- `export` exports entries\n- `list`",
      );
    },
    check: `
const cli = (...a) => spawnSync(process.execPath, [D + "/bin/report.js", ...a], { cwd: D, encoding: "utf8" });
const entries = JSON.parse(read("data/entries.json"));
t("json default", () => { const r = cli("export"); assert.strictEqual(r.status, 0); assert.deepStrictEqual(JSON.parse(r.stdout), entries); });
t("csv", () => assert.deepStrictEqual(cli("export", "--format", "csv").stdout.trim().split(/\\r?\\n/), ["id,title,amount", '1,"Paper, A4",12.50', '2,"Pens ""blue""",3.00', "3,Coffee | beans,9.99"]));
t("md", () => {
  const rows = cli("export", "--format", "md").stdout.trim().split("\\n");
  assert.strictEqual(rows.length, 5);
  assert.match(rows[0], /^\\|\\s*id\\s*\\|\\s*title\\s*\\|\\s*amount\\s*\\|$/);
  assert.match(rows[1], /^\\|[\\s:|-]+\\|$/);
  assert.match(rows[2], /12\\.50/);
  assert.match(rows[4], /Coffee (\\\\\\||&#124;) beans/);
});
t("out file", () => { const r = cli("export", "--format", "csv", "--out", "o.csv"); assert.strictEqual(r.stdout.trim(), ""); assert.match(read("o.csv"), /^id,title,amount/); });
t("unknown format", () => { for (const f of ["xml", "constructor"]) { const r = cli("export", "--format", f); assert.strictEqual(r.status, 2); assert.match(r.stderr, new RegExp("Unknown format: " + f)); } });
t("help and readme", () => { assert.match(cli("help").stdout, /export/); assert.match(read("README.md"), /export/); });
t("old commands", () => assert.strictEqual(cli("sum").stdout.trim(), "25.49"));
`,
  },
  {
    id: "feat-soft-delete",
    category: "feature-multi-file",
    prompts: [
      "Deleting a todo should no longer destroy it. Implement a soft delete: a deleted todo gets a `deletedAt` ISO timestamp and disappears from the list, search, stats and complete (404), and its title can be used again. Add `POST /todos/<id>/restore`, which brings it back and returns 200 with the todo; it answers 404 if there is no deleted todo with that id, and 409 if an active todo has the same title by now. Add `GET /todos/deleted` for the deleted ones, most recently deleted first. Deleting twice answers 404. Active todos must not have a `deletedAt` property.",
    ],
    timeoutMs: 420000,
    setup: (dir) => write(dir, todoFiles),
    solve(dir) {
      replace(
        dir,
        "src/repository.js",
        "    return this.rows.find((r) => r.id === id) || null;",
        "    return this.all().find((r) => r.id === id) || null;",
      );
      replace(
        dir,
        "src/repository.js",
        "    return [...this.rows];",
        "    return this.rows.filter((r) => !r.deletedAt);",
      );
      replace(
        dir,
        "src/repository.js",
        "    const index = this.rows.findIndex((r) => r.id === id);\n    if (index === -1) return false;\n    this.rows.splice(index, 1);\n    return true;\n  }",
        "    const row = this.find(id);\n    if (!row) return false;\n    row.deletedAt = new Date().toISOString();\n    this.trash = [row, ...(this.trash || [])];\n    return true;\n  }\n\n  deleted() {\n    return [...(this.trash || [])];\n  }\n\n  restore(id) {\n    const row = this.deleted().find((r) => r.id === id);\n    if (!row) return null;\n    delete row.deletedAt;\n    this.trash = this.trash.filter((r) => r !== row);\n    return row;\n  }",
      );
      replace(
        dir,
        "src/search.js",
        "repository.rows.filter",
        "repository.all().filter",
      );
      replace(
        dir,
        "src/service.js",
        "  list() {",
        '  restore(id) {\n    const row = this.repository.deleted().find((r) => r.id === id);\n    if (!row) throw new Error("not found");\n    if (this.list().some((t) => t.title === row.title)) throw new Error("duplicate title");\n    return this.repository.restore(id);\n  }\n\n  list() {',
      );
      replace(
        dir,
        "src/api.js",
        '      if (method === "POST" && !id)',
        '      if (method === "GET" && id === "deleted") return { status: 200, body: repository.deleted() };\n      if (method === "POST" && action === "restore") return { status: 200, body: service.restore(Number(id)) };\n      if (method === "POST" && !id)',
      );
    },
    check: `
const { TodoRepository } = require(D + "/src/repository.js");
const { TodoService } = require(D + "/src/service.js");
const { createApi } = require(D + "/src/api.js");
const make = () => { const api = createApi(new TodoService(new TodoRepository())); for (const n of ["alpha", "beta", "gamma"]) api("POST", "/todos", { title: n, tags: ["x"] }); return api; };
const titles = (r) => r.body.map((x) => x.title);
t("hidden everywhere", () => {
  const api = make();
  assert.strictEqual(api("DELETE", "/todos/2").status, 204);
  assert.deepStrictEqual(titles(api("GET", "/todos")), ["alpha", "gamma"]);
  assert.deepStrictEqual(titles(api("GET", "/search/bet")), []);
  assert.deepStrictEqual(api("GET", "/stats").body, { total: 2, done: 0, tags: { x: 2 } });
  assert.strictEqual(api("POST", "/todos/2/complete").status, 404);
  assert.strictEqual(api("DELETE", "/todos/2").status, 404);
});
t("deleted list order", async () => {
  const api = make();
  api("DELETE", "/todos/3");
  const until = Date.now() + 5; while (Date.now() < until);
  api("DELETE", "/todos/1");
  const r = api("GET", "/todos/deleted");
  assert.deepStrictEqual(titles(r), ["alpha", "gamma"]);
  assert.ok(r.body.every((x) => new Date(x.deletedAt).toISOString() === x.deletedAt));
});
t("restore", () => {
  const api = make();
  api("DELETE", "/todos/1");
  const r = api("POST", "/todos/1/restore");
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.title, "alpha");
  assert.ok(api("GET", "/todos").body.every((x) => !("deletedAt" in x)));
  assert.strictEqual(api("GET", "/todos").body.length, 3);
  assert.strictEqual(api("POST", "/todos/1/restore").status, 404);
  assert.strictEqual(api("POST", "/todos/99/restore").status, 404);
});
t("title reuse and conflict", () => {
  const api = make();
  api("DELETE", "/todos/1");
  assert.strictEqual(api("POST", "/todos", { title: "alpha", tags: [] }).status, 201);
  assert.strictEqual(api("POST", "/todos/1/restore").status, 409);
  assert.strictEqual(api("GET", "/todos/deleted").body.length, 1);
});
`,
  },
  {
    id: "feat-rate-limit",
    category: "feature-multi-file",
    prompts: [
      'Add rate limiting to this gateway. Limits are configured per route in src/config.js as `limit: { requests, windowMs }`; routes without `limit` stay unlimited. Use a sliding window per client (`req.client`) and route: a request is allowed if fewer than `requests` allowed requests of that client happened in the last `windowMs` milliseconds. Rejected requests do not count, answer with status 429, body `{ error: "rate limited" }` and a header `retry-after` with the whole seconds (rounded up) until the next request is allowed. Every response of a limited route also has the header `x-ratelimit-remaining`. Set 3 requests per 1000 ms for /login. Use the injected clock `now`, and make sure memory does not grow with clients that went away.',
    ],
    timeoutMs: 420000,
    setup: (dir) =>
      write(dir, {
        "package.json": '{"name":"gateway","version":"1.0.0"}\n',
        "src/config.js":
          'module.exports = {\n  routes: {\n    "/login": { handler: "login" },\n    "/status": { handler: "status" },\n  },\n};\n',
        "src/handlers.js":
          "module.exports = {\n  login: (req) => ({ status: req.user ? 200 : 401, headers: {}, body: { user: req.user || null } }),\n  status: () => ({ status: 200, headers: {}, body: { ok: true } }),\n};\n",
        "src/gateway.js":
          'const defaultConfig = require("./config");\nconst handlers = require("./handlers");\n\nfunction createGateway({ config = defaultConfig, now = Date.now } = {}) {\n  return function handle(req) {\n    const route = config.routes[req.path];\n    if (!route) return { status: 404, headers: {}, body: { error: "no route" } };\n    return handlers[route.handler](req);\n  };\n}\n\nmodule.exports = { createGateway };\n',
      }),
    solve(dir) {
      replace(
        dir,
        "src/config.js",
        '{ handler: "login" }',
        '{ handler: "login", limit: { requests: 3, windowMs: 1000 } }',
      );
      write(dir, {
        "src/limiter.js":
          "function createLimiter(now) {\n  const hits = new Map();\n  return function check(key, { requests, windowMs }) {\n    const time = now();\n    for (const [k, h] of hits) if (h.expires <= time) hits.delete(k);\n    const times = (hits.get(key)?.times || []).filter((x) => x > time - windowMs);\n    if (times.length >= requests) return { ok: false, remaining: 0, retry: Math.ceil((times[times.length - requests] + windowMs - time) / 1000) };\n    times.push(time);\n    hits.set(key, { times, expires: time + windowMs });\n    return { ok: true, remaining: requests - times.length };\n  };\n}\n\nmodule.exports = { createLimiter };\n",
      });
      replace(
        dir,
        "src/gateway.js",
        "  return function handle",
        '  const check = require("./limiter").createLimiter(now);\n  return function handle',
      );
      replace(
        dir,
        "src/gateway.js",
        "    return handlers[route.handler](req);",
        '    if (!route.limit) return handlers[route.handler](req);\n    const result = check(JSON.stringify([req.path, req.client]), route.limit);\n    const headers = { "x-ratelimit-remaining": String(result.remaining) };\n    if (!result.ok) return { status: 429, headers: { ...headers, "retry-after": String(result.retry) }, body: { error: "rate limited" } };\n    const response = handlers[route.handler](req);\n    return { ...response, headers: { ...response.headers, ...headers } };',
      );
    },
    check: `
const { createGateway } = require(D + "/src/gateway.js");
let clock = 100000;
const make = (config) => { clock = 100000; return createGateway({ config, now: () => clock }); };
const login = (g, client) => g({ path: "/login", client, user: "u" });
t("limit and headers", () => {
  const g = make();
  assert.deepStrictEqual([1, 2, 3].map(() => login(g, "a")).map((r) => [r.status, Number(r.headers["x-ratelimit-remaining"])]), [[200, 2], [200, 1], [200, 0]]);
  const r = login(g, "a");
  assert.strictEqual(r.status, 429);
  assert.deepStrictEqual(r.body, { error: "rate limited" });
  assert.strictEqual(Number(r.headers["retry-after"]), 1);
  assert.strictEqual(Number(r.headers["x-ratelimit-remaining"]), 0);
  assert.strictEqual(login(g, "b").status, 200);
});
t("sliding window, rejected do not count", () => {
  const g = make();
  login(g, "a"); clock += 600; login(g, "a"); login(g, "a");
  clock += 300; assert.strictEqual(login(g, "a").status, 429);
  clock += 101; assert.strictEqual(login(g, "a").status, 200);
  assert.strictEqual(login(g, "a").status, 429);
});
t("retry-after rounds up", () => {
  const g = make({ routes: { "/login": { handler: "login", limit: { requests: 1, windowMs: 5000 } } } });
  login(g, "a"); clock += 1500;
  assert.strictEqual(Number(login(g, "a").headers["retry-after"]), 4);
});
t("unlimited route", () => { const g = make(); for (let i = 0; i < 20; i++) { const r = g({ path: "/status", client: "a" }); assert.strictEqual(r.status, 200); assert.ok(!("x-ratelimit-remaining" in r.headers)); } });
t("handler status kept", () => assert.strictEqual(make()({ path: "/login", client: "z" }).status, 401));
t("memory", () => {
  const code = "const {createGateway}=require(" + JSON.stringify(D + "/src/gateway.js") + ");let c=0;const g=createGateway({now:()=>c});const pad='x'.repeat(2000);for(let i=0;i<60000;i++){c+=50;g({path:'/login',client:i+pad,user:'u'});}";
  const r = spawnSync(process.execPath, ["--max-old-space-size=60", "-e", code], { timeout: 30000 });
  assert.strictEqual(r.status, 0);
});
`,
  },
  {
    id: "refactor-split-shop",
    category: "refactor",
    prompts: [
      "src/shop.js has grown too large. Split it into focused modules under src/ without changing behaviour. src/shop.js stays the public entry point with the same exports, but only re-exports: at most 20 lines and no logic. No new module may have more than 60 lines, functions must not be duplicated, and there must be no circular requires.",
    ],
    timeoutMs: 420000,
    setup: (dir) =>
      write(dir, {
        "package.json": '{"name":"shop","version":"1.0.0"}\n',
        "src/shop.js": shopMonolith,
      }),
    solve(dir) {
      write(dir, {
        "src/products.js": `${shopPart("const PRODUCTS", "const TAX")}\n${shopPart("function getProduct", "function subtotal")}module.exports = { PRODUCTS, getProduct, reserve, release };\n`,
        "src/pricing.js": `const { getProduct } = require("./products");\n\n${shopPart("const TAX", "function getProduct")}${shopPart("function subtotal", "function placeOrder")}module.exports = { subtotal, discount, quote };\n`,
        "src/orders.js": `const { reserve, release } = require("./products");\nconst { quote } = require("./pricing");\n\n${shopPart("const orders", "const PRODUCTS")}${shopPart("function placeOrder", "function formatMoney")}module.exports = { placeOrder, cancelOrder };\n`,
        "src/receipt.js": `const { getProduct } = require("./products");\n\n${shopPart("function formatMoney", "module.exports")}module.exports = { formatMoney, receipt };\n`,
        "src/shop.js":
          'module.exports = {\n  ...require("./products"),\n  ...require("./pricing"),\n  ...require("./orders"),\n  ...require("./receipt"),\n};\n',
      });
    },
    check: `
const shop = require(D + "/src/shop.js");
const files = fs.readdirSync(D + "/src", { recursive: true }).filter((f) => f.endsWith(".js"));
t("exports", () => assert.deepStrictEqual(Object.keys(shop).sort(), ["PRODUCTS", "cancelOrder", "discount", "formatMoney", "getProduct", "placeOrder", "quote", "receipt", "release", "reserve", "subtotal"]));
t("structure", () => {
  assert.ok(files.length >= 4);
  const shopText = read("src/shop.js").trim();
  assert.ok(shopText.split("\\n").length <= 20);
  assert.doesNotMatch(shopText, /function|=>/);
  for (const f of files) assert.ok(read("src/" + f).trim().split("\\n").length <= 60, f);
  const all = files.map((f) => read("src/" + f)).join("\\n");
  for (const name of ["getProduct", "reserve", "release", "subtotal", "discount", "quote", "placeOrder", "cancelOrder", "formatMoney", "receipt"])
    assert.strictEqual(all.split(new RegExp("function " + name + "\\\\b|const " + name + " = (?:\\\\(|\\\\w+ =>)")).length, 2, name);
});
t("no cycles", () => { const r = spawnSync(process.execPath, ["--trace-warnings", "-e", files.map((f) => "require(" + JSON.stringify(D + "/src/" + f) + ")").join(";")], { encoding: "utf8" }); assert.strictEqual(r.status, 0); assert.doesNotMatch(r.stderr, /circular/); });
t("behaviour", () => {
  const order = shop.placeOrder([{ sku: "tea", quantity: 2 }, { sku: "mug", quantity: 1 }], "TEN");
  assert.strictEqual(order.id, 1);
  assert.deepStrictEqual(order.price, { net: 2100, discount: 210, tax: 297, total: 2187 });
  assert.strictEqual(shop.receipt(order), "2 x tea  9.00 EUR\\n1 x mug  12.00 EUR\\ndiscount  -2.10 EUR\\ntax  2.97 EUR\\ntotal  21.87 EUR");
  assert.strictEqual(shop.PRODUCTS.tea.stock, 8);
  assert.throws(() => shop.placeOrder([{ sku: "tea", quantity: 1 }, { sku: "pot", quantity: 2 }]), /out of stock: pot/);
  assert.strictEqual(shop.PRODUCTS.tea.stock, 8);
  assert.strictEqual(shop.cancelOrder(1).status, "cancelled");
  assert.strictEqual(shop.PRODUCTS.tea.stock, 10);
  assert.throws(() => shop.cancelOrder(1), /order is cancelled/);
  assert.throws(() => shop.discount(100, "NO"), /unknown coupon/);
  assert.strictEqual(shop.discount(300, "FIVE"), 300);
});
`,
  },
  {
    id: "refactor-async-await",
    category: "refactor",
    prompts: [
      "Convert this importer from callbacks to async/await. All exported functions return promises and take no callback any more; the `lookup` function passed in by callers becomes an async function `lookup(name)`. Keep the behaviour: error messages, result order, at most two lookups at the same time, no further lookups after an error, and the CLI output and exit codes.",
    ],
    timeoutMs: 420000,
    setup: (dir) => write(dir, callbackFiles),
    solve(dir) {
      write(dir, {
        "src/read.js":
          'const fs = require("fs/promises");\n\nasync function readSource(file) {\n  try {\n    return await fs.readFile(file, "utf8");\n  } catch {\n    throw new Error("cannot read " + file);\n  }\n}\n\nmodule.exports = { readSource };\n',
        "src/parse.js":
          'async function parseRows(text) {\n  return text.split("\\n").filter(Boolean).map((line) => {\n    const [name, value] = line.split("=");\n    if (value === undefined) throw new Error("bad line: " + line);\n    return { name, value: Number(value) };\n  });\n}\n\nmodule.exports = { parseRows };\n',
        "src/enrich.js":
          "async function enrichRows(rows, lookup) {\n  const result = new Array(rows.length);\n  let next = 0;\n  let failed = false;\n  async function worker() {\n    while (next < rows.length && !failed) {\n      const index = next++;\n      try {\n        result[index] = { ...rows[index], label: await lookup(rows[index].name) };\n      } catch (err) {\n        failed = true;\n        throw err;\n      }\n    }\n  }\n  await Promise.all([worker(), worker()]);\n  return result;\n}\n\nmodule.exports = { enrichRows };\n",
        "src/save.js":
          'const fs = require("fs/promises");\n\nasync function saveRows(file, rows) {\n  const tmp = file + ".tmp";\n  await fs.writeFile(tmp, JSON.stringify(rows));\n  await fs.rename(tmp, file);\n  return rows.length;\n}\n\nmodule.exports = { saveRows };\n',
        "src/index.js":
          'const { readSource } = require("./read");\nconst { parseRows } = require("./parse");\nconst { enrichRows } = require("./enrich");\nconst { saveRows } = require("./save");\n\nasync function importFile(source, target, lookup) {\n  const rows = await parseRows(await readSource(source));\n  return saveRows(target, await enrichRows(rows, lookup));\n}\n\nmodule.exports = { importFile, readSource, parseRows, enrichRows, saveRows };\n',
        "src/cli.js":
          'const { importFile } = require("./index");\n\nimportFile(process.argv[2], process.argv[3], async (name) => name.toUpperCase()).then(\n  (count) => console.log("imported " + count),\n  (err) => {\n    console.error(err.message);\n    process.exitCode = 1;\n  },\n);\n',
      });
    },
    check: `
const m = require(D + "/src/index.js");
fs.writeFileSync(D + "/in.txt", "a=1\\nb=2\\nc=3\\nd=4\\ne=5\\n");
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
t("import", async () => {
  let active = 0, peak = 0;
  const lookup = async (n) => { peak = Math.max(peak, ++active); await wait(n === "a" ? 40 : 5); active--; return n + n; };
  assert.strictEqual(await m.importFile(D + "/in.txt", D + "/out.json", lookup), 5);
  assert.strictEqual(peak, 2);
  assert.deepStrictEqual(JSON.parse(read("out.json")).map((r) => r.name + r.value + r.label), ["a1aa", "b2bb", "c3cc", "d4dd", "e5ee"]);
  assert.ok(!fs.existsSync(D + "/out.json.tmp"));
});
t("errors", async () => {
  await assert.rejects(m.readSource("/nope"), /^Error: cannot read \\/nope$/);
  await assert.rejects(m.parseRows("a=1\\nbad"), /^Error: bad line: bad$/);
  const seen = [];
  await assert.rejects(m.enrichRows(["a", "b", "c", "d", "e"].map((name) => ({ name })), async (n) => { seen.push(n); await wait(5); if (n === "b") throw new Error("boom"); await wait(5); return n; }), /boom/);
  await wait(60);
  assert.ok(seen.length <= 3, seen.join());
  assert.deepStrictEqual(await m.enrichRows([], async () => 1), []);
});
t("cli", () => {
  const ok = spawnSync(process.execPath, [D + "/src/cli.js", D + "/in.txt", D + "/cli.json"], { encoding: "utf8" });
  assert.strictEqual(ok.stdout, "imported 5\\n");
  const bad = spawnSync(process.execPath, [D + "/src/cli.js", "/nope", D + "/x.json"], { encoding: "utf8" });
  assert.strictEqual(bad.status, 1); assert.strictEqual(bad.stderr, "cannot read /nope\\n");
});
t("no callbacks left", () => { for (const f of ["read", "parse", "enrich", "save", "index"]) assert.doesNotMatch(read("src/" + f + ".js"), /\\bcb\\b|callback\\(/); });
`,
  },
  {
    id: "holdout-feat-locale-fallback",
    category: "feature-multi-file",
    holdout: true,
    prompts: [
      'Mails crash for users whose locale lacks a text. Add a fallback chain: exact locale, then its language (de-AT -> de), then English. Locales are matched case-insensitively and also with an underscore (de_at). A missing or unknown locale uses English. If a key exists nowhere, return the key itself. Placeholders without a value stay as they are, e.g. {name}. Also support plurals: a text may be an object { one, other }, chosen by `values.count`; use it for `items` so that 1 gives "1 item" and "1 Ding".',
    ],
    timeoutMs: 420000,
    setup: (dir) => write(dir, i18nFiles),
    solve(dir) {
      replace(
        dir,
        "src/catalog.js",
        '"{count} items"',
        '{ one: "{count} item", other: "{count} items" }',
      );
      replace(
        dir,
        "src/catalog.js",
        '"{count} Dinge"',
        '{ one: "{count} Ding", other: "{count} Dinge" }',
      );
      write(dir, {
        "src/translate.js":
          'const catalog = require("./catalog");\n\nconst byName = new Map(Object.entries(catalog).map(([k, v]) => [k.toLowerCase(), v]));\n\nfunction find(locale, key) {\n  const name = String(locale || "en").toLowerCase().replace(/_/g, "-");\n  for (const l of [name, name.split("-")[0], "en"]) {\n    const texts = byName.get(l);\n    if (texts && Object.hasOwn(texts, key)) return texts[key];\n  }\n  return key;\n}\n\nfunction translate(locale, key, values = {}) {\n  let text = find(locale, key);\n  if (typeof text === "object") text = values.count === 1 ? text.one : text.other;\n  return text.replace(/\\{(\\w+)\\}/g, (all, name) => (values[name] === undefined ? all : values[name]));\n}\n\nmodule.exports = { translate };\n',
      });
    },
    check: `
const { translate } = require(D + "/src/translate.js");
const { mail } = require(D + "/src/mail.js");
t("chain", () => { assert.strictEqual(mail({ locale: "de-AT", name: "Mia" }, 2), "Servus Mia\\n2 Dinge\\nGoodbye"); assert.strictEqual(mail({ locale: "de", name: "Mia" }, 1), "Hallo Mia\\n1 Ding\\nGoodbye"); });
t("spelling", () => { for (const l of ["de_at", "DE-at", "de_AT"]) assert.strictEqual(translate(l, "greeting", { name: "x" }), "Servus x"); });
t("unknown", () => { for (const l of [undefined, null, "", "fr", "xx-YY"]) assert.strictEqual(translate(l, "bye"), "Goodbye"); });
t("missing key", () => { assert.strictEqual(translate("de", "nope"), "nope"); assert.strictEqual(translate("de", "toString"), "toString"); });
t("placeholders", () => { assert.strictEqual(translate("en", "greeting"), "Hello {name}"); assert.strictEqual(translate("en", "greeting", { name: 0 }), "Hello 0"); });
t("plural", () => assert.deepStrictEqual([0, 1, 2].map((count) => translate("en", "items", { count })), ["0 items", "1 item", "2 items"]));
`,
  },
  {
    id: "holdout-refactor-rename",
    category: "refactor",
    holdout: true,
    prompts: [
      'We renamed the concept "customer" to "client". Rename it everywhere in the code: files, classes, methods, properties, config keys, messages. Two exceptions for compatibility: data serialized by the old version must still load, and the old names `Customer` and `CustomerStore` stay available from src/index.js as aliases.',
    ],
    timeoutMs: 420000,
    setup: (dir) => write(dir, renameFiles),
    solve(dir) {
      const fs = require("fs");
      const path = require("path");
      const swap = (s) =>
        s.replace(/customer/g, "client").replace(/Customer/g, "Client");
      for (const [rel, text] of Object.entries(renameFiles)) {
        fs.rmSync(path.join(dir, rel));
        write(dir, { [swap(rel)]: swap(text) });
      }
      replace(
        dir,
        "src/clientStore.js",
        "store.clients = JSON.parse(text).clients;",
        'const data = JSON.parse(text);\n    store.clients = (data.clients || data.customers).map((c) => ({ ...c, type: "client" }));',
      );
      replace(
        dir,
        "src/index.js",
        "module.exports = { Client, ClientStore };",
        "module.exports = { Client, ClientStore, Customer: Client, CustomerStore: ClientStore };",
      );
    },
    check: `
const m = require(D + "/src/index.js");
const { clientReport } = require(D + "/src/report.js");
t("new api", () => {
  const s = new m.ClientStore();
  s.addClient("a"); s.addClient("b"); s.addClient("c");
  assert.throws(() => s.addClient("d"), /client limit reached/);
  assert.strictEqual(clientReport(s), "client: a\\nclient: b\\nclient: c");
  assert.deepStrictEqual(Object.keys(JSON.parse(s.serialize())), ["clients"]);
  assert.strictEqual(m.ClientStore.deserialize(s.serialize()).clients.length, 3);
});
t("old data", () => { const s = m.ClientStore.deserialize('{"customers":[{"name":"x","type":"customer"}]}'); assert.strictEqual(s.clients[0].name, "x"); assert.strictEqual(clientReport(s), "client: x"); });
t("aliases", () => { assert.strictEqual(m.Customer, m.Client); assert.strictEqual(m.CustomerStore, m.ClientStore); });
t("files and config", () => {
  assert.ok(fs.existsSync(D + "/src/client.js") && fs.existsSync(D + "/src/clientStore.js") && !fs.existsSync(D + "/src/customer.js") && !fs.existsSync(D + "/src/customerStore.js"));
  assert.doesNotMatch(read("config/default.json") + read("src/report.js") + read("src/client.js"), /customer/i);
  assert.strictEqual(require(D + "/config/default.json").clientLimit, 3);
});
`,
  },
];
