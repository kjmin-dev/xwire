//! Thread-safe (`Send + Sync`) scoped push-pull reactive arena with deadlock-free callback
//! execution and zero-allocation stack-frame cycle detection.

use alloc::boxed::Box;
use alloc::collections::BTreeMap;
use alloc::sync::{Arc, Weak};
use alloc::vec::Vec;
use core::any::Any;
use core::cell::RefCell;
use core::fmt;
use core::marker::PhantomData;
use core::mem::DropGuard;
use std::sync::Mutex;

use crate::flags::{
    F_ATOM_INIT, F_CHECK_MASK, F_COMP_INIT, F_DIRTY, F_DISPOSED, F_ERROR, F_HAS_VALUE,
    F_IS_COMPUTED, F_IS_EFFECT, F_PENDING, F_QUEUED, F_UNWATCHED, F_WATCHING,
};
use crate::types::{CoreError, NodeId, ScopeMode};

type SyncVal = Arc<dyn Any + Send + Sync>;
type SyncEqFn = Arc<dyn Fn(&dyn Any, &dyn Any) -> bool + Send + Sync>;
type SyncComputeFn = Arc<dyn Fn(&SyncEvalContext<'_>, Option<&dyn Any>) -> SyncVal + Send + Sync>;
type SyncEffectFn = Arc<dyn Fn(&dyn Any) + Send + Sync>;

/// Lightweight scope-bound `Copy + Send + Sync` handle to a writable atom in a [`SyncScope`].
pub struct SyncAtom<T: Send + Sync + 'static> {
    pub(crate) id: NodeId,
    _marker: PhantomData<fn() -> T>,
}

impl<T: Send + Sync + 'static> SyncAtom<T> {
    #[inline]
    const fn from_id(id: NodeId) -> Self {
        Self {
            id,
            _marker: PhantomData,
        }
    }

    /// Returns the underlying generational [`NodeId`].
    #[inline]
    pub const fn id(self) -> NodeId {
        self.id
    }

    /// Upcasts this atom into a read-only [`SyncSignal<T>`].
    #[inline]
    pub const fn as_signal(self) -> SyncSignal<T> {
        SyncSignal::from_id(self.id)
    }
}

impl<T: Send + Sync + 'static> Copy for SyncAtom<T> {}
impl<T: Send + Sync + 'static> Clone for SyncAtom<T> {
    #[inline]
    fn clone(&self) -> Self {
        *self
    }
}
impl<T: Send + Sync + 'static> PartialEq for SyncAtom<T> {
    #[inline]
    fn eq(&self, other: &Self) -> bool {
        self.id == other.id
    }
}
impl<T: Send + Sync + 'static> Eq for SyncAtom<T> {}
impl<T: Send + Sync + 'static> core::hash::Hash for SyncAtom<T> {
    #[inline]
    fn hash<H: core::hash::Hasher>(&self, state: &mut H) {
        self.id.hash(state);
    }
}
impl<T: Send + Sync + 'static> fmt::Debug for SyncAtom<T> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SyncAtom").field("id", &self.id).finish()
    }
}

/// Lightweight scope-bound `Copy + Send + Sync` handle to a derived computation in a [`SyncScope`].
pub struct SyncComputed<T: Send + Sync + 'static> {
    pub(crate) id: NodeId,
    _marker: PhantomData<fn() -> T>,
}

impl<T: Send + Sync + 'static> SyncComputed<T> {
    #[inline]
    const fn from_id(id: NodeId) -> Self {
        Self {
            id,
            _marker: PhantomData,
        }
    }

    /// Returns the underlying generational [`NodeId`].
    #[inline]
    pub const fn id(self) -> NodeId {
        self.id
    }

    /// Upcasts this computed handle into a read-only [`SyncSignal<T>`].
    #[inline]
    pub const fn as_signal(self) -> SyncSignal<T> {
        SyncSignal::from_id(self.id)
    }
}

impl<T: Send + Sync + 'static> Copy for SyncComputed<T> {}
impl<T: Send + Sync + 'static> Clone for SyncComputed<T> {
    #[inline]
    fn clone(&self) -> Self {
        *self
    }
}
impl<T: Send + Sync + 'static> PartialEq for SyncComputed<T> {
    #[inline]
    fn eq(&self, other: &Self) -> bool {
        self.id == other.id
    }
}
impl<T: Send + Sync + 'static> Eq for SyncComputed<T> {}
impl<T: Send + Sync + 'static> core::hash::Hash for SyncComputed<T> {
    #[inline]
    fn hash<H: core::hash::Hasher>(&self, state: &mut H) {
        self.id.hash(state);
    }
}
impl<T: Send + Sync + 'static> fmt::Debug for SyncComputed<T> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SyncComputed")
            .field("id", &self.id)
            .finish()
    }
}

/// Unified read-only `Copy + Send + Sync` handle for [`SyncScope`].
pub struct SyncSignal<T: Send + Sync + 'static> {
    pub(crate) id: NodeId,
    _marker: PhantomData<fn() -> T>,
}

impl<T: Send + Sync + 'static> SyncSignal<T> {
    #[inline]
    const fn from_id(id: NodeId) -> Self {
        Self {
            id,
            _marker: PhantomData,
        }
    }

    /// Returns the underlying generational [`NodeId`].
    #[inline]
    pub const fn id(self) -> NodeId {
        self.id
    }
}

impl<T: Send + Sync + 'static> Copy for SyncSignal<T> {}
impl<T: Send + Sync + 'static> Clone for SyncSignal<T> {
    #[inline]
    fn clone(&self) -> Self {
        *self
    }
}
impl<T: Send + Sync + 'static> PartialEq for SyncSignal<T> {
    #[inline]
    fn eq(&self, other: &Self) -> bool {
        self.id == other.id
    }
}
impl<T: Send + Sync + 'static> Eq for SyncSignal<T> {}
impl<T: Send + Sync + 'static> core::hash::Hash for SyncSignal<T> {
    #[inline]
    fn hash<H: core::hash::Hasher>(&self, state: &mut H) {
        self.id.hash(state);
    }
}
impl<T: Send + Sync + 'static> fmt::Debug for SyncSignal<T> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SyncSignal").field("id", &self.id).finish()
    }
}

