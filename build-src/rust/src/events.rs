//! In-process event bus for tool / job lifecycle events.
//! Powers `/api/events` (SSE replay + live stream) and `/api/events/poll` fallback.

use crate::json::Json;
use crate::win;
use std::collections::VecDeque;
use std::sync::{Mutex, OnceLock};

const MAX_EVENTS: usize = 600;

pub struct EventBus {
    next_seq: u64,
    events: VecDeque<Json>,
}

impl EventBus {
    fn new() -> Self {
        Self {
            next_seq: 0,
            events: VecDeque::new(),
        }
    }

    pub fn emit(&mut self, kind: &str, job_id: &str, extra: Vec<(&str, Json)>) -> u64 {
        self.next_seq += 1;
        let seq = self.next_seq;
        let now = win::unix_ms_now();
        let mut items: Vec<(&str, Json)> = vec![
            ("seq", Json::Num(seq as f64)),
            ("type", Json::Str(kind.to_string())),
            ("jobId", Json::Str(job_id.to_string())),
            ("atMs", Json::Num(now as f64)),
            ("at", Json::Str(iso_from_ms(now))),
        ];
        for (k, v) in extra {
            items.push((k, v));
        }
        self.events.push_back(Json::obj(items));
        while self.events.len() > MAX_EVENTS {
            self.events.pop_front();
        }
        seq
    }

    pub fn latest_seq(&self) -> u64 {
        self.next_seq
    }

    pub fn since(&self, seq: u64, limit: usize) -> Vec<Json> {
        let mut out = Vec::new();
        for ev in &self.events {
            let s = ev.int_field("seq", 0).max(0) as u64;
            if s > seq {
                out.push(ev.clone());
                if limit > 0 && out.len() >= limit {
                    break;
                }
            }
        }
        out
    }
}

pub fn bus() -> &'static Mutex<EventBus> {
    static BUS: OnceLock<Mutex<EventBus>> = OnceLock::new();
    BUS.get_or_init(|| Mutex::new(EventBus::new()))
}

fn lock_bus() -> std::sync::MutexGuard<'static, EventBus> {
    match bus().lock() {
        Ok(g) => g,
        Err(poison) => poison.into_inner(),
    }
}

pub fn emit(kind: &str, job_id: &str, extra: Vec<(&str, Json)>) -> u64 {
    lock_bus().emit(kind, job_id, extra)
}

pub fn latest_seq() -> u64 {
    lock_bus().latest_seq()
}

/// Returns `(events, latest_seq)` where events have `seq > since`.
pub fn since(seq: u64, limit: usize) -> (Vec<Json>, u64) {
    let guard = lock_bus();
    (guard.since(seq, limit), guard.latest_seq())
}

/// Format Unix milliseconds as an ISO-8601 UTC timestamp with millisecond precision.
pub fn iso_from_ms(ms: u128) -> String {
    let secs = (ms / 1000) as i64;
    let millis = (ms % 1000) as u32;
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let (year, month, day) = win::civil_from_days(days);
    let hour = rem / 3600;
    let minute = (rem % 3600) / 60;
    let second = rem % 60;
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        year, month, day, hour, minute, second, millis
    )
}