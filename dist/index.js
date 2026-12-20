import { coordinator } from "./runtime.js";
export default {
    id: "wakacode",
    setup: (context) => coordinator.attach(context),
};
