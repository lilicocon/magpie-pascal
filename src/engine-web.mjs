// Engine 1: Pascal Web Scene Assistant (POST /api/ai/scene, readOnly: true)
// True SSE streaming for all 16 chat models, image input with 4.4MB budget trimming,
// reasoning_effort, prompt-cache-safe URL defusing, peek error detection, and heartbeat.

import { createHash } from "node:crypto"
import { CHAT_MODELS, SCENE_CHAT_URL, SITE, resolveWebEffort } from "./models.mjs"
import {
  buildOpenAiCompletion,
  completionId,
  defuseUrls,
  errorResponse,
  finishOf,
  parseSseText,
  restoreCall,
  restoreUrls,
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
  openaiToolCallsText,
  parseToolCalls,
  toolInstruction,
  toolStream,
  toolsOf,
} from "./tools.mjs"

export const MAX_WEB_BODY_BYTES = 4_400_000

const textPart = (text) => ({ type: "text", text })
const isBookingError = (text) => /usage could not be saved/i.test(text)
const errorTextOf = (ev) => (typeof ev?.errorText === "string" && ev.errorText ? ev.errorText : "Pascal returned an error")

// ---- Scene hint (plain-text snapshot for read-only non-tool chats) ----------

function fmtNum(n) {
  const r = Math.round(Number(n) * 10) / 10
  return Number.isFinite(r) ? String(r) : "?"
}

function countByType(kids) {
  const counts = {}
  for (const k of kids) {
    const t = k?.type
    if (!t) continue
    counts[t] = (counts[t] ?? 0) + 1
  }
  return Object.entries(counts)
    .map(([t, n]) => `${n} ${t}${n > 1 ? "s" : ""}`)
    .join(", ")
}

export function sceneSummary(graph) {
  const nodes = isObject(graph?.nodes) ? graph.nodes : {}
  const list = Object.values(nodes).filter(isObject)
  const ofType = (t) => list.filter((n) => n.type === t)
  const lines = []
  const site = ofType("site")[0]
  if (Array.isArray(site?.polygon?.points) && site.polygon.points.length) {
    const xs = site.polygon.points.map((p) => Number(p?.[0])).filter(Number.isFinite)
    const zs = site.polygon.points.map((p) => Number(p?.[1])).filter(Number.isFinite)
    if (xs.length && zs.length) {
      const w = Math.max(...xs) - Math.min(...xs)
      const d = Math.max(...zs) - Math.min(...zs)
      lines.push(`site: ${site.id ?? "site"} lot ${fmtNum(w)}×${fmtNum(d)} m, ${fmtNum(w * d)} m²`)
    }
  }
  const building = ofType("building")[0]
  if (building) {
    const pos = Array.isArray(building.position) ? ` position: [${building.position.join(", ")}]` : ""
    lines.push(`building: ${building.id}${building.name ? ` "${building.name}"` : ""}${pos}`)
  }
  const levels = ofType("level")
  if (levels.length) lines.push("")
  levels.forEach((lv, i) => {
    const h = Number(lv.height ?? lv.level?.height)
    const kids = (Array.isArray(lv.children) ? lv.children : []).map((id) => nodes[id]).filter(isObject)
    const head = `${lv.name ?? `Level ${i}`}${i === 0 ? " (active)" : ""}${Number.isFinite(h) && h > 0 ? `, storey height ${h} m` : ""}`
    lines.push(`${head}:`)
    lines.push(kids.length ? `  ${countByType(kids)}` : "  (empty)")
  })
  return lines.join("\n")
}

export async function fetchSceneHint(fetchImpl, cookieHdr, projectId) {
  let res
  try {
    res = await fetchImpl(`${SITE}/api/scenes/${encodeURIComponent(projectId)}`, {
      headers: { cookie: cookieHdr, accept: "application/json" },
      signal: AbortSignal.timeout(3000),
    })
  } catch {
    return undefined
  }
  if (!res.ok) {
    await res.body?.cancel?.().catch(() => {})
    return undefined
  }
  const scene = await res.json().catch(() => null)
  const graph = scene?.graph
  if (!isObject(graph?.nodes)) return undefined
  const nodes = Object.values(graph.nodes).filter(isObject)
  const levels = nodes.filter((n) => n.type === "level")
  const levelName = typeof levels[0]?.name === "string" ? levels[0].name : undefined
  return {
    selectionType: "none",
    ...(levelName ? { levelName } : {}),
    levelCount: levels.length,
    nodeCount: nodes.length,
    sceneSnapshot: sceneSummary(graph),
    editor: { workspace: "edit", views: ["3D"], focusedView: "3D", panel: "Chat", mode: "select" },
  }
}

