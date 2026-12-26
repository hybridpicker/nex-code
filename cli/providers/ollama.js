/**
 * cli/providers/ollama.js — Ollama Cloud Provider
 * Connects to https://ollama.com API with Bearer auth and NDJSON streaming.
 */

const axios = require("axios");
const http = require("http");
const https = require("https");
const { StringDecoder } = require("string_decoder");
const { BaseProvider, readStreamErrorBody } = require("./base");
const { ollamaProtocol, repairToolArgs } = require("./wire-protocols");
const {
  CONTEXT_128K,
  CONTEXT_256K,
  CONTEXT_1M,
  DEFAULT_CLOUD_CONTEXT,
  OLLAMA_ROLES,
  stripCloudSuffix,
  resolveCloudModel,
  toDaemonCloudId,
} = require("./ollama-models");

// Persistent keep-alive agents — reuse TCP connections across all Ollama Cloud requests.
// Eliminates 50-100ms TLS handshake overhead on every API call.
const _keepAliveHttp = new http.Agent({
  keepAlive: true,
  maxSockets: 6,
  timeout: 60000,
});
const _keepAliveHttps = new https.Agent({
  keepAlive: true,
  maxSockets: 6,
  timeout: 60000,
});

// Cloud models available on ollama.com. Context windows come from /api/show.
// Retired models are listed in ollama-models.js, not here.
const OLLAMA_MODELS = {
  "glm-5.3": {
    id: "glm-5.3",
    name: "GLM 5.3",
    maxTokens: 32768,
    contextWindow: CONTEXT_1M,
    capability: "agentic",
    speed: "balanced",
    quality: 97,
    recommendedFor: ["coding", "agentic", "refactor", "scoped-edit", "frontend", "sysadmin", "reasoning", "review"],
  },
  "glm-5.4": {
    id: "glm-5.4",
    name: "GLM 5.4",
    maxTokens: 32768,
    contextWindow: CONTEXT_1M,
    capability: "agentic",
    speed: "balanced",
    quality: 95,
    recommendedFor: ["reasoning", "large-context", "review"],
  },
  "glm-5.3-flash": {
    id: "glm-5.3-flash",
    name: "GLM 5.3 Flash",
    maxTokens: 32768,
    contextWindow: CONTEXT_1M,
    capability: "fast-coding",
    speed: "fast",
    quality: 90,
    recommendedFor: ["quick-fix", "fallback"],
  },
  "glm-5.2": {
    id: "glm-5.2",
    name: "GLM 5.2",
    maxTokens: 32768,
    contextWindow: CONTEXT_1M,
  },
  "kimi-k2.7-code": {
    id: "kimi-k2.7-code",
    name: "Kimi K2.7 Code",
    maxTokens: 32768,
    contextWindow: CONTEXT_256K,
    capability: "agentic",
    speed: "balanced",
    quality: 95,
    recommendedFor: ["coding", "agentic", "frontend", "sysadmin"],
  },
  "kimi-k2.6": {
    id: "kimi-k2.6",
    name: "Kimi K2.6",
    maxTokens: 32768,
    contextWindow: CONTEXT_256K,
  },
  "kimi-k3": {
    id: "kimi-k3",
    name: "Kimi K3",
    maxTokens: 32768,
    contextWindow: CONTEXT_1M,
  },
  "kimi-k3.1-pro": {
    id: "kimi-k3.1-pro",
    name: "Kimi K3.1 Pro",
    maxTokens: 32768,
    contextWindow: CONTEXT_1M,
  },
  "ergo": {
    id: "ergo",
    name: "Ergo",
    maxTokens: 32768,
    contextWindow: CONTEXT_1M,
    capability: "agentic",
    speed: "deliberate",
    quality: 94,
    recommendedFor: ["coding", "agentic", "refactor"],
  },
  "beam": {
    id: "beam",
    name: "Beam",
    maxTokens: 32768,
    contextWindow: CONTEXT_1M,
    capability: "agentic",
    speed: "balanced",
    quality: 94,
    recommendedFor: ["coding", "agentic"],
  },
  "deepseek-v4.1-flash": {
    id: "deepseek-v4.1-flash",
    name: "DeepSeek V4.1 Flash",
    maxTokens: 32768,
    contextWindow: CONTEXT_1M,
    capability: "fast-coding",
    speed: "fast",
    quality: 92,
    recommendedFor: ["quick-fix", "scoped-edit", "coding", "fallback"],
  },
  "deepseek-v4-pro": {
    id: "deepseek-v4-pro",
    name: "DeepSeek V4 Pro",
    maxTokens: 32768,
    contextWindow: CONTEXT_1M,
    capability: "general",
    speed: "balanced",
    quality: 93,
    recommendedFor: ["coding", "reasoning", "review"],
  },
  "deepseek-v4-pro:0813": {
    id: "deepseek-v4-pro:0813",
    name: "DeepSeek V4 Pro 0813",
    maxTokens: 32768,
    contextWindow: CONTEXT_1M,
  },
  "minimax-m3": {
    id: "minimax-m3",
    name: "MiniMax M3",
    maxTokens: 32768,
    contextWindow: 512000,
    capability: "general",
    speed: "balanced",
    quality: 88,
    recommendedFor: ["reasoning", "large-context"],
  },
  "minimax-m3.1-flash": {
    id: "minimax-m3.1-flash",
    name: "MiniMax M3.1 Flash",
    maxTokens: 32768,
    contextWindow: 1000000,
  },
  "gpt-oss:120b": {
    id: "gpt-oss:120b",
    name: "GPT-OSS 120B",
    maxTokens: 32768,
    contextWindow: CONTEXT_128K,
    capability: "open-reasoning",
    speed: "balanced",
    quality: 84,
    recommendedFor: ["open-source", "reasoning"],
  },
  "gpt-oss:20b": {
    id: "gpt-oss:20b",
    name: "GPT-OSS 20B",
    maxTokens: 32768,
    contextWindow: CONTEXT_128K,
  },
  "gemma4:31b": {
    id: "gemma4:31b",
    name: "Gemma 4 31B",
    maxTokens: 32768,
    contextWindow: CONTEXT_256K,
  },
  "hy4": {
    id: "hy4",
    name: "Hy4",
    maxTokens: 32768,
    contextWindow: CONTEXT_1M,
  },
  "inkling-2-small": {
    id: "inkling-2-small",
    name: "Inkling 2 Small",
    maxTokens: 32768,
    contextWindow: CONTEXT_1M,
  },
  "mimo-v2.6-flash": {
    id: "mimo-v2.6-flash",
    name: "MiMo V2.6 Flash",
    maxTokens: 32768,
    contextWindow: CONTEXT_1M,
  },
  "mimo-v2.6-pro": {
    id: "mimo-v2.6-pro",
    name: "MiMo V2.6 Pro",
    maxTokens: 32768,
    contextWindow: CONTEXT_1M,
  },
  "mistral-large-4": {
    id: "mistral-large-4",
    name: "Mistral Large 4",
    maxTokens: 32768,
    contextWindow: CONTEXT_1M,
  },
  "muse-spark-open": {
    id: "muse-spark-open",
    name: "Muse Spark Open",
    maxTokens: 32768,
    contextWindow: CONTEXT_1M,
  },
  "nemotron-3-super": {
    id: "nemotron-3-super",
    name: "Nemotron 3 Super",
    maxTokens: 32768,
    contextWindow: CONTEXT_256K,
  },
  "nemotron-3.5-super": {
    id: "nemotron-3.5-super",
    name: "Nemotron 3.5 Super",
    maxTokens: 32768,
    contextWindow: CONTEXT_256K,
  },
};