impl<T: Send + Sync + 'static> From<SyncAtom<T>> for SyncSignal<T> {
    #[inline]
    fn from(a: SyncAtom<T>) -> Self {
        a.as_signal()
    }
}

impl<T: Send + Sync + 'static> From<SyncComputed<T>> for SyncSignal<T> {
    #[inline]
    fn from(c: SyncComputed<T>) -> Self {
        c.as_signal()
    }
}

/// Thread-safe RAII subscription handle for [`SyncScope`].
#[must_use = "dropping a SyncSubscription immediately unsubscribes; bind it or call `.detach()`"]
pub struct SyncSubscription {
    cancel: Option<Box<dyn FnOnce() + Send + Sync>>,
}

impl fmt::Debug for SyncSubscription {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SyncSubscription")
            .field("active", &self.cancel.is_some())
            .finish()
    }
}

impl SyncSubscription {
    fn new(cancel: Box<dyn FnOnce() + Send + Sync>) -> Self {
        Self {
            cancel: Some(cancel),
        }
    }

    fn noop() -> Self {
        Self { cancel: None }
    }

    /// Cancels this subscription immediately (idempotent).
    pub fn unsubscribe(&mut self) {
        if let Some(cancel) = self.cancel.take() {
            cancel();
        }
    }

    /// Detaches this guard so the listener stays registered until the scope drops.
    pub fn detach(mut self) {
        self.cancel = None;
    }
}

impl Drop for SyncSubscription {
    fn drop(&mut self) {
        self.unsubscribe();
    }
}

struct SyncLink {
    dep: NodeId,
    sub: NodeId,
    ver: u64,
    next_dep: Option<u32>,
    prev_sub: Option<u32>,
    next_sub: Option<u32>,
}

struct SyncAtomData {
    val: SyncVal,
    eq: SyncEqFn,
}

struct SyncComputedData {
    val: Option<SyncVal>,
    eq: SyncEqFn,
    compute_fn: SyncComputeFn,
    deps: Option<u32>,
}

struct SyncEffectData {
    listener: Option<SyncEffectFn>,
    dep_link: Option<u32>,
    next_queued: Option<u32>,
}

enum SyncNodeKind {
    Atom(SyncAtomData),
    Computed(SyncComputedData),
    Effect(SyncEffectData),
}

struct SyncNode {
    flags: u16,
    version: u64,
    mark: u64,
    subs_head: Option<u32>,
    subs_tail: Option<u32>,
    kind: SyncNodeKind,
}

struct SyncNodeSlot {
    generation: u32,
    node: Option<SyncNode>,
}

struct SyncScopeInner {
    scope_id: usize,
    mode: ScopeMode,
    batch_depth: i32,
    cycle: u64,
    nodes: Vec<SyncNodeSlot>,
    free_nodes: Vec<u32>,
    links: Vec<Option<SyncLink>>,
    free_links: Vec<u32>,
    stk: Vec<u32>,
    qh: Option<NodeId>,
    qt: Option<NodeId>,
}

impl SyncScopeInner {
    fn new(mode: ScopeMode) -> Self {
        Self {
            scope_id: crate::types::next_scope_id(),
            mode,
            batch_depth: if mode == ScopeMode::Ssr {
                -(1 << 29)
            } else {
                0
            },
            cycle: 0,
            nodes: Vec::new(),
            free_nodes: Vec::new(),
            links: Vec::new(),
            free_links: Vec::new(),
            stk: Vec::new(),
            qh: None,
            qt: None,
        }
    }

    #[inline]
    fn node(&self, id: NodeId) -> Option<&SyncNode> {
        let slot = self.nodes.get(id.index as usize)?;
        if id.scope_id == self.scope_id && slot.generation == id.generation {
            slot.node.as_ref()
        } else {
            None
        }
    }

    #[inline]
    fn node_mut(&mut self, id: NodeId) -> Option<&mut SyncNode> {
        let slot = self.nodes.get_mut(id.index as usize)?;
        if id.scope_id == self.scope_id && slot.generation == id.generation {
            slot.node.as_mut()
        } else {
            None
        }
    }

    fn alloc_node(&mut self, node: SyncNode) -> NodeId {
        if let Some(index) = self.free_nodes.pop() {
            let slot = &mut self.nodes[index as usize];
            slot.node = Some(node);
            NodeId {
                scope_id: self.scope_id,
                index,
                generation: slot.generation,
            }
        } else {
            let index = self.nodes.len() as u32;
            self.nodes.push(SyncNodeSlot {
                generation: 1,
                node: Some(node),
            });
            NodeId {
                scope_id: self.scope_id,
                index,
                generation: 1,
            }
        }
    }

    fn alloc_link(&mut self, link: SyncLink) -> u32 {
        if let Some(idx) = self.free_links.pop() {
            self.links[idx as usize] = Some(link);
            idx
        } else {
            let idx = self.links.len() as u32;
            self.links.push(Some(link));
            idx
        }
    }

    fn free_link(&mut self, idx: u32) {
        if self.links[idx as usize].take().is_some() {
            self.free_links.push(idx);
        }
    }

    #[inline]
    fn link(&self, idx: u32) -> &SyncLink {
        self.links[idx as usize].as_ref().expect("live sync link")
    }

    #[inline]
    fn link_mut(&mut self, idx: u32) -> &mut SyncLink {
        self.links[idx as usize].as_mut().expect("live sync link")
    }

    fn link_sub(&mut self, link_idx: u32) {
        let dep = self.link(link_idx).dep;
        let Some(dn) = self.node(dep) else {
            return;
        };
        let had_subs = dn.subs_head.is_some();
        let df = dn.flags;

        if !had_subs && (df & F_WATCHING) == 0 {
            if let Some(dn_mut) = self.node_mut(dep) {
                dn_mut.flags = (df & !F_UNWATCHED) | F_WATCHING;
            }
            if (df & F_UNWATCHED) != 0 {
                let mut cur = match &self.node(dep).expect("alive").kind {
                    SyncNodeKind::Computed(c) => c.deps,
                    _ => None,
                };
                while let Some(l_idx) = cur {
                    let (ldep, lver, nx) = {
                        let l = self.link(l_idx);
                        (l.dep, l.ver, l.next_dep)
                    };
                    self.link_sub(l_idx);
                    if let Some(ldn) = self.node(ldep) {
                        let diff = ldn.version != lver;
                        let lf = ldn.flags;
                        if let Some(cn) = self.node_mut(dep) {
                            if diff {
                                cn.flags |= F_DIRTY;
                            } else if (lf & (F_DIRTY | F_PENDING)) != 0 {
                                cn.flags |= F_PENDING;
                            }
                        }
                    }
                    cur = nx;
                }
            }
        }

        let prev_tail = self.node(dep).and_then(|n| n.subs_tail);
        {
            let l = self.link_mut(link_idx);
            l.prev_sub = prev_tail;
            l.next_sub = None;
        }
        if let Some(dn) = self.node_mut(dep) {
            dn.subs_tail = Some(link_idx);
            if prev_tail.is_none() {
                dn.subs_head = Some(link_idx);
            }
        }
        if let Some(pt) = prev_tail {
            self.link_mut(pt).next_sub = Some(link_idx);
        }
    }

