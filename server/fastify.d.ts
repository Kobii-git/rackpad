import type { MachinePrincipal } from "./lib/machine-access.js";
import 'fastify'
import type { AuthUser } from './lib/auth.js'
import type { LabAccessEntry } from './lib/lab-access.js'
import type { McpTokenAccess } from './lib/mcp-tokens.js'
import type {
  RouteAuthorization,
  RouteAuthorizationInventoryEntry,
} from './route-authorization.js'

declare module 'fastify' {
  interface FastifyRequest {
    authUser: AuthUser | null
    sessionId: string | null
    labAccess: LabAccessEntry[] | null
    mcpAuth: McpTokenAccess | null
    machineAuth: MachinePrincipal | null
  }

  interface FastifyContextConfig {
    authorization?: RouteAuthorization
  }

  interface FastifyInstance {
    routeAuthorizationInventory: RouteAuthorizationInventoryEntry[]
  }
}
