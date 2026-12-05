import assert from 'node:assert/strict';
import { createComponent, type Element as SolidElement } from 'solid-js';
import { renderToString } from '@solidjs/web';
import { createScope, defaultScope, type Atom, type ReactiveScope } from '../src/index.ts';
import {
  ScopeProvider,
  useAtomValue,
  useSelector,
  useSignal,
  useStoreScope,
} from '../src/solid/index.ts';
import { runClientScript, subLinkCount } from './adapters/harness.ts';

type User = { name: string; score: number };

function SsrProfile(props: { user: Atom<User>; expectedScope: ReactiveScope }): SolidElement {
  assert.strictEqual(useStoreScope(), props.expectedScope);
  const full = useAtomValue(props.user);
  const name = useSelector(props.user, (u) => u.name);
  const dynamic = useSignal(() => props.user);
  return `${name()}:${full().score}:${dynamic().score}`;
}

function renderProfile(scope: ReactiveScope, user: Atom<User>): string {
  return renderToString(
    () =>
      createComponent(ScopeProvider, {
        scope,
        get children(): SolidElement {
          return createComponent(SsrProfile, { user, expectedScope: scope });
        },
      }),
    { noScripts: true },
  );
}

function testSsrRenderingAndScopeIsolation(): void {
  // Requests render against isolated SSR scopes
  const ssr1 = createScope({ mode: 'ssr' });
  const ssr2 = createScope({ mode: 'ssr' });
  const user1 = ssr1.atom<User>({ name: 'Ada', score: 10 });
  const user2 = ssr2.atom<User>({ name: 'Grace', score: 20 });
  assert.strictEqual(renderProfile(ssr1, user1), 'Ada:10:10');
  assert.strictEqual(renderProfile(ssr2, user2), 'Grace:20:20');
  assert.strictEqual(subLinkCount(user1), 0);
  assert.strictEqual(subLinkCount(user2), 0);

  // A client-mode scope rendered on the server must not retain any subscription either:
  // the render root is disposed once the document has been produced.
  const clientScope = createScope();
  const clientUser = clientScope.atom<User>({ name: 'Linus', score: 30 });
  assert.strictEqual(renderProfile(clientScope, clientUser), 'Linus:30:30');
  assert.strictEqual(subLinkCount(clientUser), 0);

  // Without a provider the default scope is resolved
  const html = renderToString(
    () =>
      createComponent(() => {
        assert.strictEqual(useStoreScope(), defaultScope);
        return useSignal(clientUser, clientScope)().name;
      }, {}),
    { noScripts: true },
  );
  assert.strictEqual(html, 'Linus');
  assert.strictEqual(subLinkCount(clientUser), 0);
}

export function test23Solid2Adapter(): void {
  testSsrRenderingAndScopeIsolation();
  // Browser build + development diagnostics (ownership / strict-read checks) for the client half
  runClientScript('solid.client.ts', ['browser', 'development']);
}