    fn unlink_sub(&mut self, link_idx: u32) {
        let (dep, prev, next) = {
            let l = self.link_mut(link_idx);
            let p = l.prev_sub.take();
            let n = l.next_sub.take();
            (l.dep, p, n)
        };

        if let Some(nx) = next {
            self.link_mut(nx).prev_sub = prev;
        } else if let Some(dn) = self.node_mut(dep) {
            dn.subs_tail = prev;
        }

        if let Some(pr) = prev {
            self.link_mut(pr).next_sub = next;
            return;
        }

        let became_empty = if let Some(dn) = self.node_mut(dep) {
            dn.subs_head = next;
            next.is_none()
        } else {
            false
        };

        if became_empty {
            let df = self.node(dep).map_or(0, |n| n.flags);
            if (df & F_IS_COMPUTED) != 0 {
                if let Some(dn) = self.node_mut(dep) {
                    dn.flags = (df & !(F_WATCHING | F_PENDING)) | F_UNWATCHED;
                }
                let mut cur = match &self.node(dep).expect("alive").kind {
                    SyncNodeKind::Computed(c) => c.deps,
                    _ => None,
                };
                while let Some(l_idx) = cur {
                    let nx = self.link(l_idx).next_dep;
                    self.unlink_sub(l_idx);
                    cur = nx;
                }
            } else if let Some(dn) = self.node_mut(dep) {
                dn.flags = df & !F_WATCHING;
            }
        }
    }

    fn replace_computed_deps(&mut self, comp_id: NodeId, recorded: &[(NodeId, u64)]) {
        let Some(flags) = self.node(comp_id).map(|n| n.flags) else {
            return;
        };
        let watched = (flags & F_UNWATCHED) == 0;

        // Clear old links
        let mut old = match self.node_mut(comp_id) {
            Some(n) => match &mut n.kind {
                SyncNodeKind::Computed(c) => c.deps.take(),
                _ => return,
            },
            None => return,
        };
        while let Some(l_idx) = old {
            let nx = self.link(l_idx).next_dep;
            if watched {
                self.unlink_sub(l_idx);
            }
            self.free_link(l_idx);
            old = nx;
        }

        // Insert deduplicated new dependency list
        let mut head: Option<u32> = None;
        let mut tail: Option<u32> = None;
        for &(dep, ver) in recorded {
            let idx = self.alloc_link(SyncLink {
                dep,
                sub: comp_id,
                ver,
                next_dep: None,
                prev_sub: None,
                next_sub: None,
            });
            if let Some(t) = tail {
                self.link_mut(t).next_dep = Some(idx);
            } else {
                head = Some(idx);
            }
            tail = Some(idx);
            if watched {
                self.link_sub(idx);
            }
        }

        if let Some(n) = self.node_mut(comp_id)
            && let SyncNodeKind::Computed(c) = &mut n.kind
        {
            c.deps = head;
        }
    }

    fn propagate(&mut self, source: NodeId, first_edge: u32) {
        let base = self.stk.len();
        let mut e_idx = first_edge;
        let mut force_stamp = 0u64;

        loop {
            let (e_dep, sub, e_next_sub) = {
                let l = self.link(e_idx);
                (l.dep, l.sub, l.next_sub)
            };

            if let Some(sub_node) = self.node(sub) {
                let f = sub_node.flags;
                let sub_mark = sub_node.mark;
                if (f & F_IS_EFFECT) != 0 {
                    if (f & (F_QUEUED | F_DISPOSED)) == 0 {
                        if let Some(sn) = self.node_mut(sub) {
                            sn.flags = f | F_QUEUED;
                        }
                        if let Some(qt) = self.qt {
                            if let Some(qn) = self.node_mut(qt)
                                && let SyncNodeKind::Effect(ef) = &mut qn.kind
                            {
                                ef.next_queued = Some(sub.index);
                            }
                        } else {
                            self.qh = Some(sub);
                        }
                        self.qt = Some(sub);
                    }
                } else {
                    if (f & F_ERROR) != 0 && force_stamp == 0 {
                        self.cycle += 1;
                        force_stamp = self.cycle;
                    }
                    let flag = if e_dep == source { F_DIRTY } else { F_PENDING };
                    let forced = force_stamp != 0 && sub_mark != force_stamp;
                    let clean = (f & (F_DIRTY | F_PENDING)) == 0 || forced;
                    if forced && let Some(sn) = self.node_mut(sub) {
                        sn.mark = force_stamp;
                    }
                    if (clean || flag < (f & F_PENDING))
                        && let Some(sn) = self.node_mut(sub)
                    {
                        let next_flag = if (f & F_DIRTY) != 0 { F_DIRTY } else { flag };
                        sn.flags = (f & !(F_PENDING | F_ERROR)) | next_flag;
                    }
                    if clean {
                        let child = self.node(sub).and_then(|n| n.subs_head);
                        if let Some(ch) = child {
                            if let Some(nx) = e_next_sub {
                                self.stk.push(nx);
                            }
                            e_idx = ch;
                            continue;
                        }
                    }
                }
            }

            if let Some(nx) = e_next_sub {
                e_idx = nx;
            } else if self.stk.len() > base {
                e_idx = self.stk.pop().expect("len > base");
            } else {
                return;
            }
        }
    }
}

struct EvalFrame<'a> {
    node: NodeId,
    parent: Option<&'a Self>,
    checked: &'a RefCell<BTreeMap<NodeId, u64>>,
}

