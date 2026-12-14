//! Temporary full-engine profiler (`LARP_ENGINE_XRAY=<dir>`): captures live VRAM
//! allocations by pool & resource geometry, per-opcode CPU translation times,
//! draw-call sub-phase breakdown, and mirrors `LARP_CARD_TIMES` / `LARP_MEM_LOG`.
//! Safe to delete once extraction is complete.

use std::collections::HashMap;
use std::fmt::Write as _;
use std::fs::OpenOptions;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::Instant;
use windows::Win32::Graphics::Direct3D12::D3D12_RESOURCE_DESC;

pub(crate) const MAX_OPS: usize = 64;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Alloc {
    pub(crate) pool: &'static str,
    pub(crate) card: bool,
    pub(crate) bytes: u64,
    pub(crate) dim: i32,
    pub(crate) width: u64,
    pub(crate) height: u32,
    pub(crate) depth: u16,
    pub(crate) mips: u16,
    pub(crate) format: i32,
    pub(crate) flags: i32,
    pub(crate) created_frame: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
struct ShapeKey {
    pool: &'static str,
    dim: i32,
    width: u64,
    height: u32,
    depth: u16,
    mips: u16,
    format: i32,
    flags: i32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct ShapeSum {
    key: ShapeKey,
    count: u64,
    total_bytes: u64,
}

static DIR: OnceLock<Option<PathBuf>> = OnceLock::new();
static NEXT_ID: AtomicU64 = AtomicU64::new(1);
static ALLOCS: OnceLock<Mutex<HashMap<u64, Alloc>>> = OnceLock::new();
static OP_CALLS: [AtomicU64; MAX_OPS] = [const { AtomicU64::new(0) }; MAX_OPS];
static OP_NS: [AtomicU64; MAX_OPS] = [const { AtomicU64::new(0) }; MAX_OPS];

static PREP_CALLS: AtomicU64 = AtomicU64::new(0);
static PREP_BIND_NS: AtomicU64 = AtomicU64::new(0);
static PREP_INPUT_NS: AtomicU64 = AtomicU64::new(0);
static PREP_TARGETS_NS: AtomicU64 = AtomicU64::new(0);
static VTX_HIT: AtomicU64 = AtomicU64::new(0);
static VTX_MISS: AtomicU64 = AtomicU64::new(0);
static IDX_HIT: AtomicU64 = AtomicU64::new(0);
static IDX_MISS: AtomicU64 = AtomicU64::new(0);

struct AccumState {
    frames: f64,
    op_calls: [u64; MAX_OPS],
    op_ns: [u64; MAX_OPS],
    header_written: bool,
}

impl Default for AccumState {
    fn default() -> Self {
        Self {
            frames: 0.0,
            op_calls: [0; MAX_OPS],
            op_ns: [0; MAX_OPS],
            header_written: false,
        }
    }
}

static ACCUM: OnceLock<Mutex<AccumState>> = OnceLock::new();

fn dir() -> Option<&'static Path> {
    DIR.get_or_init(|| {
        let raw = std::env::var_os("LARP_ENGINE_XRAY")?;
        let trimmed = raw.to_string_lossy().trim().to_owned();
        if trimmed.is_empty() {
            return None;
        }
        let path = PathBuf::from(trimmed);
        if let Err(e) = std::fs::create_dir_all(&path) {
            tracing::warn!(error = %e, path = %path.display(), "engine-xray: failed to create output dir");
            return None;
        }
        tracing::info!(path = %path.display(), "engine-xray: capturing live VRAM, CPU opcode, and GPU timing telemetry");
        Some(path)
    })
    .as_deref()
}

#[inline]
pub(crate) fn enabled() -> bool {
    dir().is_some()
}

fn allocs() -> &'static Mutex<HashMap<u64, Alloc>> {
    ALLOCS.get_or_init(|| Mutex::new(HashMap::with_capacity(4096)))
}

pub(crate) fn record_resource(
    pool: &'static str,
    card: bool,
    bytes: u64,
    desc: &D3D12_RESOURCE_DESC,
) -> u64 {
    if !enabled() || bytes == 0 {
        return 0;
    }
    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    let alloc = Alloc {
        pool,
        card,
        bytes,
        dim: desc.Dimension.0,
        width: desc.Width,
        height: desc.Height,
        depth: desc.DepthOrArraySize,
        mips: desc.MipLevels,
        format: desc.Format.0,
        flags: desc.Flags.0,
        created_frame: crate::frame::current(),
    };
    let mut map = allocs().lock().unwrap_or_else(|e| e.into_inner());
    map.insert(id, alloc);
    id
}

