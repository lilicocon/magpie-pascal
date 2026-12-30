// Dual-engine Magpie / OpenCode provider plugin for Pascal Editor.
// Combines:
//   1. Web Scene Assistant (/api/ai/scene, Cookie) -> true streaming for 16 models, images, credits, read-only.
//   2. Official Responses API (/api/v1/responses, API Key) -> true streaming for Architect Pro/High/Medium/Low.
//   3. Clean Saved Automations fallback (API Key only) -> opt-in 16-model coverage without browser cookies.

import {
  browserSession,
  cleanCookie,
  cookieHeader,
  readCredentials,
  resolveApiKeyScope,
} from "./auth.mjs"
import { createAutomationEngine } from "./engine-automation.mjs"
import { createResponsesEngine } from "./engine-responses.mjs"
import { createWebEngine } from "./engine-web.mjs"
import {
  CREDITS_URL,
  PROVIDER_ID,
  SCENES_URL,
  SITE,
  isArchitectModel,
  modelRows,
  normalizeModelId,
} from "./models.mjs"
import { errorResponse } from "./protocol.mjs"

function parseYesNo(raw, defaultValue = true) {
  const s = String(raw ?? "").trim().toLowerCase()
  if (!s) return defaultValue
  if (["n", "no", "false", "0", "off"].includes(s)) return false
  if (["y", "yes", "true", "1", "on"].includes(s)) return true
  return defaultValue
}

async function verifyCookieAndProject(fetchImpl, cookie, projectId) {
  let res
  try {
    res = await fetchImpl(`${CREDITS_URL}?projectId=${encodeURIComponent(projectId)}`, {
      headers: { cookie: cookieHeader(cookie), accept: "application/json" },
      signal: AbortSignal.timeout(15000),
    })
  } catch (e) {
    return { ok: false, error: `Pascal unreachable: ${e?.cause?.code || e?.message || "network error"}` }
  }
  await res.body?.cancel?.().catch(() => {})
  if (res.status === 401 || res.status === 403) {
    return { ok: false, error: `Pascal refused this session cookie (HTTP ${res.status}); sign in again and copy a fresh one.` }
  }
  if (!res.ok) return { ok: false, error: `Pascal answered HTTP ${res.status}` }

  let projectName = ""
  try {
    const sres = await fetchImpl(`${SCENES_URL}?projectId=${encodeURIComponent(projectId)}`, {
      headers: { cookie: cookieHeader(cookie), accept: "application/json" },
      signal: AbortSignal.timeout(15000),
    })
    if (sres.ok) {
      const body = await sres.json().catch(() => null)
      const scene = (body?.scenes ?? []).find((s) => s && (s.projectId === projectId || s.id === projectId))
      if (scene && typeof scene.name === "string") projectName = scene.name.trim()
    } else {
      await sres.body?.cancel?.().catch(() => {})
    }
  } catch {
    // optional display name
  }
  return { ok: true, projectName }
}

