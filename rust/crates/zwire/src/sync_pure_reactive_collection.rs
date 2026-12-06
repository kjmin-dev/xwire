//! High-throughput thread-safe reactive collection backed directly by
//! [`zwire_collections::KeyedCollection`] (`BTreeSet<(S, K, u32)>` ordered index with cached
//! `(S, K)` Top-K boundary pruning).
//!
//! Mirrors [`crate::PureReactiveCollection`] 1:1 on [`SyncScope`]: user `update` callbacks and
//! all [`SyncScope`] calls execute strictly outside the collection's `RwLock` guards (pure index
//! predicates `id`, `sort_key`, and `filter` run under the index lock without ever acquiring
//! [`SyncScope`]'s lock), and `top_k_signal` returns a direct [`SyncSignal<Vec<T>>`] without an
//! intermediate `SyncComputed` wrapper.

use alloc::boxed::Box;
use alloc::collections::BTreeMap;
use alloc::sync::{Arc, Weak};
use alloc::vec::Vec;
use core::fmt;
use core::marker::PhantomData;
use core::sync::atomic::{AtomicBool, AtomicU64, Ordering as AtomicOrdering};
use std::sync::{OnceLock, PoisonError, RwLock};

use zwire_collections::{AcceptAll, ItemFilter, KeyedCollection, TopKViewId};
use zwire_core::{SyncAtom, SyncAtomOptions, SyncScope, SyncSignal, WeakSyncScope};

type ArcIdFn<T, K> = Box<dyn Fn(&Arc<T>) -> K + Send + Sync>;
type ArcSkFn<T, S> = Box<dyn Fn(&Arc<T>) -> S + Send + Sync>;
type ArcFltFn<T> = Box<dyn Fn(&Arc<T>) -> bool + Send + Sync>;

struct WatchedPureTopK<T: Send + Sync + 'static> {
    view_id: TopKViewId,
    atom: SyncAtom<Vec<T>>,
    watched: Arc<AtomicBool>,
    published_ver: Arc<AtomicU64>,
}

struct SyncPureState<T, K, S>
where
    T: Send + Sync + 'static,
    K: Send + Sync + 'static,
    S: Send + Sync + 'static,
{
    index: KeyedCollection<Arc<T>, K, S, ArcIdFn<T, K>, ArcSkFn<T, S>, ArcFltFn<T>>,
    views: Vec<WatchedPureTopK<T>>,
    cached_top_k: BTreeMap<usize, SyncAtom<Vec<T>>>,
}

struct SyncPureInner<T, K, S>
where
    T: Send + Sync + 'static,
    K: Send + Sync + 'static,
    S: Send + Sync + 'static,
{
    scope: WeakSyncScope,
    state: RwLock<SyncPureState<T, K, S>>,
}

type DirtyPureUpdate<T> = (TopKViewId, SyncAtom<Vec<T>>, Arc<AtomicU64>, u64, Vec<T>);

#[inline]
fn advance_version(published_ver: &AtomicU64, target: u64) -> bool {
    let mut cur = published_ver.load(AtomicOrdering::Acquire);
    while target > cur {
        match published_ver.compare_exchange_weak(
            cur,
            target,
            AtomicOrdering::AcqRel,
            AtomicOrdering::Acquire,
        ) {
            Ok(_) => return true,
            Err(actual) => cur = actual,
        }
    }
    false
}

fn publish_view_snapshot<T, F>(
    scope: &SyncScope,
    atom: SyncAtom<Vec<T>>,
    published_ver: &AtomicU64,
    mut ver: u64,
    mut snapshot: Vec<T>,
    silent: bool,
    mut read_latest: F,
) where
    T: Clone + PartialEq + Send + Sync + 'static,
    F: FnMut() -> Option<(u64, Vec<T>)>,
{
    if !advance_version(published_ver, ver) {
        return;
    }
    loop {
        if silent {
            zwire_core::internal::sync_update_external_silent(scope, atom, snapshot);
        } else {
            scope.set(atom, snapshot);
        }
        let latest_pub = published_ver.load(AtomicOrdering::Acquire);
        if latest_pub == ver {
            break;
        }
        let Some((cur_ver, cur_snap)) = read_latest() else {
            break;
        };
        if cur_ver <= ver {
            break;
        }
        let _ = advance_version(published_ver, cur_ver);
        ver = cur_ver;
        snapshot = cur_snap;
    }
}

