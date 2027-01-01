//! Resident hot-core primitives: startup trace, 64-byte SPSC mailbox, shared-memory
//! wake channel, fixed-opcode dispatch and TSC-based micro benchmarks.
//!
//! Deliberately zero-dependency and Windows-first (mirrors the rest of the crate).
//! The cold path (HTTP/JSON, plugin loading) stays in `server`/`tools`; this module
//! only owns the prewarmed, allocation-free hot paths described in the performance report.

use crate::json::{self, Json};
use crate::win;
use std::ffi::c_void;
use std::fs;
use std::hint::black_box;
use std::sync::atomic::{AtomicU16, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Barrier, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

// ---------------------------------------------------------------------------
// Protocol constants
// ---------------------------------------------------------------------------

pub const MAILBOX_SLOT_BYTES: usize = 64;
pub const PAYLOAD_BYTES: usize = 40;
pub const RING_CAPACITY: usize = 64;
pub const MAILBOX_NAME: &str = "Local\\boundlss.mailbox.v1";

pub const OP_NOOP: u16 = 0;
pub const OP_HEALTH_PING: u16 = 1;
pub const OP_WAKE_UI: u16 = 2;
pub const OP_STARTUP_REPORT: u16 = 3;
pub const OP_BENCH: u16 = 4;

const SHARED_MAGIC: u64 = 0x424C_5353_4D42_3031; // "BLSSMB01"
const SHARED_VERSION: u32 = 1;
const SHARED_BLOCK_BYTES: usize = 128;
const MAX_HOT_OPCODES: usize = 256;

// ---------------------------------------------------------------------------
// Startup trace (T1..T5 in-process marks; CreateProcess time is external)
// ---------------------------------------------------------------------------

#[derive(Clone)]
struct StageEntry {
    name: &'static str,
    at_us: u128,
}

static STARTUP_START: OnceLock<Instant> = OnceLock::new();
static STARTUP_STAGES: OnceLock<Mutex<Vec<StageEntry>>> = OnceLock::new();

fn startup_stages() -> &'static Mutex<Vec<StageEntry>> {
    STARTUP_STAGES.get_or_init(|| Mutex::new(Vec::new()))
}

fn lock_startup_stages() -> std::sync::MutexGuard<'static, Vec<StageEntry>> {
    match startup_stages().lock() {
        Ok(g) => g,
        Err(poison) => poison.into_inner(),
    }
}

/// Record a named startup milestone once (sub-millisecond precision). This is a cold-path
/// helper: the mutex and Vec allocation are paid only ~10 times during application start.
pub fn startup_mark(name: &'static str) {
    let start = STARTUP_START.get_or_init(Instant::now);
    let at_us = start.elapsed().as_micros();
    let mut stages = lock_startup_stages();
    if let Some(existing) = stages.iter_mut().find(|s| s.name == name) {
        existing.at_us = at_us;
    } else {
        stages.push(StageEntry { name, at_us });
    }
}

fn ms_round(us: u128) -> f64 {
    ((us as f64) / 1000.0 * 1000.0).round() / 1000.0
}

pub fn startup_report() -> Json {
    let stages = lock_startup_stages().clone();
    let mut out: Vec<Json> = Vec::with_capacity(stages.len());
    let mut prev_us: u128 = 0;
    let mut total_us: u128 = 0;
    for s in &stages {
        let delta = s.at_us.saturating_sub(prev_us);
        out.push(Json::obj(vec![
            ("name", Json::Str(s.name.to_string())),
            ("atMs", Json::Num(ms_round(s.at_us))),
            ("deltaMs", Json::Num(ms_round(delta))),
        ]));
        prev_us = s.at_us;
        total_us = s.at_us;
    }
    Json::obj(vec![
        ("scope", Json::Str("in-process marks from main_entry; CreateProcess/DWM/model T0/T5 excluded".to_string())),
        ("stageCount", Json::Num(out.len() as f64)),
        ("totalMs", Json::Num(ms_round(total_us))),
        ("stages", Json::Arr(out)),
        ("traceFile", Json::Str(startup_trace_path().to_string_lossy().to_string())),
    ])
}

pub fn startup_trace_path() -> std::path::PathBuf {
    crate::audit::data_root().join("logs").join("startup-trace.json")
}

/// Persist the current trace next to other local diagnostics. Never blocks or panics startup.
pub fn startup_persist() {
    let path = startup_trace_path();
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let _ = fs::write(&path, json::to_string(&startup_report()).as_bytes());
}

// ---------------------------------------------------------------------------
// 64-byte cache-line mailbox slot
// ---------------------------------------------------------------------------

#[derive(Clone, Copy)]
pub struct Message {
    pub seq: u64,
    pub req_id: u64,
    pub opcode: u16,
    pub flags: u16,
    pub len: u32,
    pub payload: [u8; PAYLOAD_BYTES],
}

pub enum ReadOutcome {
    Empty,
    Invalid(u64),
    Message(Message),
}

#[repr(C, align(64))]
pub struct MailboxSlot {
    pub seq: AtomicU64,
    pub req_id: AtomicU64,
    pub opcode: AtomicU16,
    pub flags: AtomicU16,
    pub len: AtomicU32,
    payload: [AtomicU64; 5],
}

