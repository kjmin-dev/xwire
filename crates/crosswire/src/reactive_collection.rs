use alloc::boxed::Box;
use alloc::collections::BTreeMap;
use alloc::rc::Rc;
use alloc::vec::Vec;
use core::cell::{Cell, RefCell};
use core::cmp::Ordering;

use crosswire_collections::{AcceptAll, Collection, ItemFilter, TopKViewId};
use crosswire_core::internal::{
    alloc_token, batch_depth, create_external_signal, emit_external, is_node_alive,
    propagate_external, schedule_flush_hook, update_external_silent,
};
use crosswire_core::{CleanupFn, Computed, NodeId, Scope};

struct WatchedTopK {
    view_id: TopKViewId,
    signal_id: NodeId,
    watched: Rc<Cell<bool>>,
    dirty_notified: Cell<bool>,
}

struct WatchedItem<K> {
    key: K,
    signal_id: NodeId,
    watched: Rc<Cell<bool>>,
}

/// Reactive bridge wrapping [`crosswire_collections::Collection`] with [`crosswire_core::Scope`].
///
/// Exposes [`Self::top_k_signal`], [`Self::range_signal`], [`Self::size_signal`],
/// [`Self::indexed_size_signal`], and [`Self::item_signal`] as first-class `F_EXTERNAL` reactive
/// signals with `O(1)` boundary pruning, batched single-pass materialization via core flush hooks,
/// and STM `Draft` compatibility.
pub struct ReactiveCollection<T, K, IdFn, Cmp, Flt = AcceptAll>
where
    T: Clone + PartialEq + 'static,
    K: Ord + Clone + 'static,
    IdFn: Fn(&T) -> K + 'static,
    Cmp: Fn(&T, &T) -> Ordering + 'static,
    Flt: ItemFilter<T> + 'static,
{
    scope: Scope,
    inner: Rc<RefCell<Collection<T, K, IdFn, Cmp, Flt>>>,
    views: Rc<RefCell<Vec<WatchedTopK>>>,
    size_sig: RefCell<Option<Computed<usize>>>,
    indexed_size_sig: RefCell<Option<Computed<usize>>>,
    item_sigs: Rc<RefCell<BTreeMap<K, Vec<WatchedItem<K>>>>>,
    flush_token: u64,
    flush_scheduled: Rc<Cell<bool>>,
}

impl<T, K, IdFn, Cmp, Flt> core::fmt::Debug for ReactiveCollection<T, K, IdFn, Cmp, Flt>
where
    T: Clone + PartialEq + 'static,
    K: Ord + Clone + 'static,
    IdFn: Fn(&T) -> K + 'static,
    Cmp: Fn(&T, &T) -> Ordering + 'static,
    Flt: ItemFilter<T> + 'static,
{
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        let mut s = f.debug_struct("ReactiveCollection");
        if let Ok(inner) = self.inner.try_borrow() {
            s.field("len", &inner.len())
                .field("indexed_len", &inner.indexed_len())
                .field("version", &inner.version());
        } else {
            s.field("state", &"<borrowed>");
        }
        s.field("flush_scheduled", &self.flush_scheduled.get())
            .finish_non_exhaustive()
    }
}

impl<T, K, IdFn, Cmp> ReactiveCollection<T, K, IdFn, Cmp, AcceptAll>
where
    T: Clone + PartialEq + 'static,
    K: Ord + Clone + 'static,
    IdFn: Fn(&T) -> K + 'static,
    Cmp: Fn(&T, &T) -> Ordering + 'static,
{
    /// Creates an unfiltered reactive incremental collection bound to `scope`.
    pub fn new(scope: &Scope, get_id: IdFn, compare: Cmp) -> Self {
        Self::from_parts(scope, get_id, compare, AcceptAll)
    }
}

