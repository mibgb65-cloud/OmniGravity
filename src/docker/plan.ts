import type { DockerSmokePlan } from "./types";

export interface DockerSmokePlanOptions {
  image?: string;
  pluginDir?: string;
  volumeName?: string;
  healthCheckUrl?: string;
}

export function createDockerSmokePlan(_options: DockerSmokePlanOptions = {}): DockerSmokePlan {
  throw new Error("NOT_IMPLEMENTED: createDockerSmokePlan");
}
