import { createElement as h, useState, type SubmitEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { createScope } from '@zwire/core';
import { useSignal } from '@zwire/react';
import { hydratable } from '@zwire/core/protocol';
import { connectWasm } from '@zwire/core/protocol/wasm';
import { createOptimisticLayer, type OptimisticLayer } from '@zwire/core/tx';

import type { OrderBook } from './dist/engine.js';

export function mountBook(container: Element, engine: OrderBook): () => void {
  const scope = createScope();
  const peer = engine.connect(crypto.randomUUID());
  const connection = connectWasm(scope, peer);
  const balance = hydratable('balance', 0, { scope });
  const best = hydratable('best', 0, { scope });
  const note = hydratable('note', '', { scope });
  let reservation: OptimisticLayer | undefined;

  function Book() {
    const available = useSignal(balance, { scope });
    const bid = useSignal(best, { scope });
    const [held, setHeld] = useState(false);
    const [ack, setAck] = useState('');
    return h(
      'main',
      null,
      h('h1', null, 'Live order book'),
      h(
        'dl',
        null,
        h('dt', null, 'Best bid'),
        h('dd', { id: 'best' }, bid),
        h('dt', null, 'Available balance'),
        h('dd', { id: 'balance' }, available),
      ),
      h(
        'button',
        {
          id: 'hold',
          onClick() {
            if (reservation) {
              reservation.revert();
              reservation = undefined;
            } else {
              reservation = createOptimisticLayer(scope);
              reservation.update(balance, (value) => value - 150);
            }
            setHeld(Boolean(reservation));
          },
        },
        held ? 'Release reservation' : 'Reserve 150',
      ),
      h(
        'button',
        {
          id: 'market',
          onClick() {
            engine.updateMarket();
            connection.pull();
          },
        },
        'Apply market update',
      ),
      h(
        'form',
        {
          onSubmit(event: SubmitEvent<HTMLFormElement>) {
            event.preventDefault();
            const input = event.currentTarget.elements.namedItem('note') as HTMLInputElement;
            note.set(input.value);
            setAck(engine.note());
          },
        },
        h('label', null, 'Desk note ', h('input', { name: 'note' })),
        h('button', { type: 'submit' }, 'Save in Rust'),
      ),
      h('output', { id: 'ack' }, ack),
    );
  }

  const root = createRoot(container);
  root.render(h(Book));
  return () => {
    root.unmount();
    reservation?.revert();
    connection.dispose();
    scope.dispose();
    peer.free();
  };
}