pub(crate) fn record_heap(pool: &'static str, card: bool, bytes: u64) -> u64 {
    if !enabled() || bytes == 0 {
        return 0;
    }
    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    let alloc = Alloc {
        pool,
        card,
        bytes,
        dim: 0,
        width: bytes,
        height: 1,
        depth: 1,
        mips: 1,
        format: 0,
        flags: 0,
        created_frame: crate::frame::current(),
    };
    let mut map = allocs().lock().unwrap_or_else(|e| e.into_inner());
    map.insert(id, alloc);
    id
}

pub(crate) fn remove_alloc(id: u64) {
    if id == 0 || !enabled() {
        return;
    }
    let mut map = allocs().lock().unwrap_or_else(|e| e.into_inner());
    map.remove(&id);
}

pub(crate) struct OpTimer {
    op: usize,
    t0: Option<Instant>,
}

impl OpTimer {
    #[inline]
    pub(crate) fn start(op: usize) -> Self {
        let t0 = if op < MAX_OPS && enabled() {
            Some(Instant::now())
        } else {
            None
        };
        Self { op, t0 }
    }
}

impl Drop for OpTimer {
    #[inline]
    fn drop(&mut self) {
        if let Some(t0) = self.t0
            && self.op < MAX_OPS
        {
            OP_CALLS[self.op].fetch_add(1, Ordering::Relaxed);
            OP_NS[self.op].fetch_add(t0.elapsed().as_nanos() as u64, Ordering::Relaxed);
        }
    }
}

#[inline]
pub(crate) fn record_prepare(bind_ns: u64, input_ns: u64, targets_ns: u64) {
    PREP_CALLS.fetch_add(1, Ordering::Relaxed);
    PREP_BIND_NS.fetch_add(bind_ns, Ordering::Relaxed);
    PREP_INPUT_NS.fetch_add(input_ns, Ordering::Relaxed);
    PREP_TARGETS_NS.fetch_add(targets_ns, Ordering::Relaxed);
}

#[inline]
pub(crate) fn record_input_cache(vertex_hit: bool, indexed: bool, index_hit: bool) {
    if vertex_hit {
        VTX_HIT.fetch_add(1, Ordering::Relaxed);
    } else {
        VTX_MISS.fetch_add(1, Ordering::Relaxed);
    }
    if indexed {
        if index_hit {
            IDX_HIT.fetch_add(1, Ordering::Relaxed);
        } else {
            IDX_MISS.fetch_add(1, Ordering::Relaxed);
        }
    }
}

pub(crate) fn append_gpu_passes(line: &str) {
    let Some(base) = dir() else { return };
    append_line(&base.join("gpu_passes.txt"), line);
}

pub(crate) fn append_mem_summary(line: &str) {
    let Some(base) = dir() else { return };
    append_line(&base.join("vram_summary.txt"), line);
}

fn append_line(path: &Path, line: &str) {
    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(path) {
        let _ = std::io::Write::write_all(&mut f, format!("{line}\n").as_bytes());
    }
}

fn dim_name(dim: i32) -> &'static str {
    match dim {
        0 => "Heap",
        1 => "Buffer",
        2 => "Tex1D",
        3 => "Tex2D",
        4 => "Tex3D",
        _ => "Unknown",
    }
}

fn flags_str(flags: i32) -> String {
    if flags == 0 {
        return "NONE".to_owned();
    }
    let mut parts = Vec::new();
    if flags & 0x1 != 0 {
        parts.push("RT");
    }
    if flags & 0x2 != 0 {
        parts.push("DS");
    }
    if flags & 0x4 != 0 {
        parts.push("UAV");
    }
    if flags & 0x8 != 0 {
        parts.push("DENY_SRV");
    }
    if flags & 0x20 != 0 {
        parts.push("ADAPTIVE");
    }
    if parts.is_empty() {
        format!("{flags:#x}")
    } else {
        parts.join("|")
    }
}

