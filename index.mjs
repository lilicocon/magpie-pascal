// Magpie / OpenCode provider plugin entry point.
// IMPORTANT: Magpie calls every exported function as a plugin, so PascalPlugin
// MUST remain the sole exported function; internals are exposed via `_internal`.

import * as auth from "./src/auth.mjs"
import * as automation from "./src/engine-automation.mjs"
import * as responses from "./src/engine-responses.mjs"
import * as web from "./src/engine-web.mjs"
import * as models from "./src/models.mjs"
import { createPlugin } from "./src/plugin.mjs"
import * as protocol from "./src/protocol.mjs"
import * as tools from "./src/tools.mjs"

export const PascalPlugin = async (input = {}) => createPlugin({ client: input?.client })

export const _internal = {
  createPlugin,
  ...models,
  ...auth,
  ...tools,
  ...protocol,
  ...web,
  ...responses,
  ...automation,
}
