/**
 * scripts/compare-agents/tasks-long.js — One long task: 30 modules that deviate from their documentation
 */

"use strict";

const { write } = require("./lib");

// [name, documentation, faulty body, correct body, [[args, expected], ...]]
const MODULES = [
  [
    "clamp",
    "Limit n to the range lo..hi, both inclusive.",
    "(n, lo, hi) => Math.max(lo, Math.min(hi - 1, n))",
    "(n, lo, hi) => Math.max(lo, Math.min(hi, n))",
    [
      [[9, 1, 5], 5],
      [[0, 1, 5], 1],
      [[3, 1, 5], 3],
    ],
  ],
  [
    "average",
    "Arithmetic mean; an empty list gives 0.",
    "(list) => list.reduce((a, b) => a + b, 0) / list.length",
    "(list) => (list.length ? list.reduce((a, b) => a + b, 0) / list.length : 0)",
    [
      [[[1, 2, 6]], 3],
      [[[]], 0],
    ],
  ],
  [
    "median",
    "Middle value of the sorted list; the mean of the two middle values for even lengths. Does not change the input.",
    "(list) => list.sort((a, b) => a - b)[Math.floor(list.length / 2)]",
    "(list) => { const s = [...list].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; }",
    [
      [[[4, 1, 3, 2]], 2.5],
      [[[10, 9, 1]], 9],
    ],
  ],
  [
    "chunk",
    "Split a list into pieces of the given size; the last piece may be shorter.",
    "(list, size) => Array.from({ length: Math.floor(list.length / size) }, (_, i) => list.slice(i * size, i * size + size))",
    "(list, size) => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, i * size + size))",
    [
      [
        [[1, 2, 3], 2],
        [[1, 2], [3]],
      ],
    ],
  ],
  [
    "unique",
    "Remove duplicates and keep the first occurrence order.",
    "(list) => [...new Set(list)].sort()",
    "(list) => [...new Set(list)]",
    [[[[3, 1, 3, 2]], [3, 1, 2]]],
  ],
  [
    "range",
    "Integers from start up to, but not including, end. A step of any sign is allowed.",
    "(start, end, step = 1) => { const r = []; for (let i = start; i < end; i += step) r.push(i); return r; }",
    "(start, end, step = 1) => { const r = []; for (let i = start; step > 0 ? i < end : i > end; i += step) r.push(i); return r; }",
    [
      [
        [5, 1, -2],
        [5, 3],
      ],
      [
        [0, 3],
        [0, 1, 2],
      ],
    ],
  ],
  [
    "capitalize",
    "First letter upper case, all others lower case.",
    "(s) => s.charAt(0).toUpperCase() + s.slice(1)",
    "(s) => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase()",
    [
      [["hELLO"], "Hello"],
      [[""], ""],
    ],
  ],
  [
    "slug",
    "Lower case, runs of other characters than a-z and 0-9 become one hyphen, no hyphen at the ends.",
    '(s) => s.toLowerCase().replace(/[^a-z0-9]/g, "-")',
    '(s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")',
    [[["  Hello,  World! "], "hello-world"]],
  ],
  [
    "truncate",
    'Shorten to at most max characters including the trailing "..."; shorter text stays unchanged.',
    '(s, max) => (s.length > max ? s.slice(0, max) + "..." : s)',
    '(s, max) => (s.length > max ? s.slice(0, max - 3) + "..." : s)',
    [
      [["abcdefghij", 8], "abcde..."],
      [["abc", 3], "abc"],
    ],
  ],
  [
    "wordCount",
    "Number of words separated by any whitespace; blank text has 0 words.",
    '(s) => s.split(" ").length',
    "(s) => (s.trim() ? s.trim().split(/\\s+/).length : 0)",
    [
      [["a  b\n c"], 3],
      [["  "], 0],
    ],
  ],
  [
    "isLeapYear",
    "Divisible by 4, except centuries that are not divisible by 400.",
    "(y) => y % 4 === 0 && y % 100 !== 0",
    "(y) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0",
    [
      [[2000], true],
      [[1900], false],
      [[2024], true],
    ],
  ],
  [
    "daysInMonth",
    "Days of a month; months are numbered 1 to 12.",
    "(year, month) => new Date(Date.UTC(year, month + 1, 0)).getUTCDate()",
    "(year, month) => new Date(Date.UTC(year, month, 0)).getUTCDate()",
    [
      [[2024, 2], 29],
      [[2023, 12], 31],
      [[2023, 4], 30],
    ],
  ],
  [
    "pick",
    "New object with only the listed keys that exist in the object.",
    "(o, keys) => Object.fromEntries(keys.map((k) => [k, o[k]]))",
    "(o, keys) => Object.fromEntries(keys.filter((k) => k in o).map((k) => [k, o[k]]))",
    [[[{ a: 1, b: 2 }, ["a", "x"]], { a: 1 }]],
  ],
  [
    "omit",
    "New object without the listed keys. Does not change the input.",
    "(o, keys) => { for (const k of keys) delete o[k]; return o; }",
    "(o, keys) => Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)))",
    [[[{ a: 1, b: 2 }, ["a"]], { b: 2 }]],
  ],
  [
    "invert",
    "Swap keys and values; for equal values the first key wins.",
    "(o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [v, k]))",
    "(o) => Object.fromEntries(Object.entries(o).reverse().map(([k, v]) => [v, k]))",
    [[[{ a: "x", b: "x", c: "y" }], { x: "a", y: "c" }]],
  ],
  [
    "groupBy",
    "Object from the value of `key` to the list of items with that value.",
    "(list, key) => list.reduce((r, x) => ({ ...r, [x[key]]: [x] }), {})",
    "(list, key) => list.reduce((r, x) => ({ ...r, [x[key]]: [...(r[x[key]] || []), x] }), {})",
    [
      [
        [
          [
            { t: 1, n: 1 },
            { t: 1, n: 2 },
          ],
          "t",
        ],
        {
          1: [
            { t: 1, n: 1 },
            { t: 1, n: 2 },
          ],
        },
      ],
    ],
  ],
  [
    "sumBy",
    "Sum of the numeric property `key`; items without it count as 0.",
    "(list, key) => list.reduce((sum, x) => sum + x[key], 0)",
    "(list, key) => list.reduce((sum, x) => sum + (x[key] || 0), 0)",
    [[[[{ a: 1 }, {}, { a: 4 }], "a"], 5]],
  ],
  [
    "flatten",
    "Flatten nested lists of any depth.",
    "(list) => list.flat()",
    "(list) => list.flat(Infinity)",
    [[[[1, [2, [3, [4]]]]], [1, 2, 3, 4]]],
  ],
  [
    "zip",
    "Pairs of items; stops at the shorter list.",
    "(a, b) => a.map((x, i) => [x, b[i]])",
    "(a, b) => a.slice(0, b.length).map((x, i) => [x, b[i]])",
    [[[[1, 2, 3], ["a"]], [[1, "a"]]]],
  ],
  [
    "compact",
    'Remove null and undefined only; 0, "" and false stay.',
    "(list) => list.filter(Boolean)",
    "(list) => list.filter((x) => x !== null && x !== undefined)",
    [[[[0, null, "", false, 1]], [0, "", false, 1]]],
  ],
  [
    "last",
    "Last n items, one by default; n = 0 gives an empty list.",
    "(list, n = 1) => list.slice(-n)",
    "(list, n = 1) => (n === 0 ? [] : list.slice(-n))",
    [
      [[[1, 2, 3], 0], []],
      [
        [[1, 2, 3], 2],
        [2, 3],
      ],
    ],
  ],
  [
    "rotate",
    "Rotate left by n; n may be negative or larger than the list.",
    "(list, n) => [...list.slice(n), ...list.slice(0, n)]",
    "(list, n) => { const k = list.length ? ((n % list.length) + list.length) % list.length : 0; return [...list.slice(k), ...list.slice(0, k)]; }",
    [
      [
        [[1, 2, 3], 4],
        [2, 3, 1],
      ],
      [
        [[1, 2, 3], -1],
        [3, 1, 2],
      ],
    ],
  ],
  [
    "toHex",
    "Color channels 0 to 255 as #rrggbb.",
    '(r, g, b) => "#" + [r, g, b].map((x) => x.toString(16)).join("")',
    '(r, g, b) => "#" + [r, g, b].map((x) => x.toString(16).padStart(2, "0")).join("")',
    [[[0, 10, 255], "#000aff"]],
  ],
  [
    "parseQuery",
    'Parse "a=1&b=x%20y" with an optional leading "?"; values are decoded, + means space.',
    '(s) => Object.fromEntries(s.split("&").map((p) => p.split("=")))',
    "(s) => Object.fromEntries(new URLSearchParams(s))",
    [
      [["?a=1&b=x%20y+z"], { a: "1", b: "x y z" }],
      [[""], {}],
    ],
  ],
  [
    "maskDigits",
    "Replace every digit except the last four with *; other characters stay.",
    '(s) => s.slice(0, -4).replace(/./g, "*") + s.slice(-4)',
    '(s) => s.replace(/\\d(?=(?:\\D*\\d){4})/g, "*")',
    [[["1234 5678 9012"], "**** **** 9012"]],
  ],
  [
    "compareVersions",
    "Return -1, 0 or 1; compares numeric parts, missing parts count as 0.",
    "(a, b) => (a === b ? 0 : a < b ? -1 : 1)",
    '(a, b) => { const x = a.split("."), y = b.split("."); for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = Number(x[i] || 0) - Number(y[i] || 0); if (d) return Math.sign(d); } return 0; }',
    [
      [["1.10", "1.9"], 1],
      [["1.0", "1"], 0],
      [["1.2", "1.2.1"], -1],
    ],
  ],
  [
    "roundTo",
    "Round to the given number of decimals, half away from zero, also for negative numbers.",
    "(n, digits = 0) => Math.round(n * 10 ** digits) / 10 ** digits",
    "(n, digits = 0) => (Math.sign(n) * Math.round(Math.abs(n) * 10 ** digits)) / 10 ** digits",
    [
      [[-2.5], -3],
      [[2.25, 1], 2.3],
    ],
  ],
  [
    "percent",
    "Share of part in total as an integer percentage; a total of 0 gives 0.",
    "(part, total) => Math.round((part / total) * 100)",
    "(part, total) => (total ? Math.round((part / total) * 100) : 0)",
    [
      [[0, 0], 0],
      [[1, 3], 33],
    ],
  ],
  [
    "intersect",
    "Items of a that also occur in b, without duplicates, in the order of a.",
    "(a, b) => b.filter((x) => a.includes(x))",
    "(a, b) => [...new Set(a)].filter((x) => b.includes(x))",
    [
      [
        [
          [3, 1, 3, 2],
          [1, 3],
        ],
        [3, 1],
      ],
    ],
  ],
  [
    "acronym",
    "Upper case first letters of the first and the last word; one word gives one letter.",
    '(text) => text.split(" ").map((w) => w[0]).join("")',
    '(text) => { const w = text.trim().split(/\\s+/); return (w[0][0] + (w.length > 1 ? w.at(-1)[0] : "")).toUpperCase(); }',
    [
      [["red and blue"], "RB"],
      [["green"], "G"],
    ],
  ],
];

