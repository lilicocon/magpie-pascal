// Engine 2: Official Pascal Responses API (POST /api/v1/responses, API Key)
// Serves architect-pro / architect-high / architect-medium / architect-low with
// true SSE streaming, previous_response_id delta threading, 409 busy retry,
// prompt-level tool calling, and automatic upstream cancellation on disconnect.

import { createHash } from "node:crypto"
import { API_V1_BASE } from "./models.mjs"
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
  sseEvents,
  textOf,
  usageOf,
} from "./protocol.mjs"
import {
  MAX_TOOL_CALLS,
  NO_BUILTIN_TOOLS_NOTE,
  NO_TOOLS_NOTE,
  isObject,
  openaiToolCalls,
  toolInstruction,
  toolStream,
  toolsOf,
} from "./tools.mjs"

const DEFAULT_MAX_CREDITS = 300
const MAX_THREAD_CACHE = 200

const shortHash = (s) => createHash("sha256").update(String(s)).digest("hex").slice(0, 16)

function buildInstructions(body, withTools, tools) {
  const parts = []
  const sys = extractSystemPrompt(body?.messages)
  if (sys) parts.push(sys)
  parts.push(withTools ? `${NO_BUILTIN_TOOLS_NOTE}\n\n${toolInstruction(tools, body?.tool_choice)}` : NO_TOOLS_NOTE)
  return parts.join("\n\n")
}

