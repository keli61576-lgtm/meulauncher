//! Environment-variable feature flags for GPU CPU-overhead optimizations.
//! Every optimization defaults to ON; set `<FLAG>=0` or `<FLAG>=off` to
//! disable it for A/B testing without rebuilding.

use std::sync::OnceLock;

#[inline]
pub(crate) fn env_bool(cell: &OnceLock<bool>, var: &str, label: &str) -> bool {
    *cell.get_or_init(|| {
        let on = flag_on(std::env::var_os(var).as_deref());
        tracing::info!(on, "perf: {label} ({var})");
        on
    })
}

/// Whether a flag's value leaves its optimization on: unset, or anything but
/// `0` / `off`. The value is trimmed first: `set LARP_UPLOAD_ARENA_SHARED=0 ` in a
/// `.cmd` keeps the space, and the switch must still turn the path off.
fn flag_on(value: Option<&std::ffi::OsStr>) -> bool {
    value
        .and_then(|v| v.to_str())
        .map(str::trim)
        .is_none_or(|v| v != "0" && !v.eq_ignore_ascii_case("off"))
}

/// The title's threads that record command lists run at least at the
/// priority of its highest job threads (`LARP_RECORD_PRIORITY`, on by
/// default, `0` turns it off; `crate::list` `raise_recording_thread`). On the console the
/// title keeps them on cores of their own; here they share the host's
/// cores with the job threads, which the title runs a step higher and
/// which then take the processor from them while a frame's recording
/// waits. Never lowers a priority.
#[inline]
pub(crate) fn record_priority() -> bool {
    static ON: OnceLock<bool> = OnceLock::new();
    env_bool(
        &ON,
        "LARP_RECORD_PRIORITY",
        "the title's recording threads run as high as its job threads",
    )
}

/// Texture events' upload arenas (`crate::texevents`): one thread makes the
/// next arena while the others wait for it, arenas made and not needed are
/// kept as spares, and the next is made in the background while the current
/// one is in use (`LARP_UPLOAD_ARENA_SHARED`, default on). Off: every
/// thread short of room makes an arena of its own and all but one are let go.
#[inline]
pub(crate) fn upload_arena_shared() -> bool {
    static ON: OnceLock<bool> = OnceLock::new();
    env_bool(&ON, "LARP_UPLOAD_ARENA_SHARED", "shared texture upload arenas")
}

/// Heaps of placed buffers (`crate::heaps`): one thread at a time makes a
/// heap of a kind and the others short of room wait for it; upload heaps are
/// made ahead in the background when their room runs low
/// (`LARP_HEAP_GROW_ONE`, default on).
#[inline]
pub(crate) fn heap_grow_one() -> bool {
    static ON: OnceLock<bool> = OnceLock::new();
    env_bool(
        &ON,
        "LARP_HEAP_GROW_ONE",
        "one heap creation per kind at a time, upload heaps ahead",
    )
}

/// Read-only title textures committed not resident and made resident by the
/// paging queue, the host queues waiting for it (`crate::residency`,
/// `LARP_ASYNC_RESIDENT`, default on).
#[inline]
pub(crate) fn async_resident() -> bool {
    static ON: OnceLock<bool> = OnceLock::new();
    env_bool(&ON, "LARP_ASYNC_RESIDENT", "asynchronous residency of new read-only textures")
}

/// Refill spares in the background once a quarter of the arena is used.
#[inline]
pub(crate) fn upload_arena_ahead() -> bool {
    static ON: OnceLock<bool> = OnceLock::new();
    env_bool(&ON, "LARP_UPLOAD_ARENA_AHEAD", "background texture upload arena refill")
}

/// Retain bounded upload capacity across bursts, subject to memory pressure.
#[inline]
pub(crate) fn upload_heap_retain() -> bool {
    static ON: OnceLock<bool> = OnceLock::new();
    env_bool(&ON, "LARP_UPLOAD_HEAP_RETAIN", "bounded upload heap reserve")
}

/// Thread-local fast-path cache for immutable placed-texture lookups
/// (`crate::resource::texture_at`, `LARP_TEXTURE_AT_CACHE`, default on).
#[inline]
pub(crate) fn texture_at_cache() -> bool {
    static ON: OnceLock<bool> = OnceLock::new();
    env_bool(
        &ON,
        "LARP_TEXTURE_AT_CACHE",
        "per-thread placed-texture lookup cache",
    )
}

#[cfg(test)]
mod tests {
    use super::flag_on;
    use std::ffi::OsStr;

    #[test]
    fn unset_or_other_values_leave_the_optimization_on() {
        assert!(flag_on(None));
        assert!(flag_on(Some(OsStr::new("1"))));
        assert!(flag_on(Some(OsStr::new("on"))));
        assert!(flag_on(Some(OsStr::new(""))));
    }

    #[test]
    fn zero_or_off_turn_it_off_even_with_spaces() {
        for v in ["0", "off", "OFF", "Off", "0 ", " 0", "off ", "\t0\r\n"] {
            assert!(!flag_on(Some(OsStr::new(v))), "{v:?} should turn the flag off");
        }
    }
}