// ---- Message mapping & payload sizing ---------------------------------------

function imageParts(content, canSee) {
  if (!Array.isArray(content)) return []
  const out = []
  for (const p of content) {
    if (p?.type !== "image_url" && p?.type !== "input_image") continue
    const url = typeof p.image_url === "string" ? p.image_url : p.image_url?.url
    const mediaType = /^data:(image\/[a-z0-9.+-]+)[;,]/i.exec(url ?? "")?.[1]
    if (!canSee) out.push(textPart("[An image was attached here, but this model can't see images.]"))
    else if (mediaType) out.push({ type: "file", mediaType, filename: `image.${mediaType.slice(6).split("+")[0]}`, url })
    else out.push(textPart(`[An image was linked here but could not be attached${url ? `: ${String(url).slice(0, 500)}` : ""}]`))
  }
  return out
}

export function fitImages(payload, maxBytes = MAX_WEB_BODY_BYTES) {
  let over = Buffer.byteLength(JSON.stringify(payload)) - maxBytes
  for (const m of payload.messages) {
    for (let i = 0; i < m.parts.length && over > 0; i++) {
      if (m.parts[i].type !== "file") continue
      const note = textPart("[An image was here; it was left out because the request was too large.]")
      over -= Buffer.byteLength(JSON.stringify(m.parts[i])) - Buffer.byteLength(JSON.stringify(note))
      m.parts[i] = note
    }
  }
  return payload
}