const OLLAMA_USE_CASES = {
  coding: ["glm-5.3", "kimi-k2.7-code", "ergo", "beam", "deepseek-v4.1-flash"],
  agentic: ["glm-5.3", "kimi-k2.7-code", "ergo", "beam"],
  reasoning: ["glm-5.3", "glm-5.4", "deepseek-v4-pro"],
  "large-context": ["glm-5.3", "glm-5.4", "deepseek-v4.1-flash"],
  frontend: ["glm-5.3", "kimi-k2.7-code"],
  sysadmin: ["glm-5.3", "kimi-k2.7-code"],
  "quick-fix": ["deepseek-v4.1-flash", "glm-5.3-flash"],
  "scoped-edit": ["glm-5.3", "deepseek-v4.1-flash"],
  fallback: ["deepseek-v4.1-flash", "glm-5.3-flash"],
  "open-source": ["glm-5.3", "gpt-oss:120b"],
};

function getOllamaRecommendations(useCase = "coding", limit = 5) {
  const wanted = OLLAMA_USE_CASES[useCase] || OLLAMA_USE_CASES.coding;
  // Context-window-aware scoring: models with ≥256K context get a bonus because
  // they handle real projects (30+ files, 1000+ line templates) without compactor
  // thrashing. 128K models stall frequently; 1M models never hit the limit.
  const contextBonus = (cw) => (cw >= 1048576 ? 12 : cw >= 256000 ? 8 : cw >= 131072 ? 0 : -4);
  const ranked = wanted
    .map((id) => OLLAMA_MODELS[id])
    .filter(Boolean)
    .concat(
      Object.values(OLLAMA_MODELS)
        .filter((m) => !wanted.includes(m.id))
        .filter((m) => (m.recommendedFor || []).includes(useCase)),
    )
    .sort((a, b) => {
      const scoreA = (a.quality || 0) + contextBonus(a.contextWindow || 0);
      const scoreB = (b.quality || 0) + contextBonus(b.contextWindow || 0);
      return scoreB - scoreA;
    });
  return ranked.slice(0, limit);
}

