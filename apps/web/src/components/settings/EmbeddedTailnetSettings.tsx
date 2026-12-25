import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage, thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthStandardClientScopes,
  type AuthEnvironmentScope,
  type AuthGrantScope,
  type AuthPairingCredentialResult,
} from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type ManagedPolicySummary, isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import {
  EMBEDDED_TAILNET_SERVICE_TAG,
  type EmbeddedTailnetConfigureInput,
  type EmbeddedTailnetSettings as EmbeddedTailnetSettingsConfig,
} from "@t3tools/contracts/tailnet";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import { T, Var, msg, useGT, useMessages } from "gt-react";
import {
  AlertTriangleIcon,
  CheckIcon,
  ChevronRightIcon,
  CopyIcon,
  ExternalLinkIcon,
} from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useNowSecond } from "../../hooks/useNowSecond";
import { cn } from "../../lib/utils";
import { ensureLocalApi } from "../../localApi";
import { authEnvironment } from "../../state/auth";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatExpiresInLabel } from "@t3tools/client-runtime/relative-time";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { formatPairingCode } from "./ConnectionsSettings.logic";
import {
  HEADSCALE_CONTROL_URL_EXAMPLE,
  buildEmbeddedTailnetConfigureInput,
  embeddedTailnetDirectUrl,
  embeddedTailnetDiscoveryMode,
  embeddedTailnetStatusDescription,
  embeddedTailnetStatusTone,
  hasEmbeddedTailnetEnrollment,
  isEmbeddedTailnetFormDirty,
  isSafeTailnetLoginUrl,
  sanitizeTailnetHostnamePreview,
} from "./EmbeddedTailnetSettings.logic";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

interface EmbeddedTailnetDraft {
  readonly useCustomControl: boolean;
  readonly controlUrl: string;
  readonly hostname: string;
}

const AUTH_KEY_PLACEHOLDER = "tskey-auth-…";

interface IssuedPairingCode {
  readonly id: string;
  readonly environmentId: EnvironmentId;
  readonly credential: string;
  readonly expiresAt: string;
  readonly seenInSnapshot: boolean;
}

