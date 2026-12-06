//! Exact incremental filtered + sorted Top-K collection backed by a 2-level
//! Chunked Sorted Block Index with deterministic key tie-breaking and `O(1)`
//! Top-K boundary pruning.
//!
//! - Zero runtime dependencies
//! - `#![forbid(unsafe_code)]`
//! - `#![no_std]` with `alloc`

#![no_std]

extern crate alloc;

mod collection;
mod keyed_collection;

pub use collection::{
    AcceptAll, BySortKey, CachedSortKey, Collection, ItemFilter, NoSortKey, SortKey, TopKViewId,
};
pub use keyed_collection::KeyedCollection;

#[cfg(test)]
mod tests;

#[cfg(all(doctest, feature = "std"))]
#[doc = include_str!("../README.md")]
mod readme_doctests {}
