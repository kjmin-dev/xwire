//! Executor-independent asynchronous optimistic transactions.
use core::future::Future;
use zwire_core::Scope;

use crate::OptimisticGuard;

/// Applies optimistic mutations on the first poll and holds their guard across the request.
///
/// A request error or dropped future reverts that layer. On success, the commit callback
/// runs atomically with layer removal and can install the authoritative result.
#[expect(
    clippy::future_not_send,
    reason = "Scope and its optimistic guard are local to a single thread"
)]
pub async fn run_optimistic<T, E>(
    scope: &Scope,
    apply: impl FnOnce(&mut OptimisticGuard),
    request: impl Future<Output = Result<T, E>>,
    commit: impl FnOnce(&T) -> Result<(), E>,
) -> Result<T, E> {
    let mut guard = OptimisticGuard::new(scope);
    apply(&mut guard);
    let response = request.await?;
    guard.try_settle(|| commit(&response))?;
    Ok(response)
}

/// Thread-safe optimistic request with an atomic staged commit.
/// The returned future is `Send` whenever the request and callbacks are `Send`.
#[cfg(feature = "sync")]
pub async fn run_sync_optimistic<T, E: From<crate::DraftError>>(
    scope: &zwire_core::SyncScope,
    apply: impl FnOnce(&mut crate::SyncOptimisticGuard) + Send,
    request: impl Future<Output = Result<T, E>> + Send,
    commit: impl FnOnce(&mut crate::SyncSettlement<'_>, &T) -> Result<(), crate::DraftError> + Send,
) -> Result<T, E> {
    let mut guard = crate::SyncOptimisticGuard::new(scope);
    apply(&mut guard);
    let response = request.await?;
    guard.settle_with(|draft| commit(draft, &response))?;
    Ok(response)
}
