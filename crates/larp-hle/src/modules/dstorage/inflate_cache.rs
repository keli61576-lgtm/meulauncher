//! Bounded 16-shard working-set cache for ordinary zlib file requests.
//! Turning the camera or reloading streamed chunks repeatedly asks for the
//! same compressed zlib blocks; caching recent outputs avoids re-reading and
//! re-inflating them.

use std::collections::{HashMap, VecDeque};
use std::hash::{Hash, Hasher};
use std::sync::{Arc, Mutex, OnceLock};

const SHARDS: usize = 16;
const MIB: usize = 1 << 20;
const DEFAULT_BUDGET_MB: usize = 64;
const MAX_ENTRIES: usize = 4096;
const MAX_RECORD_BYTES: usize = 4 * MIB;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(super) struct Key {
    pub(super) file_gen: u64,
    pub(super) offset: u64,
    pub(super) source_size: u32,
    pub(super) dest_size: u32,
}

struct Shard {
    map: HashMap<Key, Arc<[u8]>>,
    order: VecDeque<Key>,
    bytes: usize,
}

impl Shard {
    fn new() -> Self {
        Self {
            map: HashMap::new(),
            order: VecDeque::new(),
            bytes: 0,
        }
    }
}

struct Cache {
    budget_bytes: usize,
    shards: [Mutex<Shard>; SHARDS],
}

static CACHE: OnceLock<Cache> = OnceLock::new();

fn budget_bytes() -> usize {
    let mb = std::env::var("LARP_DSTORAGE_INFLATE_CACHE_MB")
        .ok()
        .and_then(|v| v.trim().parse::<usize>().ok())
        .unwrap_or(DEFAULT_BUDGET_MB);
    mb.saturating_mul(MIB)
}

fn cache() -> &'static Cache {
    CACHE.get_or_init(|| Cache {
        budget_bytes: budget_bytes(),
        shards: std::array::from_fn(|_| Mutex::new(Shard::new())),
    })
}

fn shard_index(key: Key) -> usize {
    let mut h = std::collections::hash_map::DefaultHasher::new();
    key.hash(&mut h);
    (h.finish() as usize) % SHARDS
}

pub(super) fn get(key: Key) -> Option<Arc<[u8]>> {
    let c = cache();
    if c.budget_bytes == 0 {
        return None;
    }
    let shard = c.shards[shard_index(key)].lock().unwrap_or_else(|e| e.into_inner());
    shard.map.get(&key).cloned()
}

pub(super) fn put(key: Key, data: &[u8]) {
    let c = cache();
    put_with_budget(c, c.budget_bytes, key, data);
}

fn put_with_budget(c: &Cache, budget_bytes: usize, key: Key, data: &[u8]) {
    if budget_bytes == 0 || data.is_empty() || data.len() > MAX_RECORD_BYTES {
        return;
    }
    let per_shard_bytes = (budget_bytes / SHARDS).max(data.len());
    let per_shard_entries = (MAX_ENTRIES / SHARDS).max(1);
    let mut shard = c.shards[shard_index(key)].lock().unwrap_or_else(|e| e.into_inner());
    if shard.map.contains_key(&key) {
        return;
    }
    while shard.map.len() >= per_shard_entries || shard.bytes + data.len() > per_shard_bytes {
        let Some(old_key) = shard.order.pop_front() else {
            break;
        };
        if let Some(old) = shard.map.remove(&old_key) {
            shard.bytes = shard.bytes.saturating_sub(old.len());
        }
    }
    if shard.bytes + data.len() <= per_shard_bytes {
        shard.bytes += data.len();
        shard.map.insert(key, Arc::from(data));
        shard.order.push_back(key);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_cache(budget_bytes: usize) -> Cache {
        Cache {
            budget_bytes,
            shards: std::array::from_fn(|_| Mutex::new(Shard::new())),
        }
    }

    #[test]
    fn inflate_cache_evicts_oldest_under_budget_and_skips_oversized() {
        let c = test_cache(16 * 1024); // 1 KiB per shard
        let mut keys = Vec::new();
        for i in 0..512u64 {
            let k = Key {
                file_gen: 1,
                offset: i * 4096,
                source_size: 200,
                dest_size: 600,
            };
            if shard_index(k) == 0 {
                keys.push(k);
                put_with_budget(&c, c.budget_bytes, k, &vec![i as u8; 600]);
            }
            if keys.len() == 3 {
                break;
            }
        }
        assert!(keys.len() >= 2);
        let s0 = c.shards[0].lock().unwrap();
        assert!(s0.bytes <= 1024);
        assert!(s0.map.contains_key(keys.last().unwrap()));
        drop(s0);

        let oversized_key = Key {
            file_gen: 2,
            offset: 0,
            source_size: 100,
            dest_size: (MAX_RECORD_BYTES + 1) as u32,
        };
        put_with_budget(&c, 64 * MIB, oversized_key, &vec![1u8; MAX_RECORD_BYTES + 1]);
        assert!(!c.shards[shard_index(oversized_key)]
            .lock()
            .unwrap()
            .map
            .contains_key(&oversized_key));
    }
}
