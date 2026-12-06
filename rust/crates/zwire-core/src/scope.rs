use alloc::boxed::Box;
use alloc::collections::{BTreeMap, VecDeque};
use alloc::rc::{Rc, Weak};
use alloc::string::String;
use alloc::vec::Vec;
use core::any::Any;
use core::cell::RefCell;
use core::mem::DropGuard;

use crate::flags::{
    F_ATOM_EXT, F_ATOM_INIT, F_CHECK_MASK, F_COMP_INIT, F_DIRTY, F_DISPOSED, F_ERROR, F_EXTERNAL,
    F_HAS_HOOKS, F_HAS_VALUE, F_IS_ATOM, F_IS_COMPUTED, F_IS_EFFECT, F_PENDING, F_QUEUED,
    F_RECURSED_CHECK, F_UNWATCHED, F_USER_EFFECT, F_WATCHING,
};
use crate::internal::{
    AnyVal, AtomExt, DraftInterceptor, LayerIntentRecord, ScopeInstrumentation, WriteCaptureFn,
};
use crate::types::{
    Atom, AtomOptions, CleanupFn, Computed, ComputedOptions, CoreError, ErrorSource, HookGuard,
    NodeId, ScopeMode, Signal, Subscription, TypedEqFn, UnwatchedCallback, WatchedCallback,
};

#[derive(Clone)]
enum EqFn {
    Static(fn(&dyn Any, &dyn Any) -> bool),
    Custom(Rc<dyn Fn(&dyn Any, &dyn Any) -> bool>),
}
type ErasedComputeFn = Rc<dyn Fn(&EvalContext<'_>, Option<&dyn Any>) -> AnyVal>;
type ErasedEffectFn = Rc<dyn Fn(&dyn Any)>;
type ExternalPollFn = Rc<dyn Fn(&Scope)>;

struct Link {
    dep: NodeId,
    sub: NodeId,
    ver: u64,
    prev_dep: Option<u32>,
    next_dep: Option<u32>,
    prev_sub: Option<u32>,
    next_sub: Option<u32>,
}

struct HookEntry {
    watched: Vec<(u64, WatchedCallback)>,
    unwatched: Vec<(u64, UnwatchedCallback)>,
    cleanups: Vec<CleanupFn>,
}

// During failed startup the subscription guard is already unwinding. Finish all
// registered cleanups without replacing the startup panic with a second panic.
fn run_unwatch_callback(callback: impl FnOnce()) {
    #[cfg(feature = "std")]
    if std::thread::panicking() {
        drop(std::panic::catch_unwind(core::panic::AssertUnwindSafe(
            callback,
        )));
        return;
    }
    callback();
}

struct AtomData {
    val: AnyVal,
    eq: EqFn,
    ext: Option<AtomExt>,
    external_poll: Option<ExternalPollFn>,
}

struct ComputedData {
    val: Option<AnyVal>,
    eq: EqFn,
    compute_fn: ErasedComputeFn,
    deps: Option<u32>,
    cursor: Option<u32>,
    cycle: u64,
    root_dep: Option<NodeId>,
    root_ver: u64,
    root_epoch: u64,
}

struct EffectData {
    listener: Option<ErasedEffectFn>,
    dep_link: Option<u32>,
    next_queued: Option<u32>,
}

enum NodeKind {
    Atom(AtomData),
    Computed(ComputedData),
    Effect(EffectData),
}

struct Node {
    flags: u16,
    version: u64,
    mark: u64,
    subs_head: Option<u32>,
    subs_tail: Option<u32>,
    kind: NodeKind,
}

struct NodeSlot {
    generation: u32,
    node: Option<Node>,
}

struct InstEntry {
    token: u64,
    hooks: ScopeInstrumentation,
}

pub(crate) struct ScopeInner {
    scope_id: usize,
    mode: ScopeMode,
    batch_depth: i32,
    cycle: u64,
    next_token: u64,
    active_sub: Option<NodeId>,
    computed_disposals: u64,
    drain_phase: u8, // 0 = pull, 1 = flush_hook, 2 = effect
    hydrating: bool,
    nodes: Vec<NodeSlot>,
    free_nodes: Vec<u32>,
    links: Vec<Option<Link>>,
    free_links: Vec<u32>,
    stk: Vec<u32>,
    qh: Option<NodeId>,
    qt: Option<NodeId>,
    hooks: BTreeMap<NodeId, HookEntry>,
    draft: Option<Rc<dyn DraftInterceptor>>,
    flush_hooks: VecDeque<(u64, Rc<dyn Fn()>)>,
    keyed: BTreeMap<String, NodeId>,
    keyed_rev: BTreeMap<NodeId, String>,
    hydrated: BTreeMap<String, AnyVal>,
    write_captures: Vec<(u64, WriteCaptureFn)>,
    inst_entries: Vec<InstEntry>,
    extensions: Option<BTreeMap<core::any::TypeId, AnyVal>>,
}

impl ScopeInner {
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
            next_token: 0,
            active_sub: None,
            computed_disposals: 0,
            drain_phase: 2,
            hydrating: false,
            nodes: Vec::new(),
            free_nodes: Vec::new(),
            links: Vec::new(),
            free_links: Vec::new(),
            stk: Vec::new(),
            qh: None,
            qt: None,
            hooks: BTreeMap::new(),
            draft: None,
            flush_hooks: VecDeque::new(),
            keyed: BTreeMap::new(),
            keyed_rev: BTreeMap::new(),
            hydrated: BTreeMap::new(),
            write_captures: Vec::new(),
            inst_entries: Vec::new(),
            extensions: None,
        }
    }

    #[inline]
    const fn alloc_token(&mut self) -> u64 {
        self.next_token += 1;
        self.next_token
    }

    #[inline]
    fn node(&self, id: NodeId) -> Option<&Node> {
        let slot = self.nodes.get(id.index as usize)?;
        if id.scope_id == self.scope_id && slot.generation == id.generation {
            slot.node.as_ref()
        } else {
            None
        }
    }

    #[inline]
    fn node_mut(&mut self, id: NodeId) -> Option<&mut Node> {
        let slot = self.nodes.get_mut(id.index as usize)?;
        if id.scope_id == self.scope_id && slot.generation == id.generation {
            slot.node.as_mut()
        } else {
            None
        }
    }

    fn alloc_node(&mut self, node: Node) -> NodeId {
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
            self.nodes.push(NodeSlot {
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

    fn alloc_link(&mut self, link: Link) -> u32 {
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
    fn link(&self, idx: u32) -> &Link {
        self.links[idx as usize]
            .as_ref()
            .expect("live link missing")
    }

    #[inline]
    fn link_mut(&mut self, idx: u32) -> &mut Link {
        self.links[idx as usize]
            .as_mut()
            .expect("live link missing")
    }

    fn add_hook_entry(
        &mut self,
        dep: NodeId,
        token: u64,
        watched: Option<WatchedCallback>,
        unwatched: Option<UnwatchedCallback>,
    ) {
        if self.node(dep).is_none() {
            return;
        }
        let entry = self.hooks.entry(dep).or_insert_with(|| HookEntry {
            watched: Vec::new(),
            unwatched: Vec::new(),
            cleanups: Vec::new(),
        });
        if let Some(w) = watched {
            entry.watched.push((token, w));
        }
        if let Some(u) = unwatched {
            entry.unwatched.push((token, u));
        }
        if let Some(n) = self.node_mut(dep) {
            n.flags |= F_HAS_HOOKS;
        }
    }

    fn link_sub_collect(&mut self, link_idx: u32, pending_hooks: &mut Vec<(NodeId, bool)>) {
        let dep = self.link(link_idx).dep;
        let Some(dep_node) = self.node(dep) else {
            return;
        };
        let had_subs = dep_node.subs_head.is_some();
        let df = dep_node.flags;

        if !had_subs && (df & F_WATCHING) == 0 {
            if let Some(dn) = self.node_mut(dep) {
                dn.flags = (df & !F_UNWATCHED) | F_WATCHING;
            }
            if (df & F_HAS_HOOKS) != 0 {
                pending_hooks.push((dep, true));
            }
            if (df & F_UNWATCHED) != 0 {
                // Lazily promote forward-only computed dependency links to bidirectional watched links
                let mut cur_link = match &self.node(dep).expect("dep alive").kind {
                    NodeKind::Computed(c) => c.deps,
                    _ => None,
                };
                while let Some(l_idx) = cur_link {
                    let (ldep, lver, next) = {
                        let l = self.link(l_idx);
                        (l.dep, l.ver, l.next_dep)
                    };
                    self.link_sub_collect(l_idx, pending_hooks);
                    if let Some(ldep_node) = self.node(ldep) {
                        let lv_diff = ldep_node.version != lver;
                        let lf = ldep_node.flags;
                        if let Some(comp_node) = self.node_mut(dep) {
                            if lv_diff {
                                comp_node.flags |= F_DIRTY;
                            } else if (lf & (F_DIRTY | F_PENDING)) != 0 {
                                comp_node.flags |= F_PENDING;
                            }
                        }
                    }
                    cur_link = next;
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

    fn unlink_sub_collect(&mut self, link_idx: u32, pending_hooks: &mut Vec<(NodeId, bool)>) {
        let (dep, prev, next) = {
            let l = self.link_mut(link_idx);
            let prev = l.prev_sub.take();
            let next = l.next_sub.take();
            (l.dep, prev, next)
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
                    if let NodeKind::Computed(c) = &mut dn.kind {
                        c.root_dep = None;
                        c.root_ver = 0;
                    }
                }
                let mut cur_link = match &self.node(dep).expect("dep alive").kind {
                    NodeKind::Computed(c) => c.deps,
                    _ => None,
                };
                while let Some(l_idx) = cur_link {
                    let next_l = self.link(l_idx).next_dep;
                    self.unlink_sub_collect(l_idx, pending_hooks);
                    cur_link = next_l;
                }
            } else if let Some(dn) = self.node_mut(dep) {
                dn.flags = df & !F_WATCHING;
            }
            if (df & F_HAS_HOOKS) != 0 {
                pending_hooks.push((dep, false));
            }
        }
    }

    fn all_deps_match_root(&self, comp_id: NodeId, root: NodeId) -> bool {
        let Some(root_ver) = self.node(root).map(|rn| rn.version) else {
            return false;
        };
        let mut cur = match self.node(comp_id).map(|n| &n.kind) {
            Some(NodeKind::Computed(c)) => c.deps,
            _ => return false,
        };
        while let Some(l_idx) = cur {
            let l = self.link(l_idx);
            let Some(dn) = self.node(l.dep) else {
                return false;
            };
            let df = dn.flags;
            if (df & F_EXTERNAL) != 0 {
                return false;
            }
            if (df & F_IS_ATOM) != 0 {
                if l.dep != root {
                    return false;
                }
            } else if let NodeKind::Computed(cd) = &dn.kind {
                if (df & F_UNWATCHED) == 0
                    || cd.root_dep != Some(root)
                    || cd.root_ver != root_ver
                    || cd.root_epoch != self.computed_disposals
                {
                    return false;
                }
            } else {
                return false;
            }
            cur = l.next_dep;
        }
        true
    }

    fn sync_rollback_effects(&mut self, atom_id: NodeId, prev_eff_ver: u64) {
        let Some((ver, mut cur)) = self.node(atom_id).map(|n| (n.version, n.subs_head)) else {
            return;
        };
        while let Some(l_idx) = cur {
            let (sub_id, lv, nx) = {
                let l = self.link(l_idx);
                (l.sub, l.ver, l.next_sub)
            };
            if lv == prev_eff_ver
                && self
                    .node(sub_id)
                    .is_some_and(|sn| (sn.flags & F_IS_EFFECT) != 0)
            {
                self.link_mut(l_idx).ver = ver;
            }
            cur = nx;
        }
    }

    fn merge_root(&mut self, dep: NodeId, sub: NodeId) {
        let Some(dep_node) = self.node(dep) else {
            return;
        };
        let df = dep_node.flags;
        let is_atom = (df & F_IS_ATOM) != 0;
        let (dr, dv) = if is_atom {
            let root = if (df & F_EXTERNAL) != 0 { sub } else { dep };
            (root, dep_node.version)
        } else if let NodeKind::Computed(cd) = &dep_node.kind {
            (cd.root_dep.unwrap_or(sub), cd.root_ver)
        } else {
            (sub, 0)
        };

        let epoch = self.computed_disposals;
        if let Some(sub_node) = self.node_mut(sub) {
            sub_node.flags |= df & F_EXTERNAL;
            if let NodeKind::Computed(sc) = &mut sub_node.kind {
                sc.root_epoch = epoch;
                if sc.root_dep == Some(sub) {
                    return;
                }
                match sc.root_dep {
                    None => {
                        sc.root_dep = Some(dr);
                        sc.root_ver = dv;
                    }
                    Some(cr) if cr != dr || sc.root_ver != dv => {
                        sc.root_dep = Some(sub);
                    }
                    Some(_) => {}
                }
            }
        }
    }

    fn link_dep_collect(
        &mut self,
        dep: NodeId,
        sub: NodeId,
        pending_hooks: &mut Vec<(NodeId, bool)>,
    ) {
        let (prev_idx, cyc, deps_head, sub_flags) = match self.node(sub) {
            Some(sn) => match &sn.kind {
                NodeKind::Computed(c) => (c.cursor, c.cycle, c.deps, sn.flags),
                _ => return,
            },
            None => return,
        };

        if let Some(p_idx) = prev_idx
            && self.link(p_idx).dep == dep
        {
            return;
        }

        let next_idx = match prev_idx {
            Some(p_idx) => self.link(p_idx).next_dep,
            None => deps_head,
        };

        let Some((dep_ver, dep_flags, dep_mark)) =
            self.node(dep).map(|n| (n.version, n.flags, n.mark))
        else {
            return;
        };

        if let Some(n_idx) = next_idx
            && self.link(n_idx).dep == dep
        {
            self.link_mut(n_idx).ver = dep_ver;
            if let Some(dn) = self.node_mut(dep) {
                dn.mark = cyc;
            }
            if let Some(sn) = self.node_mut(sub)
                && let NodeKind::Computed(c) = &mut sn.kind
            {
                c.cursor = Some(n_idx);
            }
            if (sub_flags & F_UNWATCHED) != 0 {
                self.merge_root(dep, sub);
            } else if (dep_flags & F_EXTERNAL) != 0
                && let Some(sn) = self.node_mut(sub)
            {
                sn.flags |= F_EXTERNAL;
            }
            return;
        }

        // Cycle-stamp deduplication with predecessor fallback for nested C1 -> a -> C2(a) -> a
        if dep_mark >= cyc {
            if dep_mark == cyc {
                return;
            }
            let mut scan = prev_idx;
            while let Some(s_idx) = scan {
                let l = self.link(s_idx);
                if l.dep == dep {
                    if let Some(dn) = self.node_mut(dep) {
                        dn.mark = cyc;
                    }
                    return;
                }
                scan = l.prev_dep;
            }
        }

        if let Some(dn) = self.node_mut(dep) {
            dn.mark = cyc;
        }
        let new_idx = self.alloc_link(Link {
            dep,
            sub,
            ver: dep_ver,
            prev_dep: prev_idx,
            next_dep: next_idx,
            prev_sub: None,
            next_sub: None,
        });

        if let Some(p_idx) = prev_idx {
            self.link_mut(p_idx).next_dep = Some(new_idx);
        } else if let Some(sn) = self.node_mut(sub)
            && let NodeKind::Computed(c) = &mut sn.kind
        {
            c.deps = Some(new_idx);
        }
        if let Some(n_idx) = next_idx {
            self.link_mut(n_idx).prev_dep = Some(new_idx);
        }
        if let Some(sn) = self.node_mut(sub)
            && let NodeKind::Computed(c) = &mut sn.kind
        {
            c.cursor = Some(new_idx);
        }

        if (sub_flags & F_UNWATCHED) != 0 {
            self.merge_root(dep, sub);
        } else {
            if (dep_flags & F_EXTERNAL) != 0
                && let Some(sn) = self.node_mut(sub)
            {
                sn.flags |= F_EXTERNAL;
            }
            self.link_sub_collect(new_idx, pending_hooks);
        }
    }

    fn propagate(&mut self, source: NodeId, first_edge: u32) {
        let base = self.stk.len();
        let mut e_idx = first_edge;
        let mut err_stamp = 0u64;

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
                                && let NodeKind::Effect(ef) = &mut qn.kind
                            {
                                ef.next_queued = Some(sub.index);
                            }
                        } else {
                            self.qh = Some(sub);
                        }
                        self.qt = Some(sub);
                    }
                } else {
                    if (f & F_ERROR) != 0 && err_stamp == 0 {
                        self.cycle += 1;
                        err_stamp = self.cycle;
                    }
                    let flag = if e_dep == source { F_DIRTY } else { F_PENDING };
                    let force_visit = err_stamp != 0 && sub_mark != err_stamp;
                    let clean = (f & (F_DIRTY | F_PENDING)) == 0 || force_visit;
                    let update_flags = clean || flag < (f & F_PENDING);
                    if (update_flags || err_stamp != 0)
                        && let Some(sn) = self.node_mut(sub)
                    {
                        if err_stamp != 0 {
                            sn.mark = err_stamp;
                        }
                        if update_flags {
                            let next_flag = if (f & F_DIRTY) != 0 { F_DIRTY } else { flag };
                            sn.flags = (f & !(F_PENDING | F_ERROR)) | next_flag;
                        }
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

    fn emit_atom_inner(&mut self, id: NodeId, val: AnyVal) -> bool {
        let subs_head = match self.node_mut(id) {
            Some(n) => {
                if let NodeKind::Atom(a) = &mut n.kind {
                    a.val = val;
                    n.version += 1;
                    n.subs_head
                } else {
                    return false;
                }
            }
            None => return false,
        };
        if let Some(head) = subs_head {
            self.propagate(id, head);
        }
        self.batch_depth == 0 && self.qh.is_some()
    }
}

impl Drop for ScopeInner {
    fn drop(&mut self) {
        let hooks = core::mem::take(&mut self.hooks);
        for (_, entry) in hooks {
            for cleanup in entry.cleanups {
                run_unwatch_callback(cleanup);
            }
        }
    }
}

/// Evaluation context passed into [`Scope::computed`] closures for explicit, zero-global
/// dependency tracking.
pub struct EvalContext<'a> {
    scope: &'a Scope,
    tracking: bool,
}

impl core::fmt::Debug for EvalContext<'_> {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        f.debug_struct("EvalContext")
            .field("tracking", &self.tracking)
            .finish_non_exhaustive()
    }
}

impl EvalContext<'_> {
    /// Reads and clones the current value of `sig`, tracking it as a dependency.
    #[inline]
    pub fn get<T: Clone + 'static>(&self, sig: impl Into<Signal<T>>) -> T {
        self.try_get(sig)
            .expect("zwire: signal read failed inside computed")
    }

    /// Fallible version of [`Self::get`], returning [`CoreError::Cycle`] on circular dependencies.
    #[inline]
    pub fn try_get<T: Clone + 'static>(&self, sig: impl Into<Signal<T>>) -> Result<T, CoreError> {
        let rc = self.try_get_rc(sig)?;
        Ok((*rc).clone())
    }

    /// Reads the current value as a zero-copy `Rc<T>`, tracking it as a dependency.
    #[inline]
    pub fn get_rc<T: 'static>(&self, sig: impl Into<Signal<T>>) -> Rc<T> {
        self.try_get_rc(sig)
            .expect("zwire: signal read failed inside computed")
    }

    /// Fallible zero-copy `Rc<T>` read.
    #[inline]
    pub fn try_get_rc<T: 'static>(&self, sig: impl Into<Signal<T>>) -> Result<Rc<T>, CoreError> {
        if self.tracking {
            self.scope.try_get_rc(sig)
        } else {
            self.scope.untracked(|| self.scope.try_get_rc(sig))
        }
    }

    /// Zero-copy borrow read without requiring `T: Clone`, tracking `sig` as a dependency.
    #[inline]
    pub fn with<T: 'static, R>(&self, sig: impl Into<Signal<T>>, f: impl FnOnce(&T) -> R) -> R {
        self.try_with(sig, f)
            .expect("zwire: signal read failed inside computed")
    }

    /// Fallible zero-copy borrow read.
    #[inline]
    pub fn try_with<T: 'static, R>(
        &self,
        sig: impl Into<Signal<T>>,
        f: impl FnOnce(&T) -> R,
    ) -> Result<R, CoreError> {
        let rc = self.try_get_rc(sig)?;
        Ok(f(&rc))
    }

    /// Runs `f` without recording any reactive dependencies.
    #[inline]
    pub fn untracked<R>(&self, f: impl FnOnce(&EvalContext<'_>) -> R) -> R {
        self.scope.untracked(|| {
            let ucx = EvalContext {
                scope: self.scope,
                tracking: false,
            };
            f(&ucx)
        })
    }

    /// Returns a reference to the owning [`Scope`].
    #[inline]
    pub const fn scope(&self) -> &Scope {
        self.scope
    }
}

