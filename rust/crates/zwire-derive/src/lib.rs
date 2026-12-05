//! Compile-time derive for concrete named-field wire structs.
extern crate proc_macro;

use proc_macro::{Delimiter, TokenStream, TokenTree};

/// Implements `WireCodec` for a concrete named-field struct.
///
/// Use `#[wire(crate = zwire::protocol)]` to change the protocol crate path.
#[proc_macro_derive(WireCodec, attributes(wire))]
pub fn wire_codec(input: TokenStream) -> TokenStream {
    expand(input).unwrap_or_else(|message| {
        format!("compile_error!({message:?});")
            .parse()
            .expect("literal diagnostic")
    })
}

fn expand(input: TokenStream) -> Result<TokenStream, &'static str> {
    let mut path = String::from("::zwire_protocol");
    let mut declaration = input.into_iter();
    for token in declaration.by_ref() {
        match token {
            TokenTree::Ident(id) if id.to_string() == "struct" => break,
            TokenTree::Group(attr) if attr.delimiter() == Delimiter::Bracket => {
                let mut attr = attr.stream().into_iter();
                if attr.next().is_some_and(|id| id.to_string() == "wire") {
                    let Some(TokenTree::Group(args)) = attr.next() else {
                        return Err("expected #[wire(crate = path)]");
                    };
                    let mut args = args.stream().into_iter();
                    if args.next().is_none_or(|id| id.to_string() != "crate")
                        || args.next().is_none_or(|eq| eq.to_string() != "=")
                    {
                        return Err("expected #[wire(crate = path)]");
                    }
                    path = args.collect::<TokenStream>().to_string();
                    if path.is_empty() {
                        return Err("expected protocol crate path");
                    }
                }
            }
            _ => {}
        }
    }
    let Some(TokenTree::Ident(name)) = declaration.next() else {
        return Err("WireCodec supports named-field structs");
    };
    let Some(TokenTree::Group(fields)) = declaration.next() else {
        return Err("WireCodec requires a concrete named-field struct");
    };
    if fields.delimiter() != Delimiter::Brace || declaration.next().is_some() {
        return Err("WireCodec requires a concrete named-field struct");
    }

    // Delegate field parsing to Rust's macro matcher (including nested generics,
    // attributes, visibility, raw identifiers, associated types and trailing commas).
    format!("{path}::__derive_wire_codec!({name} {fields});")
        .parse()
        .map_err(|_| "could not generate WireCodec implementation")
}