export function toUiMessages(messages, canSee = true) {
  const out = []
  let system = ""
  let n = 0
  const labels = new Map()
  if (!Array.isArray(messages)) return out
  for (const m of messages) {
    if (!isObject(m)) continue
    const text = textOf(m.content).trim()
    if (m.role === "system" || m.role === "developer") {
      if (text) system += (system ? "\n\n" : "") + text
      continue
    }
    if (m.role === "tool" || m.role === "function") {
      const label = labels.get(m.tool_call_id) ?? m.name
      const who = label ? ` ${label}` : ""
      const images = imageParts(m.content, canSee)
      const id = m.tool_call_id ? ` (call ${m.tool_call_id})` : ""
      out.push({
        id: `m_${n++}`,
        role: "user",
        parts: [textPart(`[Tool result${who}${id}]\n${text || (images.length ? "(image)" : "(no output)")}`), ...images],
      })
      continue
    }
    if (m.role === "assistant") {
      const calls = openaiToolCallsText(m.tool_calls)
      if (Array.isArray(m.tool_calls)) {
        m.tool_calls.forEach((tc, i) => {
          if (tc?.id) labels.set(tc.id, `${tc.function?.name ?? "tool"}${m.tool_calls.length > 1 ? ` #${i + 1}` : ""}`)
        })
      }
      const body = [text, calls].filter(Boolean).join("\n")
      if (!body) continue
      out.push({ id: `m_${n++}`, role: "assistant", parts: [{ type: "text", text: body }] })
      continue
    }
    const parts = [...(text ? [textPart(text)] : []), ...imageParts(m.content, canSee)]
    if (!parts.length) continue
    out.push({ id: `m_${n++}`, role: "user", parts })
  }
  if (system) out.unshift({ id: "m_system", role: "user", parts: [{ type: "text", text: system }] })
  return out
}

export function buildWebPayload(body, model, projectId, hint) {
  const messages = toUiMessages(body?.messages, CHAT_MODELS[model]?.image !== false)
  const tools = toolsOf(body)
  const useTools = tools.length > 0 && body?.tool_choice !== "none"
  const instruction = useTools ? toolInstruction(tools, body?.tool_choice) : ""
  const noteText = useTools ? `${NO_BUILTIN_TOOLS_NOTE}\n\n${instruction}` : NO_TOOLS_NOTE
  const note = { id: "m_no_tools", role: "user", parts: [{ type: "text", text: noteText }] }
  const at = messages[0]?.id === "m_system" ? 1 : 0
  messages.splice(at, 0, note)

  const payload = {
    messages,
    history: [],
    hint: hint ?? { selectionType: "none", levelCount: 1, nodeCount: 0 },
    modelId: model,
    funding: { source: "pascal" },
    projectId,
    readOnly: true,
  }
  const effort = resolveWebEffort(body?.reasoning_effort ?? body?.reasoning?.effort)
  if (effort) payload.effort = effort
  return fitImages(payload)
}

// ---- SSE folding, peek, and OpenAI stream translation -----------------------

function tooLong(payload) {
  const context = CHAT_MODELS[payload.modelId]?.context
  if (!context) return false
  let bytes = 0
  for (const m of payload.messages) {
    for (const p of m.parts) {
      if (p.type === "text") bytes += Buffer.byteLength(p.text)
    }
  }
  return bytes / 3 > context * 0.9
}

function turnError(error, payload) {
  if (/^an error occurred\.?$/i.test(error.trim()) && tooLong(payload)) {
    return errorResponse(400, "Pascal: the conversation likely exceeds the model context window; compact it or start a new one.", {
      type: "invalid_request_error",
      code: "context_length_exceeded",
    })
  }
  return errorResponse(502, `Pascal: ${error}`)
}

export function summarizeWebEvents(events) {
  let text = ""
  let reasoning = ""
  const sceneTools = []
  let usage = null
  let finish = null
  let error = null
  let complete = false
  for (const ev of events) {
    if (!isObject(ev)) continue
    switch (ev.type) {
      case "text-delta":
        if (typeof ev.delta === "string") text += ev.delta
        break
      case "reasoning-delta":
        if (typeof ev.delta === "string") reasoning += ev.delta
        break
      case "finish":
        complete = true
        if (typeof ev.finishReason === "string") finish = ev.finishReason
        break
      case "tool-input-available":
        if (typeof ev.toolName === "string" && ev.toolName) sceneTools.push(ev.toolName)
        break
      case "data-credits":
        if (isObject(ev.data?.usage)) usage = ev.data.usage
        break
      case "data-invocation-summary":
        complete = true
        if (typeof ev.data?.finishReason === "string") finish = ev.data.finishReason
        break
      case "error":
        if (!complete) error = errorTextOf(ev)
        break
      default:
        break
    }
  }
  return { text, reasoning, sceneTools, usage, finish, error }
}

function sceneToolNote(tools) {
  const name = tools[0] || "a scene tool"
  return `(Pascal's scene assistant attempted to invoke its built-in editor tool "${name}", which is unavailable in read-only chat mode.)`
}

async function peek(events, ms) {
  const head = []
  let timer
  const late = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), ms)
  })
  try {
    for (;;) {
      const next = events.next()
      next.catch(() => {})
      const r = await Promise.race([next, late])
      if (!r || r.done) return { head, next }
      if (r.value.type === "error") return { head, error: errorTextOf(r.value) }
      head.push(r.value)
      if (r.value.type !== "start" && r.value.type !== "data-agent-status") {
        const after = events.next()
        after.catch(() => {})
        return { head, next: after }
      }
    }
  } finally {
    clearTimeout(timer)
  }
}

