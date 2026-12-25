import type { DockerAdapter, RebuildReport } from "./types";

export interface RebuildCheckOptions {
  image: string;
  volumeName: string;
  pluginDir: string;
  expectedSettings?: Record<string, unknown>;
  expectedIdentity?: string;
}

export async function runContainerRebuildCheck(
  _options: RebuildCheckOptions,
  _adapter: DockerAdapter,
): Promise<RebuildReport> {
  throw new Error("NOT_IMPLEMENTED: runContainerRebuildCheck");
}
