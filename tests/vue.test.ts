import assert from 'node:assert/strict';
import { createSSRApp, defineComponent, h, type PropType } from 'vue';
import { renderToString } from 'vue/server-renderer';
import { createScope, defaultScope, type Atom, type ReactiveScope } from '../src/index.ts';
import {
  ScopeProvider,
  useAtom,
  useAtomValue,
  useSelector,
  useSignal,
  useStoreScope,
} from '../src/vue/index.ts';
import { runClientScript, subLinkCount } from './adapters/harness.ts';

type User = { name: string; score: number };

const SsrProfile = defineComponent({
  props: {
    user: { type: Object as PropType<Atom<User>>, required: true },
    expectedScope: { type: Object as PropType<ReactiveScope>, required: true },
  },
  setup(props) {
    assert.strictEqual(useStoreScope(), props.expectedScope);
    const full = useAtomValue(props.user);
    const name = useSelector(props.user, (u) => u.name);
    const model = useAtom(props.user);
    return () => h('div', `${name.value}:${full.value.score}:${model.value.score}`);
  },
});

function renderProfile(scope: ReactiveScope, user: Atom<User>): Promise<string> {
  return renderToString(
    createSSRApp({
      render: () =>
        h(ScopeProvider, { scope }, () => h(SsrProfile, { user, expectedScope: scope })),
    }),
  );
}

async function testSsrRenderingAndScopeIsolation(): Promise<void> {
  // Concurrent requests render against isolated SSR scopes
  const ssr1 = createScope({ mode: 'ssr' });
  const ssr2 = createScope({ mode: 'ssr' });
  const user1 = ssr1.atom<User>({ name: 'Ada', score: 10 });
  const user2 = ssr2.atom<User>({ name: 'Grace', score: 20 });
  const [html1, html2] = await Promise.all([
    renderProfile(ssr1, user1),
    renderProfile(ssr2, user2),
  ]);
  assert.ok(html1.includes('<div>Ada:10:10</div>'), html1);
  assert.ok(html2.includes('<div>Grace:20:20</div>'), html2);
  assert.strictEqual(subLinkCount(user1), 0);
  assert.strictEqual(subLinkCount(user2), 0);

  // A client-mode scope rendered on the server must not retain any subscription either:
  // Vue stops setup-time watchers once the request has rendered.
  const clientScope = createScope();
  const clientUser = clientScope.atom<User>({ name: 'Linus', score: 30 });
  const html3 = await renderProfile(clientScope, clientUser);
  assert.ok(html3.includes('<div>Linus:30:30</div>'), html3);
  assert.strictEqual(subLinkCount(clientUser), 0);

  // Without a provider the default scope is injected
  const Probe = defineComponent({
    setup() {
      assert.strictEqual(useStoreScope(), defaultScope);
      const value = useSignal(clientUser, clientScope);
      return () => h('p', value.value.name);
    },
  });
  assert.strictEqual(await renderToString(createSSRApp(Probe)), '<p>Linus</p>');
  assert.strictEqual(subLinkCount(clientUser), 0);
}

export async function test22Vue3Adapter(): Promise<void> {
  await testSsrRenderingAndScopeIsolation();
  runClientScript('vue.client.ts');
}