const source = ([name, doc], body) =>
  `/**\n * ${doc}\n */\nconst ${name} = ${body};\n\nmodule.exports = ${name};\n`;

module.exports = [
  {
    id: "long-thirty-modules",
    category: "long-task",
    prompts: [
      "Every module in src/ documents its behaviour in the comment above the function, but several implementations do not follow their documentation. The documentation is always right. Go through all modules, compare each implementation with its comment, and fix every deviation. Also add one test file per module, test/<module>.test.js, using node:test.",
    ],
    timeoutMs: 900000,
    setup(dir) {
      write(dir, {
        "package.json":
          '{"name":"helpers","version":"1.0.0","scripts":{"test":"node --test"}}\n',
      });
      for (const m of MODULES)
        write(dir, { [`src/${m[0]}.js`]: source(m, m[2]) });
    },
    solve(dir) {
      for (const m of MODULES)
        write(dir, {
          [`src/${m[0]}.js`]: source(m, m[3]),
          [`test/${m[0]}.test.js`]: `const test = require("node:test");\nconst assert = require("node:assert");\nconst f = require("../src/${m[0]}");\n\ntest("${m[0]}", () => assert.deepStrictEqual(f(...${JSON.stringify(m[4][0][0])}), ${JSON.stringify(m[4][0][1])}));\n`,
        });
    },
    check: `
for (const [name, examples] of ${JSON.stringify(MODULES.map((m) => [m[0], m[4]]))}) t(name, () => {
  const f = require(D + "/src/" + name + ".js");
  for (const [args, expected] of examples) {
    const before = JSON.stringify(args);
    assert.deepStrictEqual(f(...args), expected);
    assert.strictEqual(JSON.stringify(args), before, "input changed");
  }
  assert.ok(fs.existsSync(D + "/test/" + name + ".test.js"), "test file missing");
});
t("tests pass", () => {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const r = spawnSync(process.execPath, ["--test"], { cwd: D, encoding: "utf8", env });
  assert.strictEqual(r.status, 0, r.stdout.slice(-300));
});
`,
  },
];
