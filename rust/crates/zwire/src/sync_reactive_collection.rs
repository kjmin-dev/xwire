//! Thread-safe incremental reactive collection backed by [`zwire_collections::Collection`]
//! (2-level Chunked Sorted Block Index with `O(1)` Top-K boundary pruning).
//!
//! User `update` callbacks and all [`SyncScope`] calls execute strictly outside the collection's
//! `RwLock` guards; pure index predicates (`id`, `cmp`, `filter`) run under the index lock
//! without ever acquiring [`SyncScope`]'s lock.

use alloc::boxed::Box;
use alloc::sync::{Arc, Weak};
use alloc::vec::Vec;
use core::cmp::Ordering;
use core::fmt;
use core::marker::PhantomData;
use core::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering as AtomicOrdering};
use std::sync::{OnceLock, PoisonError, RwLock};

use zwire_collections::{AcceptAll, Collection, ItemFilter, TopKViewId};
use zwire_core::{SyncAtom, SyncAtomOptions, SyncComputed, SyncScope, WeakSyncScope};

type ArcIdFn<T, K> = Box<dyn Fn(&Arc<T>) -> K + Send + Sync>;
type ArcCmpFn<T> = Box<dyn Fn(&Arc<T>, &Arc<T>) -> Ordering + Send + Sync>;
type ArcFltFn<T> = Box<dyn Fn(&Arc<T>) -> bool + Send + Sync>;

struct WatchedSyncTopK<T: Send + Sync + 'static> {
    view_id: TopKViewId,
    atom: SyncAtom<Vec<T>>,
    watched: Arc<AtomicBool>,
    published_ver: Arc<AtomicU64>,
}

struct SyncColState<T: Send + Sync + 'static, K: Send + Sync + 'static> {
    index: Collection<Arc<T>, K, ArcIdFn<T, K>, ArcCmpFn<T>, ArcFltFn<T>>,
    views: Vec<WatchedSyncTopK<T>>,
}

struct SyncColInner<T: Send + Sync + 'static, K: Send + Sync + 'static> {
    scope: WeakSyncScope,
    state: RwLock<SyncColState<T, K>>,
    rev: SyncAtom<u64>,
    rev_counter: Arc<AtomicU64>,
    rev_synced: Arc<AtomicU64>,
    range_watchers: Arc<AtomicUsize>,
}

impl<T: Send + Sync + 'static, K: Send + Sync + 'static> Drop for SyncColInner<T, K> {
    fn drop(&mut self) {
        if let Some(scope) = self.scope.upgrade() {
            scope.dispose(self.rev);
        }
    }
}

struct ViewAtomGuard<T: Send + Sync + 'static, K: Ord + Clone + Send + Sync + 'static> {
    inner: Arc<SyncColInner<T, K>>,
    view_id: TopKViewId,
    atom: SyncAtom<Vec<T>>,
}

impl<T: Send + Sync + 'static, K: Ord + Clone + Send + Sync + 'static> Drop
    for ViewAtomGuard<T, K>
{
    fn drop(&mut self) {
        {
            let mut state = self
                .inner
                .state
                .write()
                .unwrap_or_else(PoisonError::into_inner);
            state.views.retain(|v| v.view_id != self.view_id);
            state.index.unwatch_top_k(self.view_id);
        }
        if let Some(scope) = self.inner.scope.upgrade() {
            scope.dispose(self.atom);
        }
    }
}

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

fn publish_rev_snapshot_silent(
    scope: &SyncScope,
    rev_atom: SyncAtom<u64>,
    rev_synced: &AtomicU64,
    rev_counter: &AtomicU64,
    mut ver: u64,
) {
    if !advance_version(rev_synced, ver) {
        return;
    }
    loop {
        zwire_core::internal::sync_update_external_silent(scope, rev_atom, ver);
        let latest_pub = rev_synced.load(AtomicOrdering::Acquire);
        if latest_pub == ver {
            break;
        }
        let cur_ver = rev_counter.load(AtomicOrdering::SeqCst);
        if cur_ver <= ver {
            break;
        }
        let _ = advance_version(rev_synced, cur_ver);
        ver = cur_ver;
    }
}

type DirtyViewUpdate<T> = (TopKViewId, SyncAtom<Vec<T>>, Arc<AtomicU64>, u64, Vec<T>);

/// Thread-safe incremental reactive collection backed by a 2-level Chunked Sorted Block Index
/// with `O(log N)` mutations and `O(1)` Top-K boundary pruning.
pub struct SyncReactiveCollection<T, K, Id, Cmp, Flt = AcceptAll>
where
    T: Send + Sync + 'static,
    K: Send + Sync + 'static,
{
    scope: SyncScope,
    inner: Arc<SyncColInner<T, K>>,
    _marker: PhantomData<(Id, Cmp, Flt)>,
}

