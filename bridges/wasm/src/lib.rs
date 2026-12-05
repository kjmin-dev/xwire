//! Bind a Rust application's scope to a JavaScript peer over the zwire JSON protocol.
#![forbid(unsafe_code)]

use std::cell::{Cell, RefCell};
use std::collections::VecDeque;
use std::rc::Rc;
use wasm_bindgen::prelude::*;
use zwire::prelude::*;

type Listener = Rc<dyn Fn(&[StatePatch])>;

#[derive(Clone, Default)]
struct Mailbox {
    outgoing: Rc<RefCell<VecDeque<String>>>,
    incoming: Rc<RefCell<Option<Listener>>>,
}

impl SyncAdapter for Mailbox {
    fn push(&self, patches: &[StatePatch]) {
        self.outgoing
            .borrow_mut()
            .push_back(StatePatch::slice_to_json(patches));
    }

    fn subscribe(&self, callback: Box<dyn Fn(&[StatePatch])>) -> Box<dyn FnOnce()> {
        self.incoming.replace(Some(Rc::from(callback)));
        let slot = Rc::clone(&self.incoming);
        Box::new(move || {
            slot.take();
        })
    }
}

/// A JS-owned connection. Generated bindings expose `free()` to disconnect immediately.
#[wasm_bindgen]
pub struct WireScope {
    scope: Scope,
    mailbox: Mailbox,
    _bridge: SyncBridge,
}

impl WireScope {
    /// Connect an existing Rust scope, including its keyed domain state and active layers.
    /// Supply a unique namespace for the lifetime of this connection.
    pub fn connect(scope: &Scope, peer: String) -> Self {
        let mailbox = Mailbox::default();
        let sequence = Cell::new(0_u64);
        let options = SyncBridgeOptions::new().create_tx_id(move || {
            let next = sequence.get() + 1;
            sequence.set(next);
            format!("{peer}:{next}")
        });
        let bridge = create_sync_bridge(scope, mailbox.clone(), options);
        Self {
            scope: scope.clone(),
            mailbox,
            _bridge: bridge,
        }
    }
}

#[wasm_bindgen]
impl WireScope {
    /// Read committed state as a JSON object, including lossless 64-bit encodings.
    pub fn snapshot(&self) -> String {
        dehydrate_json(&self.scope)
    }

    /// Apply a complete batch from JS. Malformed JSON leaves the scope untouched.
    #[wasm_bindgen(js_name = applyPatches)]
    pub fn apply_patches(&self, json: &str) -> Result<(), String> {
        let patches = StatePatch::vec_from_json(json).map_err(|error| error.to_string())?;
        let listener = self.mailbox.incoming.borrow().as_ref().cloned();
        if let Some(deliver) = listener {
            deliver(&patches);
        }
        Ok(())
    }

    /// Take the oldest coalesced batch, retaining boundaries between Rust transactions.
    #[wasm_bindgen(js_name = takePatchBatch)]
    pub fn take_patch_batch(&self) -> Option<String> {
        self.mailbox.outgoing.borrow_mut().pop_front()
    }
}
