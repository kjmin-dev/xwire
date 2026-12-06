//! Compile-time derives for concrete named-field wire structs and reactive stores.
extern crate proc_macro;

use proc_macro::{Delimiter, TokenStream, TokenTree};

/// Implements `WireCodec` for a concrete named-field struct.
///
/// Use `#[wire(crate = zwire::protocol)]` to change the protocol crate path.
#[proc_macro_derive(WireCodec, attributes(wire))]
pub fn wire_codec(input: TokenStream) -> TokenStream {
    expand_wire_codec(input).unwrap_or_else(|message| {
        format!("compile_error!({message:?});")
            .parse()
            .expect("literal diagnostic")
    })
}

/// Generates a `<StructName>Store` with per-field `Atom<Field>` handles, `new(scope, init)`,
/// `snapshot(scope)`, and batched `patch(scope, next)`.
///
/// Use `#[store(crate = zwire::core)]` to change the core crate path (defaults to `::zwire_core`).
#[proc_macro_derive(ReactiveStore, attributes(store))]
pub fn reactive_store(input: TokenStream) -> TokenStream {
    expand_reactive_store(input).unwrap_or_else(|message| {
        format!("compile_error!({message:?});")
            .parse()
            .expect("literal diagnostic")
    })
}

fn parse_crate_attr(
    attr: &proc_macro::Group,
    attr_name: &str,
    expected_err: &'static str,
    empty_err: &'static str,
) -> Result<Option<String>, &'static str> {
    let mut tokens = attr.stream().into_iter();
    if tokens.next().is_some_and(|id| id.to_string() == attr_name) {
        let Some(TokenTree::Group(args)) = tokens.next() else {
            return Err(expected_err);
        };
        let mut args = args.stream().into_iter();
        if args.next().is_none_or(|id| id.to_string() != "crate")
            || args.next().is_none_or(|eq| eq.to_string() != "=")
        {
            return Err(expected_err);
        }
        let path = args.collect::<TokenStream>().to_string();
        if path.is_empty() {
            return Err(empty_err);
        }
        return Ok(Some(path));
    }
    Ok(None)
}

fn expand_wire_codec(input: TokenStream) -> Result<TokenStream, &'static str> {
    let mut path = String::from("::zwire_protocol");
    let mut declaration = input.into_iter();
    for token in declaration.by_ref() {
        match token {
            TokenTree::Ident(id) if id.to_string() == "struct" => break,
            TokenTree::Group(attr) if attr.delimiter() == Delimiter::Bracket => {
                if let Some(custom) = parse_crate_attr(
                    &attr,
                    "wire",
                    "expected #[wire(crate = path)]",
                    "expected protocol crate path",
                )? {
                    path = custom;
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

fn expand_reactive_store(input: TokenStream) -> Result<TokenStream, &'static str> {
    let mut path = String::from("::zwire_core");
    let mut vis_tokens: Vec<TokenTree> = Vec::new();
    let mut in_vis = false;
    let mut declaration = input.into_iter().peekable();

    while let Some(token) = declaration.next() {
        match token {
            TokenTree::Ident(id) if id.to_string() == "struct" => break,
            TokenTree::Punct(p) if p.as_char() == '#' => {
                if let Some(TokenTree::Group(attr)) = declaration.next()
                    && attr.delimiter() == Delimiter::Bracket
                    && let Some(custom) = parse_crate_attr(
                        &attr,
                        "store",
                        "expected #[store(crate = path)]",
                        "expected core crate path",
                    )?
                {
                    path = custom;
                }
            }
            TokenTree::Ident(id) if id.to_string() == "pub" => {
                in_vis = true;
                vis_tokens.push(TokenTree::Ident(id));
                if let Some(TokenTree::Group(g)) = declaration.peek()
                    && g.delimiter() == Delimiter::Parenthesis
                {
                    vis_tokens.push(declaration.next().expect("peeked"));
                }
            }
            other if in_vis => {
                vis_tokens.push(other);
            }
            _ => {}
        }
    }

    let Some(TokenTree::Ident(name)) = declaration.next() else {
        return Err("ReactiveStore supports named-field structs");
    };
    let Some(TokenTree::Group(fields)) = declaration.next() else {
        return Err("ReactiveStore requires a concrete named-field struct");
    };
    if fields.delimiter() != Delimiter::Brace || declaration.next().is_some() {
        return Err("ReactiveStore requires a concrete named-field struct");
    }

    let vis = vis_tokens.into_iter().collect::<TokenStream>().to_string();
    let store_name = format!("{name}Store");

    format!("{path}::__derive_reactive_store!({vis} {name} {store_name} {fields});")
        .parse()
        .map_err(|_| "could not generate ReactiveStore implementation")
}