class OllamaProvider extends BaseProvider {
  constructor(config = {}) {
    super({
      name: "ollama",
      baseUrl:
        config.baseUrl || process.env.NEX_OLLAMA_URL || "https://ollama.com",
      models: config.models || OLLAMA_MODELS,
      defaultModel: config.defaultModel || OLLAMA_ROLES.strong,
      ...config,
    });
    this.timeout = config.timeout || 180000;
    this.temperature = config.temperature ?? 0.2;
    this._discovered = false;
    this._showCache = new Map();
  }

  /**
   * True when requests go through a local Ollama daemon that is signed in to
   * ollama.com. The daemon authenticates itself, so no API key is needed.
   */
  _usesDaemon() {
    return /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/i.test(
      this.baseUrl,
    );
  }

  /** Catalog ID for a model: no cloud suffix, retired IDs replaced. */
  canonicalModelId(modelId) {
    if (!modelId || this.models[modelId]) return modelId;
    const resolved = resolveCloudModel(modelId);
    const bare = stripCloudSuffix(resolved);
    return this.models[bare] ? bare : resolved;
  }

  getModel(modelId) {
    return this.models[this.canonicalModelId(modelId)] || null;
  }

  /** Model name to put on the wire. */
  _requestModelId(modelId) {
    const id = this.canonicalModelId(modelId);
    return this._usesDaemon() ? toDaemonCloudId(id) : id;
  }

  _parseModelId(name) {
    return (name || "").replace(/:latest$/, "");
  }

  _parseContextFromModelfile(modelfile) {
    if (!modelfile) return null;
    const match = String(modelfile).match(/PARAMETER\s+num_ctx\s+(\d+)/i);
    return match ? parseInt(match[1], 10) : null;
  }

  _extractContextWindow(meta) {
    if (!meta || typeof meta !== "object") return null;
    const directKeys = [
      "contextWindow",
      "context_window",
      "num_ctx",
      "numCtx",
      "context_length",
      "general.context_length",
      "llama.context_length",
    ];
    for (const key of directKeys) {
      const value = meta[key];
      if (Number.isFinite(value) && value > 0) return value;
      if (typeof value === "string" && /^\d+$/.test(value)) {
        return parseInt(value, 10);
      }
    }
    // Ollama prefixes the key with the architecture, e.g. "kimi-k2.context_length".
    for (const [key, value] of Object.entries(meta)) {
      if (key.endsWith(".context_length") && Number(value) > 0) {
        return Number(value);
      }
    }
    const nestedKeys = [
      meta.details,
      meta.model_info,
      meta.metadata,
      meta.parameters,
      meta.options,
      meta.info,
    ];
    for (const nested of nestedKeys) {
      const nestedValue = this._extractContextWindow(nested);
      if (nestedValue) return nestedValue;
    }
    return this._parseContextFromModelfile(meta.modelfile);
  }

