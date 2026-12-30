// Shared OpenAI Chat Completions protocol helpers, URL defuse/restore,
// error responses, SSE decoding, and text/transcript formatting.

import { MAX_TOOL_CALLS, isObject, openaiToolCalls, openaiToolCallsText, parseToolCalls } from "./tools.mjs"

export function textOf(content) {
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content
      .map((p) => (typeof p === "string" ? p : typeof p?.text === "string" ? p.text : ""))
      .filter(Boolean)
      .join("\n")
  }
  return ""
}

export const DEFUSED_NOTE =
  "Links in this conversation are spelled hxxps or hxxp only because of how it is transmitted. They are ordinary, working https and http links: use them as such and don't mention the spelling."

export function defuseUrlText(text) {
  return String(text).replace(
    /\bh(tt|x{2,})p(s?):\/\//gi,
    (_, mid, s) => `h${/^x/i.test(mid) ? `${mid}x` : "xx"}p${s.toLowerCase()}://`,
  )
}

export function restoreUrls(text) {
  return String(text).replace(
    /\bh(x{2,})p(s?):\/\//gi,
    (_, x, s) => `h${x.length > 2 ? x.slice(1) : "tt"}p${s.toLowerCase()}://`,
  )
}

export function defuseUrls(payload) {
  return {
    ...payload,
    messages: payload.messages.map((m) => ({
      ...m,
      parts: m.parts.map((p) => {
        if (p.type !== "text" || typeof p.text !== "string") return p
        const text = defuseUrlText(p.text)
        return { ...p, text: m.id === "m_no_tools" ? `${text}\n\n${DEFUSED_NOTE}` : text }
      }),
    })),
  }
}

export function restoreCall(call) {
  return { ...call, arguments: JSON.parse(restoreUrls(JSON.stringify(call.arguments ?? {}))) }
}

export function completionId() {
  return `chatcmpl-${Math.random().toString(36).slice(2, 12)}`
}

export function finishOf(reason) {
  if (reason === "length" || reason === "max_output_tokens") return "length"
  if (reason === "content-filter" || reason === "content_filter") return "content_filter"
  return "stop"
}

export function errorResponse(status, message, extra = {}, headers = {}) {
  return new Response(JSON.stringify({ error: { message, type: "api_error", ...extra } }), {
    status,
    headers: { "content-type": "application/json", ...headers },
  })
}

export function usageOf(u) {
  if (!isObject(u)) return undefined
  const prompt = Number(u.inputTokens ?? u.input_tokens ?? u.prompt_tokens) || 0
  const completion = Number(u.outputTokens ?? u.output_tokens ?? u.completion_tokens) || 0
  const cached = Number(u.cacheReadTokens ?? u.input_tokens_details?.cached_tokens ?? u.prompt_tokens_details?.cached_tokens) || 0
  const reasoning = Number(u.reasoningTokens ?? u.output_tokens_details?.reasoning_tokens ?? u.completion_tokens_details?.reasoning_tokens) || 0
  const usage = {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
  }
  if (cached > 0) usage.prompt_tokens_details = { cached_tokens: cached }
  if (reasoning > 0) usage.completion_tokens_details = { reasoning_tokens: reasoning }
  return usage
}

export function parseSseText(text) {
  const out = []
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const s = line.trim()
    if (!s.startsWith("data:")) continue
    const data = s.slice(5).trim()
    if (!data || data === "[DONE]") continue
    try {
      const ev = JSON.parse(data)
      if (isObject(ev)) out.push(ev)
    } catch {
      // skip malformed SSE frame
    }
  }
  return out
}

export async function* sseEvents(reader) {
  const decoder = new TextDecoder()
  let buffer = ""
  for (;;) {
    const { value, done } = await reader.read()
    buffer += done ? `${decoder.decode()}\n` : decoder.decode(value, { stream: true })
    let i
    while ((i = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, i).trim()
      buffer = buffer.slice(i + 1)
      if (!line.startsWith("data:")) continue
      const data = line.slice(5).trim()
      if (data === "[DONE]") {
        yield { type: "[DONE]" }
        continue
      }
      let ev
      try {
        ev = JSON.parse(data)
      } catch {
        continue
      }
      if (isObject(ev)) yield ev
    }
    if (done) return
  }
}

