//! Field expansion used by the optional derive. The macro matcher lets the compiler
//! parse field types, including nested generic arguments and associated types.
#[doc(hidden)]
#[macro_export]
macro_rules! __derive_wire_codec {
    ($name:ident { $($(#[$attr:meta])* $vis:vis $field:ident : $ty:ty),* $(,)? }) => {
        impl $crate::WireCodec for $name {
            fn to_wire(&self) -> $crate::WireValue {
                $crate::WireValue::object([$(
                    (
                        stringify!($field).trim_start_matches("r#"),
                        <$ty as $crate::WireCodec>::to_wire(&self.$field),
                    ),
                )*])
            }

            fn from_wire(value: &$crate::WireValue)
                -> ::core::result::Result<Self, $crate::WireError> {
                let fields = value.as_object().ok_or(
                    $crate::WireError::TypeMismatch { expected: "Object" }
                )?;
                // Empty structs still require a wire object.
                let _ = fields;
                ::core::result::Result::Ok(Self {
                    $(
                        $field: {
                            let key = stringify!($field).trim_start_matches("r#");
                            <$ty as $crate::WireCodec>::from_wire(
                                fields.get(key).ok_or($crate::WireError::MissingField(key))?
                            )?
                        },
                    )*
                })
            }
        }
    };
}
