// Model catalog, effort normalization, and engine routing definitions.

export const PROVIDER_ID = "pascal"
export const SITE = "https://editor.pascal.app"
export const API_V1_BASE = `${SITE}/api/v1`
export const SCENE_CHAT_URL = `${SITE}/api/ai/scene`
export const CREDITS_URL = `${SITE}/api/credits`
export const SCENES_URL = `${SITE}/api/scenes`
export const PROJECTS_URL = `${SITE}/api/projects`
export const AUTOMATIONS_URL = `${SITE}/api/workspace/automations`
export const PROJECT_RUNS_URL = `${SITE}/api/project-runs`
export const COOKIE_NAME = "__Secure-better-auth.session_token"

// Exposed reasoning effort variants for Magpie / OpenCode clients.
export const REASONING_LEVELS = ["none", "low", "medium", "high", "xhigh", "max"]
export const WEB_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max", "off"])
export const WEB_EFFORT_ALIASES = { none: "off", minimal: "low" }

export const AUTOMATION_EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh"])
export const AUTOMATION_EFFORT_ALIASES = { off: "none", max: "xhigh" }

// Official Pascal Architect models served by POST /api/v1/responses (API Key).
export const ARCHITECT_MODELS = {
  "architect-pro": { name: "Architect Pro", context: 1000000, output: 128000, reasoning: true, image: false, route: "responses" },
  "architect-high": { name: "Architect High", context: 1000000, output: 128000, reasoning: true, image: false, route: "responses" },
  "architect-medium": { name: "Architect Medium", context: 1000000, output: 128000, reasoning: true, image: false, route: "responses" },
  "architect-low": { name: "Architect Low", context: 1000000, output: 128000, reasoning: true, image: false, route: "responses" },
}

// Compatibility aliases from pascal2cc / Claude Code naming conventions.
export const MODEL_ALIASES = {
  architect: "architect-medium",
  "pascal-architect": "architect-medium",
  "pascal-architect-low": "architect-low",
  "pascal-architect-medium": "architect-medium",
  "pascal-architect-high": "architect-high",
  "pascal-architect-pro": "architect-pro",
  "claude-opus-5-6-architect-low": "architect-low",
  "claude-opus-5-6-architect-medium": "architect-medium",
  "claude-opus-5-6-architect-high": "architect-high",
  "claude-opus-5-6-architect-pro": "architect-pro",
}

// Pascal Editor "Other models" served via Web Scene API (true streaming) or
// optionally via API Key Saved Automations fallback.
export const CHAT_MODELS = {
  "gpt-6-3-astra": { name: "GPT-6.3 Astra", context: 1050000, reasoning: true },
  "gpt-6-2-astra": { name: "GPT-6.2 Astra", context: 1050000, reasoning: true },
  "gpt-6-2-sol": { name: "GPT-6.2 Sol", context: 1050000, reasoning: true },
  "gpt-6-1-terra": { name: "GPT-6.1 Terra", context: 1050000, reasoning: true },
  "claude-opus-5-6": { name: "Claude Opus 5.6", context: 1000000, reasoning: true },
  "claude-sonnet-5-6": { name: "Claude Sonnet 5.6", context: 1000000, reasoning: true },
  "claude-fable-5-2": { name: "Claude Fable 5.2", context: 1000000, reasoning: true },
  "gemini-4-neon": { name: "Gemini 4 Neon", context: 1048576, reasoning: true },
  "gemini-4-carbon": { name: "Gemini 4 Carbon", context: 1048576, reasoning: true },
  "gemini-helium": { name: "Gemini Helium", context: 1048576, reasoning: true },
  "deepseek-v4-pro": { name: "DeepSeek V4 Pro", context: 1048576, reasoning: false, image: false },
  "deepseek-v4-1-flash": { name: "DeepSeek V4.1 Flash", context: 1048576, reasoning: false, image: false },
  "glm-5-4": { name: "GLM 5.4", context: 1048576, reasoning: true },
  "kimi-k3-1-pro": { name: "Kimi K3.1 Pro", context: 1048576, reasoning: true, image: false },
  "grok-4-7": { name: "Grok 4.7", context: 500000, reasoning: true },
  "amazon-ergo-1-0": { name: "Amazon Ergo 1.0", context: 1000000, reasoning: true, image: false },
}

export const ALL_MODELS = {
  ...ARCHITECT_MODELS,
  ...CHAT_MODELS,
}

export function normalizeModelId(raw) {
  const clean = String(raw ?? "")
    .trim()
    .replace(/\[1m\]$/i, "")
    .trim()
  const lower = clean.toLowerCase()
  return MODEL_ALIASES[lower] ?? clean
}

export function isArchitectModel(modelId) {
  return Object.hasOwn(ARCHITECT_MODELS, normalizeModelId(modelId))
}

export function resolveWebEffort(raw) {
  const value = String(raw ?? "").trim().toLowerCase()
  const mapped = WEB_EFFORT_ALIASES[value] ?? value
  return WEB_EFFORTS.has(mapped) ? mapped : undefined
}

export function resolveAutomationEffort(raw, fallback = "medium") {
  const value = String(raw ?? "").trim().toLowerCase()
  const mapped = AUTOMATION_EFFORT_ALIASES[value] ?? value
  return AUTOMATION_EFFORTS.has(mapped) ? mapped : fallback
}

export function modelRow(id, spec) {
  const reasoning = spec?.reasoning !== false
  const image = spec?.image !== false
  return {
    id,
    name: spec?.name ?? id,
    limit: { context: spec?.context ?? 0, output: spec?.output ?? 0 },
    reasoning,
    variants: reasoning ? Object.fromEntries(REASONING_LEVELS.map((level) => [level, { reasoningEffort: level }])) : {},
    tool_call: true,
    attachment: image,
    modalities: { input: image ? ["text", "image"] : ["text"], output: ["text"] },
    capabilities: {
      reasoning,
      toolcall: true,
      attachment: image,
      input: { text: true, image },
      output: { text: true },
    },
  }
}

export function modelRows() {
  return Object.fromEntries(Object.entries(ALL_MODELS).map(([id, spec]) => [id, modelRow(id, spec)]))
}
