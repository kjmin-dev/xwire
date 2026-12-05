//! Lexical ownership for dynamic signal graphs.
use alloc::vec::Vec;
use core::mem::DropGuard;

use crate::{Atom, Computed, EvalContext, NodeId, Scope, Signal};
#[cfg(feature = "sync")]
use crate::{SyncAtom, SyncComputed, SyncEvalContext, SyncScope, SyncSignal};

// Both arenas use generational node identities. Drain in reverse allocation order so a
// computed normally disappears before its dependencies. Children borrow their parent,
// making a parent drop (or explicit disposal) while a child is live a compile-time error.
macro_rules! owner {
    ($name:ident, $scope:ident, $signal:ident, $atom:ident, $computed:ident, $context:ident $(, $bound:ident)*) => {
        /// RAII lifetime for a set of nodes in one reactive graph.
        #[derive(Debug)]
        #[must_use = "hold the owner for the lifetime of its nodes"]
        pub struct $name<'a> {
            scope: &'a $scope,
            nodes: Vec<NodeId>,
        }

        impl $scope {
            /// Creates a lexical owner for dynamically allocated nodes in this scope.
            pub const fn owner(&self) -> $name<'_> {
                $name { scope: self, nodes: Vec::new() }
            }
        }

        impl $name<'_> {
            /// Creates an independently disposable child bound to this owner's lifetime.
            pub const fn child(&self) -> $name<'_> {
                self.scope.owner()
            }

            /// Registers an existing scope-bound node for disposal with this owner.
            pub fn track<T: 'static $(+ $bound)*>(&mut self, signal: impl Into<$signal<T>>) {
                self.nodes.push(signal.into().id());
            }

            /// Allocates a writable atom managed by this owner.
            pub fn atom<T: PartialEq + 'static $(+ $bound)*>(&mut self, value: T) -> $atom<T> {
                let atom = self.scope.atom(value);
                self.track(atom);
                atom
            }

            /// Allocates a computed managed by this owner.
            pub fn computed<T: PartialEq + 'static $(+ $bound)*>(
                &mut self, read: impl Fn(&$context<'_>) -> T + 'static $(+ $bound)*,
            ) -> $computed<T> {
                let computed = self.scope.computed(read);
                self.track(computed);
                computed
            }

            /// Releases all currently owned nodes inside a single batch. Safe to call repeatedly.
            pub fn dispose(&mut self) {
                if self.nodes.is_empty() {
                    return;
                }
                let scope = self.scope;
                scope.batch(|| {
                    let drain = |nodes: &mut Vec<NodeId>| {
                        while let Some(id) = nodes.pop() {
                            scope.dispose($signal::<()>::from_id(id));
                        }
                    };
                    // If a user hook unwinds, continue releasing the remaining nodes.
                    let mut guard = DropGuard::new(&mut self.nodes, drain);
                    drain(&mut guard);
                    let _ = DropGuard::dismiss(guard);
                });
            }
        }

        impl Drop for $name<'_> {
            fn drop(&mut self) {
                self.dispose();
            }
        }
    };
}

owner!(Owner, Scope, Signal, Atom, Computed, EvalContext);
#[cfg(feature = "sync")]
owner!(
    SyncOwner,
    SyncScope,
    SyncSignal,
    SyncAtom,
    SyncComputed,
    SyncEvalContext,
    Send,
    Sync
);
