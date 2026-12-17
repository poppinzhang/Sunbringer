import { describe, expect, it } from "vite-plus/test";
import { attachConsoleStdin, interactiveStdin } from "./consoleStdin.ts";

function makeFixture(overrides?: Parameters<typeof attachConsoleStdin>[0]) {
  const env: NodeJS.ProcessEnv = { SUNBRINGER_DESKTOP_CLI_LAUNCHER: "1" };
  let opened = 0;
  let attachedStdin: { readonly isTTY?: boolean } | undefined;
  const io: Parameters<typeof attachConsoleStdin>[0] = {
    platform: "win32",
    env,
    fstatSync: () => ({ isCharacterDevice: () => true }),
    openSync: () => {
      opened += 1;
      return 42;
    },
    closeSync: () => {},
    isatty: (fd) => fd !== 0,
    createReadStream: () => ({ isTTY: true, on: () => {} }),
    setStdin: (stdin) => {
      attachedStdin = stdin;
    },
    ...overrides,
  };
  return {
    io,
    env,
    openedCount: () => opened,
    attachedStdin: () => attachedStdin,
  };
}

describe("attachConsoleStdin", () => {
  it("reopens the console when Node replaces missing Windows stdin with NUL", () => {
    const fixture = makeFixture();

    expect(attachConsoleStdin(fixture.io)).toBe(42);
    expect(fixture.attachedStdin()?.isTTY).toBe(true);
    expect(interactiveStdin()).toBe(42);
    expect(fixture.env.SUNBRINGER_DESKTOP_CLI_LAUNCHER).toBeUndefined();
  });

  it("preserves redirected pipe input", () => {
    const fixture = makeFixture({
      fstatSync: () => ({ isCharacterDevice: () => false }),
    });

    expect(attachConsoleStdin(fixture.io)).toBeUndefined();
    expect(fixture.attachedStdin()).toBeUndefined();
    expect(interactiveStdin()).toBe("inherit");
    expect(fixture.openedCount()).toBe(0);
  });

  it("releases console reads on pause even if the console later closes", () => {
    let paused = () => {};
    let stopped = 0;
    const stream = {
      _handle: { reading: true, readStop: () => stopped++ } as
        | { reading: boolean; readStop(): void }
        | undefined,
      _readableState: { reading: true },
      on: (_event: "pause", listener: () => void) => {
        paused = listener;
      },
    };
    const { io } = makeFixture({ createReadStream: () => stream });
    expect(attachConsoleStdin(io)).toBe(42);
    paused();
    expect(stream._readableState.reading).toBe(false);
    expect(stream._handle?.reading).toBe(false);
    expect(stopped).toBe(1);
    stream._handle = undefined;
    expect(paused).not.toThrow();
  });

  it("still reopens a closed stdin", () => {
    const { io } = makeFixture({
      fstatSync: () => {
        throw new Error("EBADF");
      },
    });
    expect(attachConsoleStdin(io)).toBe(42);
    expect(interactiveStdin()).toBe(42);
  });

  it.each(["console input", "non-Windows"] as const)("leaves %s alone", (scenario) => {
    const fixture = makeFixture(
      scenario === "console input" ? { isatty: () => true } : { platform: "darwin" },
    );

    expect(attachConsoleStdin(fixture.io)).toBeUndefined();
    expect(interactiveStdin()).toBe("inherit");
    expect(fixture.openedCount()).toBe(0);
    expect(fixture.env.SUNBRINGER_DESKTOP_CLI_LAUNCHER).toBeUndefined();
  });

  it("keeps inherited input when CONIN$ cannot be opened", () => {
    const { io } = makeFixture({
      openSync: () => {
        throw new Error("ENOENT");
      },
    });
    expect(attachConsoleStdin(io)).toBeUndefined();
    expect(interactiveStdin()).toBe("inherit");
  });

  it("closes a reopened descriptor that is not a console", () => {
    const closed: number[] = [];
    const { io } = makeFixture({ isatty: (fd) => fd === 1, closeSync: (fd) => closed.push(fd) });
    expect(attachConsoleStdin(io)).toBeUndefined();
    expect(interactiveStdin()).toBe("inherit");
    expect(closed).toEqual([42]);
  });
});
