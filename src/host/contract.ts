import type { HostCapabilities, HostCompatibility } from "../types";

export function inspectHostCompatibility(_capabilities: HostCapabilities): HostCompatibility {
  throw new Error("NOT_IMPLEMENTED: inspectHostCompatibility");
}

export function assertHostCompatible(_capabilities: HostCapabilities): void {
  throw new Error("NOT_IMPLEMENTED: assertHostCompatible");
}
