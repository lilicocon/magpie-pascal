import assert from "node:assert/strict"
import test from "node:test"
import { _internal } from "../index.mjs"

const { defuseUrlText, parseToolCalls, restoreUrls, toolStream, tryParseCall } = _internal

test("toolStream emits text and tool calls incrementally across arbitrary chunk boundaries", () => {
  const texts = []
  const calls = []
  const known = new Set(["read_file", "run_cmd"])
  const stream = toolStream(
    (t) => texts.push(t),
    (c) => calls.push(c),
    known,
  )

  const sample =
    'Let me check.\n```json action\n{"tool": "read_file", "parameters": {"path": "a.js", "snippet": "```code``` { }"}}\n```\nDone.'
  for (let i = 0; i < sample.length; i += 3) {
    stream.push(sample.slice(i, i + 3))
  }
  stream.finish()

  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "read_file")
  assert.deepEqual(calls[0].arguments, { path: "a.js", snippet: "```code``` { }" })
  assert.equal(texts.join("").trim(), "Let me check.\n\nDone.")
})

test("tryParseCall repairs unescaped newlines and trailing commas", () => {
  const known = new Set(["write_file"])
  const raw = '{\n  "tool": "write_file",\n  "parameters": {"content": "line1\nline2",},\n}'
  const parsed = tryParseCall(raw, known)
  assert.deepEqual(parsed, { name: "write_file", arguments: { content: "line1\nline2" } })
})

test("parseToolCalls ignores unknown tool names and leaves regular JSON blocks intact", () => {
  const known = new Set(["read_file"])
  const input = 'Config:\n```json\n{"name": "my-pkg", "version": "1.0.0"}\n```'
  const res = parseToolCalls(input, known)
  assert.equal(res.calls.length, 0)
  assert.match(res.cleanText, /"name": "my-pkg"/)
})

test("defuseUrlText and restoreUrls round-trip normal and already-hxxp URLs losslessly", () => {
  const original = "See https://github.com/a/b, http://example.com, and hxxps://already.defused/x"
  const defused = defuseUrlText(original)
  assert.doesNotMatch(defused, /https?:\/\//i)
  assert.match(defused, /hxxps:\/\/github\.com\/a\/b/)
  assert.match(defused, /hxxxps:\/\/already\.defused\/x/)
  assert.equal(restoreUrls(defused), original)
})