impl MailboxSlot {
    pub const fn new() -> MailboxSlot {
        MailboxSlot {
            seq: AtomicU64::new(0),
            req_id: AtomicU64::new(0),
            opcode: AtomicU16::new(0),
            flags: AtomicU16::new(0),
            len: AtomicU32::new(0),
            payload: [
                AtomicU64::new(0),
                AtomicU64::new(0),
                AtomicU64::new(0),
                AtomicU64::new(0),
                AtomicU64::new(0),
            ],
        }
    }

    #[inline(always)]
    pub fn publish(&self, seq: u64, req_id: u64, opcode: u16, flags: u16, bytes: &[u8]) -> bool {
        if bytes.len() > PAYLOAD_BYTES || seq == 0 {
            return false;
        }
        let mut words = [0u64; 5];
        for (i, b) in bytes.iter().enumerate() {
            words[i / 8] |= (*b as u64) << ((i % 8) * 8);
        }
        // Plain stores are intentional: the Release store on `seq` publishes all fields.
        for (i, w) in words.iter().enumerate() {
            self.payload[i].store(*w, Ordering::Relaxed);
        }
        self.req_id.store(req_id, Ordering::Relaxed);
        self.opcode.store(opcode, Ordering::Relaxed);
        self.flags.store(flags, Ordering::Relaxed);
        self.len.store(bytes.len() as u32, Ordering::Relaxed);
        self.seq.store(seq, Ordering::Release);
        true
    }

    #[inline(always)]
    pub fn read_after(&self, last_seq: u64) -> ReadOutcome {
        let seq = self.seq.load(Ordering::Acquire);
        if seq == 0 || seq <= last_seq {
            return ReadOutcome::Empty;
        }
        let len = self.len.load(Ordering::Relaxed);
        if len as usize > PAYLOAD_BYTES {
            return ReadOutcome::Invalid(seq);
        }
        let mut words = [0u64; 5];
        for (i, w) in words.iter_mut().enumerate() {
            *w = self.payload[i].load(Ordering::Relaxed);
        }
        let mut payload = [0u8; PAYLOAD_BYTES];
        let n = len as usize;
        for i in 0..n {
            payload[i] = ((words[i / 8] >> ((i % 8) * 8)) & 0xFF) as u8;
        }
        ReadOutcome::Message(Message {
            seq,
            req_id: self.req_id.load(Ordering::Relaxed),
            opcode: self.opcode.load(Ordering::Relaxed),
            flags: self.flags.load(Ordering::Relaxed),
            len,
            payload,
        })
    }
}

const _: () = assert!(std::mem::size_of::<MailboxSlot>() == MAILBOX_SLOT_BYTES);

/// Single-producer/single-consumer bounded ring with 64-byte cache-line slots.
pub struct SpscRing {
    slots: Box<[MailboxSlot; RING_CAPACITY]>,
    head: CachePadded<AtomicU64>,
    tail: CachePadded<AtomicU64>,
}

#[repr(align(64))]
struct CachePadded<T>(T);

impl SpscRing {
    pub fn new() -> SpscRing {
        let slots: Box<[MailboxSlot; RING_CAPACITY]> =
            Box::new(std::array::from_fn(|_| MailboxSlot::new()));
        SpscRing {
            slots,
            head: CachePadded(AtomicU64::new(0)),
            tail: CachePadded(AtomicU64::new(0)),
        }
    }

    /// Producer side. Exactly one thread may call `send` concurrently.
    #[inline]
    pub fn send(&self, opcode: u16, req_id: u64, flags: u16, bytes: &[u8]) -> Result<u64, &'static str> {
        if bytes.len() > PAYLOAD_BYTES {
            return Err("payload exceeds 40 bytes");
        }
        let tail = self.tail.0.load(Ordering::Relaxed);
        let head = self.head.0.load(Ordering::Acquire);
        if tail.saturating_sub(head) >= RING_CAPACITY as u64 {
            return Err("mailbox busy");
        }
        let seq = tail + 1;
        let slot = &self.slots[(tail as usize) % RING_CAPACITY];
        if !slot.publish(seq, req_id, opcode, flags, bytes) {
            return Err("invalid sequence");
        }
        self.tail.0.store(seq, Ordering::Release);
        Ok(seq)
    }

    /// Consumer side. Exactly one thread may call `recv` concurrently.
    #[inline]
    pub fn recv(&self) -> Option<Message> {
        loop {
            let head = self.head.0.load(Ordering::Relaxed);
            let tail = self.tail.0.load(Ordering::Acquire);
            if head >= tail {
                return None;
            }
            let slot = &self.slots[(head as usize) % RING_CAPACITY];
            let next = head + 1;
            match slot.read_after(head) {
                ReadOutcome::Message(m) => {
                    self.head.0.store(next, Ordering::Release);
                    return Some(m);
                }
                ReadOutcome::Invalid(_) | ReadOutcome::Empty => {
                    // Corrupt/empty slot: advance so one bad producer frame cannot wedge the consumer.
                    self.head.0.store(next, Ordering::Release);
                }
            }
        }
    }

    pub fn capacity(&self) -> usize {
        RING_CAPACITY
    }
}

