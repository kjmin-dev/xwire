use alloc::boxed::Box;
use alloc::collections::BTreeMap;
use alloc::vec::Vec;
use core::cmp::Ordering;
use core::mem::DropGuard;

const BLOCK_TARGET: usize = 128;
const BLOCK_MAX: usize = 256;
const BLOCK_MIN: usize = 32;

/// Zero-sized default filter that accepts every item in a [`Collection`].
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct AcceptAll;

/// Filter predicate trait for [`Collection`].
///
/// Implemented for [`AcceptAll`] and every closure `F: Fn(&T) -> bool`.
pub trait ItemFilter<T> {
    /// Returns `true` if `item` should be included in the sorted index.
    fn matches(&self, item: &T) -> bool;
}

impl<T> ItemFilter<T> for AcceptAll {
    #[inline]
    fn matches(&self, _item: &T) -> bool {
        true
    }
}

impl<T, F> ItemFilter<T> for F
where
    F: Fn(&T) -> bool,
{
    #[inline]
    fn matches(&self, item: &T) -> bool {
        (self)(item)
    }
}

/// Generational handle identifying a registered incremental Top-K view on a [`Collection`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct TopKViewId {
    index: u32,
    generation: u32,
}

struct Entry<T, K> {
    key: K,
    value: T,
    rev: u64,
}

struct TopKWatch<T> {
    generation: u32,
    k: usize,
    filter: Option<Box<dyn Fn(&T) -> bool>>,
    /// Cached `(slot_idx, entry_rev)` pairs for exact membership + payload change detection.
    slots: Vec<(u32, u64)>,
    dirty: bool,
    version: u64,
}

impl<T> TopKWatch<T> {
    #[inline]
    fn matches(&self, item: &T) -> bool {
        match &self.filter {
            Some(f) => f(item),
            None => true,
        }
    }
}

/// Exact incremental filtered + sorted collection backed by a 2-level Chunked Sorted Block Index.
///
/// - Stores each `T` exactly once in an internal slot arena (`u32` indices inside sorted blocks).
/// - Guarantees deterministic total ordering by breaking comparator ties with `K: Ord`.
/// - Supports `O(log N)` incremental updates and `O(1)` Top-K boundary pruning for watched views.
pub struct Collection<T, K, IdFn, Cmp, Flt = AcceptAll> {
    get_id: IdFn,
    cmp: Cmp,
    filter: Flt,
    entries: Vec<Option<Entry<T, K>>>,
    free_slots: Vec<u32>,
    by_id: BTreeMap<K, u32>,
    heads: Vec<u32>,
    blocks: Vec<Vec<u32>>,
    indexed_len: usize,
    version: u64,
    next_rev: u64,
    views: Vec<Option<TopKWatch<T>>>,
    view_gens: Vec<u32>,
    free_views: Vec<u32>,
}

impl<T, K, IdFn, Cmp> Collection<T, K, IdFn, Cmp, AcceptAll>
where
    K: Ord + Clone,
    IdFn: Fn(&T) -> K,
    Cmp: Fn(&T, &T) -> Ordering,
{
    /// Creates an unfiltered incremental collection with a key extractor and comparator.
    pub const fn new(get_id: IdFn, compare: Cmp) -> Self {
        Self::from_parts(get_id, compare, AcceptAll)
    }
}

impl<T, K, IdFn, Cmp, Flt> Collection<T, K, IdFn, Cmp, Flt>
where
    K: Ord + Clone,
    IdFn: Fn(&T) -> K,
    Cmp: Fn(&T, &T) -> Ordering,
    Flt: Fn(&T) -> bool,
{
    /// Creates a filtered incremental collection.
    pub const fn with_filter(get_id: IdFn, compare: Cmp, filter: Flt) -> Self {
        Self::from_parts(get_id, compare, filter)
    }
}

impl<T, K, IdFn, Cmp, Flt> core::fmt::Debug for Collection<T, K, IdFn, Cmp, Flt> {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        f.debug_struct("Collection")
            .field("len", &self.by_id.len())
            .field("indexed_len", &self.indexed_len)
            .field("blocks", &self.blocks.len())
            .field("version", &self.version)
            .finish_non_exhaustive()
    }
}

