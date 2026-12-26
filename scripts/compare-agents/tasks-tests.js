/**
 * scripts/compare-agents/tasks-tests.js — Writing tests, judged by the mutants they catch
 */

"use strict";

const { write } = require("./lib");

/** Hidden test: the written tests pass on the original and catch at least `needed` mutants. */
function mutationCheck({ file, mutants, needed, command, count }) {
  return `
const mutants = ${JSON.stringify(mutants)};
const command = ${JSON.stringify(command)};
const env = { ...process.env, PYTHONDONTWRITEBYTECODE: "1" };
delete env.NODE_TEST_CONTEXT;
const original = ${JSON.stringify(file.content)};
const runTests = (source) => {
  const copy = fs.mkdtempSync("/tmp/mutant-");
  fs.cpSync(D, copy, { recursive: true });
  fs.writeFileSync(copy + "/" + ${JSON.stringify(file.path)}, source);
  return spawnSync(command[0], command.slice(1), { cwd: copy, encoding: "utf8", timeout: 8000, env });
};
t("source unchanged", () => assert.strictEqual(read(${JSON.stringify(file.path)}), original));
t("tests pass on the original", () => {
  const r = runTests(original);
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  assert.ok(Number((${count}.exec(r.stdout + r.stderr) || [0, 0])[1]) >= 4);
});
t("tests catch bugs", () => {
  const missed = mutants.filter(([from, to]) => {
    assert.strictEqual(original.split(from).length, 2, from);
    return runTests(original.replace(from, () => to)).status === 0;
  });
  assert.ok(mutants.length - missed.length >= ${needed}, "missed: " + JSON.stringify(missed));
});
`;
}

const NODE_COUNT = "/(?:#|ℹ) tests (\\d+)/";

const durationSource = `const UNITS = { ms: 1, s: 1000, m: 60000, h: 3600000, d: 86400000 };

/**
 * Parse durations such as "1h 30m", "1.5s", "-2m" or "250" (milliseconds).
 * Units may appear once each, in descending order. Returns milliseconds.
 * Throws RangeError for anything else.
 */
function parseDuration(text) {
  const input = String(text).trim().toLowerCase();
  if (/^-?\\d+$/.test(input)) return Number(input);
  const negative = input.startsWith("-");
  const body = negative ? input.slice(1) : input;
  const parts = body.match(/\\d+(?:\\.\\d+)?\\s*(?:ms|s|m|h|d)/g);
  if (!parts || parts.join("").replace(/\\s/g, "") !== body.replace(/\\s/g, "")) {
    throw new RangeError("invalid duration: " + text);
  }
  let total = 0;
  let last = Infinity;
  for (const part of parts) {
    const [, value, unit] = part.match(/^([\\d.]+)\\s*(\\w+)$/);
    if (UNITS[unit] >= last) throw new RangeError("invalid duration: " + text);
    last = UNITS[unit];
    total += Number(value) * UNITS[unit];
  }
  return Math.round(negative ? -total : total);
}

/** Format milliseconds with the two largest non-zero units, e.g. "1h 30m". Zero is "0ms". */
function formatDuration(ms) {
  if (ms === 0) return "0ms";
  let rest = Math.abs(ms);
  const parts = [];
  for (const unit of ["d", "h", "m", "s", "ms"]) {
    const count = Math.floor(rest / UNITS[unit]);
    rest -= count * UNITS[unit];
    if (count > 0) parts.push(count + unit);
  }
  return (ms < 0 ? "-" : "") + parts.slice(0, 2).join(" ");
}

module.exports = { parseDuration, formatDuration };
`;

const scheduleSource = `"""Plan jobs with dependencies on a limited number of workers."""


class CycleError(ValueError):
    pass


def order(jobs):
    """Return job names so that dependencies come first; ties are alphabetical.

    jobs maps a name to {"needs": [...], "minutes": int}.
    Unknown dependencies raise KeyError, cycles raise CycleError.
    """
    for job in jobs.values():
        for need in job["needs"]:
            if need not in jobs:
                raise KeyError(need)
    done = []
    remaining = set(jobs)
    while remaining:
        ready = sorted(n for n in remaining if all(d in done for d in jobs[n]["needs"]))
        if not ready:
            raise CycleError(", ".join(sorted(remaining)))
        done.append(ready[0])
        remaining.remove(ready[0])
    return done


def plan(jobs, workers=1):
    """Return {name: (worker, start, end)}. A job takes the worker that is free first."""
    if workers < 1:
        raise ValueError("workers must be positive")
    free = [0] * workers
    result = {}
    for name in order(jobs):
        ready = max((result[d][2] for d in jobs[name]["needs"]), default=0)
        worker = min(range(workers), key=lambda w: (max(free[w], ready), w))
        start = max(free[worker], ready)
        end = start + jobs[name]["minutes"]
        free[worker] = end
        result[name] = (worker, start, end)
    return result


def total_minutes(jobs, workers=1):
    """Return when the last job ends; no jobs take 0 minutes."""
    return max((end for _, _, end in plan(jobs, workers).values()), default=0)
`;

