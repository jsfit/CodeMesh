#!/usr/bin/env node
/**
 * Local AI Bridge — HTTP daemon on localhost for browser ↔ local CLI tools.
 * CommonJS so `pkg` can produce standalone EXE / macOS / Linux binaries.
 *
 * Env: BRIDGE_PORT (default 3210), BRIDGE_TOKEN, BRIDGE_ORIGINS (comma-separated)
 */
const express = require("express");
const cors = require("cors");
const { exec, execFile, spawn } = require("child_process");
const { promisify } = require("util");
const os = require("os");

const execFileAsync = promisify(execFile);

const PORT = Number(process.env.BRIDGE_PORT) || 3210;
const SECRET = process.env.BRIDGE_TOKEN || "local-ai-secret";

const DEFAULT_ORIGINS = [
  "http://localhost:3000",
  "http://127.0.0.1:3000",
  "http://localhost:5173",
  "http://127.0.0.1:5173",
  "https://yourdomain.com",
];

const ALLOWED_ORIGINS = process.env.BRIDGE_ORIGINS
  ? process.env.BRIDGE_ORIGINS.split(",").map((s) => s.trim()).filter(Boolean)
  : DEFAULT_ORIGINS;

const app = express();
app.use(express.json({ limit: "2mb" }));

app.use(
  cors({
    origin(origin, callback) {
      if (!origin || ALLOWED_ORIGINS.includes(origin)) {
        callback(null, true);
      } else {
        callback(new Error("Not allowed by CORS"));
      }
    },
    credentials: true,
  })
);

function authMiddleware(req, res, next) {
  if (req.method === "OPTIONS") {
    return next();
  }
  const token = req.headers.authorization;
  if (token !== `Bearer ${SECRET}`) {
    return res.status(403).json({ error: "Unauthorized" });
  }
  next();
}

app.use(authMiddleware);

