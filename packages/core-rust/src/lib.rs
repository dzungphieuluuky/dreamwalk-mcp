mod automation;
mod scan;
use std::cell::RefCell;

// One synchronous workspace per Wasm instance. No host callbacks during a
// scan. JavaScript consumes the result before requesting the next input.
#[derive(Default)]
struct Workspace {
    input: Vec<u16>,
    output: Vec<u32>,
}

thread_local! {
    static WORK: RefCell<Workspace> = RefCell::default();
}

#[no_mangle]
pub extern "C" fn prepare(len: usize) -> *mut u16 {
    WORK.with_borrow_mut(|w| {
        w.input.resize(len, 0);
        w.input.as_mut_ptr()
    })
}

#[no_mangle]
pub extern "C" fn scan_input(mode: u32, option: bool) -> usize {
    WORK.with_borrow_mut(|w| {
        w.output.clear();
        match mode {
            0 => scan::json(&w.input, &mut w.output, option),
            1 => scan::xml(&w.input, &mut w.output, option),
            2 => scan::groups(&w.input, &mut w.output),
            _ => return 0,
        }
        w.output.len()
    })
}

#[no_mangle]
pub extern "C" fn output() -> *const u32 {
    WORK.with_borrow(|w| w.output.as_ptr())
}

// FNV-1a over the same UTF-8 bytes as TextEncoder, including replacement
// characters for unpaired surrogates.
#[no_mangle]
pub extern "C" fn stable_hash() -> u64 {
    WORK.with_borrow(|w| {
        let mut hash = 0xcbf29ce484222325u64;
        for c in char::decode_utf16(w.input.iter().copied()) {
            let mut buf = [0; 4];
            for byte in c
                .unwrap_or(char::REPLACEMENT_CHARACTER)
                .encode_utf8(&mut buf)
                .bytes()
            {
                hash = (hash ^ byte as u64).wrapping_mul(0x100000001b3);
            }
        }
        hash
    })
}
