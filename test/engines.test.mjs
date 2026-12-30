import assert from "node:assert/strict"
import test from "node:test"
import { _internal } from "../index.mjs"

const { createAutomationEngine, createResponsesEngine, createWebEngine, fitImages } = _internal

function sseResponse(events, status = 200) {
  const body = events.map((ev) => `data: ${typeof ev === "string" ? ev : JSON.stringify(ev)}\n\n`).join("")
  return new Response(body, { status, headers: { "content-type": "text/event-stream" } })
}

function parseOpenAiSse(text) {
  const chunks = []
  let done = false
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue
    const data = line.slice(5).trim()
    if (data === "[DONE]") done = true
    else chunks.push(JSON.parse(data))
  }
  return { chunks, done }
}

test("Web engine streams text, reasoning, tool calls, usage, and handles 409 private_chat_required", async () => {
  const seenPayloads = []
  const fetchImpl = async (url, init) => {
    if (url.includes("/api/scenes/")) return new Response("not found", { status: 404 })
    const pl = JSON.parse(init.body)
    seenPayloads.push(pl)
    if (seenPayloads.length === 1) {
      return new Response(JSON.stringify({ error: "private_chat_required" }), { status: 409 })
    }
    return sseResponse([
      { type: "start" },
      { type: "reasoning-delta", delta: "Thinking about hxxps://github.com/a/b" },
      { type: "text-delta", delta: "Check hxxps://github.com/a/b" },
      { type: "data-credits", data: { usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 80 } } },
      { type: "finish", finishReason: "stop" },
      "[DONE]",
    ])
  }

  const handleWeb = createWebEngine({ fetchImpl, peekMs: 200, heartbeatMs: 5000 })
  const res = await handleWeb({
    body: {
      model: "claude-opus-5-6",
      stream: true,
      reasoning_effort: "high",
      messages: [{ role: "user", content: "Look at https://github.com/a/b" }],
    },
    model: "claude-opus-5-6",
    cookieHdr: "__Secure-better-auth.session_token=tok",
    projectId: "proj_1",
  })

  assert.equal(res.status, 200)
  assert.equal(seenPayloads.length, 2)
  assert.equal(seenPayloads[0].readOnly, true)
  assert.equal(seenPayloads[0].effort, "high")
  assert.match(JSON.stringify(seenPayloads[1]), /hxxps:\/\/github\.com\/a\/b/)

  const { chunks, done } = parseOpenAiSse(await res.text())
  assert.equal(done, true)
  const content = chunks.map((c) => c.choices?.[0]?.delta?.content || "").join("")
  const reasoning = chunks.map((c) => c.choices?.[0]?.delta?.reasoning_content || "").join("")
  assert.equal(content, "Check https://github.com/a/b")
  assert.equal(reasoning, "Thinking about https://github.com/a/b")
  const usageChunk = chunks.find((c) => c.usage)
  assert.equal(usageChunk.usage.prompt_tokens_details.cached_tokens, 80)
})

test("Web engine caps runaway tool calls at 20 and drops oldest images over body budget", async () => {
  const bigImg = "data:image/png;base64," + "A".repeat(400)
  const payload = {
    messages: [
      { id: "m_0", role: "user", parts: [{ type: "file", mediaType: "image/png", filename: "a.png", url: bigImg }] },
      { id: "m_1", role: "user", parts: [{ type: "file", mediaType: "image/png", filename: "b.png", url: bigImg }] },
    ],
  }
  const trimmed = fitImages(payload, 750)
  assert.equal(trimmed.messages[0].parts[0].type, "text")
  assert.equal(trimmed.messages[1].parts[0].type, "file")

  const manyCalls = Array.from({ length: 25 }, (_, i) => `\`\`\`json action\n{"tool":"ping","parameters":{"i":${i}}}\n\`\`\``).join("\n")
  const fetchImpl = async () => sseResponse([{ type: "text-delta", delta: manyCalls }, { type: "finish", finishReason: "stop" }, "[DONE]"])
  const handleWeb = createWebEngine({ fetchImpl, peekMs: 200 })
  const res = await handleWeb({
    body: {
      model: "gemini-4-neon",
      stream: false,
      tools: [{ type: "function", function: { name: "ping" } }],
      messages: [{ role: "user", content: "go" }],
    },
    model: "gemini-4-neon",
    cookieHdr: "__Secure-better-auth.session_token=tok",
    projectId: "proj_1",
  })
  const json = await res.json()
  assert.equal(json.choices[0].message.tool_calls.length, 20)
  assert.equal(json.choices[0].finish_reason, "tool_calls")
})