impl<T, K, Id, Cmp, Flt> fmt::Debug for SyncReactiveCollection<T, K, Id, Cmp, Flt>
where
    T: Send + Sync + 'static,
    K: Send + Sync + 'static,
{
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SyncReactiveCollection")
            .field("rev", &self.inner.rev.id())
            .finish_non_exhaustive()
    }
}

impl<T, K, Id, Cmp> SyncReactiveCollection<T, K, Id, Cmp>
where
    T: Clone + PartialEq + Send + Sync + 'static,
    K: Ord + Clone + Send + Sync + 'static,
    Id: Fn(&T) -> K + Send + Sync + 'static,
    Cmp: Fn(&T, &T) -> Ordering + Send + Sync + 'static,
{
    /// Creates a collection with every row indexed.
    pub fn new(scope: &SyncScope, id: Id, cmp: Cmp) -> Self {
        Self::with_filter(scope, id, cmp, AcceptAll)
    }
}

impl<T, K, Id, Cmp, Flt> SyncReactiveCollection<T, K, Id, Cmp, Flt>
where
    T: Clone + PartialEq + Send + Sync + 'static,
    K: Ord + Clone + Send + Sync + 'static,
    Id: Fn(&T) -> K + Send + Sync + 'static,
    Cmp: Fn(&T, &T) -> Ordering + Send + Sync + 'static,
    Flt: ItemFilter<T> + Send + Sync + 'static,
{
    /// Creates a filtered collection. Ties are broken by the extracted key.
    pub fn with_filter(scope: &SyncScope, id: Id, cmp: Cmp, filter: Flt) -> Self {
        let id_fn: ArcIdFn<T, K> = Box::new(move |item: &Arc<T>| id(item));
        let cmp_fn: ArcCmpFn<T> = Box::new(move |a: &Arc<T>, b: &Arc<T>| cmp(a, b));
        let flt_fn: ArcFltFn<T> = Box::new(move |item: &Arc<T>| filter.matches(item));
        let index = Collection::from_parts(id_fn, cmp_fn, flt_fn);

        let rev_counter = Arc::new(AtomicU64::new(0));
        let rev_synced = Arc::new(AtomicU64::new(0));
        let range_watchers = Arc::new(AtomicUsize::new(0));
        let rev_slot: Arc<OnceLock<SyncAtom<u64>>> = Arc::new(OnceLock::new());

        let rw_watch = Arc::clone(&range_watchers);
        let rc_watch = Arc::clone(&rev_counter);
        let rs_watch = Arc::clone(&rev_synced);
        let slot_watch = Arc::clone(&rev_slot);
        let weak_watch = scope.downgrade();

        let rw_unwatch = Arc::clone(&range_watchers);

        let rev = scope.atom_with(
            0u64,
            SyncAtomOptions::new()
                .on_watched(move || {
                    rw_watch.fetch_add(1, AtomicOrdering::SeqCst);
                    let cur = rc_watch.load(AtomicOrdering::SeqCst);
                    if let Some(sc) = weak_watch.upgrade()
                        && let Some(&rev_atom) = slot_watch.get()
                    {
                        let _ = advance_version(&rs_watch, cur);
                        let mut committed = cur;
                        sc.update(rev_atom, |v| {
                            let next = (*v).max(cur);
                            committed = next;
                            next
                        });
                        let _ = advance_version(&rs_watch, committed);
                    }
                    None
                })
                .on_unwatched(move || {
                    rw_unwatch.fetch_sub(1, AtomicOrdering::SeqCst);
                }),
        );
        let _ = rev_slot.set(rev);

        let rc_poll = Arc::clone(&rev_counter);
        let rs_poll = Arc::clone(&rev_synced);
        let weak_poll = scope.downgrade();
        scope.set_external_poller(rev, move || {
            let cur = rc_poll.load(AtomicOrdering::SeqCst);
            if let Some(sc) = weak_poll.upgrade() {
                publish_rev_snapshot_silent(&sc, rev, &rs_poll, &rc_poll, cur);
            }
        });

        let inner = Arc::new(SyncColInner {
            scope: scope.downgrade(),
            state: RwLock::new(SyncColState {
                index,
                views: Vec::new(),
            }),
            rev,
            rev_counter,
            rev_synced,
            range_watchers,
        });

        Self {
            scope: scope.clone(),
            inner,
            _marker: PhantomData,
        }
    }

    /// Returns a zero-copy snapshot of an individual row.
    pub fn get(&self, key: &K) -> Option<Arc<T>> {
        let state = self
            .inner
            .state
            .read()
            .unwrap_or_else(PoisonError::into_inner);
        state.index.get(key).cloned()
    }

    /// Returns the total number of rows.
    pub fn len(&self) -> usize {
        self.inner
            .state
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .index
            .len()
    }

    /// Whether the collection has any rows.
    pub fn is_empty(&self) -> bool {
        self.inner
            .state
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .index
            .is_empty()
    }

    /// Returns the number of rows matching the index filter.
    pub fn indexed_len(&self) -> usize {
        self.inner
            .state
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .index
            .indexed_len()
    }

    /// Inserts or replaces a row.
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

    /// Atomically inserts or replaces a batch of rows.
    pub fn upsert_many(&self, items: impl IntoIterator<Item = T>) {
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
    pub fn update(&self, key: &K, f: impl FnOnce(&T) -> T) -> bool {
        let Some(original) = self.get(key) else {
            return false;
        };
        let next = Arc::new(f(&original));
        let dirty = {
            let mut state = self
                .inner
                .state
                .write()
                .unwrap_or_else(PoisonError::into_inner);
            if !state
                .index
                .get(key)
                .is_some_and(|cur| Arc::ptr_eq(cur, &original))
            {
                return false;
            }
            if !state.index.update(key, |_| next) {
                return false;
            }
            collect_dirty_watched(&mut state)
        };
        self.publish_dirty(dirty);
        true
    }

    /// Deletes a row, returning the removed payload.
    pub fn delete(&self, key: &K) -> Option<Arc<T>> {
        let (removed, dirty) = {
            let mut state = self
                .inner
                .state
                .write()
                .unwrap_or_else(PoisonError::into_inner);
            let removed = state.index.delete(key)?;
            let dirty = collect_dirty_watched(&mut state);
            (removed, dirty)
        };
        self.publish_dirty(dirty);
        Some(removed)
    }

    /// Clears all rows and the sorted index.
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

    /// An exact, deterministically sorted Top-K signal with `O(1)` boundary pruning and
    /// equality cutoff.
    pub fn top_k_signal(&self, k: usize) -> SyncComputed<Vec<T>> {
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
        let watch_inner: Weak<SyncColInner<T, K>> = Arc::downgrade(&self.inner);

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
                            publish_view_snapshot(&sc, atom, &watch_pub, ver, snap, false, || {
                                let state =
                                    inner.state.read().unwrap_or_else(PoisonError::into_inner);
                                let cur_ver = state.index.view_version(view_id)?;
                                Some((cur_ver, state.index.view_mapped(view_id, |r| (**r).clone())))
                            });
                        }
                    }
                    None
                })
                .on_unwatched(move || {
                    unwatch_flag.store(false, AtomicOrdering::Release);
                }),
        );
        let _ = atom_slot.set(view_atom);

        let poll_inner: Weak<SyncColInner<T, K>> = Arc::downgrade(&self.inner);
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

        {
            let mut state = self
                .inner
                .state
                .write()
                .unwrap_or_else(PoisonError::into_inner);
            state.views.push(WatchedSyncTopK {
                view_id,
                atom: view_atom,
                watched,
                published_ver,
            });
        }

        let guard = ViewAtomGuard {
            inner: Arc::clone(&self.inner),
            view_id,
            atom: view_atom,
        };
        self.scope.computed(move |cx| {
            let guard = &guard;
            cx.get(guard.atom)
        })
    }

    /// A sorted offset/limit window signal.
    pub fn range_signal(&self, offset: usize, limit: usize) -> SyncComputed<Vec<T>> {
        let inner = Arc::clone(&self.inner);
        self.scope.computed(move |cx| {
            let _ = cx.get(inner.rev);
            let state = inner.state.read().unwrap_or_else(PoisonError::into_inner);
            state
                .index
                .range(offset, limit)
                .into_iter()
                .map(|r| (**r).clone())
                .collect()
        })
    }

    fn publish_dirty(&self, dirty: Vec<DirtyViewUpdate<T>>) {
        let next_rev = self.inner.rev_counter.fetch_add(1, AtomicOrdering::SeqCst) + 1;
        let emit_rev = self.scope.has_commit_observers()
            || self.inner.range_watchers.load(AtomicOrdering::SeqCst) > 0;

        for (view_id, atom, pub_ver, ver, snap) in dirty {
            let inner = &self.inner;
            publish_view_snapshot(&self.scope, atom, &pub_ver, ver, snap, false, || {
                let state = inner.state.read().unwrap_or_else(PoisonError::into_inner);
                let cur_ver = state.index.view_version(view_id)?;
                Some((cur_ver, state.index.view_mapped(view_id, |r| (**r).clone())))
            });
        }

        if emit_rev {
            let _ = advance_version(&self.inner.rev_synced, next_rev);
            let mut committed = next_rev;
            self.scope.update(self.inner.rev, |v| {
                let next = v.saturating_add(1).max(next_rev);
                committed = next;
                next
            });
            let _ = advance_version(&self.inner.rev_synced, committed);
        }
    }
}

fn collect_dirty_watched<T, K>(state: &mut SyncColState<T, K>) -> Vec<DirtyViewUpdate<T>>
where
    T: Clone + Send + Sync + 'static,
    K: Ord + Clone + Send + Sync + 'static,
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
