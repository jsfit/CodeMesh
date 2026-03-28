#!/usr/bin/env node
/**
 * Local AI Bridge — HTTP daemon on localhost for browser ↔ local CLI tools.
 * CommonJS so `pkg` can produce standalone EXE / macOS / Linux binaries.
 *
 * Env: BRIDGE_PORT (default 3210), BRIDGE_TOKEN, BRIDGE_ORIGINS (comma-separated)
 */
const express = require("express");
const cors = require("cors");
const { exec, execFile } = require("child_process");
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
 * Claude: use `-p` / `--print` for non-interactive output (see `claude --help`).
 */
function buildRunCommand(tool, prompt, cwd) {
  const q = shellQuote(prompt);
  const workdir = cwd || process.cwd();
  const wd = shellQuote(workdir);
  const codexExtra = (process.env.BRIDGE_CODEX_EXTRA || "").trim();
  const claudeExtra = (process.env.BRIDGE_CLAUDE_EXTRA || "").trim();

  switch (tool) {
    case "codex": {
      const parts = [
        "codex exec --color never --skip-git-repo-check",
        `-C ${wd}`,
        codexExtra,
        "--",
        q,
      ].filter((p) => p.length > 0);
      return parts.join(" ");
    }
    case "claude": {
      const parts = ["claude", "-p", claudeExtra, "--", q].filter(
        (p) => p.length > 0
      );
      return parts.join(" ");
    }
    case "cursor":
      return null;
    default:
      return null;
  }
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

app.post("/run", async (req, res) => {
  const body = req.body || {};
  const { tool, prompt, cwd } = body;
  if (!tool || typeof prompt !== "string") {
    return res.status(400).json({ error: "Missing tool or prompt" });
  }

  if (tool === "cursor") {
    return res.status(400).json({
      error:
        "The Cursor CLI only opens the editor; it cannot run AI prompts from the bridge. Use tool \"codex\" or \"claude\".",
    });
  }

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