// ---------------------------------------------------------------------------
// Shared-memory wake channel (primary creates, second launch opens + writes)
// ---------------------------------------------------------------------------

#[repr(C, align(64))]
struct SharedHeader {
    magic: AtomicU64,
    version: AtomicU32,
    size: AtomicU32,
    ready: AtomicU32,
    reserved: AtomicU32,
    producer_seq: AtomicU64,
    ack_seq: AtomicU64,
    _pad: [u8; 24],
}

impl SharedHeader {
    const fn new() -> SharedHeader {
        SharedHeader {
            magic: AtomicU64::new(SHARED_MAGIC),
            version: AtomicU32::new(SHARED_VERSION),
            size: AtomicU32::new(SHARED_BLOCK_BYTES as u32),
            ready: AtomicU32::new(1),
            reserved: AtomicU32::new(0),
            producer_seq: AtomicU64::new(0),
            ack_seq: AtomicU64::new(0),
            _pad: [0u8; 24],
        }
    }
}

#[repr(C, align(64))]
struct SharedBlock {
    header: SharedHeader,
    slot: MailboxSlot,
}

impl SharedBlock {
    const fn new() -> SharedBlock {
        SharedBlock {
            header: SharedHeader::new(),
            slot: MailboxSlot::new(),
        }
    }
}

const _: () = assert!(std::mem::size_of::<SharedHeader>() == MAILBOX_SLOT_BYTES);
const _: () = assert!(std::mem::size_of::<SharedBlock>() == SHARED_BLOCK_BYTES);

pub enum WaitEvent {
    Empty,
    Invalid(u64),
    Message(Message),
}

/// Mapping of `Local\\boundlss.mailbox.v1` (128 bytes: one header line + one 64-byte slot).
pub struct SharedMailbox {
    handle: win::HANDLE,
    base: *mut u8,
    created_here: bool,
}

// The mapping is read/written only through atomics; handles are owned by this value.
unsafe impl Send for SharedMailbox {}
unsafe impl Sync for SharedMailbox {}

impl Drop for SharedMailbox {
    fn drop(&mut self) {
        unsafe {
            if !self.base.is_null() {
                win::UnmapViewOfFile(self.base as *const c_void);
                self.base = std::ptr::null_mut();
            }
            if !self.handle.is_null() {
                win::CloseHandle(self.handle);
                self.handle = win::NULL_HANDLE;
            }
        }
    }
}

impl SharedMailbox {
    pub fn create(name: &str) -> Result<SharedMailbox, String> {
        let wide = win::wide(name);
        let handle = unsafe {
            win::CreateFileMappingW(
                win::INVALID_HANDLE_VALUE,
                std::ptr::null_mut(),
                win::PAGE_READWRITE,
                0,
                SHARED_BLOCK_BYTES as u32,
                wide.as_ptr(),
            )
        };
        if handle.is_null() {
            return Err(format!("CreateFileMappingW 失败（Win32 {}）", unsafe { win::GetLastError() }));
        }
        let existed = unsafe { win::GetLastError() } == win::ERROR_ALREADY_EXISTS;
        let base = unsafe {
            win::MapViewOfFile(handle, win::FILE_MAP_ALL_ACCESS, 0, 0, SHARED_BLOCK_BYTES)
        };
        if base.is_null() {
            let err = unsafe { win::GetLastError() };
            unsafe { win::CloseHandle(handle) };
            return Err(format!("MapViewOfFile 失败（Win32 {}）", err));
        }
        let mailbox = SharedMailbox {
            handle,
            base: base as *mut u8,
            created_here: !existed,
        };
        if existed {
            if !mailbox.is_valid() {
                return Err("共享信箱已存在但布局不匹配".to_string());
            }
        } else {
            unsafe {
                std::ptr::write(mailbox.base as *mut SharedBlock, SharedBlock::new());
            }
        }
        Ok(mailbox)
    }

    pub fn open(name: &str) -> Result<SharedMailbox, String> {
        let wide = win::wide(name);
        let handle = unsafe { win::OpenFileMappingW(win::FILE_MAP_ALL_ACCESS, 0, wide.as_ptr()) };
        if handle.is_null() {
            return Err(format!("OpenFileMappingW 失败（Win32 {}）", unsafe { win::GetLastError() }));
        }
        let base = unsafe {
            win::MapViewOfFile(handle, win::FILE_MAP_ALL_ACCESS, 0, 0, SHARED_BLOCK_BYTES)
        };
        if base.is_null() {
            let err = unsafe { win::GetLastError() };
            unsafe { win::CloseHandle(handle) };
            return Err(format!("MapViewOfFile 失败（Win32 {}）", err));
        }
        let mailbox = SharedMailbox {
            handle,
            base: base as *mut u8,
            created_here: false,
        };
        if !mailbox.is_valid() {
            return Err("共享信箱布局或魔法校验失败".to_string());
        }
        Ok(mailbox)
    }

    fn block(&self) -> &SharedBlock {
        unsafe { &*(self.base as *const SharedBlock) }
    }

