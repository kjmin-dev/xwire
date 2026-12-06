//! Field expansion helper used by `#[derive(ReactiveStore)]`.
//!
//! Delegating field parsing to `macro_rules!` lets `rustc` handle nested generics, attributes,
//! visibility, raw identifiers, associated types, and trailing commas without external proc-macro
//! parser dependencies.
#[doc(hidden)]
#[macro_export]
macro_rules! __derive_reactive_store {
    ($struct_vis:vis $name:ident $store_name:ident { $($(#[$attr:meta])* $vis:vis $field:ident : $ty:ty),* $(,)? }) => {
        #[doc = concat!("Fine-grained reactive store for [`", stringify!($name), "`].")]
        #[derive(::core::fmt::Debug, ::core::clone::Clone, ::core::marker::Copy)]
        $struct_vis struct $store_name {
            $(
                #[doc = concat!("Reactive atom for the `", stringify!($field), "` field.")]
                $vis $field: $crate::Atom<$ty>,
            )*
        }

        impl $store_name {
            /// Allocates per-field reactive atoms from an initial struct snapshot.
            pub fn new(scope: &$crate::Scope, init: $name) -> Self {
                let _ = scope;
                Self {
                    $(
                        $field: scope.atom(init.$field),
                    )*
                }
            }

            /// Reads and clones every field into a plain struct snapshot.
            pub fn snapshot(&self, scope: &$crate::Scope) -> $name {
                let _ = scope;
                $name {
                    $(
                        $field: scope.get(self.$field),
                    )*
                }
            }

            /// Updates all fields inside a single reactive batch.
            pub fn patch(&self, scope: &$crate::Scope, next: $name) {
                scope.batch(|| {
                    $(
                        scope.set(self.$field, next.$field);
                    )*
                });
            }
        }
    };
}
