//! Reuse file read and zlib intermediate buffers per worker thread so
//! repeated compressed DirectStorage requests avoid fresh heap allocations
//! and OS page faults.

use std::cell::RefCell;
use std::collections::TryReserveError;
use std::ops::{Deref, DerefMut};

/// Maximum per-slot buffer capacity retained after a request completes (8 MiB).
pub(super) const RETAIN_CAP: usize = 8 << 20;

#[derive(Clone, Copy)]
enum Slot {
    Read = 0,
    Intermediate = 1,
}

thread_local! {
    static IDLE: RefCell<[Vec<u8>; 2]> = const { RefCell::new([Vec::new(), Vec::new()]) };
}

/// Owned byte buffer borrowed from a thread-local [`Slot`] and returned when dropped.
pub(super) struct Scratch {
    bytes: Vec<u8>,
    slot: Slot,
}

impl Scratch {
    pub(super) fn read(len: usize) -> Result<Self, TryReserveError> {
        Self::take(Slot::Read, len)
    }

    pub(super) fn intermediate(len: usize) -> Result<Self, TryReserveError> {
        Self::take(Slot::Intermediate, len)
    }

    pub(super) fn truncate(&mut self, len: usize) {
        self.bytes.truncate(len);
    }

    fn take(slot: Slot, len: usize) -> Result<Self, TryReserveError> {
        let mut bytes = IDLE.with_borrow_mut(|slots| std::mem::take(&mut slots[slot as usize]));
        bytes.clear();
        if let Err(err) = bytes.try_reserve(len) {
            return Err(err);
        }
        bytes.resize(len, 0);
        Ok(Self { bytes, slot })
    }
}

impl Deref for Scratch {
    type Target = [u8];

    fn deref(&self) -> &[u8] {
        &self.bytes
    }
}

impl DerefMut for Scratch {
    fn deref_mut(&mut self) -> &mut [u8] {
        &mut self.bytes
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let mut buf = std::mem::take(&mut self.bytes);
        if buf.capacity() > RETAIN_CAP {
            buf.truncate(0);
            buf.shrink_to(RETAIN_CAP);
        }
        buf.clear();
        let slot = self.slot as usize;
        let _ = IDLE.try_with(|slots| {
            let mut slots = slots.borrow_mut();
            if buf.capacity() > slots[slot].capacity() && buf.capacity() <= RETAIN_CAP {
                slots[slot] = buf;
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scratch_reuses_buffer_and_bounds_retained_capacity() {
        let ptr_first = {
            let mut s = Scratch::read(4096).unwrap();
            assert_eq!(s.len(), 4096);
            s[0] = 0x5a;
            s.as_ptr() as usize
        };
        let ptr_second = {
            let s = Scratch::read(1024).unwrap();
            assert_eq!(s.len(), 1024);
            assert!(s.iter().all(|&b| b == 0));
            s.as_ptr() as usize
        };
        assert_eq!(ptr_first, ptr_second);

        {
            let mut big = Scratch::intermediate(RETAIN_CAP + 4096).unwrap();
            big.truncate(64);
            assert_eq!(big.len(), 64);
        }
        IDLE.with_borrow(|slots| {
            assert!(slots[Slot::Intermediate as usize].capacity() <= RETAIN_CAP);
        });
    }
}