impl<T, K, IdFn, Cmp, Flt> Collection<T, K, IdFn, Cmp, Flt>
where
    K: Ord + Clone,
    IdFn: Fn(&T) -> K,
    Cmp: Fn(&T, &T) -> Ordering,
    Flt: ItemFilter<T>,
{
    /// Creates an incremental collection with any [`ItemFilter<T>`] implementation.
    pub const fn from_parts(get_id: IdFn, compare: Cmp, filter: Flt) -> Self {
        Self {
            get_id,
            cmp: compare,
            filter,
            entries: Vec::new(),
            free_slots: Vec::new(),
            by_id: BTreeMap::new(),
            heads: Vec::new(),
            blocks: Vec::new(),
            indexed_len: 0,
            version: 0,
            next_rev: 0,
            views: Vec::new(),
            view_gens: Vec::new(),
            free_views: Vec::new(),
        }
    }

    /// Total number of items stored (including items excluded by the collection filter).
    #[inline]
    pub fn len(&self) -> usize {
        self.by_id.len()
    }

    /// Returns `true` if the collection stores no items.
    #[inline]
    pub fn is_empty(&self) -> bool {
        self.by_id.is_empty()
    }

    /// Number of items currently passing the filter and present in the sorted block index.
    #[inline]
    pub const fn indexed_len(&self) -> usize {
        self.indexed_len
    }

    /// Monotonic mutation counter incremented on every effective state change.
    #[inline]
    pub const fn version(&self) -> u64 {
        self.version
    }

    /// Looks up an item by key in `O(log N)`.
    #[inline]
    pub fn get(&self, id: &K) -> Option<&T> {
        let &slot = self.by_id.get(id)?;
        self.entries[slot as usize].as_ref().map(|e| &e.value)
    }

    /// Returns the item and its revision for detecting replacements during a detached edit.
    pub fn get_with_revision(&self, id: &K) -> Option<(&T, u64)> {
        let entry = self.entry(*self.by_id.get(id)?);
        Some((&entry.value, entry.rev))
    }

    /// Returns `true` if `id` is present in the collection.
    #[inline]
    pub fn contains_key(&self, id: &K) -> bool {
        self.by_id.contains_key(id)
    }

    /// Iterates over all indexed items in exact deterministic sorted order.
    pub fn iter_sorted(&self) -> impl Iterator<Item = &T> {
        self.blocks.iter().flat_map(|blk| {
            blk.iter()
                .filter_map(|&slot| self.entries[slot as usize].as_ref().map(|e| &e.value))
        })
    }

    /// Inserts or replaces an item by its extracted key (alias for [`Self::upsert`]).
    #[inline]
    pub fn insert(&mut self, item: T) {
        self.upsert(item);
    }

    /// Inserts or replaces an item by its extracted key, incrementally updating the sorted index
    /// and marking only Top-K views whose boundary could be affected.
    pub fn upsert(&mut self, item: T) {
        let id = (self.get_id)(&item);
        if let Some(&slot) = self.by_id.get(&id) {
            let old_in = {
                let entry = self.entry(slot);
                self.filter.matches(&entry.value)
            };
            let new_in = self.filter.matches(&item);
            let order = {
                let entry = self.entry(slot);
                (self.cmp)(&entry.value, &item)
            };

            if old_in {
                self.mark_views_before(slot, true);
            }

            if old_in && new_in {
                if order == Ordering::Equal {
                    self.replace_entry_value(slot, item);
                } else {
                    let bi = self.find_block(slot);
                    let old_pos = self.lower_bound(&self.blocks[bi], slot);
                    self.replace_entry_value(slot, item);
                    let fits_left = bi == 0
                        || self.total_cmp_slots(
                            *self.blocks[bi - 1].last().expect("non-empty block"),
                            slot,
                        ) == Ordering::Less;
                    let fits_right = bi + 1 == self.blocks.len()
                        || self.total_cmp_slots(slot, self.heads[bi + 1]) == Ordering::Less;
                    if fits_left && fits_right {
                        if order == Ordering::Greater {
                            let new_pos = self.lower_bound(&self.blocks[bi][..old_pos], slot);
                            self.blocks[bi][new_pos..=old_pos].rotate_right(1);
                        } else {
                            let rel = self.lower_bound(&self.blocks[bi][old_pos + 1..], slot);
                            let new_pos = old_pos + rel;
                            self.blocks[bi][old_pos..=new_pos].rotate_left(1);
                        }
                        self.heads[bi] = self.blocks[bi][0];
                    } else {
                        self.remove_at(bi, old_pos);
                        self.index_insert(slot);
                    }
                }
            } else if old_in {
                self.index_remove(slot);
                self.replace_entry_value(slot, item);
            } else if new_in {
                self.replace_entry_value(slot, item);
                self.index_insert(slot);
            } else {
                self.replace_entry_value(slot, item);
            }

            self.version += 1;
            if new_in {
                self.mark_views_after(slot, true);
            }
            return;
        }

        let new_in = self.filter.matches(&item);
        let slot = self.alloc_slot(id.clone(), item);
        self.by_id.insert(id, slot);
        if new_in {
            self.index_insert(slot);
        }
        self.version += 1;
        if new_in {
            self.mark_views_after(slot, true);
        }
    }

    /// Inserts or replaces a batch of items. Uses fast bulk sorting when inserting into an empty
    /// collection.
    pub fn upsert_many<I>(&mut self, items: I)
    where
        I: IntoIterator<Item = T>,
    {
        let mut iter = items.into_iter();
        let Some(first) = iter.next() else {
            return;
        };
        let Some(second) = iter.next() else {
            self.upsert(first);
            return;
        };

        if self.by_id.is_empty() {
            for item in core::iter::once(first)
                .chain(core::iter::once(second))
                .chain(iter)
            {
                let id = (self.get_id)(&item);
                if let Some(&slot) = self.by_id.get(&id) {
                    self.replace_entry_value(slot, item);
                } else {
                    let slot = self.alloc_slot(id.clone(), item);
                    self.by_id.insert(id, slot);
                }
            }

            let mut indexed: Vec<u32> = self
                .by_id
                .values()
                .copied()
                .filter(|&slot| self.filter.matches(&self.entry(slot).value))
                .collect();

            if !indexed.is_empty() {
                self.build_bulk_index(&mut indexed);
            }
            self.version += 1;
            if self.indexed_len > 0 {
                self.mark_all_views_dirty();
            }
            return;
        }

        let mut all_dirty = self.views.iter().flatten().all(|v| v.dirty || v.k == 0);
        for item in core::iter::once(first)
            .chain(core::iter::once(second))
            .chain(iter)
        {
            let id = (self.get_id)(&item);
            if let Some(&slot) = self.by_id.get(&id) {
                let old_in = self.filter.matches(&self.entry(slot).value);
                let new_in = self.filter.matches(&item);
                let order = if old_in && new_in {
                    (self.cmp)(&self.entry(slot).value, &item)
                } else {
                    Ordering::Equal
                };
                if !all_dirty && old_in {
                    self.mark_views_before(slot, true);
                }
                if old_in && new_in {
                    if order == Ordering::Equal {
                        self.replace_entry_value(slot, item);
                    } else {
                        self.index_remove(slot);
                        self.replace_entry_value(slot, item);
                        self.index_insert(slot);
                    }
                } else {
                    if old_in {
                        self.index_remove(slot);
                    }
                    self.replace_entry_value(slot, item);
                    if new_in {
                        self.index_insert(slot);
                    }
                }
                if !all_dirty && new_in {
                    self.mark_views_after(slot, true);
                    all_dirty = self.views.iter().flatten().all(|v| v.dirty || v.k == 0);
                } else if !all_dirty && old_in {
                    all_dirty = self.views.iter().flatten().all(|v| v.dirty || v.k == 0);
                }
            } else {
                let new_in = self.filter.matches(&item);
                let slot = self.alloc_slot(id.clone(), item);
                self.by_id.insert(id, slot);
                if new_in {
                    self.index_insert(slot);
                    if !all_dirty {
                        self.mark_views_after(slot, true);
                        all_dirty = self.views.iter().flatten().all(|v| v.dirty || v.k == 0);
                    }
                }
            }
        }

        self.version += 1;
    }

    /// Updates an existing item by computing a replacement value from `&T`.
    ///
    /// Supports key migration when `get_id(&next) != *id`. Returns `false` if `id` does not exist.
    pub fn update<F>(&mut self, id: &K, updater: F) -> bool
    where
        F: FnOnce(&T) -> T,
    {
        let Some(&slot) = self.by_id.get(id) else {
            return false;
        };
        let next = updater(&self.entry(slot).value);
        let next_id = (self.get_id)(&next);

        if &next_id == id {
            self.upsert(next);
            return true;
        }

        // Key migration path
        let old_in = self.filter.matches(&self.entry(slot).value);
        let new_in = self.filter.matches(&next);
        if old_in {
            self.mark_views_before(slot, true);
            self.index_remove(slot);
        }
        self.by_id.remove(id);
        self.free_slot(slot);

        let (target_slot, displaced_in) = if let Some(&disp_slot) = self.by_id.get(&next_id) {
            let disp_in = self.filter.matches(&self.entry(disp_slot).value);
            if disp_in {
                self.index_remove(disp_slot);
            }
            self.replace_entry_value(disp_slot, next);
            if new_in {
                self.index_insert(disp_slot);
            }
            (disp_slot, disp_in)
        } else {
            let new_slot = self.alloc_slot(next_id.clone(), next);
            self.by_id.insert(next_id, new_slot);
            if new_in {
                self.index_insert(new_slot);
            }
            (new_slot, false)
        };

        self.version += 1;
        if displaced_in {
            self.mark_all_views_dirty();
        } else if new_in {
            self.mark_views_after(target_slot, true);
        }
        true
    }

    /// Mutates an existing item in place without requiring `T: Clone`.
    ///
    /// Maintains exact index order and supports key migration if the mutation changes `get_id`.
    /// Returns `false` if `id` does not exist.
    pub fn mutate<F>(&mut self, id: &K, mutator: F) -> bool
    where
        F: FnOnce(&mut T),
    {
        let Some(&slot) = self.by_id.get(id) else {
            return false;
        };
        let old_in = self.filter.matches(&self.entry(slot).value);
        if old_in {
            self.mark_views_before(slot, true);
            self.index_remove(slot);
        }

        self.next_rev += 1;
        let rev = self.next_rev;
        // Re-index the entry if `mutator` or `get_id` panics so `by_id` and `blocks` stay in sync.
        let mut guard = DropGuard::new(self, |col| {
            if let Some(entry) = col.entries.get(slot as usize).and_then(Option::as_ref)
                && col.filter.matches(&entry.value)
            {
                col.index_insert(slot);
            }
            col.version += 1;
            col.mark_all_views_dirty();
        });
        let next_id = {
            let col: &mut Self = &mut guard;
            let entry = col.entries[slot as usize]
                .as_mut()
                .expect("live slot missing");
            mutator(&mut entry.value);
            entry.rev = rev;
            (col.get_id)(&entry.value)
        };
        let this = DropGuard::dismiss(guard);

        let new_in = this.filter.matches(&this.entry(slot).value);
        if &next_id == id {
            if new_in {
                this.index_insert(slot);
            }
            this.version += 1;
            if new_in {
                this.mark_views_after(slot, true);
            }
            return true;
        }

        // Key migrated during in-place mutation
        this.by_id.remove(id);
        let displaced_in = if let Some(disp_slot) = this.by_id.insert(next_id.clone(), slot) {
            let disp_in = this.filter.matches(&this.entry(disp_slot).value);
            if disp_in {
                this.index_remove(disp_slot);
            }
            this.free_slot(disp_slot);
            disp_in
        } else {
            false
        };
        if let Some(entry) = this.entries[slot as usize].as_mut() {
            entry.key = next_id;
        }
        if new_in {
            this.index_insert(slot);
        }
        this.version += 1;
        if displaced_in {
            this.mark_all_views_dirty();
        } else if new_in {
            this.mark_views_after(slot, true);
        }
        true
    }

    /// Removes an item by key, returning the owned value if present.
    pub fn delete(&mut self, id: &K) -> Option<T> {
        let slot = self.by_id.remove(id)?;
        let old_in = self.filter.matches(&self.entry(slot).value);
        if old_in {
            self.mark_views_before(slot, true);
            self.index_remove(slot);
        }
        let removed = self.free_slot(slot);
        self.version += 1;
        removed.map(|e| e.value)
    }

    /// Removes all items from the collection and marks active Top-K views dirty if the index was
    /// non-empty.
    pub fn clear(&mut self) {
        if self.by_id.is_empty() {
            return;
        }
        let had_indexed = self.indexed_len > 0;
        self.by_id.clear();
        self.entries.clear();
        self.free_slots.clear();
        self.heads.clear();
        self.blocks.clear();
        self.indexed_len = 0;
        self.version += 1;
        if had_indexed {
            self.mark_all_views_dirty();
        }
    }

    /// Borrows a sorted window, skipping entire index blocks before the offset.
    pub fn range(&self, mut offset: usize, limit: usize) -> Vec<&T> {
        let mut out = Vec::with_capacity(limit.min(self.indexed_len.saturating_sub(offset)));
        if limit == 0 || offset >= self.indexed_len {
            return out;
        }
        for block in &self.blocks {
            if offset >= block.len() {
                offset -= block.len();
                continue;
            }
            let take = (block.len() - offset).min(limit - out.len());
            out.extend(
                block[offset..offset + take]
                    .iter()
                    .map(|&slot| &self.entry(slot).value),
            );
            if out.len() == limit {
                break;
            }
            offset = 0;
        }
        out
    }

    /// Extracts references to the first `k` indexed items.
    pub fn top_k_refs(&self, k: usize) -> Vec<&T> {
        self.range(0, k)
    }

    /// All stored items, including filtered rows, in key order.
    pub fn values_by_key(&self) -> impl Iterator<Item = &T> {
        self.by_id.values().map(|&slot| &self.entry(slot).value)
    }

    /// Number of leaf blocks in the index.
    pub const fn block_count(&self) -> usize {
        self.blocks.len()
    }

    /// Borrows one leaf in sorted order. A missing leaf is empty.
    pub fn block_rows(&self, index: usize) -> impl ExactSizeIterator<Item = &T> {
        self.blocks
            .get(index)
            .map_or(&[][..], Vec::as_slice)
            .iter()
            .map(|&slot| &self.entry(slot).value)
    }

    /// Replaces the rows and ordering while preserving registered view handles.
    pub fn replace_contents(&mut self, mut next: Self) -> Self {
        for entry in next.entries.iter_mut().flatten() {
            self.next_rev += 1;
            entry.rev = self.next_rev;
        }
        next.next_rev = self.next_rev;
        next.version = self.version + 1;
        next.views = core::mem::take(&mut self.views);
        next.view_gens = core::mem::take(&mut self.view_gens);
        next.free_views = core::mem::take(&mut self.free_views);
        next.mark_all_views_dirty();
        core::mem::replace(self, next)
    }

    /// Rebuilds the index under a new comparator and filter. A predicate panic leaves the old
    /// ordering intact. Function-pointer or boxed predicates allow switching callback types.
    pub fn set_ordering(&mut self, compare: Cmp, filter: Flt) {
        let mut slots: Vec<_> = self
            .by_id
            .values()
            .copied()
            .filter(|&slot| filter.matches(&self.entry(slot).value))
            .collect();
        slots.sort_unstable_by(|&a, &b| {
            let left = self.entry(a);
            let right = self.entry(b);
            compare(&left.value, &right.value).then_with(|| left.key.cmp(&right.key))
        });
        self.blocks = slots.chunks(BLOCK_TARGET).map(<[u32]>::to_vec).collect();
        self.heads = self.blocks.iter().map(|b| b[0]).collect();
        self.indexed_len = slots.len();
        self.filter = filter;
        self.cmp = compare;
        self.version += 1;
        self.mark_all_views_dirty();
    }

    /// Extracts cloned copies of the top `k` indexed items in `O(k)`.
    pub fn top_k(&self, k: usize) -> Vec<T>
    where
        T: Clone,
    {
        self.top_k_refs(k).into_iter().cloned().collect()
    }

    /// Extracts references to the top `k` indexed items matching an additional predicate `pred`.
    pub fn top_k_filtered_refs<P>(&self, k: usize, mut pred: P) -> Vec<&T>
    where
        P: FnMut(&T) -> bool,
    {
        if k == 0 || self.indexed_len == 0 {
            return Vec::new();
        }
        let mut out = Vec::with_capacity(k.min(self.indexed_len));
        'outer: for blk in &self.blocks {
            for &slot in blk {
                let item = &self.entry(slot).value;
                if pred(item) {
                    out.push(item);
                    if out.len() >= k {
                        break 'outer;
                    }
                }
            }
        }
        out
    }

    /// Registers an incremental Top-K view with `O(1)` boundary pruning.
    ///
    /// Immediately materializes the initial Top-K snapshot so [`Self::view_items`] is ready to read.
    pub fn watch_top_k(&mut self, k: usize) -> TopKViewId {
        self.watch_top_k_inner(k, None)
    }

    /// Registers an incremental Top-K view with an additional per-view filter predicate.
    pub fn watch_top_k_filtered<P>(&mut self, k: usize, predicate: P) -> TopKViewId
    where
        P: Fn(&T) -> bool + 'static,
    {
        self.watch_top_k_inner(k, Some(Box::new(predicate)))
    }

    fn watch_top_k_inner(
        &mut self,
        k: usize,
        filter: Option<Box<dyn Fn(&T) -> bool>>,
    ) -> TopKViewId {
        let slots = self.extract_slots(k, filter.as_deref());
        let (index, generation) = if let Some(idx) = self.free_views.pop() {
            let generation = self.view_gens[idx as usize];
            (idx, generation)
        } else {
            let idx = self.views.len() as u32;
            self.views.push(None);
            self.view_gens.push(1);
            (idx, 1)
        };

        self.views[index as usize] = Some(TopKWatch {
            generation,
            k,
            filter,
            slots,
            dirty: false,
            version: 0,
        });

        TopKViewId { index, generation }
    }

    /// Unregisters a previously created Top-K view. Returns `false` if already removed.
    pub fn unwatch_top_k(&mut self, id: TopKViewId) -> bool {
        let idx = id.index as usize;
        if let Some(Some(view)) = self.views.get(idx)
            && view.generation == id.generation
        {
            self.views[idx] = None;
            self.view_gens[idx] = self.view_gens[idx].wrapping_add(1).max(1);
            self.free_views.push(id.index);
            return true;
        }
        false
    }

    /// Returns `true` if a registered Top-K view might have changed since its last sync.
    #[inline]
    pub fn is_view_dirty(&self, id: TopKViewId) -> bool {
        self.get_view(id).is_some_and(|v| v.dirty)
    }

    /// Returns the monotonic version of a registered Top-K view (increments only when materialized
    /// Top-K entries or their revisions actually change).
    #[inline]
    pub fn view_version(&self, id: TopKViewId) -> Option<u64> {
        self.get_view(id).map(|v| v.version)
    }

    /// Re-materializes a dirty Top-K view and returns `true` iff the view's contents or item
    /// revisions actually changed.
    pub fn sync_view(&mut self, id: TopKViewId) -> bool {
        let idx = id.index as usize;
        let (k, dirty) = match self.views.get(idx) {
            Some(Some(v)) if v.generation == id.generation => (v.k, v.dirty),
            _ => return false,
        };
        if !dirty {
            return false;
        }

        let filter = self.views[idx]
            .as_ref()
            .expect("checked above")
            .filter
            .as_deref();
        let next_slots = self.extract_slots(k, filter);
        let view = self.views[idx].as_mut().expect("checked above");
        view.dirty = false;
        let changed = view.slots != next_slots;
        if changed {
            view.slots = next_slots;
            view.version += 1;
        }
        changed
    }

    /// Syncs every dirty Top-K view and returns the IDs of views whose contents actually changed.
    pub fn sync_dirty_views(&mut self) -> Vec<TopKViewId> {
        let mut changed = Vec::new();
        for idx in 0..self.views.len() {
            let id = match &self.views[idx] {
                Some(v) if v.dirty => TopKViewId {
                    index: idx as u32,
                    generation: v.generation,
                },
                _ => continue,
            };
            if self.sync_view(id) {
                changed.push(id);
            }
        }
        changed
    }

    /// Returns references to the currently materialized items of a Top-K view.
    ///
    /// Call [`Self::sync_view`] first if [`Self::is_view_dirty`] is `true`.
    pub fn view_items(&self, id: TopKViewId) -> Vec<&T> {
        let Some(view) = self.get_view(id) else {
            return Vec::new();
        };
        view.slots
            .iter()
            .filter_map(|&(slot, rev)| {
                self.entries
                    .get(slot as usize)
                    .and_then(Option::as_ref)
                    .filter(|e| e.rev == rev)
                    .map(|e| &e.value)
            })
            .collect()
    }

    /// Returns cloned copies of the currently materialized items of a Top-K view.
    pub fn view_cloned(&self, id: TopKViewId) -> Vec<T>
    where
        T: Clone,
    {
        self.view_items(id).into_iter().cloned().collect()
    }

    /// Number of currently active Top-K views.
    #[inline]
    pub fn active_view_count(&self) -> usize {
        self.views.iter().filter(|v| v.is_some()).count()
    }

    // -----------------------------------------------------------------------
    // Internal slot & 2-level Chunked B-Tree helpers
    // -----------------------------------------------------------------------

    #[inline]
    fn entry(&self, slot: u32) -> &Entry<T, K> {
        self.entries[slot as usize]
            .as_ref()
            .expect("indexed slot must be occupied")
    }

    #[inline]
    fn get_view(&self, id: TopKViewId) -> Option<&TopKWatch<T>> {
        self.views
            .get(id.index as usize)?
            .as_ref()
            .filter(|v| v.generation == id.generation)
    }

    fn alloc_slot(&mut self, key: K, value: T) -> u32 {
        self.next_rev += 1;
        let entry = Entry {
            key,
            value,
            rev: self.next_rev,
        };
        if let Some(slot) = self.free_slots.pop() {
            self.entries[slot as usize] = Some(entry);
            slot
        } else {
            let slot = self.entries.len() as u32;
            self.entries.push(Some(entry));
            slot
        }
    }

    fn replace_entry_value(&mut self, slot: u32, value: T) {
        self.next_rev += 1;
        let rev = self.next_rev;
        let entry = self.entries[slot as usize]
            .as_mut()
            .expect("replacing live slot");
        entry.value = value;
        entry.rev = rev;
    }

    fn free_slot(&mut self, slot: u32) -> Option<Entry<T, K>> {
        let prev = self.entries[slot as usize].take();
        if prev.is_some() {
            self.free_slots.push(slot);
        }
        prev
    }

    #[inline]
    fn total_cmp_slots(&self, a: u32, b: u32) -> Ordering {
        if a == b {
            return Ordering::Equal;
        }
        let ea = self.entry(a);
        let eb = self.entry(b);
        (self.cmp)(&ea.value, &eb.value).then_with(|| ea.key.cmp(&eb.key))
    }

    fn find_block(&self, slot: u32) -> usize {
        let mut lo = 0usize;
        let mut hi = self.heads.len();
        while lo < hi {
            let mid = lo + ((hi - lo) >> 1);
            if self.total_cmp_slots(self.heads[mid], slot) == Ordering::Greater {
                hi = mid;
            } else {
                lo = mid + 1;
            }
        }
        lo.saturating_sub(1)
    }

    fn lower_bound(&self, blk: &[u32], slot: u32) -> usize {
        let mut lo = 0usize;
        let mut hi = blk.len();
        while lo < hi {
            let mid = lo + ((hi - lo) >> 1);
            if self.total_cmp_slots(blk[mid], slot) == Ordering::Less {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        lo
    }

    fn index_insert(&mut self, slot: u32) {
        if self.blocks.is_empty() {
            let mut blk = Vec::with_capacity(BLOCK_TARGET);
            blk.push(slot);
            self.blocks.push(blk);
            self.heads.push(slot);
            self.indexed_len += 1;
            return;
        }

        let bi = self.find_block(slot);
        let pos = self.lower_bound(&self.blocks[bi], slot);
        let blk = &mut self.blocks[bi];
        if pos == blk.len() {
            blk.push(slot);
        } else {
            blk.insert(pos, slot);
        }
        if pos == 0 {
            self.heads[bi] = slot;
        }
        self.indexed_len += 1;

        if self.blocks[bi].len() > BLOCK_MAX {
            let split_at = self.blocks[bi].len() >> 1;
            let right = self.blocks[bi].split_off(split_at);
            let right_head = right[0];
            self.blocks.insert(bi + 1, right);
            self.heads.insert(bi + 1, right_head);
        }
    }

    fn index_remove(&mut self, slot: u32) {
        if self.blocks.is_empty() {
            return;
        }
        let bi = self.find_block(slot);
        let pos = self.lower_bound(&self.blocks[bi], slot);
        if pos >= self.blocks[bi].len() || self.blocks[bi][pos] != slot {
            return;
        }
        self.remove_at(bi, pos);
    }

    fn remove_at(&mut self, bi: usize, pos: usize) {
        self.blocks[bi].remove(pos);
        self.indexed_len -= 1;

        if self.blocks[bi].is_empty() {
            self.blocks.remove(bi);
            self.heads.remove(bi);
            return;
        }

        if pos == 0 {
            self.heads[bi] = self.blocks[bi][0];
        }

        if self.blocks[bi].len() < BLOCK_MIN && self.blocks.len() > 1 {
            if bi + 1 < self.blocks.len()
                && self.blocks[bi].len() + self.blocks[bi + 1].len() <= BLOCK_MAX
            {
                let right = self.blocks.remove(bi + 1);
                self.heads.remove(bi + 1);
                self.blocks[bi].extend_from_slice(&right);
                return;
            }
            if bi > 0 && self.blocks[bi - 1].len() + self.blocks[bi].len() <= BLOCK_MAX {
                let cur = self.blocks.remove(bi);
                self.heads.remove(bi);
                self.blocks[bi - 1].extend_from_slice(&cur);
            }
        }
    }

    fn build_bulk_index(&mut self, slots: &mut [u32]) {
        let entries = &self.entries;
        let cmp = &self.cmp;
        slots.sort_unstable_by(|&a, &b| {
            let ea = entries[a as usize].as_ref().expect("bulk slot occupied");
            let eb = entries[b as usize].as_ref().expect("bulk slot occupied");
            (cmp)(&ea.value, &eb.value).then_with(|| ea.key.cmp(&eb.key))
        });

        for chunk in slots.chunks(BLOCK_TARGET) {
            self.heads.push(chunk[0]);
            self.blocks.push(chunk.to_vec());
        }
        self.indexed_len = slots.len();
    }

    fn extract_slots(
        &self,
        k: usize,
        extra_filter: Option<&dyn Fn(&T) -> bool>,
    ) -> Vec<(u32, u64)> {
        if k == 0 || self.indexed_len == 0 {
            return Vec::new();
        }
        let mut out = Vec::with_capacity(k.min(self.indexed_len));
        match extra_filter {
            None => {
                for blk in &self.blocks {
                    if out.len() >= k {
                        break;
                    }
                    let take = blk.len().min(k - out.len());
                    for &slot in &blk[..take] {
                        out.push((slot, self.entry(slot).rev));
                    }
                }
            }
            Some(ef) => {
                'outer: for blk in &self.blocks {
                    for &slot in blk {
                        let e = self.entry(slot);
                        if ef(&e.value) {
                            out.push((slot, e.rev));
                            if out.len() >= k {
                                break 'outer;
                            }
                        }
                    }
                }
            }
        }
        out
    }

    /// Phase 1 of O(1) Top-K boundary pruning (evaluated while old entry & boundary are intact).
    fn mark_views_before(&mut self, slot: u32, old_in: bool) {
        if !old_in || self.views.is_empty() {
            return;
        }
        let entries = &self.entries;
        let cmp = &self.cmp;
        let old_entry = entries[slot as usize].as_ref().expect("live old slot");

        for view_opt in &mut self.views {
            let Some(view) = view_opt.as_mut() else {
                continue;
            };
            if view.dirty || view.k == 0 {
                continue;
            }
            if !view.matches(&old_entry.value) {
                continue;
            }
            if view.slots.len() < view.k {
                view.dirty = true;
                continue;
            }
            let (boundary_slot, _) = *view.slots.last().expect("k > 0 and len >= k");
            if slot == boundary_slot {
                view.dirty = true;
                continue;
            }
            let Some(boundary_entry) = entries[boundary_slot as usize].as_ref() else {
                view.dirty = true;
                continue;
            };
            let ord = (cmp)(&old_entry.value, &boundary_entry.value)
                .then_with(|| old_entry.key.cmp(&boundary_entry.key));
            if ord != Ordering::Greater {
                view.dirty = true;
            }
        }
    }

    /// Phase 2 of O(1) Top-K boundary pruning (evaluated after new entry is inserted).
    fn mark_views_after(&mut self, slot: u32, new_in: bool) {
        if !new_in || self.views.is_empty() {
            return;
        }
        let entries = &self.entries;
        let cmp = &self.cmp;
        let new_entry = entries[slot as usize].as_ref().expect("live new slot");

        for view_opt in &mut self.views {
            let Some(view) = view_opt.as_mut() else {
                continue;
            };
            if view.dirty || view.k == 0 {
                continue;
            }
            if !view.matches(&new_entry.value) {
                continue;
            }
            if view.slots.len() < view.k {
                view.dirty = true;
                continue;
            }
            let (boundary_slot, _) = *view.slots.last().expect("k > 0 and len >= k");
            if slot == boundary_slot {
                view.dirty = true;
                continue;
            }
            let Some(boundary_entry) = entries[boundary_slot as usize].as_ref() else {
                view.dirty = true;
                continue;
            };
            let ord = (cmp)(&new_entry.value, &boundary_entry.value)
                .then_with(|| new_entry.key.cmp(&boundary_entry.key));
            if ord != Ordering::Greater {
                view.dirty = true;
            }
        }
    }

    fn mark_all_views_dirty(&mut self) {
        for view in self.views.iter_mut().flatten() {
            if view.k > 0 {
                view.dirty = true;
            }
        }
    }
}