    pub fn is_valid(&self) -> bool {
        if self.base.is_null() {
            return false;
        }
        let h = &self.block().header;
        h.magic.load(Ordering::Acquire) == SHARED_MAGIC
            && h.version.load(Ordering::Acquire) == SHARED_VERSION
            && h.size.load(Ordering::Acquire) as usize == SHARED_BLOCK_BYTES
            && h.ready.load(Ordering::Acquire) == 1
    }

    pub fn created_here(&self) -> bool {
        self.created_here
    }

    /// Publish one wake command and wake a `WaitOnAddress` sleeper. Safe from any thread/process
    /// that opens this mapping; the slot is single-slot and last-writer-wins by design.
    pub fn publish(&self, opcode: u16, flags: u16, bytes: &[u8]) -> Result<u64, String> {
        if !self.is_valid() {
            return Err("共享信箱尚未就绪".to_string());
        }
        let block = self.block();
        let seq = block.header.producer_seq.fetch_add(1, Ordering::AcqRel) + 1;
        if !block.slot.publish(seq, seq, opcode, flags, bytes) {
            return Err("唤醒负载超过 40 字节".to_string());
        }
        unsafe {
            win::WakeByAddressSingle(&block.slot.seq as *const AtomicU64 as *const c_void);
        }
        Ok(seq)
    }

    /// Wait for a message newer than `last_seq`; uses WaitOnAddress sleep when the slot is
    /// unchanged and returns immediately when a producer already advanced the sequence.
    pub fn wait_event(&self, last_seq: u64, timeout_ms: u32) -> WaitEvent {
        if !self.is_valid() {
            return WaitEvent::Empty;
        }
        let block = self.block();
        let start = Instant::now();
        loop {
            match block.slot.read_after(last_seq) {
                ReadOutcome::Message(m) => return WaitEvent::Message(m),
                ReadOutcome::Invalid(seq) => return WaitEvent::Invalid(seq),
                ReadOutcome::Empty => {}
            }
            if timeout_ms == 0 {
                return WaitEvent::Empty;
            }
            let elapsed = start.elapsed();
            if elapsed >= Duration::from_millis(timeout_ms as u64) {
                return WaitEvent::Empty;
            }
            let remaining = (timeout_ms as u128).saturating_sub(elapsed.as_millis()).max(1) as u32;
            let cmp = last_seq;
            unsafe {
                win::WaitOnAddress(
                    &block.slot.seq as *const AtomicU64 as *const c_void,
                    &cmp as *const u64 as *const c_void,
                    std::mem::size_of::<u64>(),
                    remaining,
                );
            }
        }
    }

    pub fn ack(&self, seq: u64) {
        if self.is_valid() {
            self.block().header.ack_seq.store(seq, Ordering::Release);
        }
    }

    pub fn state(&self) -> (u64, u64, bool) {
        let b = self.block();
        (
            b.header.producer_seq.load(Ordering::Acquire),
            b.header.ack_seq.load(Ordering::Acquire),
            b.header.ready.load(Ordering::Acquire) == 1,
        )
    }
}

// ---------------------------------------------------------------------------
// Hot core: prebuilt opcode -> handler table
// ---------------------------------------------------------------------------

pub type HotHandler = fn(req_id: u64, payload: &[u8]) -> u64;

pub struct HotCore {
    handlers: [Option<HotHandler>; MAX_HOT_OPCODES],
}

impl HotCore {
    pub fn new() -> HotCore {
        let mut core = HotCore {
            handlers: [None; MAX_HOT_OPCODES],
        };
        core.register(OP_NOOP, handler_noop);
        core.register(OP_HEALTH_PING, handler_health);
        core.register(OP_WAKE_UI, handler_wake);
        core.register(OP_STARTUP_REPORT, handler_startup);
        core.register(OP_BENCH, handler_bench);
        core
    }

    pub fn register(&mut self, opcode: u16, handler: HotHandler) -> bool {
        if (opcode as usize) >= MAX_HOT_OPCODES {
            return false;
        }
        self.handlers[opcode as usize] = Some(handler);
        true
    }

    #[inline(always)]
    pub fn dispatch(&self, opcode: u16, req_id: u64, payload: &[u8]) -> Option<u64> {
        let idx = opcode as usize;
        if idx >= MAX_HOT_OPCODES {
            return None;
        }
        self.handlers[idx].map(|h| h(req_id, payload))
    }

    pub fn handler_count(&self) -> usize {
        self.handlers.iter().filter(|h| h.is_some()).count()
    }
}

fn handler_noop(req_id: u64, payload: &[u8]) -> u64 {
    let mut x = req_id ^ 0x9E37_79B9_7F4A_7C15;
    for b in payload.iter().take(8) {
        x = x.rotate_left(7) ^ (*b as u64);
    }
    x
}
fn handler_health(_req_id: u64, _payload: &[u8]) -> u64 {
    1
}
fn handler_wake(req_id: u64, _payload: &[u8]) -> u64 {
    req_id
}
fn handler_startup(_req_id: u64, _payload: &[u8]) -> u64 {
    1
}
fn handler_bench(_req_id: u64, _payload: &[u8]) -> u64 {
    1
}

