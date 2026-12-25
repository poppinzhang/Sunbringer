import {
  EMBEDDED_TAILNET_SERVICE_PORT,
  type EmbeddedTailnetStatus,
} from "@t3tools/contracts/tailnet";
import { describe, expect, it } from "vite-plus/test";

import {
  buildEmbeddedTailnetConfigureInput,
  embeddedTailnetDirectUrl,
  embeddedTailnetDiscoveryMode,
  embeddedTailnetStatusDescription,
  embeddedTailnetStatusTone,
  hasEmbeddedTailnetEnrollment,
  isEmbeddedTailnetFormDirty,
  isSafeTailnetLoginUrl,
  normalizeTailnetControlUrl,
  sanitizeTailnetHostnamePreview,
} from "./EmbeddedTailnetSettings.logic";

function makeStatus(overrides: Partial<EmbeddedTailnetStatus> = {}): EmbeddedTailnetStatus {
  return {
    enabled: false,
    phase: "disabled",
    controlUrl: "",
    tailscaleIps: [],
    tags: [],
    tagged: false,
    port: EMBEDDED_TAILNET_SERVICE_PORT,
    binaryAvailable: true,
    ...overrides,
  };
}

describe("normalizeTailnetControlUrl", () => {
  it("normalizes empty, bare hosts, ports, and HTTPS origins", () => {
    expect(normalizeTailnetControlUrl("")).toBe("");
    expect(normalizeTailnetControlUrl("   ")).toBe("");
    expect(normalizeTailnetControlUrl("headscale.example.com")).toBe(
      "https://headscale.example.com",
    );
    expect(normalizeTailnetControlUrl("headscale.example.com:8443")).toBe(
      "https://headscale.example.com:8443",
    );
    expect(normalizeTailnetControlUrl("HTTPS://Headscale.Example.COM:443/")).toBe(
      "https://headscale.example.com",
    );
    expect(normalizeTailnetControlUrl("https://headscale.example.com:9443/")).toBe(
      "https://headscale.example.com:9443",
    );
    expect(normalizeTailnetControlUrl("https://headscale.example.com.:8443/")).toBe(
      "https://headscale.example.com:8443",
    );
    expect(normalizeTailnetControlUrl("[2001:db8::1]:8443")).toBe("https://[2001:db8::1]:8443");
    expect(normalizeTailnetControlUrl("https://[::ffff:192.0.2.1]/")).toBe(
      "https://[::ffff:192.0.2.1]",
    );
    expect(normalizeTailnetControlUrl("https://fußball.example/")).toBe(
      "https://xn--fuball-cta.example",
    );
  });

  it.each([
    "http://headscale.example.com",
    "ftp://headscale.example.com",
    "javascript:alert(1)",
    "https://user:pass@headscale.example.com",
    "https://user@headscale.example.com",
    "user@headscale.example.com",
    "https://headscale.example.com/path",
    "headscale.example.com/path",
    "https://headscale.example.com?query=1",
    "https://headscale.example.com#frag",
    "https://headscale.example.com\\path",
    "https://headscale.example.com:0",
    "https://headscale.example.com:99999",
    "https://headscale example.com",
    "https://head\tscale.example.com",
    "https://headscale.example.com..",
    "https://.headscale.example.com",
    "https://head..scale.example.com",
    "https://.",
    "//headscale.example.com",
  ])("rejects invalid control URL %s", (raw) => {
    expect(normalizeTailnetControlUrl(raw)).toBeNull();
  });
});

describe("isSafeTailnetLoginUrl", () => {
  it("accepts strict HTTPS URLs without credentials", () => {
    expect(isSafeTailnetLoginUrl("https://login.tailscale.com/a/1234567890")).toBe(true);
    expect(isSafeTailnetLoginUrl("https://headscale.example.com:8443/register/mkey:abc?x=1")).toBe(
      true,
    );
    expect(isSafeTailnetLoginUrl("https://login.tailscale.com/a/123?hint=user@example.com")).toBe(
      true,
    );
  });

  it.each([
    undefined,
    "",
    "http://login.tailscale.com/a/123",
    "javascript:alert(1)",
    "data:text/html,hi",
    "https://user:pass@login.tailscale.com/a/123",
    "https://user@login.tailscale.com/a/123",
    "https://evil.com\\@login.tailscale.com/a/123",
    " https://login.tailscale.com/a/123",
    "https://login.tailscale.com/a/123\nfoo",
    "https://",
    "https:///path",
    "https://.",
    "https://login.tailscale.com:0/a/123",
  ])("rejects unsafe login URL %s", (url) => {
    expect(isSafeTailnetLoginUrl(url)).toBe(false);
  });
});