/// Thread-safe high-throughput reactive collection backed directly by
/// [`zwire_collections::KeyedCollection`] (`BTreeSet<(S, K, u32)>` with cached `(S, K)` Top-K
/// boundary pruning).
pub struct SyncPureReactiveCollection<T, K, S, IdFn, SkFn, Flt = AcceptAll>
where
    T: Clone + PartialEq + Send + Sync + 'static,
    K: Ord + Clone + Send + Sync + 'static,
    S: Ord + Copy + Send + Sync + 'static,
    IdFn: Fn(&T) -> K + Send + Sync + 'static,
    SkFn: Fn(&T) -> S + Send + Sync + 'static,
    Flt: ItemFilter<T> + Send + Sync + 'static,
{
    scope: SyncScope,
    id: Arc<IdFn>,
    inner: Arc<SyncPureInner<T, K, S>>,
    _marker: PhantomData<(SkFn, Flt)>,
}

impl<T, K, S, IdFn, SkFn, Flt> fmt::Debug for SyncPureReactiveCollection<T, K, S, IdFn, SkFn, Flt>
where
    T: Clone + PartialEq + Send + Sync + 'static,
    K: Ord + Clone + Send + Sync + 'static,
    S: Ord + Copy + Send + Sync + 'static,
    IdFn: Fn(&T) -> K + Send + Sync + 'static,
    SkFn: Fn(&T) -> S + Send + Sync + 'static,
    Flt: ItemFilter<T> + Send + Sync + 'static,
{
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let mut s = f.debug_struct("SyncPureReactiveCollection");
        if let Ok(state) = self.inner.state.try_read() {
            s.field("len", &state.index.len())
                .field("indexed_len", &state.index.indexed_len())
                .field("version", &state.index.version());
        } else {
            s.field("state", &"<locked>");
        }
        s.finish_non_exhaustive()
    }
}

impl<T, K, S, IdFn, SkFn> SyncPureReactiveCollection<T, K, S, IdFn, SkFn, AcceptAll>
where
    T: Clone + PartialEq + Send + Sync + 'static,
    K: Ord + Clone + Send + Sync + 'static,
    S: Ord + Copy + Send + Sync + 'static,
    IdFn: Fn(&T) -> K + Send + Sync + 'static,
    SkFn: Fn(&T) -> S + Send + Sync + 'static,
{
    /// Creates an unfiltered thread-safe sort-key reactive collection bound to `scope`.
    pub fn new(scope: &SyncScope, get_id: IdFn, sort_key: SkFn) -> Self {
        Self::from_parts(scope, get_id, sort_key, AcceptAll)
    }
}

impl<T, K, S, IdFn, SkFn, Flt> SyncPureReactiveCollection<T, K, S, IdFn, SkFn, Flt>
where
    T: Clone + PartialEq + Send + Sync + 'static,
    K: Ord + Clone + Send + Sync + 'static,
    S: Ord + Copy + Send + Sync + 'static,
    IdFn: Fn(&T) -> K + Send + Sync + 'static,
    SkFn: Fn(&T) -> S + Send + Sync + 'static,
    Flt: Fn(&T) -> bool + Send + Sync + 'static,
{
    /// Creates a filtered thread-safe sort-key reactive collection bound to `scope`.
    pub fn with_filter(scope: &SyncScope, get_id: IdFn, sort_key: SkFn, filter: Flt) -> Self {
        Self::from_parts(scope, get_id, sort_key, filter)
    }
}

