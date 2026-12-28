use std::sync::Arc;

use bytes::{Bytes, BytesMut};
use h2::{RecvStream, SendStream};
use serde::{Deserialize, Serialize};
use tokio::time::{sleep, sleep_until, Instant};

use crate::config::{Timing, CONTROL_AUTHORITY};
use crate::link::{self, Backoff, LinkRx};
use crate::log;
use crate::pool::Pool;

const MAX_LINE: usize = 64 * 1024;

/// shim → gatekeeper frames (D292).
#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(tag = "t", rename_all = "lowercase")]
pub enum Out {
    Hello { v: u32, idle: u32, active: u32 },
    Pool { idle: u32, active: u32 },
}

impl Out {
    pub fn line(&self) -> Bytes {
        let mut v = serde_json::to_vec(self).expect("frame serializes");
        v.push(b'\n');
        v.into()
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum In {
    Want(u32),
    /// Keepalive, unknown `t`, or a line that isn't a frame.
    Ignore,
}

#[derive(Deserialize)]
struct RawIn {
    t: String,
    #[serde(default)]
    broker: Option<u32>,
}

pub fn parse(line: &[u8]) -> In {
    let line = line.strip_suffix(b"\r").unwrap_or(line);
    if line.iter().all(u8::is_ascii_whitespace) {
        return In::Ignore;
    }
    match serde_json::from_slice::<RawIn>(line) {
        Ok(RawIn { t, broker: Some(n) }) if t == "want" => In::Want(n),
        _ => In::Ignore,
    }
}

/// Splits a byte stream into lines; a line longer than `MAX_LINE` is dropped.
#[derive(Default)]
pub struct Lines {
    buf: BytesMut,
    skipping: bool,
}

impl Lines {
    pub fn feed(&mut self, data: &[u8], mut each: impl FnMut(&[u8])) {
        for &b in data {
            if b == b'\n' {
                if !self.skipping {
                    each(&self.buf);
                }
                self.buf.clear();
                self.skipping = false;
            } else if !self.skipping {
                if self.buf.len() >= MAX_LINE {
                    self.buf.clear();
                    self.skipping = true;
                } else {
                    self.buf.extend_from_slice(&[b]);
                }
            }
        }
    }
}

/// Keeps one control stream open per link.
pub async fn run(pool: Arc<Pool>, mut link: LinkRx, timing: Timing) {
    let mut backoff = Backoff::new(timing.backoff_min, timing.backoff_max);
    let mut last_err = String::new();
    loop {
        let h = match link.wait_for(Option::is_some).await {
            Ok(l) => l.clone().expect("checked by wait_for"),
            Err(_) => return,
        };
        let err = match link::open(&h, CONTROL_AUTHORITY).await {
            Ok((tx, rx)) => {
                backoff.reset();
                last_err.clear();
                session(&pool, tx, rx, &mut link, h.gen, &timing).await
            }
            Err(e) => e.to_string(),
        };
        if err != last_err {
            log!("control stream: {err}");
            last_err = err;
        }
        let mut link2 = link.clone();
        tokio::select! {
            _ = sleep(backoff.next_delay()) => {}
            _ = link::superseded(&mut link2, h.gen) => {}
        }
    }
}

async fn session(
    pool: &Arc<Pool>,
    mut tx: SendStream<Bytes>,
    mut rx: RecvStream,
    link: &mut LinkRx,
    gen: u64,
    timing: &Timing,
) -> String {
    let mut reports = pool.subscribe();
    let (idle, active) = *reports.borrow_and_update();
    if let Err(e) = tx.send_data(Out::Hello { v: 1, idle, active }.line(), false) {
        return e.to_string();
    }
    let mut sent = (idle, active);
    let mut last_sent = Instant::now();
    let mut pending = false;
    let tick = sleep_until(last_sent);
    tokio::pin!(tick);
    let mut lines = Lines::default();
    let mut link2 = link.clone();
    loop {
        tokio::select! {
            d = rx.data() => match d {
                Some(Ok(b)) => {
                    let _ = rx.flow_control().release_capacity(b.len());
                    lines.feed(&b, |l| if let In::Want(n) = parse(l) { pool.want(n) });
                }
                Some(Err(e)) => return e.to_string(),
                None => return "closed by gateway".into(),
            },
            r = reports.changed() => {
                if r.is_err() {
                    return "pool gone".into();
                }
                if !pending {
                    pending = true;
                    tick.as_mut().reset((last_sent + timing.pool_report).max(Instant::now()));
                }
            }
            _ = &mut tick, if pending => {
                pending = false;
                let (idle, active) = *reports.borrow_and_update();
                if (idle, active) != sent {
                    if let Err(e) = tx.send_data(Out::Pool { idle, active }.line(), false) {
                        return e.to_string();
                    }
                    sent = (idle, active);
                    last_sent = Instant::now();
                }
            }
            _ = link::superseded(&mut link2, gen) => return "link replaced".into(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frames_encode_as_contract() {
        assert_eq!(
            &Out::Hello { v: 1, idle: 2, active: 0 }.line()[..],
            b"{\"t\":\"hello\",\"v\":1,\"idle\":2,\"active\":0}\n"
        );
        assert_eq!(&Out::Pool { idle: 1, active: 3 }.line()[..], b"{\"t\":\"pool\",\"idle\":1,\"active\":3}\n");
    }

    #[test]
    fn parse_frames() {
        assert_eq!(parse(br#"{"t":"want","broker":3}"#), In::Want(3));
        assert_eq!(parse(br#"{"broker":3,"t":"want","extra":true}"#), In::Want(3));
        assert_eq!(parse(b"{\"t\":\"want\",\"broker\":5}\r"), In::Want(5));
        assert_eq!(parse(b""), In::Ignore);
        assert_eq!(parse(b"  "), In::Ignore);
        assert_eq!(parse(br#"{"t":"later","broker":3}"#), In::Ignore);
        assert_eq!(parse(br#"{"t":"want"}"#), In::Ignore);
        assert_eq!(parse(br#"{"t":"want","broker":-1}"#), In::Ignore);
        assert_eq!(parse(b"not json"), In::Ignore);
    }

    #[test]
    fn lines_split_across_chunks() {
        let mut l = Lines::default();
        let mut got = Vec::new();
        l.feed(b"{\"t\":\"want\",", |x| got.push(x.to_vec()));
        l.feed(b"\"broker\":1}\n\n{\"t\"", |x| got.push(x.to_vec()));
        l.feed(b":\"x\"}\n", |x| got.push(x.to_vec()));
        assert_eq!(got, [b"{\"t\":\"want\",\"broker\":1}".to_vec(), Vec::new(), b"{\"t\":\"x\"}".to_vec()]);
    }

    #[test]
    fn overlong_line_dropped() {
        let mut l = Lines::default();
        let mut got = Vec::new();
        l.feed(&vec![b'a'; MAX_LINE + 10], |x| got.push(x.len()));
        l.feed(b"\nok\n", |x| got.push(x.len()));
        assert_eq!(got, [2]);
    }
}
