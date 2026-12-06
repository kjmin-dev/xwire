import {
  atom,
  batch,
  computed,
  createScope,
  subscribe,
  type Atom,
  type Computed,
  type ReactiveScope,
} from "@zwire/core";
import { createOptimisticLayer, type OptimisticLayer } from "@zwire/core/tx";
import { useEffect, useRef, useState } from "react";

interface ActiveLayer {
  id: number;
  label: string;
  delta: number;
  layer: OptimisticLayer;
}

interface DemoEngine {
  scope: ReactiveScope;
  balance: Atom<number>;
  display: Computed<string>;
}

function makeEngine(): DemoEngine {
  const scope = createScope();
  const balance = atom(1000, { scope });
  const display = computed(() => `$${balance.get().toLocaleString("en-US")}`, { scope });
  return { scope, balance, display };
}

export function OptimisticRebaseDemo() {
  const engineRef = useRef<DemoEngine | null>(null);
  if (!engineRef.current) engineRef.current = makeEngine();

  const [committed, setCommitted] = useState(1000);
  const [effective, setEffective] = useState(1000);
  const [layers, setLayers] = useState<ActiveLayer[]>([]);
  const [events, setEvents] = useState<string[]>([
    "Initialized scope: committed balance = $1,000",
  ]);
  const nextId = useRef(1);

  useEffect(() => {
    const engine = engineRef.current!;
    const unsub = subscribe(engine.balance, (v) => setEffective(v), engine.scope);
    return () => {
      unsub();
    };
  }, []);

  const pushEvent = (msg: string) =>
    setEvents((prev) => [msg, ...prev].slice(0, 5));

  const addLayer = (label: string, delta: number) => {
    const engine = engineRef.current!;
    const layer = createOptimisticLayer(engine.scope);
    layer.update(engine.balance, (b) => b + delta);
    const id = nextId.current++;
    setLayers((prev) => [...prev, { id, label, delta, layer }]);
    setEffective(engine.balance.get());
    pushEvent(`#${id} ${label} (${delta >= 0 ? `+${delta}` : delta}) → UI ${engine.display.get()}`);
  };

  const serverPush = (delta: number) => {
    const engine = engineRef.current!;
    const nextCommitted = committed + delta;
    batch(() => {
      engine.balance.set(nextCommitted);
    }, engine.scope);
    setCommitted(nextCommitted);
    setEffective(engine.balance.get());
    pushEvent(
      `Server push ${delta >= 0 ? `+${delta}` : delta} → committed $${nextCommitted.toLocaleString("en-US")}, active layers auto-rebased → UI ${engine.display.get()}`,
    );
  };

  const settleOldest = () => {
    const engine = engineRef.current!;
    const [oldest, ...rest] = layers;
    if (!oldest) return;
    const nextCommitted = committed + oldest.delta;
    oldest.layer.settle(() => {
      engine.balance.set(nextCommitted);
    });
    setCommitted(nextCommitted);
    setLayers(rest);
    setEffective(engine.balance.get());
    pushEvent(
      `Settled #${oldest.id} atomically (zero flicker) → committed $${nextCommitted.toLocaleString("en-US")}, UI ${engine.display.get()}`,
    );
  };

  const revertOldest = () => {
    const engine = engineRef.current!;
    const [oldest, ...rest] = layers;
    if (!oldest) return;
    oldest.layer.revert();
    setLayers(rest);
    setEffective(engine.balance.get());
    pushEvent(`Reverted #${oldest.id} surgically → UI ${engine.display.get()}`);
  };

  const reset = () => {
    for (const item of [...layers].reverse()) {
      item.layer.revert();
    }
    const engine = engineRef.current!;
    engine.balance.set(1000);
    setCommitted(1000);
    setEffective(1000);
    setLayers([]);
    nextId.current = 1;
    setEvents(["Reset scope: committed balance = $1,000"]);
  };

  return (
    <div className="zw-demo">
      <div className="zw-demo__header">
        <span className="zw-demo__tag">@zwire/core/tx · live rebaseable layers</span>
        <button type="button" className="zw-btn zw-btn--ghost" onClick={reset}>
          Reset
        </button>
      </div>

      <div className="zw-metrics">
        <div className="zw-metric">
          <span className="zw-metric__label">Committed (Server)</span>
          <strong className="zw-metric__value">${committed.toLocaleString("en-US")}</strong>
        </div>
        <div className="zw-metric zw-metric--accent">
          <span className="zw-metric__label">Displayed UI (Rebased)</span>
          <strong className="zw-metric__value">${effective.toLocaleString("en-US")}</strong>
        </div>
        <div className="zw-metric">
          <span className="zw-metric__label">Active Layers</span>
          <strong className="zw-metric__value">{layers.length}</strong>
        </div>
      </div>

      <div className="zw-actions">
        <button type="button" className="zw-btn zw-btn--primary" onClick={() => addLayer("Reserve", -150)}>
          Reserve -$150
        </button>
        <button type="button" className="zw-btn zw-btn--primary" onClick={() => addLayer("Hold", -250)}>
          Hold -$250
        </button>
        <button type="button" className="zw-btn zw-btn--server" onClick={() => serverPush(500)}>
          Server Push +$500
        </button>
        <button
          type="button"
          className="zw-btn"
          disabled={layers.length === 0}
          onClick={settleOldest}
        >
          Settle oldest
        </button>
        <button
          type="button"
          className="zw-btn zw-btn--danger"
          disabled={layers.length === 0}
          onClick={revertOldest}
        >
          Revert oldest
        </button>
      </div>

      {layers.length > 0 && (
        <div className="zw-stack">
          <span className="zw-stack__title">Intent stack (replayed in creation order):</span>
          <div className="zw-pills">
            {layers.map((item) => (
              <span key={item.id} className="zw-pill">
                #{item.id} {item.label} ({item.delta >= 0 ? `+${item.delta}` : item.delta})
              </span>
            ))}
          </div>
        </div>
      )}

      <ul className="zw-log" aria-live="polite">
        {events.map((line, i) => (
          <li key={`${i}-${line}`}>{line}</li>
        ))}
      </ul>
    </div>
  );
}