describe("sanitizeTailnetHostnamePreview", () => {
  it("matches server DNS label sanitization", () => {
    expect(sanitizeTailnetHostnamePreview("")).toBeNull();
    expect(sanitizeTailnetHostnamePreview("   ")).toBeNull();
    expect(sanitizeTailnetHostnamePreview("My Studio Mac!")).toBe("my-studio-mac");
    expect(sanitizeTailnetHostnamePreview("---")).toBe("sunbringer");
    expect(sanitizeTailnetHostnamePreview("a".repeat(80))).toBe("a".repeat(63));
  });
});

describe("embeddedTailnetStatusDescription and tone", () => {
  it("formats running states with MagicDNS, IPv4 preference, hostname, and port", () => {
    const running = makeStatus({
      enabled: true,
      phase: "running",
      magicDnsName: "studio.tail.ts.net",
      tailscaleIps: ["fd7a:115c:a1e0::1", "100.64.0.12"],
      hostname: "studio",
    });
    expect(embeddedTailnetStatusDescription({ ...running, tagged: true })).toBe(
      "studio.tail.ts.net · 100.64.0.12",
    );
    expect(embeddedTailnetDirectUrl(running)).toBe("http://100.64.0.12:3773");
    expect(
      embeddedTailnetDirectUrl({ ...running, tailscaleIps: ["fd7a:115c:a1e0::1"], port: 8443 }),
    ).toBe("http://[fd7a:115c:a1e0::1]:8443");
    expect(embeddedTailnetDirectUrl({ ...running, tailscaleIps: [] })).toBe(
      "http://studio.tail.ts.net:3773",
    );
    expect(
      embeddedTailnetDirectUrl(makeStatus({ phase: "running", hostname: "localhost" })),
    ).toBeNull();
    expect(embeddedTailnetDirectUrl(makeStatus({ phase: "running" }))).toBeNull();

    expect(
      embeddedTailnetStatusDescription(
        makeStatus({
          enabled: true,
          phase: "running",
          tailscaleIps: ["100.64.0.12"],
          hostname: "studio",
          port: 3773,
        }),
      ),
    ).toBe("studio · 100.64.0.12 · port 3773");

    expect(
      embeddedTailnetStatusDescription(
        makeStatus({
          enabled: true,
          phase: "running",
          tailscaleIps: ["100.64.0.12"],
          port: 3773,
        }),
      ),
    ).toBe("100.64.0.12 · port 3773");
  });

  it("offers same-account discovery only for untagged hosts and honors the service tag alongside other tags", () => {
    const running = makeStatus({ enabled: true, phase: "running" });
    expect(embeddedTailnetDiscoveryMode(running)).toBe("sameAccount");
    expect(embeddedTailnetDiscoveryMode({ ...running, tags: ["tag:work"] })).toBe(
      "needsServiceTag",
    );
    expect(
      embeddedTailnetDiscoveryMode({
        ...running,
        tags: ["tag:work", "tag:sunbringer"],
        tagged: true,
      }),
    ).toBe("serviceTag");
  });

  it("preserves error messages and treats running nodes as connected regardless of tags", () => {
    const errored = makeStatus({
      enabled: true,
      phase: "error",
      error: "Control plane unreachable",
    });
    expect(embeddedTailnetStatusDescription(errored)).toBe("Control plane unreachable");
    expect(embeddedTailnetStatusTone(errored)).toBe("error");

    expect(
      embeddedTailnetStatusDescription(
        makeStatus({
          enabled: true,
          phase: "stopped",
          error: "Acme's policy does not allow remote clients.",
        }),
      ),
    ).toBe("Acme's policy does not allow remote clients.");

    expect(
      embeddedTailnetStatusTone(makeStatus({ enabled: true, phase: "running", tagged: true })),
    ).toBe("success");
    expect(
      embeddedTailnetStatusTone(makeStatus({ enabled: true, phase: "running", tagged: false })),
    ).toBe("success");
    expect(embeddedTailnetStatusTone(makeStatus({ enabled: true, phase: "needsLogin" }))).toBe(
      "warning",
    );
    expect(embeddedTailnetStatusTone(null)).toBe("muted");
  });

  it("tracks enrollment for showing reset identity action", () => {
    expect(hasEmbeddedTailnetEnrollment(null)).toBe(false);
    expect(hasEmbeddedTailnetEnrollment(makeStatus())).toBe(false);
    expect(hasEmbeddedTailnetEnrollment(makeStatus({ enabled: true, phase: "starting" }))).toBe(
      true,
    );
    expect(
      hasEmbeddedTailnetEnrollment(
        makeStatus({ enabled: false, phase: "disabled", magicDnsName: "box.tail.ts.net" }),
      ),
    ).toBe(true);
  });
});

