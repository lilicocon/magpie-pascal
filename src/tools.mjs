// Prompt-level tool calling helpers shared across all Pascal engines.
// Emulates OpenAI function calling with fenced ```json action``` blocks and a
// streaming JSON object scanner that emits each tool call as soon as complete.

export const MAX_TOOL_CALLS = 20

export const NO_TOOLS_NOTE =
  "Do not call any built-in scene tools. Answer in plain text only, using the provided context if needed."

export const NO_BUILTIN_TOOLS_NOTE =
  "Do not call any built-in scene tools. To call a client tool, emit the ```json action``` block described below; otherwise answer in plain text."

export const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v)

export function toolsOf(body) {
  const list = Array.isArray(body?.tools) ? body.tools : Array.isArray(body?.functions) ? body.functions : []
  const out = []
  for (const t of list) {
    const fn = isObject(t?.function) ? t.function : isObject(t) ? t : null
    if (!fn || typeof fn.name !== "string" || !fn.name) continue
    out.push({
      name: fn.name,
      description: typeof fn.description === "string" ? fn.description : "",
      parameters: isObject(fn.parameters) ? fn.parameters : isObject(fn.input_schema) ? fn.input_schema : undefined,
    })
  }
  return out
}

function paramsText(params) {
  if (!params) return ""
  try {
    return JSON.stringify(params)
  } catch {
    return ""
  }
}

export function toolInstruction(tools, toolChoice) {
  if (!tools.length) return ""
  const lines = tools.map((t) => {
    const desc = t.description ? `: ${t.description.trim()}` : ""
    const schema = paramsText(t.parameters)
    return `- **${t.name}**${desc}${schema ? `\n  Params (JSON Schema): ${schema}` : ""}`
  })
  let force = ""
  if (toolChoice === "required") {
    force = "\nYou MUST call at least one tool in this reply."
  } else if (isObject(toolChoice) && isObject(toolChoice.function) && toolChoice.function.name) {
    force = `\nYou MUST call the tool "${toolChoice.function.name}" in this reply.`
  }
  return `# Tool calling
The tools listed below are real and available to you now: the user's client runs them locally and returns the results. They are separate from Pascal's built-in scene tools. To call a tool, emit this fenced block:

\`\`\`json action
{"tool": "NAME", "parameters": {...}}
\`\`\`

You may emit multiple blocks in one reply for independent calls. After emitting blocks, stop and wait for their results; never fabricate tool results. Do not use any other tool-call format.${force}

Available tools:
${lines.join("\n")}`
}

// Escape raw control characters inside JSON strings written by models.
export function escapeControls(json) {
  let out = ""
  let inString = false
  for (let i = 0; i < json.length; i++) {
    const c = json[i]
    if (inString && c === "\\") {
      out += c + (json[++i] ?? "")
      continue
    }
    if (c === '"') inString = !inString
    out += inString && c < " " ? JSON.stringify(c).slice(1, -1) : c
  }
  return out
}

export function tryParseCall(content, known) {
  const text = String(content ?? "").trim()
  let obj
  for (const repair of [(t) => t, escapeControls, (t) => escapeControls(t).replace(/,\s*([}\]])/g, "$1")]) {
    try {
      obj = JSON.parse(repair(text))
      break
    } catch {
      // try next repair pass
    }
  }
  if (!isObject(obj)) return null
  const name = typeof obj.tool === "string" ? obj.tool : typeof obj.name === "string" ? obj.name : ""
  if (!name || (known && !known.has(name))) return null
  const args = obj.parameters ?? obj.arguments ?? obj.input
  if (args === undefined) return { name, arguments: {} }
  if (typeof args === "string") {
    try {
      const parsed = JSON.parse(args)
      return isObject(parsed) ? { name, arguments: parsed } : null
    } catch {
      return null
    }
  }
  return isObject(args) ? { name, arguments: args } : null
}

// Incremental JSON object boundary scanner that skips escaped strings.
function objectScanner(start) {
  let i = start
  let depth = 0
  let inString = false
  return (text) => {
    for (; i < text.length; i++) {
      const c = text[i]
      if (inString) {
        if (c === "\\") {
          if (i + 1 >= text.length) return -1
          i++
        } else if (c === '"') {
          inString = false
        }
      } else if (c === '"') {
        inString = true
      } else if (c === "{") {
        depth++
      } else if (c === "}" && --depth === 0) {
        return ++i
      }
    }
    return -1
  }
}

export function toolStream(emitText, emitCall, known) {
  let pending = ""
  let scan = null
  let afterCall = false
  const take = (n) => {
    const out = pending.slice(0, n)
    pending = pending.slice(n)
    return out
  }
  const say = (n) => {
    if (n > 0) emitText(take(n))
  }
  const run = (final) => {
    while (pending) {
      if (afterCall) {
        const close = pending.match(/^\s*```/)
        if (close) take(close[0].length)
        else if (!final && /^\s*`{0,2}$/.test(pending)) return
        afterCall = false
        continue
      }
      if (!scan) {
        const at = pending.indexOf("```")
        if (at < 0) return say(final ? pending.length : pending.length - pending.match(/`*$/)[0].length)
        say(at)
        const open = pending.match(/^```(?:json)?[ \t]*(?:action)?[ \t]*\r?\n\s*(?=\{)/i)
        if (!open) {
          if (!final && /^```[a-z \t]*(?:\r?\n\s*|\r)?$/i.test(pending) && pending.length < 200) return
          say(3)
          continue
        }
        scan = objectScanner(open[0].length)
        scan.from = open[0].length
      }
      const end = scan(pending)
      if (end < 0) {
        if (final) say(pending.length)
        return
      }
      const call = tryParseCall(pending.slice(scan.from, end), known)
      scan = null
      if (call) {
        take(end)
        emitCall(call)
        afterCall = true
      } else {
        say(end)
      }
    }
  }
  return {
    push(delta) {
      pending += delta
      run(false)
    },
    finish() {
      run(true)
    },
    midCall: () => scan !== null,
  }
}

export function parseToolCalls(text, known) {
  const calls = []
  let clean = ""
  const splitter = toolStream(
    (t) => {
      clean += t
    },
    (c) => calls.push(c),
    known,
  )
  splitter.push(String(text ?? ""))
  const midCall = splitter.midCall()
  splitter.finish()
  return { calls, cleanText: clean.trim(), midCall }
}

export function toolCallId() {
  return `call_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36).slice(-4)}`
}

export function openaiToolCalls(calls) {
  return calls.map((c) => ({
    id: toolCallId(),
    type: "function",
    function: { name: c.name, arguments: JSON.stringify(c.arguments ?? {}) },
  }))
}

export function openaiToolCallsText(toolCalls) {
  if (!Array.isArray(toolCalls) || toolCalls.length === 0) return ""
  const blocks = []
  for (const tc of toolCalls) {
    const fn = tc?.function ?? {}
    let params = {}
    if (typeof fn.arguments === "string" && fn.arguments.trim()) {
      try {
        params = JSON.parse(fn.arguments)
      } catch {
        params = fn.arguments
      }
    } else if (isObject(fn.arguments)) {
      params = fn.arguments
    }
    blocks.push("```json action\n" + JSON.stringify({ tool: fn.name, parameters: params }) + "\n```")
  }
  return blocks.join("\n")
}