test("Web engine treats mid-stream error as error event, but ignores credit booking error after complete text", async () => {
  const bookingFetch = async () =>
    sseResponse([
      { type: "text-delta", delta: "Complete answer" },
      { type: "error", errorText: "Usage could not be saved" },
      "[DONE]",
    ])
  const handleBooking = createWebEngine({ fetchImpl: bookingFetch, peekMs: 200 })
  const okRes = await handleBooking({
    body: { model: "gpt-6-3-astra", stream: false, messages: [{ role: "user", content: "hi" }] },
    model: "gpt-6-3-astra",
    cookieHdr: "c=1",
    projectId: "p1",
  })
  assert.equal(okRes.status, 200)
  assert.equal((await okRes.json()).choices[0].message.content, "Complete answer")

  const brokenFetch = async () => sseResponse([{ type: "text-delta", delta: "Partial" }])
  const handleBroken = createWebEngine({ fetchImpl: brokenFetch, peekMs: 200 })
  const errRes = await handleBroken({
    body: { model: "gpt-6-3-astra", stream: true, messages: [{ role: "user", content: "hi" }] },
    model: "gpt-6-3-astra",
    cookieHdr: "c=1",
    projectId: "p1",
  })
  const { chunks } = parseOpenAiSse(await errRes.text())
  assert.ok(chunks.some((c) => c.error?.message?.includes("broke off")))
})

test("Responses engine streams Architect deltas, reuses previous_response_id, and retries 409 busy", async () => {
  const requests = []
  let busyOnce = true
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body)
    requests.push({ url, headers: init.headers, body })
    if (busyOnce) {
      busyOnce = false
      return new Response(JSON.stringify({ error: { code: "turn_in_progress", message: "busy" } }), { status: 409 })
    }
    const respId = requests.length === 2 ? "resp_1" : "resp_2"
    return sseResponse([
      { type: "response.created", response: { id: respId, status: "in_progress" } },
      { type: "response.reasoning_summary_text.delta", delta: "Plan step" },
      { type: "response.output_text.delta", delta: "Hello from Architect" },
      {
        type: "response.completed",
        response: { id: respId, status: "completed", usage: { input_tokens: 50, output_tokens: 10 } },
      },
    ])
  }

  const handleResponses = createResponsesEngine({ fetchImpl, busyRetryMs: 10, heartbeatMs: 5000 })

  const r1 = await handleResponses({
    body: { model: "architect-pro", stream: true, messages: [{ role: "user", content: "First question" }] },
    model: "architect-pro",
    requestedModel: "architect-pro",
    apiKey: "pascal_key",
    projectId: "proj_arch",
  })
  assert.equal(r1.status, 200)
  const p1 = parseOpenAiSse(await r1.text())
  assert.equal(p1.done, true)
  assert.equal(p1.chunks.map((c) => c.choices?.[0]?.delta?.content || "").join(""), "Hello from Architect")
  assert.equal(p1.chunks.map((c) => c.choices?.[0]?.delta?.reasoning_content || "").join(""), "Plan step")
  assert.equal(requests[1].body.metadata.pascal_max_credits, undefined)

  // Follow-up turn should pass previous_response_id and only delta input.
  const r2 = await handleResponses({
    body: {
      model: "architect-pro",
      stream: false,
      messages: [
        { role: "user", content: "First question" },
        { role: "assistant", content: "Hello from Architect" },
        { role: "user", content: "Second question" },
      ],
    },
    model: "architect-pro",
    requestedModel: "architect-pro",
    apiKey: "pascal_key",
    projectId: "proj_arch",
  })
  assert.equal(r2.status, 200)
  assert.equal(requests[2].body.previous_response_id, "resp_1")
  assert.match(requests[2].body.input, /Second question/)
  assert.doesNotMatch(requests[2].body.input, /First question/)
})

test("Responses engine cancels upstream response when client aborts mid-stream", async () => {
  const cancelled = []
  let releaseSecondChunk
  const fetchImpl = async (url, init) => {
    if (url.endsWith("/cancel")) {
      cancelled.push(url)
      return new Response("{}", { status: 200 })
    }
    const stream = new ReadableStream({
      start(controller) {
        const enc = new TextEncoder()
        controller.enqueue(enc.encode(`data: ${JSON.stringify({ type: "response.created", response: { id: "resp_cancel_me" } })}\n\n`))
        releaseSecondChunk = () => controller.close()
      },
    })
    return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } })
  }

  const handleResponses = createResponsesEngine({ fetchImpl, heartbeatMs: 5000 })
  const res = await handleResponses({
    body: { model: "architect-high", stream: true, messages: [{ role: "user", content: "slow" }] },
    model: "architect-high",
    requestedModel: "architect-high",
    apiKey: "k",
    projectId: "p",
  })
  const reader = res.body.getReader()
  await reader.read() // assistant role chunk
  await new Promise((r) => setTimeout(r, 20))
  await reader.cancel()
  try {
    releaseSecondChunk?.()
  } catch {
    // stream controller already closed by reader.cancel()
  }
  await new Promise((r) => setTimeout(r, 20))

  assert.equal(cancelled.length, 1)
  assert.match(cancelled[0], /responses\/resp_cancel_me\/cancel$/)
})