function shellQuote(arg) {
  if (!/[^\w@%+=:,./-]/i.test(arg)) {
    return arg;
  }
  return `'${String(arg).replace(/'/g, `'\\''`)}'`;
}

async function detectTool(binary) {
  try {
    await execFileAsync(binary, ["--version"], {
      timeout: 5000,
      windowsHide: true,
    });
    return true;
  } catch {
    try {
      await execFileAsync(binary, ["-v"], {
        timeout: 5000,
        windowsHide: true,
      });
      return true;
    } catch {
      return false;
    }
  }
}

async function detectAllTools() {
  const [codex, claude, cursor] = await Promise.all([
    detectTool("codex"),
    detectTool("claude"),
    detectTool("cursor"),
  ]);
  return { codex, claude, cursor };
}

function runShellCommand(command, cwd) {
  const opts = {
    cwd: cwd || process.cwd(),
    maxBuffer: 50 * 1024 * 1024,
    timeout: 30 * 60 * 1000,
    windowsHide: true,
    shell: true,
  };
  return new Promise((resolve, reject) => {
    exec(command, opts, (err, stdout, stderr) => {
      if (err) {
        const msg = (stderr && stderr.trim()) || err.message;
        return reject(new Error(msg));
      }
      resolve(String(stdout ?? ""));
    });
  });
}

/**
 * Codex: `codex "text"` starts the interactive TUI and never exits without a TTY — bad for HTTP.
 * Use `codex exec` for one-shot, scriptable runs (see `codex exec --help`).
 * Stream mode: `codex exec --json` emits JSONL on stdout (forwarded as NDJSON by the bridge).
 * Claude: `-p` / `--print`; stream: `--output-format stream-json` (+ partial chunks when supported).
 */
function buildRunCommand(tool, prompt, cwd, mode = "buffer") {
  const stream = mode === "stream";
  const q = shellQuote(prompt);
  const workdir = cwd || process.cwd();
  const wd = shellQuote(workdir);
  const codexExtra = (process.env.BRIDGE_CODEX_EXTRA || "").trim();
  const claudeExtra = (process.env.BRIDGE_CLAUDE_EXTRA || "").trim();

  switch (tool) {
    case "codex": {
      const parts = [
        "codex exec --color never --skip-git-repo-check",
        stream ? "--json" : "",
        `-C ${wd}`,
        codexExtra,
        "--",
        q,
      ].filter((p) => p.length > 0);
      return parts.join(" ");
    }
    case "claude": {
      const streamFlags = stream
        ? "--output-format stream-json --include-partial-messages"
        : "";
      const parts = [
        "claude",
        "-p",
        streamFlags,
        claudeExtra,
        "--",
        q,
      ].filter((p) => p.length > 0);
      return parts.join(" ").replace(/\s+/g, " ");
    }
    case "cursor":
      return null;
    default:
      return null;
  }
}

/**
 * Runs a shell command and streams each complete stdout line to the client as NDJSON.
 * Codex `--json` and Claude `stream-json` emit line-delimited JSON; other text is forwarded as strings in `payload`.
 * @param {(obj: object) => void} writeEvent
 * @param {{ signal?: AbortSignal }} [options] - optional AbortSignal to kill the child (client disconnect)
 */
function runShellCommandStreaming(command, cwd, writeEvent, options = {}) {
  const { signal } = options;
  return new Promise((resolve, reject) => {
    const child = spawn(command, [], {
      cwd: cwd || process.cwd(),
      shell: true,
      windowsHide: true,
      env: process.env,
      signal,
    });

    let stderrLineBuf = "";
    let stdoutBuf = "";

    const flushStdoutChunk = (chunk) => {
      stdoutBuf += chunk;
      const lines = stdoutBuf.split("\n");
      stdoutBuf = lines.pop() || "";
      for (const line of lines) {
        if (line.length === 0) continue;
        let payload = line;
        try {
          payload = JSON.parse(line);
        } catch {
          /* keep raw string */
        }
        writeEvent({ type: "event", source: "stdout", payload });
      }
    };

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", flushStdoutChunk);
    child.stderr.on("data", (c) => {
      stderrLineBuf += c;
      const lines = stderrLineBuf.split("\n");
      stderrLineBuf = lines.pop() || "";
      for (const line of lines) {
        if (line.length === 0) continue;
        writeEvent({ type: "event", source: "stderr", payload: line });
      }
    });

    const timeoutMs = Number(process.env.BRIDGE_STREAM_TIMEOUT_MS) || 30 * 60 * 1000;
    const killTimer = setTimeout(() => {
      child.kill("SIGTERM");
    }, timeoutMs);

    const done = () => clearTimeout(killTimer);

    child.on("error", (err) => {
      done();
      reject(err);
    });

    child.on("close", (code, sig) => {
      done();
      const signalName = sig || null;

      if (stdoutBuf.length > 0) {
        const raw = stdoutBuf;
        let payload = raw;
        try {
          payload = JSON.parse(raw);
        } catch {
          /* raw */
        }
        writeEvent({ type: "event", source: "stdout", payload });
      }
      if (stderrLineBuf.trim()) {
        writeEvent({
          type: "event",
          source: "stderr",
          payload: stderrLineBuf.trim(),
        });
      }

      if (signalName === "SIGTERM" && signal && signal.aborted) {
        writeEvent({ type: "aborted", message: "Client disconnected" });
        resolve({ code, signal: signalName });
        return;
      }

      if (code === 0) {
        writeEvent({ type: "done", code: 0, signal: signalName });
        resolve({ code: 0, signal: signalName });
        return;
      }

      const msg =
        stderrLineBuf.trim() ||
        (code != null ? `Process exited with code ${code}` : "Process failed");
      writeEvent({
        type: "error",
        code,
        signal: signalName,
        message: msg,
      });
      resolve({ code, signal: signalName });
    });
  });
}

app.get("/health", (req, res) => {
  res.json({
    status: "ok",
    platform: os.platform(),
    arch: os.arch(),
    port: PORT,
  });
});

app.get("/tools", async (req, res) => {
  try {
    const tools = await detectAllTools();
    res.json(tools);
  } catch (e) {
    res.status(500).json({ error: String(e && e.message ? e.message : e) });
  }
});

function validateRunBody(body) {
  const { tool, prompt, cwd } = body || {};
  if (!tool || typeof prompt !== "string") {
    return { error: "Missing tool or prompt" };
  }
  if (tool === "cursor") {
    return {
      error:
        "The Cursor CLI only opens the editor; it cannot run AI prompts from the bridge. Use tool \"codex\" or \"claude\".",
    };
  }
  if (tool !== "codex" && tool !== "claude") {
    return { error: "Unsupported tool" };
  }
  return { tool, prompt, cwd };
}

app.post("/run", async (req, res) => {
  const parsed = validateRunBody(req.body);
  if (parsed.error) {
    return res.status(400).json({ error: parsed.error });
  }
  const { tool, prompt, cwd } = parsed;
  const command = buildRunCommand(tool, prompt, cwd);
  if (!command) {
    return res.status(400).json({ error: "Unsupported tool" });
  }

  try {
    const output = await runShellCommand(command, cwd);
    res.json({ success: true, output });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error && error.message ? error.message : String(error),
    });
  }
});

/**
 * NDJSON stream: one JSON object per line (Content-Type application/x-ndjson).
 * Read with fetch() + response.body.getReader() or axios onDownloadProgress.
 *
 * Events:
 * - { type: "event", source: "stdout"|"stderr", payload } — Codex/Claude structured or raw lines
 * - { type: "done", code: 0, signal }
 * - { type: "error", code, signal, message } — process exited non-zero (stream still ends cleanly)
 * - { type: "aborted", message } — client disconnected (AbortSignal)
 */
app.post("/run/stream", async (req, res) => {
  const parsed = validateRunBody(req.body);
  if (parsed.error) {
    return res.status(400).json({ error: parsed.error });
  }
  const { tool, prompt, cwd } = parsed;
  const command = buildRunCommand(tool, prompt, cwd, "stream");
  if (!command) {
    return res.status(400).json({ error: "Unsupported tool" });
  }

  res.status(200);
  res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");

  const writeEvent = (obj) => {
    res.write(`${JSON.stringify(obj)}\n`);
    if (typeof res.flush === "function") {
      res.flush();
    }
  };

  const ac = new AbortController();
  let streamEnded = false;
  const onClientGone = () => {
    if (!streamEnded) ac.abort();
  };
  req.on("aborted", onClientGone);
  res.on("close", onClientGone);

  try {
    await runShellCommandStreaming(command, cwd, writeEvent, {
      signal: ac.signal,
    });
  } catch (err) {
    writeEvent({
      type: "error",
      message: err && err.message ? err.message : String(err),
      fatal: true,
    });
  } finally {
    streamEnded = true;
    req.off("aborted", onClientGone);
    res.off("close", onClientGone);
    res.end();
  }
});

app.use((err, _req, res, _next) => {
  if (err && err.message === "Not allowed by CORS") {
    return res.status(403).json({ error: "CORS: origin not allowed" });
  }
  res.status(500).json({ error: String(err && err.message ? err.message : err) });
});

const server = app.listen(PORT, "127.0.0.1", () => {
  console.log(`
========================================
Local AI Bridge
http://127.0.0.1:${PORT}
Token: ${SECRET}
Origins: ${ALLOWED_ORIGINS.join(", ")}
========================================
`);
});

server.on("error", (err) => {
  if (err && err.code === "EADDRINUSE") {
    console.error(
      `Port ${PORT} is already in use. Set BRIDGE_PORT or stop the other process.`
    );
  } else {
    console.error(err);
  }
  process.exit(1);
});
