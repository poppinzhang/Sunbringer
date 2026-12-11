import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { miniMaxAccount, readAccountState, readQuotaToken } from "./auth.ts";

it.layer(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer))("MiniMax account", (it) => {
  it.effect("scopes status and tokens to the region, client, selected home and expiry", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const cn = yield* miniMaxAccount("cn", dir);
      const global = yield* miniMaxAccount("global", dir);
      yield* fs.makeDirectory(cn.directory, { recursive: true });
      yield* fs.writeFileString(
        cn.stateFile,
        JSON.stringify({
          status: "authenticated",
          generation: 2,
          region: "cn",
          expiresAtMs: 4102444800000,
        }),
      );
      yield* fs.writeFileString(
        cn.credentialFile,
        JSON.stringify({
          schemaVersion: 1,
          records: {
            [cn.recordKey]: {
              clientId: "mcode-public",
              tokenType: "Bearer",
              accessToken: "fixture",
              expiresAtMs: 4102444800000,
            },
          },
        }),
      );
      expect((yield* readAccountState(cn)).auth.status).toBe("authenticated");
      expect((yield* readAccountState(global)).auth.status).toBe("unknown");
      expect((yield* readQuotaToken(cn))?.token === "fixture").toBe(true);
      yield* fs.makeDirectory(global.directory, { recursive: true });
      yield* fs.copyFile(cn.credentialFile, global.credentialFile);
      expect(yield* readQuotaToken(global)).toBeUndefined();
      yield* fs.writeFileString(cn.stateFile, '{"status":"anonymous","generation":3}');
      expect((yield* readAccountState(cn)).auth.status).toBe("unauthenticated");
    }),
  );
});
