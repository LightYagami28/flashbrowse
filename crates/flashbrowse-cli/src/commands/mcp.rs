//! `flashbrowse mcp` - MCP stdio server for AI agents.

use flashbrowse_core::EngineSessionConfig;

/// Run the MCP server on stdio until stdin closes.
pub async fn run(config: EngineSessionConfig) -> anyhow::Result<()> {
    flashbrowse_mcp::serve_stdio_engine(config)
        .await
        .map_err(|e| anyhow::anyhow!("{e}"))?;
    Ok(())
}
