import type { NextApiRequest, NextApiResponse } from "next";
import { z } from "zod";
import { authorizeOpsInspectRequest } from "@/src/features/ops-inspect/server/auth";
import { InspectBusyError } from "@/src/features/ops-inspect/server/concurrency";
import {
  getOpsOverview,
  getOpsProjectAlerts,
  getOpsQueues,
  getOpsStorageStatus,
} from "@/src/features/ops-inspect/server/service";
import { logger } from "@langfuse/shared/src/server";

const SectionSchema = z.enum(["overview", "storage", "queues", "alerts"]);

const QueuesQuerySchema = z.object({
  state: z.enum(["all", "active", "problem"]).optional().default("all"),
  q: z.string().max(120).optional().default(""),
  full: z
    .enum(["true", "false", "1", "0"])
    .optional()
    .transform((v) => v === "true" || v === "1"),
  limit: z.coerce.number().int().min(1).max(200).optional().default(100),
});

const OverviewQuerySchema = z.object({
  full: z
    .enum(["true", "false", "1", "0"])
    .optional()
    .transform((v) => v === "true" || v === "1"),
});

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse,
) {
  res.setHeader("Cache-Control", "no-store");

  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({ detail: "Method Not Allowed" });
  }

  const parsedSection = SectionSchema.safeParse(req.query.section);
  if (!parsedSection.success) {
    return res.status(404).json({ detail: "Unknown inspect section" });
  }

  const auth = await authorizeOpsInspectRequest(req, res);
  if (!auth.authorized) {
    return res.status(auth.status).json({ detail: auth.message });
  }

  try {
    const section = parsedSection.data;
    if (section === "overview") {
      const query = OverviewQuerySchema.safeParse(req.query);
      if (!query.success) {
        return res.status(400).json({ detail: "Invalid query parameters" });
      }
      return res
        .status(200)
        .json(await getOpsOverview({ full: query.data.full }));
    }

    if (section === "storage") {
      return res.status(200).json(
        await getOpsStorageStatus({
          includeDatabaseBreakdown: true,
          includeHistory: true,
        }),
      );
    }

    if (section === "queues") {
      const query = QueuesQuerySchema.safeParse(req.query);
      if (!query.success) {
        return res
          .status(400)
          .json({ detail: "Invalid queue query parameters" });
      }
      return res.status(200).json(
        await getOpsQueues({
          state: query.data.state,
          search: query.data.q,
          full: query.data.full,
          limit: query.data.limit,
        }),
      );
    }

    return res.status(200).json(
      await getOpsProjectAlerts({
        projectId: auth.operatorProjectId ?? undefined,
      }),
    );
  } catch (error) {
    if (error instanceof InspectBusyError) {
      res.setHeader("Retry-After", String(error.retryAfterSeconds));
      return res.status(429).json({ detail: "Inspect 查询繁忙，请稍后再试。" });
    }
    logger.error("Ops inspect endpoint failed", error);
    return res.status(500).json({ detail: "Inspect 内部查询失败。" });
  }
}