export function createPlugin({
  fetchImpl = globalThis.fetch,
  peekMs = 1500,
  heartbeatMs = 10000,
  client,
  browser = {},
  responsesOptions = {},
  automationOptions = {},
} = {}) {
  const handleWeb = createWebEngine({ fetchImpl, peekMs, heartbeatMs })
  const handleResponses = createResponsesEngine({ fetchImpl, heartbeatMs, ...responsesOptions })
  const handleAutomation = createAutomationEngine({ fetchImpl, heartbeatMs, ...automationOptions })
  let renewInFlight = null

  async function renewCookieFromBrowser(auth) {
    if (renewInFlight) return renewInFlight
    const task = (async () => {
      const meta = auth?.metadata ?? {}
      if (!meta.browser) return null
      const creds = readCredentials(auth)
      let session
      try {
        session = await browserSession(fetchImpl, {
          ...browser,
          preferredProjectId: creds.projectId,
          expect: { userId: creds.userId, email: creds.email, projectId: creds.projectId },
        })
      } catch {
        return null
      }
      if (session.cookie === creds.cookie && session.projectId === creds.projectId) return null

      const next = {
        ...auth,
        type: "api",
        key: creds.mode === "hybrid" ? creds.apiKey : session.cookie,
        metadata: {
          ...meta,
          ...(creds.mode === "hybrid" ? { sessionCookie: session.cookie } : {}),
          projectId: session.projectId,
          ...(session.projectName ? { projectName: session.projectName } : {}),
          email: meta.email || session.email || session.projectName || session.projectId,
          ...(session.userId ? { userId: session.userId } : {}),
          browser: session.browser,
        },
      }
      if (typeof client?.auth?.set === "function") {
        try {
          await client.auth.set({ path: { id: PROVIDER_ID }, body: next })
        } catch {
          // retry in memory even if persistence fails
        }
      }
      return next
    })().finally(() => {
      if (renewInFlight === task) renewInFlight = null
    })
    renewInFlight = task
    return task
  }

  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      cfg.provider[PROVIDER_ID] ??= {
        name: "Pascal",
        npm: "@ai-sdk/openai-compatible",
        api: `${SITE}/api/ai`,
        models: modelRows(),
      }
    },

    auth: {
      provider: PROVIDER_ID,
      keysUrl: `${SITE}/settings?view=api-keys`,
      methods: [
        {
          type: "api",
          keyless: true,
          label: "Hybrid: API Key + Web Cookie (All 20 models, true streaming)",
          labels: { zh: "双引擎融合：API Key + 网页 Cookie（20 模型全真流式，推荐）" },
          prompts: [
            {
              type: "password",
              key: "apiKey",
              message: "Pascal API Key (editor.pascal.app/settings?view=api-keys) — drives Architect /api/v1/responses",
              placeholder: "pascal_…",
              validate: (v) => (String(v ?? "").trim() ? undefined : "A Pascal API key is required for hybrid mode"),
            },
            {
              type: "password",
              key: "cookie",
              required: false,
              message:
                "Pascal session cookie (__Secure-better-auth.session_token). Leave empty on macOS/Linux to import automatically from your browser.",
              placeholder: "paste cookie or leave empty for browser import",
            },
            {
              type: "text",
              key: "project",
              required: false,
              message: "Project id (optional, e.g. project_…; auto-detected when omitted)",
              placeholder: "project_…",
            },
            {
              type: "text",
              key: "label",
              required: false,
              message: "Account label in magpie (optional)",
            },
          ],
          async authorize(inputs, ctx) {
            const apiKey = String(inputs?.apiKey ?? "").trim()
            const manualCookie = cleanCookie(inputs?.cookie)
            const requestedProject = String(inputs?.project ?? "").trim() || ctx?.account?.metadata?.projectId || ""
            const label = String(inputs?.label ?? "").trim()
            if (!apiKey) return { type: "failed", error: "A Pascal API key is required" }

            let scope
            try {
              scope = await resolveApiKeyScope(fetchImpl, apiKey, { preferredProjectId: requestedProject })
            } catch (e) {
              return { type: "failed", error: e?.message || String(e) }
            }

            let cookie = manualCookie
            let browserName = ""
            let email = ""
            let userId = ""
            let projectName = scope.projectName

            if (cookie) {
              const check = await verifyCookieAndProject(fetchImpl, cookie, scope.projectId)
              if (!check.ok) return { type: "failed", error: check.error }
              if (check.projectName) projectName = check.projectName
            } else {
              try {
                const s = await browserSession(fetchImpl, {
                  ...browser,
                  preferredProjectId: scope.projectId,
                  strictPreferred: true,
                })
                cookie = s.cookie
                browserName = s.browser
                email = s.email
                userId = s.userId
                if (s.projectName) projectName = s.projectName
              } catch (e) {
                return { type: "failed", error: e?.message || String(e) }
              }
            }

            return {
              type: "success",
              key: apiKey,
              metadata: {
                authMode: "hybrid",
                apiKey,
                sessionCookie: cookie,
                projectId: scope.projectId,
                ...(scope.workspaceId ? { workspaceId: scope.workspaceId } : {}),
                ...(projectName ? { projectName } : {}),
                email: label || email || projectName || scope.projectId,
                ...(userId ? { userId } : {}),
                ...(browserName ? { browser: browserName } : {}),
              },
            }
          },
        },
        {
          type: "api",
          keyless: true,
          label: "Web Cookie (Manual paste — safe, no Keychain)",
          labels: { zh: "网页 Cookie（手动粘贴，不碰系统钥匙串，16 模型真流式）" },
          prompts: [
            {
              type: "password",
              key: "cookie",
              message:
                "Pascal session cookie (editor.pascal.app → DevTools → Application → Cookies → __Secure-better-auth.session_token)",
              placeholder: "session token or Cookie header",
              validate: (v) => (cleanCookie(v) ? undefined : "The session cookie is required"),
            },
            {
              type: "text",
              key: "project",
              message: "Project id (e.g. project_… from /editor/<project id>)",
              placeholder: "project_…",
              validate: (v) => (String(v ?? "").trim() ? undefined : "A project id is required"),
            },
            {
              type: "text",
              key: "label",
              required: false,
              message: "Account label in magpie (optional)",
            },
          ],
          async authorize(inputs) {
            const cookie = cleanCookie(inputs?.cookie)
            const projectId = String(inputs?.project ?? "").trim()
            const label = String(inputs?.label ?? "").trim()
            if (!cookie) return { type: "failed", error: "Pascal needs the session cookie" }
            if (!projectId) return { type: "failed", error: "Pascal needs a project id" }

            const check = await verifyCookieAndProject(fetchImpl, cookie, projectId)
            if (!check.ok) return { type: "failed", error: check.error }

            return {
              type: "success",
              key: cookie,
              metadata: {
                authMode: "web",
                projectId,
                ...(check.projectName ? { projectName: check.projectName } : {}),
                email: label || check.projectName || projectId,
              },
            }
          },
        },
        {
          type: "api",
          keyless: true,
          label: "Web Cookie (Auto-import from local browser)",
          labels: { zh: "网页 Cookie（从本机浏览器自动读取，16 模型真流式）" },
          placeholder: "Click to import",
          async authorize(_inputs, ctx) {
            try {
              const s = await browserSession(fetchImpl, {
                ...browser,
                preferredProjectId: ctx?.account?.metadata?.projectId,
              })
              return {
                type: "success",
                key: s.cookie,
                metadata: {
                  authMode: "web",
                  projectId: s.projectId,
                  ...(s.projectName ? { projectName: s.projectName } : {}),
                  email: s.email || s.projectName || s.projectId,
                  ...(s.userId ? { userId: s.userId } : {}),
                  browser: s.browser,
                },
              }
            } catch (e) {
              return { type: "failed", error: e?.message || String(e) }
            }
          },
        },
        {
          type: "api",
          keyless: true,
          label: "Official API Key only (No cookies / no Keychain)",
          labels: { zh: "纯官方 API Key（不碰 Cookie/钥匙串，支持 Architect + 可选全模型兜底）" },
          prompts: [
            {
              type: "password",
              key: "apiKey",
              message: "Pascal API Key (editor.pascal.app/settings?view=api-keys)",
              placeholder: "pascal_…",
              validate: (v) => (String(v ?? "").trim() ? undefined : "A Pascal API key is required"),
            },
            {
              type: "text",
              key: "project",
              required: false,
              message: "Project id (optional; recommended to isolate a dedicated private project)",
              placeholder: "project_…",
            },
            {
              type: "text",
              key: "automationFallback",
              required: false,
              message:
                "Allow Saved Automations fallback for non-Architect models? Creates magpie-pascal:* automations (yes/no, default: yes)",
              placeholder: "yes",
            },
            {
              type: "text",
              key: "label",
              required: false,
              message: "Account label in magpie (optional)",
            },
          ],
          async authorize(inputs) {
            const apiKey = String(inputs?.apiKey ?? "").trim()
            const requestedProject = String(inputs?.project ?? "").trim()
            const allowAutomationFallback = parseYesNo(inputs?.automationFallback, true)
            const label = String(inputs?.label ?? "").trim()
            if (!apiKey) return { type: "failed", error: "A Pascal API key is required" }

            let scope
            try {
              scope = await resolveApiKeyScope(fetchImpl, apiKey, { preferredProjectId: requestedProject })
            } catch (e) {
              return { type: "failed", error: e?.message || String(e) }
            }

            return {
              type: "success",
              key: apiKey,
              metadata: {
                authMode: "apikey",
                apiKey,
                projectId: scope.projectId,
                ...(scope.workspaceId ? { workspaceId: scope.workspaceId } : {}),
                ...(scope.projectName ? { projectName: scope.projectName } : {}),
                allowAutomationFallback,
                email: label || scope.projectName || scope.projectId,
              },
            }
          },
        },
      ],

      async loader(getAuth) {
        let auth = await getAuth()
        let creds = readCredentials(auth)
        if (!creds.cookie && !creds.apiKey) return {}

        let resolvedScope = null
        const ensureScope = async (signal) => {
          if (creds.projectId && (creds.workspaceId || !creds.apiKey)) {
            return { projectId: creds.projectId, workspaceId: creds.workspaceId }
          }
          if (resolvedScope) return resolvedScope
          if (!creds.apiKey) return { projectId: creds.projectId, workspaceId: "" }
          resolvedScope = await resolveApiKeyScope(fetchImpl, creds.apiKey, {
            preferredProjectId: creds.projectId,
            preferredWorkspaceId: creds.workspaceId,
            signal,
          })
          return resolvedScope
        }

        return {
          baseURL: `${SITE}/api/ai`,
          apiKey: creds.apiKey || creds.cookie,
          fetch: async (_input, init = {}) => {
            let body = {}
            try {
              body = JSON.parse(init?.body ?? "{}")
            } catch {
              return errorResponse(400, "Invalid JSON request body.", { type: "invalid_request_error" })
            }

            const requestedModel = typeof body?.model === "string" ? body.model : ""
            const model = normalizeModelId(requestedModel)
            if (!model) {
              return errorResponse(400, "Request is missing a model id.", { type: "invalid_request_error" })
            }

            // Route 1: Official Architect models -> /api/v1/responses (requires API Key).
            if (isArchitectModel(model)) {
              if (!creds.apiKey) {
                return errorResponse(
                  400,
                  `Model "${model}" requires a Pascal API Key (/api/v1/responses). Sign in with Hybrid or Official API Key mode.`,
                  { type: "invalid_request_error", code: "api_key_required" },
                )
              }
              let scope
              try {
                scope = await ensureScope(init?.signal)
              } catch (e) {
                const st = Number.isInteger(e?.status) ? e.status : 400
                const extra = st === 401 || st === 403 ? { type: "authentication_error", code: "invalid_api_key" } : {}
                return errorResponse(st, e?.message || "Failed to resolve Pascal project for API key.", extra)
              }
              return handleResponses({
                body,
                model,
                requestedModel: requestedModel || model,
                apiKey: creds.apiKey,
                projectId: scope.projectId,
                signal: init?.signal,
              })
            }

            // Route 2: Chat models -> prefer Web Scene API when cookie is present (true streaming, zero pollution).
            if (creds.cookie) {
              if (!creds.projectId) {
                return errorResponse(400, "Missing Pascal projectId for web session.", { type: "invalid_request_error" })
              }
              return handleWeb({
                body,
                model,
                cookieHdr: cookieHeader(creds.cookie),
                projectId: creds.projectId,
                signal: init?.signal,
                onAuthExpired: async (failedHeader) => {
                  const currentHeader = cookieHeader(creds.cookie)
                  if (failedHeader && currentHeader && currentHeader !== failedHeader) {
                    return { cookieHeader: currentHeader, projectId: creds.projectId }
                  }
                  const renewed = await renewCookieFromBrowser(auth)
                  if (!renewed) return null
                  auth = renewed
                  creds = readCredentials(renewed)
                  return { cookieHeader: cookieHeader(creds.cookie), projectId: creds.projectId }
                },
              })
            }

            // Route 3: API Key-only fallback -> clean self-contained Saved Automations engine.
            if (creds.apiKey) {
              if (!creds.allowAutomationFallback) {
                return errorResponse(
                  400,
                  `Model "${model}" is not on Pascal's public /api/v1/responses endpoint. Enable Saved Automations fallback or sign in with Web Cookie / Hybrid mode.`,
                  { type: "invalid_request_error", code: "automation_fallback_disabled" },
                )
              }
              let scope
              try {
                scope = await ensureScope(init?.signal)
              } catch (e) {
                const st = Number.isInteger(e?.status) ? e.status : 400
                const extra = st === 401 || st === 403 ? { type: "authentication_error", code: "invalid_api_key" } : {}
                return errorResponse(st, e?.message || "Failed to resolve Pascal project/workspace for API key.", extra)
              }
              return handleAutomation({
                body,
                model,
                apiKey: creds.apiKey,
                projectId: scope.projectId,
                workspaceId: scope.workspaceId,
                signal: init?.signal,
              })
            }

            return errorResponse(401, "No Pascal credentials configured.", { type: "authentication_error" })
          },
        }
      },

      async usage(getAuth) {
        const auth = await getAuth()
        const creds = readCredentials(auth)
        if (!creds.cookie && !creds.apiKey) return {}

        const readCredits = (headers, pid) =>
          fetchImpl(`${CREDITS_URL}?projectId=${encodeURIComponent(pid)}`, {
            headers: { ...headers, accept: "application/json" },
            signal: AbortSignal.timeout(15000),
          })

        let projectId = creds.projectId
        if (!projectId && creds.apiKey) {
          try {
            const scope = await resolveApiKeyScope(fetchImpl, creds.apiKey)
            projectId = scope.projectId
          } catch (e) {
            return { error: e?.message || "Failed to resolve Pascal project", windows: [] }
          }
        }

        let res
        try {
          if (creds.cookie) {
            res = await readCredits({ cookie: cookieHeader(creds.cookie) }, projectId)
            if (res.status === 401 || res.status === 403) {
              const renewed = await renewCookieFromBrowser(auth)
              if (renewed) {
                await res.body?.cancel?.().catch(() => {})
                const nextCreds = readCredentials(renewed)
                projectId = nextCreds.projectId || projectId
                res = await readCredits({ cookie: cookieHeader(nextCreds.cookie) }, projectId)
              }
            }
          } else {
            res = await readCredits({ authorization: `Bearer ${creds.apiKey}` }, projectId)
          }
        } catch (e) {
          return { error: `Pascal unreachable: ${e?.cause?.code || e?.message || "network error"}`, windows: [] }
        }

        if (res.status === 401 || res.status === 403) {
          await res.body?.cancel?.().catch(() => {})
          if (!creds.cookie) {
            return {
              plan: "Pascal (API Key)",
              user: creds.projectName || projectId || undefined,
              error: "Credits endpoint requires a Web session cookie (switch to Hybrid mode to view balance in magpie).",
              windows: [],
            }
          }
          return { error: `Pascal refused this session cookie (HTTP ${res.status}); sign in again.`, signIn: "expired", windows: [] }
        }
        if (!res.ok) {
          await res.body?.cancel?.().catch(() => {})
          return { error: `Pascal answered HTTP ${res.status}`, windows: [] }
        }

        const d = await res.json().catch(() => null)
        const total = Number(d?.total)
        const rounded = Number.isFinite(total) ? Math.round(total * 100) / 100 : undefined
        return {
          plan: creds.mode === "hybrid" ? "Pascal (Hybrid)" : creds.cookie ? "Pascal (Web)" : "Pascal (API Key)",
          user: creds.projectName || projectId || undefined,
          windows: [
            {
              name: "Credits",
              ...(rounded !== undefined ? { balance: rounded, unit: "credits", display: `${rounded} credits left` } : {}),
            },
          ],
        }
      },
    },

    provider: {
      id: PROVIDER_ID,
      async models(provider) {
        return { ...provider.models, ...modelRows() }
      },
    },
  }
}
