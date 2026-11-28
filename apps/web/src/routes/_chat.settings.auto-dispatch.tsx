import { createFileRoute } from "@tanstack/react-router";
import { AutoDispatchSettingsPanel } from "../components/settings/AutoDispatchSettings";

export const Route = createFileRoute("/_chat/settings/auto-dispatch")({
  component: AutoDispatchSettingsPanel,
});