function EmbeddedTailnetPairingCode({
  environmentId,
  defaultPairingScopes,
  activeIssuedCode,
  nowMs,
  onIssuedCodeChange,
  onPairingLinkCreated,
}: {
  readonly environmentId: EnvironmentId;
  readonly defaultPairingScopes: ReadonlyArray<AuthGrantScope>;
  readonly activeIssuedCode: IssuedPairingCode | null;
  readonly nowMs: number;
  readonly onIssuedCodeChange: (
    next:
      | IssuedPairingCode
      | null
      | ((current: IssuedPairingCode | null) => IssuedPairingCode | null),
  ) => void;
  readonly onPairingLinkCreated: (created: AuthPairingCredentialResult) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const createPairingCredential = useAtomCommand(authEnvironment.createPairingCredential, {
    reportFailure: false,
  });
  const revokePairingLink = useAtomCommand(authEnvironment.revokePairingLink, {
    reportFailure: false,
  });

  const [isCreatingPairingCode, setIsCreatingPairingCode] = useState(false);
  const [isRevokingPairingCode, setIsRevokingPairingCode] = useState(false);
  const [copiedCredential, setCopiedCredential] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const pendingFocusRef = useRef<"copy" | "create" | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks mount lifetime so in-flight pairing mutations do not update state or toast after unmount
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const copyButtonRef = (node: HTMLButtonElement | null) => {
    if (node !== null && pendingFocusRef.current === "copy") {
      pendingFocusRef.current = null;
      node.focus();
    }
  };

  const createButtonRef = (node: HTMLButtonElement | null) => {
    if (node !== null && pendingFocusRef.current === "create") {
      pendingFocusRef.current = null;
      node.focus();
    }
  };

  const { copyToClipboard: copyPairingCode, isCopied: isPairingCodeCopied } =
    useCopyToClipboard<string>({
      target: {
        target: "pairing code",
        unavailableMessage: msg("Clipboard API is unavailable while copying pairing code."),
        failureMessage: msg("Failed to copy pairing code to the clipboard."),
      },
      onCopy: (credential) => setCopiedCredential(credential),
      onError: (error) => {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not copy pairing code`,
            description: thrownErrorMessage(error, m) ?? error.message,
          }),
        );
      },
    });

  const handleCreatePairingCode = async () => {
    if (defaultPairingScopes.length === 0 || isCreatingPairingCode || isRevokingPairingCode) return;
    const previousId = activeIssuedCode?.id ?? null;
    setIsCreatingPairingCode(true);
    const result = await createPairingCredential({
      environmentId,
      input: { scopes: defaultPairingScopes },
    });
    if (!mountedRef.current) return;
    setIsCreatingPairingCode(false);
    if (result._tag === "Success") {
      if (previousId === null) {
        pendingFocusRef.current = "copy";
      }
      onPairingLinkCreated(result.value);
      onIssuedCodeChange({
        id: result.value.id,
        environmentId,
        credential: result.value.credential,
        expiresAt: DateTime.formatIso(result.value.expiresAt),
        seenInSnapshot: false,
      });
      // Best-effort revoke the replaced code so rotating doesn't leave an unseen code valid.
      if (previousId !== null && previousId !== result.value.id) {
        void revokePairingLink({ environmentId, input: { id: previousId } });
      }
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    const message =
      error instanceof Error
        ? (thrownErrorMessage(error, m) ?? error.message)
        : gt`Failed to create pairing code.`;
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: gt`Could not create pairing code`,
        description: message,
      }),
    );
  };

  const handleRevokePairingCode = async () => {
    if (activeIssuedCode === null || isCreatingPairingCode || isRevokingPairingCode) return;
    const targetId = activeIssuedCode.id;
    pendingFocusRef.current = "create";
    setIsRevokingPairingCode(true);
    const result = await revokePairingLink({ environmentId, input: { id: targetId } });
    if (!mountedRef.current) return;
    setIsRevokingPairingCode(false);
    if (result._tag === "Success") {
      onIssuedCodeChange((current) => (current?.id === targetId ? null : current));
      return;
    }
    pendingFocusRef.current = null;
    if (isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    const message =
      error instanceof Error
        ? (thrownErrorMessage(error, m) ?? error.message)
        : gt`Failed to revoke pairing code.`;
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: gt`Could not revoke pairing code`,
        description: message,
      }),
    );
  };

  if (activeIssuedCode === null) {
    return (
      <div>
        <Button
          ref={createButtonRef}
          size="xs"
          variant="outline"
          disabled={isCreatingPairingCode}
          onClick={() => void handleCreatePairingCode()}
        >
          {isCreatingPairingCode ? (
            <>
              <Spinner size="sm" />
              <T>Creating…</T>
            </>
          ) : (
            <T>Create pairing code</T>
          )}
        </Button>
      </div>
    );
  }

  const formattedCode = formatPairingCode(activeIssuedCode.credential);
  const isCodeCopied = isPairingCodeCopied && copiedCredential === activeIssuedCode.credential;
  const isBusy = isCreatingPairingCode || isRevokingPairingCode;

  return (
    <div className="space-y-2 rounded-lg border border-border/60 bg-muted/20 p-3">
      <p className="text-xs text-muted-foreground">
        <T>One-time pairing code</T> <span aria-hidden>·</span>{" "}
        <span>{formatExpiresInLabel(activeIssuedCode.expiresAt, nowMs, m)}</span>
      </p>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <code
          dir="ltr"
          data-broadcast-private
          className="font-mono text-base font-semibold tracking-wider text-foreground select-all"
        >
          {formattedCode}
        </code>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            ref={copyButtonRef}
            size="xs"
            variant="outline"
            disabled={isBusy}
            onClick={() =>
              copyPairingCode(activeIssuedCode.credential, activeIssuedCode.credential)
            }
          >
            {isCodeCopied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
            {isCodeCopied
              ? gt`Copied`
              : gt({ context: "verb, copies a one-time pairing code" })`Copy`}
          </Button>
          <Button
            size="xs"
            variant="outline"
            disabled={isBusy}
            onClick={() => void handleCreatePairingCode()}
          >
            {isCreatingPairingCode ? (
              <>
                <Spinner size="sm" />
                <T>Creating…</T>
              </>
            ) : (
              <T context="button, generates a new one-time pairing code">New code</T>
            )}
          </Button>
          <Button
            size="xs"
            variant="destructive-outline"
            disabled={isBusy}
            onClick={() => void handleRevokePairingCode()}
          >
            {isRevokingPairingCode
              ? gt`Revoking…`
              : gt({ context: "verb, revokes a one-time pairing code" })`Revoke`}
          </Button>
        </div>
      </div>
    </div>
  );
}

export function EmbeddedTailnetSettings({
  environmentId,
  savedSettings,
  managedPolicy,
  remoteClientsDenial,
  canWriteAccess,
  delegatableScopes,
  activePairingLinkIds,
  onPairingLinkCreated,
}: {
  readonly environmentId: EnvironmentId;
  readonly savedSettings: EmbeddedTailnetSettingsConfig | undefined;
  readonly managedPolicy: ManagedPolicySummary | undefined;
  readonly remoteClientsDenial: string | undefined;
  readonly canWriteAccess: boolean;
  readonly delegatableScopes: ReadonlyArray<AuthEnvironmentScope>;
  readonly activePairingLinkIds: ReadonlySet<string> | null;
  readonly onPairingLinkCreated: (created: AuthPairingCredentialResult) => void;
}) {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const m = useMessages();
  const controlUrlInputId = useId();
  const hostnameInputId = useId();
  const authKeyInputId = useId();
  const configPanelId = useId();

  const tailnetQuery = useEnvironmentQuery(
    serverEnvironment.embeddedTailnetStatus({ environmentId, input: {} }),
    m,
  );
  const status = tailnetQuery.data;
  const hasConfigurePermission = useAtomValue(
    serverEnvironment.configureEmbeddedTailnet.permissionAtom(environmentId),
  );
  const hasResetPermission = useAtomValue(
    serverEnvironment.resetEmbeddedTailnet.permissionAtom(environmentId),
  );
  const configureTailnet = useAtomCommand(serverEnvironment.configureEmbeddedTailnet, {
    // The payload may carry a transient authKey; keep it out of console logs.
    reportFailure: false,
    reportDefect: false,
  });
  const resetTailnet = useAtomCommand(serverEnvironment.resetEmbeddedTailnet, {
    reportFailure: false,
  });

  const [configOpen, setConfigOpen] = useState(false);
  const [draft, setDraft] = useState<EmbeddedTailnetDraft | null>(null);
  const [authKey, setAuthKey] = useState("");
  const [validationError, setValidationError] = useState<
    "missingControlUrl" | "invalidControlUrl" | null
  >(null);
  const [mutationError, setMutationError] = useState<string | null>(null);
  const [isConfiguring, setIsConfiguring] = useState(false);
  const [isResetting, setIsResetting] = useState(false);
  const [resetDialogOpen, setResetDialogOpen] = useState(false);
  const [issuedPairingCode, setIssuedPairingCode] = useState<IssuedPairingCode | null>(null);

  const { copyToClipboard: copyLoginUrl, isCopied: isLoginUrlCopied } = useCopyToClipboard<void>({
    target: {
      target: "Tailscale sign-in URL",
      unavailableMessage: msg("Clipboard API is unavailable while copying sign-in link."),
      failureMessage: msg("Failed to copy sign-in link to the clipboard."),
    },
    onError: (error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not copy sign-in link`,
          description: error.message,
        }),
      );
    },
  });

  const isMutating = isConfiguring || isResetting;
  const isEnabled = status?.enabled ?? savedSettings?.enabled ?? false;
  const managedByEnv = status?.managedByEnv === true;
  const binaryUnavailable = status !== null && !status.binaryAvailable;
  const blockedByRemoteClientsPolicy = remoteClientsDenial !== undefined;
  const enabledLocked = isManagedSettingPath(managedPolicy, "embeddedTailnet.enabled");
  const controlUrlLocked = isManagedSettingPath(managedPolicy, "embeddedTailnet.controlUrl");
  const hostnameLocked = isManagedSettingPath(managedPolicy, "embeddedTailnet.hostname");
  const managedSettingDenial =
    managedPolicy !== undefined && isManagedSettingPath(managedPolicy, "embeddedTailnet")
      ? gt`Managed by ${{ organization: managedPolicy.organization }}.`
      : undefined;
  const managedNotice = remoteClientsDenial ?? managedSettingDenial;
  const canToggleEnabled =
    status !== null &&
    hasConfigurePermission &&
    !isMutating &&
    !managedByEnv &&
    !binaryUnavailable &&
    !enabledLocked &&
    !(blockedByRemoteClientsPolicy && !isEnabled);
  const canStartNode = canToggleEnabled && !blockedByRemoteClientsPolicy;
  const canEditForm =
    status !== null &&
    hasConfigurePermission &&
    !managedByEnv &&
    !binaryUnavailable &&
    !(blockedByRemoteClientsPolicy && !isEnabled);
  const canReset =
    status !== null &&
    hasResetPermission &&
    !isMutating &&
    !managedByEnv &&
    !binaryUnavailable &&
    hasEmbeddedTailnetEnrollment(status);

  const baseControlUrl = (status?.controlUrl ?? savedSettings?.controlUrl ?? "").trim();
  const baseHostname = (savedSettings?.hostname ?? "").trim();
  const form = {
    useCustomControl: draft?.useCustomControl ?? baseControlUrl.length > 0,
    controlUrl: draft?.controlUrl ?? baseControlUrl,
    hostname: draft?.hostname ?? baseHostname,
    authKey,
  };
  const isDirty = isEmbeddedTailnetFormDirty({
    baseControlUrl,
    baseHostname,
    form,
  });
  const trimmedAuthKey = authKey.trim();
  const willEnableOnSave = isEnabled || trimmedAuthKey.length > 0;
  const canSubmitConfig =
    canEditForm &&
    !isMutating &&
    isDirty &&
    !(willEnableOnSave && blockedByRemoteClientsPolicy) &&
    !(willEnableOnSave !== isEnabled && enabledLocked);

  const hostnamePreview = sanitizeTailnetHostnamePreview(form.hostname);
  const showHostnamePreview = hostnamePreview !== null && hostnamePreview !== form.hostname.trim();
  const safeLoginUrl =
    status?.phase === "needsLogin" && isSafeTailnetLoginUrl(status.loginUrl)
      ? status.loginUrl
      : null;
  const running = status?.phase === "running";
  const defaultPairingScopes = AuthStandardClientScopes.filter((scope) =>
    delegatableScopes.includes(scope),
  );
  const canCreatePairingCode =
    canWriteAccess && defaultPairingScopes.length > 0 && !blockedByRemoteClientsPolicy;
  const scopedIssuedCode =
    issuedPairingCode !== null && issuedPairingCode.environmentId === environmentId
      ? issuedPairingCode
      : null;
  const pairingCodeNowMs = useNowSecond(
    running && canCreatePairingCode && scopedIssuedCode !== null,
  );
  // Wait for the new link id to appear in the snapshot before treating its absence as redeemed or revoked.
  const isIssuedCodeExpired =
    scopedIssuedCode !== null && new Date(scopedIssuedCode.expiresAt).getTime() <= pairingCodeNowMs;
  if (issuedPairingCode !== null && (scopedIssuedCode === null || isIssuedCodeExpired)) {
    setIssuedPairingCode(null);
  } else if (scopedIssuedCode !== null && activePairingLinkIds !== null) {
    const presentInSnapshot = activePairingLinkIds.has(scopedIssuedCode.id);
    if (!scopedIssuedCode.seenInSnapshot && presentInSnapshot) {
      setIssuedPairingCode({ ...scopedIssuedCode, seenInSnapshot: true });
    } else if (scopedIssuedCode.seenInSnapshot && !presentInSnapshot) {
      setIssuedPairingCode(null);
    }
  }
  const activeIssuedPairingCode =
    scopedIssuedCode !== null &&
    !isIssuedCodeExpired &&
    !(
      scopedIssuedCode.seenInSnapshot &&
      activePairingLinkIds !== null &&
      !activePairingLinkIds.has(scopedIssuedCode.id)
    )
      ? scopedIssuedCode
      : null;
  const directUrl = running ? embeddedTailnetDirectUrl(status) : null;
  const discoveryMode = running ? embeddedTailnetDiscoveryMode(status) : null;
  const displayError =
    mutationError ??
    tailnetQuery.error ??
    (status?.phase === "needsLogin" ? (status.error ?? null) : null);

  const updateDraft = (patch: Partial<EmbeddedTailnetDraft>) => {
    setValidationError(null);
    setDraft({
      useCustomControl: patch.useCustomControl ?? form.useCustomControl,
      controlUrl: patch.controlUrl ?? form.controlUrl,
      hostname: patch.hostname ?? form.hostname,
    });
  };

  const submitConfigure = async (
    input: EmbeddedTailnetConfigureInput,
    options: { readonly clearDraftOnSuccess: boolean; readonly clearAuthKeyOnSuccess: boolean },
  ) => {
    setIsConfiguring(true);
    setMutationError(null);
    const result = await configureTailnet({ environmentId, input });
    setIsConfiguring(false);
    if (result._tag === "Success") {
      if (options.clearDraftOnSuccess) {
        setDraft(null);
      }
      if (options.clearAuthKeyOnSuccess) {
        setAuthKey("");
      }
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    const message =
      error instanceof Error
        ? (errorDisplayMessage(error, m) ?? error.message)
        : gt`Failed to update built-in Tailscale.`;
    setMutationError(message);
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: gt`Could not update built-in Tailscale`,
        description: message,
      }),
    );
  };

  const handleToggleEnabled = async (checked: boolean) => {
    if (!canToggleEnabled) return;
    if (!checked) {
      setValidationError(null);
      await submitConfigure(
        { enabled: false },
        { clearDraftOnSuccess: false, clearAuthKeyOnSuccess: false },
      );
      return;
    }
    if (blockedByRemoteClientsPolicy) return;
    if (!isDirty) {
      setValidationError(null);
      await submitConfigure(
        { enabled: true },
        { clearDraftOnSuccess: false, clearAuthKeyOnSuccess: false },
      );
      return;
    }
    const validated = buildEmbeddedTailnetConfigureInput({
      enabled: true,
      form,
      omitControlUrl: controlUrlLocked,
      omitHostname: hostnameLocked,
    });
    if (!validated.ok) {
      setValidationError(validated.reason);
      setConfigOpen(true);
      return;
    }
    setValidationError(null);
    await submitConfigure(validated.input, {
      clearDraftOnSuccess: true,
      clearAuthKeyOnSuccess: true,
    });
  };

  const handleSubmitConfig = async () => {
    if (!canSubmitConfig) return;
    const validated = buildEmbeddedTailnetConfigureInput({
      enabled: willEnableOnSave,
      form,
      omitControlUrl: controlUrlLocked,
      omitHostname: hostnameLocked,
    });
    if (!validated.ok) {
      setValidationError(validated.reason);
      return;
    }
    setValidationError(null);
    await submitConfigure(validated.input, {
      clearDraftOnSuccess: true,
      clearAuthKeyOnSuccess: true,
    });
  };

  const handleRestartStopped = async () => {
    if (!canStartNode) return;
    setValidationError(null);
    await submitConfigure(
      { enabled: true },
      { clearDraftOnSuccess: false, clearAuthKeyOnSuccess: false },
    );
  };

  const handleDiscardDraft = () => {
    setDraft(null);
    setAuthKey("");
    setValidationError(null);
  };

  const handleConfirmReset = async () => {
    if (!canReset) return;
    setIsResetting(true);
    setMutationError(null);
    const result = await resetTailnet({ environmentId, input: {} });
    setIsResetting(false);
    if (result._tag === "Success") {
      setResetDialogOpen(false);
      setDraft(null);
      setAuthKey("");
      setValidationError(null);
      toastManager.add({
        type: "success",
        title: gt`Tailscale node identity reset`,
      });
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    const message =
      error instanceof Error
        ? (errorDisplayMessage(error, m) ?? error.message)
        : gt`Failed to reset Tailscale node identity.`;
    setMutationError(message);
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: gt`Could not reset Tailscale node identity`,
        description: message,
      }),
    );
  };

  const handleOpenLoginUrl = async (url: string) => {
    if (!isSafeTailnetLoginUrl(url)) return;
    const settled = await settlePromise(() => ensureLocalApi().shell.openExternal(url));
    if (settled._tag === "Failure") {
      const error = Cause.squash(settled.cause);
      const message =
        error instanceof Error
          ? (thrownErrorMessage(error, m) ?? error.message)
          : gt`Unable to open link.`;
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not open sign-in link`,
          description: message,
        }),
      );
    }
  };

  const collapsedSummary = [baseControlUrl || null, status?.hostname ?? (baseHostname || null)]
    .filter((item): item is string => item !== null)
    .join(" · ");

  const connectedDot =
    embeddedTailnetStatusTone(status) === "success" ? (
      <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-success" />
    ) : null;
  const statusLine = displayError ? (
    <span className="block text-destructive" role="alert">
      {displayError}
    </span>
  ) : managedByEnv ? (
    <span className="block">
      <T>
        Controlled by startup flags or the{" "}
        <code className="font-mono text-foreground">SUNBRINGER_TAILNET</code> environment variable.
      </T>
    </span>
  ) : null;

  const showNeedsLoginBox =
    status?.phase === "needsLogin" &&
    hasConfigurePermission &&
    (safeLoginUrl !== null || status.error === undefined || canStartNode);
  const showStartNodeButton = status?.phase === "stopped" && status.enabled && canStartNode;
  const hasInlineContent =
    (status === null && tailnetQuery.error !== null) ||
    showNeedsLoginBox ||
    status?.phase === "needsApproval" ||
    running ||
    showStartNodeButton ||
    (!managedByEnv && !binaryUnavailable && hasConfigurePermission);

  return (
    <SettingsRow
      {...searchableSetting("embedded-tailnet")}
      description={embeddedTailnetStatusDescription(status, m)}
      status={statusLine}
      managed={managedNotice}
      control={
        <div className="flex items-center gap-2">
          {isMutating || status?.phase === "starting" ? <Spinner size="sm" /> : null}
          <Switch
            checked={isEnabled}
            disabled={!canToggleEnabled}
            onCheckedChange={(checked) => void handleToggleEnabled(checked)}
            aria-label={gt`Enable built-in Tailscale`}
          />
        </div>
      }
    >
      {hasInlineContent ? (
        <div className="mt-2.5 space-y-2.5 pb-2">
          {status === null && tailnetQuery.error !== null ? (
            <div>
              <Button
                size="xs"
                variant="outline"
                disabled={tailnetQuery.isPending}
                onClick={tailnetQuery.refresh}
              >
                {tailnetQuery.isPending ? gt`Retrying…` : gt`Retry`}
              </Button>
            </div>
          ) : null}

          {showNeedsLoginBox ? (
            <div className="space-y-2 rounded-lg border border-border/60 bg-muted/20 p-3">
              {safeLoginUrl ? (
                <>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      size="sm"
                      variant="default"
                      onClick={() => void handleOpenLoginUrl(safeLoginUrl)}
                    >
                      <ExternalLinkIcon aria-hidden />
                      <T>Sign in to tailnet</T>
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => copyLoginUrl(safeLoginUrl, undefined)}
                    >
                      {isLoginUrlCopied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
                      {isLoginUrlCopied
                        ? gt`Copied`
                        : gt({ context: "verb, copies a Tailscale sign-in link" })`Copy link`}
                    </Button>
                  </div>
                  <p
                    dir="ltr"
                    data-broadcast-private
                    className="truncate font-mono text-xs text-muted-foreground"
                  >
                    {safeLoginUrl}
                  </p>
                </>
              ) : status?.error !== undefined ? (
                <div>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={isMutating}
                    onClick={() => void handleRestartStopped()}
                  >
                    <T>Retry</T>
                  </Button>
                </div>
              ) : (
                <div
                  className="flex items-center gap-2 text-xs text-muted-foreground"
                  role="status"
                >
                  <Spinner size="sm" />
                  <span>
                    <T>Preparing sign-in link…</T>
                  </span>
                </div>
              )}
            </div>
          ) : null}

          {status?.phase === "needsApproval" ? (
            <div
              className="flex items-start gap-2 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2.5 text-xs leading-relaxed text-warning-foreground"
              role="status"
            >
              <AlertTriangleIcon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
              <p>
                <T>
                  Approve this machine in your Tailscale or Headscale admin console to finish
                  connecting.
                </T>
              </p>
            </div>
          ) : null}

          {running ? (
            <div className="space-y-1 text-xs leading-relaxed text-muted-foreground" role="status">
              <p className="flex items-center gap-1.5 text-foreground">
                {connectedDot}
                <T>Connected</T>
              </p>
              <p>
                {discoveryMode === "sameAccount" ? (
                  <T>
                    On your phone, open “Add environment” and sign in with the same Tailscale
                    account to find this host. For discovery by other accounts on this tailnet,
                    assign{" "}
                    <code className="font-mono">
                      <Var>{EMBEDDED_TAILNET_SERVICE_TAG}</Var>
                    </code>{" "}
                    to this host.
                  </T>
                ) : discoveryMode === "serviceTag" ? (
                  <T>
                    With{" "}
                    <code className="font-mono">
                      <Var>{EMBEDDED_TAILNET_SERVICE_TAG}</Var>
                    </code>
                    , other accounts on this tailnet can discover this host if the tailnet policy
                    allows it.
                  </T>
                ) : (
                  <T>
                    This host has other tags. Add{" "}
                    <code className="font-mono">
                      <Var>{EMBEDDED_TAILNET_SERVICE_TAG}</Var>
                    </code>{" "}
                    for mobile discovery.
                  </T>
                )}
              </p>
              {directUrl ? (
                <p>
                  <T>
                    For browser access on this tailnet, open{" "}
                    <code
                      dir="ltr"
                      data-broadcast-private
                      className="font-mono break-all text-foreground select-all"
                    >
                      <Var>{directUrl}</Var>
                    </code>
                    .
                  </T>
                </p>
              ) : null}
              <p>
                <T>
                  Allow access to TCP port <Var>{String(status.port)}</Var>. Verify the host before
                  entering your one-time pairing code.
                </T>
              </p>
            </div>
          ) : null}

          {running && canCreatePairingCode ? (
            <EmbeddedTailnetPairingCode
              key={environmentId}
              environmentId={environmentId}
              defaultPairingScopes={defaultPairingScopes}
              activeIssuedCode={activeIssuedPairingCode}
              nowMs={pairingCodeNowMs}
              onIssuedCodeChange={setIssuedPairingCode}
              onPairingLinkCreated={onPairingLinkCreated}
            />
          ) : null}

          {showStartNodeButton ? (
            <div>
              <Button
                size="xs"
                variant="outline"
                disabled={isMutating}
                onClick={() => void handleRestartStopped()}
              >
                <T>Start node</T>
              </Button>
            </div>
          ) : null}

          {!managedByEnv && !binaryUnavailable && hasConfigurePermission ? (
            <div className="space-y-2.5">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <button
                  type="button"
                  aria-expanded={configOpen}
                  aria-controls={configPanelId}
                  onClick={() => setConfigOpen((open) => !open)}
                  className="inline-flex items-center gap-1 rounded-sm text-xs font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  <ChevronRightIcon
                    aria-hidden
                    className={cn(
                      "size-3 shrink-0 transition-transform duration-150 motion-reduce:transition-none",
                      configOpen && "rotate-90",
                    )}
                  />
                  <T>Configure</T>
                </button>
                {!configOpen && collapsedSummary ? (
                  <span
                    dir="ltr"
                    data-broadcast-private
                    className="truncate font-mono text-xs text-muted-foreground/80"
                  >
                    {collapsedSummary}
                  </span>
                ) : null}
              </div>

              {configOpen ? (
                <form
                  id={configPanelId}
                  className="space-y-3 rounded-lg border border-border/60 bg-muted/20 p-3"
                  autoComplete="off"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void handleSubmitConfig();
                  }}
                >
                  <div className="flex items-start justify-between gap-4">
                    <div className="min-w-0 space-y-0.5">
                      <p className="text-xs font-medium text-foreground">
                        <T>Use a Headscale server</T>
                      </p>
                      <p className="text-xs text-muted-foreground">
                        <T>
                          Connect to a self-hosted Headscale control server instead of Tailscale.
                        </T>
                      </p>
                    </div>
                    <Switch
                      size="sm"
                      checked={form.useCustomControl}
                      disabled={!canEditForm || isMutating || controlUrlLocked}
                      onCheckedChange={(checked) => updateDraft({ useCustomControl: checked })}
                      aria-label={gt`Use a Headscale server`}
                    />
                  </div>

                  {form.useCustomControl ? (
                    <div className="space-y-1">
                      <label
                        htmlFor={controlUrlInputId}
                        className="block text-xs font-medium text-foreground"
                      >
                        <T>Headscale server URL</T>
                      </label>
                      <Input
                        id={controlUrlInputId}
                        dir="ltr"
                        data-broadcast-field
                        type="url"
                        size="sm"
                        font="mono"
                        value={form.controlUrl}
                        placeholder={HEADSCALE_CONTROL_URL_EXAMPLE}
                        disabled={!canEditForm || isMutating || controlUrlLocked}
                        aria-invalid={validationError !== null || undefined}
                        autoComplete="off"
                        spellCheck={false}
                        onChange={(event) => updateDraft({ controlUrl: event.target.value })}
                      />
                      {validationError === "missingControlUrl" ? (
                        <p className="text-xs text-destructive" role="alert">
                          <T>
                            Enter your Headscale server's HTTPS address, such as{" "}
                            <Var>{HEADSCALE_CONTROL_URL_EXAMPLE}</Var>.
                          </T>
                        </p>
                      ) : validationError === "invalidControlUrl" ? (
                        <p className="text-xs text-destructive" role="alert">
                          <T>
                            Enter an HTTPS origin without a path or credentials, such as{" "}
                            <Var>{HEADSCALE_CONTROL_URL_EXAMPLE}</Var>.
                          </T>
                        </p>
                      ) : null}
                    </div>
                  ) : null}

                  <div className="space-y-1">
                    <label
                      htmlFor={hostnameInputId}
                      className="block text-xs font-medium text-foreground"
                    >
                      <T>Node hostname (optional)</T>
                    </label>
                    <Input
                      id={hostnameInputId}
                      dir="ltr"
                      data-broadcast-field
                      size="sm"
                      font="mono"
                      value={form.hostname}
                      placeholder={status?.hostname ?? gt`Server default`}
                      disabled={!canEditForm || isMutating || hostnameLocked}
                      autoComplete="off"
                      spellCheck={false}
                      onChange={(event) => updateDraft({ hostname: event.target.value })}
                    />
                    <p className="text-xs text-muted-foreground">
                      {showHostnamePreview ? (
                        <T>
                          Will register as{" "}
                          <code data-broadcast-private className="font-mono text-foreground">
                            <Var>{hostnamePreview}</Var>
                          </code>
                          .
                        </T>
                      ) : (
                        <T>Leave blank to use this server's default name.</T>
                      )}
                    </p>
                  </div>

                  <div className="space-y-1">
                    <label
                      htmlFor={authKeyInputId}
                      className="block text-xs font-medium text-foreground"
                    >
                      <T>Auth key (optional, one-time)</T>
                    </label>
                    <Input
                      id={authKeyInputId}
                      dir="ltr"
                      type="password"
                      size="sm"
                      font="mono"
                      value={authKey}
                      placeholder={AUTH_KEY_PLACEHOLDER}
                      disabled={!canEditForm || isMutating || blockedByRemoteClientsPolicy}
                      autoComplete="off"
                      spellCheck={false}
                      onChange={(event) => setAuthKey(event.target.value)}
                    />
                    <p className="text-xs text-muted-foreground">
                      <T>
                        For headless or pre-tagged (
                        <code className="font-mono">
                          <Var>{EMBEDDED_TAILNET_SERVICE_TAG}</Var>
                        </code>
                        ) enrollment. Used once and never stored.
                      </T>
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                    <div>
                      {canReset ? (
                        <Button
                          size="sm"
                          variant="destructive-outline"
                          disabled={isMutating}
                          onClick={() => setResetDialogOpen(true)}
                        >
                          <T>Reset node identity</T>
                        </Button>
                      ) : null}
                    </div>
                    <div className="flex items-center gap-2">
                      {isDirty ? (
                        <Button
                          size="sm"
                          variant="ghost-muted"
                          disabled={isMutating}
                          onClick={handleDiscardDraft}
                        >
                          <T>Cancel</T>
                        </Button>
                      ) : null}
                      <Button type="submit" size="sm" variant="default" disabled={!canSubmitConfig}>
                        {isConfiguring ? (
                          <>
                            <Spinner size="sm" />
                            <T>Saving…</T>
                          </>
                        ) : isEnabled ? (
                          gt({ context: "verb, applies built-in Tailscale configuration" })`Apply`
                        ) : trimmedAuthKey.length > 0 ? (
                          gt`Save and connect`
                        ) : (
                          gt({ context: "verb, saves built-in Tailscale configuration" })`Save`
                        )}
                      </Button>
                    </div>
                  </div>
                </form>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      <AlertDialog
        open={resetDialogOpen}
        onOpenChange={(open) => {
          if (isResetting) return;
          setResetDialogOpen(open);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>Reset Tailscale node identity?</T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <T>
                This signs this server out of its current tailnet and deletes its saved node keys.
                You will need to sign in again or provide a new auth key to reconnect.
              </T>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose
              disabled={isResetting}
              render={<Button variant="outline" disabled={isResetting} />}
            >
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              variant="destructive"
              disabled={isResetting || !canReset}
              onClick={() => void handleConfirmReset()}
            >
              {isResetting ? (
                <>
                  <Spinner size="sm" />
                  <T>Resetting…</T>
                </>
              ) : (
                gt`Reset identity`
              )}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </SettingsRow>
  );
}
