import assert from "node:assert/strict"
import { createCipheriv, createHash, pbkdf2Sync } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { _internal } from "../index.mjs"

const { COOKIE_NAME, browserSession, cleanCookie, cleanProjectId, cookieHeader, decryptCookie, readCredentials, resolveApiKeyScope } = _internal

test("cleanCookie, cleanProjectId, and cookieHeader normalize raw tokens, URLs, and Cookie headers", () => {
  assert.equal(cleanCookie("tok_123"), "tok_123")
  assert.equal(cleanCookie(`Cookie: foo=bar; ${COOKIE_NAME}=tok_abc; baz=1`), "tok_abc")
  assert.equal(cookieHeader("tok_abc"), `${COOKIE_NAME}=tok_abc`)
  assert.equal(cookieHeader(`${COOKIE_NAME}=tok_abc`), `${COOKIE_NAME}=tok_abc`)
  assert.equal(cleanProjectId("project_F9eeS51dG6lmuWZ6"), "project_F9eeS51dG6lmuWZ6")
  assert.equal(
    cleanProjectId("https://editor.pascal.app/editor/project_F9eeS51dG6lmuWZ6?start=chat"),
    "project_F9eeS51dG6lmuWZ6",
  )
})

test("decryptCookie decrypts Chrome v10 AES-CBC value with metaVersion >= 24 host sha256 prefix", () => {
  const key = pbkdf2Sync("test-secret", "saltysalt", 1003, 16, "sha1")
  const host = "editor.pascal.app"
  const hostHash = createHash("sha256").update(host).digest()
  const plain = Buffer.concat([hostHash, Buffer.from("sess_token_value", "utf8")])
  const cipher = createCipheriv("aes-128-cbc", key, Buffer.alloc(16, 0x20))
  const enc = Buffer.concat([Buffer.from("v10"), cipher.update(plain), cipher.final()])

  assert.equal(decryptCookie(enc.toString("hex"), host, key, 24), "sess_token_value")
})

test("browserSession reads Chromium cookie DB, verifies session, and creates default project when empty", async () => {
  let sqlite
  try {
    sqlite = await import("node:sqlite")
  } catch {
    return
  }

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "mp-home-"))
  try {
    const profileDir = path.join(tmpHome, "Library", "Application Support", "Google", "Chrome", "Default", "Network")
    fs.mkdirSync(profileDir, { recursive: true })
    const dbPath = path.join(profileDir, "Cookies")
    const db = new sqlite.DatabaseSync(dbPath)
    db.exec("CREATE TABLE meta (key TEXT, value TEXT); INSERT INTO meta VALUES ('version', '24');")
    db.exec(
      "CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, expires_utc INTEGER, last_update_utc INTEGER);",
    )

    const key = pbkdf2Sync("pw", "saltysalt", 1003, 16, "sha1")
    const hostHash = createHash("sha256").update("editor.pascal.app").digest()
    const cipher = createCipheriv("aes-128-cbc", key, Buffer.alloc(16, 0x20))
    const enc = Buffer.concat([Buffer.from("v10"), cipher.update(Buffer.concat([hostHash, Buffer.from("cookie_xyz")])), cipher.final()])

    db.prepare("INSERT INTO cookies VALUES (?, ?, '', ?, ?, ?)").run(
      "editor.pascal.app",
      COOKIE_NAME,
      enc,
      0,
      13400000000000000,
    )
    db.close()

    const fetchImpl = async (url, init) => {
      if (url.endsWith("/api/auth/get-session")) {
        return new Response(JSON.stringify({ user: { id: "u_1", email: "dev@example.com" } }), { status: 200 })
      }
      if (url.endsWith("/api/projects") && (!init?.method || init.method === "GET")) {
        return new Response(JSON.stringify({ projects: [] }), { status: 200 })
      }
      if (url.endsWith("/api/projects") && init?.method === "POST") {
        return new Response(JSON.stringify({ project: { id: "proj_new", name: "Magpie" } }), { status: 200 })
      }
      return new Response("not found", { status: 404 })
    }

    const session = await browserSession(fetchImpl, {
      platform: "darwin",
      home: tmpHome,
      keyOf: () => key,
    })
    assert.equal(session.cookie, "cookie_xyz")
    assert.equal(session.projectId, "proj_new")
    assert.equal(session.email, "dev@example.com")
    assert.equal(session.userId, "u_1")
    assert.equal(session.browser, "Chrome")
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true })
  }
})

test("resolveApiKeyScope resolves organization and personal workspace ids and validates explicit project", async () => {
  const fetchImpl = async () =>
    new Response(
      JSON.stringify({
        scenes: [
          { id: "proj_org", name: "OrgProj", organizationId: "org_99" },
          { id: "proj_me", name: "MyProj", ownerId: "user_7" },
        ],
      }),
      { status: 200 },
    )

  const first = await resolveApiKeyScope(fetchImpl, "pascal_key")
  assert.deepEqual(first, { projectId: "proj_org", workspaceId: "organization:org_99", projectName: "OrgProj" })

  const second = await resolveApiKeyScope(fetchImpl, "pascal_key", { preferredProjectId: "proj_me" })
  assert.deepEqual(second, { projectId: "proj_me", workspaceId: "personal:user_7", projectName: "MyProj" })

  await assert.rejects(
    () => resolveApiKeyScope(fetchImpl, "pascal_key", { preferredProjectId: "proj_missing" }),
    /not found/i,
  )
})

test("readCredentials correctly extracts hybrid, web, and apikey modes", () => {
  const hybrid = readCredentials({
    type: "api",
    key: "k_api",
    metadata: { authMode: "hybrid", sessionCookie: "c_web", projectId: "p1", workspaceId: "personal:u1" },
  })
  assert.equal(hybrid.mode, "hybrid")
  assert.equal(hybrid.apiKey, "k_api")
  assert.equal(hybrid.cookie, "c_web")

  const apiOnly = readCredentials({
    type: "api",
    key: "k_only",
    metadata: { authMode: "apikey", projectId: "p2", allowAutomationFallback: false },
  })
  assert.equal(apiOnly.mode, "apikey")
  assert.equal(apiOnly.apiKey, "k_only")
  assert.equal(apiOnly.cookie, "")
  assert.equal(apiOnly.allowAutomationFallback, false)
})