impl EvalFrame<'_> {
    fn contains(&self, id: NodeId) -> bool {
        let mut cur = Some(self);
        while let Some(f) = cur {
            if f.node == id {
                return true;
            }
            cur = f.parent;
        }
        false
    }
}

/// Stack-scoped evaluation context for [`SyncScope::computed`] closures.
///
/// Tracks dependencies per evaluation call stack so concurrent threads can evaluate different
/// computeds simultaneously without cross-thread tracking interference or false cycles.
pub struct SyncEvalContext<'a> {
    scope: &'a SyncScope,
    frame: Option<&'a EvalFrame<'a>>,
    recorded: Option<&'a RefCell<Vec<(NodeId, u64)>>>,
}

impl fmt::Debug for SyncEvalContext<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SyncEvalContext")
            .field("tracking", &self.recorded.is_some())
            .finish_non_exhaustive()
    }
}

impl SyncEvalContext<'_> {
    /// Reads and clones the current value of `sig`, recording it as a dependency.
    #[inline]
    pub fn get<T: Clone + Send + Sync + 'static>(&self, sig: impl Into<SyncSignal<T>>) -> T {
        self.try_get(sig)
            .expect("crosswire: sync signal read failed inside computed")
    }

    /// Fallible version of [`Self::get`], returning [`CoreError::Cycle`] on circular dependencies.
    #[inline]
    pub fn try_get<T: Clone + Send + Sync + 'static>(
        &self,
        sig: impl Into<SyncSignal<T>>,
    ) -> Result<T, CoreError> {
        let arc = self.try_get_arc(sig)?;
        Ok((*arc).clone())
    }

    /// Zero-copy shared `Arc<T>` read, recording `sig` as a dependency.
    #[inline]
    pub fn get_arc<T: Send + Sync + 'static>(&self, sig: impl Into<SyncSignal<T>>) -> Arc<T> {
        self.try_get_arc(sig)
            .expect("crosswire: sync signal read failed inside computed")
    }

    /// Fallible zero-copy `Arc<T>` read.
    pub fn try_get_arc<T: Send + Sync + 'static>(
        &self,
        sig: impl Into<SyncSignal<T>>,
    ) -> Result<Arc<T>, CoreError> {
        let id = sig.into().id;
        let checked = RefCell::new(BTreeMap::new());
        let (val, ver) = self.scope.read_raw_with_frame(
            id,
            self.frame,
            self.frame.map_or(&checked, |f| f.checked),
        )?;
        if let Some(rec) = self.recorded {
            let mut deps = rec.borrow_mut();
            if !deps.iter().any(|(d, _)| *d == id) {
                deps.push((id, ver));
            }
        }
        val.downcast::<T>().map_err(|_| CoreError::TypeMismatch)
    }

    /// Zero-copy borrow read without requiring `T: Clone`.
    #[inline]
    pub fn with<T: Send + Sync + 'static, R>(
        &self,
        sig: impl Into<SyncSignal<T>>,
        f: impl FnOnce(&T) -> R,
    ) -> R {
        self.try_with(sig, f)
            .expect("crosswire: sync signal read failed inside computed")
    }

    /// Fallible zero-copy borrow read.
    #[inline]
    pub fn try_with<T: Send + Sync + 'static, R>(
        &self,
        sig: impl Into<SyncSignal<T>>,
        f: impl FnOnce(&T) -> R,
    ) -> Result<R, CoreError> {
        let arc = self.try_get_arc(sig)?;
        Ok(f(&arc))
    }

    /// Runs `f` without recording any dependencies for the enclosing computed.
    #[inline]
    pub fn untracked<R>(&self, f: impl FnOnce(&SyncEvalContext<'_>) -> R) -> R {
        let ucx = SyncEvalContext {
            scope: self.scope,
            frame: self.frame,
            recorded: None,
        };
        f(&ucx)
    }

    /// Returns a reference to the owning [`SyncScope`].
    #[inline]
    pub const fn scope(&self) -> &SyncScope {
        self.scope
    }
}

/// Thread-safe (`Clone + Send + Sync`) zero-global reactive scope.
///
/// Every user callback (compute functions, equality checks, updaters, and subscribers) executes
/// strictly outside the internal mutex so multi-threaded reads, re-entrant writes, and subscriber
/// updates can never deadlock.
#[derive(Clone)]
pub struct SyncScope {
    inner: Arc<Mutex<SyncScopeInner>>,
}

impl fmt::Debug for SyncScope {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let mut s = f.debug_struct("SyncScope");
        if let Ok(inner) = self.inner.try_lock() {
            s.field("nodes", &inner.nodes.len())
                .field("batch_depth", &inner.batch_depth)
                .finish_non_exhaustive()
        } else {
            s.field("state", &"<locked>").finish()
        }
    }
}

impl Default for SyncScope {
    fn default() -> Self {
        Self::new()
    }
}

fn default_sync_eq<T: PartialEq + Send + Sync + 'static>() -> SyncEqFn {
    Arc::new(
        |a: &dyn Any, b: &dyn Any| match (a.downcast_ref::<T>(), b.downcast_ref::<T>()) {
            (Some(x), Some(y)) => x == y,
            _ => false,
        },
    )
}

fn sync_values_equal(eq: &SyncEqFn, a: &SyncVal, b: &SyncVal) -> bool {
    if Arc::ptr_eq(a, b) {
        return true;
    }
    eq(&**a, &**b)
}

impl SyncScope {
    /// Creates a new thread-safe client-mode scope.
    pub fn new() -> Self {
        Self::with_mode(ScopeMode::Client)
    }

    /// Creates a new thread-safe SSR-mode scope.
    pub fn ssr() -> Self {
        Self::with_mode(ScopeMode::Ssr)
    }

    /// Creates a new thread-safe scope with the given [`ScopeMode`].
    pub fn with_mode(mode: ScopeMode) -> Self {
        Self {
            inner: Arc::new(Mutex::new(SyncScopeInner::new(mode))),
        }
    }

    #[inline]
    fn lock(&self) -> std::sync::MutexGuard<'_, SyncScopeInner> {
        self.inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Returns this scope's execution mode.
    #[inline]
    pub fn mode(&self) -> ScopeMode {
        self.lock().mode
    }