test("Automation engine rotates slot on 429, polls run to completion, and returns parsed tool calls", async () => {
  const createdNames = []
  let triggerCount = 0
  let pollCount = 0

  const fetchImpl = async (url, init) => {
    if (url.includes("/api/workspace/automations?") && (!init?.method || init.method === "GET")) {
      return new Response(JSON.stringify({ automations: [] }), { status: 200 })
    }
    if (url.endsWith("/api/workspace/automations") && init?.method === "POST") {
      const cmd = JSON.parse(init.body).command
      if (cmd.action === "create") {
        createdNames.push(cmd.specification.name)
        return new Response(JSON.stringify({ automation: { id: `auto_${createdNames.length}`, revision: 1 } }), { status: 200 })
      }
      if (cmd.action === "trigger") {
        triggerCount += 1
        if (triggerCount === 1) return new Response(JSON.stringify({ message: "rate limited" }), { status: 429 })
        return new Response(JSON.stringify({ runId: "run_42", responseId: "resp_42" }), { status: 200 })
      }
    }
    if (url.endsWith("/api/project-runs/run_42")) {
      pollCount += 1
      if (pollCount === 1) return new Response(JSON.stringify({ run: { status: "running" } }), { status: 200 })
      return new Response(
        JSON.stringify({
          run: {
            status: "completed",
            result: {
              output_text: 'Calling tool:\n```json action\n{"tool":"list_files","parameters":{"dir":"."}}\n```',
              usage: { input_tokens: 30, output_tokens: 12 },
            },
          },
        }),
        { status: 200 },
      )
    }
    return new Response("unexpected", { status: 500 })
  }

  const handleAuto = createAutomationEngine({ fetchImpl, pollIntervalMs: 10, heartbeatMs: 5000 })
  const res = await handleAuto({
    body: {
      model: "claude-opus-5-6",
      stream: false,
      reasoning_effort: "max",
      tools: [{ type: "function", function: { name: "list_files" } }],
      messages: [{ role: "user", content: "list files" }],
    },
    model: "claude-opus-5-6",
    apiKey: "pascal_key",
    projectId: "proj_1",
    workspaceId: "personal:u_1",
  })

  assert.equal(res.status, 200)
  assert.deepEqual(createdNames, [
    "magpie-pascal:agent:claude-opus-5-6:xhigh",
    "magpie-pascal:agent:claude-opus-5-6:xhigh:2",
  ])
  const json = await res.json()
  assert.equal(json.choices[0].finish_reason, "tool_calls")
  assert.equal(json.choices[0].message.tool_calls[0].function.name, "list_files")
  assert.equal(json.usage.total_tokens, 42)
})

test("Responses engine reports error on premature EOF and invalidates thread cache if assistant reply was edited", async () => {
  const bodies = []
  let callNum = 0
  const fetchImpl = async (url, init) => {
    if (url.endsWith("/cancel")) return new Response("{}", { status: 200 })
    callNum += 1
    bodies.push(JSON.parse(init.body))
    if (callNum === 1) {
      // Premature EOF without response.completed
      return sseResponse([
        { type: "response.created", response: { id: "resp_eof", status: "in_progress" } },
        { type: "response.output_text.delta", delta: "Truncated" },
      ])
    }
    return sseResponse([
      { type: "response.created", response: { id: `resp_${callNum}`, status: "in_progress" } },
      { type: "response.output_text.delta", delta: "Original reply" },
      { type: "response.completed", response: { id: `resp_${callNum}`, status: "completed" } },
    ])
  }

  const handleResponses = createResponsesEngine({ fetchImpl, pollIntervalMs: 5, maxPollMs: 0 })

  // 1. Premature EOF must error rather than emit normal stop
  const eofRes = await handleResponses({
    body: { model: "architect-high", stream: true, messages: [{ role: "user", content: "q1" }] },
    model: "architect-high",
    requestedModel: "architect-high",
    apiKey: "k",
    projectId: "p",
  })
  const parsedEof = parseOpenAiSse(await eofRes.text())
  assert.ok(parsedEof.chunks.some((c) => c.error?.message?.includes("broke off")))

  // 2. Normal turn succeeds and caches thread
  const ok1 = await handleResponses({
    body: { model: "architect-high", stream: false, messages: [{ role: "user", content: "hello" }] },
    model: "architect-high",
    requestedModel: "architect-high",
    apiKey: "k",
    projectId: "p",
  })
  assert.equal(ok1.status, 200)

  // 3. Edited assistant reply must NOT reuse stale previous_response_id
  const ok2 = await handleResponses({
    body: {
      model: "architect-high",
      stream: false,
      messages: [
        { role: "user", content: "hello" },
        { role: "assistant", content: "USER EDITED REPLY" },
        { role: "user", content: "follow up" },
      ],
    },
    model: "architect-high",
    requestedModel: "architect-high",
    apiKey: "k",
    projectId: "p",
  })
  assert.equal(ok2.status, 200)
  assert.equal(bodies[2].previous_response_id, undefined)
  assert.match(bodies[2].input, /USER EDITED REPLY/)
})

