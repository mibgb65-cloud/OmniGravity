export interface DockerImageInfo {
  image: string;
  digest: string;
  platforms: string[];
  uid?: number;
  hasBun?: boolean;
}

export interface ContainerMount {
  source: string;
  target: string;
  readOnly?: boolean;
}

export interface ContainerExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface ContainerHandle {
  id: string;
  baseUrl?: string;
  exec(command: string[]): Promise<ContainerExecResult>;
  logs(): Promise<string>;
  stop(): Promise<void>;
}

export interface ContainerEvidence {
  containerId: string;
  network: string;
  volume: string;
  loopbackPort: number;
  pluginReadOnly: boolean;
  uid: number;
  isolated: boolean;
  simulatedUpstream: boolean;
  externalTraffic: string[];
  externalDependencies: string[];
}

export interface DockerAdapter {
  inspectImage(image: string): Promise<DockerImageInfo>;
  // 只能由隔离模拟端提供代次计数，禁止回传凭据、请求正文或原始配置文件。
  mockObservation?(id: string): Promise<{
    containerId: string; subject: string; settings: unknown;
    generation: number; refreshes: number; usedGeneration: number;
  }>;
  runContainer(input: {
    name: string;
    network: string;
    internalNetwork: true;
    publish: "127.0.0.1::3425";
    image: string;
    mounts: ContainerMount[];
    env?: Record<string, string>;
    command?: string[];
    privileged?: boolean;
    user?: string;
    entrypoint?: string[];
  }): Promise<ContainerHandle>;
  removeContainer(id: string): Promise<void>;
  probeHttp(url: string, init?: RequestInit): Promise<{ status: number; body?: string }>;
  createVolume?(name: string): Promise<void>;
  backupVolume?(name: string, id: string): Promise<void>;
  // 必须独占创建新卷；目标已存在时拒绝，不得覆盖。
  restoreVolume?(name: string, backupId: string): Promise<void>;
  chownVolume?(name: string, uid: number): Promise<void>;
  containerEvidence?(containerId: string): Promise<ContainerEvidence | undefined>;
}

export interface DockerSmokePlan {
  image: string;
  pluginMount: { source: string; target: string; readOnly: true };
  configVolume: { name: string; target: "/config" };
  runAsUid: 65532;
  healthCheckUrl?: string;
  steps: Array<{ id: string; description: string; expect: string }>;
  forbidden: string[];
}

export interface DockerSmokeCheck {
  name: string;
  ok: boolean;
  detail?: string;
}

export interface DockerSmokeReport {
  ok: boolean;
  image: string;
  digest: string;
  checks: DockerSmokeCheck[];
  steps: {
    load?: boolean;
    health?: boolean;
    login?: boolean;
    models?: boolean;
    quota?: boolean;
    json?: boolean;
    sse?: boolean;
    toolsTwoRounds?: boolean;
  };
  externalTraffic: string[];
  blocked?: string;
}

export interface RebuildReport {
  ok: boolean;
  settingsRestored: boolean;
  identityRestored: boolean;
  refreshWorked: boolean;
  inferenceWorked: boolean;
  externalDependencies: string[];
  checks: DockerSmokeCheck[];
}

export interface DeploymentProbe {
  volumeWritable?: boolean;
  bunAvailable?: boolean;
  managementPortProtected?: boolean;
  imageDigest?: string;
  expectedImageDigest?: string;
  runningAsRoot?: boolean;
  callbackPortPublic?: boolean;
}

export interface DeploymentIssue {
  code: string;
  severity: "error" | "warn";
  detect: string;
  repair: string;
  disable: string;
}

export interface DeploymentDiagnosis {
  ok: boolean;
  issues: DeploymentIssue[];
}

export interface RollbackInput {
  currentVersion: string;
  previousVersion: string;
  volumeBackupId?: string;
  healthCheck: () => Promise<boolean>;
}

export interface RollbackReport {
  ok: boolean;
  restoredVersion?: string;
  restoredBackup?: boolean;
  healthCheckPassed: boolean;
  steps: string[];
  error?: string;
}

export interface EnvironmentProbeInput {
  commandExists?: (name: string) => boolean;
  dockerInfo?: () => Promise<boolean>;
  bunVersion?: () => Promise<string | null>;
  imagePresent?: (image: string) => Promise<boolean>;
  isolatedNetwork?: () => Promise<boolean>;
}

export interface EnvironmentReport {
  dockerCli: boolean;
  dockerEngine: boolean;
  bun: string | null;
  imagePresent: boolean;
  isolatedNetwork: boolean;
  blockedCases: string[];
  reports: {
    unit: "separate";
    simulatedHost: "separate";
    realHostSmoke: "separate";
    realUpstream: "separate";
  };
  notes: string[];
}

export interface ImageUpdateInput {
  currentVersion: string;
  currentDigest: string;
  candidateVersion: string;
  candidateDigest: string;
  platform: string;
  hostContractPassed?: boolean;
  smokePassed?: boolean;
}

export interface ImageUpdateDecision {
  action: "keep-verified" | "pending-verification" | "adopt";
  version: string;
  digest: string;
  platform?: string;
  candidate?: {
    version: string;
    digest: string;
    platform: string;
    status: "pending" | "verified" | "rejected";
  };
  reasons: string[];
  rerun: string[];
  autoChangedVps: false;
}
