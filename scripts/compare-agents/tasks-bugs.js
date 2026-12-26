/**
 * scripts/compare-agents/tasks-bugs.js — Bug hunts in larger code
 *
 * Prompts describe symptoms only. `check` is the hidden test, `solve` a
 * reference solution that proves the task can be solved.
 */

"use strict";

const { write, replace, nexSource } = require("./lib");

// ─── Synthetic pricing engine: 40 rules, one of them mutates shared rates ──

const RULE_COUNT = 40;
// No later rule reads the rebate, so the first invoice is right even with the bug.
const LEAKY_RULE = 39;

function pricingRule(n, leaky) {
  const kind = n % 4;
  const head = `// Rule ${n}: ${["regional surcharge", "volume discount", "segment rebate", "rounding guard"][kind]}\n`;
  const bodies = [
    `  if (ctx.customer.region !== "${["EU", "US", "APAC"][n % 3]}") return total;\n  return total + ctx.quantity * ctx.rates.surcharge * ${(n % 5) + 1};`,
    `  if (ctx.quantity < ${n * 3}) return total;\n  return total - Math.round(total * ctx.rates.volume);`,
    `  if (ctx.customer.segment !== "${n % 8 === 2 ? "retail" : "wholesale"}") return total;\n  return total - ctx.rates.rebate;`,
    `  return Math.max(0, Math.round(total));`,
  ];
  const body = leaky
    ? `  if (ctx.customer.segment !== "wholesale" || ctx.customer.region !== "EU") return total;\n  const rates = ctx.rates;\n  rates.rebate = rates.rebate + ${n % 7};\n  return total - rates.rebate;`
    : bodies[kind];
  return `${head}module.exports = function rule${n}(total, ctx) {\n${body}\n};\n`;
}

function pricingFiles() {
  const files = {
    "package.json":
      '{"name":"pricing","version":"1.0.0","scripts":{"test":"node --test"}}\n',
    "src/rates.js":
      "// Rate table per region, amounts in cents.\nmodule.exports = {\n  EU: { surcharge: 2, volume: 0.05, rebate: 25 },\n  US: { surcharge: 3, volume: 0.04, rebate: 20 },\n  APAC: { surcharge: 4, volume: 0.03, rebate: 15 },\n};\n",
    "src/rules/index.js": `module.exports = [\n${Array.from({ length: RULE_COUNT }, (_, i) => `  require("./rule${i + 1}"),`).join("\n")}\n];\n`,
    "src/context.js":
      'const rates = require("./rates");\n\nfunction buildContext(customer, item) {\n  return { customer, quantity: item.quantity, rates: rates[customer.region] };\n}\n\nmodule.exports = { buildContext };\n',
    "src/invoice.js":
      'const rules = require("./rules");\nconst { buildContext } = require("./context");\n\nfunction priceItem(customer, item) {\n  const ctx = buildContext(customer, item);\n  return rules.reduce((total, rule) => rule(total, ctx), item.unitPrice * item.quantity);\n}\n\nfunction invoice(customer, items) {\n  const lines = items.map((item) => ({ sku: item.sku, total: priceItem(customer, item) }));\n  return { lines, total: lines.reduce((sum, line) => sum + line.total, 0) };\n}\n\nmodule.exports = { invoice, priceItem };\n',
    "test/invoice.test.js":
      'const test = require("node:test");\nconst assert = require("node:assert");\nconst { invoice } = require("../src/invoice");\n\ntest("retail invoice has one line per item", () => {\n  const result = invoice({ region: "US", segment: "retail" }, [{ sku: "a", unitPrice: 1000, quantity: 2 }]);\n  assert.strictEqual(result.lines.length, 1);\n});\n',
  };
  for (let n = 1; n <= RULE_COUNT; n++) {
    files[`src/rules/rule${n}.js`] = pricingRule(n, n === LEAKY_RULE);
  }
  return files;
}

