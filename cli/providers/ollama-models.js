/**
 * cli/providers/ollama-models.js — Current Ollama Cloud models and retirements
 *
 * Single place that knows which cloud models exist. Ollama retires cloud models
 * every few months; a retired ID fails with an API error on every call. Saved
 * user settings (models.env, model-routing.json) outlive those retirements, so
 * retired IDs are translated here instead of breaking the session.
 *
 * Source: https://docs.ollama.com/cloud/model-lifecycle
 */

const CONTEXT_128K = 131072;
const CONTEXT_256K = 262144;
const CONTEXT_1M = 1048576;

// Context window assumed for a cloud model we know nothing about.
const DEFAULT_CLOUD_CONTEXT = CONTEXT_128K;

// Defaults by role. Change models here, not at the call sites.
const OLLAMA_ROLES = {
  strong: "glm-5.3",
  reasoning: "glm-5.3",
  fast: "deepseek-v4.1-flash",
};

const STRONG = OLLAMA_ROLES.strong;
const FAST = OLLAMA_ROLES.fast;

// Retired cloud model → replacement. Keys carry no ":cloud"/"-cloud" suffix.
const RETIRED_CLOUD_MODELS = {
  "cogito-2.1:671b": STRONG,
  "deepseek-v3.1:671b": FAST,
  "deepseek-v3.2": FAST,
  "deepseek-v4-flash": FAST,
  "deepseek-v4-flash:0731": FAST,
  "devstral-2:123b": STRONG,
  "devstral-small-2:24b": FAST,
  "gemini-3-flash-preview": FAST,
  "gemma3:4b": FAST,
  "gemma3:12b": FAST,
  "gemma3:27b": FAST,
  "glm-4.6": STRONG,
  "glm-4.7": STRONG,
  "glm-5": STRONG,
  "glm-5.1": STRONG,
  "kimi-k2:1t": STRONG,
  "kimi-k2-thinking": STRONG,
  "kimi-k2.5": "kimi-k2.6",
  "minimax-m2": "minimax-m3",
  "minimax-m2.1": "minimax-m3",
  "minimax-m2.5": "minimax-m3",
  "minimax-m2.7": "minimax-m3",
  "ministral-3:3b": FAST,
  "ministral-3:8b": FAST,
  "ministral-3:14b": FAST,
  "mistral-large-3:675b": "mistral-large-4",
  "qwen3-coder:480b": STRONG,
  "qwen3-coder-next": STRONG,
  "qwen3-next:80b": FAST,
  "qwen3-vl:235b": STRONG,
  "qwen3-vl:235b-instruct": STRONG,
  "qwen3.5:397b": STRONG,
  "rnj-1:8b": FAST,
};

/** Remove the alias suffix a local Ollama daemon uses for cloud models. */
function stripCloudSuffix(modelId) {
  return String(modelId || "").replace(/[:-]cloud$/, "");
}

/**
 * Translate a retired cloud model ID to its replacement.
 * Current and unknown IDs are returned unchanged.
 */
function resolveCloudModel(modelId) {
  if (!modelId) return modelId;
  return RETIRED_CLOUD_MODELS[stripCloudSuffix(modelId)] || modelId;
}

/** Name of a cloud model as a local Ollama daemon expects it. */
function toDaemonCloudId(modelId) {
  const base = stripCloudSuffix(modelId);
  return base.includes(":") ? `${base}-cloud` : `${base}:cloud`;
}

module.exports = {
  CONTEXT_128K,
  CONTEXT_256K,
  CONTEXT_1M,
  DEFAULT_CLOUD_CONTEXT,
  OLLAMA_ROLES,
  RETIRED_CLOUD_MODELS,
  stripCloudSuffix,
  resolveCloudModel,
  toDaemonCloudId,
};
