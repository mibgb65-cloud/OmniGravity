import type { DockerAdapter, DockerSmokePlan, DockerSmokeReport } from "./types";

export async function runDockerSmoke(_plan: DockerSmokePlan, _adapter: DockerAdapter): Promise<DockerSmokeReport> {
  throw new Error("NOT_IMPLEMENTED: runDockerSmoke");
}
