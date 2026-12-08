#!/usr/bin/env node
// Smoke-test the project's MCP-to-LSP bridge.
//
// Run after `bash scripts/setup-agent-lsp.sh`:
//   node scripts/check-agent-lsp.mjs
//
// It starts scripts/agent-lsp.sh the same way OpenCode does, then asks each
// language server for a document outline. Exits non-zero with the server log
// tail when a language is unavailable.

import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");
const targets = [
  ["rust", "crates/planrs-wasm/src/workspace_core.rs"],
  ["typescript", "web/src/lib/api/chunks.ts"],
  ["svelte", "web/src/lib/components/auth/UserProfile.svelte"],
];
const requiredTools = [
  "get_definition",
  "get_references",
  "get_hover",
  "get_document_symbols",
  "workspace_symbol_search",
  "get_diagnostics",
];
const REQUEST_TIMEOUT_MS = 90_000;
const INDEX_RETRY_MS = 60_000;

const child = spawn("bash", ["scripts/agent-lsp.sh"], {
  cwd: root,
  stdio: ["pipe", "pipe", "pipe"],
  env: process.env,
});

let stderrTail = "";
child.stderr.setEncoding("utf8");
child.stderr.on("data", (chunk) => {
  stderrTail = (stderrTail + chunk).slice(-8000);
});

const rl = createInterface({ input: child.stdout });
const pending = new Map();
let nextId = 1;

rl.on("line", (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message.id === undefined) return;
  const waiter = pending.get(message.id);
  if (!waiter) return;
  pending.delete(message.id);
  clearTimeout(waiter.timer);
  waiter.resolve(message);
});

function request(method, params) {
  const id = nextId++;
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`${method} timed out after ${REQUEST_TIMEOUT_MS} ms`));
    }, REQUEST_TIMEOUT_MS);
    pending.set(id, { resolve, timer });
  });
}

function notify(method, params) {
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
}

function toolText(response) {
  const text = response?.result?.content?.find((part) => part.type === "text")?.text;
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function isIndexing(response) {
  if (response?.error?.message?.includes("still initializing")) return true;
  const body = toolText(response);
  if (typeof body === "string") return body.includes("still initializing");
  return body?.indexing_in_progress === true;
}

async function outline(language, relativePath) {
  const filePath = `${root}/${relativePath}`;
  const deadline = Date.now() + INDEX_RETRY_MS;
  for (;;) {
    const response = await request("tools/call", {
      name: "get_document_symbols",
      arguments: { file_path: filePath },
    });
    const body = toolText(response);
    const symbols = body?.symbols ?? body?.result?.symbols;
    if (Array.isArray(symbols) && symbols.length > 0) {
      return symbols.length;
    }
    // An empty outline can be a server that is still loading the file even
    // when it does not flag indexing; retry before treating it as a failure.
    if (Date.now() < deadline && (isIndexing(response) || Array.isArray(symbols))) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      continue;
    }
    throw new Error(
      `${language} outline failed for ${relativePath}: ${JSON.stringify(response).slice(0, 1000)}`,
    );
  }
}

function fail(message) {
  console.error(`FAIL ${message}`);
  if (stderrTail) console.error("--- bridge log tail ---\n" + stderrTail.trim());
  child.kill("SIGTERM");
  process.exit(1);
}

try {
  await request("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "planrs-lsp-check", version: "1" },
  });
  notify("notifications/initialized", {});

  const listed = await request("tools/list", {});
  const names = new Set((listed.result?.tools ?? []).map((tool) => tool.name));
  const missing = requiredTools.filter((name) => !names.has(name));
  if (missing.length > 0) fail(`missing tools: ${missing.join(", ")}`);

  for (const [language, relativePath] of targets) {
    const count = await outline(language, relativePath);
    console.log(`PASS ${language} outline: ${relativePath} (${count} symbols)`);
  }

  console.log("PASS agent LSP bridge");
  child.kill("SIGTERM");
  process.exit(0);
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}
