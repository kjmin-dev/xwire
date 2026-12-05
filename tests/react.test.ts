import assert from 'node:assert/strict';
import { act, createElement, startTransition, type ReactElement } from 'react';
import { renderToString } from 'react-dom/server';
import { Window } from 'happy-dom';
import { createScope, defaultScope, type Atom, type ReactiveScope } from '../src/index.ts';
import type { AtomNode, Link } from '../src/core/internal.ts';
import { createObjectStore } from '../src/object/index.ts';
import { createDeepStore } from '../src/compat/index.ts';
import {
  ScopeProvider,
  SelectorStabilizer,
  useAtomValue,
  useDeferredAtomValue,
  useDeferredSignal,
  useSelector,
  useSignal,
  useStoreScope,
} from '../src/react/index.ts';
import { SelectorStabilizer as DirectSelectorStabilizer } from '../src/react/stabilizer.ts';

function subLinkCount(node: unknown): number {
  let n = 0;
  for (let l: Link | undefined = (node as AtomNode<unknown>)._subs; l; l = l.b) n++;
  return n;
}

function SsrProfile(props: {
  user: Atom<{ name: string; score: number }>;
  expectedScope: ReactiveScope;
}): ReactElement {
  const activeScope = useStoreScope();
  assert.strictEqual(activeScope, props.expectedScope);
  const full = useAtomValue(props.user);
  const deferred = useDeferredAtomValue(props.user);
  const name = useSelector(props.user, (u) => u.name);
  return createElement(
    'div',
    null,
    `${name}:${full.score}:${deferred.value.score}:${String(deferred.isPending)}`,
  );
}

function testSsrRenderingAndScopeIsolation(): void {
  // Confirm re-export parity across both Node and Bun
  assert.strictEqual(SelectorStabilizer, DirectSelectorStabilizer);

  const ssr1 = createScope({ mode: 'ssr' });
  const ssr2 = createScope({ mode: 'ssr' });
  const user1 = ssr1.atom({ name: 'Ada', score: 10 });
  const user2 = ssr2.atom({ name: 'Grace', score: 20 });

  const html1 = renderToString(
    createElement(
      ScopeProvider,
      { scope: ssr1 },
      createElement(SsrProfile, { user: user1, expectedScope: ssr1 }),
    ),
  );
  const html2 = renderToString(
    createElement(
      ScopeProvider,
      { scope: ssr2 },
      createElement(SsrProfile, { user: user2, expectedScope: ssr2 }),
    ),
  );

  assert.strictEqual(html1, '<div>Ada:10:10:false</div>');
  assert.strictEqual(html2, '<div>Grace:20:20:false</div>');
  assert.strictEqual(subLinkCount(user1), 0);
  assert.strictEqual(subLinkCount(user2), 0);
}