fn aggregate_shapes(items: &[Alloc], card: bool) -> Vec<ShapeSum> {
    let mut grouped: HashMap<ShapeKey, (u64, u64)> = HashMap::new();
    for &a in items {
        if a.card != card {
            continue;
        }
        let key = ShapeKey {
            pool: a.pool,
            dim: a.dim,
            width: a.width,
            height: a.height,
            depth: a.depth,
            mips: a.mips,
            format: a.format,
            flags: a.flags,
        };
        let entry = grouped.entry(key).or_insert((0, 0));
        entry.0 += 1;
        entry.1 += a.bytes;
    }
    let mut out: Vec<ShapeSum> = grouped
        .into_iter()
        .map(|(key, (count, total_bytes))| ShapeSum { key, count, total_bytes })
        .collect();
    out.sort_by(|a, b| b.total_bytes.cmp(&a.total_bytes));
    out
}

pub(crate) fn report(frames: f64, draws: f64) {
    let Some(base) = dir() else { return };
    let frames = frames.max(1.0);

    let mut win_calls = [0u64; MAX_OPS];
    let mut win_ns = [0u64; MAX_OPS];
    for op in 0..MAX_OPS {
        win_calls[op] = OP_CALLS[op].swap(0, Ordering::Relaxed);
        win_ns[op] = OP_NS[op].swap(0, Ordering::Relaxed);
    }
    let prep_calls = PREP_CALLS.swap(0, Ordering::Relaxed);
    let prep_bind = PREP_BIND_NS.swap(0, Ordering::Relaxed);
    let prep_input = PREP_INPUT_NS.swap(0, Ordering::Relaxed);
    let prep_targets = PREP_TARGETS_NS.swap(0, Ordering::Relaxed);
    let vtx_hit = VTX_HIT.swap(0, Ordering::Relaxed);
    let vtx_miss = VTX_MISS.swap(0, Ordering::Relaxed);
    let idx_hit = IDX_HIT.swap(0, Ordering::Relaxed);
    let idx_miss = IDX_MISS.swap(0, Ordering::Relaxed);

    if draws < 500.0 {
        return;
    }

    let accum = ACCUM.get_or_init(|| Mutex::new(AccumState::default()));
    let (total_frames, tot_calls, tot_ns, write_hdr) = {
        let mut st = accum.lock().unwrap_or_else(|e| e.into_inner());
        st.frames += frames;
        for op in 0..MAX_OPS {
            st.op_calls[op] += win_calls[op];
            st.op_ns[op] += win_ns[op];
        }
        let hdr = !std::mem::replace(&mut st.header_written, true);
        (st.frames, st.op_calls, st.op_ns, hdr)
    };

    // 1. CPU opcodes cumulative breakdown (over active gameplay frames).
    let mut ops: Vec<(usize, u64, u64)> = (0..MAX_OPS)
        .filter(|&op| tot_calls[op] > 0 || tot_ns[op] > 0)
        .map(|op| (op, tot_calls[op], tot_ns[op]))
        .collect();
    ops.sort_by(|a, b| b.2.cmp(&a.2));
    let mut op_tsv = String::from("op_id\top_name\tcalls_per_frame\tus_per_frame\tns_per_call\ttotal_calls\ttotal_ms\n");
    for (op, calls, ns) in ops {
        let name = crate::list::thin_op_name(op as u64);
        let calls_f = calls as f64 / total_frames;
        let us_f = (ns as f64 / 1e3) / total_frames;
        let ns_call = if calls > 0 { ns as f64 / calls as f64 } else { 0.0 };
        let total_ms = ns as f64 / 1e6;
        let _ = writeln!(op_tsv, "{op}\t{name}\t{calls_f:.2}\t{us_f:.2}\t{ns_call:.1}\t{calls}\t{total_ms:.2}");
    }
    let _ = std::fs::write(base.join("cpu_opcodes.tsv"), op_tsv);

    // 2. Per-window draw prepare sub-phase + input buffer cache hit breakdown.
    let draw_path = base.join("draw_breakdown.tsv");
    let mut draw_out = String::new();
    if write_hdr {
        draw_out.push_str("frames\tdraws_per_frame\tprep_calls_per_frame\tbind_us_per_frame\tinput_us_per_frame\ttargets_us_per_frame\tvtx_hit_pct\tidx_hit_pct\n");
    }
    let vtx_tot = vtx_hit + vtx_miss;
    let idx_tot = idx_hit + idx_miss;
    let vtx_pct = if vtx_tot > 0 { vtx_hit as f64 * 100.0 / vtx_tot as f64 } else { 0.0 };
    let idx_pct = if idx_tot > 0 { idx_hit as f64 * 100.0 / idx_tot as f64 } else { 0.0 };
    let _ = writeln!(
        draw_out,
        "{frames:.0}\t{draws:.1}\t{:.1}\t{:.2}\t{:.2}\t{:.2}\t{vtx_pct:.1}\t{idx_pct:.1}",
        prep_calls as f64 / frames,
        (prep_bind as f64 / 1e3) / frames,
        (prep_input as f64 / 1e3) / frames,
        (prep_targets as f64 / 1e3) / frames,
    );
    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(&draw_path) {
        let _ = std::io::Write::write_all(&mut f, draw_out.as_bytes());
    }

    // 3. Snapshot live VRAM allocations (top 200 individual + grouped by shape on Card & PC).
    let now_frame = crate::frame::current();
    let snapshot: Vec<(u64, Alloc)> = {
        let map = allocs().lock().unwrap_or_else(|e| e.into_inner());
        map.iter().map(|(&id, &a)| (id, a)).collect()
    };

    let mut card_top: Vec<(u64, Alloc)> = snapshot.iter().copied().filter(|(_, a)| a.card).collect();
    card_top.sort_by(|a, b| b.1.bytes.cmp(&a.1.bytes));
    let mut top_tsv = String::from("id\tpool\tmb\tbytes\tkind\twidth\theight\tdepth\tmips\tformat\tflags\tage_frames\n");
    for (id, a) in card_top.iter().take(200) {
        let mb = a.bytes as f64 / (1024.0 * 1024.0);
        let age = now_frame.saturating_sub(a.created_frame);
        let _ = writeln!(
            top_tsv,
            "{id}\t{}\t{mb:.2}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{age}",
            a.pool,
            a.bytes,
            dim_name(a.dim),
            a.width,
            a.height,
            a.depth,
            a.mips,
            a.format,
            flags_str(a.flags),
        );
    }
    let _ = std::fs::write(base.join("vram_top_live.tsv"), top_tsv);

    let items: Vec<Alloc> = snapshot.into_iter().map(|(_, a)| a).collect();
    write_shapes_tsv(&base.join("vram_by_shape.tsv"), &aggregate_shapes(&items, true));
    write_shapes_tsv(&base.join("vram_pc_by_shape.tsv"), &aggregate_shapes(&items, false));
}

