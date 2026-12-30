import assert from "node:assert/strict"
import test from "node:test"
import * as entry from "../index.mjs"
import { PascalPlugin, _internal } from "../index.mjs"

const { createPlugin } = _internal

function sse(events) {
  return new Response(
    events.map((e) => `data: ${typeof e === "string" ? e : JSON.stringify(e)}\n\n`).join(""),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  )
}

test("index.mjs exports PascalPlugin as the sole function for Magpie compatibility", () => {
  const exportedFunctions = Object.entries(entry).filter(([, v]) => typeof v === "function")
  assert.deepEqual(
    exportedFunctions.map(([k]) => k),
    ["PascalPlugin"],
  )
})

test("plugin registers all 20 models with variants and capabilities", async () => {
  const plugin = await PascalPlugin()
  const cfg = {}
  await plugin.config(cfg)
  const provider = cfg.provider.pascal
  assert.equal(provider.npm, "@ai-sdk/openai-compatible")
  assert.equal(Object.keys(provider.models).length, 20)
  assert.ok(provider.models["architect-pro"])
  assert.ok(provider.models["claude-opus-5-6"])
  assert.ok(provider.models["gpt-6-3-astra"])
  assert.ok(provider.models["gemini-4-neon"])
  assert.equal(provider.models["deepseek-v4-pro"].attachment, false)
  assert.equal(provider.models["claude-opus-5-6"].variants.max.reasoningEffort, "max")
})

test("Hybrid mode routes Architect to /api/v1/responses and chat models to /api/ai/scene", async () => {
  const hitUrls = []
  const fetchImpl = async (url, init) => {
    hitUrls.push(url)
    if (url.endsWith("/api/scenes")) {
      return new Response(JSON.stringify({ scenes: [{ id: "proj_h", name: "HybridProj", ownerId: "u_1" }] }), { status: 200 })
    }
    if (url.includes("/api/credits")) {
      return new Response(JSON.stringify({ total: 123.456 }), { status: 200 })
    }
    if (url.includes("/api/scenes/proj_h")) {
      return new Response(JSON.stringify({ graph: { nodes: {} } }), { status: 200 })
    }
    if (url.endsWith("/api/v1/responses")) {
      assert.equal(init.headers.authorization, "Bearer pascal_k")
      return sse([
        { type: "response.output_text.delta", delta: "From Architect API" },
        { type: "response.completed", response: { id: "resp_h1", status: "completed" } },
      ])
    }
    if (url.endsWith("/api/ai/scene")) {
      assert.match(init.headers.cookie, /tok_h/)
      return sse([{ type: "text-delta", delta: "From Web Scene" }, { type: "finish", finishReason: "stop" }, "[DONE]"])
    }
    return new Response("not found", { status: 404 })
  }

  const plugin = createPlugin({ fetchImpl, peekMs: 100 })
  assert.equal(plugin.auth.methods[0].prompts, undefined)
  const hybridAuth = await plugin.auth.methods[1].authorize({ apiKey: "pascal_k", cookie: "tok_h" })
  assert.equal(hybridAuth.type, "success")
  assert.equal(hybridAuth.metadata.authMode, "hybrid")

  const savedAuth = { type: "api", key: hybridAuth.key, metadata: hybridAuth.metadata }
  const client = await plugin.auth.loader(async () => savedAuth)

  // 1. Architect model alias -> /api/v1/responses
  const archRes = await client.fetch("https://editor.pascal.app/api/ai/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "claude-opus-5-6-architect-pro", stream: false, messages: [{ role: "user", content: "hi" }] }),
  })
  assert.equal(archRes.status, 200)
  assert.equal((await archRes.json()).choices[0].message.content, "From Architect API")

  // 2. Chat model -> /api/ai/scene (true streaming web route)
  const webRes = await client.fetch("https://editor.pascal.app/api/ai/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "claude-opus-5-6", stream: false, messages: [{ role: "user", content: "hi" }] }),
  })
  assert.equal(webRes.status, 200)
  assert.equal((await webRes.json()).choices[0].message.content, "From Web Scene")

  // 3. Usage reports rounded credits
  const usage = await plugin.auth.usage(async () => savedAuth)
  assert.equal(usage.plan, "Pascal (Hybrid)")
  assert.equal(usage.windows[0].balance, 123.46)
  assert.ok(hitUrls.some((u) => u.endsWith("/api/v1/responses")))
  assert.ok(hitUrls.some((u) => u.endsWith("/api/ai/scene")))
})

test("Fail-Fast routing: Web-only refuses Architect clearly; API-Key-only with fallback disabled refuses chat models", async () => {
  const fetchImpl = async () => new Response("should not be called", { status: 500 })
  const plugin = createPlugin({ fetchImpl })

  const webOnlyClient = await plugin.auth.loader(async () => ({
    type: "api",
    key: "cookie_only",
    metadata: { authMode: "web", projectId: "p1" },
  }))
  const archErr = await webOnlyClient.fetch("https://editor.pascal.app/api/ai/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "architect-pro", messages: [{ role: "user", content: "hi" }] }),
  })
  assert.equal(archErr.status, 400)
  assert.equal((await archErr.json()).error.code, "api_key_required")

  const apiStrictClient = await plugin.auth.loader(async () => ({
    type: "api",
    key: "api_only",
    metadata: { authMode: "apikey", projectId: "p1", workspaceId: "personal:u1", allowAutomationFallback: false },
  }))
  const chatErr = await apiStrictClient.fetch("https://editor.pascal.app/api/ai/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "gpt-6-3-astra", messages: [{ role: "user", content: "hi" }] }),
  })
  assert.equal(chatErr.status, 400)
  assert.equal((await chatErr.json()).error.code, "automation_fallback_disabled")
})

test("API Key usage degrades gracefully when credits endpoint rejects Bearer token", async () => {
  const fetchImpl = async (url) => {
    if (url.includes("/api/credits")) return new Response("unauthorized", { status: 401 })
    return new Response("not found", { status: 404 })
  }
  const plugin = createPlugin({ fetchImpl })
  const usage = await plugin.auth.usage(async () => ({
    type: "api",
    key: "api_k",
    metadata: { authMode: "apikey", projectId: "p1", projectName: "Isolated" },
  }))
  assert.equal(usage.plan, "Pascal (API Key)")
  assert.match(usage.error, /Web session cookie/i)
})