async function testClientHooksWithDom(): Promise<void> {
  const win = new Window();
  const g = globalThis as Record<string, unknown>;
  const domKeys = [
    'window',
    'document',
    'HTMLElement',
    'Element',
    'Node',
    'DocumentFragment',
    'Text',
    'Event',
    'CustomEvent',
    'MutationObserver',
    'IS_REACT_ACT_ENVIRONMENT',
  ] as const;

  const savedDescriptors = new Map<string, PropertyDescriptor | undefined>();
  for (const key of domKeys) {
    savedDescriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  }

  g.window = win;
  g.document = win.document;
  g.HTMLElement = win.HTMLElement;
  g.Element = win.Element;
  g.Node = win.Node;
  g.DocumentFragment = win.DocumentFragment;
  g.Text = win.Text;
  g.Event = win.Event;
  g.CustomEvent = win.CustomEvent;
  g.MutationObserver = win.MutationObserver;
  g.IS_REACT_ACT_ENVIRONMENT = true;

  try {
    const { createRoot } = await import('react-dom/client');
    const container = win.document.createElement('div');
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);

    // 1) ScopeProvider, useStoreScope (default, nested, override), useSignal & batch coalescing
    const sc1 = createScope();
    const sc2 = createScope();
    const count = sc1.atom(1);
    const doubled = sc1.computed(() => count.get() * 2);

    const observedScopes: ReactiveScope[] = [];
    let signalRenders = 0;

    function ScopeAndSignalView(props: { overrideScope?: ReactiveScope }): ReactElement {
      signalRenders++;
      observedScopes.push(useStoreScope(props.overrideScope));
      const c = useSignal(count);
      const d = useAtomValue(doubled);
      return createElement('span', { id: 'sig' }, `${c}/${d}`);
    }

    // Without ScopeProvider -> resolves to defaultScope
    await act(async () => {
      root.render(createElement(ScopeAndSignalView));
    });
    assert.strictEqual(observedScopes[0], defaultScope);
    assert.strictEqual(container.textContent, '1/2');

    // Explicit override beats context
    await act(async () => {
      root.render(
        createElement(
          ScopeProvider,
          { scope: sc1 },
          createElement(ScopeAndSignalView, { overrideScope: sc2 }),
        ),
      );
    });
    assert.strictEqual(observedScopes[observedScopes.length - 1], sc2);

    // Context scope + reactive updates + batch coalescing
    await act(async () => {
      root.render(createElement(ScopeProvider, { scope: sc1 }, createElement(ScopeAndSignalView)));
    });
    assert.strictEqual(observedScopes[observedScopes.length - 1], sc1);
    const rendersBeforeBatch = signalRenders;

    await act(async () => {
      sc1.batch(() => {
        count.set(2);
        count.set(3);
        count.set(4);
      });
    });
    assert.strictEqual(container.textContent, '4/8');
    assert.strictEqual(signalRenders, rendersBeforeBatch + 1);

    // 2) useSelector: custom equals skips unrelated updates, preserves reference, handles selector swap
    type ProfileState = { user: { name: string }; unrelated: number };
    const profile = sc1.atom<ProfileState>({ user: { name: 'Ada' }, unrelated: 0 });
    let selectorRenders = 0;
    const seenSlices: { name: string }[] = [];

    function SelectorView(props: { prefix: string }): ReactElement {
      selectorRenders++;
      const slice = useSelector(
        profile,
        (s) => ({ name: `${props.prefix}${s.user.name}` }),
        (a, b) => a.name === b.name,
      );
      seenSlices.push(slice);
      return createElement('span', { id: 'sel' }, slice.name);
    }

    await act(async () => {
      root.render(
        createElement(ScopeProvider, { scope: sc1 }, createElement(SelectorView, { prefix: '' })),
      );
    });
    assert.strictEqual(container.textContent, 'Ada');
    assert.strictEqual(selectorRenders, 1);
    const firstSliceRef = seenSlices[0]!;

    // Unrelated field change must NOT trigger React re-render
    await act(async () => {
      profile.set((prev) => ({ ...prev, unrelated: prev.unrelated + 1 }));
    });
    assert.strictEqual(selectorRenders, 1);

    // Parent re-render with equivalent slice output preserves exact stabilized reference
    await act(async () => {
      root.render(
        createElement(ScopeProvider, { scope: sc1 }, createElement(SelectorView, { prefix: '' })),
      );
    });
    assert.strictEqual(selectorRenders, 2);
    assert.strictEqual(Object.is(seenSlices[1], firstSliceRef), true);

    // Relevant field change re-renders with new value
    await act(async () => {
      profile.set((prev) => ({ ...prev, user: { name: 'Grace' } }));
    });
    assert.strictEqual(container.textContent, 'Grace');
    assert.strictEqual(selectorRenders, 3);

    // Dynamic selector closure change (prefix prop) updates via useInsertionEffect committed sync
    await act(async () => {
      root.render(
        createElement(
          ScopeProvider,
          { scope: sc1 },
          createElement(SelectorView, { prefix: 'Dr. ' }),
        ),
      );
    });
    assert.strictEqual(container.textContent, 'Dr. Grace');

    await act(async () => {
      profile.set((prev) => ({ ...prev, user: { name: 'Hopper' } }));
    });
    assert.strictEqual(container.textContent, 'Dr. Hopper');

    // 3) useDeferredSignal + startTransition concurrent update
    const query = sc1.atom('init');
    const seenDeferred: { value: string; isPending: boolean }[] = [];

    function DeferredView(): ReactElement {
      const res = useDeferredSignal(query);
      seenDeferred.push(res);
      return createElement('span', { id: 'def' }, `${res.value}:${String(res.isPending)}`);
    }

    await act(async () => {
      root.render(createElement(ScopeProvider, { scope: sc1 }, createElement(DeferredView)));
    });
    assert.strictEqual(container.textContent, 'init:false');

    await act(async () => {
      startTransition(() => {
        query.set('search-term');
      });
    });
    assert.strictEqual(container.textContent, 'search-term:false');
    assert.ok(seenDeferred.some((entry) => entry.value === 'search-term'));

    // 4) Scoped ObjectStore & DeepStore work with useSignal / useSelector even without ScopeProvider
    const scopedObj = createObjectStore(sc1, { label: 'obj-1', extra: 0 });
    const scopedDeep = createDeepStore(sc1, { nested: { label: 'deep-1' }, extra: 0 });

    function ScopedStoresWithoutProviderView(): ReactElement {
      const objSnap = useSignal(scopedObj);
      const deepLabel = useSelector(scopedDeep, (s) => s.nested.label);
      return createElement('span', { id: 'stores' }, `${objSnap.label}|${deepLabel}`);
    }

    await act(async () => {
      root.render(createElement(ScopedStoresWithoutProviderView));
    });
    assert.strictEqual(container.textContent, 'obj-1|deep-1');

    await act(async () => {
      scopedObj.setKey('label', 'obj-2');
      scopedDeep.setKey('nested', { label: 'deep-2' });
    });
    assert.strictEqual(container.textContent, 'obj-2|deep-2');

    // 5) Unmounting cleans up ALL signal subscriptions (zero leaked links)
    await act(async () => {
      root.unmount();
    });
    assert.strictEqual(subLinkCount(count), 0);
    assert.strictEqual(subLinkCount(doubled), 0);
    assert.strictEqual(subLinkCount(profile), 0);
    assert.strictEqual(subLinkCount(query), 0);
    assert.strictEqual(subLinkCount((scopedObj as unknown as { _dep: AtomNode<number> })._dep), 0);
    assert.strictEqual(subLinkCount((scopedDeep as unknown as { _dep: AtomNode<number> })._dep), 0);
  } finally {
    for (const key of domKeys) {
      const desc = savedDescriptors.get(key);
      if (desc === undefined) {
        Reflect.deleteProperty(globalThis, key);
      } else {
        Object.defineProperty(globalThis, key, desc);
      }
    }
    await win.happyDOM.close();
  }
}

export async function test18React19RuntimeHooks(): Promise<void> {
  testSsrRenderingAndScopeIsolation();
  await testClientHooksWithDom();
}
