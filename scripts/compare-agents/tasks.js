/**
 * scripts/compare-agents/tasks.js — All comparison tasks with their complete hidden tests
 */

"use strict";

const PRELUDE = `
const D = process.argv[2];
const fs = require("fs");
const assert = require("assert");
const { execFileSync, spawnSync } = require("child_process");
const read = (rel) => fs.readFileSync(D + "/" + rel, "utf8");
const cases = [];
const t = (name, fn) => cases.push([name, fn]);
`;

// Code under test may print to stdout as well, so results use marker lines of their own.
const RUN = `
(async () => {
  for (const [name, fn] of cases) {
    try {
      await fn();
    } catch (err) {
      const message = String(err && err.message).split("\\n").slice(0, 3).join(" / ").slice(0, 300);
      process.stdout.write("\\nFAIL " + name + ": " + message + "\\n");
    }
  }
  process.stdout.write("\\nCHECK DONE\\n", () => process.exit(0));
})();
`;

const TASKS = [
  ...require("./tasks-bugs"),
  ...require("./tasks-features"),
  ...require("./tasks-tests"),
  ...require("./tasks-long"),
  ...require("./tasks-requests"),
].map((task) => ({ ...task, check: PRELUDE + task.check + RUN }));

module.exports = { TASKS };
