import { encode } from './wire.ts';
import type { ReactiveScope, Unsubscribe } from '../core/types.ts';
import { createSyncBridge, hydrate, type StatePatch, type SyncBridgeOptions } from './index.ts';

/** The generated wasm-bindgen interface of zwire_wasm::WireScope. */
export interface WasmWirePeer {
  snapshot(): string;
  applyPatches(json: string): void;
  takePatchBatch(): string | undefined;
}

export interface WasmConnection {
  /** Deliver Rust commits after a domain command, in their original batch order. */
  pull(): void;
  dispose(): void;
}

/** Attach one frontend scope to one Rust connection. The caller owns the WASM handle. */
export function connectWasm(
  scope: ReactiveScope,
  peer: WasmWirePeer,
  options?: Omit<SyncBridgeOptions, 'scope'>,
): WasmConnection {
  // The snapshot already includes commits queued before this synchronous handshake.
  while (peer.takePatchBatch() !== undefined) {
    // Drain the pre-snapshot batches.
  }
  hydrate(scope, JSON.parse(peer.snapshot()) as Record<string, unknown>);
  let deliver: ((batch: readonly StatePatch[]) => void) | undefined;
  const bridge = createSyncBridge(
    scope,
    {
      push(batch) {
        peer.applyPatches(encode(batch));
      },
      subscribe(listener): Unsubscribe {
        deliver = listener;
        return () => {
          deliver = undefined;
        };
      },
    },
    options,
  );
  let pulling = false;
  return {
    pull() {
      if (pulling) return;
      pulling = true;
      try {
        for (;;) {
          if (!deliver) break;
          const json = peer.takePatchBatch();
          if (json === undefined) break;
          deliver(JSON.parse(json) as StatePatch[]);
        }
      } finally {
        pulling = false;
      }
    },
    dispose: () => bridge.dispose(),
  };
}