export async function cancelPascalResponse(fetchImpl, apiKey, projectId, responseId) {
  if (!responseId) return false
  try {
    const res = await fetchImpl(`${API_V1_BASE}/responses/${encodeURIComponent(responseId)}/cancel`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiKey}`,
        ...(projectId ? { "x-pascal-project": projectId } : {}),
      },
      signal: AbortSignal.timeout(5000),
    })
    await res.body?.cancel?.().catch(() => {})
    return res.ok
  } catch {
    return false
  }
}

export function createResponsesEngine({
  fetchImpl = globalThis.fetch,
  heartbeatMs = 10000,
  busyRetryMs = 3000,
  maxBusyRetries = 12,
  transientRetryMs = 2000,
  pollIntervalMs = 1200,
  maxPollMs = 600_000,
  maxCredits = DEFAULT_MAX_CREDITS,
} = {}) {
  const threadCache = new Map()

  const saveThread = (key, entry) => {
    if (threadCache.size >= MAX_THREAD_CACHE) threadCache.delete(threadCache.keys().next().value)
    threadCache.set(key, entry)
  }

  return async function handleResponsesRequest({ body, model, requestedModel, apiKey, projectId, signal }) {
    const tools = toolsOf(body)
    const withTools = tools.length > 0 && body?.tool_choice !== "none"
    const known = new Set(tools.map((t) => t.name))
    const instructions = buildInstructions(body, withTools, tools)
    const chatMsgs = (Array.isArray(body?.messages) ? body.messages : []).filter(
      (m) => isObject(m) && m.role !== "system" && m.role !== "developer",
    )

    const computePrefixHash = (count) =>
      shortHash(
        chatMsgs
          .slice(0, count)
          .map((m) => `${m.role}:${shortHash(textOf(m.content))}`)
          .join("|"),
      )

    const firstFp = shortHash(chatMsgs[0] ? textOf(chatMsgs[0].content).slice(0, 600) : "empty")
    const threadKey = `${shortHash(apiKey)}|${projectId}|${model}|${firstFp}`
    const cached = threadCache.get(threadKey)

    let previousResponseId = null
    let startIdx = 0
    if (
      cached &&
      chatMsgs.length > cached.lastMsgCount &&
      chatMsgs[cached.prevUserCount]?.role === "assistant" &&
      computePrefixHash(cached.prevUserCount) === cached.prevUserHash &&
      shortHash(textOf(chatMsgs[cached.prevUserCount]?.content)) === cached.assistantHash
    ) {
      previousResponseId = cached.lastResponseId
      startIdx = cached.lastMsgCount
    }

    const metadata = { project_id: projectId }
    // architect-pro uses strict worst-case credit admission; omit pascal_max_credits unless explicitly needed.
    if (model !== "architect-pro" && maxCredits > 0) {
      metadata.pascal_max_credits = String(maxCredits)
    }

    const openUpstream = async (prevId, deltaStart, onRetryBeat) => {
      const input = formatMessagesAsTranscript(chatMsgs, deltaStart)
      const payload = {
        model,
        instructions,
        input: input || "(empty)",
        stream: true,
        metadata,
        ...(prevId ? { previous_response_id: prevId } : {}),
      }

      let transientRetries = 0
      for (let attempt = 0; attempt <= maxBusyRetries; attempt++) {
        if (signal?.aborted) throw new Error("aborted")
        const res = await fetchImpl(`${API_V1_BASE}/responses`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${apiKey}`,
            "x-pascal-project": projectId,
            "content-type": "application/json",
            accept: "text/event-stream",
          },
          body: JSON.stringify(payload),
          signal,
        })
        if (res.ok) return res

        const errText = await res.text().catch(() => "")
        let errJson = null
        try {
          errJson = JSON.parse(errText)
        } catch {}
        const code = errJson?.error?.code || ""
        const msg = errJson?.error?.message || errText.slice(0, 400) || `HTTP ${res.status}`

        if (res.status === 409 && code === "turn_in_progress" && attempt < maxBusyRetries) {
          onRetryBeat?.()
          await sleep(busyRetryMs, signal)
          continue
        }
        if ((res.status === 500 || res.status === 502 || res.status === 503) && transientRetries < 2) {
          transientRetries += 1
          onRetryBeat?.()
          await sleep(transientRetryMs, signal)
          continue
        }

        const err = new Error(`Pascal Responses API HTTP ${res.status}: ${msg}`)
        err.status = res.status
        err.pascalCode = code
        throw err
      }

      const busyErr = new Error("Pascal project stayed busy (turn_in_progress) after retries.")
      busyErr.status = 409
      busyErr.pascalCode = "turn_in_progress"
      throw busyErr
    }

    const openWithFallback = async (onRetryBeat) => {
      try {
        return await openUpstream(previousResponseId, startIdx, onRetryBeat)
      } catch (e) {
        if (previousResponseId && (e.status === 404 || e.pascalCode === "turn_not_found")) {
          threadCache.delete(threadKey)
          previousResponseId = null
          startIdx = 0
          return await openUpstream(null, 0, onRetryBeat)
        }
        throw e
      }
    }

    const pollIfStillRunning = async (responseObj, responseId, onBeat) => {
      if (!responseId || (responseObj?.status !== "in_progress" && responseObj?.status !== "queued")) {
        return responseObj
      }
      const deadline = Date.now() + maxPollMs
      while (Date.now() < deadline && !signal?.aborted) {
        onBeat?.()
        await sleep(pollIntervalMs, signal)
        try {
          const r = await fetchImpl(`${API_V1_BASE}/responses/${encodeURIComponent(responseId)}`, {
            headers: { authorization: `Bearer ${apiKey}`, "x-pascal-project": projectId },
            signal,
          })
          if (r.ok) {
            const polled = await r.json().catch(() => null)
            if (polled?.status && polled.status !== "in_progress" && polled.status !== "queued") {
              return polled
            }
          } else {
            await r.body?.cancel?.().catch(() => {})
          }
        } catch {
          // retry until deadline
        }
      }
      return responseObj
    }

    const recordThread = (respId, assistantText) => {
      if (!respId) return
      saveThread(threadKey, {
        lastResponseId: respId,
        lastMsgCount: chatMsgs.length + 1,
        prevUserCount: chatMsgs.length,
        prevUserHash: computePrefixHash(chatMsgs.length),
        assistantHash: shortHash(assistantText ?? ""),
      })
    }

    let upstream
    try {
      upstream = await openWithFallback()
    } catch (e) {
      if (e?.message === "aborted" || signal?.aborted || e?.name === "AbortError") {
        return errorResponse(499, "Request cancelled by client.")
      }
      const status = Number.isInteger(e?.status) ? e.status : 502
      const extra = status === 401 || status === 403 ? { type: "authentication_error", code: "invalid_api_key" } : {}
      return errorResponse(status, e?.message || "Pascal Responses request failed", extra)
    }

    const outModel = requestedModel || model

    // Non-streaming mode: consume upstream SSE cleanly and return JSON completion.
    if (body?.stream !== true) {
      let activeRespId = null
      const onAbort = () => {
        if (activeRespId) void cancelPascalResponse(fetchImpl, apiKey, projectId, activeRespId)
      }
      signal?.addEventListener("abort", onAbort, { once: true })

      let streamedText = ""
      let streamedReasoning = ""
      let finalResponse = null
      let failedMsg = ""
      const reader = upstream.body.getReader()
      try {
        for await (const ev of sseEvents(reader)) {
          const t = ev.type || ""
          if ((t === "response.created" || t === "response.in_progress") && ev.response?.id) {
            activeRespId = ev.response.id
          } else if (t === "response.output_text.delta" && typeof ev.delta === "string") {
            streamedText += ev.delta
          } else if ((t === "response.reasoning_summary_text.delta" || t === "response.reasoning.delta") && typeof ev.delta === "string") {
            streamedReasoning += ev.delta
          } else if (t === "response.completed" || t === "response.incomplete") {
            finalResponse = ev.response ?? finalResponse
            if (ev.response?.id) activeRespId = ev.response.id
          } else if (t === "response.failed" || t === "error") {
            failedMsg = ev.response?.error?.message || ev.error?.message || ev.message || "Pascal response failed"
          }
        }
        if (failedMsg) return errorResponse(502, `Pascal: ${failedMsg}`)
        finalResponse = await pollIfStillRunning(finalResponse, activeRespId)
        if (!finalResponse || (finalResponse.status !== "completed" && finalResponse.status !== "incomplete")) {
          const reason = finalResponse?.error?.message || "the reply broke off before it was finished"
          if (activeRespId) void cancelPascalResponse(fetchImpl, apiKey, projectId, activeRespId)
          return errorResponse(502, `Pascal: ${reason}`)
        }
        const text = extractResponseText(finalResponse) || streamedText
        const reasoning = extractResponseReasoning(finalResponse) || streamedReasoning
        const respId = finalResponse.id || activeRespId
        activeRespId = null
        recordThread(respId, text)
        const finish = finalResponse.status === "incomplete" ? "length" : "stop"
        const completion = buildOpenAiCompletion({
          text,
          reasoning,
          model: outModel,
          finishReason: finish,
          usage: usageOf(finalResponse?.usage),
          withTools,
          known,
          defused: false,
        })
        return new Response(JSON.stringify(completion), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      } catch (e) {
        if (activeRespId) void cancelPascalResponse(fetchImpl, apiKey, projectId, activeRespId)
        if (signal?.aborted || e?.name === "AbortError" || e?.message === "aborted") {
          return errorResponse(499, "Request cancelled by client.")
        }
        return errorResponse(502, `Pascal: ${e?.message || "stream error"}`)
      } finally {
        signal?.removeEventListener("abort", onAbort)
      }
    }

    // Streaming mode: true live SSE forwarding + streaming toolStream parser.
    const reader = upstream.body.getReader()
    const encoder = new TextEncoder()
    const id = completionId()
    const created = Math.floor(Date.now() / 1000)
    let closed = false
    let activeRespId = null
    let beat

    const stop = () => {
      closed = true
      clearInterval(beat)
    }

    const cancelUpstream = () => {
      if (activeRespId) {
        const rid = activeRespId
        activeRespId = null
        void cancelPascalResponse(fetchImpl, apiKey, projectId, rid)
      }
      reader.cancel().catch(() => {})
    }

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
              model: outModel,
              choices: [{ index: 0, delta, finish_reason: finishReason }],
              ...(usage ? { usage } : {}),
            })}\n\n`,
          )

        let emittedText = false
        let emittedReasoning = false
        let accumulatedText = ""
        let runaway = false
        let callCount = 0

        const say = (text) => {
          if (!text || runaway) return
          emittedText = true
          send({ content: text })
        }
        const call = (c) => {
          if (callCount >= MAX_TOOL_CALLS) runaway = true
          if (runaway) return
          const [tc] = openaiToolCalls([c])
          const index = callCount++
          send({ tool_calls: [{ index, id: tc.id, type: "function", function: { name: tc.function.name, arguments: "" } }] })
          send({ tool_calls: [{ index, function: { arguments: tc.function.arguments } }] })
        }
        const splitter = withTools ? toolStream(say, call, known) : null

        const onAbort = () => {
          cancelUpstream()
        }
        signal?.addEventListener("abort", onAbort, { once: true })
        if (signal?.aborted) cancelUpstream()

        const pump = async () => {
          let finalResponse = null
          let error = null
          try {
            for await (const ev of sseEvents(reader)) {
              if (closed || runaway) break
              const t = ev.type || ""
              if ((t === "response.created" || t === "response.in_progress") && ev.response?.id) {
                activeRespId = ev.response.id
              } else if ((t === "response.reasoning_summary_text.delta" || t === "response.reasoning.delta") && typeof ev.delta === "string" && ev.delta) {
                emittedReasoning = true
                send({ reasoning_content: ev.delta })
              } else if (t === "response.output_text.delta" && typeof ev.delta === "string" && ev.delta) {
                accumulatedText += ev.delta
                if (splitter) splitter.push(ev.delta)
                else say(ev.delta)
              } else if (t === "response.completed" || t === "response.incomplete") {
                finalResponse = ev.response ?? finalResponse
                if (ev.response?.id) activeRespId = ev.response.id
              } else if (t === "response.failed" || t === "error") {
                error = ev.response?.error?.message || ev.error?.message || ev.message || "response failed"
              }
            }
            if (!error && !closed && !runaway) {
              finalResponse = await pollIfStillRunning(finalResponse, activeRespId, () => raw(": keep-alive\n\n"))
              if (finalResponse?.status === "failed") {
                error = finalResponse.error?.message || "response failed"
              }
            }
          } catch (e) {
            error = e?.message || "stream error"
          } finally {
            signal?.removeEventListener("abort", onAbort)
          }

          if (closed) return
          if (runaway) {
            error = null
            cancelUpstream()
          }
          const completed =
            runaway ||
            (finalResponse && (finalResponse.status === "completed" || finalResponse.status === "incomplete"))
          if (!error && !completed) {
            error = "the reply broke off before it was finished"
            cancelUpstream()
          }

          if (!error && finalResponse && !runaway) {
            if (!emittedReasoning) {
              const r = extractResponseReasoning(finalResponse)
              if (r) send({ reasoning_content: r })
            }
            const finalTxt = extractResponseText(finalResponse)
            if (!emittedText && !callCount && finalTxt) {
              accumulatedText = finalTxt
              if (splitter) splitter.push(finalTxt)
              else say(finalTxt)
            }
            recordThread(finalResponse.id || activeRespId, finalTxt || accumulatedText)
          }
          activeRespId = null

          splitter?.finish()
          if (error) {
            raw(`data: ${JSON.stringify({ error: { message: `Pascal: ${error}`, type: "api_error" } })}\n\n`)
          } else {
            const finish = finalResponse?.status === "incomplete" ? "length" : "stop"
            send({}, callCount ? "tool_calls" : finishOf(finish), usageOf(finalResponse?.usage))
          }
          raw("data: [DONE]\n\n")
          stop()
          controller.close()
        }

        send({ role: "assistant" })
        beat = setInterval(() => raw(": keep-alive\n\n"), heartbeatMs)
        pump().catch((e) => {
          if (closed) return
          stop()
          controller.error(e)
        })
      },
      cancel() {
        stop()
        cancelUpstream()
      },
    })

    return new Response(stream, {
      status: 200,
      headers: { "content-type": "text/event-stream; charset=utf-8" },
    })
  }
}