impl<T, K, S, IdFn, SkFn, Flt> SyncPureReactiveCollection<T, K, S, IdFn, SkFn, Flt>
where
    T: Clone + PartialEq + Send + Sync + 'static,
    K: Ord + Clone + Send + Sync + 'static,
    S: Ord + Copy + Send + Sync + 'static,
    IdFn: Fn(&T) -> K + Send + Sync + 'static,
    SkFn: Fn(&T) -> S + Send + Sync + 'static,
    Flt: ItemFilter<T> + Send + Sync + 'static,
{
    /// Creates a thread-safe sort-key reactive collection with any [`ItemFilter<T>`]
    /// implementation.
    pub fn from_parts(scope: &SyncScope, get_id: IdFn, sort_key: SkFn, filter: Flt) -> Self {
        let id = Arc::new(get_id);
        let id_for_col = Arc::clone(&id);
        let id_fn: ArcIdFn<T, K> = Box::new(move |item: &Arc<T>| id_for_col(item));
        let sk_fn: ArcSkFn<T, S> = Box::new(move |item: &Arc<T>| sort_key(item));
        let flt_fn: ArcFltFn<T> = Box::new(move |item: &Arc<T>| filter.matches(item));
        let index = KeyedCollection::from_parts(id_fn, sk_fn, flt_fn);

        Self {
            scope: scope.clone(),
            id,
            inner: Arc::new(SyncPureInner {
                scope: scope.downgrade(),
                state: RwLock::new(SyncPureState {
                    index,
                    views: Vec::new(),
                    cached_top_k: BTreeMap::new(),
                }),
            }),
            _marker: PhantomData,
        }
    }

    /// Total number of stored items (including items excluded by the filter).
    #[inline]
    pub fn len(&self) -> usize {
        self.inner
            .state
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .index
            .len()
    }

    /// Returns `true` if the collection stores no items.
    #[inline]
    pub fn is_empty(&self) -> bool {
        self.inner
            .state
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .index
            .is_empty()
    }

    /// Number of items currently passing the filter and present in the sorted index.
    #[inline]
    pub fn indexed_len(&self) -> usize {
        self.inner
            .state
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .index
            .indexed_len()
    }

    /// Returns a zero-copy `Arc<T>` snapshot of the stored item for `id`, if present.
    #[inline]
    pub fn get(&self, id: &K) -> Option<Arc<T>> {
        self.inner
            .state
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .index
            .get(id)
            .cloned()
    }

    /// Returns `true` if `id` exists in the collection.
    #[inline]
    pub fn contains_key(&self, id: &K) -> bool {
        self.inner
            .state
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .index
            .contains_key(id)
    }

    /// Returns a cloned snapshot of the current top `k` indexed items.
    #[inline]
    pub fn get_top_k(&self, k: usize) -> Vec<T> {
        let state = self
            .inner
            .state
            .read()
            .unwrap_or_else(PoisonError::into_inner);
        state
            .index
            .top_k_refs(k)
            .into_iter()
            .map(|r| (**r).clone())
            .collect()
    }

    /// Inserts or replaces an item and incrementally updates any affected watched Top-K signals.
    pub fn upsert(&self, item: T) {
        let dirty = {
            let mut state = self
                .inner
                .state
                .write()
                .unwrap_or_else(PoisonError::into_inner);
            state.index.upsert(Arc::new(item));
            collect_dirty_watched(&mut state)
        };
        self.publish_dirty(dirty);
    }

    /// Inserts or replaces a batch of items and updates any affected watched Top-K signals.
    pub fn upsert_many<I>(&self, items: I)
    where
        I: IntoIterator<Item = T>,
    {
        let batch: Vec<Arc<T>> = items.into_iter().map(Arc::new).collect();
        if batch.is_empty() {
            return;
        }
        let dirty = {
            let mut state = self
                .inner
                .state
                .write()
                .unwrap_or_else(PoisonError::into_inner);
            state.index.upsert_many(batch);
            collect_dirty_watched(&mut state)
        };
        self.publish_dirty(dirty);
    }

    /// Updates a detached snapshot and migrates changed keys. Returns `false` if the
    /// original row was removed or replaced before publication.
    pub fn update(&self, id: &K, f: impl FnOnce(&T) -> T) -> bool {
        let Some(original) = self.get(id) else {
            return false;
        };
        let next = Arc::new(f(&original));
        let next_id = (self.id)(&next);
        let (dirty, _removed) = {
            let mut state = self
                .inner
                .state
                .write()
                .unwrap_or_else(PoisonError::into_inner);
            if !state
                .index
                .get(id)
                .is_some_and(|cur| Arc::ptr_eq(cur, &original))
            {
                return false;
            }
            let removed = if &next_id == id {
                None
            } else {
                state.index.delete(id)
            };
            state.index.upsert(next);
            (collect_dirty_watched(&mut state), removed)
        };
        self.publish_dirty(dirty);
        true
    }

    /// Deletes an item by key, returning the removed `Arc<T>` payload if present.
    pub fn delete(&self, id: &K) -> Option<Arc<T>> {
        let (removed, dirty) = {
            let mut state = self
                .inner
                .state
                .write()
                .unwrap_or_else(PoisonError::into_inner);
            let removed = state.index.delete(id)?;
            let dirty = collect_dirty_watched(&mut state);
            (removed, dirty)
        };
        self.publish_dirty(dirty);
        Some(removed)
    }

    /// Removes all items from the collection.
    pub fn clear(&self) {
        let dirty = {
            let mut state = self
                .inner
                .state
                .write()
                .unwrap_or_else(PoisonError::into_inner);
            if state.index.is_empty() {
                return;
            }
            state.index.clear();
            collect_dirty_watched(&mut state)
        };
        self.publish_dirty(dirty);
    }

    /// Creates (or returns a cached live) first-class reactive [`SyncSignal<Vec<T>>`] tracking
    /// the exact top `k` items.
    ///
    /// Mutations strictly outside the K-th boundary skip materialization and propagation in `O(1)`.
    pub fn top_k_signal(&self, k: usize) -> SyncSignal<Vec<T>> {
        self.prune_disposed_views();
        loop {
            let cached = {
                let state = self
                    .inner
                    .state
                    .read()
                    .unwrap_or_else(PoisonError::into_inner);
                state.cached_top_k.get(&k).copied()
            };
            if let Some(atom) = cached
                && self.scope.contains_node(atom.id())
            {
                return atom.as_signal();
            }

            let (view_id, initial, init_ver) = {
                let mut state = self
                    .inner
                    .state
                    .write()
                    .unwrap_or_else(PoisonError::into_inner);
                let view_id = state.index.watch_top_k(k);
                let initial = state.index.view_mapped(view_id, |r| (**r).clone());
                let init_ver = state.index.view_version(view_id).unwrap_or(0);
                (view_id, initial, init_ver)
            };

            let watched = Arc::new(AtomicBool::new(false));
            let published_ver = Arc::new(AtomicU64::new(init_ver));
            let atom_slot: Arc<OnceLock<SyncAtom<Vec<T>>>> = Arc::new(OnceLock::new());

            let watch_flag = Arc::clone(&watched);
            let watch_pub = Arc::clone(&published_ver);
            let watch_slot = Arc::clone(&atom_slot);
            let watch_inner: Weak<SyncPureInner<T, K, S>> = Arc::downgrade(&self.inner);

            let unwatch_flag = Arc::clone(&watched);

            let view_atom = self.scope.atom_with_eq(
                initial,
                SyncAtomOptions::new()
                    .on_watched(move || {
                        watch_flag.store(true, AtomicOrdering::SeqCst);
                        if let Some(inner) = watch_inner.upgrade()
                            && let Some(sc) = inner.scope.upgrade()
                            && let Some(&atom) = watch_slot.get()
                        {
                            let maybe_next = {
                                let mut state =
                                    inner.state.write().unwrap_or_else(PoisonError::into_inner);
                                let synced = state.index.sync_view(view_id);
                                let ver = state.index.view_version(view_id).unwrap_or(0);
                                if synced || ver > watch_pub.load(AtomicOrdering::Acquire) {
                                    Some((ver, state.index.view_mapped(view_id, |r| (**r).clone())))
                                } else {
                                    None
                                }
                            };
                            if let Some((ver, snap)) = maybe_next {
                                publish_view_snapshot(
                                    &sc,
                                    atom,
                                    &watch_pub,
                                    ver,
                                    snap,
                                    false,
                                    || {
                                        let state = inner
                                            .state
                                            .read()
                                            .unwrap_or_else(PoisonError::into_inner);
                                        let cur_ver = state.index.view_version(view_id)?;
                                        Some((
                                            cur_ver,
                                            state.index.view_mapped(view_id, |r| (**r).clone()),
                                        ))
                                    },
                                );
                            }
                        }
                        None
                    })
                    .on_unwatched(move || {
                        unwatch_flag.store(false, AtomicOrdering::Release);
                    }),
            );
            let _ = atom_slot.set(view_atom);

            let poll_inner: Weak<SyncPureInner<T, K, S>> = Arc::downgrade(&self.inner);
            let poll_pub = Arc::clone(&published_ver);
            self.scope.set_external_poller(view_atom, move || {
                let Some(inner) = poll_inner.upgrade() else {
                    return;
                };
                let is_dirty = {
                    let state = inner.state.read().unwrap_or_else(PoisonError::into_inner);
                    state.index.is_view_dirty(view_id)
                };
                if !is_dirty {
                    return;
                }
                let maybe_next = {
                    let mut state = inner.state.write().unwrap_or_else(PoisonError::into_inner);
                    if state.index.sync_view(view_id) {
                        let ver = state.index.view_version(view_id).unwrap_or(0);
                        Some((ver, state.index.view_mapped(view_id, |r| (**r).clone())))
                    } else {
                        None
                    }
                };
                if let Some((ver, snap)) = maybe_next
                    && let Some(sc) = inner.scope.upgrade()
                {
                    publish_view_snapshot(&sc, view_atom, &poll_pub, ver, snap, true, || {
                        let state = inner.state.read().unwrap_or_else(PoisonError::into_inner);
                        let cur_ver = state.index.view_version(view_id)?;
                        Some((cur_ver, state.index.view_mapped(view_id, |r| (**r).clone())))
                    });
                }
            });

            let existing = {
                let mut state = self
                    .inner
                    .state
                    .write()
                    .unwrap_or_else(PoisonError::into_inner);
                if let Some(&prev) = state.cached_top_k.get(&k) {
                    state.index.unwatch_top_k(view_id);
                    Some(prev)
                } else {
                    state.views.push(WatchedPureTopK {
                        view_id,
                        atom: view_atom,
                        watched,
                        published_ver,
                    });
                    state.cached_top_k.insert(k, view_atom);
                    None
                }
            };

            if let Some(prev) = existing {
                self.scope.dispose(view_atom);
                if self.scope.contains_node(prev.id()) {
                    return prev.as_signal();
                }
                self.prune_disposed_views();
                continue;
            }

            return view_atom.as_signal();
        }
    }

    /// Unregisters a previously created Top-K signal view and disposes its reactive node in the
    /// owning [`SyncScope`].
    pub fn dispose_top_k_signal(&self, sig: SyncSignal<Vec<T>>) -> bool {
        let target = sig.id();
        let removed_view = {
            let mut state = self
                .inner
                .state
                .write()
                .unwrap_or_else(PoisonError::into_inner);
            state.cached_top_k.retain(|_, atom| atom.id() != target);
            let removed = state
                .views
                .iter()
                .position(|v| v.atom.id() == target)
                .map(|idx| state.views.swap_remove(idx).view_id);
            if let Some(view_id) = removed {
                state.index.unwatch_top_k(view_id);
            }
            removed
        };
        let disposed = self.scope.dispose(sig);
        removed_view.is_some() || disposed
    }

    fn prune_disposed_views(&self) {
        let candidate_ids: Vec<zwire_core::NodeId> = {
            let state = self
                .inner
                .state
                .read()
                .unwrap_or_else(PoisonError::into_inner);
            state.views.iter().map(|v| v.atom.id()).collect()
        };
        let dead_ids: Vec<zwire_core::NodeId> = candidate_ids
            .into_iter()
            .filter(|&id| !self.scope.contains_node(id))
            .collect();
        if dead_ids.is_empty() {
            return;
        }
        let mut state = self
            .inner
            .state
            .write()
            .unwrap_or_else(PoisonError::into_inner);
        let removed: Vec<TopKViewId> = state
            .views
            .extract_if(.., |v| dead_ids.contains(&v.atom.id()))
            .map(|v| v.view_id)
            .collect();
        for vid in removed {
            state.index.unwatch_top_k(vid);
        }
        state
            .cached_top_k
            .retain(|_, atom| !dead_ids.contains(&atom.id()));
    }

    fn publish_dirty(&self, dirty: Vec<DirtyPureUpdate<T>>) {
        for (view_id, atom, pub_ver, ver, snap) in dirty {
            let inner = &self.inner;
            publish_view_snapshot(&self.scope, atom, &pub_ver, ver, snap, false, || {
                let state = inner.state.read().unwrap_or_else(PoisonError::into_inner);
                let cur_ver = state.index.view_version(view_id)?;
                Some((cur_ver, state.index.view_mapped(view_id, |r| (**r).clone())))
            });
        }
    }
}