fn write_shapes_tsv(path: &Path, shapes: &[ShapeSum]) {
    let mut out = String::from("pool\tkind\twidth\theight\tdepth\tmips\tformat\tflags\tcount\ttotal_mb\teach_mb\n");
    for s in shapes {
        let total_mb = s.total_bytes as f64 / (1024.0 * 1024.0);
        let each_mb = if s.count > 0 { total_mb / s.count as f64 } else { 0.0 };
        let _ = writeln!(
            out,
            "{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{total_mb:.2}\t{each_mb:.2}",
            s.key.pool,
            dim_name(s.key.dim),
            s.key.width,
            s.key.height,
            s.key.depth,
            s.key.mips,
            s.key.format,
            flags_str(s.key.flags),
            s.count,
        );
    }
    let _ = std::fs::write(path, out);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shape_aggregation_groups_and_sorts_by_total_bytes() {
        let mk = |pool, card, bytes, w, h, fmt, flags| Alloc {
            pool,
            card,
            bytes,
            dim: 3,
            width: w,
            height: h,
            depth: 1,
            mips: 1,
            format: fmt,
            flags,
            created_frame: 10,
        };
        let items = [
            mk("Textures", true, 8 << 20, 1920, 1080, 28, 1),
            mk("Textures", true, 8 << 20, 1920, 1080, 28, 1),
            mk("Geometry", true, 20 << 20, 20 << 20, 1, 0, 0),
            mk("Copies", false, 50 << 20, 50 << 20, 1, 0, 0),
        ];

        let card_shapes = aggregate_shapes(&items, true);
        assert_eq!(card_shapes.len(), 2);
        assert_eq!(card_shapes[0].key.pool, "Geometry");
        assert_eq!(card_shapes[0].total_bytes, 20 << 20);
        assert_eq!(card_shapes[1].key.pool, "Textures");
        assert_eq!(card_shapes[1].count, 2);
        assert_eq!(card_shapes[1].total_bytes, 16 << 20);

        let pc_shapes = aggregate_shapes(&items, false);
        assert_eq!(pc_shapes.len(), 1);
        assert_eq!(pc_shapes[0].key.pool, "Copies");
        assert_eq!(dim_name(3), "Tex2D");
        assert_eq!(flags_str(1 | 4), "RT|UAV");
    }
}
