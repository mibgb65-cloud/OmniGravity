import type { DockerAdapter, RollbackInput, RollbackReport } from "./types";

export async function rollbackDeployment(
  _input: RollbackInput,
  _adapter?: DockerAdapter,
): Promise<RollbackReport> {
  throw new Error("NOT_IMPLEMENTED: rollbackDeployment");
}