impl<T, K, S, IdFn, SkFn, Flt> Drop for SyncPureReactiveCollection<T, K, S, IdFn, SkFn, Flt>
where
    T: Clone + PartialEq + Send + Sync + 'static,
    K: Ord + Clone + Send + Sync + 'static,
    S: Ord + Copy + Send + Sync + 'static,
    IdFn: Fn(&T) -> K + Send + Sync + 'static,
    SkFn: Fn(&T) -> S + Send + Sync + 'static,
    Flt: ItemFilter<T> + Send + Sync + 'static,
{
    fn drop(&mut self) {
        let pending = {
            let mut state = self
                .inner
                .state
                .write()
                .unwrap_or_else(PoisonError::into_inner);
            let state = &mut *state;
            let mut out = Vec::new();
            for v in &state.views {
                if state.index.sync_view(v.view_id) {
                    let ver = state.index.view_version(v.view_id).unwrap_or(0);
                    let snap = state.index.view_mapped(v.view_id, |r| (**r).clone());
                    out.push((v.view_id, v.atom, Arc::clone(&v.published_ver), ver, snap));
                }
            }
            out
        };
        for (view_id, atom, pub_ver, ver, snap) in pending {
            let inner = &self.inner;
            publish_view_snapshot(&self.scope, atom, &pub_ver, ver, snap, true, || {
                let state = inner.state.read().unwrap_or_else(PoisonError::into_inner);
                let cur_ver = state.index.view_version(view_id)?;
                Some((cur_ver, state.index.view_mapped(view_id, |r| (**r).clone())))
            });
        }
    }
}

fn collect_dirty_watched<T, K, S>(state: &mut SyncPureState<T, K, S>) -> Vec<DirtyPureUpdate<T>>
where
    T: Clone + Send + Sync + 'static,
    K: Ord + Clone + Send + Sync + 'static,
    S: Ord + Copy + Send + Sync + 'static,
{
    let mut dirty = Vec::new();
    for v in &state.views {
        if v.watched.load(AtomicOrdering::Acquire) && state.index.sync_view(v.view_id) {
            let ver = state.index.view_version(v.view_id).unwrap_or(0);
            let snap = state.index.view_mapped(v.view_id, |r| (**r).clone());
            dirty.push((v.view_id, v.atom, Arc::clone(&v.published_ver), ver, snap));
        }
    }
    dirty
}
