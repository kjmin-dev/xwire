//! Zero-global scoped push-pull reactive arena for Rust.
//!
//! - Zero runtime dependencies
//! - `#![forbid(unsafe_code)]`
//! - `#![no_std]` with `alloc` (`std` + `sync` enabled by default)

#![cfg_attr(not(feature = "std"), no_std)]

extern crate alloc;

mod changes;
mod flags;
pub mod internal;
mod owner;
mod scope;
#[cfg(feature = "sync")]
mod sync;
mod types;

pub use changes::Changes;
pub use owner::Owner;
pub use scope::{EvalContext, Scope, WeakScope};
#[cfg(feature = "sync")]
pub use sync::{
    SyncAtom, SyncAtomOptions, SyncCleanupFn, SyncComputed, SyncComputedOptions, SyncEvalContext,
    SyncHookGuard, SyncScope, SyncSignal, SyncSubscription, WeakSyncScope,
};
pub use types::{
    Atom, AtomOptions, CleanupFn, Computed, ComputedOptions, CoreError, ErrorSource, HookGuard,
    NodeId, ScopeMode, Signal, Subscription,
};
#[cfg(feature = "sync")]
pub use {changes::SyncChanges, owner::SyncOwner};

#[cfg(test)]
mod tests;

#[cfg(all(doctest, feature = "std"))]
#[doc = include_str!("../README.md")]
mod readme_doctests {}
