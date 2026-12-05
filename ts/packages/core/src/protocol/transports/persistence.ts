import type { StatePatch, SyncAdapter } from '../index.ts';
import { decodePatches, encode, report, type ErrorReporter } from './wire.ts';

export interface PersistenceOptions {
  /** Name of this application's snapshot in the store. */
  key: string;
  /** Application data version, independent of the IndexedDB structural version. Defaults to 1. */
  version?: number;
  onError?: ErrorReporter;
}

export interface LocalStorageOptions extends PersistenceOptions {
  storage?: Pick<Storage, 'getItem' | 'setItem'>;
}

export interface IndexedDbOptions extends PersistenceOptions {
  database?: string;
  factory?: IDBFactory;
}

function load(raw: unknown, version: number): StatePatch[] {
  if (raw === null || raw === undefined) return [];
  if (typeof raw !== 'string') throw new TypeError('Invalid stored snapshot');
  const snapshot: unknown = JSON.parse(raw);
  if (
    !snapshot ||
    typeof snapshot !== 'object' ||
    !('version' in snapshot) ||
    snapshot.version !== version ||
    !('patches' in snapshot)
  ) {
    throw new Error('Incompatible stored snapshot version');
  }
  return decodePatches(snapshot.patches);
}

function merge(raw: unknown, version: number, patches: readonly StatePatch[]): string {
  const values = new Map(load(raw, version).map((p) => [p.key, p]));
  for (const patch of patches) values.set(patch.key, patch);
  return encode({ version, patches: [...values.values()] });
}

/** A version mismatch leaves the previous snapshot intact and raises an error. */
export function createLocalStorageAdapter(options: LocalStorageOptions): SyncAdapter {
  const storage = (): Pick<Storage, 'getItem' | 'setItem'> =>
    options.storage ?? globalThis.localStorage;
  const version = options.version ?? 1;
  return {
    subscribe(listener) {
      let snapshot: StatePatch[];
      try {
        snapshot = load(storage().getItem(options.key), version);
      } catch (error) {
        report(options.onError, error);
        return () => {};
      }
      if (snapshot.length) listener(snapshot);
      return () => {};
    },
    push(patches) {
      try {
        const target = storage();
        target.setItem(options.key, merge(target.getItem(options.key), version, patches));
      } catch (error) {
        options.onError?.(error);
        throw error;
      }
    },
  };
}

const STORE = 'snapshots';

/** Independent read/write transactions merge with the latest committed snapshot. */
export function createIndexedDbAdapter(options: IndexedDbOptions): SyncAdapter {
  const version = options.version ?? 1;
  let connection: Promise<IDBDatabase> | undefined;
  let waiting: Set<string> | undefined;
  let subscribed = false;

  function database(): Promise<IDBDatabase> {
    if (connection) return connection;
    const opening = new Promise<IDBDatabase>((resolve, reject) => {
      const open = (options.factory ?? globalThis.indexedDB).open(options.database ?? 'zwire', 1);
      open.addEventListener('upgradeneeded', () => open.result.createObjectStore(STORE));
      open.addEventListener('error', () => reject(open.error));
      open.addEventListener('success', () => {
        const db = open.result;
        db.addEventListener('versionchange', () => {
          db.close();
          if (connection === opening) connection = undefined;
        });
        resolve(db);
      });
    }).catch((error: unknown) => {
      if (connection === opening) connection = undefined;
      throw error;
    });
    connection = opening;
    return opening;
  }

  async function transact(patches?: readonly StatePatch[]): Promise<StatePatch[]> {
    const db = await database();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, patches ? 'readwrite' : 'readonly');
      const store = tx.objectStore(STORE);
      const request = store.get(options.key);
      let snapshot: StatePatch[] = [];
      let failure: unknown;
      request.addEventListener('success', () => {
        try {
          if (patches) store.put(merge(request.result, version, patches), options.key);
          else snapshot = load(request.result, version);
        } catch (error) {
          failure = error;
          tx.abort();
        }
      });
      tx.addEventListener('complete', () => resolve(snapshot));
      tx.addEventListener('abort', () =>
        reject(failure ?? tx.error ?? new Error('IndexedDB transaction aborted')),
      );
    });
  }

  return {
    subscribe(listener) {
      if (subscribed) throw new Error('IndexedDB adapter already subscribed');
      subscribed = true;
      const touched = new Set<string>();
      waiting = touched;
      let active = true;
      async function restore(): Promise<void> {
        try {
          const snapshot = await transact();
          if (!active) return;
          waiting = undefined;
          const fresh = snapshot.filter(({ key }) => !touched.has(key));
          if (fresh.length) listener(fresh);
        } catch (error) {
          if (active) {
            waiting = undefined;
            report(options.onError, error);
          }
        }
      }
      void restore();
      return () => {
        if (!active) return;
        active = subscribed = false;
        waiting = undefined;
        // Already requested transactions retain the connection until completion.
        const current = connection;
        connection = undefined;
        void current?.then(
          (db) => db.close(),
          () => {},
        );
      };
    },
    async push(patches) {
      for (const { key } of patches) waiting?.add(key);
      try {
        // Freeze caller-owned mutable values before yielding to the database.
        await transact(decodePatches(JSON.parse(encode(patches))));
      } catch (error) {
        options.onError?.(error);
        throw error;
      }
    },
  };
}