/// Zero-global single-threaded reactive scope backed by a generational node/link arena.
///
/// Cheaply `Clone` (handle-backed via `Rc<RefCell<...>>`). All user callbacks execute strictly
/// outside internal borrows so re-entrant reads, writes, and subscriptions never panic.
#[derive(Clone)]
pub struct Scope {
    inner: Rc<RefCell<ScopeInner>>,
}

impl core::fmt::Debug for Scope {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        let mut s = f.debug_struct("Scope");
        if let Ok(inner) = self.inner.try_borrow() {
            s.field("mode", &inner.mode)
                .field("nodes", &inner.nodes.len())
                .field("batch_depth", &inner.batch_depth)
                .finish_non_exhaustive()
        } else {
            s.field("state", &"<borrowed>").finish()
        }
    }
}

/// Non-owning weak handle to a [`Scope`], preventing `Rc` reference cycles inside lifecycle,
/// instrumentation, and bridge callbacks.
#[derive(Clone, Default)]
pub struct WeakScope {
    inner: Weak<RefCell<ScopeInner>>,
}

impl core::fmt::Debug for WeakScope {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        f.debug_struct("WeakScope")
            .field("alive", &(self.inner.strong_count() > 0))
            .finish()
    }
}

impl WeakScope {
    /// Attempts to upgrade this weak handle into a strong [`Scope`], returning `None` if the
    /// scope has already been dropped.
    #[inline]
    pub fn upgrade(&self) -> Option<Scope> {
        self.inner.upgrade().map(|inner| Scope { inner })
    }
}

impl Default for Scope {
    fn default() -> Self {
        Self::new()
    }
}

fn typed_partial_eq<T: PartialEq + 'static>(a: &dyn Any, b: &dyn Any) -> bool {
    match (a.downcast_ref::<T>(), b.downcast_ref::<T>()) {
        (Some(x), Some(y)) => x == y,
        _ => false,
    }
}

fn default_eq<T: PartialEq + 'static>() -> EqFn {
    EqFn::Static(typed_partial_eq::<T>)
}

const fn ptr_only_eq() -> EqFn {
    EqFn::Static(|_a: &dyn Any, _b: &dyn Any| false)
}

fn wrap_typed_eq<T: 'static>(eq: TypedEqFn<T>) -> EqFn {
    EqFn::Custom(Rc::new(move |a: &dyn Any, b: &dyn Any| {
        match (a.downcast_ref::<T>(), b.downcast_ref::<T>()) {
            (Some(x), Some(y)) => eq(x, y),
            _ => false,
        }
    }))
}

#[inline]
fn values_equal(eq: &EqFn, a: &AnyVal, b: &AnyVal) -> bool {
    if Rc::ptr_eq(a, b) {
        return true;
    }
    match eq {
        EqFn::Static(f) => f(&**a, &**b),
        EqFn::Custom(f) => f(&**a, &**b),
    }
}

impl Scope {
    /// Creates an isolated client-mode reactive scope.
    pub fn new() -> Self {
        Self::with_mode(ScopeMode::Client)
    }

    /// Creates an isolated SSR-mode reactive scope where subscriptions are silent no-ops.
    pub fn ssr() -> Self {
        Self::with_mode(ScopeMode::Ssr)
    }

    /// Creates a reactive scope with the specified [`ScopeMode`].
    pub fn with_mode(mode: ScopeMode) -> Self {
        Self {
            inner: Rc::new(RefCell::new(ScopeInner::new(mode))),
        }
    }

    /// Returns this scope's execution mode.
    #[inline]
    pub fn mode(&self) -> ScopeMode {
        self.inner.borrow().mode
    }

    /// Creates a non-owning [`WeakScope`] handle to break `Rc` cycles inside stored callbacks.
    #[inline]
    pub fn downgrade(&self) -> WeakScope {
        WeakScope {
            inner: Rc::downgrade(&self.inner),
        }
    }

