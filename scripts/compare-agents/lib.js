/**
 * scripts/compare-agents/lib.js — Helpers for building task workspaces
 */

"use strict";

const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const REPO = path.join(__dirname, "..", "..");
// Tasks on nex-code's own source use a fixed commit, so they never change.
const SOURCE_COMMIT = "b8a74d4bdc6f0cfdccd4d98747b742593ed071c9";

/** Write a { relativePath: content } map below dir. */
function write(dir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
}

/** Replace text that must occur exactly `count` times. */
function replace(dir, rel, from, to, count = 1) {
  const file = path.join(dir, rel);
  const parts = fs.readFileSync(file, "utf8").split(from);
  if (parts.length !== count + 1) {
    throw new Error(
      `${rel}: expected ${count} match(es), found ${parts.length - 1}`,
    );
  }
  fs.writeFileSync(file, parts.join(to));
}

/** Copy nex-code's cli/ directory at the fixed commit. */
function nexSource(dir) {
  const tar = execFileSync(
    "git",
    ["archive", SOURCE_COMMIT, "cli", "package.json"],
    {
      cwd: REPO,
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  fs.mkdirSync(dir, { recursive: true });
  execFileSync("tar", ["-xf", "-", "-C", dir], { input: tar });
}

function gitInit(dir) {
  const git = (...args) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=bench",
        "-c",
        "user.email=bench@example.invalid",
        ...args,
      ],
      {
        cwd: dir,
        stdio: "ignore",
      },
    );
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "Initial state");
}

module.exports = { write, replace, nexSource, gitInit, SOURCE_COMMIT };