static HOT_CORE: OnceLock<HotCore> = OnceLock::new();
static GLOBAL_MAILBOX: OnceLock<SharedMailbox> = OnceLock::new();
static WAKE_COUNT: AtomicU64 = AtomicU64::new(0);
static LAST_WAKE_SEQ: AtomicU64 = AtomicU64::new(0);
static LAST_BENCH: OnceLock<Mutex<Option<Json>>> = OnceLock::new();

pub fn global_hot_core() -> &'static HotCore {
    HOT_CORE.get_or_init(HotCore::new)
}

/// Prewarm the hot core and wait primitives at startup so the first wake never pays init cost.
pub fn prewarm() {
    let core = global_hot_core();
    let _ = black_box(core.handler_count());
}

pub fn init_shared_mailbox() -> Result<(), String> {
    if GLOBAL_MAILBOX.get().is_some() {
        return Ok(());
    }
    let mailbox = SharedMailbox::create(MAILBOX_NAME)?;
    let _ = GLOBAL_MAILBOX.set(mailbox);
    Ok(())
}

pub fn shared_mailbox_ready() -> bool {
    GLOBAL_MAILBOX.get().map(|m| m.is_valid()).unwrap_or(false)
}

/// Called by a second launch: write OP_WAKE_UI to the resident instance and wake it.
pub fn wake_existing_instance() -> bool {
    let publish = |mb: &SharedMailbox| mb.publish(OP_WAKE_UI, 0, &[]).is_ok();
    if let Some(mb) = GLOBAL_MAILBOX.get() {
        return publish(mb);
    }
    match SharedMailbox::open(MAILBOX_NAME) {
        Ok(mb) => publish(&mb),
        Err(_) => false,
    }
}

/// Blocking watcher loop for the resident process. Hot opcodes are validated through the
/// prebuilt HotCore table before the caller is notified (default: show the hidden window).
pub fn watch_wake_mailbox<F: FnMut(u16, u64, u64) + Send + 'static>(mut on_wake: F) {
    let Some(mb) = GLOBAL_MAILBOX.get() else {
        return;
    };
    let mut last = 0u64;
    loop {
        match mb.wait_event(last, 500) {
            WaitEvent::Message(m) => {
                last = m.seq;
                let payload = &m.payload[..m.len.min(PAYLOAD_BYTES as u32) as usize];
                if global_hot_core().dispatch(m.opcode, m.req_id, payload).is_some() {
                    WAKE_COUNT.fetch_add(1, Ordering::Relaxed);
                    LAST_WAKE_SEQ.store(m.seq, Ordering::Release);
                    mb.ack(m.seq);
                    on_wake(m.opcode, m.seq, m.req_id);
                }
            }
            WaitEvent::Invalid(seq) => {
                last = seq;
            }
            WaitEvent::Empty => {}
        }
    }
}

// ---------------------------------------------------------------------------
// Benchmarks (TSC / QPC, batch + per-op histogram)
// ---------------------------------------------------------------------------

static TSC_HZ: OnceLock<f64> = OnceLock::new();

#[inline(always)]
fn ticks() -> u64 {
    #[cfg(target_arch = "x86_64")]
    unsafe {
        core::arch::x86_64::_rdtsc()
    }
    #[cfg(not(target_arch = "x86_64"))]
    {
        qpc_ticks() as u64
    }
}

fn qpc_ticks() -> i64 {
    let mut v: i64 = 0;
    unsafe {
        win::QueryPerformanceCounter(&mut v);
    }
    v
}

fn tsc_hz() -> f64 {
    *TSC_HZ.get_or_init(|| {
        #[cfg(target_arch = "x86_64")]
        {
            let mut freq: i64 = 0;
            unsafe {
                win::QueryPerformanceFrequency(&mut freq);
            }
            let q0 = qpc_ticks();
            let t0 = ticks();
            thread::sleep(Duration::from_millis(30));
            let t1 = ticks();
            let q1 = qpc_ticks();
            let dt = t1.saturating_sub(t0) as f64;
            let dq = (q1 - q0).max(1) as f64;
            if dt > 0.0 && freq > 0 {
                dt * (freq as f64) / dq
            } else {
                3.0e9
            }
        }
        #[cfg(not(target_arch = "x86_64"))]
        {
            let mut freq: i64 = 0;
            unsafe {
                win::QueryPerformanceFrequency(&mut freq);
            }
            freq.max(1) as f64
        }
    })
}

fn ns_from_ticks(t: u64, hz: f64) -> f64 {
    (t as f64) * 1.0e9 / hz.max(1.0)
}

fn round1(v: f64) -> f64 {
    (v * 10.0).round() / 10.0
}

fn round3(v: f64) -> f64 {
    (v * 1000.0).round() / 1000.0
}

fn percentile(sorted: &[u64], p: f64) -> u64 {
    if sorted.is_empty() {
        return 0;
    }
    let idx = (((sorted.len() as f64) - 1.0) * p).round() as usize;
    sorted[idx.min(sorted.len() - 1)]
}

