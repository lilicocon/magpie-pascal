// Authentication helpers for both Pascal Web Session Cookies and Pascal API Keys.
// Supports manual cookie input, optional local Chromium cookie import (macOS/Linux),
// project/workspace resolution via official API Key, and same-account cookie renewal.

import { createDecipheriv, createHash, pbkdf2Sync } from "node:crypto"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { COOKIE_NAME, PROJECTS_URL, SCENES_URL, SITE } from "./models.mjs"

export function cleanCookie(raw) {
  let s = String(raw ?? "").trim()
  s = s.replace(/^cookie\s*:\s*/i, "").trim()
  if (!s) return ""
  if (s.includes("=")) {
    const parts = s.split(";").map((x) => x.trim()).filter(Boolean)
    const token = parts.find((p) => p.startsWith(`${COOKIE_NAME}=`))
    if (token) return token.slice(COOKIE_NAME.length + 1)
    return parts.join("; ")
  }
  return s
}

// Accept either a raw project id ("project_...") or a full Pascal editor URL.
export function cleanProjectId(raw) {
  const s = String(raw ?? "").trim()
  if (!s) return ""
  const urlMatch = s.match(/\/editor\/([^/?#]+)/i)
  if (urlMatch?.[1]) return decodeURIComponent(urlMatch[1]).trim()
  return s.split(/[?#]/)[0].trim()
}

export function cookieHeader(cookie) {
  const s = String(cookie ?? "").trim()
  if (!s) return ""
  if (s.includes("=")) return s.includes(`${COOKIE_NAME}=`) ? s : `${COOKIE_NAME}=${s}`
  return `${COOKIE_NAME}=${s}`
}

export function readCredentials(auth) {
  const meta = auth?.metadata ?? {}
  const mode = typeof meta.authMode === "string" ? meta.authMode : ""
  const rawKey = auth?.type === "api" && typeof auth.key === "string" ? auth.key.trim() : ""

  let cookie = typeof meta.sessionCookie === "string" ? cleanCookie(meta.sessionCookie) : ""
  let apiKey = typeof meta.apiKey === "string" ? meta.apiKey.trim() : ""

  // Backward/single-credential mapping based on authMode.
  if (mode === "apikey") {
    if (!apiKey) apiKey = rawKey
  } else if (mode === "hybrid") {
    if (!apiKey) apiKey = rawKey
  } else {
    // Default / legacy "web" mode stores cookie in auth.key.
    if (!cookie) cookie = cleanCookie(rawKey)
  }

  return {
    mode: mode || (apiKey && cookie ? "hybrid" : apiKey ? "apikey" : "web"),
    cookie,
    apiKey,
    projectId: typeof meta.projectId === "string" ? meta.projectId.trim() : "",
    workspaceId: typeof meta.workspaceId === "string" ? meta.workspaceId.trim() : "",
    allowAutomationFallback: meta.allowAutomationFallback !== false,
    email: typeof meta.email === "string" ? meta.email.trim() : "",
    userId: typeof meta.userId === "string" ? meta.userId.trim() : "",
    projectName: typeof meta.projectName === "string" ? meta.projectName.trim() : "",
  }
}

// ---- Optional local Chromium cookie import (macOS / Linux) ------------------

const BROWSERS = [
  { id: "chrome", name: "Chrome", darwin: "Google/Chrome", linux: "google-chrome", keychain: "Chrome" },
  { id: "chromium", name: "Chromium", darwin: "Chromium", linux: "chromium", keychain: "Chromium" },
  { id: "edge", name: "Edge", darwin: "Microsoft Edge", linux: "microsoft-edge", keychain: "Microsoft Edge" },
  { id: "brave", name: "Brave", darwin: "BraveSoftware/Brave-Browser", linux: "BraveSoftware/Brave-Browser", keychain: "Brave" },
  { id: "arc", name: "Arc", darwin: "Arc", linux: "", keychain: "Arc" },
  { id: "vivaldi", name: "Vivaldi", darwin: "Vivaldi", linux: "vivaldi", keychain: "Vivaldi" },
]

export function browserRoots({ platform = process.platform, home = os.homedir() } = {}) {
  const out = []
  for (const b of BROWSERS) {
    if (platform === "darwin" && b.darwin) {
      out.push({ ...b, root: path.join(home, "Library", "Application Support", b.darwin) })
    } else if (platform === "linux" && b.linux) {
      out.push({ ...b, root: path.join(home, ".config", b.linux) })
    }
  }
  return out
}

export function browserKey(browser, platform = process.platform) {
  if (platform === "darwin") {
    const pw = execFileSync(
      "security",
      ["find-generic-password", "-w", "-a", browser.keychain, "-s", `${browser.keychain} Safe Storage`],
      { encoding: "utf8", timeout: 15000, stdio: ["ignore", "pipe", "ignore"] },
    ).trim()
    return pbkdf2Sync(pw, "saltysalt", 1003, 16, "sha1")
  }
  if (platform === "linux") return pbkdf2Sync("peanuts", "saltysalt", 1, 16, "sha1")
  throw new Error("Reading browser cookies is supported on macOS and Linux; paste the session cookie manually instead.")
}

export function decryptCookie(encHex, host, key, metaVersion = 0) {
  const enc = Buffer.from(String(encHex ?? ""), "hex")
  if (!enc.length) return ""
  if (enc.length < 3 || enc[0] !== 0x76 || enc[1] !== 0x31 || (enc[2] !== 0x30 && enc[2] !== 0x31)) {
    return enc.toString("utf8")
  }
  if (!key) return ""
  let out
  try {
    const d = createDecipheriv("aes-128-cbc", key, Buffer.alloc(16, 0x20))
    out = Buffer.concat([d.update(enc.subarray(3)), d.final()])
  } catch {
    return ""
  }
  if (metaVersion >= 24) {
    const h = createHash("sha256").update(host).digest()
    if (out.length > 32 && out.subarray(0, 32).equals(h)) out = out.subarray(32)
  }
  return out.toString("utf8")
}

async function sqliteAll(file, sql) {
  const drivers = process.versions?.bun ? ["bun:sqlite", "node:sqlite"] : ["node:sqlite", "bun:sqlite"]
  for (const name of drivers) {
    let mod
    try {
      mod = await import(name)
    } catch {
      continue
    }
    if (name === "node:sqlite") {
      const db = new mod.DatabaseSync(file, { readOnly: true })
      try {
        return db.prepare(sql).all()
      } finally {
        db.close()
      }
    }
    const db = new mod.Database(file, { readonly: true })
    try {
      return db.query(sql).all()
    } finally {
      db.close()
    }
  }
  const out = execFileSync("sqlite3", ["-json", file, sql], {
    encoding: "utf8",
    timeout: 10000,
    stdio: ["ignore", "pipe", "ignore"],
  })
  return out.trim() ? JSON.parse(out) : []
}

const chromeTimeMs = (us) => Math.round(Number(us) / 1000 - 11644473600000)

export async function browserCookieCandidates({ platform = process.platform, home = os.homedir(), keyOf = browserKey, now = Date.now() } = {}) {
  const candidates = []
  for (const b of browserRoots({ platform, home })) {
    let entries
    try {
      entries = fs.readdirSync(b.root, { withFileTypes: true })
    } catch {
      continue
    }
    const profiles = entries
      .filter((e) => e.isDirectory() && (e.name === "Default" || /^Profile \d+$/.test(e.name)))
      .map((e) => e.name)
    let key
    let keyRead = false
    for (const profile of profiles) {
      const dir = path.join(b.root, profile)
      const dbPath = [path.join(dir, "Network", "Cookies"), path.join(dir, "Cookies")].find((p) => fs.existsSync(p))
      if (!dbPath) continue
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-pascal-cookie-"))
      try {
        const copy = path.join(tmp, "Cookies")
        fs.copyFileSync(dbPath, copy)
        for (const ext of ["-journal", "-wal"]) {
          if (fs.existsSync(dbPath + ext)) fs.copyFileSync(dbPath + ext, copy + ext)
        }
        const versionRow = (await sqliteAll(copy, "SELECT value FROM meta WHERE key = 'version'")).at(0)
        const metaVersion = Number(versionRow?.value ?? 0)
        const rows = await sqliteAll(
          copy,
          `SELECT host_key, value, hex(encrypted_value) AS enc, CAST(expires_utc AS TEXT) AS expires_utc, CAST(last_update_utc AS TEXT) AS last_update_utc FROM cookies WHERE name = '${COOKIE_NAME}' AND host_key IN ('editor.pascal.app', '.editor.pascal.app')`,
        )
        for (const r of rows) {
          const expires = Number(r.expires_utc) || 0
          if (expires > 0 && chromeTimeMs(expires) <= now) continue
          if (!keyRead) {
            keyRead = true
            try {
              key = keyOf(b, platform)
            } catch {
              key = null
            }
          }
          const value = r.value || decryptCookie(r.enc, r.host_key, key, metaVersion)
          if (!value) continue
          candidates.push({ browser: b.name, profile, value, updated: Number(r.last_update_utc) || 0 })
        }
      } catch {
        // skip unreadable profiles
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true })
      }
    }
  }
  candidates.sort((a, b) => b.updated - a.updated)
  return candidates
}

export async function listCookieProjects(fetchImpl, header) {
  const res = await fetchImpl(PROJECTS_URL, {
    headers: { cookie: header, accept: "application/json" },
    signal: AbortSignal.timeout(15000),
  })
  if (!res.ok) {
    await res.body?.cancel?.().catch(() => {})
    throw new Error(`Pascal answered HTTP ${res.status} listing projects`)
  }
  const body = await res.json().catch(() => null)
  return Array.isArray(body?.projects) ? body.projects : []
}

export async function ensureCookieProject(fetchImpl, header, preferredProjectId = "", { strictPreferred = false } = {}) {
  const projects = await listCookieProjects(fetchImpl, header)
  const idOf = (p) => p?.projectId || p?.id
  const matched = preferredProjectId ? projects.find((p) => idOf(p) === preferredProjectId) : undefined
  if (strictPreferred && preferredProjectId && !matched) {
    throw new Error(`Project "${preferredProjectId}" does not belong to the signed-in browser Pascal account.`)
  }
  const picked = matched || projects[0]
  if (picked) return { projectId: idOf(picked), projectName: picked.name || idOf(picked) }

  const res = await fetchImpl(PROJECTS_URL, {
    method: "POST",
    headers: {
      cookie: header,
      accept: "application/json",
      "content-type": "application/json",
      origin: SITE,
      referer: `${SITE}/`,
    },
    body: JSON.stringify({ name: "Magpie" }),
    signal: AbortSignal.timeout(15000),
  })
  if (!res.ok) {
    await res.body?.cancel?.().catch(() => {})
    throw new Error(`Pascal answered HTTP ${res.status} creating a project`)
  }
  const body = await res.json().catch(() => null)
  const project = body?.project ?? body
  const id = idOf(project)
  if (!id) throw new Error("Pascal created no project")
  return { projectId: id, projectName: project.name || "Magpie" }
}

async function sameAccount(fetchImpl, header, user, { userId, email, projectId }) {
  if (userId) return user.id === userId
  if (email && typeof user.email === "string" && user.email) {
    return user.email.toLowerCase() === email.toLowerCase()
  }
  if (!projectId) return false
  const projects = await listCookieProjects(fetchImpl, header).catch(() => [])
  return projects.some((p) => p?.projectId === projectId || p?.id === projectId)
}

export async function browserSession(
  fetchImpl,
  {
    platform = process.platform,
    home = os.homedir(),
    keyOf = browserKey,
    now = Date.now,
    preferredProjectId = "",
    strictPreferred = false,
    expect,
  } = {},
) {
  const nowMs = typeof now === "function" ? now() : now
  const candidates = await browserCookieCandidates({ platform, home, keyOf, now: nowMs })
  if (!candidates.length) {
    throw new Error(
      "No editor.pascal.app sign-in was found in Chrome / Chromium / Edge / Brave / Arc / Vivaldi; sign in there once or paste the session cookie manually.",
    )
  }
  let lastError = ""
  const tried = new Set()
  for (const c of candidates) {
    if (tried.has(c.value)) continue
    tried.add(c.value)
    const header = cookieHeader(c.value)
    let res
    try {
      res = await fetchImpl(`${SITE}/api/auth/get-session`, {
        headers: { cookie: header, accept: "application/json" },
        signal: AbortSignal.timeout(15000),
      })
    } catch (e) {
      lastError = e?.cause?.code || e?.message || "network error"
      continue
    }
    if (!res.ok) {
      lastError = `HTTP ${res.status}`
      await res.body?.cancel?.().catch(() => {})
      continue
    }
    const session = await res.json().catch(() => null)
    const user = session?.user
    if (!user) {
      lastError = "the browser's sign-in has expired"
      continue
    }
    if (expect && !(await sameAccount(fetchImpl, header, user, expect))) {
      lastError = "the browser is signed in to another Pascal account"
      continue
    }
    let project
    try {
      project = await ensureCookieProject(fetchImpl, header, preferredProjectId, { strictPreferred })
    } catch (e) {
      lastError = e?.message || "failed to verify project"
      continue
    }
    return {
      cookie: c.value,
      browser: c.browser,
      profile: c.profile,
      email: typeof user.email === "string" ? user.email : typeof user.name === "string" ? user.name : "",
      userId: typeof user.id === "string" ? user.id : "",
      ...project,
    }
  }
  throw new Error(`Pascal did not accept the browser's sign-in (${lastError || "unknown error"}); sign in again in the browser.`)
}

// ---- API Key project & workspace resolution ---------------------------------

export async function resolveApiKeyScope(fetchImpl, apiKey, { preferredProjectId = "", preferredWorkspaceId = "", signal } = {}) {
  if (preferredProjectId && preferredWorkspaceId) {
    return { projectId: preferredProjectId, workspaceId: preferredWorkspaceId, projectName: "" }
  }
  const res = await fetchImpl(SCENES_URL, {
    method: "GET",
    headers: { authorization: `Bearer ${apiKey}`, accept: "application/json" },
    signal: signal ?? AbortSignal.timeout(15000),
  })
  if (res.status === 401 || res.status === 403) {
    await res.body?.cancel?.().catch(() => {})
    const err = new Error(`Pascal rejected this API key (HTTP ${res.status})`)
    err.status = res.status
    throw err
  }
  if (!res.ok) {
    await res.body?.cancel?.().catch(() => {})
    const err = new Error(`Pascal answered HTTP ${res.status} listing scenes`)
    err.status = res.status
    throw err
  }
  const data = await res.json().catch(() => null)
  const scenes = Array.isArray(data?.scenes) ? data.scenes : []
  const scene = preferredProjectId
    ? scenes.find((s) => s && (s.projectId === preferredProjectId || s.id === preferredProjectId))
    : scenes[0]

  if (preferredProjectId && !scene && !preferredWorkspaceId) {
    throw new Error(`Project "${preferredProjectId}" was not found for this Pascal API key`)
  }
  const projectId = preferredProjectId || scene?.projectId || scene?.id || ""
  let workspaceId = preferredWorkspaceId
  if (!workspaceId && scene) {
    if (scene.organizationId) workspaceId = `organization:${scene.organizationId}`
    else if (scene.ownerId) workspaceId = `personal:${scene.ownerId}`
  }
  if (!projectId) {
    throw new Error("No Pascal project found for this API key; create a project at https://editor.pascal.app first.")
  }
  return {
    projectId,
    workspaceId,
    projectName: typeof scene?.name === "string" ? scene.name.trim() : "",
  }
}
