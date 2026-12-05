//! Evaluate user callbacks before editing the live index. Cached numeric ranks let the
//! incremental index perform its comparisons while all user code is detached.
use alloc::{collections::BTreeMap, rc::Rc, vec::Vec};
use core::{cell::RefCell, cmp::Ordering};
use zwire_collections::{Collection, ItemFilter, TopKViewId};

#[derive(Clone)]
pub(super) struct Row<T, K> {
    pub(super) item: Rc<T>,
    id: K,
    rank: u128,
    indexed: bool,
}

pub(super) type Rows<T, K> = Collection<
    Row<T, K>,
    K,
    fn(&Row<T, K>) -> K,
    fn(&Row<T, K>, &Row<T, K>) -> Ordering,
    fn(&Row<T, K>) -> bool,
>;
type Compare<T> = Rc<dyn Fn(&T, &T) -> Ordering>;
type Filter<T> = Rc<dyn Fn(&T) -> bool>;

pub(super) struct Index<T, K> {
    pub(super) data: RefCell<Rows<T, K>>,
    id: Rc<dyn Fn(&T) -> K>,
    order: RefCell<(Compare<T>, Filter<T>)>,
}

fn empty<T, K: Ord + Clone>() -> Rows<T, K> {
    Collection::with_filter(
        |r: &Row<T, K>| r.id.clone(),
        |a, b| a.rank.cmp(&b.rank),
        |r| r.indexed,
    )
}

impl<T: Clone + 'static, K: Ord + Clone + 'static> Index<T, K> {
    pub(super) fn new(
        id: impl Fn(&T) -> K + 'static,
        cmp: impl Fn(&T, &T) -> Ordering + 'static,
        filter: impl ItemFilter<T> + 'static,
    ) -> Self {
        Self {
            data: RefCell::new(empty()),
            id: Rc::new(id),
            order: RefCell::new((Rc::new(cmp), Rc::new(move |r| filter.matches(r)))),
        }
    }

    pub(super) fn window(&self, offset: usize, limit: usize) -> Vec<T> {
        let values: Vec<_> = self
            .data
            .borrow()
            .range(offset, limit)
            .into_iter()
            .map(|r| Rc::clone(&r.item))
            .collect();
        values.into_iter().map(|v| (*v).clone()).collect()
    }

    pub(super) fn filtered(&self, k: usize, filter: &impl Fn(&T) -> bool) -> Vec<T> {
        if k == 0 {
            return Vec::new();
        }
        let rows: Vec<_> = {
            let col = self.data.borrow();
            col.iter_sorted().map(|r| Rc::clone(&r.item)).collect()
        };
        rows.into_iter()
            .filter(|r| filter(r))
            .take(k)
            .map(|r| (*r).clone())
            .collect()
    }

    pub(super) fn clear(&self) {
        let previous = self.data.borrow_mut().replace_contents(empty());
        drop(previous);
    }

    pub(super) fn get(&self, id: &K) -> Option<T> {
        let item = self.data.borrow().get(id).map(|r| Rc::clone(&r.item))?;
        Some((*item).clone())
    }

    pub(super) fn materialize(&self, view: TopKViewId, refresh: bool) -> Option<Vec<T>> {
        let values: Vec<_> = {
            let mut col = self.data.borrow_mut();
            if refresh && !col.sync_view(view) {
                return None;
            }
            col.view_items(view)
                .into_iter()
                .map(|r| Rc::clone(&r.item))
                .collect()
        };
        Some(values.into_iter().map(|r| (*r).clone()).collect())
    }

    fn snapshot(&self) -> BTreeMap<K, Row<T, K>> {
        self.data
            .borrow()
            .values_by_key()
            .map(|row| (row.id.clone(), row.clone()))
            .collect()
    }

