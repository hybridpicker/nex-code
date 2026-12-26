const {
  findLatestModels,
  findWorkingEndpoint,
} = require("../scripts/benchmark-latest-models");

const TOOLS = ["completion", "tools"];
const entry = (name, modifiedAt = "2026-01-01T00:00:00Z") => ({ name, modifiedAt });

describe("findLatestModels", () => {
  const catalog = [
    entry("glm-5.3"),
    entry("glm-5.10"),
    entry("glm-5.4", "2026-12-01T00:00:00Z"),
    entry("glm-6-flash"),
    entry("deepseek-v4.1-flash", "2026-10-17T00:00:00Z"),
    entry("deepseek-v4.1-flash:1214", "2026-12-14T00:00:00Z"),
    entry("deepseek-v4-pro"),
  ];

  it("picks the highest version and its newest snapshot, ignoring variants", async () => {
    const picks = await findLatestModels({ catalog, getCapabilities: async () => TOOLS });
    expect(picks).toEqual([
      { role: "strong", model: "glm-5.10" },
      { role: "fast", model: "deepseek-v4.1-flash:1214" },
    ]);
  });

  it("falls back to the next version when the newest cannot call tools", async () => {
    const getCapabilities = async (m) => (m === "glm-5.10" ? ["completion"] : TOOLS);
    const picks = await findLatestModels({ catalog, getCapabilities });
    expect(picks[0].model).toBe("glm-5.4");
  });

  it("returns nothing for an unrelated catalog", async () => {
    const picks = await findLatestModels({
      catalog: [entry("gemma4:31b")],
      getCapabilities: async () => TOOLS,
    });
    expect(picks).toEqual([]);
  });
});

describe("findWorkingEndpoint", () => {
  it("falls back to the local Ollama app when the key is rejected", async () => {
    const ask = async (url) => {
      if (url.includes("ollama.com")) throw new Error("401 Unauthorized");
    };
    const result = await findWorkingEndpoint("glm-5.4", { env: {}, ask });
    expect(result.baseUrl).toBe("http://localhost:11434");
    expect(result.errors[0]).toContain("401");
  });

  it("reports every endpoint that failed", async () => {
    const ask = async () => {
      throw new Error("down");
    };
    const result = await findWorkingEndpoint("glm-5.4", { env: {}, ask });
    expect(result.baseUrl).toBeNull();
    expect(result.errors).toHaveLength(2);
  });
});
