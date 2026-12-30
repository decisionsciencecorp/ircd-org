//! `toight-sidecar [--config FILE]` — see README.md.

use std::path::PathBuf;

use anyhow::{bail, Context, Result};
use tokio::signal::unix::{signal, SignalKind};

const USAGE: &str = "usage: toight-sidecar [--config FILE]   (default: ./config.toml)";

fn config_path() -> Result<PathBuf> {
    let mut args = std::env::args().skip(1);
    let mut path = PathBuf::from("config.toml");
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "-c" | "--config" => {
                path = PathBuf::from(args.next().context("--config needs a value")?);
            }
            "-h" | "--help" => {
                println!("{USAGE}");
                std::process::exit(0);
            }
            other => bail!("unknown argument {other:?}\n{USAGE}"),
        }
    }
    Ok(path)
}

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_max_level(tracing::Level::INFO)
        .with_writer(std::io::stderr)
        .init();
    let path = config_path()?;
    let cfg = toight_sidecar::Config::load(&path)?;
    let running = toight_sidecar::start(&cfg).await?;
    let mut term = signal(SignalKind::terminate()).context("install SIGTERM handler")?;
    tokio::select! {
        r = tokio::signal::ctrl_c() => r.context("wait for ctrl-c")?,
        _ = term.recv() => {}
    }
    tracing::info!("shutting down");
    running.stop().await
}
