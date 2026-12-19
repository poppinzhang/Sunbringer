import { useGT } from "gt-react-native";
import type { ReactNode } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { PairingInputRow } from "./PairingInputRow";
import type { TailnetService, TailnetSetup } from "./useTailnetSetup";

const HEADSCALE_EXAMPLE = "https://headscale.example.com";
// Cross-account discovery tag and service port (modules/sunbringer-tailnet/go/discovery.go).
const SERVICE_TAG = "tag:sunbringer";
const SERVICE_PORT = "3773";

function Card(props: { readonly title: string; readonly children: ReactNode }) {
  return (
    <View collapsable={false} className="gap-2">
      <Text className="px-4 text-sm font-t3-medium text-foreground-muted">{props.title}</Text>
      <View
        collapsable={false}
        className="overflow-hidden rounded-[26px] border-continuous bg-grouped-card"
      >
        {props.children}
      </View>
    </View>
  );
}

function CardNote(props: { readonly danger?: boolean; readonly children: string }) {
  return (
    <Text
      accessibilityLiveRegion="polite"
      className={
        props.danger
          ? "px-4 text-sm leading-normal text-danger-foreground"
          : "px-4 text-sm leading-normal text-foreground-muted"
      }
    >
      {props.children}
    </Text>
  );
}

/**
 * Turns the app's own Tailscale node on and off and offers the environments it finds. Choosing
 * one only names the pairing target; the form still sends the code when the user connects.
 */
export function TailnetSection(props: {
  readonly tailnet: TailnetSetup;
  /** What the form can pair with here, already narrowed to the environment it is for. */
  readonly services: ReadonlyArray<TailnetService>;
  /** The form adds a route to one saved environment, so only that environment is offered. */
  readonly scoped: boolean;
  readonly savedEnvironmentIds: ReadonlySet<string>;
  readonly selectedRouteId: string | null;
  readonly disabled: boolean;
  readonly onSelectService: (service: TailnetService) => void;
}) {
  const gt = useGT();
  const { tailnet } = props;
  const { phase, failure } = tailnet;

  // A failed read leaves the last answer in place, which may no longer be true.
  const statusText =
    failure === "status"
      ? undefined
      : phase === "off"
        ? gt`This app joins your tailnet itself, so it reaches your machines without the Tailscale app.`
        : phase === "starting"
          ? gt({ context: "Tailscale connection status" })`Starting…`
          : phase === "needsLogin"
            ? gt`Sign in to join your tailnet.`
            : phase === "needsApproval"
              ? gt`Waiting for your tailnet administrator to approve this device.`
              : phase === "running"
                ? gt`Connected to your tailnet.`
                : phase === "stopped"
                  ? gt`Tailscale is not running.`
                  : gt({ context: "Tailscale connection status" })`Checking…`;

  const failureText =
    failure === "configure"
      ? gt`Couldn’t change Tailscale. Try again.`
      : failure === "status"
        ? gt`Couldn’t check Tailscale.`
        : failure === "signIn"
          ? gt`Couldn’t open the sign-in page. Try again.`
          : failure === "discover"
            ? gt`Couldn’t look for environments on your tailnet.`
            : null;

  return (
    <View collapsable={false} className="gap-6.5">
      <View collapsable={false} className="gap-2">
        <Card title="Tailscale">
          <ListToggleRow
            icon="point.3.connected.trianglepath.dotted"
            label={gt`Connect over Tailscale`}
            description={statusText}
            disabled={tailnet.changing}
            value={tailnet.enabled}
            onValueChange={tailnet.setEnabled}
          />
          {phase === "needsLogin" ? (
            <ListActionRow
              icon="person.crop.circle"
              label={
                tailnet.signInOpened ? gt`Open the sign-in page again` : gt`Sign in to your tailnet`
              }
              description={
                tailnet.signInOpened
                  ? gt`Finish signing in in your browser, then come back here.`
                  : undefined
              }
              loading={!tailnet.signInReady}
              onPress={tailnet.signIn}
            />
          ) : null}
          {phase === "stopped" ? (
            <ListActionRow
              icon="arrow.clockwise"
              label={gt({ context: "button, starts Tailscale again" })`Start again`}
              onPress={tailnet.restart}
            />
          ) : null}
          {failure === "status" ? (
            <ListActionRow
              icon="arrow.clockwise"
              label={gt`Try again`}
              loading={tailnet.refreshing}
              onPress={tailnet.refresh}
            />
          ) : null}
          <ListToggleRow
            icon="server.rack"
            label={gt`Use a Headscale server`}
            description={
              tailnet.enabled
                ? gt`Turn Tailscale off to change the server.`
                : gt`For a tailnet you host yourself.`
            }
            disabled={tailnet.controlLocked}
            value={tailnet.customControl}
            onValueChange={tailnet.setCustomControl}
          />
          {tailnet.customControl ? (
            <PairingInputRow
              label={gt({ context: "field label, Headscale server address" })`Server`}
              editable={!tailnet.controlLocked}
              keyboardType="url"
              placeholder={HEADSCALE_EXAMPLE}
              returnKeyType="done"
              value={tailnet.controlDraft}
              onChangeText={tailnet.setControlDraft}
            />
          ) : null}
        </Card>
        {tailnet.controlInvalid ? (
          <CardNote danger>
            {gt`Enter the server’s https address, such as ${{ example: HEADSCALE_EXAMPLE }}.`}
          </CardNote>
        ) : null}
        {failureText !== null && failure !== "discover" ? (
          <CardNote danger>{failureText}</CardNote>
        ) : null}
      </View>

      {phase === "running" ? (
        <View collapsable={false} className="gap-2">
          <Card title={gt`On your tailnet`}>
            {props.services.map((service) => (
              <ListChoiceRow
                key={service.routeId}
                label={service.label}
                description={
                  props.savedEnvironmentIds.has(service.environmentId)
                    ? gt`Already saved. Pairing adds this route to it.`
                    : undefined
                }
                selected={service.routeId === props.selectedRouteId}
                disabled={props.disabled}
                onPress={() => props.onSelectService(service)}
              />
            ))}
            <ListActionRow
              icon="arrow.clockwise"
              label={gt({ context: "button, looks for environments again" })`Refresh`}
              loading={tailnet.refreshing}
              onPress={tailnet.refresh}
            />
          </Card>
          {failure === "discover" && failureText !== null ? (
            <CardNote danger>{failureText}</CardNote>
          ) : tailnet.services === null ? (
            <CardNote>{gt`Looking for environments…`}</CardNote>
          ) : props.services.length === 0 ? (
            <CardNote>
              {`${
                props.scoped
                  ? gt`This environment was not found on your tailnet.`
                  : gt`No environments found on your tailnet.`
              } ${gt`Untagged machines on the same account appear when ${{ appName: "Sunbringer" }} is reachable on TCP port ${{ port: SERVICE_PORT }}. For other accounts or tagged machines, add ${{ tag: SERVICE_TAG }}.`}`}
            </CardNote>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
