use std::time::Duration;

use bytes::Bytes;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::time::{sleep, timeout, Instant};

use crate::config::{Service, Timing};
use crate::link::{self, LinkRx, OpenError};
use crate::log;
use crate::splice::splice;

const BAD_GATEWAY_BODY: &str = "claude-fleet: the network gateway isn't reachable; it restarts on its own, try again shortly\n";

pub fn bad_gateway_response() -> String {
    format!(
        "HTTP/1.1 502 Bad Gateway\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{BAD_GATEWAY_BODY}",
        BAD_GATEWAY_BODY.len()
    )
}

pub async fn serve(listener: TcpListener, svc: Service, link: LinkRx, timing: Timing) {
    loop {
        match listener.accept().await {
            Ok((sock, _)) => {
                let _ = sock.set_nodelay(true);
                tokio::spawn(handle(sock, svc, link.clone(), timing.clone()));
            }
            Err(e) => {
                log!("{} accept: {e}", svc.name());
                sleep(Duration::from_millis(100)).await;
            }
        }
    }
}

async fn handle(sock: TcpStream, svc: Service, mut link: LinkRx, timing: Timing) {
    let deadline = Instant::now() + timing.link_wait;
    let mut failed_gen = None;
    while let Some(h) = link::wait_link_not(&mut link, failed_gen, deadline).await {
        match link::open(&h, svc.authority()).await {
            Ok((tx, rx)) => {
                let _ = splice(sock, Bytes::new(), tx, rx).await;
                return;
            }
            Err(OpenError::Link(_)) => failed_gen = Some(h.gen),
            Err(e @ OpenError::Status(_)) => {
                log!("{}: {e}", svc.name());
                return;
            }
        }
    }
    if svc == Service::Proxy {
        refuse_proxy(sock).await;
    }
}

/// D289: an HTTP client on the proxy port gets a 502 it can show; anything else is just closed.
async fn refuse_proxy(mut sock: TcpStream) {
    let mut buf = [0u8; 512];
    let n = match timeout(Duration::from_millis(200), sock.peek(&mut buf)).await {
        Ok(Ok(n)) => n,
        _ => 0,
    };
    if !looks_like_http_request(&buf[..n]) {
        return;
    }
    if sock.write_all(bad_gateway_response().as_bytes()).await.is_err() {
        return;
    }
    let _ = sock.shutdown().await;
    // Read what the client sent so the close is a FIN, not a RST that could discard the 502.
    let mut sink = [0u8; 4096];
    let _ = timeout(Duration::from_secs(1), async {
        while matches!(sock.read(&mut sink).await, Ok(n) if n > 0) {}
    })
    .await;
}

pub fn looks_like_http_request(b: &[u8]) -> bool {
    const METHODS: [&str; 9] = ["GET", "POST", "PUT", "DELETE", "HEAD", "OPTIONS", "PATCH", "CONNECT", "TRACE"];
    let Some(sp) = b.iter().position(|&c| c == b' ') else { return false };
    let Ok(method) = std::str::from_utf8(&b[..sp]) else { return false };
    if !METHODS.contains(&method) {
        return false;
    }
    let line_end = b.iter().position(|&c| c == b'\n').unwrap_or(b.len());
    let line = &b[sp + 1..line_end];
    match line.iter().position(|&c| c == b' ') {
        Some(i) => line[i + 1..].starts_with(b"HTTP/1."),
        None => line_end == b.len() && !line.is_empty(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn http_request_lines() {
        assert!(looks_like_http_request(b"GET http://example.com/ HTTP/1.1\r\nHost: example.com\r\n\r\n"));
        assert!(looks_like_http_request(b"CONNECT example.com:443 HTTP/1.1\r\n"));
        assert!(looks_like_http_request(b"POST http://x/"));
        assert!(!looks_like_http_request(b"\x16\x03\x01\x02\x00"));
        assert!(!looks_like_http_request(b"get / HTTP/1.1\r\n"));
        assert!(!looks_like_http_request(b"GET / SPDY/3\r\n"));
        assert!(!looks_like_http_request(b"GET"));
        assert!(!looks_like_http_request(b""));
    }

    #[test]
    fn bad_gateway_has_exact_length() {
        let r = bad_gateway_response();
        let (head, body) = r.split_once("\r\n\r\n").unwrap();
        assert!(head.starts_with("HTTP/1.1 502 Bad Gateway\r\n"));
        assert!(head.contains(&format!("Content-Length: {}", body.len())));
        assert!(body.starts_with("claude-fleet: the network gateway isn't reachable"));
    }
}
