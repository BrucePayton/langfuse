import { env } from "@/src/env.mjs";

import type { McpFeatureModule } from "../tools";
import { getMonitorTool, handleGetMonitor } from "./tools/getMonitor";
import { listMonitorsTool, handleListMonitors } from "./tools/listMonitors";
import {
  handleSetMonitorStatus,
  setMonitorStatusTool,
} from "./tools/setMonitorStatus";

export const monitorsFeature = {
  name: "alerts",
  description:
    "Inspect and manage alert status in the current Langfuse project",
  tools: [
    { definition: listMonitorsTool, handler: handleListMonitors },
    { definition: getMonitorTool, handler: handleGetMonitor },
    { definition: setMonitorStatusTool, handler: handleSetMonitorStatus },
  ],
  isEnabled: async () => env.LANGFUSE_MIGRATION_V4_WRITE_MODE !== "legacy",
} as const satisfies McpFeatureModule;
