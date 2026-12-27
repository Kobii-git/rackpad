import { ValidationError } from "../validation.js";
export interface IntegrationConnectionOptions {
  allowUnencrypted?: boolean;
  autoConfirmProxmoxChanges?: boolean;
}
export function parseIntegrationOptions(value: unknown, provider: string): IntegrationConnectionOptions {
  if (value == null) return {};
  let options: unknown = value;
  if (typeof options === "string") {
    try { options = JSON.parse(options); }
    catch { throw new ValidationError("Invalid integration options.", 422); }
  }
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new ValidationError("Invalid integration options.", 422);
  }
  const result: IntegrationConnectionOptions = {};
  for (const [key, enabled] of Object.entries(options)) {
    if (typeof enabled === "boolean" && provider === "nut" && key === "allowUnencrypted") result.allowUnencrypted = enabled;
    else if (typeof enabled === "boolean" && provider === "proxmox" && key === "autoConfirmProxmoxChanges") {
      result.autoConfirmProxmoxChanges = enabled;
    } else throw new ValidationError("Unsupported integration options.", 422);
  }
  return result;
}