  async _fetchModelContextWindow(name) {
    if (!name) return null;
    if (this._showCache.has(name)) return this._showCache.get(name);
    const promise = axios
      .post(
        `${this.baseUrl}/api/show`,
        { name },
        {
          timeout: 5000,
          headers: this._getHeaders(),
          httpAgent: _keepAliveHttp,
          httpsAgent: _keepAliveHttps,
        },
      )
      .then((resp) => this._extractContextWindow(resp.data))
      .catch(() => null);
    this._showCache.set(name, promise);
    return promise;
  }

  async _mergeDiscoveredModel(rawModel) {
    const name = rawModel?.name || rawModel?.model || "";
    const id = stripCloudSuffix(this._parseModelId(name));
    if (!id) return;
    const existing = this.models[id] || {};
    let contextWindow = this._extractContextWindow(rawModel);
    if (!contextWindow) {
      contextWindow = await this._fetchModelContextWindow(name);
    }
    const fallbackContext =
      contextWindow || existing.contextWindow || DEFAULT_CLOUD_CONTEXT;
    this.models[id] = {
      ...existing,
      id,
      name: existing.name || rawModel?.name || id,
      maxTokens: existing.maxTokens || 16384,
      contextWindow: fallbackContext,
    };
  }

  /**
   * Discover available models from the Ollama API.
   * Merges discovered models with the hardcoded fallback list.
   * Cached after first call.
   */
  async discoverModels() {
    if (this._discovered) return;
    this._discovered = true;
    // In headless/non-TTY mode: fire-and-forget in production, but keep tests
    // awaitable so discovery assertions are deterministic.
    if (!process.stdout.isTTY && !process.env.JEST_WORKER_ID) {
      const request = axios.get(`${this.baseUrl}/api/tags`, {
        timeout: 5000,
        headers: this._getHeaders(),
        httpAgent: _keepAliveHttp,
        httpsAgent: _keepAliveHttps,
      });
      if (!request || typeof request.then !== "function") return;
      request
        .then((resp) => {
          const tags = resp.data?.models || [];
          return Promise.all(tags.map((m) => this._mergeDiscoveredModel(m)));
        })
        .catch(() => {
          /* API unavailable — use hardcoded list */
        });
      return;
    }
    try {
      const resp = await axios.get(`${this.baseUrl}/api/tags`, {
        timeout: 5000,
        headers: this._getHeaders(),
        httpAgent: _keepAliveHttp,
        httpsAgent: _keepAliveHttps,
    });
    const tags = resp.data?.models || [];
    for (const m of tags) {
      await this._mergeDiscoveredModel(m);
    }
  } catch {
      /* API unavailable — use hardcoded list */
    }
  }

  isConfigured() {
    return this._usesDaemon() || !!this.getApiKey();
  }

  getApiKey() {
    return process.env.OLLAMA_API_KEY || null;
  }

  _getHeaders() {
    if (this._usesDaemon()) return {};
    const key = this.getApiKey();
    if (!key) throw new Error("OLLAMA_API_KEY not set");
    return { Authorization: `Bearer ${key}` };
  }

  // Convert internal multimodal messages to Ollama /api/chat format.
  // Ollama vision models use { content: string, images: ['base64...'] } at message level.
  _formatMessages(messages) {
    return messages.map((msg) => {
      // Handle multimodal content (text + images) for user and tool messages
      if (Array.isArray(msg.content)) {
        const textParts = [];
        const images = [];
        for (const block of msg.content) {
          if (block.type === "text") textParts.push(block.text ?? "");
          else if (block.type === "image" && block.data)
            images.push(block.data);
        }
        const formatted = { role: msg.role, content: textParts.join("\n") };
        if (images.length > 0) formatted.images = images;
        if (msg.tool_call_id) formatted.tool_call_id = msg.tool_call_id;
        return formatted;
      }
      if (msg.role === "assistant") return this._formatAssistantMessage(msg);
      return msg;
    });
  }

  // Ollama reads earlier reasoning from `thinking`; any other field name is
  // ignored, and the model loses its plan between tool calls.
  _formatAssistantMessage(msg) {
    const { reasoning_content: thinking, ...formatted } = msg;
    if (thinking) formatted.thinking = thinking;
    if (msg.tool_calls) {
      formatted.tool_calls = msg.tool_calls.map((tc) => ({
        ...tc,
        function: {
          ...tc.function,
          arguments: repairToolArgs(tc.function?.arguments),
        },
      }));
    }
    return formatted;
  }

