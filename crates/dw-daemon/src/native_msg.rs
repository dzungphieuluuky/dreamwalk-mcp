//! Chrome Native Messaging mode: 4-byte native-endian `u32` length-prefixed
//! JSON frames over `stdin` / `stdout`.

use std::sync::Arc;

use dashmap::DashSet;
use dw_core::executor::ApprovalGate;
use dw_core::protocol::{ClientMsg, ServerMsg};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::mpsc;

use crate::server::{AppState, dispatch_client_msg};

const MAX_FRAME_BYTES: usize = 16 * 1024 * 1024;

/// Run the Native Messaging loop over `tokio::io::stdin()` and `tokio::io::stdout()`.
pub async fn run_stdio(state: AppState) -> anyhow::Result<()> {
    let stdin = tokio::io::stdin();
    let stdout = tokio::io::stdout();
    run_stream(stdin, stdout, state).await
}

/// Run the Native Messaging loop over any async reader/writer (also used by tests).
pub async fn run_stream<R, W>(mut reader: R, mut writer: W, state: AppState) -> anyhow::Result<()>
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let (out_tx, mut out_rx) = mpsc::channel::<ServerMsg>(128);
    let gate = Arc::new(ApprovalGate::new(out_tx.clone()));
    let active_runs = Arc::new(DashSet::<String>::new());
    let mut run_tasks = Vec::new();

    loop {
        tokio::select! {
            biased;
            Some(msg) = out_rx.recv() => {
                write_frame(&mut writer, &msg).await?;
            }
            frame = read_frame(&mut reader) => {
                match frame? {
                    Some(client_msg) => {
                        if let Some(handle) = dispatch_client_msg(
                            client_msg,
                            &state,
                            &gate,
                            &out_tx,
                            &active_runs,
                        ).await {
                            run_tasks.push(handle);
                        }
                    }
                    None => break,
                }
            }
        }
    }

    // Wait for any in-flight tasks and drain remaining outbound messages before closing stdout.
    drop(out_tx);
    for task in run_tasks {
        let _ = task.await;
    }
    for entry in active_runs.iter() {
        gate.cancel_run(entry.key());
    }
    drop(gate);
    while let Some(msg) = out_rx.recv().await {
        write_frame(&mut writer, &msg).await?;
    }
    Ok(())
}

async fn read_frame<R: AsyncRead + Unpin>(reader: &mut R) -> anyhow::Result<Option<ClientMsg>> {
    let mut len_buf = [0u8; 4];
    match reader.read_exact(&mut len_buf).await {
        Ok(_) => {}
        Err(err) if err.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(err) => return Err(err.into()),
    }

    let len = u32::from_ne_bytes(len_buf) as usize;
    if len > MAX_FRAME_BYTES {
        anyhow::bail!("native messaging frame exceeds {MAX_FRAME_BYTES} bytes: {len}");
    }

    let mut payload = vec![0u8; len];
    reader.read_exact(&mut payload).await?;
    let msg: ClientMsg = serde_json::from_slice(&payload)?;
    Ok(Some(msg))
}

async fn write_frame<W: AsyncWrite + Unpin>(writer: &mut W, msg: &ServerMsg) -> anyhow::Result<()> {
    let payload = serde_json::to_vec(msg)?;
    let len = u32::try_from(payload.len())?.to_ne_bytes();
    writer.write_all(&len).await?;
    writer.write_all(&payload).await?;
    writer.flush().await?;
    Ok(())
}