describe("buildEmbeddedTailnetConfigureInput and dirty tracking", () => {
  it("validates Headscale control URLs and omits blank auth keys", () => {
    expect(
      buildEmbeddedTailnetConfigureInput({
        enabled: true,
        form: { useCustomControl: true, controlUrl: "   ", hostname: "", authKey: "" },
      }),
    ).toEqual({ ok: false, reason: "missingControlUrl" });

    expect(
      buildEmbeddedTailnetConfigureInput({
        enabled: true,
        form: {
          useCustomControl: true,
          controlUrl: "http://hs.example.com",
          hostname: "",
          authKey: "",
        },
      }),
    ).toEqual({ ok: false, reason: "invalidControlUrl" });

    expect(
      buildEmbeddedTailnetConfigureInput({
        enabled: true,
        form: {
          useCustomControl: true,
          controlUrl: "hs.example.com:8443",
          hostname: " studio ",
          authKey: " tskey-auth-123 ",
        },
      }),
    ).toEqual({
      ok: true,
      input: {
        enabled: true,
        controlUrl: "https://hs.example.com:8443",
        hostname: "studio",
        authKey: "tskey-auth-123",
      },
    });

    expect(
      buildEmbeddedTailnetConfigureInput({
        enabled: false,
        form: {
          useCustomControl: false,
          controlUrl: "http://ignored-when-off",
          hostname: "",
          authKey: "   ",
        },
      }),
    ).toEqual({
      ok: true,
      input: {
        enabled: false,
        controlUrl: "",
        hostname: "",
      },
    });

    expect(
      buildEmbeddedTailnetConfigureInput({
        enabled: true,
        form: {
          useCustomControl: true,
          controlUrl: "http://ignored-when-locked",
          hostname: "locked-host",
          authKey: "tskey-1",
        },
        omitControlUrl: true,
        omitHostname: true,
      }),
    ).toEqual({
      ok: true,
      input: {
        enabled: true,
        authKey: "tskey-1",
      },
    });
  });

  it("detects unsaved changes across control mode, URL, hostname, and auth key", () => {
    expect(
      isEmbeddedTailnetFormDirty({
        baseControlUrl: "",
        baseHostname: "",
        form: { useCustomControl: false, controlUrl: "", hostname: "", authKey: "" },
      }),
    ).toBe(false);
    expect(
      isEmbeddedTailnetFormDirty({
        baseControlUrl: "https://hs.example.com",
        baseHostname: "studio",
        form: {
          useCustomControl: true,
          controlUrl: "https://hs.example.com",
          hostname: "studio",
          authKey: "",
        },
      }),
    ).toBe(false);
    expect(
      isEmbeddedTailnetFormDirty({
        baseControlUrl: "",
        baseHostname: "",
        form: { useCustomControl: false, controlUrl: "", hostname: "", authKey: "tskey" },
      }),
    ).toBe(true);
  });
});
