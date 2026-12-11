import { requireOptionalNativeModule } from "expo";

export type TailnetStatus = {
  readonly state: "stopped" | "starting" | "needsLogin" | "needsApproval" | "running";
  readonly loginUrl?: string;
};

export const tailnet = requireOptionalNativeModule<{
  start(controlURL: string): Promise<void>;
  status(): Promise<TailnetStatus>;
  stop(): Promise<void>;
  discover(): Promise<Array<{ label: string; environmentId: string; routeId: string }>>;
  openRoute(routeId: string): Promise<string>;
  presentationTicket?(origin: string, scope: string, ticket: string): string;
  listenerActive?(origin: string): boolean;
  resume?(longBackground: boolean): Promise<void>;
}>("SunbringerTailnet");
