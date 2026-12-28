use std::future::poll_fn;
use std::io;

use bytes::{Bytes, BytesMut};
use h2::{RecvStream, SendStream};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

const CHUNK: usize = 16 * 1024;

fn h2_err(e: h2::Error) -> io::Error {
    io::Error::other(e)
}

/// Copies bytes both ways between a local socket and one h2 stream until both sides end.
/// `prefix` is stream data already received (and whose flow-control capacity the caller released),
/// written to the local side first.
pub async fn splice<S>(local: S, prefix: Bytes, tx: SendStream<Bytes>, rx: RecvStream) -> io::Result<()>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let (rd, wr) = tokio::io::split(local);
    tokio::try_join!(up(rd, tx), down(wr, prefix, rx)).map(|_| ())
}

async fn up<R: AsyncRead + Unpin>(mut rd: R, mut tx: SendStream<Bytes>) -> io::Result<()> {
    let mut buf = BytesMut::with_capacity(CHUNK);
    loop {
        buf.reserve(CHUNK);
        if rd.read_buf(&mut buf).await? == 0 {
            return tx.send_data(Bytes::new(), true).map_err(h2_err);
        }
        let mut data = buf.split().freeze();
        while !data.is_empty() {
            tx.reserve_capacity(data.len());
            let cap = match poll_fn(|cx| tx.poll_capacity(cx)).await {
                Some(Ok(n)) => n,
                Some(Err(e)) => return Err(h2_err(e)),
                None => return Err(io::Error::new(io::ErrorKind::BrokenPipe, "stream closed")),
            };
            if cap == 0 {
                continue;
            }
            tx.send_data(data.split_to(cap.min(data.len())), false).map_err(h2_err)?;
        }
    }
}

async fn down<W: AsyncWrite + Unpin>(mut wr: W, prefix: Bytes, mut rx: RecvStream) -> io::Result<()> {
    if !prefix.is_empty() {
        wr.write_all(&prefix).await?;
    }
    while let Some(chunk) = rx.data().await {
        let chunk = chunk.map_err(h2_err)?;
        wr.write_all(&chunk).await?;
        let _ = rx.flow_control().release_capacity(chunk.len());
    }
    wr.shutdown().await
}
