import { createScope, disposeScope, type ReactiveScope } from "@zwire/core";
import { createCollection, type Collection } from "@zwire/core/collections";
import { useEffect, useRef, useState } from "react";

interface Row {
  id: number;
  label: string;
  score: number;
}

interface CollectionState {
  scope: ReactiveScope;
  col: Collection<Row, number>;
  size: number;
}

function buildRows(count: number): Row[] {
  const rows: Row[] = new Array<Row>(count);
  let seed = 0x12345678;
  for (let i = 0; i < count; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    rows[i] = { id: i + 1, label: `Order #${i + 1}`, score: seed % 100_000 };
  }
  return rows;
}

function createIndexed(count: number): { state: CollectionState; buildMs: number; top: readonly Row[] } {
  const scope = createScope();
  const col = createCollection<Row, number>({
    scope,
    getId: (r) => r.id,
    compare: (a, b) => b.score - a.score,
  });
  const rows = buildRows(count);
  const t0 = performance.now();
  col.insertMany(rows);
  const topSignal = col.topK(5);
  const top = topSignal.get();
  const buildMs = performance.now() - t0;
  return { state: { scope, col, size: count }, buildMs, top };
}

export function TopKChurnDemo() {
  const [rowCount, setRowCount] = useState<number>(10_000);
  const [top5, setTop5] = useState<readonly Row[]>([]);
  const [buildMs, setBuildMs] = useState<number>(0);
  const [lastUsPerUpd, setLastUsPerUpd] = useState<number | null>(null);
  const [topChangedCount, setTopChangedCount] = useState<number>(0);
  const [totalUpdates, setTotalUpdates] = useState<number>(0);
  const ref = useRef<CollectionState | null>(null);

  const rebuild = (count: number) => {
    if (ref.current) disposeScope(ref.current.scope);
    const { state, buildMs: ms, top } = createIndexed(count);
    ref.current = state;
    setRowCount(count);
    setBuildMs(ms);
    setTop5(top);
    setLastUsPerUpd(null);
    setTopChangedCount(0);
    setTotalUpdates(0);
  };

  useEffect(() => {
    rebuild(10_000);
    return () => {
      if (ref.current) disposeScope(ref.current.scope);
    };
  }, []);

  const runRandomUpdates = (batchSize: number) => {
    const st = ref.current;
    if (!st) return;
    const topSig = st.col.topK(5);
    const prevTop = topSig.get();
    const t0 = performance.now();
    let changed = 0;
    for (let i = 0; i < batchSize; i++) {
      const id = 1 + Math.floor(Math.random() * st.size);
      const score = Math.floor(Math.random() * 100_000);
      st.col.upsert({ id, label: `Order #${id}`, score });
    }
    const nextTop = topSig.get();
    const elapsedMs = performance.now() - t0;
    if (nextTop !== prevTop) changed = 1;
    setTop5(nextTop);
    setLastUsPerUpd((elapsedMs * 1000) / batchSize);
    setTotalUpdates((n) => n + batchSize);
    setTopChangedCount((n) => n + changed);
  };

  const spikeTopRow = () => {
    const st = ref.current;
    if (!st) return;
    const topSig = st.col.topK(5);
    const currentMax = topSig.get()[0]?.score ?? 100_000;
    const id = 1 + Math.floor(Math.random() * st.size);
    const t0 = performance.now();
    st.col.upsert({ id, label: `Order #${id} ★`, score: currentMax + 250 });
    const nextTop = topSig.get();
    const elapsedUs = (performance.now() - t0) * 1000;
    setTop5(nextTop);
    setLastUsPerUpd(elapsedUs);
    setTotalUpdates((n) => n + 1);
    setTopChangedCount((n) => n + 1);
  };

  return (
    <div className="zw-demo">
      <div className="zw-demo__header">
        <span className="zw-demo__tag">@zwire/core/collections · chunked sorted block index</span>
        <div className="zw-segmented">
          {[10_000, 50_000].map((n) => (
            <button
              key={n}
              type="button"
              className={`zw-btn ${rowCount === n ? "zw-btn--primary" : "zw-btn--ghost"}`}
              onClick={() => rebuild(n)}
            >
              {(n / 1000).toFixed(0)}k rows
            </button>
          ))}
        </div>
      </div>

      <div className="zw-metrics">
        <div className="zw-metric">
          <span className="zw-metric__label">Index Build ({rowCount.toLocaleString("en-US")})</span>
          <strong className="zw-metric__value">{buildMs.toFixed(2)} ms</strong>
        </div>
        <div className="zw-metric zw-metric--accent">
          <span className="zw-metric__label">Last Update Latency</span>
          <strong className="zw-metric__value">
            {lastUsPerUpd === null ? "—" : `${lastUsPerUpd.toFixed(2)} µs/upd`}
          </strong>
        </div>
        <div className="zw-metric">
          <span className="zw-metric__label">Updates / Top-5 Changes</span>
          <strong className="zw-metric__value">
            {totalUpdates.toLocaleString("en-US")} / {topChangedCount}
          </strong>
        </div>
      </div>

      <div className="zw-actions">
        <button type="button" className="zw-btn zw-btn--primary" onClick={() => runRandomUpdates(1000)}>
          Apply 1,000 random updates
        </button>
        <button type="button" className="zw-btn zw-btn--server" onClick={spikeTopRow}>
          Spike random row to #1
        </button>
      </div>

      <table className="zw-table">
        <thead>
          <tr>
            <th>Rank</th>
            <th>Row</th>
            <th>Score</th>
          </tr>
        </thead>
        <tbody>
          {top5.map((row, idx) => (
            <tr key={row.id}>
              <td>#{idx + 1}</td>
              <td>{row.label}</td>
              <td>{row.score.toLocaleString("en-US")}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
