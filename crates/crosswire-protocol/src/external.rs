use alloc::boxed::Box;
use alloc::rc::Rc;
use core::cell::Cell;
use core::mem::DropGuard;

use crosswire_core::internal::{create_external_signal, emit_external, update_external_silent};
use crosswire_core::{CleanupFn, Computed, Scope, ScopeMode};

/// Pull+push adapter for connecting external engines (CRDTs, SQLite/queries, Worker/WASM views,
/// network feeds) into [`Scope`] as first-class `F_EXTERNAL` reactive signals.
pub trait ExternalSource<T: 'static>: 'static {
    /// Returns the latest snapshot synchronously.
    fn get_snapshot(&self) -> T;

    /// Subscribes to external push updates, returning a cleanup closure invoked when unwatched.
    fn subscribe(&self, on_update: Box<dyn Fn(T)>) -> CleanupFn;
}

/// Wraps an [`ExternalSource<T>`] as a first-class reactive [`Computed<T>`] using `T::eq`.
///
/// - **Unwatched:** polls `get_snapshot()` fresh on every read (and propagates `F_EXTERNAL` to
///   downstream computeds and STM `Draft::commit_verified`).
/// - **Watched:** lazily subscribes on `0 -> 1` listeners, pushes deltas cleanly, ignores stale
///   callbacks after unsubscribe, and unsubscribes on `1 -> 0`.
/// - **SSR mode:** never attaches external listeners; reads fresh snapshots only.
pub fn from_external_source<T, S>(scope: &Scope, source: S) -> Computed<T>
where
    T: PartialEq + 'static,
    S: ExternalSource<T>,
{
    from_external_source_with_eq(scope, source, |a, b| a == b)
}

/// Wraps an [`ExternalSource<T>`] with a custom equality comparator.
pub fn from_external_source_with_eq<T, S, EqF>(scope: &Scope, source: S, equals: EqF) -> Computed<T>
where
    T: 'static,
    S: ExternalSource<T>,
    EqF: Fn(&T, &T) -> bool + 'static,
{
    let src = Rc::new(source);
    let initial = scope.untracked(|| src.get_snapshot());
    let live = Rc::new(Cell::new(false));
    let id_cell: Rc<Cell<Option<crosswire_core::NodeId>>> = Rc::new(Cell::new(None));

    let poll_src = Rc::clone(&src);
    let poll_live = Rc::clone(&live);
    let poll_id = Rc::clone(&id_cell);
    let poll = Rc::new(move |sc: &Scope| {
        if poll_live.get() {
            return;
        }
        if let Some(id) = poll_id.get() {
            let snap = poll_src.get_snapshot();
            update_external_silent(sc, id, snap);
        }
    });

    let watch_src = Rc::clone(&src);
    let watch_live = Rc::clone(&live);
    let watch_id = Rc::clone(&id_cell);
    let sc_watch = scope.downgrade();
    let on_watched = Rc::new(move || -> Option<CleanupFn> {
        let sc_now = sc_watch.upgrade()?;
        if sc_now.mode() == ScopeMode::Ssr {
            return None;
        }
        let id = watch_id.get()?;
        let active = Rc::new(Cell::new(true));
        let reset = DropGuard::new((), |()| {
            active.set(false);
            watch_live.set(false);
        });
        watch_live.set(true);

        let active_cb = Rc::clone(&active);
        let sc_cb = sc_watch.clone();
        let unsub = watch_src.subscribe(Box::new(move |next: T| {
            if !active_cb.get() {
                return;
            }
            if let Some(sc) = sc_cb.upgrade() {
                emit_external(&sc, id, next);
            }
        }));
        let snap = watch_src.get_snapshot();
        update_external_silent(&sc_now, id, snap);

        DropGuard::dismiss(reset);
        let live_clean = Rc::clone(&watch_live);
        Some(Box::new(move || {
            active.set(false);
            live_clean.set(false);
            unsub();
        }))
    });

    let eq_rc: Rc<dyn Fn(&T, &T) -> bool> = Rc::new(equals);
    let comp = create_external_signal(scope, initial, Some(eq_rc), poll, Some(on_watched), None);
    id_cell.set(Some(comp.id()));
    comp
}
