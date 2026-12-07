import { createHash, timingSafeEqual } from "node:crypto";
import type { NextApiRequest, NextApiResponse } from "next";
import { env } from "@/src/env.mjs";
import { shadowAuth } from "@/src/features/public-api/server/shadowAuth";
import { hasProjectAccess } from "@/src/features/rbac/utils/checkProjectAccess";
import { getServerAuthSession } from "@/src/server/auth";

type OpsInspectAuthResult =
  | {
      authorized: true;
      mode: "token" | "api_key" | "session";
      operatorProjectId: string | null;
    }
  | {
      authorized: false;
      status: 401 | 403;
      message: string;
    };

function safeEqualToken(provided: string, expected: string): boolean {
  const left = createHash("sha256").update(provided, "utf8").digest();
  const right = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(left, right);
}

function isOpsInspectEnabled(): boolean {
  if (env.NEXT_PUBLIC_LANGFUSE_CLOUD_REGION) {
    return false;
  }
  return Boolean(
    env.LANGFUSE_STORAGE_MONITOR_PROJECT_ID || env.LANGFUSE_INSPECT_TOKEN,
  );
}

export async function authorizeOpsInspectRequest(
  req: NextApiRequest,
  res: NextApiResponse,
): Promise<OpsInspectAuthResult> {
  if (!isOpsInspectEnabled()) {
    return {
      authorized: false,
      status: 403,
      message:
        "Inspect 未启用：请在自托管服务端配置 LANGFUSE_STORAGE_MONITOR_PROJECT_ID 或 LANGFUSE_INSPECT_TOKEN。",
    };
  }

  const operatorProjectId = env.LANGFUSE_STORAGE_MONITOR_PROJECT_ID ?? null;
  const configuredToken = env.LANGFUSE_INSPECT_TOKEN;
  const headerTokenRaw = req.headers["x-inspect-token"];
  const headerToken = Array.isArray(headerTokenRaw)
    ? headerTokenRaw[0]
    : headerTokenRaw;

  if (configuredToken && headerToken) {
    if (safeEqualToken(headerToken.trim(), configuredToken)) {
      return {
        authorized: true,
        mode: "token",
        operatorProjectId,
      };
    }
    return {
      authorized: false,
      status: 401,
      message: "X-Inspect-Token 口令无效。",
    };
  }

  if (operatorProjectId && req.headers.authorization?.startsWith("Basic ")) {
    const authResult = await shadowAuth({
      req,
      action: "project:read",
      allowedAccessLevels: ["project"],
      allowInAppAgentKey: false,
    });
    if (
      authResult.success &&
      authResult.scope.accessLevel === "project" &&
      authResult.scope.projectId === operatorProjectId
    ) {
      return {
        authorized: true,
        mode: "api_key",
        operatorProjectId,
      };
    }
    return {
      authorized: false,
      status: 401,
      message:
        "API Key 无效，或不属于配置的运维监控项目（LANGFUSE_STORAGE_MONITOR_PROJECT_ID）。",
    };
  }

  if (operatorProjectId) {
    const session = await getServerAuthSession({ req, res });
    if (
      session &&
      hasProjectAccess({
        session,
        projectId: operatorProjectId,
        scope: "project:read",
      })
    ) {
      return {
        authorized: true,
        mode: "session",
        operatorProjectId,
      };
    }
  }

  return {
    authorized: false,
    status: 401,
    message: configuredToken
      ? "需要认证：请登录具备运维项目权限的 Langfuse 账号，或提供有效的 X-Inspect-Token 口令。"
      : "需要认证：请先登录具备运维项目（LANGFUSE_STORAGE_MONITOR_PROJECT_ID）读取权限的 Langfuse 账号。",
  };
}
