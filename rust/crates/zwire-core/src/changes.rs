//! Executor-independent coalescing signal notifications.
use alloc::rc::Rc;
use core::cell::RefCell;
use core::future::{Future, poll_fn};
use core::task::{Context, Poll, Waker};

use crate::{CoreError, HookGuard, Scope, Signal, Subscription};
#[cfg(feature = "sync")]
use {
    crate::{SyncHookGuard, SyncScope, SyncSignal, SyncSubscription},
    alloc::sync::Arc,
    std::sync::{Mutex, PoisonError},
};

#[derive(Default, Debug)]
struct Notice {
    dirty: bool,
    waker: Option<Waker>,
}

trait State {
    fn with<R>(&self, f: impl FnOnce(&mut Notice) -> R) -> R;

    fn notify(&self) {
        let waker = self.with(|state| {
            state.dirty = true;
            state.waker.take()
        });
        if let Some(waker) = waker {
            waker.wake();
        }
    }

    fn ready(&self, cx: &Context<'_>) -> bool {
        // A custom raw waker can run executor code in clone, drop or wake.
        let mut replacement = Some(cx.waker().clone());
        self.with(|state| {
            if core::mem::take(&mut state.dirty) {
                true
            } else {
                core::mem::swap(&mut state.waker, &mut replacement);
                false
            }
        })
    }
}

impl State for RefCell<Notice> {
    fn with<R>(&self, f: impl FnOnce(&mut Notice) -> R) -> R {
        f(&mut self.borrow_mut())
    }
}

#[cfg(feature = "sync")]
impl State for Mutex<Notice> {
    fn with<R>(&self, f: impl FnOnce(&mut Notice) -> R) -> R {
        f(&mut self.lock().unwrap_or_else(PoisonError::into_inner))
    }
}

macro_rules! stream {
    ($(#[$local:meta])* $name:ident, $scope:ident, $signal:ident, $ref:ident, $cell:ident, $sub:ident, $hook:ident, $read:ident $(, $bound:ident)*) => {
        /// Stream of changed signal snapshots. Writes before the next poll coalesce.
        /// The first item follows the first change after registration.
        ///
        /// Disposing the signal, closing the stream, or using an SSR scope ends the stream.
        /// A failed snapshot read yields its evaluation error.
        #[derive(Debug)]
        #[must_use = "hold the stream to receive changes"]
        pub struct $name<T: 'static $(+ $bound)*> {
            scope: $scope,
            signal: $signal<T>,
            state: $ref<$cell<Notice>>,
            subscription: Option<$sub>,
            lifecycle: Option<$hook>,
        }

        impl $scope {
            /// Subscribes immediately, including before the first future poll.
            pub fn changes<T: 'static $(+ $bound)*>(&self, signal: impl Into<$signal<T>>) -> $name<T> {
                let signal = signal.into();
                let state = $ref::<$cell<Notice>>::default();
                let on_unwatch = $ref::clone(&state);
                // A signal's last watcher is removed during explicit node disposal.
                let lifecycle = self.on_unwatched(signal, move || on_unwatch.notify());
                let on_change = $ref::clone(&state);
                let subscription = self.subscribe(signal, move |_| on_change.notify());
                let active = subscription.is_active();
                $name {
                    scope: self.clone(),
                    signal,
                    state,
                    subscription: active.then_some(subscription),
                    lifecycle: active.then_some(lifecycle),
                }
            }

            /// Waits for a single change. Dropping the future cancels its subscription.
            $(#[$local])*
            pub fn changed<T: 'static $(+ $bound)*, S: Into<$signal<T>>>(&self, signal: S)
                -> impl Future<Output = Option<Result<$ref<T>, CoreError>>> + use<T, S>
            {
                let mut changes = self.changes(signal);
                async move { changes.changed().await }
            }
        }

        impl<T: 'static $(+ $bound)*> $name<T> {
            /// Polls the next snapshot and registers this task for wakeup.
            pub fn poll_next(&mut self, cx: &mut Context<'_>) -> Poll<Option<Result<$ref<T>, CoreError>>> {
                if self.subscription.is_none() {
                    return Poll::Ready(None);
                }
                if !self.state.ready(cx) {
                    return Poll::Pending;
                }
                match self.scope.$read(self.signal) {
                    Err(CoreError::Disposed) => {
                        self.close();
                        Poll::Ready(None)
                    }
                    result => Poll::Ready(Some(result)),
                }
            }

            /// Waits for the next snapshot on any compatible executor.
            $(#[$local])*
            pub async fn changed(&mut self) -> Option<Result<$ref<T>, CoreError>> {
                poll_fn(|cx| self.poll_next(cx)).await
            }

            /// Cancels observation immediately. Safe to call repeatedly.
            pub fn close(&mut self) {
                drop(self.lifecycle.take());
                drop(self.subscription.take());
                let waker = self.state.with(|state| state.waker.take());
                drop(waker);
            }
        }

        impl<T: 'static $(+ $bound)*> Drop for $name<T> {
            fn drop(&mut self) {
                self.close();
            }
        }
    };
}

stream!(
    #[expect(
        clippy::future_not_send,
        reason = "local Scope and Rc snapshots are confined to their executor thread"
    )]
    Changes,
    Scope,
    Signal,
    Rc,
    RefCell,
    Subscription,
    HookGuard,
    try_get_rc
);
#[cfg(feature = "sync")]
stream!(
    SyncChanges,
    SyncScope,
    SyncSignal,
    Arc,
    Mutex,
    SyncSubscription,
    SyncHookGuard,
    try_get_arc,
    Send,
    Sync
);
