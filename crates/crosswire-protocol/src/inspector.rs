use alloc::rc::Rc;
use alloc::string::String;

use crosswire_core::internal::{
    AnyVal, ScopeInstrumentation, find_atom_key, register_instrumentation,
};
use crosswire_core::{ErrorSource, HookGuard, NodeId, Scope};

/// Trace event emitted when a committed atom write occurs.
#[derive(Clone)]
pub struct WriteTraceEvent {
    /// Target atom node identifier.
    pub target: NodeId,
    /// Optional registered hydration/sync key.
    pub key: Option<String>,
    /// Previous committed base value.
    pub prev_value: AnyVal,
    /// New committed base value.
    pub next_value: AnyVal,
    /// New committed base version.
    pub version: u64,
}

impl core::fmt::Debug for WriteTraceEvent {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        f.debug_struct("WriteTraceEvent")
            .field("target", &self.target)
            .field("key", &self.key)
            .field("version", &self.version)
            .finish_non_exhaustive()
    }
}

/// Trace event emitted after a computed recalculates.
#[derive(Clone)]
pub struct ComputeTraceEvent {
    /// Target computed node identifier.
    pub target: NodeId,
    /// Latest computed value.
    pub value: AnyVal,
    /// Whether the computed value changed relative to its previous value.
    pub changed: bool,
    /// Current version of the computed node.
    pub version: u64,
}

impl core::fmt::Debug for ComputeTraceEvent {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        f.debug_struct("ComputeTraceEvent")
            .field("target", &self.target)
            .field("changed", &self.changed)
            .field("version", &self.version)
            .finish_non_exhaustive()
    }
}

/// Trace event emitted when a scope flush completes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FlushTraceEvent {
    /// Number of subscriber callbacks invoked during the flush.
    pub effect_count: usize,
}

/// Multiplexed observer callbacks for tracing reactive graphs with zero idle cost.
#[derive(Default)]
pub struct InspectorHook {
    /// Invoked on committed atom writes.
    pub on_write: Option<Rc<dyn Fn(&WriteTraceEvent)>>,
    /// Invoked on computed evaluations.
    pub on_compute: Option<Rc<dyn Fn(&ComputeTraceEvent)>>,
    /// Invoked on scope flush completion.
    pub on_flush: Option<Rc<dyn Fn(&FlushTraceEvent)>>,
    /// Invoked when an error or panic occurs during compute, flush hook, or effect execution.
    pub on_error: Option<Rc<dyn Fn(&str, ErrorSource)>>,
}

impl core::fmt::Debug for InspectorHook {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        f.debug_struct("InspectorHook")
            .field("on_write", &self.on_write.is_some())
            .field("on_compute", &self.on_compute.is_some())
            .field("on_flush", &self.on_flush.is_some())
            .field("on_error", &self.on_error.is_some())
            .finish()
    }
}

/// Attaches an [`InspectorHook`] to `scope`, returning an RAII [`HookGuard`] that detaches on
/// `Drop`.
pub fn attach_inspector(scope: &Scope, inspector: InspectorHook) -> HookGuard {
    let sc = scope.downgrade();
    let hooks = ScopeInstrumentation {
        on_write: inspector.on_write.map(|cb| {
            let f: crosswire_core::internal::WriteCaptureFn = Rc::new(
                move |target: NodeId, prev_base: &AnyVal, next_base: &AnyVal, prev_ver: u64| {
                    let key = sc.upgrade().and_then(|s| find_atom_key(&s, target));
                    let ev = WriteTraceEvent {
                        target,
                        key,
                        prev_value: Rc::clone(prev_base),
                        next_value: Rc::clone(next_base),
                        version: prev_ver + 1,
                    };
                    cb(&ev);
                },
            );
            f
        }),
        on_compute: inspector.on_compute.map(|cb| {
            let f: Rc<dyn Fn(NodeId, &AnyVal, bool, u64)> = Rc::new(
                move |target: NodeId, val: &AnyVal, changed: bool, version: u64| {
                    let ev = ComputeTraceEvent {
                        target,
                        value: Rc::clone(val),
                        changed,
                        version,
                    };
                    cb(&ev);
                },
            );
            f
        }),
        on_flush: inspector.on_flush.map(|cb| {
            let f: Rc<dyn Fn(usize)> = Rc::new(move |effect_count: usize| {
                let ev = FlushTraceEvent { effect_count };
                cb(&ev);
            });
            f
        }),
        on_error: inspector.on_error,
    };

    register_instrumentation(scope, hooks)
}
