import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { DpopSigner } from "../src/dpop/signer.ts";

export interface RecordedDpopProof {
  readonly method: string;
  readonly url: string;
  readonly accessToken: string | undefined;
}

export interface FakeDpopSigner {
  readonly thumbprint: string;
  readonly proofs: Array<RecordedDpopProof>;
  /** How long the proof for a socket takes to sign. Other proofs are ready at once. */
  socketProofDelay: Duration.Input;
  readonly layer: Layer.Layer<DpopSigner>;
}

export const makeFakeDpopSigner = (thumbprint = "thumbprint-1"): FakeDpopSigner => {
  const proofs: Array<RecordedDpopProof> = [];
  let counter = 0;
  const service = DpopSigner.of({
    thumbprint: Effect.succeed(thumbprint),
    createProof: Effect.fnUntraced(function* (input) {
      const { pathname } = new URL(input.url);
      if (pathname === "/ws") yield* Effect.sleep(signer.socketProofDelay);
      proofs.push({ method: input.method, url: input.url, accessToken: input.accessToken });
      return `dpop-proof-${++counter}:${input.method}:${pathname}`;
    }),
  });
  const signer: FakeDpopSigner = {
    thumbprint,
    proofs,
    socketProofDelay: 0,
    layer: Layer.succeed(DpopSigner, service),
  };
  return signer;
};
