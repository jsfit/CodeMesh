import "./style.css";

const SETTINGS_KEY = "local-ai-bridge-ui";
const CHAT_KEY = "local-ai-bridge-chat-v1";

const defaults = {
  baseUrl: "http://127.0.0.1:3210",
  token: "local-ai-secret",
};

function loadSettings() {
  try {
    return { ...defaults, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}") };
  } catch {
    return { ...defaults };
  }
}

function saveSettings(partial) {
  const next = { ...loadSettings(), ...partial };
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(next));
  return next;
}

function loadChatMessages() {
  try {
    const raw = localStorage.getItem(CHAT_KEY);
    if (!raw) return null;
    const data = JSON.parse(raw);
    return Array.isArray(data) ? data : null;
  } catch {
    return null;
  }
}

function saveChatMessages(messages) {
  try {
    const max = 200;
    const slice = messages.length > max ? messages.slice(-max) : messages;
    localStorage.setItem(CHAT_KEY, JSON.stringify(slice));
  } catch {
    /* quota */
  }
}

function authHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  };
}

async function bridgeFetch(baseUrl, path, token, options = {}) {
  const url = `${baseUrl.replace(/\/$/, "")}${path}`;
  return fetch(url, {
    ...options,
    headers: {
      ...authHeaders(token),
      ...options.headers,
    },
  });
}

function el(html) {
  const t = document.createElement("template");
  t.innerHTML = html.trim();
  return t.content.firstElementChild;
}

/** Append all top-level nodes from an HTML string (template may have several roots). */
function appendHtml(parent, html) {
  const t = document.createElement("template");
  t.innerHTML = html.trim();
  parent.append(...t.content.childNodes);
}

function escapeAttr(v) {
  return String(v)
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;");
}