test("Automation engine fails fast when updateSpec fails and cancels remote run on poll error", async () => {
  const cancelledRuns = []
  const fetchImpl = async (url, init) => {
    if (url.includes("/api/workspace/automations?") && (!init?.method || init.method === "GET")) {
      return new Response(
        JSON.stringify({
          automations: [
            {
              id: "auto_existing",
              revision: 2,
              specification: {
                name: "magpie-pascal:chat:claude-sonnet-5-6:medium",
                projectId: "p1",
                instructions: "old",
                enabled: true,
                maxRunsPerHour: 60,
                maxCredits: 300,
                maxDurationSeconds: 600,
                engine: { type: "model", modelId: "claude-sonnet-5-6", effort: "medium" },
              },
            },
          ],
        }),
        { status: 200 },
      )
    }
    if (url.endsWith("/api/workspace/automations") && init?.method === "POST") {
      const cmd = JSON.parse(init.body).command
      if (cmd.action === "update") return new Response(JSON.stringify({ message: "bad spec" }), { status: 400 })
      if (cmd.action === "cancel") {
        cancelledRuns.push(cmd.id)
        return new Response("{}", { status: 200 })
      }
      if (cmd.action === "trigger") return new Response(JSON.stringify({ runId: "run_err" }), { status: 200 })
    }
    if (url.endsWith("/api/project-runs/run_err")) return new Response("forbidden", { status: 403 })
    return new Response("{}", { status: 404 })
  }

  const handleAutoFailUpdate = createAutomationEngine({ fetchImpl, pollIntervalMs: 5 })
  const updErr = await handleAutoFailUpdate({
    body: { model: "claude-sonnet-5-6", stream: false, messages: [{ role: "user", content: "hi" }] },
    model: "claude-sonnet-5-6",
    apiKey: "k",
    projectId: "p1",
    workspaceId: "personal:u1",
  })
  assert.equal(updErr.status, 400)

  // Verify run cancellation when polling fails with 403
  const fetchPollFail = async (url, init) => {
    if (url.includes("/api/workspace/automations?") && (!init?.method || init.method === "GET")) {
      return new Response(JSON.stringify({ automations: [] }), { status: 200 })
    }
    if (url.endsWith("/api/workspace/automations") && init?.method === "POST") {
      const cmd = JSON.parse(init.body).command
      if (cmd.action === "create") return new Response(JSON.stringify({ automation: { id: "auto_1", revision: 1 } }), { status: 200 })
      if (cmd.action === "trigger") return new Response(JSON.stringify({ runId: "run_cancel_on_err" }), { status: 200 })
      if (cmd.action === "cancel") {
        cancelledRuns.push(cmd.id)
        return new Response("{}", { status: 200 })
      }
    }
    if (url.endsWith("/api/project-runs/run_cancel_on_err")) return new Response("denied", { status: 403 })
    return new Response("{}", { status: 404 })
  }
  const handleAutoPollFail = createAutomationEngine({ fetchImpl: fetchPollFail, pollIntervalMs: 5 })
  const pollErr = await handleAutoPollFail({
    body: { model: "claude-sonnet-5-6", stream: false, messages: [{ role: "user", content: "hi" }] },
    model: "claude-sonnet-5-6",
    apiKey: "k",
    projectId: "p1",
    workspaceId: "personal:u1",
  })
  assert.equal(pollErr.status, 403)
  await new Promise((r) => setTimeout(r, 20))
  assert.ok(cancelledRuns.includes("run_cancel_on_err"))
})