function streamWebEvents({ head, next, events, reader, model, withTools, known, defused, heartbeatMs }) {
  const encoder = new TextEncoder()
  const id = completionId()
  const created = Math.floor(Date.now() / 1000)
  let closed = false
  let beat
  const stop = () => {
    closed = true
    clearInterval(beat)
  }

  return new ReadableStream({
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

      let emitted = false
      let runaway = false
      let callCount = 0
      let carry = ""
      const flushCarry = () => {
        if (carry) send({ content: restoreUrls(carry) })
        carry = ""
      }
      const say = (text) => {
        if (!text || runaway) return
        emitted = true
        if (!defused) return send({ content: text })
        carry += text
        const tail = carry.match(/h(?:x+(?:ps?(?::\/?)?)?)?$/i)?.[0].length ?? 0
        const out = carry.slice(0, carry.length - tail)
        carry = carry.slice(out.length)
        if (out) send({ content: restoreUrls(out) })
      }
      const call = (c) => {
        if (callCount >= MAX_TOOL_CALLS) runaway = true
        if (runaway) return
        flushCarry()
        const [tc] = openaiToolCalls([defused ? restoreCall(c) : c])
        const index = callCount++
        send({ tool_calls: [{ index, id: tc.id, type: "function", function: { name: tc.function.name, arguments: "" } }] })
        send({ tool_calls: [{ index, function: { arguments: tc.function.arguments } }] })
      }
      const splitter = withTools ? toolStream(say, call, known) : null

      const pump = async () => {
        const sceneTools = []
        let usage = null
        let finish = null
        let complete = false
        let error = null

        const take = (ev) => {
          if (ev.type === "text-delta" && typeof ev.delta === "string") {
            if (splitter) splitter.push(ev.delta)
            else say(ev.delta)
          } else if (ev.type === "reasoning-delta" && typeof ev.delta === "string" && ev.delta) {
            send({ reasoning_content: defused ? restoreUrls(ev.delta) : ev.delta })
          } else if (ev.type === "tool-input-available" && ev.toolName) {
            sceneTools.push(ev.toolName)
          } else if (ev.type === "data-credits" && isObject(ev.data?.usage)) {
            usage = ev.data.usage
          } else if (ev.type === "finish" || ev.type === "data-invocation-summary") {
            if (!error) complete = true
            finish = ev.finishReason ?? ev.data?.finishReason ?? finish
          } else if (ev.type === "[DONE]") {
            complete = true
          } else if (ev.type === "error" && !complete) {
            const text = errorTextOf(ev)
            const whole = (emitted || callCount) && !splitter?.midCall()
            if (whole && isBookingError(text)) complete = true
            else error = text
          }
        }

        try {
          head.forEach(take)
          for (let r = await next; !r.done && !closed && !runaway; r = await events.next()) take(r.value)
        } catch (e) {
          if (!complete) error = e?.message || "stream error"
        }
        if (closed) return
        if (runaway) {
          complete = true
          error = null
          reader.cancel().catch(() => {})
        }
        if (!error && !complete) error = "the reply broke off before it was finished"
        splitter?.finish()
        flushCarry()
        if (error) {
          raw(`data: ${JSON.stringify({ error: { message: `Pascal: ${error}`, type: "api_error" } })}\n\n`)
        } else {
          if (!emitted && !callCount && sceneTools.length) send({ content: sceneToolNote(sceneTools) })
          send({}, callCount ? "tool_calls" : finishOf(finish), usage ? usageOf(usage) : undefined)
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
      reader.cancel().catch(() => {})
    },
  })
}

export function createWebEngine({ fetchImpl = globalThis.fetch, peekMs = 1500, heartbeatMs = 10000 } = {}) {
  const hintCache = new Map()
  const MAX_HINTS = 100
  const HINT_TTL_MS = 15000
  const HINT_RETRY_MS = 60000
  const refused = new Set()
  const MAX_REFUSED = 500

  async function sceneHint(cookieHdr, projectId) {
    const key = `${createHash("sha256").update(cookieHdr).digest("hex").slice(0, 16)}|${projectId}`
    const cached = hintCache.get(key)
    if (cached && Date.now() < cached.until) return cached.hint
    const fresh = await fetchSceneHint(fetchImpl, cookieHdr, projectId).catch(() => undefined)
    if (hintCache.size >= MAX_HINTS) hintCache.delete(hintCache.keys().next().value)
    hintCache.set(key, { hint: fresh, until: Date.now() + (fresh ? HINT_TTL_MS : HINT_RETRY_MS) })
    return fresh
  }

  const conversationKey = (projectId, body) => {
    const first = (Array.isArray(body?.messages) ? body.messages : []).find((m) => m?.role === "user")
    return createHash("sha256").update(`${projectId}\n${textOf(first?.content)}`).digest("hex")
  }

  return async function handleWebRequest({ body, model, cookieHdr, projectId, signal, onAuthExpired }) {
    const tools = toolsOf(body)
    const withTools = tools.length > 0 && body?.tool_choice !== "none"
    const known = new Set(tools.map((t) => t.name))
    let activeHeader = cookieHdr
    let activeProjectId = projectId
    const hint = withTools ? undefined : await sceneHint(activeHeader, activeProjectId)
    let payload = buildWebPayload(body, model, activeProjectId, hint)

    const postChat = (pl) =>
      fetchImpl(SCENE_CHAT_URL, {
        method: "POST",
        headers: { "content-type": "application/json", cookie: activeHeader, accept: "text/event-stream" },
        body: JSON.stringify(pl),
        signal,
      })

    const convKey = conversationKey(activeProjectId, body)
    let defused = withTools || refused.has(convKey)
    let res
    let prereadErrText = null
    try {
      res = await postChat(defused ? defuseUrls(payload) : payload)
      if ((res.status === 401 || res.status === 403) && typeof onAuthExpired === "function") {
        const renewed = await onAuthExpired(activeHeader)
        if (renewed?.cookieHeader) {
          await res.body?.cancel?.().catch(() => {})
          activeHeader = renewed.cookieHeader
          if (renewed.projectId && renewed.projectId !== activeProjectId) {
            activeProjectId = renewed.projectId
            payload = buildWebPayload(body, model, activeProjectId, undefined)
          }
          res = await postChat(defused ? defuseUrls(payload) : payload)
        }
      }
      if (res.status === 409 && !defused) {
        const refusal = await res.text().catch(() => "")
        if (refusal.includes("private_chat_required")) {
          defused = true
          if (refused.size >= MAX_REFUSED) refused.delete(refused.values().next().value)
          refused.add(convKey)
          res = await postChat(defuseUrls(payload))
        } else {
          prereadErrText = refusal
        }
      }
    } catch (e) {
      if (signal?.aborted || e?.name === "AbortError") return errorResponse(499, "Request cancelled by client.")
      return errorResponse(502, `Pascal unreachable: ${e?.message || "network error"}`)
    }

    if (res.status === 401 || res.status === 403) {
      await res.body?.cancel?.().catch(() => {})
      return errorResponse(401, "Pascal session expired; sign in again and update your session cookie.", {
        type: "authentication_error",
        code: "invalid_api_key",
      })
    }
    if (!res.ok) {
      const text = prereadErrText ?? (await res.text().catch(() => ""))
      const retryAfter = res.headers.get("retry-after")
      return errorResponse(
        res.status,
        `Pascal answered HTTP ${res.status}: ${text.slice(0, 300)}`,
        {},
        retryAfter ? { "retry-after": retryAfter } : {},
      )
    }

    if (body?.stream !== true) {
      let events
      try {
        events = parseSseText(await res.text())
      } catch (e) {
        return errorResponse(502, `Pascal: ${e?.message || "stream error"}`)
      }
      const s = summarizeWebEvents(events)
      if (s.error) {
        const whole = s.text.trim() && !(withTools && parseToolCalls(s.text, known).midCall)
        if (!whole || !isBookingError(s.error)) return turnError(s.error, payload)
      }
      const completion = buildOpenAiCompletion({
        text: s.text,
        reasoning: s.reasoning,
        model,
        finishReason: s.finish,
        usage: s.usage ? usageOf(s.usage) : undefined,
        withTools,
        known,
        defused,
        fallbackNote: s.sceneTools.length ? sceneToolNote(s.sceneTools) : "",
      })
      return new Response(JSON.stringify(completion), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    }

    const reader = res.body.getReader()
    const events = sseEvents(reader)
    let start
    try {
      start = await peek(events, peekMs)
    } catch (e) {
      return errorResponse(502, `Pascal: ${e?.message || "stream error"}`)
    }
    if (start.error) {
      reader.cancel().catch(() => {})
      return turnError(start.error, payload)
    }
    return new Response(
      streamWebEvents({ ...start, events, reader, model, withTools, known, defused, heartbeatMs }),
      { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } },
    )
  }
}
