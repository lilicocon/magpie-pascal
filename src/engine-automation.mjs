// Engine 3: Clean Self-Contained Saved Automations Engine (API Key fallback)
// Used ONLY when the user authenticates solely with an API Key (no Web Cookie)
// and opts into non-Architect models. Zero third-party code slicing, zero stderr
// spam, zero safety-classifier interception, full 16-model support, clean cancel.

import { createHash, randomBytes } from "node:crypto"
import { API_V1_BASE, AUTOMATIONS_URL, PROJECT_RUNS_URL, resolveAutomationEffort } from "./models.mjs"
import {
  buildOpenAiCompletion,
  completionId,
  errorResponse,
  extractResponseReasoning,
  extractResponseText,
  extractSystemPrompt,
  finishOf,
  formatMessagesAsTranscript,
  sleep,
  usageOf,
} from "./protocol.mjs"
import {
  MAX_TOOL_CALLS,
  NO_BUILTIN_TOOLS_NOTE,
  NO_TOOLS_NOTE,
  openaiToolCalls,
  parseToolCalls,
  toolInstruction,
  toolsOf,
} from "./tools.mjs"
import { cancelPascalResponse } from "./engine-responses.mjs"

const DEFAULT_MAX_CREDITS = 300
const DEFAULT_MAX_DURATION_SEC = 600
const MAX_SLOTS = 5
const shortHash = (s) => createHash("sha256").update(String(s)).digest("hex").slice(0, 16)

function buildAutomationInstructions(body, withTools, tools) {
  const parts = []
  const sys = extractSystemPrompt(body?.messages)
  if (sys) parts.push(sys)
  parts.push(withTools ? `${NO_BUILTIN_TOOLS_NOTE}\n\n${toolInstruction(tools, body?.tool_choice)}` : NO_TOOLS_NOTE)
  parts.push("Process the conversation inside the incoming trigger event payload and respond directly.")
  return parts.join("\n\n")
}

export async function cancelPascalRun(fetchImpl, apiKey, workspaceId, runId, responseId = null, projectId = null) {
  if (!runId && !responseId) return
  let resolvedRespId = responseId
  if (runId && workspaceId) {
    try {
      const cRes = await fetchImpl(AUTOMATIONS_URL, {
        method: "POST",
        headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({ workspaceId, command: { action: "cancel", id: runId } }),
        signal: AbortSignal.timeout(5000),
      })
      await cRes.body?.cancel?.().catch(() => {})
    } catch {
      // best-effort cancel
    }
    if (!resolvedRespId) {
      try {
        const poll = await fetchImpl(`${PROJECT_RUNS_URL}/${encodeURIComponent(runId)}`, {
          headers: { authorization: `Bearer ${apiKey}` },
          signal: AbortSignal.timeout(5000),
        })
        if (poll.ok) {
          const data = await poll.json().catch(() => null)
          resolvedRespId = data?.run?.responseId || data?.responseId || null
        } else {
          await poll.body?.cancel?.().catch(() => {})
        }
      } catch {
        // ignore
      }
    }
  }
  if (resolvedRespId) {
    await cancelPascalResponse(fetchImpl, apiKey, projectId, resolvedRespId)
  }
}