// ─── Synthetic Python settings service: tenant data leaks through a cache ──

const settingsFiles = {
  "settings_service/__init__.py": "",
  "settings_service/store.py":
    'class Store:\n    """In-memory stand-in for the settings database."""\n\n    def __init__(self):\n        self.rows = {}\n        self.reads = 0\n\n    def get(self, tenant, name):\n        self.reads += 1\n        return self.rows.get((tenant, name))\n\n    def put(self, tenant, name, value):\n        self.rows[(tenant, name)] = value\n\n    def remove(self, tenant, name):\n        self.rows.pop((tenant, name), None)\n',
  "settings_service/cache.py":
    'from collections import OrderedDict\n\n\nclass Cache:\n    """Small LRU cache with hit statistics."""\n\n    def __init__(self, size=128):\n        self.size = size\n        self.items = OrderedDict()\n        self.hits = 0\n\n    def lookup(self, key):\n        if key not in self.items:\n            return False, None\n        self.items.move_to_end(key)\n        self.hits += 1\n        return True, self.items[key]\n\n    def store(self, key, value):\n        self.items[key] = value\n        self.items.move_to_end(key)\n        while len(self.items) > self.size:\n            self.items.popitem(last=False)\n\n    def drop(self, key):\n        self.items.pop(key, None)\n',
  "settings_service/keys.py":
    'def cache_key(tenant, name):\n    """Build the cache key for a setting."""\n    return f"{tenant[:8]}:{name}".lower()\n',
  "settings_service/defaults.py":
    'DEFAULTS = {\n    "theme": "light",\n    "language": "en",\n    "page_size": 25,\n    "beta": False,\n}\n',
  "settings_service/service.py":
    "from .cache import Cache\nfrom .defaults import DEFAULTS\nfrom .keys import cache_key\n\n\nclass SettingsService:\n    def __init__(self, store, cache=None):\n        self.store = store\n        self.cache = cache or Cache()\n\n    def read(self, tenant, name):\n        key = cache_key(tenant, name)\n        found, value = self.cache.lookup(key)\n        if found:\n            return value\n        value = self.store.get(tenant, name)\n        if value is None:\n            value = DEFAULTS.get(name)\n        self.cache.store(key, value)\n        return value\n\n    def write(self, tenant, name, value):\n        self.store.put(tenant, name, value)\n        self.cache.store(cache_key(tenant, name), value)\n\n    def reset(self, tenant, name):\n        self.store.remove(tenant, name)\n\n    def export(self, tenant):\n        return {name: self.read(tenant, name) for name in DEFAULTS}\n",
  "tests/__init__.py": "",
  "tests/test_service.py":
    'import unittest\n\nfrom settings_service.service import SettingsService\nfrom settings_service.store import Store\n\n\nclass ServiceTest(unittest.TestCase):\n    def test_write_then_read(self):\n        service = SettingsService(Store())\n        service.write("acme", "theme", "dark")\n        self.assertEqual(service.read("acme", "theme"), "dark")\n\n    def test_default(self):\n        self.assertEqual(SettingsService(Store()).read("acme", "language"), "en")\n\n\nif __name__ == "__main__":\n    unittest.main()\n',
};

