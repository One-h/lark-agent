import type { AdapterCapabilities, AdapterCapabilityModes, EngineCatalogEntry } from "./executionEngines.js";

export const codexAdapterCapabilities: AdapterCapabilities = {
  imageInput: true,
  mcpServers: true,
  sameTurnSteer: true,
  nativeApproval: true,
  restrictedSandbox: true,
  reasoningEffort: true,
  sessionResume: true,
  structuredOutput: true
};

export const codexCapabilityModes: AdapterCapabilityModes = {
  imageInput: "native",
  mcpServers: "native",
  sameTurnSteer: "native",
  nativeApproval: "native",
  restrictedSandbox: "native",
  reasoningEffort: "native",
  sessionResume: "native",
  structuredOutput: "native"
};

export function codexEngineCatalogEntry(options: {
  models: readonly string[];
  available: boolean;
  detail?: string;
}): EngineCatalogEntry {
  return {
    id: "codex",
    label: "Codex",
    driverKind: "codex-app-server",
    models: options.models,
    capabilities: codexAdapterCapabilities,
    capabilityModes: codexCapabilityModes,
    available: options.available,
    builtin: true,
    ...(options.detail ? { detail: options.detail } : {})
  };
}