export function createAutomationEngine({
  fetchImpl = globalThis.fetch,
  pollIntervalMs = 700,
  heartbeatMs = 3000,
  maxSlots = MAX_SLOTS,
  maxCredits = DEFAULT_MAX_CREDITS,
  maxDurationSec = DEFAULT_MAX_DURATION_SEC,
} = {}) {
  const automationCache = new Map()
  const activeSlotMap = new Map()
  const inFlightEnsure = new Map()

  async function updateSpec(apiKey, workspaceId, autoId, revision, spec, signal) {
    const res = await fetchImpl(AUTOMATIONS_URL, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({
        workspaceId,
        command: { action: "update", id: autoId, revision, specification: spec },
      }),
      signal,
    })
    const text = await res.text().catch(() => "")
    let json = null
    try {
      json = JSON.parse(text)
    } catch {}
    return { ok: res.ok, status: res.status, json, text }
  }

  async function ensureAutomationImpl({ apiKey, workspaceId, projectId, kind, modelId, effort, slot, instructions, signal }) {
    const instrHash = shortHash(instructions)
    const cacheKey = `${workspaceId}|${projectId}|${kind}|${modelId}|${effort}|${slot}`
    const autoName = slot === 1 ? `magpie-pascal:${kind}:${modelId}:${effort}` : `magpie-pascal:${kind}:${modelId}:${effort}:${slot}`

    const spec = {
      name: autoName,
      projectId,
      instructions,
      engine: { type: "model", modelId, effort },
      connectionIds: [],
      maxCredits,
      maxDailyCredits: 50000,
      maxRunsPerHour: 60,
      maxDurationSeconds: maxDurationSec,
      enabled: true,
    }

    const cached = automationCache.get(cacheKey)
    if (cached && cached.instrHash === instrHash) return cached.id

    if (cached?.id && cached.revision) {
      const upd = await updateSpec(apiKey, workspaceId, cached.id, cached.revision, spec, signal)
      if (upd.ok) {
        const rev = upd.json?.automation?.revision ?? cached.revision + 1
        automationCache.set(cacheKey, { id: cached.id, revision: rev, instrHash })
        return cached.id
      }
      if (upd.status !== 409 && upd.status !== 404) {
        const err = new Error(
          `Failed to update Pascal automation ${autoName} (HTTP ${upd.status}): ${upd.json?.message || upd.text.slice(0, 300)}`,
        )
        err.status = upd.status
        throw err
      }
    }

    const listRes = await fetchImpl(`${AUTOMATIONS_URL}?workspaceId=${encodeURIComponent(workspaceId)}`, {
      headers: { authorization: `Bearer ${apiKey}`, accept: "application/json" },
      signal,
    })
    if (listRes.ok) {
      const listData = await listRes.json().catch(() => null)
      const existing = (listData?.automations ?? []).find(
        (a) =>
          a?.specification?.name === autoName &&
          a?.specification?.projectId === projectId &&
          a?.specification?.engine?.type === "model" &&
          a?.specification?.engine?.modelId === modelId,
      )
      if (existing?.id) {
        let rev = existing.revision ?? 1
        const s = existing.specification ?? {}
        const needsUpdate =
          !s.enabled ||
          (s.maxRunsPerHour || 0) < 60 ||
          (s.maxCredits || 0) !== maxCredits ||
          (s.maxDurationSeconds || 0) !== maxDurationSec ||
          shortHash(s.instructions || "") !== instrHash ||
          (s.engine?.effort || "medium") !== effort
        if (needsUpdate) {
          const upd = await updateSpec(apiKey, workspaceId, existing.id, rev, spec, signal)
          if (!upd.ok) {
            const err = new Error(
              `Failed to update Pascal automation ${autoName} (HTTP ${upd.status}): ${upd.json?.message || upd.text.slice(0, 300)}`,
            )
            err.status = upd.status
            throw err
          }
          rev = upd.json?.automation?.revision ?? rev + 1
        }
        automationCache.set(cacheKey, { id: existing.id, revision: rev, instrHash })
        return existing.id
      }
    } else {
      await listRes.body?.cancel?.().catch(() => {})
    }

    const createRes = await fetchImpl(AUTOMATIONS_URL, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ workspaceId, command: { action: "create", specification: spec } }),
      signal,
    })
    const createText = await createRes.text().catch(() => "")
    let createJson = null
    try {
      createJson = JSON.parse(createText)
    } catch {}
    if (!createRes.ok) {
      const err = new Error(
        `Failed to create Pascal automation ${autoName} (HTTP ${createRes.status}): ${createJson?.message || createText.slice(0, 300)}`,
      )
      err.status = createRes.status
      throw err
    }
    const createdId = createJson?.automation?.id || createJson?.id
    const createdRev = createJson?.automation?.revision ?? 1
    if (!createdId) {
      const err = new Error(`Pascal created automation ${autoName} without an id`)
      err.status = 502
      throw err
    }
    automationCache.set(cacheKey, { id: createdId, revision: createdRev, instrHash })
    return createdId
  }

  function ensureAutomation(params) {
    const cacheKey = `${params.workspaceId}|${params.projectId}|${params.kind}|${params.modelId}|${params.effort}|${params.slot}`
    const pending = inFlightEnsure.get(cacheKey)
    if (pending) return pending
    const task = ensureAutomationImpl(params).finally(() => {
      if (inFlightEnsure.get(cacheKey) === task) inFlightEnsure.delete(cacheKey)
    })
    inFlightEnsure.set(cacheKey, task)
    return task
  }

  return async function handleAutomationRequest({ body, model, apiKey, projectId, workspaceId, signal }) {
    if (!workspaceId) {
      return errorResponse(400, "Pascal workspaceId could not be resolved for this API key; check project permissions.")
    }
    const tools = toolsOf(body)
    const withTools = tools.length > 0 && body?.tool_choice !== "none"
    const known = new Set(tools.map((t) => t.name))
    const kind = withTools ? "agent" : "chat"
    const effort = resolveAutomationEffort(body?.reasoning_effort ?? body?.reasoning?.effort, "medium")
    const instructions = buildAutomationInstructions(body, withTools, tools)
    const transcript = formatMessagesAsTranscript(body?.messages, 0)
    const eventObj = { type: "magpie.chat", transcript: transcript || "(empty)" }
    const slotKey = `${workspaceId}|${projectId}|${kind}|${model}|${effort}`

    let activeRunId = null
    let activeResponseId = null
    const triggerRun = async (reqSignal) => {
      let slot = activeSlotMap.get(slotKey) || 1
      let lastRes = null
      let lastText = ""
      let lastJson = null

      for (let attempt = 0; attempt < maxSlots; attempt++) {
        const autoId = await ensureAutomation({
          apiKey,
          workspaceId,
          projectId,
          kind,
          modelId: model,
          effort,
          slot,
          instructions,
          signal: reqSignal,
        })
        const eventId = `mp-${Date.now().toString(36)}-${randomBytes(5).toString("hex")}`
        lastRes = await fetchImpl(AUTOMATIONS_URL, {
          method: "POST",
          headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
          body: JSON.stringify({
            workspaceId,
            command: { action: "trigger", id: autoId, event: eventObj, eventId },
          }),
          signal: reqSignal,
        })
        lastText = await lastRes.text().catch(() => "")
        try {
          lastJson = JSON.parse(lastText)
        } catch {
          lastJson = null
        }

        if (lastRes.ok) {
          activeSlotMap.set(slotKey, slot)
          break
        }
        if (lastRes.status === 429 && slot < maxSlots) {
          slot += 1
          activeSlotMap.set(slotKey, slot)
          continue
        }
        break
      }

      if (!lastRes?.ok) {
        const err = new Error(
          `Pascal automation trigger HTTP ${lastRes?.status || 502}: ${lastJson?.message || lastJson?.error?.message || lastText.slice(0, 300)}`,
        )
        err.status = lastRes?.status || 502
        throw err
      }
      const runId = lastJson?.runId || lastJson?.run?.id || lastJson?.id
      const respId = lastJson?.run?.responseId || lastJson?.responseId || null
      if (!runId) {
        const err = new Error("Pascal accepted automation trigger without a runId")
        err.status = 502
        throw err
      }
      return { runId, responseId: respId }
    }

    const pollUntilDone = async (runId, initialResponseId, reqSignal, onBeat) => {
      activeRunId = runId
      activeResponseId = initialResponseId
      const deadline = Date.now() + (maxDurationSec + 30) * 1000
      let consecutiveErrors = 0
      let run = null

      while (Date.now() < deadline) {
        if (reqSignal?.aborted) throw new Error("aborted")
        let pollRes
        try {
          pollRes = await fetchImpl(`${PROJECT_RUNS_URL}/${encodeURIComponent(runId)}`, {
            method: "GET",
            headers: { authorization: `Bearer ${apiKey}`, accept: "application/json" },
            signal: reqSignal,
          })
          consecutiveErrors = 0
        } catch (e) {
          if (reqSignal?.aborted) throw new Error("aborted")
          consecutiveErrors += 1
          if (consecutiveErrors >= 6) throw e
          onBeat?.()
          await sleep(1000, reqSignal)
          continue
        }

        if (pollRes.ok) {
          const data = await pollRes.json().catch(() => null)
          run = data?.run || data
          if (run?.responseId && !activeResponseId) activeResponseId = run.responseId
          if (run?.status === "completed" || run?.status === "failed" || run?.status === "cancelled" || run?.status === "waiting") {
            break
          }
        } else if (pollRes.status === 401 || pollRes.status === 403 || pollRes.status === 404) {
          const errText = await pollRes.text().catch(() => "")
          const err = new Error(`Pascal run poll failed (HTTP ${pollRes.status}): ${errText.slice(0, 300)}`)
          err.status = pollRes.status
          throw err
        } else {
          await pollRes.body?.cancel?.().catch(() => {})
          consecutiveErrors += 1
          if (consecutiveErrors >= 6) {
            const err = new Error(`Pascal run poll failed repeatedly (HTTP ${pollRes.status})`)
            err.status = pollRes.status
            throw err
          }
          onBeat?.()
          await sleep(Math.min(5000, pollIntervalMs * consecutiveErrors), reqSignal)
          continue
        }

        onBeat?.()
        await sleep(pollIntervalMs, reqSignal)
      }

      if (!run || (run.status !== "completed" && run.status !== "waiting")) {
        const err = new Error(`Pascal automation run ended with status "${run?.status || "timeout"}": ${run?.error || "no details"}`)
        err.status = 502
        throw err
      }

      const responseId = run?.responseId || activeResponseId
      activeRunId = null
      activeResponseId = null

      let resultObj = run.result
      let outputText = extractResponseText(resultObj)
      if (!outputText && responseId) {
        try {
          const r = await fetchImpl(`${API_V1_BASE}/responses/${encodeURIComponent(responseId)}`, {
            headers: { authorization: `Bearer ${apiKey}` },
            signal: reqSignal,
          })
          if (r.ok) {
            resultObj = await r.json().catch(() => resultObj)
            outputText = extractResponseText(resultObj)
          } else {
            await r.body?.cancel?.().catch(() => {})
          }
        } catch {
          // keep run.result
        }
      }

      return {
        text: outputText || "",
        reasoning: extractResponseReasoning(resultObj),
        usage: usageOf(resultObj?.usage || run?.usage),
        finishReason: resultObj?.status === "incomplete" ? "length" : "stop",
      }
    }

    // Trigger synchronously before responding so immediate 401/403/429 errors return proper HTTP codes.
    let started
    try {
      started = await triggerRun(signal)
    } catch (e) {
      if (e?.message === "aborted" || signal?.aborted || e?.name === "AbortError") {
        return errorResponse(499, "Request cancelled by client.")
      }
      const status = Number.isInteger(e?.status) ? e.status : 502
      const extra = status === 401 || status === 403 ? { type: "authentication_error", code: "invalid_api_key" } : {}
      return errorResponse(status, e?.message || "Pascal automation failed", extra)
    }

    const cancelActiveRun = () => {
      if (activeRunId || activeResponseId) {
        const rid = activeRunId
        const respId = activeResponseId
        activeRunId = null
        activeResponseId = null
        void cancelPascalRun(fetchImpl, apiKey, workspaceId, rid, respId, projectId)
      }
    }

    if (body?.stream !== true) {
      const onAbort = () => cancelActiveRun()
      signal?.addEventListener("abort", onAbort, { once: true })
      if (signal?.aborted) {
        activeRunId = started.runId
        activeResponseId = started.responseId
        cancelActiveRun()
        return errorResponse(499, "Request cancelled by client.")
      }
      try {
        const resObj = await pollUntilDone(started.runId, started.responseId, signal)
        const completion = buildOpenAiCompletion({
          text: resObj.text,
          reasoning: resObj.reasoning,
          model,
          finishReason: resObj.finishReason,
          usage: resObj.usage,
          withTools,
          known,
          defused: false,
        })
        return new Response(JSON.stringify(completion), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      } catch (e) {
        cancelActiveRun()
        if (e?.message === "aborted" || signal?.aborted || e?.name === "AbortError") {
          return errorResponse(499, "Request cancelled by client.")
        }
        return errorResponse(Number.isInteger(e?.status) ? e.status : 502, e?.message || "Pascal automation error")
      } finally {
        signal?.removeEventListener("abort", onAbort)
      }
    }

    // Streaming mode: emit keep-alive heartbeats while polling, then emit full OpenAI SSE chunks.
    const encoder = new TextEncoder()
    const id = completionId()
    const created = Math.floor(Date.now() / 1000)
    const localController = new AbortController()
    let closed = false
    let beat

    const abortRun = () => {
      localController.abort()
      cancelActiveRun()
    }

    const onParentAbort = () => abortRun()
    signal?.addEventListener("abort", onParentAbort, { once: true })
    if (signal?.aborted) {
      activeRunId = started.runId
      activeResponseId = started.responseId
      abortRun()
    }

    const pollSignal = signal ? AbortSignal.any([signal, localController.signal]) : localController.signal

    const stream = new ReadableStream({
      start(controller) {
        const raw = (s) => {
          if (!closed) controller.enqueue(encoder.encode(s))
        }
        const send = (delta, finishReason = null, usage) =>
          raw(
            `data: ${JSON.stringify({
              id,
              object: "chat.completion.chunk",
              created,
              model,
              choices: [{ index: 0, delta, finish_reason: finishReason }],
              ...(usage ? { usage } : {}),
            })}\n\n`,
          )

        const stop = () => {
          closed = true
          clearInterval(beat)
          signal?.removeEventListener("abort", onParentAbort)
        }

        send({ role: "assistant" })
        beat = setInterval(() => raw(": keep-alive\n\n"), heartbeatMs)

        pollUntilDone(started.runId, started.responseId, pollSignal)
          .then((resObj) => {
            if (closed) return
            if (resObj.reasoning) send({ reasoning_content: resObj.reasoning })
            let content = resObj.text
            let calls = []
            if (withTools) {
              const parsed = parseToolCalls(content, known)
              calls = parsed.calls.slice(0, MAX_TOOL_CALLS)
              content = parsed.cleanText
            }
            if (content) send({ content })
            if (calls.length) {
              const formatted = openaiToolCalls(calls)
              formatted.forEach((tc, index) => {
                send({ tool_calls: [{ index, id: tc.id, type: "function", function: { name: tc.function.name, arguments: "" } }] })
                send({ tool_calls: [{ index, function: { arguments: tc.function.arguments } }] })
              })
            }
            send({}, calls.length ? "tool_calls" : finishOf(resObj.finishReason), resObj.usage)
            raw("data: [DONE]\n\n")
            stop()
            controller.close()
          })
          .catch((e) => {
            cancelActiveRun()
            if (closed) return
            raw(`data: ${JSON.stringify({ error: { message: e?.message || "Pascal automation error", type: "api_error" } })}\n\n`)
            raw("data: [DONE]\n\n")
            stop()
            controller.close()
          })
      },
      cancel() {
        closed = true
        clearInterval(beat)
        signal?.removeEventListener("abort", onParentAbort)
        abortRun()
      },
    })

    return new Response(stream, {
      status: 200,
      headers: { "content-type": "text/event-stream; charset=utf-8" },
    })
  }
}
