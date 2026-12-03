import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readStorageStatus } from "@/src/features/mcp/server/storage/status";
import { storageFeature } from "@/src/features/mcp/server/storage";
import { mockServerContext } from "../mcp-helpers";

vi.hoisted(() => {
  process.env.LANGFUSE_STORAGE_MONITOR_PROJECT_ID = "operations-project";
});

const now = Date.parse("2026-12-03T01:00:00Z");

describe("MCP storage status", () => {
  let directory: string;
  let path: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "langfuse-storage-"));
    path = join(directory, "status.json");
  });

  afterEach(async () => {
    await rm(directory, { recursive: true });
  });

  async function writeSample(usedBytes: number, projectBytes: number) {
    await writeFile(
      path,
      JSON.stringify({
        sampledAt: new Date(now).toISOString(),
        thresholdPercent: 50,
        filesystems: [
          {
            volumes: ["langfuse_postgres_data"],
            capacityBytes: 1000,
            usedBytes,
            projectBytes,
            mountpoint: "/private/path",
          },
        ],
      }),
    );
  }

  it("alerts only at the exact threshold and returns no host paths", async () => {
    await writeSample(499, 300);
    expect(await readStorageStatus(path, now)).toMatchObject({ status: "ok" });
    await writeSample(500, 300);
    expect(await readStorageStatus(path, now)).toMatchObject({
      status: "alert",
      filesystems: [{ usedPercent: 50, alertReasons: ["filesystem_usage"] }],
    });
    await writeSample(600, 500);
    const status = await readStorageStatus(path, now);
    expect(status).toMatchObject({
      status: "alert",
      filesystems: [
        {
          projectPercent: 50,
          alertReasons: ["filesystem_usage", "project_volume_usage"],
        },
      ],
    });
    expect(JSON.stringify(status)).not.toContain("/private/path");
  });

  it("distinguishes missing, malformed and stale samples", async () => {
    expect(await readStorageStatus(path, now)).toEqual({
      status: "unavailable",
    });
    await writeFile(path, "invalid-json");
    expect(await readStorageStatus(path, now)).toEqual({
      status: "unavailable",
    });
    await writeSample(600, 500);
    expect(await readStorageStatus(path, now + 31 * 60 * 1000)).toMatchObject({
      status: "stale",
    });
  });

  it("restricts the tool to external keys for the configured operator project", () => {
    const context = { ...mockServerContext(), projectId: "operations-project" };
    expect(storageFeature.isEnabled(context)).toBe(true);
    expect(
      storageFeature.isEnabled({ ...context, projectId: "another-project" }),
    ).toBe(false);
    expect(
      storageFeature.isEnabled({
        ...context,
        inAppAgent: { permissions: "read" },
      }),
    ).toBe(false);
  });
});