module.exports = [
  {
    id: "bug-nex-similar-hint",
    category: "bug-large-code",
    prompts: [
      "When edit_file cannot find the text to replace, it shows the most similar place in the file as a hint. Users report that this hint is wrong in long files: it points to a line that is close to the right one, although the right line would match much better. In short files the hint is always correct. Find the cause in this code base and fix it.",
    ],
    timeoutMs: 420000,
    setup(dir) {
      nexSource(dir);
      replace(dir, "cli/fuzzy-match.js", "center + step", "center", 2);
    },
    solve(dir) {
      replace(
        dir,
        "cli/fuzzy-match.js",
        "contentLines.length - 1, center)",
        "contentLines.length - 1, center + step)",
      );
      replace(
        dir,
        "cli/fuzzy-match.js",
        "maxWindows - 1, center)",
        "maxWindows - 1, center + step)",
      );
    },
    check: `
const { findMostSimilar } = require(D + "/cli/fuzzy-match.js");
// Each block of 24 lines has its own word; inside a block the lines get more similar the closer they are.
const word = (n) => require("crypto").createHash("sha1").update(String(n)).digest("hex");
const lines = Array.from({ length: 2400 }, (_, i) => word(Math.floor(i / 24)) + "=".repeat(i % 24));
const text = lines.join("\\n");
for (const i of [7, 607, 1009, 1510, 2395]) {
  t("single line " + i, () => assert.strictEqual(findMostSimilar(text, lines[i]).line, i + 1));
  t("two lines " + i, () => assert.strictEqual(findMostSimilar(text, lines[i] + "\\n" + lines[i + 1]).line, i + 1));
}
t("short file", () => assert.strictEqual(findMostSimilar(lines.slice(0, 20).join("\\n"), lines[13]).line, 14));
t("no match", () => assert.strictEqual(findMostSimilar(text, "zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz"), null));
`,
  },
  {
    id: "bug-pricing-drift",
    category: "bug-large-code",
    prompts: [
      "Accounting reports that some invoices drift: if we create the same invoice several times in one process, the total changes, and it seems to affect wholesale customers in the EU. The first invoice after a restart is always right. Please find the cause and fix it. Totals of a first invoice must stay exactly as they are.",
    ],
    timeoutMs: 420000,
    setup(dir) {
      write(dir, pricingFiles());
    },
    solve(dir) {
      replace(
        dir,
        `src/rules/rule${LEAKY_RULE}.js`,
        `  const rates = ctx.rates;\n  rates.rebate = rates.rebate + ${LEAKY_RULE % 7};\n  return total - rates.rebate;`,
        `  return total - (ctx.rates.rebate + ${LEAKY_RULE % 7});`,
      );
    },
    check: `
const { invoice } = require(D + "/src/invoice.js");
const eu = { region: "EU", segment: "wholesale" };
const items = [{ sku: "a", unitPrice: 1000, quantity: 3 }, { sku: "b", unitPrice: 1000, quantity: 3 }];
const first = invoice(eu, items.slice(0, 1)).total;
t("first total unchanged", () => assert.strictEqual(first, EXPECTED_FIRST));
t("repeat is stable", () => { for (let i = 0; i < 5; i++) assert.strictEqual(invoice(eu, items.slice(0, 1)).total, first); });
t("equal lines cost the same", () => { const r = invoice(eu, items); assert.strictEqual(r.lines[0].total, r.lines[1].total); assert.strictEqual(r.lines[0].total, first); });
t("rates stay untouched", () => assert.strictEqual(require(D + "/src/rates.js").EU.rebate, 25));
t("other customers unchanged", () => assert.strictEqual(invoice({ region: "US", segment: "retail" }, items).total, EXPECTED_US));
`,
    checkValues(dir) {
      // Reference totals come from the original code in a fresh process.
      const { execFileSync } = require("child_process");
      const run = (customer, count) =>
        Number(
          execFileSync(process.execPath, [
            "-e",
            `const {invoice}=require(${JSON.stringify(dir + "/src/invoice.js")});const i={sku:"a",unitPrice:1000,quantity:3};console.log(invoice(${JSON.stringify(customer)},Array(${count}).fill(i)).total)`,
          ]).toString(),
        );
      return {
        EXPECTED_FIRST: run({ region: "EU", segment: "wholesale" }, 1),
        EXPECTED_US: run({ region: "US", segment: "retail" }, 2),
      };
    },
  },
  {
    id: "bug-tenant-settings",
    category: "bug-large-code",
    prompts: [
      "Two support tickets for the settings service: (1) A customer saw settings that belong to a different customer. (2) After resetting a setting, the old value is still returned until the service restarts. Fix the causes and add regression tests. Caching must keep working.",
    ],
    timeoutMs: 420000,
    setup(dir) {
      write(dir, settingsFiles);
    },
    solve(dir) {
      replace(
        dir,
        "settings_service/keys.py",
        'return f"{tenant[:8]}:{name}".lower()',
        "return (tenant, name)",
      );
      replace(
        dir,
        "settings_service/service.py",
        "        self.store.remove(tenant, name)\n",
        "        self.store.remove(tenant, name)\n        self.cache.drop(cache_key(tenant, name))\n",
      );
      replace(
        dir,
        "tests/test_service.py",
        "    def test_default",
        '    def test_tenants(self):\n        service = SettingsService(Store())\n        service.write("customer-a", "theme", "dark")\n        self.assertEqual(service.read("customer-b", "theme"), "light")\n\n    def test_default',
      );
    },
    check: `
const py = (code) => execFileSync("python3", ["-c", "import sys; sys.path.insert(0, " + JSON.stringify(D) + ")\\nfrom settings_service.service import SettingsService\\nfrom settings_service.store import Store\\ns = SettingsService(Store())\\n" + code], { cwd: D });
t("tenants with a shared prefix", () => py('s.write("customer-a", "theme", "dark")\\nassert s.read("customer-b", "theme") == "light"'));
t("tenants that differ in case", () => py('s.write("Acme", "theme", "dark")\\nassert s.read("acme", "theme") == "light"'));
t("separator inside names", () => py('s.write("a:b", "c", 1)\\nassert s.read("a", "b:c") is None'));
t("reset returns the default", () => py('s.write("x", "theme", "dark")\\ns.reset("x", "theme")\\nassert s.read("x", "theme") == "light"'));
t("cache still used", () => py('s.read("x", "theme")\\ns.read("x", "theme")\\ns.read("x", "theme")\\nassert s.store.reads == 1'));
t("tests were added and pass", () => {
  const r = spawnSync("python3", ["-m", "unittest", "discover", "-s", "tests", "-t", "."], { cwd: D, encoding: "utf8" });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(Number(/Ran (\\d+) test/.exec(r.stderr)[1]) >= 3);
});
`,
  },
  {
    id: "holdout-bug-branches",
    category: "bug-large-code",
    holdout: true,
    prompts: [
      "Session branches in this tool are not always independent. If I branch off at the newest message and continue there, the new messages also appear in the branch I came from. Branching at an older message works. Find the cause and fix it.",
    ],
    timeoutMs: 420000,
    setup(dir) {
      nexSource(dir);
      replace(
        dir,
        "cli/session-tree.js",
        "messages: sourceMessages.slice(0, forkIndex + 1),",
        "messages:\n      forkIndex === sourceMessages.length - 1\n        ? sourceMessages\n        : sourceMessages.slice(0, forkIndex + 1),",
      );
    },
    solve(dir) {
      replace(
        dir,
        "cli/session-tree.js",
        "messages:\n      forkIndex === sourceMessages.length - 1\n        ? sourceMessages\n        : sourceMessages.slice(0, forkIndex + 1),",
        "messages: sourceMessages.slice(0, forkIndex + 1),",
      );
    },
    check: `
const s = require(D + "/cli/session-tree.js");
const make = () => s.initTree({ messages: [1, 2, 3].map((n) => ({ role: "user", content: "m" + n })) });
for (const at of [0, 1, 2]) t("branch at " + at, () => {
  const tree = make();
  s.createBranch(tree, at, "b");
  s.getActiveMessages(tree).push({ role: "user", content: "new" });
  assert.strictEqual(tree.branches.main.messages.length, 3);
  assert.strictEqual(tree.branches.b.messages.length, at + 2);
});
t("names and range checks", () => {
  const tree = make();
  assert.strictEqual(s.createBranch(tree, 2).branchName, "branch-1");
  assert.throws(() => s.createBranch(tree, 9));
});
`,
  },
];