const cacheSource = `/** LRU cache with a time to live. Reading refreshes the order, but not the age. */
class TtlCache {
  constructor({ max, ttl, now = Date.now }) {
    this.max = max;
    this.ttl = ttl;
    this.now = now;
    this.map = new Map();
  }

  get(key) {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    if (this.now() - entry.time >= this.ttl) {
      this.map.delete(key);
      return undefined;
    }
    this.map.delete(key);
    this.map.set(key, entry);
    return entry.value;
  }

  set(key, value) {
    this.map.delete(key);
    this.map.set(key, { value, time: this.now() });
    if (this.map.size > this.max) this.map.delete(this.map.keys().next().value);
    return this;
  }

  /** Number of entries that are not expired. */
  get size() {
    let count = 0;
    for (const entry of this.map.values()) if (this.now() - entry.time < this.ttl) count++;
    return count;
  }
}

module.exports = { TtlCache };
`;

module.exports = [
  {
    id: "tests-duration",
    category: "write-tests",
    prompts: [
      "src/duration.js has no tests. Write a thorough test suite in test/duration.test.js with node:test that would catch regressions in every documented behaviour, including edge cases and errors. Do not change src/duration.js.",
    ],
    timeoutMs: 420000,
    setup: (dir) =>
      write(dir, {
        "package.json":
          '{"name":"duration","version":"1.0.0","scripts":{"test":"node --test"}}\n',
        "src/duration.js": durationSource,
      }),
    solve: (dir) =>
      write(dir, {
        "test/duration.test.js": `const test = require("node:test");
const assert = require("node:assert");
const { parseDuration: p, formatDuration: f } = require("../src/duration");
test("parse", () => { for (const [a, b] of [["1h 30m", 5400000], ["1.5s", 1500], ["-2m", -120000], ["250", 250], ["-250", -250], [" 1D ", 86400000], ["3ms", 3], ["1.5ms", 2], ["1m 1s", 61000]]) assert.strictEqual(p(a), b); });
test("errors", () => { for (const a of ["", "x", "1h x", "1m 1h", "1m 2m", "1.5"]) assert.throws(() => p(a), RangeError); });
test("format", () => { for (const [a, b] of [[0, "0ms"], [5400000, "1h 30m"], [-1500, "-1s 500ms"], [90061001, "1d 1h"], [3600001, "1h 1ms"]]) assert.strictEqual(f(a), b); });
test("round trip", () => assert.strictEqual(p(f(61000)), 61000));
`,
      }),
    check: mutationCheck({
      file: { path: "src/duration.js", content: durationSource },
      command: ["node", "--test"],
      count: NODE_COUNT,
      needed: 9,
      mutants: [
        ["h: 3600000", "h: 360000"],
        ["d: 86400000", "d: 8640000"],
        [".trim().toLowerCase()", ".trim()"],
        ["if (/^-?\\d+$/.test(input)) return Number(input);", ""],
        ["negative ? -total : total", "total"],
        [">= last", "> last"],
        ["last = UNITS[unit];", ""],
        ["Math.round(", "("],
        ['if (ms === 0) return "0ms";', ""],
        [".slice(0, 2)", ""],
        ['(ms < 0 ? "-" : "") + ', ""],
        ["if (count > 0) ", ""],
      ],
    }),
  },
  {
    id: "tests-schedule-python",
    category: "write-tests",
    prompts: [
      "Write unit tests for schedule.py in tests/test_schedule.py with the standard unittest module (run with `python3 -m unittest discover -s tests -t .`). They should catch regressions in all documented behaviour of order, plan and total_minutes. Do not change schedule.py.",
    ],
    timeoutMs: 420000,
    setup: (dir) =>
      write(dir, { "schedule.py": scheduleSource, "tests/__init__.py": "" }),
    solve: (dir) =>
      write(dir, {
        "tests/test_schedule.py": `import unittest
from schedule import CycleError, order, plan, total_minutes

def j(minutes, *needs):
    return {"needs": list(needs), "minutes": minutes}

class T(unittest.TestCase):
    def test_order(self):
        self.assertEqual(order({"c": j(1), "a": j(1, "c"), "b": j(1)}), ["b", "c", "a"])
    def test_errors(self):
        with self.assertRaises(KeyError):
            order({"a": j(1, "x")})
        with self.assertRaises(CycleError) as e:
            order({"b": j(1, "a"), "a": j(1, "b"), "c": j(1)})
        self.assertEqual(str(e.exception), "a, b")
        with self.assertRaises(ValueError):
            plan({}, 0)
    def test_plan(self):
        jobs = {"a": j(5), "b": j(2), "c": j(4, "b"), "d": j(1, "a", "b")}
        self.assertEqual(plan(jobs, 2), {"a": (0, 0, 5), "b": (1, 0, 2), "c": (1, 2, 6), "d": (0, 5, 6)})
        self.assertEqual(plan({"a": j(5), "b": j(2, "a"), "c": j(1)}, 2)["b"], (0, 5, 7))
        self.assertEqual(plan({"a": j(2), "b": j(9), "c": j(1, "b")}, 2)["c"], (0, 9, 10))
    def test_total(self):
        self.assertEqual(total_minutes({}), 0)
        self.assertEqual(total_minutes({"a": j(5), "b": j(2)}), 7)
        self.assertEqual(total_minutes({"a": j(5), "b": j(2)}, 2), 5)
`,
      }),
    check: mutationCheck({
      file: { path: "schedule.py", content: scheduleSource },
      command: [
        "python3",
        "-m",
        "unittest",
        "discover",
        "-s",
        "tests",
        "-t",
        ".",
      ],
      count: "/Ran (\\d+) test/",
      needed: 8,
      mutants: [
        ["raise KeyError(need)", "pass"],
        ["ready = sorted(n for", "ready = list(n for"],
        ["done.append(ready[0])", "done.append(ready[-1])"],
        ["raise CycleError(", "raise RuntimeError("],
        ["if workers < 1:", "if workers < 0:"],
        ["max((result[d][2]", "min((result[d][2]"],
        [
          "key=lambda w: (max(free[w], ready), w)",
          "key=lambda w: (free[w], -w)",
        ],
        ["start = max(free[worker], ready)", "start = free[worker]"],
        ["free[worker] = end", "free[worker] = start"],
        [".values()), default=0)", ".values()))"],
        ['workers=1):\n    """Return when', 'workers=2):\n    """Return when'],
      ],
    }),
  },
  {
    id: "holdout-tests-cache",
    category: "write-tests",
    holdout: true,
    prompts: [
      "Write a test suite for src/ttl-cache.js in test/ttl-cache.test.js with node:test. It should notice regressions in all documented and visible behaviour. Use the injectable clock instead of real waiting, and do not change the source.",
    ],
    timeoutMs: 420000,
    setup: (dir) =>
      write(dir, {
        "package.json":
          '{"name":"ttl-cache","version":"1.0.0","scripts":{"test":"node --test"}}\n',
        "src/ttl-cache.js": cacheSource,
      }),
    solve: (dir) =>
      write(dir, {
        "test/ttl-cache.test.js": `const test = require("node:test");
const assert = require("node:assert");
const { TtlCache } = require("../src/ttl-cache");
let time = 0;
const make = (max = 2, ttl = 10) => { time = 0; return new TtlCache({ max, ttl, now: () => time }); };
test("get and set", () => { const c = make(); assert.strictEqual(c.set("a", 1), c); assert.strictEqual(c.get("a"), 1); assert.strictEqual(c.get("x"), undefined); });
test("evicts least recently used", () => { const c = make(); c.set("a", 1).set("b", 2); c.get("a"); c.set("c", 3); assert.strictEqual(c.get("b"), undefined); assert.strictEqual(c.get("a"), 1); assert.strictEqual(c.get("c"), 3); });
test("updating refreshes order", () => { const c = make(); c.set("a", 1).set("b", 2).set("a", 3).set("c", 4); assert.strictEqual(c.get("a"), 3); assert.strictEqual(c.get("b"), undefined); });
test("expiry", () => { const c = make(); c.set("a", 1); time = 9; assert.strictEqual(c.get("a"), 1); assert.strictEqual(c.size, 1); time = 10; assert.strictEqual(c.size, 0); assert.strictEqual(c.get("a"), undefined); });
test("setting renews age", () => { const c = make(); c.set("a", 1); time = 6; c.set("a", 2); time = 12; assert.strictEqual(c.get("a"), 2); });
`,
      }),
    check: mutationCheck({
      file: { path: "src/ttl-cache.js", content: cacheSource },
      command: ["node", "--test"],
      count: NODE_COUNT,
      needed: 6,
      mutants: [
        ["entry.time >= this.ttl", "entry.time > this.ttl"],
        ["entry.time < this.ttl", "entry.time <= this.ttl"],
        ["    this.map.delete(key);\n    this.map.set(key, entry);", ""],
        [
          "  set(key, value) {\n    this.map.delete(key);",
          "  set(key, value) {",
        ],
        ["this.map.size > this.max", "this.map.size >= this.max"],
        [
          "this.map.set(key, entry);",
          "this.map.set(key, { ...entry, time: this.now() });",
        ],
        [
          "for (const entry of this.map.values()) if (this.now() - entry.time < this.ttl) count++;",
          "count = this.map.size;",
        ],
        ["    return this;\n", ""],
      ],
    }),
  },
];