impl<T, K, IdFn, Cmp, Flt> ReactiveCollection<T, K, IdFn, Cmp, Flt>
where
    T: Clone + PartialEq + 'static,
    K: Ord + Clone + 'static,
    IdFn: Fn(&T) -> K + 'static,
    Cmp: Fn(&T, &T) -> Ordering + 'static,
    Flt: Fn(&T) -> bool + 'static,
{
    /// Creates a filtered reactive incremental collection bound to `scope`.
    pub fn with_filter(scope: &Scope, get_id: IdFn, compare: Cmp, filter: Flt) -> Self {
        Self::from_parts(scope, get_id, compare, filter)
    }
}

impl<T, K, IdFn, Cmp, Flt> ReactiveCollection<T, K, IdFn, Cmp, Flt>
where
    T: Clone + PartialEq + 'static,
    K: Ord + Clone + 'static,
    IdFn: Fn(&T) -> K + 'static,
    Cmp: Fn(&T, &T) -> Ordering + 'static,
    Flt: ItemFilter<T> + 'static,
{
    /// Creates a reactive incremental collection with any [`ItemFilter<T>`] implementation.
    pub fn from_parts(scope: &Scope, get_id: IdFn, compare: Cmp, filter: Flt) -> Self {
        let flush_token = alloc_token(scope);
        Self {
            scope: scope.clone(),
            inner: Rc::new(RefCell::new(Collection::from_parts(
                get_id, compare, filter,
            ))),
            views: Rc::new(RefCell::new(Vec::new())),
            size_sig: RefCell::new(None),
            indexed_size_sig: RefCell::new(None),
            item_sigs: Rc::new(RefCell::new(BTreeMap::new())),
            flush_token,
            flush_scheduled: Rc::new(Cell::new(false)),
        }
    }

    /// Total number of stored items.
    #[inline]
    pub fn len(&self) -> usize {
        self.inner.borrow().len()
    }

    /// Returns `true` if the collection stores no items.
    #[inline]
    pub fn is_empty(&self) -> bool {
        self.inner.borrow().is_empty()
    }

    /// Number of items currently passing the filter and present in the sorted block index.
    #[inline]
    pub fn indexed_len(&self) -> usize {
        self.inner.borrow().indexed_len()
    }

    /// Clones the stored item for `id`, if present.
    #[inline]
    pub fn get(&self, id: &K) -> Option<T> {
        self.inner.borrow().get(id).cloned()
    }

    /// Returns `true` if `id` exists in the collection.
    #[inline]
    pub fn contains_key(&self, id: &K) -> bool {
        self.inner.borrow().contains_key(id)
    }

    /// Returns a cloned snapshot of all indexed items in deterministic sorted order.
    #[inline]
    pub fn iter_sorted(&self) -> Vec<T> {
        self.inner.borrow().iter_sorted().cloned().collect()
    }

    /// Returns a cloned snapshot of the current top `k` indexed items.
    #[inline]
    pub fn get_top_k(&self, k: usize) -> Vec<T> {
        self.inner.borrow().top_k(k)
    }

    /// Returns a cloned snapshot of the sorted window `[offset, offset + limit)`.
    #[inline]
    pub fn get_range(&self, offset: usize, limit: usize) -> Vec<T> {
        self.inner.borrow().range(offset, limit)
    }

    /// Returns a lazy reactive [`Computed<usize>`] tracking [`Self::len`].
    pub fn size_signal(&self) -> Computed<usize> {
        if let Some(sig) = *self.size_sig.borrow()
            && is_node_alive(&self.scope, sig.id())
        {
            return sig;
        }
        let initial = self.inner.borrow().len();
        let poll_inner = Rc::clone(&self.inner);
        let id_cell: Rc<Cell<Option<NodeId>>> = Rc::new(Cell::new(None));
        let poll_id = Rc::clone(&id_cell);
        let poll = Rc::new(move |sc: &Scope| {
            if let Some(sid) = poll_id.get() {
                let cur = poll_inner.borrow().len();
                update_external_silent(sc, sid, cur);
            }
        });
        let eq: Rc<dyn Fn(&usize, &usize) -> bool> = Rc::new(|a, b| a == b);
        let sig = create_external_signal(&self.scope, initial, Some(eq), poll, None, None);
        id_cell.set(Some(sig.id()));
        *self.size_sig.borrow_mut() = Some(sig);
        sig
    }

    /// Returns a lazy reactive [`Computed<usize>`] tracking [`Self::indexed_len`].
    pub fn indexed_size_signal(&self) -> Computed<usize> {
        if let Some(sig) = *self.indexed_size_sig.borrow()
            && is_node_alive(&self.scope, sig.id())
        {
            return sig;
        }
        let initial = self.inner.borrow().indexed_len();
        let poll_inner = Rc::clone(&self.inner);
        let id_cell: Rc<Cell<Option<NodeId>>> = Rc::new(Cell::new(None));
        let poll_id = Rc::clone(&id_cell);
        let poll = Rc::new(move |sc: &Scope| {
            if let Some(sid) = poll_id.get() {
                let cur = poll_inner.borrow().indexed_len();
                update_external_silent(sc, sid, cur);
            }
        });
        let eq: Rc<dyn Fn(&usize, &usize) -> bool> = Rc::new(|a, b| a == b);
        let sig = create_external_signal(&self.scope, initial, Some(eq), poll, None, None);
        id_cell.set(Some(sig.id()));
        *self.indexed_size_sig.borrow_mut() = Some(sig);
        sig
    }

    /// Creates a fine-grained reactive [`Computed<Option<T>>`] tracking only the item with key `id`.
    pub fn item_signal(&self, id: K) -> Computed<Option<T>> {
        let initial = self.inner.borrow().get(&id).cloned();
        let watched = Rc::new(Cell::new(false));
        let id_cell: Rc<Cell<Option<NodeId>>> = Rc::new(Cell::new(None));

        let poll_inner = Rc::clone(&self.inner);
        let poll_key = id.clone();
        let poll_id = Rc::clone(&id_cell);
        let poll = Rc::new(move |sc: &Scope| {
            if let Some(sid) = poll_id.get() {
                let cur = poll_inner.borrow().get(&poll_key).cloned();
                update_external_silent(sc, sid, cur);
            }
        });

        let watch_inner = Rc::clone(&self.inner);
        let watch_key = id.clone();
        let watch_flag = Rc::clone(&watched);
        let watch_id = Rc::clone(&id_cell);
        let weak_sc = self.scope.downgrade();
        let on_watched = Rc::new(move || -> Option<CleanupFn> {
            watch_flag.set(true);
            if let (Some(sid), Some(sc_watch)) = (watch_id.get(), weak_sc.upgrade()) {
                let cur = watch_inner.borrow().get(&watch_key).cloned();
                update_external_silent(&sc_watch, sid, cur);
            }
            let unw = Rc::clone(&watch_flag);
            Some(Box::new(move || {
                unw.set(false);
            }))
        });

        let eq: Rc<dyn Fn(&Option<T>, &Option<T>) -> bool> = Rc::new(|a, b| a == b);
        let sig =
            create_external_signal(&self.scope, initial, Some(eq), poll, Some(on_watched), None);
        id_cell.set(Some(sig.id()));

        self.item_sigs
            .borrow_mut()
            .entry(id.clone())
            .or_default()
            .push(WatchedItem {
                key: id,
                signal_id: sig.id(),
                watched,
            });
        sig
    }

    /// Creates a first-class reactive [`Computed<Vec<T>>`] tracking the exact top `k` items.
    ///
    /// Mutations strictly outside the K-th boundary skip materialization and propagation in `O(1)`.
    pub fn top_k_signal(&self, k: usize) -> Computed<Vec<T>> {
        let view_id = self.inner.borrow_mut().watch_top_k(k);
        let initial = self.inner.borrow().view_cloned(view_id);
        self.build_top_k_signal(view_id, initial)
    }

    /// Creates a first-class reactive [`Computed<Vec<T>>`] with an additional per-view predicate.
    pub fn top_k_filtered_signal<P>(&self, k: usize, predicate: P) -> Computed<Vec<T>>
    where
        P: Fn(&T) -> bool + 'static,
    {
        let view_id = self.inner.borrow_mut().watch_top_k_filtered(k, predicate);
        let initial = self.inner.borrow().view_cloned(view_id);
        self.build_top_k_signal(view_id, initial)
    }

    /// Creates a first-class reactive [`Computed<Vec<T>>`] tracking the sorted window
    /// `[offset, offset + limit)` with `O(1)` right-boundary pruning.
    pub fn range_signal(&self, offset: usize, limit: usize) -> Computed<Vec<T>> {
        let view_id = self.inner.borrow_mut().watch_range(offset, limit);
        let initial = self.inner.borrow().view_cloned(view_id);
        self.build_top_k_signal(view_id, initial)
    }

    /// Creates a first-class reactive [`Computed<Vec<T>>`] tracking `[offset, offset + limit)`
    /// with an additional per-view filter predicate.
    pub fn range_filtered_signal<P>(
        &self,
        offset: usize,
        limit: usize,
        predicate: P,
    ) -> Computed<Vec<T>>
    where
        P: Fn(&T) -> bool + 'static,
    {
        let view_id = self
            .inner
            .borrow_mut()
            .watch_range_filtered(offset, limit, predicate);
        let initial = self.inner.borrow().view_cloned(view_id);
        self.build_top_k_signal(view_id, initial)
    }

    /// Unregisters a previously created Top-K or range signal view and disposes its reactive node
    /// in the owning [`Scope`].
    pub fn dispose_top_k_signal(&self, sig: Computed<Vec<T>>) -> bool {
        let target = sig.id();
        let removed_view = {
            let mut views = self.views.borrow_mut();
            views
                .iter()
                .position(|v| v.signal_id == target)
                .map(|idx| views.swap_remove(idx).view_id)
        };
        if let Some(view_id) = removed_view {
            self.inner.borrow_mut().unwatch_top_k(view_id);
        }
        let disposed = self.scope.dispose(sig);
        removed_view.is_some() || disposed
    }

    fn build_top_k_signal(&self, view_id: TopKViewId, initial: Vec<T>) -> Computed<Vec<T>> {
        let watched = Rc::new(Cell::new(false));
        let signal_id_cell: Rc<Cell<Option<NodeId>>> = Rc::new(Cell::new(None));

        let poll_inner = Rc::clone(&self.inner);
        let poll_id = Rc::clone(&signal_id_cell);
        let poll = Rc::new(move |sc: &Scope| {
            let Some(sid) = poll_id.get() else {
                return;
            };
            let maybe_next = {
                let mut col = poll_inner.borrow_mut();
                if col.sync_view(view_id) {
                    Some(col.view_cloned(view_id))
                } else {
                    None
                }
            };
            if let Some(next) = maybe_next {
                update_external_silent(sc, sid, next);
            }
        });

        let watch_inner = Rc::clone(&self.inner);
        let watch_flag = Rc::clone(&watched);
        let watch_id = Rc::clone(&signal_id_cell);
        let weak_sc = self.scope.downgrade();
        let on_watched = Rc::new(move || -> Option<CleanupFn> {
            watch_flag.set(true);
            if let (Some(sid), Some(sc_watch)) = (watch_id.get(), weak_sc.upgrade()) {
                let maybe_next = {
                    let mut col = watch_inner.borrow_mut();
                    if col.sync_view(view_id) {
                        Some(col.view_cloned(view_id))
                    } else {
                        None
                    }
                };
                if let Some(next) = maybe_next {
                    update_external_silent(&sc_watch, sid, next);
                }
            }
            let unw = Rc::clone(&watch_flag);
            Some(Box::new(move || {
                unw.set(false);
            }))
        });

        let eq: Rc<dyn Fn(&Vec<T>, &Vec<T>) -> bool> = Rc::new(|a, b| a == b);
        let sig =
            create_external_signal(&self.scope, initial, Some(eq), poll, Some(on_watched), None);
        signal_id_cell.set(Some(sig.id()));

        self.views.borrow_mut().push(WatchedTopK {
            view_id,
            signal_id: sig.id(),
            watched,
            dirty_notified: Cell::new(false),
        });

        sig
    }

    /// Inserts or replaces an item and incrementally updates any affected watched signals.
    pub fn upsert(&self, item: T) {
        self.inner.borrow_mut().upsert(item);
        self.notify_all_signals();
    }

    /// Inserts or replaces a batch of items.
    pub fn upsert_many<I>(&self, items: I)
    where
        I: IntoIterator<Item = T>,
    {
        self.inner.borrow_mut().upsert_many(items);
        self.notify_all_signals();
    }

    /// Updates a snapshot of the item. Returns false if the key was absent or
    /// the callback replaced or deleted it before the edit could be applied.
    pub fn update(&self, id: &K, updater: impl FnOnce(&T) -> T) -> bool {
        self.edit(id, |current| updater(&current))
    }

    /// Mutates a detached copy with the same conflict semantics as [`Self::update`].
    pub fn mutate(&self, id: &K, mutator: impl FnOnce(&mut T)) -> bool {
        self.edit(id, |mut current| {
            mutator(&mut current);
            current
        })
    }

    fn edit(&self, id: &K, edit: impl FnOnce(T) -> T) -> bool {
        let Some((current, revision)) = self
            .inner
            .borrow()
            .get_with_revision(id)
            .map(|(item, revision)| (item.clone(), revision))
        else {
            return false;
        };
        let next = edit(current);
        {
            let mut collection = self.inner.borrow_mut();
            if collection.get_with_revision(id).map(|(_, rev)| rev) != Some(revision) {
                return false;
            }
            collection.update(id, |_| next);
        }
        self.notify_all_signals();
        true
    }

    /// Deletes an item by key.
    pub fn delete(&self, id: &K) -> Option<T> {
        let removed = self.inner.borrow_mut().delete(id);
        if removed.is_some() {
            self.notify_all_signals();
        }
        removed
    }

    /// Removes all items from the collection.
    pub fn clear(&self) {
        let was_empty = self.inner.borrow().is_empty();
        if !was_empty {
            self.inner.borrow_mut().clear();
            self.notify_all_signals();
        }
    }

    fn collect_meta_and_item_updates(
        &self,
    ) -> (
        Option<(NodeId, usize)>,
        Option<(NodeId, usize)>,
        Vec<(NodeId, Option<T>)>,
    ) {
        let (len, indexed_len) = {
            let col = self.inner.borrow();
            (col.len(), col.indexed_len())
        };
        let sz_upd = self
            .size_sig
            .borrow()
            .filter(|s| is_node_alive(&self.scope, s.id()))
            .map(|s| (s.id(), len));
        let isz_upd = self
            .indexed_size_sig
            .borrow()
            .filter(|s| is_node_alive(&self.scope, s.id()))
            .map(|s| (s.id(), indexed_len));

        let mut item_updates = Vec::new();
        {
            let mut map = self.item_sigs.borrow_mut();
            let col = self.inner.borrow();
            map.retain(|_k, list| {
                list.retain(|entry| is_node_alive(&self.scope, entry.signal_id));
                for entry in list.iter() {
                    if entry.watched.get() {
                        item_updates.push((entry.signal_id, col.get(&entry.key).cloned()));
                    }
                }
                !list.is_empty()
            });
        }
        (sz_upd, isz_upd, item_updates)
    }

    fn notify_all_signals(&self) {
        let stale_views: Vec<TopKViewId> = {
            let mut views = self.views.borrow_mut();
            views
                .extract_if(.., |v| !is_node_alive(&self.scope, v.signal_id))
                .map(|v| v.view_id)
                .collect()
        };
        if !stale_views.is_empty() {
            let mut col = self.inner.borrow_mut();
            for vid in stale_views {
                col.unwatch_top_k(vid);
            }
        }

        let (sz_upd, isz_upd, item_updates) = self.collect_meta_and_item_updates();
        let has_extra = sz_upd.is_some() || isz_upd.is_some() || !item_updates.is_empty();

        let dirty_watched: Vec<(TopKViewId, NodeId)> = {
            let col = self.inner.borrow();
            let views = self.views.borrow();
            views
                .iter()
                .filter(|v| v.watched.get() && col.is_view_dirty(v.view_id))
                .map(|v| (v.view_id, v.signal_id))
                .collect()
        };

        if dirty_watched.is_empty() && !has_extra {
            return;
        }

        if batch_depth(&self.scope) == 0 {
            let updates: Vec<(NodeId, Vec<T>)> = if dirty_watched.is_empty() {
                Vec::new()
            } else {
                let mut col = self.inner.borrow_mut();
                dirty_watched
                    .into_iter()
                    .filter_map(|(vid, sid)| {
                        if col.sync_view(vid) {
                            Some((sid, col.view_cloned(vid)))
                        } else {
                            None
                        }
                    })
                    .collect()
            };

            if !has_extra && updates.len() == 1 {
                let (sid, next) = updates.into_iter().next().expect("len == 1");
                emit_external(&self.scope, sid, next);
            } else {
                self.scope.batch(|| {
                    if let Some((sid, len)) = sz_upd {
                        emit_external(&self.scope, sid, len);
                    }
                    if let Some((sid, ilen)) = isz_upd {
                        emit_external(&self.scope, sid, ilen);
                    }
                    for (sid, val) in item_updates {
                        emit_external(&self.scope, sid, val);
                    }
                    for (sid, next) in updates {
                        emit_external(&self.scope, sid, next);
                    }
                });
            }
            return;
        }

        // Inside an active batch: emit meta/item signals immediately (coalesced by active batch),
        // and coalesce Top-K / range view materialization into a single flush hook at batch end.
        if let Some((sid, len)) = sz_upd {
            emit_external(&self.scope, sid, len);
        }
        if let Some((sid, ilen)) = isz_upd {
            emit_external(&self.scope, sid, ilen);
        }
        for (sid, val) in item_updates {
            emit_external(&self.scope, sid, val);
        }

        if dirty_watched.is_empty() {
            return;
        }

        {
            let views = self.views.borrow();
            for v in views.iter() {
                if v.watched.get()
                    && !v.dirty_notified.get()
                    && self.inner.borrow().is_view_dirty(v.view_id)
                {
                    v.dirty_notified.set(true);
                    propagate_external(&self.scope, v.signal_id);
                }
            }
        }

        if !self.flush_scheduled.get() {
            self.flush_scheduled.set(true);
            let inner = Rc::clone(&self.inner);
            let views = Rc::clone(&self.views);
            let scheduled = Rc::clone(&self.flush_scheduled);
            let weak_sc = self.scope.downgrade();
            schedule_flush_hook(
                &self.scope,
                self.flush_token,
                Rc::new(move || {
                    scheduled.set(false);
                    let Some(sc) = weak_sc.upgrade() else {
                        return;
                    };
                    let updates: Vec<(NodeId, Vec<T>)> = {
                        let mut col = inner.borrow_mut();
                        let views_ref = views.borrow();
                        views_ref
                            .iter()
                            .filter_map(|v| {
                                v.dirty_notified.set(false);
                                if v.watched.get() && col.sync_view(v.view_id) {
                                    Some((v.signal_id, col.view_cloned(v.view_id)))
                                } else {
                                    None
                                }
                            })
                            .collect()
                    };
                    for (sid, next) in updates {
                        emit_external(&sc, sid, next);
                    }
                }),
            );
        }
    }
}
