import type { EnvironmentProbeInput, EnvironmentReport } from "./types";

export async function probeDeploymentEnvironment(_input: EnvironmentProbeInput = {}): Promise<EnvironmentReport> {
  throw new Error("NOT_IMPLEMENTED: probeDeploymentEnvironment");
}