fn summarize(samples: &mut Vec<u64>, hz: f64) -> Json {
    samples.sort_unstable();
    let n = samples.len();
    let p50 = percentile(samples, 0.50);
    let p95 = percentile(samples, 0.95);
    let p99 = percentile(samples, 0.99);
    let p999 = percentile(samples, 0.999);
    let min = *samples.first().unwrap_or(&0);
    let max = *samples.last().unwrap_or(&0);
    let mean = if n == 0 {
        0.0
    } else {
        samples.iter().map(|v| *v as f64).sum::<f64>() / n as f64
    };
    Json::obj(vec![
        ("samples", Json::Num(n as f64)),
        ("p50Ns", Json::Num(round1(ns_from_ticks(p50, hz)))),
        ("p95Ns", Json::Num(round1(ns_from_ticks(p95, hz)))),
        ("p99Ns", Json::Num(round1(ns_from_ticks(p99, hz)))),
        ("p999Ns", Json::Num(round1(ns_from_ticks(p999, hz)))),
        ("minNs", Json::Num(round1(ns_from_ticks(min, hz)))),
        ("maxNs", Json::Num(round1(ns_from_ticks(max, hz)))),
        ("meanNs", Json::Num(round1(ns_from_ticks(mean.round() as u64, hz)))),
        ("p50Us", Json::Num(round3(ns_from_ticks(p50, hz) / 1000.0))),
        ("p99Us", Json::Num(round3(ns_from_ticks(p99, hz) / 1000.0))),
    ])
}

fn spin_recv(ring: &SpscRing) -> Option<Message> {
    let mut spins: u64 = 0;
    loop {
        if let Some(m) = ring.recv() {
            return Some(m);
        }
        spins += 1;
        if spins > 80_000_000 {
            return None;
        }
        std::hint::spin_loop();
    }
}

fn bench_hot_dispatch(iterations: usize, warmup: usize) -> Vec<u64> {
    let core = global_hot_core();
    for i in 0..warmup {
        black_box(core.dispatch(OP_NOOP, i as u64 + 1, b"warm"));
    }
    let mut samples: Vec<u64> = Vec::with_capacity(iterations);
    let mut acc: u64 = 0;
    for i in 0..iterations {
        let t0 = ticks();
        let v = core.dispatch(OP_NOOP, i as u64 + 1, b"hello").unwrap_or(0);
        let t1 = ticks();
        acc = acc.wrapping_add(v);
        samples.push(t1.saturating_sub(t0));
    }
    black_box(acc);
    samples
}

fn bench_timer_overhead(samples_n: usize) -> Vec<u64> {
    let n = samples_n.clamp(200, 5000);
    let mut samples = Vec::with_capacity(n);
    for _ in 0..n {
        let t0 = ticks();
        let t1 = ticks();
        samples.push(t1.saturating_sub(t0));
    }
    samples
}

fn bench_mailbox_roundtrip(iterations: usize, warmup: usize) -> Result<Vec<u64>, String> {
    let req = Arc::new(SpscRing::new());
    let ack = Arc::new(SpscRing::new());
    let barrier = Arc::new(Barrier::new(2));
    let total = warmup + iterations;
    let req_c = req.clone();
    let ack_c = ack.clone();
    let barrier_c = barrier.clone();
    let consumer = thread::Builder::new()
        .name("boundlss-perf-mailbox".to_string())
        .spawn(move || -> Result<(), String> {
            barrier_c.wait();
            let mut got = 0usize;
            while got < total {
                let msg = match spin_recv(&req_c) {
                    Some(m) => m,
                    None => return Err("consumer timeout".to_string()),
                };
                got += 1;
                ack_c
                    .send(msg.opcode, msg.req_id, msg.flags, &[])
                    .map_err(|e| e.to_string())?;
            }
            Ok(())
        })
        .map_err(|e| e.to_string())?;

    barrier.wait();
    let mut fail: Option<String> = None;
    for i in 0..warmup {
        if let Err(e) = req.send(OP_NOOP, i as u64 + 1, 0, &[]) {
            fail = Some(e.to_string());
            break;
        }
        if let Some(m) = spin_recv(&ack) {
            if m.req_id != i as u64 + 1 {
                fail = Some("ack req_id mismatch".to_string());
                break;
            }
        } else {
            fail = Some("producer ack timeout".to_string());
            break;
        }
    }
    let mut samples: Vec<u64> = Vec::with_capacity(iterations);
    if fail.is_none() {
        for i in 0..iterations {
            let req_id = (warmup + i + 1) as u64;
            let t0 = ticks();
            if let Err(e) = req.send(OP_NOOP, req_id, 0, &[]) {
                fail = Some(e.to_string());
                break;
            }
            let ack_msg = spin_recv(&ack);
            let t1 = ticks();
            match ack_msg {
                Some(m) if m.req_id == req_id => samples.push(t1.saturating_sub(t0)),
                Some(_) => {
                    fail = Some("ack req_id mismatch".to_string());
                    break;
                }
                None => {
                    fail = Some("producer ack timeout".to_string());
                    break;
                }
            }
        }
    }
    let join_res = consumer.join().map_err(|_| "consumer thread panicked".to_string())?;
    if let Some(e) = fail {
        return Err(e);
    }
    if let Err(e) = join_res {
        return Err(e);
    }
    Ok(samples)
}