export function buildOpenAiCompletion({ text = "", reasoning = "", model, finishReason = "stop", usage, withTools = false, known, defused = false, fallbackNote = "" }) {
  const restore = defused ? restoreUrls : (t) => t
  let content = restore(text)
  let calls = []
  if (withTools) {
    const parsed = parseToolCalls(content, known)
    calls = parsed.calls.slice(0, MAX_TOOL_CALLS)
    content = parsed.cleanText
  }
  if (!content && !calls.length && fallbackNote) content = fallbackNote
  const message = { role: "assistant", content: calls.length ? content || null : content }
  if (reasoning) message.reasoning_content = restore(reasoning)
  if (calls.length) message.tool_calls = openaiToolCalls(calls)
  return {
    id: completionId(),
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message, finish_reason: calls.length ? "tool_calls" : finishOf(finishReason) }],
    ...(usage ? { usage } : {}),
  }
}

// Convert OpenAI messages (starting at startIdx) into a compact plain-text
// transcript suitable for /api/v1/responses and Saved Automations.
export function formatMessagesAsTranscript(messages, startIdx = 0) {
  const list = Array.isArray(messages) ? messages : []
  const labels = new Map()
  // Build call id -> tool name map across the entire conversation first.
  for (const m of list) {
    if (m?.role === "assistant" && Array.isArray(m.tool_calls)) {
      m.tool_calls.forEach((tc, idx) => {
        if (tc?.id) {
          labels.set(tc.id, `${tc.function?.name ?? "tool"}${m.tool_calls.length > 1 ? ` #${idx + 1}` : ""}`)
        }
      })
    }
  }
  const chunks = []
  for (let i = startIdx; i < list.length; i++) {
    const m = list[i]
    if (!isObject(m) || m.role === "system" || m.role === "developer") continue
    const text = textOf(m.content).trim()
    if (m.role === "tool" || m.role === "function") {
      const label = labels.get(m.tool_call_id) ?? m.name
      const who = label ? ` ${label}` : ""
      const id = m.tool_call_id ? ` (call ${m.tool_call_id})` : ""
      chunks.push(`[Tool result${who}${id}]\n${text || "(no output)"}`)
      continue
    }
    if (m.role === "assistant") {
      const calls = openaiToolCallsText(m.tool_calls)
      const body = [text, calls].filter(Boolean).join("\n")
      if (body) chunks.push(`[Assistant]\n${body}`)
      continue
    }
    const hasImage = Array.isArray(m.content) && m.content.some((p) => p?.type === "image_url" || p?.type === "input_image")
    const imgNote = hasImage ? "\n[Image attachment omitted: this route accepts text only]" : ""
    const body = `${text}${imgNote}`.trim()
    if (body) chunks.push(`[User]\n${body}`)
  }
  return chunks.join("\n\n")
}

export function extractSystemPrompt(messages) {
  if (!Array.isArray(messages)) return ""
  const parts = []
  for (const m of messages) {
    if (!isObject(m)) continue
    if (m.role === "system" || m.role === "developer") {
      const t = textOf(m.content).trim()
      if (t) parts.push(t)
    }
  }
  return parts.join("\n\n")
}

export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("aborted"))
    const onAbort = () => {
      clearTimeout(timer)
      reject(new Error("aborted"))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

export function extractResponseText(result) {
  if (!isObject(result)) return ""
  if (typeof result.output_text === "string" && result.output_text.length > 0) return result.output_text
  if (Array.isArray(result.output)) {
    const texts = []
    for (const item of result.output) {
      if (item?.type === "message" && Array.isArray(item.content)) {
        for (const c of item.content) {
          if (typeof c?.text === "string") texts.push(c.text)
        }
      }
    }
    return texts.join("\n")
  }
  return ""
}

export function extractResponseReasoning(result) {
  if (!isObject(result) || !Array.isArray(result.output)) return ""
  const parts = []
  for (const item of result.output) {
    if (item?.type !== "reasoning") continue
    if (Array.isArray(item.summary)) {
      for (const s of item.summary) {
        if (typeof s?.text === "string" && s.text.trim()) parts.push(s.text.trim())
      }
    } else if (typeof item.text === "string" && item.text.trim()) {
      parts.push(item.text.trim())
    }
  }
  return parts.join("\n")
}
