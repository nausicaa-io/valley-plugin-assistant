//! The work budget of one call. The module has no clock (its only import is `env.memory`), yet the host fails the
//! whole backend when a call runs past its CPU budget. Parsing and rendering allocate in proportion to the work
//! they do, so every call gets an allocation budget: the bytes it may allocate in total, freed or not. A call that
//! asks for more gets no memory, and the allocation failure aborts the call with a trap, which the host turns into a
//! failed call and the backend into an error result. The budgets are calibrated in tests/readerWasm.test.ts against
//! the call's CPU budget (500 ms) with adversarial documents: the slowest measured case per budgeted byte, times
//! the budget, stays well below it.

use std::alloc::{GlobalAlloc, Layout, System};
use std::cell::Cell;

/// Allocation budget of one document conversion: 384 MiB in total.
pub const DOCUMENT_BUDGET: usize = 384 * 1024 * 1024;
/// Allocation budget of one image call (decode and size, or one encoding).
pub const IMAGE_BUDGET: usize = 256 * 1024 * 1024;

thread_local! {
    static REMAINING: Cell<usize> = const { Cell::new(usize::MAX) };
}

/// Starts a call with `budget` bytes of allocation.
pub fn refill(budget: usize) {
    REMAINING.with(|remaining| remaining.set(budget));
}

/// Outside a call (the host's own `valley_alloc`, the response frame) allocation is not metered.
pub fn unlimited() {
    REMAINING.with(|remaining| remaining.set(usize::MAX));
}

fn charge(bytes: usize) -> bool {
    REMAINING.with(|remaining| {
        let left = remaining.get();
        if left == usize::MAX {
            return true;
        }
        match left.checked_sub(bytes) {
            Some(rest) => {
                remaining.set(rest);
                true
            }
            None => {
                remaining.set(0);
                false
            }
        }
    })
}

/// The system allocator, metered by `charge`.
pub struct Metered;

// SAFETY: every method forwards to `System` unchanged once the budget allows it; a refused request returns null,
// which `GlobalAlloc` permits.
unsafe impl GlobalAlloc for Metered {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        if !charge(layout.size()) {
            return std::ptr::null_mut();
        }
        // SAFETY: forwarded with the caller's layout.
        unsafe { System.alloc(layout) }
    }

    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        if !charge(layout.size()) {
            return std::ptr::null_mut();
        }
        // SAFETY: forwarded with the caller's layout.
        unsafe { System.alloc_zeroed(layout) }
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        // SAFETY: `ptr` came from this allocator with `layout`.
        unsafe { System.dealloc(ptr, layout) }
    }

    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        // A reallocation may copy the whole block, so it is charged its full new size.
        if !charge(new_size) {
            return std::ptr::null_mut();
        }
        // SAFETY: forwarded unchanged.
        unsafe { System.realloc(ptr, layout, new_size) }
    }
}
