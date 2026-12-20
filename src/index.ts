import type { Plugin } from "@opencode/plugin";
import { coordinator } from "./runtime.ts";

export default {
  id: "wakacode",
  setup: (context) => coordinator.attach(context),
} satisfies Plugin.Plugin;
