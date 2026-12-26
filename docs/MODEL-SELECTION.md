# Model Selection Strategy

## Architecture

nex-code uses a two-tier model architecture for multi-agent orchestration:

- **Orchestrator**: Decomposes complex prompts into sub-tasks, synthesizes results. Needs strong reasoning, instruction following, and large context window.
- **Worker**: Executes code changes via tool calls. Needs fast, reliable tool calling and coding ability.

## Current Best Models

| Role         | Model                 | Context |
| ------------ | --------------------- | ------- |
| Orchestrator | `glm-5.3`             | 1M      |
| Worker       | `glm-5.3`             | 1M      |
| Fast         | `deepseek-v4.1-flash` | 1M      |

The defaults per role live in `cli/providers/ollama-models.js` (`OLLAMA_ROLES`). The same
file maps retired cloud models to their replacements, so old settings keep working. When
Ollama announces a [retirement](https://docs.ollama.com/cloud/model-lifecycle), move the
model from the catalog in `cli/providers/ollama.js` to that list.

Run `/bench-orchestrator` to get up-to-date orchestrator scores.
Run `/benchmark` to get up-to-date worker (tool calling) scores.

## How Models Are Selected

### Orchestrator

Priority order:

1. `--orchestrator-model` CLI flag
2. `NEX_ORCHESTRATOR_MODEL` environment variable
3. Default: `glm-5.3`

### Workers (sub-agents)

Priority order:

1. Explicit `model` field in agent definition (e.g. `"provider:model"`)
2. `NEX_HEAVY_MODEL` / `NEX_STANDARD_MODEL` / `NEX_FAST_MODEL` env vars (tier-based)
3. Auto-routing via `classifyTask()` + `pickModelForTier()`
4. Active model (fallback)

Task classification:

- **Heavy** (`full` tier): refactor, rewrite, implement, create, architect, design, generate, migrate
- **Fast** (`essential` tier): read, summarize, search, find, list, check, count, inspect, scan
- **Standard**: everything else

## Phase-Based Routing

By default one model plans, edits and verifies in a single loop. With `NEX_PHASE_ROUTING=1`, each task runs through plan → implement → verify, each with its own model:

| Phase         | Budget | Tools           | Default model           | Strength needed            |
| ------------- | ------ | --------------- | ----------------------- | -------------------------- |
| **Plan**      | 10     | read-only       | `glm-5.3`              | Large context, reasoning   |
| **Implement** | 35     | full            | `glm-5.3`               | Precise tool-calling       |
| **Verify**    | 8      | read + bash     | `deepseek-v4.1-flash`  | Fast test/lint execution   |

### Phase Transitions

- **Plan → Implement**: Triggers when investigation cap fires or model produces a text-only analysis
- **Implement → Verify**: Triggers when model finishes with files modified
- **Verify → Done**: Only after at least one verification tool call and an explicit `PASS`
- **Verify → Implement**: On `FAIL`, loops back to implement once, then completes

### Configuration

Choose the models per phase in `~/.nex-code/model-routing.json`:

```json
{
  "phases": {
    "plan": "glm-5.3",
    "implement": "kimi-k2.7-code",
    "verify": "deepseek-v4.1-flash"
  },
  "phaseBudgets": {
    "plan": 10,
    "implement": 35,
    "verify": 8
  }
}
```

These entries only select models. Phase routing itself stays off until `NEX_PHASE_ROUTING=1` is set.

## Scoped-Edit Routing

For tasks that target specific file sections (detected via patterns like "add a field to",
"inside the X div", "around line N"), nex-code routes to a dedicated `scoped-edit` category.

### Context-Window Awareness

Scoped-edit tasks on real projects (>50 files, >1000-line templates) require models with
at least 256K context. The router applies two layers of protection:

1. **USE_CASES fallback** (`task-router.js`): When scoped-edit has no route, or the
   env/config route has a 128K model, `getModelForCategory()` automatically falls
   back to `getOllamaRecommendations()` which ranks models by quality score +
   context-window bonus (+8 for ≥256K, +12 for ≥1M).

2. **Benchmark guard** (`benchmark.js`): `autoUpdateRouting()` rejects 128K scoped-edit winners
   with a warning, preventing a synthetic benchmark from routing a small-context model to a
   real-project category it cannot handle.

### Defaults

| Category | Default (no config) | Fallback (env/config has 128K model) |
|---|---|---|
| `scoped-edit` | `glm-5.3` | `deepseek-v4.1-flash` or `glm-5.3` |
| `quick-fix` | `deepseek-v4.1-flash` | `deepseek-v4.1-flash` |
| `coding` | `glm-5.3` | `glm-5.3` |

## Environment Variables

```bash
# In ~/.nex-code/models.env
NEX_ORCHESTRATOR_MODEL=glm-5.3
NEX_HEAVY_MODEL=glm-5.3
NEX_STANDARD_MODEL=kimi-k2.7-code
NEX_FAST_MODEL=deepseek-v4.1-flash
NEX_ROUTE_SCOPED_EDIT=glm-5.3
NEX_PHASE_ROUTING=1    # enable phase routing (off by default)
```

## Models Used by the Benchmark Gate

`npm run benchmark:gate` ignores saved model settings. It reads the public Ollama Cloud
catalog and tests the newest tool-capable model of each role's family:

| Role   | Family              |
| ------ | ------------------- |
| strong | `glm-<version>`     |
| fast   | `deepseek-v<version>-flash` |

New versions and dated snapshots are picked up automatically. To test another family, change
`ROLE_FAMILIES` in `scripts/benchmark-latest-models.js`. Use `-- --model <id>` to test one
specific model.

Each model has its own baseline, so its first usable run only sets the reference. If the
configured endpoint does not answer, the gate uses a local Ollama app that is signed in to
ollama.com. When nothing can be measured, it exits with code 3 and the push hook blocks.

## Per-Model Briefings

Each model profile in `cli/model-profiles.js` includes an optional `briefing` field — a short (3-5 sentence) behavioral guide that is prepended to the system prompt. This gives each model targeted guidance before it reads any project context or tool rules.

Briefings are injected at three levels:

1. **Main agent** (`cli/agent.js`): Prepended to `buildSystemPrompt()` output. Cache key includes the active model ID so model switches trigger a prompt rebuild.
2. **Sub-agents** (`cli/sub-agent.js`): Prepended after model resolution, so each sub-agent gets guidance matched to its resolved model.
3. **Orchestrator workers**: Inherit briefing injection from sub-agent.js (orchestrator passes `_systemPrompt` which gets the briefing prepended).

Models without a profile entry receive no briefing (graceful fallback). Token overhead is ~50-80 tokens per call.

## Adding a New Model

1. The model must be available on your configured provider (Ollama, OpenAI, etc.)
2. Run `/benchmark` to test tool-calling quality (worker role)
3. Run `/bench-orchestrator` to test decompose/synthesize quality (orchestrator role)
4. If the model scores > 5% above the current best, `model-watcher.js` will auto-promote it
5. Models matching `/thinking|reasoning|instruct|planner|orchestrat/i` are flagged as orchestrator candidates during discovery

## Benchmark Methodology

### Worker Benchmark (`/benchmark`)

- 56 tasks across 13 categories (file-ops, search, shell, schema, multi-step, frontend, sysadmin, data, agentic, resilience, ssh, git, plus 6 phase-specific tasks)
- Scoring: tool call produced (20%), correct tool (35%), valid args (30%), schema compliance (15%)
- Results saved to `~/.nex-code/known-models.json`

### Orchestrator Benchmark (`/bench-orchestrator`)

- 6 scenarios: 4 decompose tasks + 2 synthesize tasks
- Decompose scoring: correct count (30%), no overlap (20%), JSON validity (15%), scope quality (20%), speed (15%)
- Synthesize scoring: summary quality, conflict detection, commit message, files changed
- Results saved to `~/.nex-code/orchestrator-bench.json`
