#!/usr/bin/env node
/**
 * Stdio bridge for the agent route.
 *
 * MiniMax Code starts this file as the flashbrowse MCP server. It owns no
 * browser and no MCP session: it forwards newline-delimited JSON-RPC to the
 * runner's relay socket, so the agent and the runner share one live flashbrowse
 * MCP session and the runner can score the page after the agent exits.
 *
 * The socket path comes from FLASHBROWSE_MCP_RELAY_SOCKET and falls back to the
 * runner default, so the registered server needs no environment of its own.
 */

import net from "node:net";
import readline from "node:readline";

const socketPath =
  process.env.FLASHBROWSE_MCP_RELAY_SOCKET ?? "/tmp/flashbrowse-mcode-eval.sock";

const socket = net.createConnection(socketPath);

socket.on("error", (err) => {
  process.stderr.write(`flashbrowse mcp bridge: ${err.message}\n`);
  process.exit(1);
});

socket.on("connect", () => {
  readline.createInterface({ input: process.stdin }).on("line", (line) => {
    if (line.trim()) socket.write(`${line}\n`);
  });
  readline.createInterface({ input: socket }).on("line", (line) => {
    // stdout carries JSON-RPC only; diagnostics go to stderr.
    if (line.trim()) process.stdout.write(`${line}\n`);
  });
  process.stdin.on("end", () => socket.end());
});

socket.on("close", () => process.exit(0));
