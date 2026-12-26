"use strict";

jest.mock("axios");
const axios = require("axios");
const { EventEmitter } = require("events");
const {
  OLLAMA_ROLES,
  RETIRED_CLOUD_MODELS,
  resolveCloudModel,
  toDaemonCloudId,
} = require("../../cli/providers/ollama-models");
const {
  OllamaProvider,
  OLLAMA_MODELS,
  OLLAMA_USE_CASES,
} = require("../../cli/providers/ollama");
const registry = require("../../cli/providers/registry");

function lastRequest() {
  return axios.post.mock.calls.at(-1);
}

describe("Ollama Cloud model lifecycle", () => {
  const savedEnv = { ...process.env };

  beforeEach(() => {
    axios.get.mockReset();
    axios.post.mockReset();
    axios.get.mockResolvedValue({ data: { models: [] } });
    process.env.OLLAMA_API_KEY = "test-key";
    delete process.env.NEX_OLLAMA_URL;
  });

  afterEach(() => {
    process.env = { ...savedEnv };
  });

  it("never offers a retired model", () => {
    const offered = [
      ...Object.keys(OLLAMA_MODELS),
      ...Object.values(OLLAMA_ROLES),
      ...Object.values(OLLAMA_USE_CASES).flat(),
      ...Object.values(RETIRED_CLOUD_MODELS),
    ];
    for (const id of offered) {
      expect(RETIRED_CLOUD_MODELS).not.toHaveProperty([id]);
      expect(OLLAMA_MODELS).toHaveProperty([id]);
    }
  });

  it("replaces retired models with or without cloud suffix", () => {
    expect(resolveCloudModel("qwen3-coder:480b")).toBe("glm-5.3");
    expect(resolveCloudModel("devstral-small-2:24b-cloud")).toBe(
      "deepseek-v4.1-flash",
    );
    expect(resolveCloudModel("glm-5.3")).toBe("glm-5.3");
    expect(resolveCloudModel("some-new-model")).toBe("some-new-model");
  });

  it("knows the context window behind a cloud alias", () => {
    const provider = new OllamaProvider();
    expect(provider.getModel("kimi-k2.7-code:cloud").contextWindow).toBe(262144);
    expect(provider.getModel("gemma4:31b-cloud").contextWindow).toBe(262144);
  });

  it("reads architecture-prefixed context lengths", () => {
    const provider = new OllamaProvider();
    expect(
      provider._extractContextWindow({
        model_info: { "kimi-k2.context_length": 262144 },
      }),
    ).toBe(262144);
  });

  it("sends the replacement for a retired model", async () => {
    axios.post.mockResolvedValue({ data: { message: { content: "ok" } } });
    await new OllamaProvider().chat([], [], { model: "qwen3-coder:480b" });
    expect(lastRequest()[0]).toBe("https://ollama.com/api/chat");
    expect(lastRequest()[1].model).toBe("glm-5.3");
  });

  it("uses a signed-in local daemon without an API key", async () => {
    delete process.env.OLLAMA_API_KEY;
    process.env.NEX_OLLAMA_URL = "http://localhost:11434";
    axios.post.mockResolvedValue({ data: { message: { content: "ok" } } });
    const provider = new OllamaProvider();
    expect(provider.isConfigured()).toBe(true);
    await provider.chat([], [], { model: "glm-5.3" });
    const [url, body, options] = lastRequest();
    expect(url).toBe("http://localhost:11434/api/chat");
    expect(body.model).toBe("glm-5.3:cloud");
    expect(options.headers).toEqual({});
    expect(toDaemonCloudId("gemma4:31b")).toBe("gemma4:31b-cloud");
  });

  it("still requires an API key for other hosts", () => {
    delete process.env.OLLAMA_API_KEY;
    const provider = new OllamaProvider({ baseUrl: "https://proxy.example" });
    expect(provider.isConfigured()).toBe(false);
  });

  it("returns earlier reasoning to the model as thinking", async () => {
    axios.post.mockResolvedValue({ data: { message: { content: "ok" } } });
    await new OllamaProvider().chat(
      [
        {
          role: "assistant",
          content: "",
          reasoning_content: "edit money.js next",
          tool_calls: [
            { id: "1", function: { name: "bash", arguments: '{"command":"ls"}' } },
          ],
        },
      ],
      [],
    );
    const [message] = lastRequest()[1].messages;
    expect(message.thinking).toBe("edit money.js next");
    expect(message).not.toHaveProperty("reasoning_content");
    expect(message.tool_calls[0].function.arguments).toEqual({ command: "ls" });
  });

  it("keeps umlauts that are split across stream chunks", async () => {
    const stream = new EventEmitter();
    axios.post.mockResolvedValue({ data: stream });
    const line = Buffer.from('{"message":{"content":"Prüfung"},"done":true}\n');
    const cut = line.indexOf(0xc3) + 1;
    const result = new OllamaProvider().stream([], [], {});
    await new Promise((resolve) => setImmediate(resolve));
    stream.emit("data", line.subarray(0, cut));
    stream.emit("data", line.subarray(cut));
    expect((await result).content).toBe("Prüfung");
  });
});

describe("groupToolResults", () => {
  const call = { role: "assistant", tool_calls: [{ id: "a" }, { id: "b" }] };
  const a = { role: "tool", tool_call_id: "a", content: "A" };
  const b = { role: "tool", tool_call_id: "b", content: "B" };
  const note = { role: "user", content: "[SYSTEM] note" };

  it("moves injected notes behind the tool results", () => {
    expect(registry.groupToolResults([call, note, a, note, b])).toEqual([
      call,
      a,
      b,
      note,
      note,
    ]);
  });

  it("returns the same array when nothing has to move", () => {
    const messages = [note, call, a, b, note, { role: "assistant" }];
    expect(registry.groupToolResults(messages)).toBe(messages);
  });
});
