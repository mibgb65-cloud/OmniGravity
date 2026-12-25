import type { DeploymentDiagnosis, DeploymentIssue, DeploymentProbe } from "./types";

export function diagnoseDeployment(probe: DeploymentProbe): DeploymentDiagnosis {
  const issues: DeploymentIssue[] = [];
  if (probe.volumeWritable === false) {
    issues.push({
      code: "volume_not_writable",
      severity: "error",
      detect: "检测：/config 持久卷不可写，或卷目录属主不是 UID 65532。",
      repair: "修复：确认命名卷挂载到 /config，将卷目录属主调整为 UID 65532 并赋予该用户可写权限，然后重建容器。",
      disable: "停用：停止容器并移除可写卷挂载，修复权限前不要启动插件写入。",
    });
  }
  if (probe.bunAvailable === false) {
    issues.push({
      code: "runtime_missing",
      severity: "error",
      detect: "检测：容器内缺少 Bun 运行时，或 bun 命令不可执行。",
      repair: "修复：改用包含 Bun 的固定 Magpie 镜像标签，或按镜像说明安装 Bun 后重启容器。",
      disable: "停用：停用插件加载并回滚到上一固定镜像版本。",
    });
  }
  if (probe.managementPortProtected === false) {
    issues.push({
      code: "management_port_unprotected",
      severity: "error",
      detect: "检测：管理端口未受保护，可能对公网或容器外直接暴露。",
      repair: "修复：仅监听容器内部或受保护的管理通道，使用反向代理认证与防火墙限制来源，不公开裸露管理面板。",
      disable: "停用：关闭管理端口映射并停止插件管理接口。",
    });
  }
  if (
    probe.imageDigest !== undefined &&
    probe.expectedImageDigest !== undefined &&
    probe.imageDigest !== probe.expectedImageDigest
  ) {
    issues.push({
      code: "image_digest_mismatch",
      severity: "error",
      detect: "检测：当前镜像摘要与已验收的固定版本摘要不一致。",
      repair: "修复：拉取并核对固定版本镜像摘要，重新执行宿主契约测试与隔离冒烟后再切换。",
      disable: "停用：保留已验证镜像摘要，停止使用未验证镜像。",
    });
  }
  if (probe.runningAsRoot === true) {
    issues.push({
      code: "runtime_running_as_root",
      severity: "warn",
      detect: "检测：容器以 root 身份运行。",
      repair: "修复：改用非 root 用户 UID 65532 运行容器并确认 /config 卷权限。",
      disable: "停用：停止 root 容器并恢复非 root 运行配置。",
    });
  }
  if (probe.callbackPortPublic === true) {
    issues.push({
      code: "callback_port_public",
      severity: "error",
      detect: "检测：回调端口或回环端口对公网公开。",
      repair: "修复：移除公开端口映射，仅在容器内使用 127.0.0.1 临时回环监听，并通过受保护登录面板回填回调地址。",
      disable: "停用：停止公开回调端口并取消端口映射。",
    });
  }
  return { ok: issues.length === 0, issues };
}
