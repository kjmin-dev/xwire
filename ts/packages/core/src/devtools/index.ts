import { registerInstrumentation } from '../core/instrumentation.ts';
import { F_USER_EFFECT } from '../core/flags.ts';
import {
  AtomNode,
  ComputedNode,
  ScopeImpl,
  registerScopeCleanup,
  type DepNode,
  type EffectNode,
  type LayerIntentRecord,
} from '../core/internal.ts';
import type { ReactiveScope, ScopeOptions } from '../core/types.ts';

export interface GraphNode {
  readonly id: number;
  readonly kind: 'atom' | 'computed' | 'effect' | 'subscription';
  readonly label?: string;
  readonly dependencies: readonly number[];
  readonly subscribers: readonly number[];
  /** Ordered layer sequence numbers, one entry per active intent on this atom. */
  readonly optimisticLayers: readonly number[];
}

export interface InspectableScope extends ReactiveScope {
  inspectGraph(): readonly GraphNode[];
}

/** Record node identities weakly so opening DevTools preserves normal GC behavior. */
export function createInspectableScope(options?: ScopeOptions): InspectableScope {
  const scope = new ScopeImpl(options);
  const ids = new WeakMap<DepNode | EffectNode, number>();
  const nodes = new Map<number, { ref: WeakRef<DepNode>; label?: string }>();
  const reclaimed = new FinalizationRegistry<number>((id) => nodes.delete(id));
  let next = 0;

  function idOf(node: DepNode | EffectNode): number {
    const existing = ids.get(node);
    if (existing !== undefined) return existing;
    const id = ++next;
    ids.set(node, id);
    return id;
  }

  registerInstrumentation(scope, {
    onCreate(node, label) {
      const id = idOf(node);
      nodes.set(id, { ref: new WeakRef(node), label });
      reclaimed.register(node, id);
    },
  });
  registerScopeCleanup(scope, () => nodes.clear());

  return Object.assign(scope, {
    inspectGraph(): GraphNode[] {
      const result: GraphNode[] = [];
      for (const [id, { ref, label }] of nodes) {
        const node = ref.deref();
        if (!node) continue;
        const dependencies: number[] = [];
        const subscribers: number[] = [];
        if (node instanceof ComputedNode) {
          for (let link = node._deps; link; link = link.n) dependencies.push(idOf(link.d));
        }
        for (let link = node._subs; link; link = link.b) subscribers.push(idOf(link.s));
        const intents =
          node instanceof AtomNode
            ? (node._ext?.intents as LayerIntentRecord[] | undefined)
            : undefined;
        result.push({
          id,
          label,
          kind:
            node instanceof AtomNode ? 'atom' : node.flags & F_USER_EFFECT ? 'effect' : 'computed',
          dependencies,
          subscribers,
          optimisticLayers: intents?.map((intent) => intent.layer._seq) ?? [],
        });
      }
      for (let effect = scope._eh; effect; effect = effect._en) {
        result.push({
          id: idOf(effect),
          kind: 'subscription',
          dependencies: [idOf(effect._d.d)],
          subscribers: [],
          optimisticLayers: [],
        });
      }
      return result;
    },
  });
}
