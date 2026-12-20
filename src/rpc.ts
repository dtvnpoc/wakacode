import type { Rpc } from "@opencode/plugin/rpc";
import type { Status } from "./status.ts";
export type WakaCodeStatus = Status;
export const WakaCode = {
  id: "wakacode", methods: { status: {
    input: { type: "object", additionalProperties: false },
    output: { type: "object", additionalProperties: false,
      properties: {
        tracking: { type: "string", enum: ["starting", "disabled", "ready", "error"] },
        delivery: { type: "string", enum: ["idle", "syncing", "synced", "retrying"] },
        pending: { type: "integer" }, lastSync: { type: ["integer", "null"] }, project: { type: ["string", "null"] },
        todaySeconds: { type: ["number", "null"] }, todayState: { type: "string", enum: ["loading", "ready", "unavailable", "stale"] },
        todayUpdatedAt: { type: ["integer", "null"] },
        models: { type: "array", items: { type: "object", additionalProperties: false, properties: { name: { type: "string" }, steps: { type: "integer" } }, required: ["name", "steps"] } },
      },
      required: ["tracking", "delivery", "pending", "lastSync", "project", "todaySeconds", "todayState", "todayUpdatedAt", "models"],
    },
  } }, events: {},
} as const satisfies Rpc.PortableDefinition;
