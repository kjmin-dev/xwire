//! Open state wire protocols, zero-dependency JSON hydration, [`ExternalSource`],
//! [`SyncBridge`], and [`InspectorHook`] for [`crosswire_core::Scope`].
//!
//! 100% wire-compatible with `@xwire/core/protocol` and `@xwire/core/ssr`.

#![cfg_attr(not(feature = "std"), no_std)]

extern crate alloc;

mod external;
mod inspector;
mod ssr;
mod sync_bridge;
mod wire;

pub use external::{ExternalSource, from_external_source, from_external_source_with_eq};
pub use inspector::{
    ComputeTraceEvent, FlushTraceEvent, InspectorHook, WriteTraceEvent, attach_inspector,
};
pub use ssr::{
    HydratedState, dehydrate, dehydrate_json, hydratable, hydrate, hydrate_json,
    register_hydratable,
};
pub use sync_bridge::{
    PatchOrigin, StatePatch, SyncAdapter, SyncBridge, SyncBridgeOptions, create_sync_bridge,
};
pub use wire::{JsonError, WireCodec, WireError, WireValue};

#[cfg(all(doctest, feature = "std"))]
#[doc = include_str!("../README.md")]
mod readme_doctests {}

#[cfg(test)]
mod tests;
