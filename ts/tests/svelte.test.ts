import assert from 'node:assert/strict';
import { render } from 'svelte/server';
import { createScope, defaultScope, type ReactiveScope, atom } from '@zwire/core';
import { dehydrate, hydratable } from '@zwire/core/protocol';
import { toReadable, useSignal, useScope } from '@zwire/svelte';
import { runClientScript, subLinkCount } from './adapters/harness.ts';
import { loadFixtures } from './adapters/svelte-fixtures.ts';

type User = { name: string; score: number };

async function testSsrRenderingAndScopeIsolation(): Promise<string> {
  const { components } = await loadFixtures('server', false);
  const renderProfile = (scope: ReactiveScope | undefined, user: unknown): string => {
    const observed: ReactiveScope[] = [];
    const childProps = { user, report: (s: ReactiveScope) => observed.push(s) };
    const { body } =
      scope === undefined
        ? render(components.Profile, { props: childProps })
        : render(components.Provider, {
            props: { scope, Child: components.Profile, childProps },
          });
    assert.strictEqual(observed[0], scope ?? defaultScope);
    return body;
  };

  // Requests render against isolated SSR scopes
  const ssr1 = createScope({ mode: 'ssr' });
  const ssr2 = createScope({ mode: 'ssr' });
  const user1 = atom<User>({ name: 'Ada', score: 10 }, { scope: ssr1 });
  const user2 = atom<User>({ name: 'Grace', score: 20 }, { scope: ssr2 });
  assert.ok(renderProfile(ssr1, user1).includes('<div>Ada:10:10:10:10</div>'));
  assert.ok(renderProfile(ssr2, user2).includes('<div>Grace:20:20:20:20</div>'));
  assert.strictEqual(subLinkCount(user1), 0);
  assert.strictEqual(subLinkCount(user2), 0);

  // A client-mode scope rendered on the server must not retain any subscription either:
  // `createSubscriber` never starts on the server and `$store` reads unsubscribe immediately.
  const clientScope = createScope();
  const clientUser = atom<User>({ name: 'Linus', score: 30 }, { scope: clientScope });
  assert.ok(renderProfile(clientScope, clientUser).includes('<div>Linus:30:30:30:30</div>'));
  assert.ok(renderProfile(undefined, clientUser).includes('<div>Linus:30:30:30:30</div>'));
  assert.strictEqual(subLinkCount(clientUser), 0);

  // Outside component initialisation the adapter still reads through
  assert.strictEqual(useScope(), defaultScope);
  assert.strictEqual(useSignal(clientUser).current.name, 'Linus');
  const seen: string[] = [];
  toReadable(clientUser).subscribe((u) => seen.push(u.name))();
  assert.deepStrictEqual(seen, ['Linus']);
  assert.strictEqual(subLinkCount(clientUser), 0);

  // Server half of the SSR -> dehydrate -> JSON -> hydrate E2E; the client half hydrates it
  const serverScope = createScope({ mode: 'ssr' });
  const title = hydratable('title', 'SSR-Ada', { scope: serverScope });
  const clicks = hydratable('clicks', 7, { scope: serverScope });
  const { body } = render(components.Provider, {
    props: { scope: serverScope, Child: components.Hydrated, childProps: { title, clicks } },
  });
  assert.ok(body.includes('<section id="ssr-app">SSR-Ada#7</section>'), body);
  return JSON.stringify({ body, payload: dehydrate(serverScope) });
}

export async function test24Svelte5Adapter(): Promise<void> {
  const ssrPayload = await testSsrRenderingAndScopeIsolation();
  // Svelte resolves its client runtime through `browser`; `development` enables its dev warnings
  runClientScript('svelte.client.ts', ['browser', 'development'], {
    ZWIRE_SVELTE_SSR: ssrPayload,
  });
}