pub fn run_benchmark_json(payload: &Json) -> Json {
    let iterations = payload.int_field("iterations", 20_000).clamp(1_000, 200_000) as usize;
    let warmup = (payload.int_field("warmup", 2_000).max(100) as usize)
        .min((iterations / 2).max(100));
    let hz = tsc_hz();

    let mut timer_samples = bench_timer_overhead(iterations.min(3000));
    timer_samples.sort_unstable();
    let timer_p50 = percentile(&timer_samples, 0.5);
    let timer_overhead_ns = round1(ns_from_ticks(timer_p50, hz));

    let mut hot_samples = bench_hot_dispatch(iterations, warmup);
    let hot = Some(summarize(&mut hot_samples, hz));
    let mailbox = match bench_mailbox_roundtrip(iterations.min(50_000), warmup.min(5_000)) {
        Ok(mut samples) => Some(summarize(&mut samples, hz)),
        Err(e) => Some(Json::obj(vec![("error", Json::Str(e))])),
    };
    let hot_p50 = hot.as_ref().and_then(|v| v.get("p50Ns")).map(|v| match v {
        Json::Num(n) => *n,
        _ => 0.0,
    }).unwrap_or(0.0);
    let hot_p99 = hot.as_ref().and_then(|v| v.get("p99Ns")).map(|v| match v {
        Json::Num(n) => *n,
        _ => 0.0,
    }).unwrap_or(0.0);
    let mb_p50 = mailbox.as_ref().and_then(|v| v.get("p50Ns")).map(|v| match v {
        Json::Num(n) => *n,
        _ => 0.0,
    }).unwrap_or(0.0);
    let mb_p99 = mailbox.as_ref().and_then(|v| v.get("p99Ns")).map(|v| match v {
        Json::Num(n) => *n,
        _ => 0.0,
    }).unwrap_or(0.0);

    let report = Json::obj(vec![
        ("ok", Json::Bool(true)),
        ("iterations", Json::Num(iterations as f64)),
        ("warmup", Json::Num(warmup as f64)),
        ("tscHz", Json::Num(round1(hz))),
        ("timerOverheadNs", Json::Num(timer_overhead_ns)),
        ("includesTimerOverhead", Json::Bool(true)),
        ("hotDispatch", hot.unwrap_or(Json::Null)),
        ("mailboxRoundtrip", mailbox.unwrap_or(Json::Null)),
        (
            "targets",
            Json::obj(vec![
                ("hotDispatchP50Ns", Json::Num(1_000.0)),
                ("hotDispatchP99Ns", Json::Num(5_000.0)),
                ("mailboxRoundtripP50Ns", Json::Num(5_000.0)),
                ("mailboxRoundtripP99Ns", Json::Num(20_000.0)),
            ]),
        ),
        ("hotDispatchWithinTarget", Json::Bool(hot_p50 > 0.0 && hot_p50 <= 1_000.0 && hot_p99 <= 5_000.0)),
        ("mailboxWithinTarget", Json::Bool(mb_p50 > 0.0 && mb_p50 <= 5_000.0 && mb_p99 <= 20_000.0)),
        ("note", Json::Str("TSC/QPC per-op samples include rdtsc overhead; hot dispatch is prewarmed opcode-table lookup, mailboxRoundtrip is two-thread ping-pong over 64B SPSC rings. Cold process creation and WebView first paint are separate metrics.".to_string())),
    ]);
    if let Ok(mut guard) = LAST_BENCH.get_or_init(|| Mutex::new(None)).lock() {
        *guard = Some(report.clone());
    }
    report
}

pub fn last_benchmark() -> Json {
    LAST_BENCH
        .get_or_init(|| Mutex::new(None))
        .lock()
        .ok()
        .and_then(|g| g.clone())
        .unwrap_or(Json::Null)
}

pub fn health_summary() -> Json {
    let (producer_seq, ack_seq, mailbox_ready) = match GLOBAL_MAILBOX.get() {
        Some(mb) => {
            let (p, a, r) = mb.state();
            (p, a, r)
        }
        None => (0, 0, false),
    };
    let startup = startup_report();
    Json::obj(vec![
        ("hotCoreReady", Json::Bool(global_hot_core().handler_count() >= 4)),
        ("hotCoreHandlers", Json::Num(global_hot_core().handler_count() as f64)),
        ("slotBytes", Json::Num(MAILBOX_SLOT_BYTES as f64)),
        ("ringCapacity", Json::Num(RING_CAPACITY as f64)),
        ("sharedMailboxReady", Json::Bool(mailbox_ready)),
        ("wakeCount", Json::Num(WAKE_COUNT.load(Ordering::Relaxed) as f64)),
        ("lastWakeSeq", Json::Num(LAST_WAKE_SEQ.load(Ordering::Acquire) as f64)),
        ("producerSeq", Json::Num(producer_seq as f64)),
        ("ackSeq", Json::Num(ack_seq as f64)),
        ("startupTotalMs", startup.get("totalMs").cloned().unwrap_or(Json::Num(0.0))),
    ])
}

