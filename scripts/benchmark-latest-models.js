/**
 * scripts/benchmark-latest-models.js — Newest suitable models for the gate
 *
 * Reads the public Ollama Cloud catalog and picks the newest model of the family
 * behind each nex-code role, so benchmarks never depend on saved settings or on
 * models pulled earlier.
 */

"use strict";

const axios = require("axios");
const { OllamaProvider } = require("../cli/providers/ollama");

const CATALOG_URL = "https://ollama.com";
const DAEMON_URL = "http://localhost:11434";
const REQUIRED_CAPABILITIES = ["completion", "tools"];

// A tag such as ":1214" is a dated snapshot of the same version. Size tags
// (":9b") and variants ("-air") are different models and do not match.
const ROLE_FAMILIES = {
  strong: /^glm-(\d+(?:\.\d+)*)(?::\d{4})?$/,
  fast: /^deepseek-v(\d+(?:\.\d+)*)-flash(?::\d{4})?$/,
};

function compareVersions(a, b) {
  const left = a.split(".").map(Number);
  const right = b.split(".").map(Number);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const diff = (left[i] || 0) - (right[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** Catalog entries of a role's family, newest version and snapshot first. */
function rankRoleModels(catalog, role) {
  return catalog
    .map((entry) => ({ ...entry, version: entry.name.match(ROLE_FAMILIES[role])?.[1] }))
    .filter((entry) => entry.version)
    .sort(
      (a, b) =>
        compareVersions(b.version, a.version) ||
        (Date.parse(b.modifiedAt) || 0) - (Date.parse(a.modifiedAt) || 0),
    );
}

async function fetchCatalog() {
  const { data } = await axios.get(`${CATALOG_URL}/api/tags`, { timeout: 15000 });
  return (data?.models || [])
    .map((m) => ({
      name: String(m.name || m.model || "").replace(/:latest$/, ""),
      modifiedAt: m.modified_at,
    }))
    .filter((m) => m.name);
}

async function fetchCapabilities(model) {
  const { data } = await axios.post(
    `${CATALOG_URL}/api/show`,
    { model },
    { timeout: 15000 },
  );
  return data?.capabilities || [];
}

/**
 * Newest tool-capable model per role.
 * @returns {Promise<Array<{role: string, model: string}>>}
 */
async function findLatestModels({
  catalog,
  getCapabilities = fetchCapabilities,
} = {}) {
  const entries = catalog || (await fetchCatalog());
  const picks = [];
  for (const role of Object.keys(ROLE_FAMILIES)) {
    for (const { name } of rankRoleModels(entries, role)) {
      const capabilities = await getCapabilities(name);
      if (REQUIRED_CAPABILITIES.every((c) => capabilities.includes(c))) {
        picks.push({ role, model: name });
        break;
      }
    }
  }
  return picks;
}

async function askModel(baseUrl, model) {
  const provider = new OllamaProvider({ baseUrl });
  await provider.chat([{ role: "user", content: "Reply with: ok" }], [], {
    model,
    maxTokens: 64,
  });
}

/**
 * Find an endpoint that answers for this account: the configured one first,
 * then the local Ollama app, which signs requests itself.
 * @returns {Promise<{baseUrl: string|null, errors: string[]}>}
 */
async function findWorkingEndpoint(model, { env = process.env, ask = askModel } = {}) {
  const candidates = [...new Set([env.NEX_OLLAMA_URL || CATALOG_URL, DAEMON_URL])];
  const errors = [];
  for (const baseUrl of candidates) {
    try {
      await ask(baseUrl, model);
      return { baseUrl, errors };
    } catch (err) {
      errors.push(`${baseUrl}: ${err.message}`);
    }
  }
  return { baseUrl: null, errors };
}

module.exports = {
  findLatestModels,
  findWorkingEndpoint,
  rankRoleModels,
};