    /// Creates a thread-safe [`SyncAtom<T>`].
    pub fn atom<T: PartialEq + Send + Sync + 'static>(&self, initial: T) -> SyncAtom<T> {
        let mut inner = self.lock();
        let id = inner.alloc_node(SyncNode {
            flags: F_ATOM_INIT,
            version: 0,
            mark: 0,
            subs_head: None,
            subs_tail: None,
            kind: SyncNodeKind::Atom(SyncAtomData {
                val: Arc::new(initial),
                eq: default_sync_eq::<T>(),
            }),
        });
        SyncAtom::from_id(id)
    }

    /// Creates a thread-safe lazy derived [`SyncComputed<T>`].
    pub fn computed<T: PartialEq + Send + Sync + 'static>(
        &self,
        f: impl Fn(&SyncEvalContext<'_>) -> T + Send + Sync + 'static,
    ) -> SyncComputed<T> {
        let mut inner = self.lock();
        let id = inner.alloc_node(SyncNode {
            flags: F_COMP_INIT,
            version: 0,
            mark: 0,
            subs_head: None,
            subs_tail: None,
            kind: SyncNodeKind::Computed(SyncComputedData {
                val: None,
                eq: default_sync_eq::<T>(),
                compute_fn: Arc::new(move |cx, _prev| Arc::new(f(cx))),
                deps: None,
            }),
        });
        SyncComputed::from_id(id)
    }

    /// Reads and clones the current value of `sig`.
    #[inline]
    pub fn get<T: Clone + Send + Sync + 'static>(&self, sig: impl Into<SyncSignal<T>>) -> T {
        self.try_get(sig)
            .expect("crosswire: sync signal read failed")
    }

    /// Fallible read returning [`CoreError::Cycle`] or [`CoreError::Disposed`].
    #[inline]
    pub fn try_get<T: Clone + Send + Sync + 'static>(
        &self,
        sig: impl Into<SyncSignal<T>>,
    ) -> Result<T, CoreError> {
        let arc = self.try_get_arc(sig)?;
        Ok((*arc).clone())
    }

    /// Zero-copy shared `Arc<T>` read without requiring `T: Clone`.
    #[inline]
    pub fn get_arc<T: Send + Sync + 'static>(&self, sig: impl Into<SyncSignal<T>>) -> Arc<T> {
        self.try_get_arc(sig)
            .expect("crosswire: sync signal read failed")
    }

    /// Fallible zero-copy `Arc<T>` read.
    pub fn try_get_arc<T: Send + Sync + 'static>(
        &self,
        sig: impl Into<SyncSignal<T>>,
    ) -> Result<Arc<T>, CoreError> {
        let id = sig.into().id;
        let checked = RefCell::new(BTreeMap::new());
        let (val, _ver) = self.read_raw_with_frame(id, None, &checked)?;
        val.downcast::<T>().map_err(|_| CoreError::TypeMismatch)
    }

    /// Zero-copy borrow read executed strictly outside internal mutex locks.
    #[inline]
    pub fn with<T: Send + Sync + 'static, R>(
        &self,
        sig: impl Into<SyncSignal<T>>,
        f: impl FnOnce(&T) -> R,
    ) -> R {
        let arc = self.get_arc(sig);
        f(&arc)
    }

    fn read_raw_with_frame(
        &self,
        id: NodeId,
        frame: Option<&EvalFrame<'_>>,
        checked: &RefCell<BTreeMap<NodeId, u64>>,
    ) -> Result<(SyncVal, u64), CoreError> {
        {
            let inner = self.lock();
            let node = inner.node(id).ok_or(CoreError::Disposed)?;
            match &node.kind {
                SyncNodeKind::Atom(a) => return Ok((Arc::clone(&a.val), node.version)),
                SyncNodeKind::Computed(c) => {
                    if let Some(val) = &c.val
                        && ((node.flags & F_CHECK_MASK) == 0
                            || ((node.flags & (F_DIRTY | F_PENDING)) == 0
                                && checked.borrow().get(&id) == Some(&node.version)))
                    {
                        return Ok((Arc::clone(val), node.version));
                    }
                }
                SyncNodeKind::Effect(_) => return Err(CoreError::Disposed),
            }
        }

        self.pull(id, frame, checked)
    }

    /// Writes a new value to a [`SyncAtom<T>`].
    pub fn set<T: Send + Sync + 'static>(&self, atom: SyncAtom<T>, value: T) {
        let value: SyncVal = Arc::new(value);
        while self.modify_once(atom.id, |_| Arc::clone(&value)) == Ok(false) {}
    }

    /// Atomically updates an atom. The callback runs unlocked and may run again if
    /// another writer changes the atom before the result is committed.
    pub fn update<T: Send + Sync + 'static>(
        &self,
        atom: SyncAtom<T>,
        mut updater: impl FnMut(&T) -> T,
    ) {
        while !self
            .try_update_once(atom, &mut updater)
            .expect("crosswire: invalid sync atom")
        {}
    }

    /// Runs an updater once, outside the mutex. Returns `Ok(false)` if a competing
    /// write won and the proposed value was discarded.
    pub fn try_update_once<T: Send + Sync + 'static>(
        &self,
        atom: SyncAtom<T>,
        updater: impl FnOnce(&T) -> T,
    ) -> Result<bool, CoreError> {
        self.modify_once(atom.id, |prev| {
            Arc::new(updater(prev.downcast_ref::<T>().expect("typed atom")))
        })
    }

    fn modify_once(
        &self,
        id: NodeId,
        updater: impl FnOnce(&SyncVal) -> SyncVal,
    ) -> Result<bool, CoreError> {
        let (prev, version, eq) = {
            let inner = self.lock();
            let node = inner.node(id).ok_or(CoreError::Disposed)?;
            let SyncNodeKind::Atom(a) = &node.kind else {
                return Err(CoreError::Disposed);
            };
            (Arc::clone(&a.val), node.version, Arc::clone(&a.eq))
        };
        let next = updater(&prev);
        let equal = sync_values_equal(&eq, &prev, &next);
        let should_flush = {
            let mut inner = self.lock();
            let node = inner.node_mut(id).ok_or(CoreError::Disposed)?;
            if node.version != version {
                return Ok(false);
            }
            if equal {
                return Ok(true);
            }
            let SyncNodeKind::Atom(a) = &mut node.kind else {
                return Err(CoreError::Disposed);
            };
            a.val = next;
            node.version += 1;
            if let Some(head) = node.subs_head {
                inner.propagate(id, head);
            }
            inner.batch_depth == 0 && inner.qh.is_some()
        };
        if should_flush {
            self.flush_scope();
        }
        Ok(true)
    }

    /// Coalesces multiple writes into a single glitch-free flush upon return.
    pub fn batch<R>(&self, f: impl FnOnce() -> R) -> R {
        self.lock().batch_depth += 1;
        let _guard = DropGuard::new(self, |scope| {
            let should_flush = {
                let mut inner = scope.lock();
                inner.batch_depth -= 1;
                inner.batch_depth == 0 && inner.qh.is_some()
            };
            if should_flush {
                scope.flush_scope();
            }
        });
        f()
    }

    /// Subscribes to `sig`, returning an RAII [`SyncSubscription`].
    pub fn subscribe<T: Send + Sync + 'static>(
        &self,
        sig: impl Into<SyncSignal<T>>,
        listener: impl Fn(&T) + Send + Sync + 'static,
    ) -> SyncSubscription {
        let target = sig.into().id;
        if self.lock().batch_depth < 0 {
            return SyncSubscription::noop();
        }

        let init_flags = match self.lock().node(target) {
            Some(n) => n.flags,
            None => return SyncSubscription::noop(),
        };
        if (init_flags & F_CHECK_MASK) != 0 {
            let checked = RefCell::new(BTreeMap::new());
            if self.pull(target, None, &checked).is_err() {
                return SyncSubscription::noop();
            }
        }

        let erased: SyncEffectFn = Arc::new(move |val: &dyn Any| {
            if let Some(typed) = val.downcast_ref::<T>() {
                listener(typed);
            }
        });

        let (eff_id, link_idx) = {
            let mut inner = self.lock();
            let Some(tv) = inner.node(target).map(|n| n.version) else {
                return SyncSubscription::noop();
            };
            let eff_id = inner.alloc_node(SyncNode {
                flags: F_IS_EFFECT,
                version: 0,
                mark: 0,
                subs_head: None,
                subs_tail: None,
                kind: SyncNodeKind::Effect(SyncEffectData {
                    listener: None,
                    dep_link: None,
                    next_queued: None,
                }),
            });
            let link_idx = inner.alloc_link(SyncLink {
                dep: target,
                sub: eff_id,
                ver: tv,
                next_dep: None,
                prev_sub: None,
                next_sub: None,
            });
            if let Some(en) = inner.node_mut(eff_id)
                && let SyncNodeKind::Effect(ef) = &mut en.kind
            {
                ef.dep_link = Some(link_idx);
            }
            inner.link_sub(link_idx);
            (eff_id, link_idx)
        };

        // Install the cancellation guard before any post-link pull can unwind or fail.
        let subscription = self.subscription_guard(eff_id, link_idx);

        let post_flags = self.lock().node(target).map_or(0, |n| n.flags);
        if (post_flags & (F_DIRTY | F_PENDING)) != 0 {
            let checked = RefCell::new(BTreeMap::new());
            if self.pull(target, None, &checked).is_err() {
                return SyncSubscription::noop();
            }
        }

        {
            let mut inner = self.lock();
            let Some(version) = inner.node(target).map(|n| n.version) else {
                return SyncSubscription::noop();
            };
            let not_queued = inner
                .node(eff_id)
                .is_some_and(|n| (n.flags & F_QUEUED) == 0);
            if not_queued && inner.links[link_idx as usize].is_some() {
                inner.link_mut(link_idx).ver = version;
            }
            if let Some(en) = inner.node_mut(eff_id)
                && let SyncNodeKind::Effect(ef) = &mut en.kind
            {
                ef.listener = Some(erased);
            }
        }

        subscription
    }

    fn subscription_guard(&self, eff_id: NodeId, link_idx: u32) -> SyncSubscription {
        let weak_inner: Weak<Mutex<SyncScopeInner>> = Arc::downgrade(&self.inner);
        SyncSubscription::new(Box::new(move || {
            let Some(inner_arc) = weak_inner.upgrade() else {
                return;
            };
            let mut inner = inner_arc
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let should_dispose = inner
                .node(eff_id)
                .is_some_and(|n| (n.flags & F_DISPOSED) == 0);
            if should_dispose {
                if let Some(en) = inner.node_mut(eff_id) {
                    en.flags |= F_DISPOSED;
                }
                inner.unlink_sub(link_idx);
                inner.free_link(link_idx);
                let is_queued = inner
                    .node(eff_id)
                    .is_some_and(|n| (n.flags & F_QUEUED) != 0);
                if !is_queued {
                    let slot = &mut inner.nodes[eff_id.index as usize];
                    let retired = slot.node.take();
                    slot.generation = slot.generation.wrapping_add(1).max(1);
                    inner.free_nodes.push(eff_id.index);
                    drop(inner);
                    drop(retired);
                }
            }
        }))
    }

    #[cfg(test)]
    pub(crate) fn live_node_count(&self) -> usize {
        self.lock()
            .nodes
            .iter()
            .filter(|slot| slot.node.is_some())
            .count()
    }

    #[cfg(test)]
    pub(crate) fn sub_link_count(&self, id: NodeId) -> usize {
        let inner = self.lock();
        let mut count = 0usize;
        let mut cur = inner.node(id).and_then(|n| n.subs_head);
        while let Some(l_idx) = cur {
            count += 1;
            cur = inner.link(l_idx).next_sub;
        }
        count
    }

    fn update_computed(
        &self,
        id: NodeId,
        parent_frame: Option<&EvalFrame<'_>>,
        checked: &RefCell<BTreeMap<NodeId, u64>>,
    ) -> Result<(SyncVal, u64), CoreError> {
        if let Some(pf) = parent_frame
            && pf.contains(id)
        {
            return Err(CoreError::Cycle);
        }

        loop {
            let (pf_flags, start_ver, compute_fn, prev_val, eq) = {
                let inner = self.lock();
                let node = inner.node(id).ok_or(CoreError::Disposed)?;
                match &node.kind {
                    SyncNodeKind::Computed(c) => (
                        node.flags,
                        node.version,
                        Arc::clone(&c.compute_fn),
                        c.val.clone(),
                        Arc::clone(&c.eq),
                    ),
                    _ => return Err(CoreError::Disposed),
                }
            };

            let this_frame = EvalFrame {
                node: id,
                parent: parent_frame,
                checked,
            };
            let recorded = RefCell::new(Vec::new());
            let cx = SyncEvalContext {
                scope: self,
                frame: Some(&this_frame),
                recorded: Some(&recorded),
            };

            // Mark dirty + error if compute_fn or PartialEq unwinds so downstream subscribers
            // re-propagate and recover on the next upstream write.
            let error_guard = DropGuard::new(id, |id| {
                if let Some(n) = self.lock().node_mut(id) {
                    n.flags |= F_DIRTY | F_ERROR;
                }
            });

            // Run compute closure strictly with ZERO mutex lock held
            let prev_any: Option<&dyn Any> = prev_val.as_deref().map(|v| -> &dyn Any { v });
            let next_val = compute_fn(&cx, prev_any);
            let deps = recorded.into_inner();

            let changed = (pf_flags & F_HAS_VALUE) == 0
                || match &prev_val {
                    Some(pv) => !sync_values_equal(&eq, pv, &next_val),
                    None => true,
                };
            let _ = DropGuard::dismiss(error_guard);

            let mut inner = self.lock();
            // Optimistic concurrency check: retry if another thread already updated this node
            // OR if any recorded dependency mutated or became dirty/pending while `compute_fn`
            // executed outside the mutex.
            let current_ver = inner.node(id).ok_or(CoreError::Disposed)?.version;
            let stale = current_ver != start_ver
                || deps.iter().any(|&(dep, ver)| {
                    inner.node(dep).is_none_or(|dn| {
                        dn.version != ver || (dn.flags & (F_DIRTY | F_PENDING)) != 0
                    })
                });
            if stale {
                continue;
            }

            inner.replace_computed_deps(id, &deps);

            // Promoting a previously-unwatched dynamic dependency via `link_sub` can discover
            // that its upstream already changed and mark that dependency dirty/pending.
            let invalidated_on_link = deps.iter().any(|&(dep, ver)| {
                inner
                    .node(dep)
                    .is_none_or(|dn| dn.version != ver || (dn.flags & (F_DIRTY | F_PENDING)) != 0)
            });
            if invalidated_on_link {
                if let Some(n) = inner.node_mut(id) {
                    n.flags |= F_PENDING;
                }
                continue;
            }

            let (result_val, result_ver, subs_head) = match inner.node_mut(id) {
                Some(n) => {
                    n.flags &= !(F_DIRTY | F_PENDING | F_ERROR);
                    if changed {
                        n.flags |= F_HAS_VALUE;
                        n.version += 1;
                        if let SyncNodeKind::Computed(c) = &mut n.kind {
                            c.val = Some(Arc::clone(&next_val));
                        }
                        (next_val, n.version, n.subs_head)
                    } else {
                        let kept = match &n.kind {
                            SyncNodeKind::Computed(c) => c.val.clone().unwrap_or(next_val),
                            _ => next_val,
                        };
                        (kept, n.version, None)
                    }
                }
                None => return Err(CoreError::Disposed),
            };

            if changed {
                let mut cur = subs_head;
                while let Some(l_idx) = cur {
                    let (sub_id, nx) = {
                        let l = inner.link(l_idx);
                        (l.sub, l.next_sub)
                    };
                    if let Some(sn) = inner.node_mut(sub_id)
                        && (sn.flags & F_IS_COMPUTED) != 0
                        && (sn.flags & F_DIRTY) == 0
                    {
                        let was_clean = (sn.flags & F_PENDING) == 0;
                        sn.flags = (sn.flags & !F_PENDING) | F_DIRTY;
                        if was_clean && let Some(ch) = sn.subs_head {
                            inner.propagate(sub_id, ch);
                        }
                    }
                    cur = nx;
                }
            }
            checked.borrow_mut().insert(id, result_ver);
            return Ok((result_val, result_ver));
        }
    }

    fn pull(
        &self,
        root: NodeId,
        frame: Option<&EvalFrame<'_>>,
        checked: &RefCell<BTreeMap<NodeId, u64>>,
    ) -> Result<(SyncVal, u64), CoreError> {
        loop {
            let (is_dirty, deps_snapshot) = {
                let inner = self.lock();
                let node = inner.node(root).ok_or(CoreError::Disposed)?;
                match &node.kind {
                    SyncNodeKind::Atom(a) => return Ok((Arc::clone(&a.val), node.version)),
                    SyncNodeKind::Computed(c) => {
                        if let Some(val) = &c.val
                            && ((node.flags & F_CHECK_MASK) == 0
                                || ((node.flags & (F_DIRTY | F_PENDING)) == 0
                                    && checked.borrow().get(&root) == Some(&node.version)))
                        {
                            return Ok((Arc::clone(val), node.version));
                        }
                        if (node.flags & F_DIRTY) != 0 {
                            (true, Vec::new())
                        } else {
                            let mut out = Vec::new();
                            let mut cur = c.deps;
                            while let Some(l_idx) = cur {
                                let l = inner.link(l_idx);
                                out.push((l.dep, l.ver));
                                cur = l.next_dep;
                            }
                            (false, out)
                        }
                    }
                    SyncNodeKind::Effect(_) => return Err(CoreError::Disposed),
                }
            };

            if is_dirty {
                return self.update_computed(root, frame, checked);
            }

            let mut any_changed = false;
            for (dep, lv) in deps_snapshot {
                let (dep_ver, dep_flags, is_computed) = {
                    let inner = self.lock();
                    if let Some(dn) = inner.node(dep) {
                        (dn.version, dn.flags, (dn.flags & F_IS_COMPUTED) != 0)
                    } else {
                        any_changed = true;
                        break;
                    }
                };
                if dep_ver != lv {
                    any_changed = true;
                    break;
                }
                if is_computed
                    && (dep_flags & F_CHECK_MASK) != 0
                    && !((dep_flags & (F_DIRTY | F_PENDING)) == 0
                        && checked.borrow().get(&dep) == Some(&dep_ver))
                {
                    let (_, new_ver) = self.pull(dep, frame, checked)?;
                    if new_ver != lv {
                        any_changed = true;
                        break;
                    }
                }
            }

            if any_changed {
                return self.update_computed(root, frame, checked);
            }

            // Re-validate atomically under the mutex before clearing `F_PENDING` so we never
            // erase a concurrent writer's dirty/pending invalidation.
            {
                let mut inner = self.lock();
                let (root_flags, cur_deps_head, cur_val, cur_ver) = {
                    let node = inner.node(root).ok_or(CoreError::Disposed)?;
                    match &node.kind {
                        SyncNodeKind::Computed(c) => {
                            (node.flags, c.deps, c.val.clone(), node.version)
                        }
                        _ => return Err(CoreError::Disposed),
                    }
                };

                if (root_flags & F_DIRTY) != 0 {
                    continue;
                }

                let mut all_valid = cur_val.is_some();
                if all_valid {
                    let mut cur = cur_deps_head;
                    while let Some(l_idx) = cur {
                        let l = inner.link(l_idx);
                        let Some(dn) = inner.node(l.dep) else {
                            all_valid = false;
                            break;
                        };
                        if dn.version != l.ver || (dn.flags & (F_DIRTY | F_PENDING)) != 0 {
                            all_valid = false;
                            break;
                        }
                        cur = l.next_dep;
                    }
                }

                if all_valid {
                    if let Some(n) = inner.node_mut(root) {
                        n.flags &= !F_PENDING;
                    }
                    if let Some(val) = cur_val {
                        checked.borrow_mut().insert(root, cur_ver);
                        return Ok((val, cur_ver));
                    }
                }
            }
        }
    }

    fn drain_once(&self) {
        loop {
            enum Work {
                Done,
                Skip,
                Run(NodeId, u32, NodeId),
            }

            let work = {
                let mut inner = self.lock();
                let Some(eff_id) = inner.qh else {
                    return;
                };
                let next_idx = inner.node_mut(eff_id).and_then(|n| match &mut n.kind {
                    SyncNodeKind::Effect(ef) => ef.next_queued.take(),
                    _ => None,
                });
                let next_id = next_idx.and_then(|idx| {
                    let slot = inner.nodes.get(idx as usize)?;
                    Some(NodeId {
                        scope_id: inner.scope_id,
                        index: idx,
                        generation: slot.generation,
                    })
                });
                inner.qh = next_id;
                if next_id.is_none() {
                    inner.qt = None;
                }

                let (disposed, link_idx) = match inner.node_mut(eff_id) {
                    Some(n) => {
                        n.flags &= !F_QUEUED;
                        let disp = (n.flags & F_DISPOSED) != 0;
                        let li = match &n.kind {
                            SyncNodeKind::Effect(ef) => ef.dep_link,
                            _ => None,
                        };
                        (disp, li)
                    }
                    None => (true, None),
                };

                if disposed {
                    if let Some(slot) = inner.nodes.get_mut(eff_id.index as usize)
                        && slot.generation == eff_id.generation
                        && slot.node.is_some()
                    {
                        let retired = slot.node.take();
                        slot.generation = slot.generation.wrapping_add(1).max(1);
                        inner.free_nodes.push(eff_id.index);
                        drop(inner);
                        drop(retired);
                    }
                    Work::Skip
                } else if let Some(li) = link_idx {
                    if inner.links[li as usize].is_some() {
                        let target = inner.link(li).dep;
                        Work::Run(eff_id, li, target)
                    } else {
                        Work::Skip
                    }
                } else {
                    Work::Done
                }
            };

            match work {
                Work::Done => return,
                Work::Skip => {}
                Work::Run(eff_id, link_idx, target) => {
                    let invoke = loop {
                        let needs_pull = self
                            .lock()
                            .node(target)
                            .is_some_and(|n| (n.flags & (F_DIRTY | F_PENDING)) != 0);
                        if needs_pull {
                            let checked = RefCell::new(BTreeMap::new());
                            if self.pull(target, None, &checked).is_err() {
                                break None;
                            }
                        }

                        let mut inner = self.lock();
                        let disposed = inner
                            .node(eff_id)
                            .is_none_or(|n| (n.flags & F_DISPOSED) != 0);
                        if disposed || inner.links[link_idx as usize].is_none() {
                            break None;
                        }

                        let still_dirty = inner
                            .node(target)
                            .is_some_and(|n| (n.flags & (F_DIRTY | F_PENDING)) != 0);
                        if still_dirty {
                            drop(inner);
                            continue;
                        }

                        let lv = inner.link(link_idx).ver;
                        let target_info = inner.node(target).and_then(|tn| {
                            if tn.version == lv {
                                return None;
                            }
                            let val = match &tn.kind {
                                SyncNodeKind::Atom(a) => Arc::clone(&a.val),
                                SyncNodeKind::Computed(c) => c.val.clone()?,
                                SyncNodeKind::Effect(_) => return None,
                            };
                            Some((tn.version, val))
                        });
                        if let Some((tv, val)) = target_info {
                            let listener = match &inner.node(eff_id).expect("alive").kind {
                                SyncNodeKind::Effect(ef) => ef.listener.as_ref().map(Arc::clone),
                                _ => return,
                            };
                            if let Some(listener) = listener {
                                inner.link_mut(link_idx).ver = tv;
                                break Some((listener, val));
                            }
                        }
                        break None;
                    };
                    if let Some((listener, val)) = invoke {
                        listener(&*val);
                    }
                }
            }
        }
    }

    fn flush_scope(&self) {
        self.lock().batch_depth += 1;
        let guard = DropGuard::new(self, |scope| {
            scope.lock().batch_depth -= 1;
        });
        let mut first_panic: Option<Box<dyn Any + Send>> = None;
        loop {
            let res = std::panic::catch_unwind(core::panic::AssertUnwindSafe(|| self.drain_once()));
            if let Err(payload) = res
                && first_panic.is_none()
            {
                first_panic = Some(payload);
            }
            // Atomically observe an empty queue and release `batch_depth` under the same lock
            // acquisition so concurrent `set()` calls can never strand queued effects.
            let mut inner = self.lock();
            if inner.qh.is_none() {
                inner.batch_depth -= 1;
                drop(inner);
                let _ = DropGuard::dismiss(guard);
                break;
            }
        }
        if let Some(payload) = first_panic {
            std::panic::resume_unwind(payload);
        }
    }
}
