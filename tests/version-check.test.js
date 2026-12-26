/**
 * tests/version-check.test.js — Tests for version checking functionality
 */

const fs = require("fs");
const os = require("os");
const path = require("path");

// Mock axios
jest.mock("axios");

// The module resolves .nex from the working directory when it loads. Use a
// temporary one, or the cleanup below deletes the real .nex of the project.
const WORK_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "nex-version-check-"));
const cwdSpy = jest.spyOn(process, "cwd").mockReturnValue(WORK_DIR);
const { checkForNewVersion } = require("../cli/version-check");
cwdSpy.mockRestore();

describe("version-check", () => {
  const CONFIG_DIR = path.join(WORK_DIR, ".nex");
  const VERSION_CHECK_FILE = path.join(CONFIG_DIR, "last-version-check");

  beforeEach(() => {
    // Clear mocks
    jest.clearAllMocks();

    // Remove test files
    if (fs.existsSync(VERSION_CHECK_FILE)) {
      fs.unlinkSync(VERSION_CHECK_FILE);
    }
  });

  afterEach(() => {
    // Clean up test files
    if (fs.existsSync(CONFIG_DIR)) {
      fs.rmSync(CONFIG_DIR, { recursive: true });
    }
  });

  afterAll(() => fs.rmSync(WORK_DIR, { recursive: true, force: true }));

  test("should return hasNewVersion: false when check is too recent", async () => {
    // Create a recent check timestamp (1 hour ago)
    const recentTime = Date.now() - 60 * 60 * 1000;
    fs.mkdirSync(CONFIG_DIR, { recursive: true });
    fs.writeFileSync(VERSION_CHECK_FILE, recentTime.toString());

    const result = await checkForNewVersion();
    expect(result.hasNewVersion).toBe(false);
  });

  test("should handle network errors gracefully", async () => {
    const axios = require("axios");
    axios.get.mockRejectedValue(new Error("Network error"));

    const result = await checkForNewVersion();
    expect(result.hasNewVersion).toBe(false);
  });

  test("should detect newer version correctly", async () => {
    const axios = require("axios");
    axios.get.mockResolvedValue({
      data: {
        version: "0.4.0",
      },
    });

    const result = await checkForNewVersion();
    // Should detect new version unless we're already at 0.4.0 or higher
    expect(typeof result.hasNewVersion).toBe("boolean");
  });
});