function uid() {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

/** Each bridge call is stateless; include prior turns so Codex/Claude see the thread. */
const BRIDGE_HISTORY_MAX_CHARS = 28000;

function composeBridgePrompt(latestUserText, allMessages) {
  const prior = allMessages.slice(0, -2);
  const parts = [];
  let size = 0;

  for (const m of prior) {
    if (m.role !== "user" && m.role !== "assistant") continue;
    const body = (m.content || "").trim();
    if (!body) continue;
    const label = m.role === "user" ? "User" : "Assistant";
    const block = `${label}: ${body}`;
    if (size + block.length + 4 > BRIDGE_HISTORY_MAX_CHARS) break;
    parts.push(block);
    size += block.length + 4;
  }

  const transcript = parts.join("\n\n");
  if (!transcript) return latestUserText;

  return [
    "You are in a multi-turn chat. The following is the conversation so far in this UI session.",
    "Use it for context (e.g. “what was my previous message?”). Answer only the **latest** user message at the end; reply in plain language unless they ask for code or formatting.",
    "",
    "--- Conversation ---",
    transcript,
    "--- End ---",
    "",
    "Latest user message:",
    latestUserText,
  ].join("\n");
}

function streamClock() {
  return new Date().toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function summarizeText(s, max) {
  const t = String(s).replace(/\s+/g, " ").trim();
  if (t.length <= max) return t;
  return `${t.slice(0, max)}…`;
}

/**
 * Classify one decoded JSON payload from Codex/Claude JSONL streams.
 * Feeds three UI lanes: answer, reasoning, live trace.
 */
function parseStreamPayload(payload) {
  const out = {
    answerAppend: null,
    reasoningAppend: null,
    traceLine: null,
    metaLine: null,
    skipTrace: false,
  };

  if (payload == null) {
    out.skipTrace = true;
    return out;
  }

  if (typeof payload === "string") {
    const t = payload.trim();
    if (!t) {
      out.skipTrace = true;
      return out;
    }
    out.traceLine = summarizeText(payload, 160);
    return out;
  }

  if (typeof payload !== "object") {
    out.traceLine = String(payload);
    return out;
  }

  /* Claude Code stream-json (partial shapes) */
  if (payload.type === "content_block_delta" && payload.delta) {
    const d = payload.delta;
    if (d.type === "text_delta" && d.text != null) {
      out.answerAppend = String(d.text);
      out.traceLine = "claude · text";
      return out;
    }
    if (d.type === "thinking_delta" && d.thinking != null) {
      out.reasoningAppend = String(d.thinking);
      out.traceLine = "claude · thinking";
      return out;
    }
    out.traceLine = `claude · ${d.type || "delta"}`;
    return out;
  }

  if (payload.type === "message_delta" || payload.type === "message_start") {
    out.traceLine = `claude · ${payload.type}`;
    return out;
  }

  const m = payload.msg;
  if (m && typeof m === "object") {
    const type = m.type || "";
    const tl = String(type).toLowerCase();

    if (type === "agent_message" && m.message != null) {
      out.answerAppend = String(m.message);
      out.traceLine = `answer · ${summarizeText(m.message, 100)}`;
      return out;
    }

    if (
      tl.includes("reason") ||
      tl.includes("think") ||
      tl.includes("thought") ||
      tl === "chain_of_thought"
    ) {
      const chunk =
        m.text ??
        m.message ??
        m.summary ??
        m.delta ??
        m.content ??
        (typeof m.chunk === "string" ? m.chunk : null);
      if (chunk != null) {
        out.reasoningAppend =
          typeof chunk === "string" ? chunk : JSON.stringify(chunk, null, 2);
      } else {
        out.reasoningAppend = JSON.stringify(m, null, 2);
      }
      out.traceLine = `reasoning · ${type || "event"}`;
      return out;
    }

    if (type === "token_count") {
      const ro = m.reasoning_output_tokens;
      out.metaLine = `Tokens in ${m.input_tokens ?? "?"} · out ${m.output_tokens ?? "?"}${ro != null ? ` · reasoning out ${ro}` : ""} · total ${m.total_tokens ?? "?"}`;
      out.traceLine = `tokens · out ${m.output_tokens ?? "?"}`;
      return out;
    }

    if (type === "task_started") {
      out.traceLine = "task_started";
      return out;
    }

    out.traceLine = `event · ${type || "msg"}`;
    return out;
  }

  if (payload.prompt != null && Object.keys(payload).length <= 2) {
    out.skipTrace = true;
    return out;
  }

  if (payload.model && payload.provider && !payload.msg) {
    const effort = payload["reasoning effort"] ?? payload.reasoning_effort ?? "";
    out.traceLine = `session · ${payload.provider} · ${payload.model}${effort ? ` · ${effort}` : ""}`;
    return out;
  }

  for (const k of ["reasoning", "reasoning_summary", "thought", "thinking"]) {
    if (payload[k] != null) {
      const v = payload[k];
      out.reasoningAppend = typeof v === "string" ? v : JSON.stringify(v, null, 2);
      out.traceLine = `payload · ${k}`;
      return out;
    }
  }

  const raw = JSON.stringify(payload);
  out.traceLine = `json · ${summarizeText(raw, 130)}`;
  return out;
}

/** If stdout is Codex `--json` style JSONL, split into answer / reasoning / trace for the same UI. */
function parseBufferedCodexJsonl(text) {
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) return null;
  if (!lines.every((l) => l.startsWith("{") || l.startsWith("["))) return null;

  let answer = "";
  let reasoning = "";
  let streamTrace = "";
  let meta = "";

  for (const line of lines) {
    try {
      const obj = JSON.parse(line);
      const p = parseStreamPayload(obj);
      if (!p.skipTrace && p.traceLine) {
        streamTrace += (streamTrace ? "\n" : "") + `[log] ${p.traceLine}`;
      }
      if (p.answerAppend) answer = p.answerAppend;
      if (p.reasoningAppend) {
        reasoning += (reasoning && !reasoning.endsWith("\n") ? "\n" : "") + p.reasoningAppend;
      }
      if (p.metaLine) meta = p.metaLine;
    } catch {
      return null;
    }
  }

  if (!streamTrace && !answer && !reasoning) return null;
  return {
    content: answer || text,
    reasoning,
    streamTrace,
    meta,
  };
}

let pollTimer = null;
let streamAbort = null;
let messages = [];
let busy = false;

function render() {
  const s = loadSettings();
  const app = document.getElementById("app");
  app.innerHTML = "";

  const saved = loadChatMessages();
  messages = saved && saved.length ? saved : [];

  appendHtml(
    app,
    `
    <div class="app-shell">
      <header class="topbar">
        <div class="topbar-brand">
          <strong>Local AI Bridge</strong>
          <span>Runs through your machine · <code>node agent.js</code></span>
        </div>
        <div class="topbar-actions">
          <div class="pill" id="conn-pill" data-state="warn">
            <span class="dot"></span>
            <span id="conn-label">…</span>
          </div>
          <button type="button" class="btn btn-ghost btn-icon" id="btn-new-chat" title="New chat">＋</button>
          <button type="button" class="btn btn-ghost btn-icon" id="btn-settings" title="Settings">⚙</button>
        </div>
      </header>

      <main class="chat-main">
        <div class="chat-thread" id="thread" role="log" aria-live="polite" aria-relevant="additions"></div>
      </main>

      <div class="composer-wrap">
        <div class="composer">
          <textarea id="composer-input" rows="1" placeholder="Message…" autocomplete="off"></textarea>
          <div class="composer-actions">
            <button type="button" class="btn btn-primary btn-icon" id="btn-send" title="Send">➤</button>
            <button type="button" class="btn btn-danger btn-icon hidden" id="btn-stop" title="Stop">■</button>
          </div>
        </div>
        <p class="composer-hint"><kbd>Enter</kbd> send · <kbd>Shift</kbd>+<kbd>Enter</kbd> new line</p>
      </div>
    </div>

    <div class="settings-backdrop" id="settings-backdrop" aria-hidden="true"></div>
    <aside class="settings-drawer" id="settings-drawer" aria-hidden="true">
      <div class="settings-head">
        Settings
        <button type="button" class="btn btn-ghost btn-icon" id="btn-close-settings">✕</button>
      </div>
      <div class="settings-body">
        <div class="settings-section">
          <h3>Connection</h3>
          <label for="baseUrl">Bridge URL</label>
          <input type="text" id="baseUrl" autocomplete="off" value="${escapeAttr(s.baseUrl)}" />
          <label for="token" style="margin-top:0.65rem">Token</label>
          <input type="password" id="token" autocomplete="off" value="${escapeAttr(s.token)}" />
          <div class="row" style="margin-top:0.65rem">
            <button type="button" class="btn btn-ghost" id="btn-save">Save</button>
            <button type="button" class="btn btn-ghost" id="btn-ping">Ping</button>
          </div>
          <p class="hint" id="health-meta"></p>
        </div>
        <div class="settings-section">
          <h3>CLI tools</h3>
          <div class="tools" id="tools-box">
            <span class="tool-tag off">…</span>
          </div>
        </div>
        <div class="settings-section">
          <h3>Model / tool</h3>
          <div class="radio-row">
            <label><input type="radio" name="tool" value="codex" checked /> codex</label>
            <label><input type="radio" name="tool" value="claude" /> claude</label>
          </div>
        </div>
        <div class="settings-section">
          <h3>Working directory</h3>
          <input type="text" id="cwd" placeholder="/path/to/project (optional)" autocomplete="off" />
        </div>
        <div class="settings-section">
          <div class="toggle">
            <label><input type="checkbox" id="stream" checked /> Stream responses</label>
          </div>
          <p class="hint">Streaming shows tokens as they arrive (recommended). Off waits for the full reply.</p>
        </div>
      </div>
      <div class="settings-foot">Bridge must allow this origin (e.g. <code>http://localhost:5173</code>).</div>
    </aside>
  `
  );

  const root = app;

  const thread = root.querySelector("#thread");
  const inputEl = root.querySelector("#composer-input");
  const btnSend = root.querySelector("#btn-send");
  const btnStop = root.querySelector("#btn-stop");
  const btnNew = root.querySelector("#btn-new-chat");
  const btnSettings = root.querySelector("#btn-settings");
  const backdrop = root.querySelector("#settings-backdrop");
  const drawer = root.querySelector("#settings-drawer");
  const btnCloseSettings = root.querySelector("#btn-close-settings");
  const baseUrlEl = root.querySelector("#baseUrl");
  const tokenEl = root.querySelector("#token");
  const toolsBox = root.querySelector("#tools-box");
  const healthMeta = root.querySelector("#health-meta");
  const connPill = root.querySelector("#conn-pill");
  const connLabel = root.querySelector("#conn-label");
  const streamEl = root.querySelector("#stream");
  const btnSave = root.querySelector("#btn-save");
  const btnPing = root.querySelector("#btn-ping");

  function openSettings(open) {
    backdrop.classList.toggle("open", open);
    drawer.classList.toggle("open", open);
    backdrop.setAttribute("aria-hidden", open ? "false" : "true");
    drawer.setAttribute("aria-hidden", open ? "false" : "true");
  }

  function persistMessages() {
    saveChatMessages(messages);
  }

  function scrollThread() {
    requestAnimationFrame(() => {
      thread.scrollTop = thread.scrollHeight;
    });
  }

  function appendMessageToDom(m) {
    if (m.role === "system") {
      const node = el(`
        <div class="msg msg-system" data-id="${escapeAttr(m.id)}">
          <div class="msg-body">
            <div class="msg-bubble">${escapeHtml(m.content)}</div>
          </div>
        </div>
      `);
      thread.appendChild(node);
      return node;
    }

    if (m.role === "user") {
      const node = el(`
        <div class="msg msg-user" data-id="${escapeAttr(m.id)}">
          <div class="msg-avatar">You</div>
          <div class="msg-body">
            <div class="msg-bubble msg-text">${escapeHtml(m.content)}</div>
          </div>
        </div>
      `);
      thread.appendChild(node);
      return node;
    }

    const errClass = m.error ? " msg-error" : "";
    const node = el(`
      <div class="msg msg-assistant${errClass}" data-id="${escapeAttr(m.id)}">
        <div class="msg-avatar">AI</div>
        <div class="msg-body">
          <div class="msg-bubble msg-assistant-inner">
            <div class="msg-stream-blocks">
              <details class="msg-panel msg-reasoning-wrap is-empty" open>
                <summary><span class="panel-title">Reasoning</span><span class="panel-badge live">Live</span></summary>
                <pre class="msg-reasoning"></pre>
              </details>
              <details class="msg-panel msg-trace-wrap is-empty" open>
                <summary><span class="panel-title">Stream</span><span class="panel-badge live">Live</span></summary>
                <pre class="msg-trace"></pre>
              </details>
              <div class="msg-answer-wrap">
                <div class="msg-answer-label">Answer</div>
                <div class="msg-text"></div>
              </div>
            </div>
            <div class="msg-typing" aria-hidden="true"><span></span><span></span><span></span></div>
            <div class="msg-meta"></div>
            <pre class="msg-raw hidden"></pre>
          </div>
        </div>
      </div>
    `);
    thread.appendChild(node);
    const reasoningWrap = node.querySelector(".msg-reasoning-wrap");
    const traceWrap = node.querySelector(".msg-trace-wrap");
    const reasoningEl = node.querySelector(".msg-reasoning");
    const traceEl = node.querySelector(".msg-trace");
    const textEl = node.querySelector(".msg-text");
    const typingEl = node.querySelector(".msg-typing");
    const metaEl = node.querySelector(".msg-meta");
    const rawEl = node.querySelector(".msg-raw");
    const liveBadges = node.querySelectorAll(".panel-badge.live");

    if (m.streaming) {
      textEl.textContent = "";
      reasoningEl.textContent = "";
      traceEl.textContent = "";
      typingEl.style.display = "flex";
    } else {
      typingEl.style.display = "none";
      textEl.textContent = m.content || "";
      reasoningEl.textContent = m.reasoning || "";
      traceEl.textContent = m.streamTrace || "";
      if (m.meta) metaEl.textContent = m.meta;
      if (m.rawDetail) {
        rawEl.textContent = m.rawDetail;
        rawEl.classList.remove("hidden");
      }
      if ((m.reasoning || "").trim()) reasoningWrap.classList.remove("is-empty");
      if ((m.streamTrace || "").trim()) traceWrap.classList.remove("is-empty");
      liveBadges.forEach((b) => {
        b.textContent = "Done";
        b.classList.remove("live");
        b.classList.add("done");
      });
    }
    return node;
  }

  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  }

  function redrawThread() {
    thread.innerHTML = "";
    if (messages.length === 0) {
      messages.push({
        id: uid(),
        role: "system",
        content:
          "Start a conversation. Each send includes earlier messages in this chat as context for the CLI (the bridge itself is stateless). Open Settings ⚙ to check the connection.",
      });
    }
    for (const m of messages) {
      appendMessageToDom(m);
    }
    scrollThread();
    persistMessages();
  }

  function updateAssistantDom(id, patch) {
    const idx = messages.findIndex((x) => x.id === id);
    if (idx < 0) return;
    Object.assign(messages[idx], patch);
    persistMessages();

    const safe = typeof CSS !== "undefined" && CSS.escape ? CSS.escape(id) : id.replace(/"/g, '\\"');
    const node = thread.querySelector(`[data-id="${safe}"]`);
    if (!node) return;
    const m = messages[idx];
    const reasoningWrap = node.querySelector(".msg-reasoning-wrap");
    const traceWrap = node.querySelector(".msg-trace-wrap");
    const reasoningEl = node.querySelector(".msg-reasoning");
    const traceEl = node.querySelector(".msg-trace");
    const textEl = node.querySelector(".msg-text");
    const typingEl = node.querySelector(".msg-typing");
    const metaEl = node.querySelector(".msg-meta");
    const rawEl = node.querySelector(".msg-raw");
    const liveBadges = node.querySelectorAll(".panel-badge.live");

    if (patch.content != null && textEl) textEl.textContent = m.content;
    if (patch.reasoning != null && reasoningEl) {
      reasoningEl.textContent = m.reasoning || "";
      if ((m.reasoning || "").trim()) reasoningWrap.classList.remove("is-empty");
    }
    if (patch.streamTrace != null && traceEl) {
      traceEl.textContent = m.streamTrace || "";
      if ((m.streamTrace || "").trim()) traceWrap.classList.remove("is-empty");
    }

    const hasBody = !!(m.content || m.reasoning || m.streamTrace);
    if (typingEl && hasBody) typingEl.style.display = "none";

    if (patch.streaming === false) {
      liveBadges.forEach((badge) => {
        badge.textContent = "Done";
        badge.classList.remove("live");
        badge.classList.add("done");
      });
    }

    if (patch.meta != null && metaEl) metaEl.textContent = m.meta || "";
    if (patch.rawDetail != null && rawEl) {
      if (m.rawDetail) {
        rawEl.textContent = m.rawDetail;
        rawEl.classList.remove("hidden");
      }
    }
    if (patch.error) node.classList.add("msg-error");
    scrollThread();
  }

  async function ping() {
    const baseUrl = baseUrlEl.value.trim();
    const token = tokenEl.value.trim();
    connPill.dataset.state = "warn";
    connLabel.textContent = "…";

    try {
      const res = await bridgeFetch(baseUrl, "/health", token);
      if (!res.ok) {
        throw new Error(res.status === 403 ? "Unauthorized" : `HTTP ${res.status}`);
      }
      const data = await res.json();
      connPill.dataset.state = "ok";
      connLabel.textContent = "Live";
      connLabel.title = `${data.platform} ${data.arch} · port ${data.port}`;
      return true;
    } catch (e) {
      connPill.dataset.state = "bad";
      connLabel.textContent = "Off";
      connLabel.title = e.message || String(e);
      return false;
    }
  }

  async function loadTools() {
    const baseUrl = baseUrlEl.value.trim();
    const token = tokenEl.value.trim();
    toolsBox.innerHTML = '<span class="tool-tag off">…</span>';
    try {
      const res = await bridgeFetch(baseUrl, "/tools", token);
      if (!res.ok) throw new Error();
      const t = await res.json();
      toolsBox.innerHTML = "";
      for (const name of ["codex", "claude", "cursor"]) {
        const on = !!t[name];
        toolsBox.appendChild(
          el(`<span class="tool-tag ${on ? "on" : "off"}">${name}${on ? "" : " · missing"}</span>`)
        );
      }
    } catch {
      toolsBox.innerHTML = '<span class="tool-tag off">Unavailable</span>';
    }
  }

  function setBusy(v) {
    busy = v;
    btnSend.disabled = v;
    inputEl.disabled = v;
    btnStop.classList.toggle("hidden", !v);
  }

  async function sendMessage() {
    const text = inputEl.value.trim();
    if (!text || busy) return;

    inputEl.value = "";
    inputEl.style.height = "auto";

    const userMsg = { id: uid(), role: "user", content: text };
    messages.push(userMsg);
    appendMessageToDom(userMsg);
    persistMessages();
    scrollThread();

    const assistantId = uid();
    const assistantMsg = {
      id: assistantId,
      role: "assistant",
      content: "",
      reasoning: "",
      streamTrace: "",
      streaming: true,
      meta: "",
      rawDetail: "",
      error: false,
    };
    messages.push(assistantMsg);
    appendMessageToDom(assistantMsg);
    persistMessages();
    scrollThread();

    const baseUrl = baseUrlEl.value.trim();
    const token = tokenEl.value.trim();
    const tool = root.querySelector('input[name="tool"]:checked')?.value || "codex";
    const cwdRaw = root.querySelector("#cwd").value.trim();
    const body = {
      tool,
      prompt: composeBridgePrompt(text, messages),
    };
    if (cwdRaw) body.cwd = cwdRaw;

    setBusy(true);
    streamAbort = new AbortController();

    if (streamEl.checked) {
      await runStreamChat(baseUrl, token, body, assistantId);
    } else {
      await runBufferedChat(baseUrl, token, body, assistantId);
    }

    streamAbort = null;
    setBusy(false);
  }

  async function runBufferedChat(baseUrl, token, body, assistantId) {
    let content = "";
    let meta = "";
    let rawLines = [];
    let err = false;

    try {
      const res = await bridgeFetch(baseUrl, "/run", token, {
        method: "POST",
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        content = typeof data.error === "string" ? data.error : JSON.stringify(data, null, 2);
        err = true;
      } else if (data.success) {
        content = data.output || "(no output)";
      } else {
        content = data.error || JSON.stringify(data);
        err = true;
      }
    } catch (e) {
      content = e.message || String(e);
      err = true;
    }

    const parsed = !err && content ? parseBufferedCodexJsonl(content) : null;
    if (parsed) {
      updateAssistantDom(assistantId, {
        streaming: false,
        content: parsed.content,
        reasoning: parsed.reasoning,
        streamTrace: parsed.streamTrace,
        meta: parsed.meta,
        error: err,
        rawDetail: "",
      });
    } else {
      updateAssistantDom(assistantId, {
        streaming: false,
        content,
        reasoning: "",
        streamTrace: "",
        meta,
        error: err,
        rawDetail: rawLines.length ? rawLines.join("\n") : "",
      });
    }
  }

  async function runStreamChat(baseUrl, token, body, assistantId) {
    let mainText = "";
    let reasoningText = "";
    let streamTrace = "";
    let meta = "";
    const rawLines = [];
    let err = false;

    const bumpUi = () => {
      updateAssistantDom(assistantId, {
        content: mainText,
        reasoning: reasoningText,
        streamTrace,
        meta,
        rawDetail: rawLines.length ? rawLines.join("\n\n") : "",
        streaming: true,
        error: err,
      });
    };

    try {
      const res = await fetch(`${baseUrl.replace(/\/$/, "")}/run/stream`, {
        method: "POST",
        headers: authHeaders(token),
        body: JSON.stringify(body),
        signal: streamAbort.signal,
      });

      if (!res.ok) {
        const t = await res.text();
        updateAssistantDom(assistantId, {
          streaming: false,
          content: t || `HTTP ${res.status}`,
          error: true,
        });
        return;
      }

      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;

          let msg;
          try {
            msg = JSON.parse(line);
          } catch {
            rawLines.push(line);
            streamTrace += `${streamTrace ? "\n" : ""}[${streamClock()}] raw · ${summarizeText(line, 140)}`;
            bumpUi();
            continue;
          }

          if (msg.type === "event" && msg.source === "stdout") {
            const p = parseStreamPayload(msg.payload);
            if (!p.skipTrace && p.traceLine) {
              streamTrace += `${streamTrace ? "\n" : ""}[${streamClock()}] ${p.traceLine}`;
            }
            if (p.answerAppend) mainText += p.answerAppend;
            if (p.reasoningAppend) {
              reasoningText +=
                (reasoningText && !reasoningText.endsWith("\n") ? "\n" : "") + p.reasoningAppend;
            }
            if (p.metaLine) meta = p.metaLine;
            bumpUi();
          } else if (msg.type === "event" && msg.source === "stderr") {
            const se =
              typeof msg.payload === "string" ? msg.payload : JSON.stringify(msg.payload);
            streamTrace += `${streamTrace ? "\n" : ""}[${streamClock()}] stderr · ${summarizeText(se, 200)}`;
            bumpUi();
          } else if (msg.type === "done") {
            streamTrace += `${streamTrace ? "\n" : ""}[${streamClock()}] stream · finished (exit ${msg.code})`;
            bumpUi();
          } else if (msg.type === "aborted") {
            meta = "Stopped";
            err = true;
            streamTrace += `${streamTrace ? "\n" : ""}[${streamClock()}] aborted`;
            bumpUi();
          } else if (msg.type === "error") {
            rawLines.push(msg.message || JSON.stringify(msg));
            streamTrace += `${streamTrace ? "\n" : ""}[${streamClock()}] error · ${summarizeText(msg.message || JSON.stringify(msg), 160)}`;
            err = err || !!msg.fatal;
            bumpUi();
          }
        }
      }
    } catch (e) {
      if (e.name === "AbortError") {
        meta = "Stopped";
        err = true;
        streamTrace += `${streamTrace ? "\n" : ""}[${streamClock()}] cancelled`;
      } else {
        mainText = mainText || e.message || String(e);
        err = true;
      }
    }

    updateAssistantDom(assistantId, {
      streaming: false,
      content: mainText || (err ? "(error)" : ""),
      reasoning: reasoningText,
      streamTrace,
      meta,
      rawDetail: rawLines.length ? rawLines.join("\n\n") : "",
      error: err && !mainText,
    });
  }

  function newChat() {
    if (busy) streamAbort?.abort();
    messages = [];
    redrawThread();
  }

  btnSend.addEventListener("click", () => sendMessage());
  btnStop.addEventListener("click", () => streamAbort?.abort());
  btnNew.addEventListener("click", () => newChat());

  btnSettings.addEventListener("click", () => openSettings(true));
  btnCloseSettings.addEventListener("click", () => openSettings(false));
  backdrop.addEventListener("click", () => openSettings(false));

  btnSave.addEventListener("click", () => {
    saveSettings({
      baseUrl: baseUrlEl.value.trim(),
      token: tokenEl.value.trim(),
    });
    healthMeta.textContent = "Saved.";
    ping().then((ok) => ok && loadTools());
  });

  btnPing.addEventListener("click", () => {
    ping().then((ok) => {
      healthMeta.textContent = ok ? "Reachable." : "Unreachable.";
      if (ok) loadTools();
    });
  });

  inputEl.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      sendMessage();
    }
  });

  inputEl.addEventListener("input", () => {
    inputEl.style.height = "auto";
    inputEl.style.height = `${Math.min(inputEl.scrollHeight, 200)}px`;
  });

  baseUrlEl.addEventListener("change", () => ping().then((ok) => ok && loadTools()));
  tokenEl.addEventListener("change", () => ping().then((ok) => ok && loadTools()));

  redrawThread();

  ping().then((ok) => ok && loadTools());
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(() => ping().then((ok) => ok && loadTools()), 20000);

  window.addEventListener(
    "beforeunload",
    () => {
      if (pollTimer) clearInterval(pollTimer);
    },
    { once: true }
  );
}

render();