    /// Look up a rank between adjacent indexed rows, releasing each borrow before comparisons.
    fn rank(&self, row: &Row<T, K>, compare: &Compare<T>, version: u64) -> Option<u128> {
        let cmp = |old: &Row<T, K>| compare(&old.item, &row.item).then_with(|| old.id.cmp(&row.id));
        let mut lo = 0;
        let mut hi = self.data.borrow().block_count();
        while lo < hi {
            let mid = lo + (hi - lo) / 2;
            let head = self.data.borrow().block_rows(mid).next().cloned()?;
            match cmp(&head) {
                Ordering::Equal => return Some(head.rank),
                Ordering::Less => lo = mid + 1,
                Ordering::Greater => hi = mid,
            }
            if self.data.borrow().version() != version {
                return None;
            }
        }
        let leaf = lo.saturating_sub(1);
        let mut lo = 0;
        let mut hi = self.data.borrow().block_rows(leaf).len();
        while lo < hi {
            let mid = lo + (hi - lo) / 2;
            let pivot = self.data.borrow().block_rows(leaf).nth(mid).cloned()?;
            match cmp(&pivot) {
                Ordering::Equal => return Some(pivot.rank),
                Ordering::Less => lo = mid + 1,
                Ordering::Greater => hi = mid,
            }
            if self.data.borrow().version() != version {
                return None;
            }
        }
        let col = self.data.borrow();
        let low = lo
            .checked_sub(1)
            .and_then(|i| col.block_rows(leaf).nth(i))
            .map_or(0, |r| r.rank);
        let high = col
            .block_rows(leaf)
            .nth(lo)
            .or_else(|| col.block_rows(leaf + 1).next())
            .map_or(u128::MAX, |r| r.rank);
        let gap = high - low;
        if gap < 2 {
            return None;
        }
        let half = gap / 2;
        // Leave room in the unbounded direction for monotonically arriving rows.
        let stride = (1u128 << 64).min(half);
        Some(if low == 0 && high == u128::MAX {
            half
        } else if low == 0 {
            high - stride
        } else if high == u128::MAX {
            low + stride
        } else {
            low + half
        })
    }

    fn sorted(rows: BTreeMap<K, Row<T, K>>, compare: &Compare<T>) -> Rows<T, K> {
        let mut rows: Vec<_> = rows.into_values().collect();
        rows.sort_unstable_by(|a, b| match (a.indexed, b.indexed) {
            (true, true) => compare(&a.item, &b.item).then_with(|| a.id.cmp(&b.id)),
            _ => b.indexed.cmp(&a.indexed),
        });
        let step = u128::MAX / (rows.len() as u128 + 1);
        for (i, r) in rows.iter_mut().enumerate() {
            r.rank = step * (i as u128 + 1);
        }
        let mut next = empty();
        next.upsert_many(rows);
        next
    }

    pub(super) fn put(&self, item: T, old_id: Option<&K>, version: u64) -> bool {
        let (cmp, filter) = self.order.borrow().clone();
        let mut row = Row {
            id: (self.id)(&item),
            indexed: filter(&item),
            item: Rc::new(item),
            rank: 0,
        };
        if self.data.borrow().version() != version {
            return false;
        }
        let rank = if row.indexed {
            self.rank(&row, &cmp, version)
        } else {
            Some(0)
        };
        if self.data.borrow().version() != version {
            return false;
        }
        if let Some(rank) = rank {
            row.rank = rank;
            let old_value = self.data.borrow().get(&row.id).map(|r| Rc::clone(&r.item));
            let mut col = self.data.borrow_mut();
            let removed = if let Some(old) = old_id
                && old != &row.id
            {
                col.delete(old)
            } else {
                None
            };
            col.upsert(row);
            drop(col);
            drop((removed, old_value));
        } else {
            // Repeated insertions between the same neighbors can exhaust their numeric gap.
            let mut rows = self.snapshot();
            if let Some(old) = old_id {
                rows.remove(old);
            }
            rows.insert(row.id.clone(), row);
            let next = Self::sorted(rows, &cmp);
            if self.data.borrow().version() != version {
                return false;
            }
            let previous = self.data.borrow_mut().replace_contents(next);
            drop(previous);
        }
        true
    }

    pub(super) fn bulk(&self, items: Vec<T>) -> bool {
        let version = self.data.borrow().version();
        let (compare, filter) = self.order.borrow().clone();
        let mut rows = self.snapshot();
        for item in items {
            let id = (self.id)(&item);
            rows.insert(
                id.clone(),
                Row {
                    id,
                    indexed: filter(&item),
                    item: Rc::new(item),
                    rank: 0,
                },
            );
        }
        let next = Self::sorted(rows, &compare);
        if self.data.borrow().version() != version {
            return false;
        }
        let previous = self.data.borrow_mut().replace_contents(next);
        drop(previous);
        true
    }

    pub(super) fn reorder(
        &self,
        compare: impl Fn(&T, &T) -> Ordering + 'static,
        filter: impl ItemFilter<T> + 'static,
    ) -> bool {
        let version = self.data.borrow().version();
        let compare: Compare<T> = Rc::new(compare);
        let filter: Filter<T> = Rc::new(move |r| filter.matches(r));
        let mut rows = self.snapshot();
        for row in rows.values_mut() {
            row.indexed = filter(&row.item);
        }
        let next = Self::sorted(rows, &compare);
        if self.data.borrow().version() != version {
            return false;
        }
        self.order.replace((compare, filter));
        let previous = self.data.borrow_mut().replace_contents(next);
        drop(previous);
        true
    }
}
