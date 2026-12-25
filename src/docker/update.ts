import type { ImageUpdateDecision, ImageUpdateInput } from "./types";

export function evaluateImageUpdate(input: ImageUpdateInput): ImageUpdateDecision {
  const same =
    input.candidateVersion === input.currentVersion && input.candidateDigest === input.currentDigest;
  if (same) {
    return {
      action: "keep-verified",
      version: input.currentVersion,
      digest: input.currentDigest,
      platform: input.platform,
      reasons: ["候选版本与摘要同已验证版本一致，保持现状"],
      rerun: [],
      autoChangedVps: false,
    };
  }
  const candidateBase = {
    version: input.candidateVersion,
    digest: input.candidateDigest,
    platform: input.platform,
  };
  const rerun = [
    "重新执行宿主契约测试 (host contract)",
    "重新执行隔离容器冒烟 (isolated smoke)",
  ];
  if (input.hostContractPassed === true && input.smokePassed === true) {
    return {
      action: "adopt",
      version: input.candidateVersion,
      digest: input.candidateDigest,
      platform: input.platform,
      candidate: { ...candidateBase, status: "verified" },
      reasons: ["候选镜像通过宿主契约测试与隔离冒烟，可人工采纳"],
      rerun: [],
      autoChangedVps: false,
    };
  }
  if (input.hostContractPassed === false || input.smokePassed === false) {
    return {
      action: "keep-verified",
      version: input.currentVersion,
      digest: input.currentDigest,
      platform: input.platform,
      candidate: { ...candidateBase, status: "rejected" },
      reasons: ["候选镜像未通过验收，沿用已验证版本"],
      rerun,
      autoChangedVps: false,
    };
  }
  return {
    action: "pending-verification",
    version: input.currentVersion,
    digest: input.currentDigest,
    platform: input.platform,
    candidate: { ...candidateBase, status: "pending" },
    reasons: ["候选镜像版本或摘要变化，保留已验证版本并等待重新验证"],
    rerun,
    autoChangedVps: false,
  };
}