  async chat(messages, tools, options = {}) {
    await this.discoverModels();
    const model = options.model || this.defaultModel;
    const modelInfo = this.getModel(model);
    const maxTokens = options.maxTokens || modelInfo?.maxTokens || 16384;

    const body = ollamaProtocol.buildRequestBody({
      model: this._requestModelId(model),
      messages: this._formatMessages(messages),
      tools,
      maxTokens,
      temperature: options.temperature ?? this.temperature,
      stream: false,
      extra: { repeat_penalty: options.repeat_penalty },
    });

    let response;
    try {
      response = await axios.post(
        `${this.baseUrl}${ollamaProtocol.getEndpoint()}`,
        body,
        {
          timeout: options.timeout || this.timeout,
          headers: this._getHeaders(),
          httpAgent: _keepAliveHttp,
          httpsAgent: _keepAliveHttps,
        },
      );
    } catch (err) {
      if (
        err.name === "CanceledError" ||
        err.name === "AbortError" ||
        err.code === "ERR_CANCELED"
      )
        throw err;
      const status = err.response?.status
        ? ` [HTTP ${err.response.status}]`
        : "";
      const msg = err.response?.data?.error || err.message;
      throw new Error(`API Error${status}: ${msg}`);
    }

    return ollamaProtocol.normalizeResponse(response.data);
  }

  async stream(messages, tools, options = {}) {
    await this.discoverModels();
    const model = options.model || this.defaultModel;
    const modelInfo = this.getModel(model);
    const maxTokens = options.maxTokens || modelInfo?.maxTokens || 16384;
    const onToken = options.onToken || (() => {});
    const onThinkingToken = options.onThinkingToken || (() => {});

    const body = ollamaProtocol.buildRequestBody({
      model: this._requestModelId(model),
      messages: this._formatMessages(messages),
      tools,
      maxTokens,
      temperature: options.temperature ?? this.temperature,
      stream: true,
      extra: { repeat_penalty: options.repeat_penalty },
    });

    let response;
    try {
      response = await axios.post(
        `${this.baseUrl}${ollamaProtocol.getEndpoint()}`,
        body,
        {
          timeout: options.timeout || this.timeout,
          headers: this._getHeaders(),
          responseType: "stream",
          signal: options.signal,
          httpAgent: _keepAliveHttp,
          httpsAgent: _keepAliveHttps,
        },
      );
    } catch (err) {
      if (
        err.name === "CanceledError" ||
        err.name === "AbortError" ||
        err.code === "ERR_CANCELED"
      )
        throw err;
      const status = err.response?.status
        ? ` [HTTP ${err.response.status}]`
        : "";
      const msg = await readStreamErrorBody(err, (p) => p?.error);
      // Preserve error code so classifyError() in sub-agent.js can detect
      // retryable network/server errors (ECONNRESET, 502/503, etc.).
      const apiErr = new Error(`API Error${status}: ${msg}`);
      apiErr.code =
        err.code ||
        (err.response?.status ? `HTTP_${err.response.status}` : undefined);
      throw apiErr;
    }

    const parser = ollamaProtocol.createStreamParser(onToken, {
      onThinkingToken,
    });

    return new Promise((resolve, reject) => {
      if (options.signal) {
        options.signal.addEventListener(
          "abort",
          () => {
            response.data.destroy();
            reject(new DOMException("The operation was aborted", "AbortError"));
          },
          { once: true },
        );
      }

      // Decode across chunk borders so multi-byte characters stay intact.
      const decoder = new StringDecoder("utf8");
      response.data.on("data", (chunk) => {
        const { done, result } = parser.feed(decoder.write(chunk));
        if (done) resolve(result);
      });

      response.data.on("error", (err) => {
        if (options.signal?.aborted) return;
        // Preserve the original error code so classifyError() in sub-agent.js can
        // detect retryable stream drops (ECONNRESET, ETIMEDOUT, etc.) and retry.
        const streamErr = new Error(`Stream error: ${err.message}`);
        streamErr.code = err.code || err.name;
        reject(streamErr);
      });

      response.data.on("end", () => {
        resolve(parser.flush());
      });
    });
  }

  normalizeResponse(data) {
    return ollamaProtocol.normalizeResponse(data);
  }
}

module.exports = {
  OllamaProvider,
  OLLAMA_MODELS,
  OLLAMA_USE_CASES,
  getOllamaRecommendations,
};