pub fn report() -> Json {
    Json::obj(vec![
        ("ok", Json::Bool(true)),
        ("app", Json::Str("boundlss".to_string())),
        ("version", Json::Str(crate::APP_VERSION.to_string())),
        ("startup", startup_report()),
        ("hotCore", health_summary()),
        ("lastBenchmark", last_benchmark()),
        (
            "design",
            Json::obj(vec![
                ("mailboxName", Json::Str(MAILBOX_NAME.to_string())),
                ("slotBytes", Json::Num(MAILBOX_SLOT_BYTES as f64)),
                ("payloadBytes", Json::Num(PAYLOAD_BYTES as f64)),
                ("ringCapacity", Json::Num(RING_CAPACITY as f64)),
                ("wakeOpcode", Json::Num(OP_WAKE_UI as f64)),
                ("coldStartNote", Json::Str("冷启动与 WebView 首帧独立计量；本面板展示常驻热路径与进程内启动时间线".to_string())),
            ]),
        ),
    ])
}

// ---------------------------------------------------------------------------
// Unit tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicU64 as TestAtomicU64;

    static TEST_NAME_SEQ: TestAtomicU64 = TestAtomicU64::new(1);

    fn unique_mailbox_name(tag: &str) -> String {
        let n = TEST_NAME_SEQ.fetch_add(1, Ordering::Relaxed);
        format!("Local\\boundlss.test.{}.{}.{}", tag, std::process::id(), n)
    }

    #[test]
    fn mailbox_slot_is_exactly_one_cache_line() {
        assert_eq!(std::mem::size_of::<MailboxSlot>(), 64);
        assert_eq!(std::mem::align_of::<MailboxSlot>(), 64);
        assert_eq!(std::mem::size_of::<SharedHeader>(), 64);
        assert_eq!(std::mem::size_of::<SharedBlock>(), 128);
    }

    #[test]
    fn spsc_ring_roundtrip_backpressure_and_payload_validation() {
        let ring = SpscRing::new();
        assert!(ring.recv().is_none());
        assert!(ring.send(OP_NOOP, 1, 0, &[0u8; 41]).is_err());
        for i in 1..=RING_CAPACITY as u64 {
            let payload = i.to_le_bytes();
            assert!(ring.send(OP_NOOP, i, 0, &payload).is_ok());
        }
        assert!(ring.send(OP_NOOP, 999, 0, &[]).is_err(), "65th message must hit backpressure");
        for i in 1..=RING_CAPACITY as u64 {
            let m = ring.recv().expect("ring message");
            assert_eq!(m.req_id, i);
            assert_eq!(m.seq, i);
            assert_eq!(m.len, 8);
            assert_eq!(&m.payload[..8], &i.to_le_bytes());
        }
        assert!(ring.recv().is_none());
    }

    #[test]
    fn spsc_ring_rejects_corrupt_length_without_wedging() {
        let ring = SpscRing::new();
        ring.send(OP_NOOP, 7, 0, b"ok").unwrap();
        ring.slots[0].len.store(99, Ordering::Relaxed);
        assert!(ring.recv().is_none(), "corrupt frame is dropped, not returned");
        // Consumer advanced past the corrupt frame and can process the next one.
        ring.send(OP_WAKE_UI, 8, 0, b"next").unwrap();
        let m = ring.recv().expect("next frame");
        assert_eq!(m.req_id, 8);
        assert_eq!(m.opcode, OP_WAKE_UI);
    }

    #[test]
    fn hot_core_prebuilds_table_and_rejects_unknown_opcodes() {
        let mut core = HotCore::new();
        assert!(core.handler_count() >= 4);
        assert!(core.dispatch(OP_NOOP, 42, b"x").is_some());
        assert_eq!(core.dispatch(OP_HEALTH_PING, 0, &[]), Some(1));
        assert!(core.dispatch(1234, 0, &[]).is_none());
        fn custom(req: u64, _: &[u8]) -> u64 {
            req + 10
        }
        assert!(core.register(42, custom));
        assert_eq!(core.dispatch(42, 5, &[]), Some(15));
        assert!(!core.register(999, custom));
    }

    #[test]
    fn shared_mailbox_cross_handle_wake_and_timeout() {
        let name = unique_mailbox_name("wake");
        let primary = SharedMailbox::create(&name).expect("create shared mailbox");
        assert!(primary.created_here());
        assert!(primary.is_valid());
        // Nothing published yet: timeout returns immediately without blocking long.
        let t0 = Instant::now();
        assert!(matches!(primary.wait_event(0, 0), WaitEvent::Empty));
        assert!(t0.elapsed() < Duration::from_millis(100));

        let name2 = name.clone();
        let writer_thread = thread::spawn(move || {
            thread::sleep(Duration::from_millis(20));
            let writer = SharedMailbox::open(&name2).expect("open shared mailbox");
            writer.publish(OP_WAKE_UI, 0, b"show").expect("publish wake");
        });
        match primary.wait_event(0, 1500) {
            WaitEvent::Message(m) => {
                assert_eq!(m.opcode, OP_WAKE_UI);
                assert_eq!(m.len, 4);
                assert_eq!(&m.payload[..4], b"show");
                primary.ack(m.seq);
                let (pseq, aseq, ready) = primary.state();
                assert!(ready);
                assert_eq!(pseq, 1);
                assert_eq!(aseq, 1);
            }
            _ => panic!("expected wake message from WaitOnAddress"),
        }
        writer_thread.join().expect("writer thread");
        drop(primary);
    }
}