    /// Creates a writable [`Atom<T>`] using `T::eq` for change suppression.
    pub fn atom<T: PartialEq + 'static>(&self, initial: T) -> Atom<T> {
        self.create_atom_inner(initial, default_eq::<T>(), None, None, None)
    }

    /// Creates a writable [`Atom<T>`] with custom [`AtomOptions<T>`].
    ///
    /// Does not require `T: PartialEq` when a custom `.equals(...)` is supplied (or pointer
    /// identity is desired).
    pub fn atom_with<T: 'static>(&self, initial: T, options: AtomOptions<T>) -> Atom<T> {
        let eq = match options.equals {
            Some(f) => wrap_typed_eq(f),
            None => ptr_only_eq(),
        };
        self.create_atom_inner(
            initial,
            eq,
            options.key,
            options.on_watched,
            options.on_unwatched,
        )
    }

    /// Creates a writable [`Atom<T>`] with `T: PartialEq` and custom [`AtomOptions<T>`].
    pub fn atom_with_eq<T: PartialEq + 'static>(
        &self,
        initial: T,
        options: AtomOptions<T>,
    ) -> Atom<T> {
        let eq = match options.equals {
            Some(f) => wrap_typed_eq(f),
            None => default_eq::<T>(),
        };
        self.create_atom_inner(
            initial,
            eq,
            options.key,
            options.on_watched,
            options.on_unwatched,
        )
    }

    fn create_atom_inner<T: 'static>(
        &self,
        initial: T,
        eq: EqFn,
        key: Option<String>,
        on_watched: Option<WatchedCallback>,
        on_unwatched: Option<UnwatchedCallback>,
    ) -> Atom<T> {
        let mut inner = self.inner.borrow_mut();
        let val: AnyVal = match &key {
            Some(k) => match inner.hydrated.remove(k) {
                Some(hv) if hv.is::<T>() => hv,
                Some(other) => {
                    // Put back if type doesn't match (e.g. protocol WireValue handled externally)
                    inner.hydrated.insert(k.clone(), other);
                    Rc::new(initial)
                }
                None => Rc::new(initial),
            },
            None => Rc::new(initial),
        };

        let id = inner.alloc_node(Node {
            flags: F_ATOM_INIT,
            version: 0,
            mark: 0,
            subs_head: None,
            subs_tail: None,
            kind: NodeKind::Atom(AtomData {
                val,
                eq,
                ext: None,
                external_poll: None,
            }),
        });

        if on_watched.is_some() || on_unwatched.is_some() {
            let tok = inner.alloc_token();
            inner.add_hook_entry(id, tok, on_watched, on_unwatched);
        }
        if let Some(k) = key {
            if let Some(prev_id) = inner.keyed.insert(k.clone(), id) {
                inner.keyed_rev.remove(&prev_id);
            }
            inner.keyed_rev.insert(id, k);
        }

        Atom::from_id(id)
    }

    /// Creates a lazy derived [`Computed<T>`] using `T::eq` for early-cutoff propagation.
    pub fn computed<T: PartialEq + 'static>(
        &self,
        f: impl Fn(&EvalContext<'_>) -> T + 'static,
    ) -> Computed<T> {
        self.create_computed_inner(
            Rc::new(move |cx, _prev| Rc::new(f(cx))),
            default_eq::<T>(),
            None,
            None,
        )
    }

    /// Creates a lazy derived [`Computed<T>`] that receives its previous value (`Option<&T>`).
    pub fn computed_with_prev<T: PartialEq + 'static>(
        &self,
        f: impl Fn(&EvalContext<'_>, Option<&T>) -> T + 'static,
    ) -> Computed<T> {
        self.create_computed_inner(
            Rc::new(move |cx, prev| {
                let typed_prev = prev.and_then(|p| p.downcast_ref::<T>());
                Rc::new(f(cx, typed_prev))
            }),
            default_eq::<T>(),
            None,
            None,
        )
    }

    /// Creates a lazy derived [`Computed<T>`] with custom [`ComputedOptions<T>`].
    pub fn computed_with<T: 'static>(
        &self,
        f: impl Fn(&EvalContext<'_>, Option<&T>) -> T + 'static,
        options: ComputedOptions<T>,
    ) -> Computed<T> {
        let eq = match options.equals {
            Some(eq_fn) => wrap_typed_eq(eq_fn),
            None => ptr_only_eq(),
        };
        self.create_computed_inner(
            Rc::new(move |cx, prev| {
                let typed_prev = prev.and_then(|p| p.downcast_ref::<T>());
                Rc::new(f(cx, typed_prev))
            }),
            eq,
            options.on_watched,
            options.on_unwatched,
        )
    }

    fn create_computed_inner<T: 'static>(
        &self,
        compute_fn: ErasedComputeFn,
        eq: EqFn,
        on_watched: Option<WatchedCallback>,
        on_unwatched: Option<UnwatchedCallback>,
    ) -> Computed<T> {
        let mut inner = self.inner.borrow_mut();
        let id = inner.alloc_node(Node {
            flags: F_COMP_INIT,
            version: 0,
            mark: 0,
            subs_head: None,
            subs_tail: None,
            kind: NodeKind::Computed(ComputedData {
                val: None,
                eq,
                compute_fn,
                deps: None,
                cursor: None,
                cycle: 0,
                root_dep: None,
                root_ver: 0,
                root_epoch: 0,
            }),
        });

        if on_watched.is_some() || on_unwatched.is_some() {
            let tok = inner.alloc_token();
            inner.add_hook_entry(id, tok, on_watched, on_unwatched);
        }

        Computed::from_id(id)
    }

    /// Reads and clones the current value of an [`Atom<T>`], [`Computed<T>`], or [`Signal<T>`].
    #[inline]
    pub fn get<T: Clone + 'static>(&self, sig: impl Into<Signal<T>>) -> T {
        self.try_get(sig).expect("zwire: signal read failed")
    }

    /// Fallible version of [`Self::get`], returning [`CoreError`] on cycles or disposed handles.
    #[inline]
    pub fn try_get<T: Clone + 'static>(&self, sig: impl Into<Signal<T>>) -> Result<T, CoreError> {
        let rc = self.try_get_rc(sig)?;
        Ok((*rc).clone())
    }

    /// Zero-copy read returning a shared `Rc<T>` without requiring `T: Clone`.
    #[inline]
    pub fn get_rc<T: 'static>(&self, sig: impl Into<Signal<T>>) -> Rc<T> {
        self.try_get_rc(sig).expect("zwire: signal read failed")
    }

    /// Fallible zero-copy `Rc<T>` read.
    pub fn try_get_rc<T: 'static>(&self, sig: impl Into<Signal<T>>) -> Result<Rc<T>, CoreError> {
        let id = sig.into().id;
        let raw = self.read_raw(id)?;
        raw.downcast::<T>().map_err(|_| CoreError::TypeMismatch)
    }

    /// Zero-copy borrow read without requiring `T: Clone`.
    ///
    /// Executes `f` strictly outside any internal borrow so re-entrant calls to `self` are safe.
    #[inline]
    pub fn with<T: 'static, R>(&self, sig: impl Into<Signal<T>>, f: impl FnOnce(&T) -> R) -> R {
        self.try_with(sig, f).expect("zwire: signal read failed")
    }

    /// Fallible zero-copy borrow read.
    #[inline]
    pub fn try_with<T: 'static, R>(
        &self,
        sig: impl Into<Signal<T>>,
        f: impl FnOnce(&T) -> R,
    ) -> Result<R, CoreError> {
        let rc = self.try_get_rc(sig)?;
        Ok(f(&rc))
    }

    fn read_raw(&self, id: NodeId) -> Result<AnyVal, CoreError> {
        // Single-borrow fast path for plain atoms, clean watched computeds, and valid
        // single-root unwatched computeds.
        let mut pending_hooks = Vec::new();
        let slow: Result<
            AnyVal,
            (
                Option<Rc<dyn DraftInterceptor>>,
                bool,
                u16,
                Option<ExternalPollFn>,
            ),
        > = {
            let mut inner = self.inner.borrow_mut();
            let node = inner.node(id).ok_or(CoreError::Disposed)?;
            let flags = node.flags;
            if let Some(d) = inner.draft.clone() {
                let is_atom = match &node.kind {
                    NodeKind::Atom(_) => true,
                    NodeKind::Computed(_) => false,
                    NodeKind::Effect(_) => return Err(CoreError::Disposed),
                };
                Err((Some(d), is_atom, flags, None))
            } else {
                match &node.kind {
                    NodeKind::Atom(a) => {
                        if let Some(poll) = a.external_poll.clone() {
                            Err((None, true, flags, Some(poll)))
                        } else {
                            let val = Rc::clone(&a.val);
                            if let Some(sub) = inner.active_sub {
                                inner.link_dep_collect(id, sub, &mut pending_hooks);
                            }
                            Ok(val)
                        }
                    }
                    NodeKind::Computed(c) => {
                        let clean = if (flags & F_CHECK_MASK) == 0 {
                            true
                        } else if (flags & (F_DIRTY | F_PENDING)) == 0 {
                            match c.root_dep {
                                Some(rd) => {
                                    c.root_epoch == inner.computed_disposals
                                        && inner.node(rd).is_some_and(|rn| rn.version == c.root_ver)
                                }
                                None => false,
                            }
                        } else {
                            false
                        };
                        if clean {
                            let val = c.val.clone().ok_or(CoreError::Disposed)?;
                            if let Some(sub) = inner.active_sub {
                                inner.link_dep_collect(id, sub, &mut pending_hooks);
                            }
                            Ok(val)
                        } else {
                            Err((None, false, flags, None))
                        }
                    }
                    NodeKind::Effect(_) => return Err(CoreError::Disposed),
                }
            }
        };

        let (draft, is_atom, flags, ext_poll) = match slow {
            Ok(val) => {
                if !pending_hooks.is_empty() {
                    self.fire_pending_hooks(pending_hooks);
                }
                return Ok(val);
            }
            Err(parts) => parts,
        };

        if let Some(d) = draft {
            return if is_atom {
                d.read_atom(self, id)
            } else {
                d.read_computed(self, id)
            };
        }

        if is_atom {
            if let Some(poll) = ext_poll {
                self.untracked(|| poll(self));
            }
            let val = {
                let mut inner = self.inner.borrow_mut();
                if let Some(sub) = inner.active_sub {
                    inner.link_dep_collect(id, sub, &mut pending_hooks);
                }
                match inner.node(id).map(|n| &n.kind) {
                    Some(NodeKind::Atom(a)) => Rc::clone(&a.val),
                    _ => return Err(CoreError::Disposed),
                }
            };
            if !pending_hooks.is_empty() {
                self.fire_pending_hooks(pending_hooks);
            }
            return Ok(val);
        }

        self.pull(id, flags)?;

        let val = {
            let mut inner = self.inner.borrow_mut();
            if let Some(sub) = inner.active_sub {
                inner.link_dep_collect(id, sub, &mut pending_hooks);
            }
            match inner.node(id).map(|n| &n.kind) {
                Some(NodeKind::Computed(c)) => c.val.clone().ok_or(CoreError::Disposed)?,
                _ => return Err(CoreError::Disposed),
            }
        };
        if !pending_hooks.is_empty() {
            self.fire_pending_hooks(pending_hooks);
        }
        Ok(val)
    }

    /// Writes a new value to an [`Atom<T>`].
    pub fn set<T: 'static>(&self, atom: Atom<T>, value: T) {
        self.set_raw(atom.id, Rc::new(value));
    }

    /// Functionally updates an [`Atom<T>`] based on its current value (executed strictly outside
    /// internal borrows).
    pub fn update<T: 'static>(&self, atom: Atom<T>, updater: impl FnOnce(&T) -> T) {
        let id = atom.id;
        let (draft, has_ext, prev_val) = {
            let inner = self.inner.borrow();
            let Some(node) = inner.node(id) else {
                return;
            };
            match &node.kind {
                NodeKind::Atom(a) => {
                    let prev = match &a.ext {
                        Some(ext) => Rc::clone(&ext.base_val),
                        None => Rc::clone(&a.val),
                    };
                    (inner.draft.clone(), a.ext.is_some(), prev)
                }
                _ => return,
            }
        };

        if let Some(d) = draft {
            let cell = RefCell::new(Some(updater));
            let _ = d.update_atom(self, id, &|prev_any: &dyn Any| {
                let typed = prev_any
                    .downcast_ref::<T>()
                    .expect("zwire: atom type mismatch");
                let f = cell.borrow_mut().take().expect("updater invoked once");
                Rc::new(f(typed))
            });
            return;
        }

        let typed_prev = prev_val
            .downcast_ref::<T>()
            .expect("zwire: atom type mismatch");
        let next_val: AnyVal = Rc::new(updater(typed_prev));

        if has_ext {
            self.write_atom_ext(id, next_val);
        } else {
            self.set_raw(id, next_val);
        }
    }

    /// Mutates a cloned copy of an [`Atom<T>`] in place and writes it back.
    pub fn mutate<T: Clone + 'static>(&self, atom: Atom<T>, f: impl FnOnce(&mut T)) {
        self.update(atom, |prev| {
            let mut next = prev.clone();
            f(&mut next);
            next
        });
    }

    fn set_raw(&self, id: NodeId, next_val: AnyVal) {
        loop {
            let (draft, has_ext, prev_val, start_ver, eq) = {
                let inner = self.inner.borrow();
                let Some(node) = inner.node(id) else {
                    return;
                };
                match &node.kind {
                    NodeKind::Atom(a) => (
                        inner.draft.clone(),
                        a.ext.is_some(),
                        Rc::clone(&a.val),
                        node.version,
                        a.eq.clone(),
                    ),
                    _ => return,
                }
            };

            if let Some(d) = draft {
                let _ = d.write_atom(self, id, next_val);
                return;
            }

            if has_ext {
                self.write_atom_ext(id, next_val);
                return;
            }

            if values_equal(&eq, &prev_val, &next_val) {
                return;
            }

            let commit = {
                let mut inner = self.inner.borrow_mut();
                let Some(n) = inner.node_mut(id) else {
                    return;
                };
                match &mut n.kind {
                    NodeKind::Atom(a) => {
                        if a.ext.is_some() || n.version != start_ver {
                            None
                        } else {
                            let pv = n.version;
                            a.val = Rc::clone(&next_val);
                            n.version = pv + 1;
                            let subs_head = n.subs_head;
                            if let Some(head) = subs_head {
                                inner.propagate(id, head);
                            }
                            let has_inst =
                                !inner.inst_entries.is_empty() || !inner.write_captures.is_empty();
                            Some((pv, inner.batch_depth == 0 && inner.qh.is_some(), has_inst))
                        }
                    }
                    _ => return,
                }
            };

            let Some((prev_ver, should_flush, has_inst)) = commit else {
                continue;
            };

            if has_inst {
                self.notify_write_instrumentation(id, &prev_val, &next_val, prev_ver);
            }
            if should_flush {
                self.flush_scope();
            }
            return;
        }
    }

    fn write_atom_ext(&self, id: NodeId, next_base: AnyVal) {
        loop {
            let (prev_base, start_base_ver, prev_eff, start_ver, eq, intents) = {
                let inner = self.inner.borrow();
                let Some(node) = inner.node(id) else { return };
                let NodeKind::Atom(a) = &node.kind else {
                    return;
                };
                let Some(ext) = &a.ext else {
                    drop(inner);
                    self.set_raw(id, next_base);
                    return;
                };
                (
                    Rc::clone(&ext.base_val),
                    ext.base_ver,
                    Rc::clone(&a.val),
                    node.version,
                    a.eq.clone(),
                    ext.intents.clone(),
                )
            };

            if values_equal(&eq, &prev_base, &next_base) {
                return;
            }
            let next_eff = intents
                .iter()
                .fold(Rc::clone(&next_base), |prev, rec| (rec.updater)(&*prev));
            let changed = !values_equal(&eq, &prev_eff, &next_eff);
            // Settlement captures the old effective snapshot before either value changes.
            let capture = self
                .inner
                .borrow()
                .write_captures
                .last()
                .map(|(_, f)| Rc::clone(f));
            if let Some(record) = &capture {
                record(id, &prev_base, &next_base, start_base_ver);
            }
            let mut inner = self.inner.borrow_mut();
            let Some(n) = inner.node_mut(id) else { return };
            let NodeKind::Atom(a) = &mut n.kind else {
                return;
            };
            let Some(ext) = &mut a.ext else { return };
            if n.version != start_ver
                || ext.base_ver != start_base_ver
                || ext.intents.len() != intents.len()
                || !ext
                    .intents
                    .iter()
                    .zip(&intents)
                    .all(|(a, b)| Rc::ptr_eq(&a.updater, &b.updater))
            {
                continue;
            }
            ext.base_val = Rc::clone(&next_base);
            ext.base_ver += 1;
            let flush = changed && inner.emit_atom_inner(id, next_eff);
            drop(inner);
            if capture.is_none() {
                self.notify_write_instrumentation(id, &prev_base, &next_base, start_base_ver);
            }
            if flush {
                self.flush_scope();
            }
            return;
        }
    }

    fn apply_atom_effective_value(&self, id: NodeId, next_eff: AnyVal) {
        let (prev_eff, eq) = {
            let inner = self.inner.borrow();
            let Some(node) = inner.node(id) else {
                return;
            };
            match &node.kind {
                NodeKind::Atom(a) => (Rc::clone(&a.val), a.eq.clone()),
                _ => return,
            }
        };

        if values_equal(&eq, &prev_eff, &next_eff) {
            return;
        }

        let should_flush = self.inner.borrow_mut().emit_atom_inner(id, next_eff);
        if should_flush {
            self.flush_scope();
        }
    }

    /// Subscribes to changes of `sig`, returning an RAII [`Subscription`] guard that auto-cancels
    /// on `Drop`.
    ///
    /// Does not invoke `listener` eagerly. In [`ScopeMode::Ssr`], returns a no-op subscription.
    pub fn subscribe<T: 'static>(
        &self,
        sig: impl Into<Signal<T>>,
        listener: impl Fn(&T) + 'static,
    ) -> Subscription {
        let target = sig.into().id;
        if self.inner.borrow().batch_depth < 0 {
            return Subscription::noop();
        }

        // Initial pull if needed before linking so we record the fresh baseline version
        let initial_flags = match self.inner.borrow().node(target) {
            Some(n) => n.flags,
            None => return Subscription::noop(),
        };
        if (initial_flags & F_CHECK_MASK) != 0
            && self.untracked(|| self.pull(target, initial_flags)).is_err()
        {
            return Subscription::noop();
        }

        let erased_listener: ErasedEffectFn = Rc::new(move |val: &dyn Any| {
            if let Some(typed) = val.downcast_ref::<T>() {
                listener(typed);
            }
        });

        let mut pending_hooks = Vec::new();
        let (eff_id, link_idx) = {
            let mut inner = self.inner.borrow_mut();
            let Some(t_ver) = inner.node(target).map(|n| n.version) else {
                return Subscription::noop();
            };
            let eff_id = inner.alloc_node(Node {
                flags: F_IS_EFFECT,
                version: 0,
                mark: 0,
                subs_head: None,
                subs_tail: None,
                kind: NodeKind::Effect(EffectData {
                    listener: None,
                    dep_link: None,
                    next_queued: None,
                }),
            });
            let link_idx = inner.alloc_link(Link {
                dep: target,
                sub: eff_id,
                ver: t_ver,
                prev_dep: None,
                next_dep: None,
                prev_sub: None,
                next_sub: None,
            });
            if let Some(en) = inner.node_mut(eff_id)
                && let NodeKind::Effect(ef) = &mut en.kind
            {
                ef.dep_link = Some(link_idx);
            }
            inner.link_sub_collect(link_idx, &mut pending_hooks);
            (eff_id, link_idx)
        };

        // Install the cancellation guard before the first user callback can unwind.
        let subscription = self.subscription_guard(eff_id, link_idx);
        if !pending_hooks.is_empty() {
            self.fire_pending_hooks(pending_hooks);
        }

        // Re-check if promoting unwatched computed marked it dirty/pending
        let post_flags = self.inner.borrow().node(target).map_or(0, |n| n.flags);
        if (post_flags & (F_DIRTY | F_PENDING)) != 0
            && self.untracked(|| self.pull(target, post_flags)).is_err()
        {
            return Subscription::noop();
        }
        {
            let mut inner = self.inner.borrow_mut();
            let Some(version) = inner.node(target).map(|n| n.version) else {
                return Subscription::noop();
            };
            inner.link_mut(link_idx).ver = version;
            if let NodeKind::Effect(effect) =
                &mut inner.node_mut(eff_id).expect("effect is alive").kind
            {
                effect.listener = Some(erased_listener);
            }
        }
        subscription
    }

    fn subscription_guard(&self, eff_id: NodeId, link_idx: u32) -> Subscription {
        let weak_scope = self.downgrade();
        Subscription::new(Box::new(move || {
            let Some(scope_clone) = weak_scope.upgrade() else {
                return;
            };
            let mut hooks = Vec::new();
            {
                let mut inner = scope_clone.inner.borrow_mut();
                let should_dispose = inner
                    .node(eff_id)
                    .is_some_and(|n| (n.flags & F_DISPOSED) == 0);
                if should_dispose {
                    if let Some(en) = inner.node_mut(eff_id) {
                        en.flags |= F_DISPOSED;
                    }
                    inner.unlink_sub_collect(link_idx, &mut hooks);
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
            }
            if !hooks.is_empty() {
                scope_clone.fire_pending_hooks(hooks);
            }
        }))
    }

    /// Registers an auto-tracking side effect that runs eagerly once and re-runs whenever any
    /// signal read through [`EvalContext`] changes.
    ///
    /// Any returned [`CleanupFn`] runs before the next re-execution and upon disposal. In
    /// [`ScopeMode::Ssr`], returns a no-op subscription without invoking `f`.
    pub fn effect(
        &self,
        f: impl Fn(&EvalContext<'_>) -> Option<CleanupFn> + 'static,
    ) -> Subscription {
        if self.inner.borrow().batch_depth < 0 {
            return Subscription::noop();
        }
        let cleanup_slot: Rc<RefCell<Option<CleanupFn>>> = Rc::new(RefCell::new(None));
        let active = Rc::new(core::cell::Cell::new(true));
        let run_ver = Rc::new(core::cell::Cell::new(0u64));

        let cl_runner = Rc::clone(&cleanup_slot);
        let act_runner = Rc::clone(&active);
        let ver_runner = Rc::clone(&run_ver);
        let runner = self.computed_with(
            move |cx, _| {
                if let Some(prev_cleanup) = cl_runner.borrow_mut().take() {
                    cx.untracked(|_| prev_cleanup());
                }
                if !act_runner.get() {
                    return ver_runner.get();
                }
                if let Some(next_cleanup) = f(cx) {
                    if act_runner.get() {
                        *cl_runner.borrow_mut() = Some(next_cleanup);
                    } else {
                        cx.untracked(|_| next_cleanup());
                    }
                }
                ver_runner.update(|v| v + 1);
                ver_runner.get()
            },
            ComputedOptions::new().equals(|a, b| a == b),
        );
        if let Some(n) = self.inner.borrow_mut().node_mut(runner.id) {
            n.flags |= F_USER_EFFECT;
        }

        let sub = {
            let weak_fail = self.downgrade();
            let fail_guard = DropGuard::new(
                (Rc::clone(&active), Rc::clone(&cleanup_slot)),
                |(act, cl)| {
                    act.set(false);
                    if let Some(sc) = weak_fail.upgrade() {
                        let _ = sc.dispose(runner);
                    }
                    if let Some(c) = cl.borrow_mut().take() {
                        run_unwatch_callback(c);
                    }
                },
            );
            let sub = self.subscribe(runner, |_| {});
            drop(DropGuard::dismiss(fail_guard));
            sub
        };

        let weak_sc = self.downgrade();
        let sub_cell = RefCell::new(Some(sub));
        Subscription::new(Box::new(move || {
            active.set(false);
            if let Some(mut s) = sub_cell.borrow_mut().take() {
                s.unsubscribe();
            }
            if let Some(sc) = weak_sc.upgrade() {
                let _ = sc.dispose(runner);
            }
            if let Some(c) = cleanup_slot.borrow_mut().take() {
                run_unwatch_callback(c);
            }
        }))
    }

    /// Registers an `on_watched` hook on `sig` invoked when it transitions `0 -> 1` active
    /// subscribers, returning an RAII [`HookGuard`].
    pub fn on_watched<T: 'static>(
        &self,
        sig: impl Into<Signal<T>>,
        hook: impl Fn() -> Option<CleanupFn> + 'static,
    ) -> HookGuard {
        let dep = sig.into().id;
        let token = {
            let mut inner = self.inner.borrow_mut();
            let tok = inner.alloc_token();
            inner.add_hook_entry(dep, tok, Some(Rc::new(hook)), None);
            tok
        };
        let weak_sc = self.downgrade();
        HookGuard::from_cancel(Box::new(move || {
            let Some(sc) = weak_sc.upgrade() else {
                return;
            };
            let mut inner = sc.inner.borrow_mut();
            let remove_entry = if let Some(e) = inner.hooks.get_mut(&dep) {
                e.watched.retain(|(t, _)| *t != token);
                e.watched.is_empty() && e.unwatched.is_empty() && e.cleanups.is_empty()
            } else {
                false
            };
            if remove_entry {
                inner.hooks.remove(&dep);
                if let Some(n) = inner.node_mut(dep) {
                    n.flags &= !F_HAS_HOOKS;
                }
            }
        }))
    }

    /// Registers an `on_unwatched` hook on `sig` invoked when it transitions `1 -> 0` active
    /// subscribers, returning an RAII [`HookGuard`].
    pub fn on_unwatched<T: 'static>(
        &self,
        sig: impl Into<Signal<T>>,
        hook: impl Fn() + 'static,
    ) -> HookGuard {
        let dep = sig.into().id;
        let token = {
            let mut inner = self.inner.borrow_mut();
            let tok = inner.alloc_token();
            inner.add_hook_entry(dep, tok, None, Some(Rc::new(hook)));
            tok
        };
        let weak_sc = self.downgrade();
        HookGuard::from_cancel(Box::new(move || {
            let Some(sc) = weak_sc.upgrade() else {
                return;
            };
            let mut inner = sc.inner.borrow_mut();
            let remove_entry = if let Some(e) = inner.hooks.get_mut(&dep) {
                e.unwatched.retain(|(t, _)| *t != token);
                e.watched.is_empty() && e.unwatched.is_empty() && e.cleanups.is_empty()
            } else {
                false
            };
            if remove_entry {
                inner.hooks.remove(&dep);
                if let Some(n) = inner.node_mut(dep) {
                    n.flags &= !F_HAS_HOOKS;
                }
            }
        }))
    }

    /// Coalesces multiple writes into a single glitch-free flush upon return (even on panic).
    pub fn batch<R>(&self, f: impl FnOnce() -> R) -> R {
        self.inner.borrow_mut().batch_depth += 1;
        let _guard = DropGuard::new(self, |scope| {
            let should_flush = {
                let mut inner = scope.inner.borrow_mut();
                inner.batch_depth -= 1;
                inner.batch_depth == 0 && (inner.qh.is_some() || !inner.flush_hooks.is_empty())
            };
            if should_flush {
                scope.flush_scope();
            }
        });
        f()
    }

    /// Runs `f` with dependency tracking temporarily suspended.
    pub fn untracked<R>(&self, f: impl FnOnce() -> R) -> R {
        let prev = self.inner.borrow_mut().active_sub.take();
        let _guard = DropGuard::new(prev, |p| {
            self.inner.borrow_mut().active_sub = p;
        });
        f()
    }

    /// Explicitly disposes a dynamic atom or computed node, releasing its arena slot and
    /// unlinking any dependencies.
    pub fn dispose<T: 'static>(&self, sig: impl Into<Signal<T>>) -> bool {
        let id = sig.into().id;
        let mut pending_hooks = Vec::new();
        let disposed = {
            let mut inner = self.inner.borrow_mut();
            let flags = match inner.node(id) {
                Some(n) => n.flags,
                None => return false,
            };
            if (flags & F_IS_COMPUTED) != 0 {
                // An unwatched descendant may cache a transitive root beyond this node.
                inner.computed_disposals += 1;
                let watched = (flags & F_UNWATCHED) == 0;
                let mut cur = match &mut inner.node_mut(id).expect("alive").kind {
                    NodeKind::Computed(c) => c.deps.take(),
                    _ => None,
                };
                while let Some(l_idx) = cur {
                    let nx = inner.link(l_idx).next_dep;
                    if watched {
                        inner.unlink_sub_collect(l_idx, &mut pending_hooks);
                    }
                    inner.free_link(l_idx);
                    cur = nx;
                }
            }
            // Detach any remaining subscriber links pointing to this node
            let mut sub_cur = inner.node(id).and_then(|n| n.subs_head);
            if let Some(head) = sub_cur {
                inner.propagate(id, head);
            }
            while let Some(l_idx) = sub_cur {
                let nx = inner.link(l_idx).next_sub;
                inner.unlink_sub_collect(l_idx, &mut pending_hooks);
                sub_cur = nx;
            }
            if let Some(old_key) = inner.keyed_rev.remove(&id)
                && inner.keyed.get(&old_key) == Some(&id)
            {
                inner.keyed.remove(&old_key);
            }
            inner.keyed.retain(|_, v| *v != id);

            let slot = &mut inner.nodes[id.index as usize];
            let disposed = slot.node.take();
            slot.generation = slot.generation.wrapping_add(1).max(1);
            inner.free_nodes.push(id.index);
            disposed
        };
        // Keep the old generation's hooks until its last unwatch event is delivered.
        let _remove = DropGuard::new(id, |id| {
            let entry = self.inner.borrow_mut().hooks.remove(&id);
            drop(entry);
        });
        if !pending_hooks.is_empty() {
            self.fire_pending_hooks(pending_hooks);
        }
        drop(disposed);
        let should_flush = {
            let inner = self.inner.borrow();
            inner.batch_depth == 0 && inner.qh.is_some()
        };
        if should_flush {
            self.flush_scope();
        }
        true
    }

    /// Returns the number of currently live nodes (atoms + computeds + active effects) in the
    /// arena.
    pub fn live_node_count(&self) -> usize {
        self.inner
            .borrow()
            .nodes
            .iter()
            .filter(|s| s.node.is_some())
            .count()
    }

    // -----------------------------------------------------------------------
    // Pull / Update / Drain Engine
    // -----------------------------------------------------------------------

    fn fire_pending_hooks(&self, pending: Vec<(NodeId, bool)>) {
        self.untracked(|| {
            for (dep, is_watched) in pending {
                if is_watched {
                    let cbs: Vec<WatchedCallback> = {
                        let inner = self.inner.borrow();
                        match inner.hooks.get(&dep) {
                            Some(e) => e.watched.iter().map(|(_, f)| Rc::clone(f)).collect(),
                            None => continue,
                        }
                    };
                    for cb in cbs {
                        if let Some(cleanup) = cb() {
                            let mut inner = self.inner.borrow_mut();
                            if inner.node(dep).is_some_and(|n| n.subs_head.is_some())
                                && let Some(entry) = inner.hooks.get_mut(&dep)
                            {
                                entry.cleanups.push(cleanup);
                            } else {
                                drop(inner);
                                cleanup();
                            }
                        }
                    }
                } else {
                    let (cleanups, unwatched): (Vec<CleanupFn>, Vec<UnwatchedCallback>) = {
                        let mut inner = self.inner.borrow_mut();
                        match inner.hooks.get_mut(&dep) {
                            Some(e) => {
                                let cls = core::mem::take(&mut e.cleanups);
                                let uws = e.unwatched.iter().map(|(_, f)| Rc::clone(f)).collect();
                                (cls, uws)
                            }
                            None => continue,
                        }
                    };
                    for c in cleanups {
                        run_unwatch_callback(c);
                    }
                    for u in unwatched {
                        run_unwatch_callback(|| u());
                    }
                }
            }
        });
    }

    fn update_computed(&self, id: NodeId) -> Result<(), CoreError> {
        const MAX_EQ_RETRIES: usize = 64;

        for attempt in 0..MAX_EQ_RETRIES {
            let (pf, eval_cyc, prev_sub, compute_fn, prev_val, eq) = {
                let mut inner = self.inner.borrow_mut();
                let pf = match inner.node(id) {
                    Some(n) if matches!(n.kind, NodeKind::Computed(_)) => n.flags,
                    _ => return Err(CoreError::Disposed),
                };
                if (pf & F_RECURSED_CHECK) != 0 {
                    return Err(CoreError::Cycle);
                }
                let prev_sub = inner.active_sub;
                inner.active_sub = Some(id);
                inner.cycle += 1;
                let cyc = inner.cycle;

                let n = inner.node_mut(id).expect("checked alive");
                n.flags = (pf & !(F_PENDING | F_EXTERNAL)) | F_DIRTY | F_ERROR | F_RECURSED_CHECK;
                match &mut n.kind {
                    NodeKind::Computed(c) => {
                        c.cycle = cyc;
                        c.cursor = None;
                        c.root_dep = None;
                        c.root_ver = 0;
                        (
                            pf,
                            cyc,
                            prev_sub,
                            Rc::clone(&c.compute_fn),
                            c.val.clone(),
                            c.eq.clone(),
                        )
                    }
                    _ => return Err(CoreError::Disposed),
                }
            };

            let guard = DropGuard::new(prev_sub, |ps| {
                let mut inner = self.inner.borrow_mut();
                inner.active_sub = ps;
                if let Some(n) = inner.node_mut(id) {
                    n.flags &= !F_RECURSED_CHECK;
                    if let NodeKind::Computed(c) = &mut n.kind {
                        c.root_dep = None;
                    }
                }
            });

            let cx = EvalContext {
                scope: self,
                tracking: true,
            };
            let next_val = compute_fn(&cx, prev_val.as_deref());
            let restored_sub = DropGuard::dismiss(guard);
            {
                let mut inner = self.inner.borrow_mut();
                inner.active_sub = restored_sub;
                if let Some(n) = inner.node_mut(id) {
                    n.flags &= !F_RECURSED_CHECK;
                }
            }

            let mut ran_eq = false;
            let changed = (pf & F_HAS_VALUE) == 0
                || match &prev_val {
                    Some(pv) => {
                        ran_eq = true;
                        // Equality runs unlocked while node remains F_DIRTY | F_ERROR.
                        let retry = DropGuard::new(id, |id| {
                            if let Some(n) = self.inner.borrow_mut().node_mut(id) {
                                n.flags |= F_DIRTY | F_ERROR;
                                if let NodeKind::Computed(c) = &mut n.kind {
                                    c.root_dep = None;
                                }
                            }
                        });
                        let equal = values_equal(&eq, pv, &next_val);
                        let _ = DropGuard::dismiss(retry);
                        !equal
                    }
                    None => true,
                };

            // Commit new value/version and detach stale dependency links before running hooks so
            // panicking or re-entrant `on_unwatched` hooks never observe stale state or clobber
            // writes.
            let mut pending_hooks = Vec::new();
            let (committed, dep_mutated_during_eq) = {
                let mut inner = self.inner.borrow_mut();
                let (stale_start, watched, ver, subs_head) = match inner.node_mut(id) {
                    Some(n) => {
                        let watched = (n.flags & F_UNWATCHED) == 0;
                        match &mut n.kind {
                            NodeKind::Computed(c) => {
                                if c.cycle != eval_cyc {
                                    // A re-entrant evaluation inside custom `equals` superseded us.
                                    return Ok(());
                                }
                                n.flags &= !(F_DIRTY | F_ERROR);
                                if c.root_dep == Some(id) {
                                    c.root_dep = None;
                                }
                                let tail = c.cursor;
                                let stale = match tail {
                                    Some(_) => None,
                                    None => c.deps.take(),
                                };
                                let (ver, subs) = if changed {
                                    n.flags |= F_HAS_VALUE;
                                    n.version += 1;
                                    c.val = Some(Rc::clone(&next_val));
                                    (n.version, n.subs_head)
                                } else {
                                    (n.version, None)
                                };
                                ((tail, stale), watched, ver, subs)
                            }
                            _ => return Err(CoreError::Disposed),
                        }
                    }
                    None => return Err(CoreError::Disposed),
                };

                let mut stale = match stale_start {
                    (Some(t_idx), _) => inner.link_mut(t_idx).next_dep.take(),
                    (None, s) => s,
                };
                while let Some(s_idx) = stale {
                    let nx = inner.link(s_idx).next_dep;
                    if watched {
                        inner.unlink_sub_collect(s_idx, &mut pending_hooks);
                    }
                    inner.free_link(s_idx);
                    stale = nx;
                }

                if changed {
                    let mut cur = subs_head;
                    while let Some(l_idx) = cur {
                        let (sub_id, nx) = {
                            let l = inner.link(l_idx);
                            (l.sub, l.next_sub)
                        };
                        if let Some(sn) = inner.node_mut(sub_id)
                            && (sn.flags & (F_PENDING | F_DIRTY)) == F_PENDING
                        {
                            sn.flags = (sn.flags & !F_PENDING) | F_DIRTY;
                        }
                        cur = nx;
                    }
                }

                // If custom `equals` re-entrantly mutated any dependency of this computed, keep
                // `F_DIRTY` set and re-evaluate so neither watched nor unwatched readers observe
                // a stale value.
                let mut mutated = false;
                if ran_eq {
                    let mut cur_dep = match inner.node(id).map(|n| &n.kind) {
                        Some(NodeKind::Computed(c)) => c.deps,
                        _ => None,
                    };
                    while let Some(l_idx) = cur_dep {
                        let (dep_id, lv, nx) = {
                            let l = inner.link(l_idx);
                            (l.dep, l.ver, l.next_dep)
                        };
                        let stale_dep = inner.node(dep_id).is_none_or(|dn| {
                            dn.version != lv || (dn.flags & (F_DIRTY | F_PENDING)) != 0
                        });
                        if stale_dep {
                            mutated = true;
                            break;
                        }
                        cur_dep = nx;
                    }
                    if mutated && let Some(n) = inner.node_mut(id) {
                        n.flags |= F_DIRTY;
                        if let NodeKind::Computed(c) = &mut n.kind {
                            c.root_dep = None;
                        }
                    }
                }

                (ver, mutated)
            };

            if !pending_hooks.is_empty() {
                self.fire_pending_hooks(pending_hooks);
            }

            if (pf & F_USER_EFFECT) == 0 {
                self.notify_compute_instrumentation(id, &next_val, changed, committed);
            }

            if !dep_mutated_during_eq || attempt + 1 >= MAX_EQ_RETRIES {
                return Ok(());
            }
        }
        Ok(())
    }

    fn pull(&self, root: NodeId, flags: u16) -> Result<(), CoreError> {
        if (flags & F_DIRTY) != 0 {
            return self.update_computed(root);
        }
        if (flags & (F_UNWATCHED | F_EXTERNAL)) == 0 {
            self.check_watched(root)
        } else {
            self.pull_slow(root)
        }
    }

    fn check_watched(&self, root: NodeId) -> Result<(), CoreError> {
        let mut stk: Vec<u32> = Vec::new();
        let mut cur = root;
        let mut l_opt = {
            let inner = self.inner.borrow();
            match inner.node(root) {
                Some(n) => match &n.kind {
                    NodeKind::Computed(c) => c.deps,
                    _ => return Ok(()),
                },
                None => return Err(CoreError::Disposed),
            }
        };

        'outer: loop {
            let mut dirty_found = false;
            while let Some(l_idx) = l_opt {
                enum Step {
                    BreakDirty,
                    UpdateDep(NodeId, u64, Option<u32>),
                    Descend(NodeId, Option<u32>),
                    Next(Option<u32>),
                }

                let step = {
                    let inner = self.inner.borrow();
                    let l = inner.link(l_idx);
                    let dep = l.dep;
                    let lv = l.ver;
                    let nx = l.next_dep;
                    match inner.node(dep) {
                        Some(dn) => {
                            if dn.version != lv {
                                Step::BreakDirty
                            } else if (dn.flags & F_DIRTY) != 0 {
                                Step::UpdateDep(dep, lv, nx)
                            } else if (dn.flags & F_PENDING) != 0 {
                                let child_deps = match &dn.kind {
                                    NodeKind::Computed(c) => c.deps,
                                    _ => None,
                                };
                                Step::Descend(dep, child_deps)
                            } else {
                                Step::Next(nx)
                            }
                        }
                        None => Step::BreakDirty,
                    }
                };

                match step {
                    Step::BreakDirty => {
                        dirty_found = true;
                        break;
                    }
                    Step::UpdateDep(dep, lv, nx) => {
                        self.update_computed(dep)?;
                        let changed = self
                            .inner
                            .borrow()
                            .node(dep)
                            .is_none_or(|n| n.version != lv);
                        if changed {
                            dirty_found = true;
                            break;
                        }
                        l_opt = nx;
                    }
                    Step::Descend(dep, child_deps) => {
                        stk.push(l_idx);
                        cur = dep;
                        l_opt = child_deps;
                    }
                    Step::Next(nx) => {
                        l_opt = nx;
                    }
                }
            }

            if !dirty_found {
                {
                    let mut inner = self.inner.borrow_mut();
                    if let Some(cn) = inner.node_mut(cur) {
                        cn.flags &= !F_PENDING;
                    }
                }
                let Some(pl_idx) = stk.pop() else {
                    return Ok(());
                };
                let (parent, nx) = {
                    let inner = self.inner.borrow();
                    let pl = inner.link(pl_idx);
                    (pl.sub, pl.next_dep)
                };
                cur = parent;
                l_opt = nx;
                continue;
            }

            while let Some(pl_idx) = stk.pop() {
                let (pc, plv, parent, nx) = {
                    let inner = self.inner.borrow();
                    let pl = inner.link(pl_idx);
                    (pl.dep, pl.ver, pl.sub, pl.next_dep)
                };
                self.update_computed(pc)?;
                let unchanged = self
                    .inner
                    .borrow()
                    .node(pc)
                    .is_some_and(|n| n.version == plv);
                if unchanged {
                    cur = parent;
                    l_opt = nx;
                    continue 'outer;
                }
            }
            return self.update_computed(root);
        }
    }

    fn pull_slow(&self, root: NodeId) -> Result<(), CoreError> {
        let mut stk: Vec<u32> = Vec::new();
        let stamp = {
            let mut inner = self.inner.borrow_mut();
            inner.cycle += 1;
            inner.cycle
        };
        let mut cur = root;
        let mut l_opt = {
            let inner = self.inner.borrow();
            match inner.node(root) {
                Some(n) => match &n.kind {
                    NodeKind::Computed(c) => c.deps,
                    _ => return Ok(()),
                },
                None => return Err(CoreError::Disposed),
            }
        };
        let mut dirty = false;

        'outer: loop {
            let mut dirty_found = false;
            while let Some(l_idx) = l_opt {
                enum Step {
                    BreakDirty,
                    UpdateDep(NodeId, u64, Option<u32>),
                    Descend(NodeId, Option<u32>),
                    Next(Option<u32>),
                }

                // First check if dep is an external atom needing poll
                let maybe_poll = {
                    let inner = self.inner.borrow();
                    let dep = inner.link(l_idx).dep;
                    inner.node(dep).and_then(|dn| {
                        if (dn.flags & F_ATOM_EXT) == F_ATOM_EXT
                            && let NodeKind::Atom(a) = &dn.kind
                        {
                            return a.external_poll.clone();
                        }
                        None
                    })
                };
                if let Some(poll) = maybe_poll {
                    self.untracked(|| poll(self));
                }

                let step = {
                    let mut inner = self.inner.borrow_mut();
                    let (dep, lv, nx) = {
                        let l = inner.link(l_idx);
                        (l.dep, l.ver, l.next_dep)
                    };
                    match inner.node(dep) {
                        Some(dn) => {
                            let df = dn.flags;
                            if dn.version != lv {
                                Step::BreakDirty
                            } else if (df & F_DIRTY) != 0 {
                                Step::UpdateDep(dep, lv, nx)
                            } else if (df & F_UNWATCHED) != 0 {
                                if dn.mark == stamp {
                                    Step::Next(nx)
                                } else {
                                    let root_match = match &dn.kind {
                                        NodeKind::Computed(cd) => match cd.root_dep {
                                            Some(rd) => {
                                                cd.root_epoch == inner.computed_disposals
                                                    && inner
                                                        .node(rd)
                                                        .is_some_and(|rn| rn.version == cd.root_ver)
                                            }
                                            None => false,
                                        },
                                        _ => false,
                                    };
                                    if root_match {
                                        if let Some(dn_mut) = inner.node_mut(dep) {
                                            dn_mut.mark = stamp;
                                        }
                                        Step::Next(nx)
                                    } else {
                                        let child_deps = match &dn.kind {
                                            NodeKind::Computed(c) => c.deps,
                                            _ => None,
                                        };
                                        Step::Descend(dep, child_deps)
                                    }
                                }
                            } else if (df & F_PENDING) != 0 {
                                let child_deps = match &dn.kind {
                                    NodeKind::Computed(c) => c.deps,
                                    _ => None,
                                };
                                Step::Descend(dep, child_deps)
                            } else {
                                Step::Next(nx)
                            }
                        }
                        None => Step::BreakDirty,
                    }
                };

                match step {
                    Step::BreakDirty => {
                        dirty_found = true;
                        break;
                    }
                    Step::UpdateDep(dep, lv, nx) => {
                        dirty = true;
                        self.update_computed(dep)?;
                        let changed = self
                            .inner
                            .borrow()
                            .node(dep)
                            .is_none_or(|n| n.version != lv);
                        if changed {
                            dirty_found = true;
                            break;
                        }
                        l_opt = nx;
                    }
                    Step::Descend(dep, child_deps) => {
                        stk.push(l_idx);
                        cur = dep;
                        l_opt = child_deps;
                    }
                    Step::Next(nx) => {
                        l_opt = nx;
                    }
                }
            }

            if !dirty_found {
                {
                    let mut inner = self.inner.borrow_mut();
                    let root_ver_opt = inner.node(cur).and_then(|cn| match &cn.kind {
                        NodeKind::Computed(c) => c.root_dep.and_then(|rd| {
                            if !dirty
                                && (cn.flags & F_EXTERNAL) == 0
                                && inner.all_deps_match_root(cur, rd)
                            {
                                inner.node(rd).map(|rn| rn.version)
                            } else {
                                None
                            }
                        }),
                        _ => None,
                    });
                    let epoch = inner.computed_disposals;
                    if let Some(cn) = inner.node_mut(cur) {
                        cn.flags &= !F_PENDING;
                        cn.mark = stamp;
                        if let NodeKind::Computed(c) = &mut cn.kind
                            && c.root_dep.is_some()
                        {
                            if let Some(rv) = root_ver_opt {
                                c.root_ver = rv;
                                c.root_epoch = epoch;
                            } else {
                                c.root_dep = None;
                            }
                        }
                    }
                }
                let Some(pl_idx) = stk.pop() else {
                    return Ok(());
                };
                let (parent, nx) = {
                    let inner = self.inner.borrow();
                    let pl = inner.link(pl_idx);
                    (pl.sub, pl.next_dep)
                };
                cur = parent;
                l_opt = nx;
                continue;
            }

            dirty = true;
            while let Some(pl_idx) = stk.pop() {
                let (pc, plv, parent, nx) = {
                    let inner = self.inner.borrow();
                    let pl = inner.link(pl_idx);
                    (pl.dep, pl.ver, pl.sub, pl.next_dep)
                };
                self.update_computed(pc)?;
                let unchanged = self
                    .inner
                    .borrow()
                    .node(pc)
                    .is_some_and(|n| n.version == plv);
                if unchanged {
                    cur = parent;
                    l_opt = nx;
                    continue 'outer;
                }
            }
            return self.update_computed(root);
        }
    }

    fn drain_once(&self, count: &mut usize) {
        enum EffectWork {
            Done,
            Skip,
            Run {
                eff_id: NodeId,
                link_idx: u32,
                target: NodeId,
                target_flags: u16,
            },
        }

        loop {
            let next_hook = {
                let mut inner = self.inner.borrow_mut();
                inner.flush_hooks.pop_front().map(|(_tok, hook)| {
                    inner.drain_phase = 1;
                    hook
                })
            };
            if let Some(hook) = next_hook {
                hook();
                self.inner.borrow_mut().drain_phase = 2;
                continue;
            }

            // Pop next queued effect
            let work = {
                let mut inner = self.inner.borrow_mut();
                let Some(eff_id) = inner.qh else {
                    return;
                };
                let next_idx = inner.node_mut(eff_id).and_then(|n| match &mut n.kind {
                    NodeKind::Effect(ef) => ef.next_queued.take(),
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
                            NodeKind::Effect(ef) => ef.dep_link,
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
                    EffectWork::Skip
                } else if let Some(li) = link_idx {
                    if inner.links[li as usize].is_some() {
                        let target = inner.link(li).dep;
                        let tf = inner.node(target).map_or(0, |n| n.flags);
                        EffectWork::Run {
                            eff_id,
                            link_idx: li,
                            target,
                            target_flags: tf,
                        }
                    } else {
                        EffectWork::Skip
                    }
                } else {
                    EffectWork::Done
                }
            };

            match work {
                EffectWork::Done => return,
                EffectWork::Skip => {}
                EffectWork::Run {
                    eff_id,
                    link_idx,
                    target,
                    target_flags,
                } => {
                    if (target_flags & (F_DIRTY | F_PENDING)) != 0 {
                        let is_user_eff = (target_flags & F_USER_EFFECT) != 0;
                        self.inner.borrow_mut().drain_phase = if is_user_eff { 2 } else { 0 };
                        if let Err(err) = self.pull(target, target_flags) {
                            self.inner.borrow_mut().drain_phase = 2;
                            self.notify_error_instrumentation(
                                match err {
                                    CoreError::Cycle => "cycle",
                                    CoreError::Disposed => "disposed",
                                    CoreError::TypeMismatch => "type_mismatch",
                                },
                                if is_user_eff {
                                    ErrorSource::Effect
                                } else {
                                    ErrorSource::Compute
                                },
                            );
                            continue;
                        }
                        self.inner.borrow_mut().drain_phase = 2;
                    }

                    let invoke = {
                        let mut inner = self.inner.borrow_mut();
                        let disposed = inner
                            .node(eff_id)
                            .is_none_or(|n| (n.flags & F_DISPOSED) != 0);
                        if disposed || inner.links[link_idx as usize].is_none() {
                            None
                        } else {
                            let lv = inner.link(link_idx).ver;
                            let target_info = inner.node(target).and_then(|tn| {
                                if tn.version == lv {
                                    return None;
                                }
                                let val = match &tn.kind {
                                    NodeKind::Atom(a) => Rc::clone(&a.val),
                                    NodeKind::Computed(c) => c.val.clone()?,
                                    NodeKind::Effect(_) => return None,
                                };
                                Some((tn.version, val))
                            });
                            if let Some((tv, val)) = target_info {
                                inner.link_mut(link_idx).ver = tv;
                                let listener = match &inner.node(eff_id).expect("alive").kind {
                                    NodeKind::Effect(ef) => ef.listener.clone(),
                                    _ => return,
                                };
                                listener.map(|listener| (listener, val))
                            } else {
                                None
                            }
                        }
                    };

                    if let Some((listener, val)) = invoke {
                        *count += 1;
                        listener(&*val);
                    }
                }
            }
        }
    }

    pub(crate) fn flush_scope(&self) {
        let (prev_sub, prev_dp) = {
            let mut inner = self.inner.borrow_mut();
            inner.batch_depth += 1;
            let ps = inner.active_sub.take();
            let pdp = inner.drain_phase;
            inner.drain_phase = 2;
            (ps, pdp)
        };

        let guard = DropGuard::new((prev_sub, prev_dp), |(ps, pdp)| {
            let mut inner = self.inner.borrow_mut();
            inner.active_sub = ps;
            inner.drain_phase = pdp;
            inner.batch_depth -= 1;
        });
        core::cfg_select! {
            feature = "std" => {
                let mut total_count = 0usize;
                let mut first_panic: Option<Box<dyn Any + Send>> = None;

                loop {
                    let res = std::panic::catch_unwind(core::panic::AssertUnwindSafe(|| {
                        self.drain_once(&mut total_count);
                    }));
                    match res {
                        Ok(()) => break,
                        Err(payload) => {
                            let dp = {
                                let mut inner = self.inner.borrow_mut();
                                let d = inner.drain_phase;
                                inner.drain_phase = 2;
                                d
                            };
                            let msg = payload
                                .downcast_ref::<&str>()
                                .copied()
                                .or_else(|| payload.downcast_ref::<String>().map(String::as_str))
                                .unwrap_or("panic");
                            let source = match dp {
                                0 => ErrorSource::Compute,
                                1 => ErrorSource::FlushHook,
                                _ => ErrorSource::Effect,
                            };
                            // Keep draining siblings even if an error reporter also panics.
                            drop(std::panic::catch_unwind(core::panic::AssertUnwindSafe(|| {
                                self.notify_error_instrumentation(msg, source);
                            })));
                            if first_panic.is_none() {
                                first_panic = Some(payload);
                            }
                            let has_more = {
                                let inner = self.inner.borrow();
                                inner.qh.is_some() || !inner.flush_hooks.is_empty()
                            };
                            if !has_more {
                                break;
                            }
                        }
                    }
                }

                drop(guard);
                self.notify_flush_instrumentation(total_count);

                if let Some(panic_payload) = first_panic {
                    std::panic::resume_unwind(panic_payload);
                }
            }
            _ => {
                let mut count = 0usize;
                self.drain_once(&mut count);
                drop(guard);
                self.notify_flush_instrumentation(count);
            }
        }
    }

    // -----------------------------------------------------------------------
    // Instrumentation Helpers
    // -----------------------------------------------------------------------

    fn notify_write_instrumentation(
        &self,
        id: NodeId,
        prev_base: &AnyVal,
        next_base: &AnyVal,
        prev_base_ver: u64,
    ) {
        let top_capture = self
            .inner
            .borrow()
            .write_captures
            .last()
            .map(|(_, f)| Rc::clone(f));
        if let Some(cap) = top_capture {
            cap(id, prev_base, next_base, prev_base_ver);
            return;
        }
        let callbacks: Vec<WriteCaptureFn> = self
            .inner
            .borrow()
            .inst_entries
            .iter()
            .filter_map(|e| e.hooks.on_write.as_ref().map(Rc::clone))
            .collect();
        for cb in callbacks {
            cb(id, prev_base, next_base, prev_base_ver);
        }
    }

    fn notify_compute_instrumentation(&self, id: NodeId, val: &AnyVal, changed: bool, ver: u64) {
        let callbacks: Vec<Rc<dyn Fn(NodeId, &AnyVal, bool, u64)>> = self
            .inner
            .borrow()
            .inst_entries
            .iter()
            .filter_map(|e| e.hooks.on_compute.as_ref().map(Rc::clone))
            .collect();
        for cb in callbacks {
            cb(id, val, changed, ver);
        }
    }

    fn notify_flush_instrumentation(&self, effect_count: usize) {
        let callbacks: Vec<Rc<dyn Fn(usize)>> = self
            .inner
            .borrow()
            .inst_entries
            .iter()
            .filter_map(|e| e.hooks.on_flush.as_ref().map(Rc::clone))
            .collect();
        for cb in callbacks {
            cb(effect_count);
        }
    }

    fn notify_error_instrumentation(&self, msg: &str, source: ErrorSource) {
        let callbacks: Vec<Rc<dyn Fn(&str, ErrorSource)>> = self
            .inner
            .borrow()
            .inst_entries
            .iter()
            .filter_map(|e| e.hooks.on_error.as_ref().map(Rc::clone))
            .collect();
        for cb in callbacks {
            cb(msg, source);
        }
    }

    // -----------------------------------------------------------------------
    // Internal Extension Slot Implementations (for `crate::internal`)
    // -----------------------------------------------------------------------

    pub(crate) fn ensure_atom_ext_impl(&self, id: NodeId) -> Result<(), CoreError> {
        let mut inner = self.inner.borrow_mut();
        let n = inner.node_mut(id).ok_or(CoreError::Disposed)?;
        let ver = n.version;
        match &mut n.kind {
            NodeKind::Atom(a) => {
                if a.ext.is_none() {
                    a.ext = Some(AtomExt {
                        base_val: Rc::clone(&a.val),
                        base_ver: ver,
                        key: None,
                        intents: Vec::new(),
                    });
                }
                Ok(())
            }
            _ => Err(CoreError::Disposed),
        }
    }

    pub(crate) fn get_committed_val_impl(&self, id: NodeId) -> Result<AnyVal, CoreError> {
        let inner = self.inner.borrow();
        let n = inner.node(id).ok_or(CoreError::Disposed)?;
        match &n.kind {
            NodeKind::Atom(a) => Ok(match &a.ext {
                Some(ext) => Rc::clone(&ext.base_val),
                None => Rc::clone(&a.val),
            }),
            _ => Err(CoreError::Disposed),
        }
    }

    pub(crate) fn get_committed_ver_impl(&self, id: NodeId) -> Result<u64, CoreError> {
        let inner = self.inner.borrow();
        let n = inner.node(id).ok_or(CoreError::Disposed)?;
        match &n.kind {
            NodeKind::Atom(a) => Ok(match &a.ext {
                Some(ext) => ext.base_ver,
                None => n.version,
            }),
            _ => Err(CoreError::Disposed),
        }
    }

    pub(crate) fn get_effective_val_and_ver_impl(
        &self,
        id: NodeId,
    ) -> Result<(AnyVal, u64), CoreError> {
        let inner = self.inner.borrow();
        let n = inner.node(id).ok_or(CoreError::Disposed)?;
        match &n.kind {
            NodeKind::Atom(a) => Ok((Rc::clone(&a.val), n.version)),
            _ => Err(CoreError::Disposed),
        }
    }

    pub(crate) fn push_layer_intent_impl(
        &self,
        id: NodeId,
        record: LayerIntentRecord,
    ) -> Result<(), CoreError> {
        self.ensure_atom_ext_impl(id)?;
        let seq = record.layer_seq;
        let target_updater = Rc::clone(&record.updater);
        {
            let mut inner = self.inner.borrow_mut();
            let n = inner.node_mut(id).ok_or(CoreError::Disposed)?;
            match &mut n.kind {
                NodeKind::Atom(a) => {
                    let ext = a.ext.as_mut().expect("ensured above");
                    let mut idx = ext.intents.len();
                    while idx > 0 && ext.intents[idx - 1].layer_seq > seq {
                        idx -= 1;
                    }
                    ext.intents.insert(idx, record);
                }
                _ => return Err(CoreError::Disposed),
            }
        }

        // Only roll back the newly inserted intent if folding intents itself panics before
        // `atom.val` is updated. Once folding succeeds, keep the intent installed so a panic in
        // a downstream subscriber still reverts cleanly via `OptimisticLayer::revert`.
        let guard = DropGuard::new(target_updater, |target| {
            let mut inner = self.inner.borrow_mut();
            if let Some(n) = inner.node_mut(id)
                && let NodeKind::Atom(a) = &mut n.kind
                && let Some(ext) = a.ext.as_mut()
                && let Some(pos) = ext
                    .intents
                    .iter()
                    .rposition(|rec| Rc::ptr_eq(&rec.updater, &target))
            {
                ext.intents.remove(pos);
            }
        });
        let next_eff = self.fold_atom_intents_impl(id)?;
        DropGuard::dismiss(guard);
        self.apply_atom_effective_value(id, next_eff);
        Ok(())
    }

    fn fold_atom_intents_impl(&self, id: NodeId) -> Result<AnyVal, CoreError> {
        let (mut val, intents) = {
            let inner = self.inner.borrow();
            let n = inner.node(id).ok_or(CoreError::Disposed)?;
            match &n.kind {
                NodeKind::Atom(a) => match &a.ext {
                    Some(ext) => (Rc::clone(&ext.base_val), ext.intents.clone()),
                    None => return Ok(Rc::clone(&a.val)),
                },
                _ => return Err(CoreError::Disposed),
            }
        };

        for rec in &intents {
            val = (rec.updater)(&*val);
        }
        Ok(val)
    }

    pub(crate) fn strip_layer_intents_impl(&self, id: NodeId, layer_seq: u64) {
        let mut inner = self.inner.borrow_mut();
        if let Some(n) = inner.node_mut(id)
            && let NodeKind::Atom(a) = &mut n.kind
            && let Some(ext) = a.ext.as_mut()
        {
            ext.intents.retain(|rec| rec.layer_seq != layer_seq);
        }
    }

    pub(crate) fn recompute_atom_effective_value_impl(&self, id: NodeId) -> Result<(), CoreError> {
        let has_ext = {
            let inner = self.inner.borrow();
            let n = inner.node(id).ok_or(CoreError::Disposed)?;
            match &n.kind {
                NodeKind::Atom(a) => a.ext.is_some(),
                _ => return Err(CoreError::Disposed),
            }
        };
        if !has_ext {
            return Ok(());
        }
        let val = self.fold_atom_intents_impl(id)?;
        self.apply_atom_effective_value(id, val);
        Ok(())
    }

    pub(crate) fn write_atom_base_raw_impl(&self, id: NodeId, next_base: AnyVal) {
        self.with_draft_impl(None, || {
            self.set_raw(id, next_base);
        });
    }

    pub(crate) fn restore_atom_snapshot_impl(
        &self,
        id: NodeId,
        prev_base: AnyVal,
        prev_base_ver: u64,
        prev_eff: &AnyVal,
        prev_eff_ver: u64,
    ) {
        let (has_ext, eq, cur_eff, cur_base, intents) = {
            let inner = self.inner.borrow();
            let Some(n) = inner.node(id) else {
                return;
            };
            match &n.kind {
                NodeKind::Atom(a) => {
                    let eq = a.eq.clone();
                    let cur_eff = Rc::clone(&a.val);
                    if let Some(ext) = &a.ext {
                        (
                            true,
                            eq,
                            cur_eff,
                            Rc::clone(&ext.base_val),
                            ext.intents.clone(),
                        )
                    } else {
                        (false, eq, cur_eff, Rc::clone(&a.val), Vec::new())
                    }
                }
                _ => return,
            }
        };

        if !has_ext {
            if values_equal(&eq, &cur_eff, &prev_base) {
                self.inner
                    .borrow_mut()
                    .sync_rollback_effects(id, prev_base_ver);
                return;
            }
            let should_flush = {
                let mut inner = self.inner.borrow_mut();
                let subs_head = match inner.node_mut(id) {
                    Some(n) => {
                        if let NodeKind::Atom(a) = &mut n.kind {
                            a.val = prev_base;
                        }
                        n.version += 1;
                        n.subs_head
                    }
                    None => return,
                };
                inner.sync_rollback_effects(id, prev_base_ver);
                if let Some(head) = subs_head {
                    inner.propagate(id, head);
                }
                inner.batch_depth == 0 && inner.qh.is_some()
            };
            if should_flush {
                self.flush_scope();
            }
            return;
        }

        let base_same = values_equal(&eq, &cur_base, &prev_base);
        if !base_same
            && let Some(n) = self.inner.borrow_mut().node_mut(id)
            && let NodeKind::Atom(a) = &mut n.kind
            && let Some(ext) = a.ext.as_mut()
        {
            ext.base_val = Rc::clone(&prev_base);
            ext.base_ver += 1;
        }

        let mut next_eff = prev_base;
        for rec in &intents {
            next_eff = (rec.updater)(&*next_eff);
        }

        let same_as_pre_settle = values_equal(&eq, prev_eff, &next_eff);
        if same_as_pre_settle {
            let same_as_cur = values_equal(&eq, &cur_eff, &next_eff);
            let mut inner = self.inner.borrow_mut();
            let subs_head = match inner.node_mut(id) {
                Some(n) => {
                    if same_as_cur {
                        None
                    } else {
                        if let NodeKind::Atom(a) = &mut n.kind {
                            a.val = next_eff;
                        }
                        n.version += 1;
                        n.subs_head
                    }
                }
                None => return,
            };
            inner.sync_rollback_effects(id, prev_eff_ver);
            if let Some(head) = subs_head {
                inner.propagate(id, head);
            }
            return;
        }

        self.apply_atom_effective_value(id, next_eff);
    }

    pub(crate) fn with_draft_impl<R>(
        &self,
        draft: Option<Rc<dyn DraftInterceptor>>,
        f: impl FnOnce() -> R,
    ) -> R {
        let prev = core::mem::replace(&mut self.inner.borrow_mut().draft, draft);
        let _guard = DropGuard::new(prev, |p| {
            self.inner.borrow_mut().draft = p;
        });
        f()
    }

    pub(crate) fn eval_computed_for_draft_impl(
        &self,
        id: NodeId,
        draft: Rc<dyn DraftInterceptor>,
    ) -> Result<AnyVal, CoreError> {
        let (prev_sub, prev_draft, compute_fn, prev_val) = {
            let mut inner = self.inner.borrow_mut();
            let pf = match inner.node(id) {
                Some(n) if matches!(n.kind, NodeKind::Computed(_)) => n.flags,
                _ => return Err(CoreError::Disposed),
            };
            if (pf & F_RECURSED_CHECK) != 0 {
                return Err(CoreError::Cycle);
            }
            let prev_sub = inner.active_sub.take();
            let prev_draft = inner.draft.replace(draft);
            let n = inner.node_mut(id).expect("checked alive");
            n.flags |= F_RECURSED_CHECK;
            match &n.kind {
                NodeKind::Computed(c) => (
                    prev_sub,
                    prev_draft,
                    Rc::clone(&c.compute_fn),
                    c.val.clone(),
                ),
                _ => return Err(CoreError::Disposed),
            }
        };

        let _guard = DropGuard::new((prev_sub, prev_draft), |(ps, pd)| {
            let mut inner = self.inner.borrow_mut();
            inner.active_sub = ps;
            inner.draft = pd;
            if let Some(n) = inner.node_mut(id) {
                n.flags &= !F_RECURSED_CHECK;
            }
        });
        let cx = EvalContext {
            scope: self,
            tracking: false,
        };
        Ok(compute_fn(&cx, prev_val.as_deref()))
    }

    pub(crate) fn poll_external_if_needed_impl(&self, id: NodeId) {
        let poll = {
            let inner = self.inner.borrow();
            inner.node(id).and_then(|n| {
                if (n.flags & F_EXTERNAL) != 0
                    && let NodeKind::Atom(a) = &n.kind
                {
                    return a.external_poll.clone();
                }
                None
            })
        };
        if let Some(p) = poll {
            self.with_draft_impl(None, || {
                self.untracked(|| p(self));
            });
        }
    }

    pub(crate) fn is_external_node_impl(&self, id: NodeId) -> bool {
        self.inner
            .borrow()
            .node(id)
            .is_some_and(|n| (n.flags & F_EXTERNAL) != 0)
    }

    pub(crate) fn alloc_token_impl(&self) -> u64 {
        self.inner.borrow_mut().alloc_token()
    }

    pub(crate) fn schedule_flush_hook_impl(&self, token: u64, hook: Rc<dyn Fn()>) {
        let should_flush = {
            let mut inner = self.inner.borrow_mut();
            if !inner.flush_hooks.iter().any(|(t, _)| *t == token) {
                inner.flush_hooks.push_back((token, hook));
            }
            inner.batch_depth == 0
        };
        if should_flush {
            self.flush_scope();
        }
    }

    pub(crate) fn remove_flush_hook_impl(&self, token: u64) {
        self.inner
            .borrow_mut()
            .flush_hooks
            .retain(|(t, _)| *t != token);
    }

    pub(crate) fn register_keyed_atom_impl(&self, key: &str, id: NodeId) {
        let buffered = {
            let mut inner = self.inner.borrow_mut();
            let expected_tid = inner.node(id).and_then(|n| match &n.kind {
                NodeKind::Atom(a) => Some((*a.val).type_id()),
                _ => None,
            });
            if expected_tid.is_none() {
                return;
            }
            if let Some(prev_key) = inner.keyed_rev.insert(id, String::from(key))
                && prev_key != key
                && inner.keyed.get(&prev_key) == Some(&id)
            {
                inner.keyed.remove(&prev_key);
            }
            if let Some(old_id) = inner.keyed.insert(String::from(key), id)
                && old_id != id
            {
                inner.keyed_rev.remove(&old_id);
                if let Some(old_n) = inner.node_mut(old_id)
                    && let NodeKind::Atom(old_a) = &mut old_n.kind
                    && let Some(old_ext) = old_a.ext.as_mut()
                    && old_ext.key.as_deref() == Some(key)
                {
                    old_ext.key = None;
                }
            }
            if let Some(n) = inner.node_mut(id)
                && let NodeKind::Atom(a) = &mut n.kind
                && let Some(ext) = a.ext.as_mut()
            {
                ext.key = Some(String::from(key));
            }
            match inner.hydrated.get(key) {
                Some(hv) if Some((**hv).type_id()) == expected_tid => inner.hydrated.remove(key),
                _ => None,
            }
        };
        if let Some(val) = buffered {
            self.write_atom_base_raw_impl(id, val);
        }
    }

    pub(crate) fn buffer_hydrated_value_impl(&self, key: String, val: AnyVal) {
        self.inner.borrow_mut().hydrated.insert(key, val);
    }

    pub(crate) fn delete_hydrated_key_impl(&self, key: &str) {
        self.inner.borrow_mut().hydrated.remove(key);
    }

    pub(crate) fn find_keyed_atom_impl(&self, key: &str) -> Option<NodeId> {
        self.inner.borrow().keyed.get(key).copied()
    }

    pub(crate) fn find_atom_key_impl(&self, id: NodeId) -> Option<String> {
        let inner = self.inner.borrow();
        if let Some(k) = inner.keyed_rev.get(&id) {
            return Some(k.clone());
        }
        if let Some(NodeKind::Atom(a)) = inner.node(id).map(|n| &n.kind)
            && let Some(ext) = &a.ext
            && let Some(k) = &ext.key
            && inner.keyed.get(k) == Some(&id)
        {
            return Some(k.clone());
        }
        None
    }

    pub(crate) fn is_node_alive_impl(&self, id: NodeId) -> bool {
        self.inner.borrow().node(id).is_some()
    }

    pub(crate) fn keyed_atoms_impl(&self) -> Vec<(String, NodeId)> {
        self.inner
            .borrow()
            .keyed
            .iter()
            .map(|(k, &v)| (k.clone(), v))
            .collect()
    }

    pub(crate) fn push_write_capture_impl(&self, token: u64, capture: WriteCaptureFn) {
        self.inner
            .borrow_mut()
            .write_captures
            .push((token, capture));
    }

    pub(crate) fn pop_write_capture_impl(&self, token: u64) {
        let mut inner = self.inner.borrow_mut();
        if let Some(pos) = inner.write_captures.iter().rposition(|(t, _)| *t == token) {
            inner.write_captures.remove(pos);
        }
    }

    pub(crate) fn should_forward_captured_write_impl(&self) -> bool {
        let inner = self.inner.borrow();
        inner.write_captures.len() > 1
            || inner
                .inst_entries
                .iter()
                .any(|e| e.hooks.on_write.is_some())
    }

    pub(crate) fn emit_captured_write_impl(
        &self,
        id: NodeId,
        prev_base: &AnyVal,
        next_base: &AnyVal,
        prev_base_ver: u64,
    ) {
        self.notify_write_instrumentation(id, prev_base, next_base, prev_base_ver);
    }

    pub(crate) fn register_instrumentation_impl(&self, hooks: ScopeInstrumentation) -> HookGuard {
        let token = {
            let mut inner = self.inner.borrow_mut();
            let tok = inner.alloc_token();
            inner.inst_entries.push(InstEntry { token: tok, hooks });
            tok
        };
        let weak_sc = self.downgrade();
        HookGuard::from_cancel(Box::new(move || {
            let Some(sc) = weak_sc.upgrade() else {
                return;
            };
            sc.inner
                .borrow_mut()
                .inst_entries
                .retain(|e| e.token != token);
        }))
    }

    pub(crate) fn create_external_signal_impl<T: 'static>(
        &self,
        initial: T,
        equals: Option<TypedEqFn<T>>,
        poll: ExternalPollFn,
        on_watched: Option<WatchedCallback>,
        on_unwatched: Option<UnwatchedCallback>,
    ) -> Computed<T> {
        let eq = match equals {
            Some(f) => wrap_typed_eq(f),
            None => ptr_only_eq(),
        };
        let mut inner = self.inner.borrow_mut();
        let id = inner.alloc_node(Node {
            flags: F_IS_ATOM | F_HAS_VALUE | F_EXTERNAL,
            version: 0,
            mark: 0,
            subs_head: None,
            subs_tail: None,
            kind: NodeKind::Atom(AtomData {
                val: Rc::new(initial),
                eq,
                ext: None,
                external_poll: Some(poll),
            }),
        });
        if on_watched.is_some() || on_unwatched.is_some() {
            let tok = inner.alloc_token();
            inner.add_hook_entry(id, tok, on_watched, on_unwatched);
        }
        Computed::from_id(id)
    }

    pub(crate) fn update_external_silent_impl(&self, id: NodeId, next_val: AnyVal) -> bool {
        let (prev_val, eq) = {
            let inner = self.inner.borrow();
            let Some(n) = inner.node(id) else {
                return false;
            };
            match &n.kind {
                NodeKind::Atom(a) => (Rc::clone(&a.val), a.eq.clone()),
                _ => return false,
            }
        };
        if values_equal(&eq, &prev_val, &next_val) {
            return false;
        }
        let mut inner = self.inner.borrow_mut();
        if let Some(n) = inner.node_mut(id)
            && let NodeKind::Atom(a) = &mut n.kind
        {
            a.val = next_val;
            n.version += 1;
            return true;
        }
        false
    }

    pub(crate) fn emit_external_impl(&self, id: NodeId, next_val: AnyVal) -> bool {
        let (prev_val, eq) = {
            let inner = self.inner.borrow();
            let Some(n) = inner.node(id) else {
                return false;
            };
            match &n.kind {
                NodeKind::Atom(a) => (Rc::clone(&a.val), a.eq.clone()),
                _ => return false,
            }
        };
        if values_equal(&eq, &prev_val, &next_val) {
            return false;
        }
        let should_flush = self.inner.borrow_mut().emit_atom_inner(id, next_val);
        if should_flush {
            self.flush_scope();
        }
        true
    }

    pub(crate) fn propagate_external_impl(&self, id: NodeId) {
        let mut inner = self.inner.borrow_mut();
        if let Some(head) = inner.node(id).and_then(|n| n.subs_head) {
            inner.propagate(id, head);
        }
    }

    pub(crate) fn batch_depth_impl(&self) -> i32 {
        self.inner.borrow().batch_depth
    }

    pub(crate) fn dep_link_count_impl(&self, id: NodeId) -> usize {
        let inner = self.inner.borrow();
        let mut cur = match inner.node(id).map(|n| &n.kind) {
            Some(NodeKind::Computed(c)) => c.deps,
            _ => return 0,
        };
        let mut n = 0;
        while let Some(l_idx) = cur {
            n += 1;
            cur = inner.link(l_idx).next_dep;
        }
        n
    }

    pub(crate) fn sub_link_count_impl(&self, id: NodeId) -> usize {
        let inner = self.inner.borrow();
        let mut cur = inner.node(id).and_then(|n| n.subs_head);
        let mut n = 0;
        while let Some(l_idx) = cur {
            n += 1;
            cur = inner.link(l_idx).next_sub;
        }
        n
    }

    pub(crate) fn is_watching_impl(&self, id: NodeId) -> bool {
        self.inner
            .borrow()
            .node(id)
            .is_some_and(|n| (n.flags & F_WATCHING) != 0)
    }

    pub(crate) fn is_unwatched_impl(&self, id: NodeId) -> bool {
        self.inner
            .borrow()
            .node(id)
            .is_some_and(|n| (n.flags & F_UNWATCHED) != 0)
    }

    pub(crate) fn node_version_impl(&self, id: NodeId) -> u64 {
        self.inner.borrow().node(id).map_or(0, |n| n.version)
    }

    pub(crate) fn has_atom_ext_impl(&self, id: NodeId) -> bool {
        self.inner.borrow().node(id).is_some_and(|n| match &n.kind {
            NodeKind::Atom(a) => a.ext.is_some(),
            _ => false,
        })
    }

    pub(crate) fn report_error_impl(&self, message: &str, source: ErrorSource) {
        self.notify_error_instrumentation(message, source);
    }

    pub(crate) fn with_hydrating_impl<R>(&self, f: impl FnOnce() -> R) -> R {
        let prev = {
            let mut inner = self.inner.borrow_mut();
            let p = inner.hydrating;
            inner.hydrating = true;
            p
        };
        let _guard = DropGuard::new(prev, |p| {
            self.inner.borrow_mut().hydrating = p;
        });
        f()
    }

    pub(crate) fn is_hydrating_impl(&self) -> bool {
        self.inner.borrow().hydrating
    }

    pub(crate) fn get_or_init_ext_impl<E: 'static>(&self, init: impl FnOnce() -> E) -> Rc<E> {
        let tid = core::any::TypeId::of::<E>();
        {
            let inner = self.inner.borrow();
            if let Some(ext) = inner.extensions.as_ref().and_then(|m| m.get(&tid)) {
                return Rc::clone(ext)
                    .downcast::<E>()
                    .expect("scope extension type mismatch");
            }
        }
        let created = Rc::new(init());
        let any_val: AnyVal = created;
        let mut inner = self.inner.borrow_mut();
        let map = inner.extensions.get_or_insert_with(BTreeMap::new);
        let entry = map.entry(tid).or_insert(any_val);
        Rc::clone(entry)
            .downcast::<E>()
            .expect("scope extension type mismatch")
    }
}
