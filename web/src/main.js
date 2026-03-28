import "./style.css";

const STORAGE_KEY = "local-ai-bridge-ui";

const defaults = {
  baseUrl: "http://127.0.0.1:3210",
  token: "local-ai-secret",
};

function loadSettings() {
  try {
    return { ...defaults, ...JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}") };
  } catch {
    return { ...defaults };
  }
}

function saveSettings(partial) {
  const next = { ...loadSettings(), ...partial };
  localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  return next;
}

function authHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  };
}

async function bridgeFetch(baseUrl, path, token, options = {}) {
  const url = `${baseUrl.replace(/\/$/, "")}${path}`;
  const res = await fetch(url, {
    ...options,
    headers: {
      ...authHeaders(token),
      ...options.headers,
    },
  });
  return res;
}

function el(html) {
  const t = document.createElement("template");
  t.innerHTML = html.trim();
  return t.content.firstElementChild;
}

function escapeAttr(v) {
  return String(v)
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;");
}

let pollTimer = null;
let streamAbort = null;

function render() {
  const s = loadSettings();
  const app = document.getElementById("app");
  app.innerHTML = "";

  const root = el(`
    <div>
      <header>
        <div>
          <h1>Local AI Bridge</h1>
          <p>Talk to Codex or Claude on your machine through the daemon on <code>127.0.0.1</code>. Start the bridge with <code>node agent.js</code> first.</p>
        </div>
        <div class="pill" id="conn-pill" data-state="warn">
          <span class="dot"></span>
          <span id="conn-label">Checking…</span>
        </div>
      </header>

      <div class="grid grid-2">
        <div class="card">
          <h2>Connection</h2>
          <label for="baseUrl">Bridge URL</label>
          <input type="text" id="baseUrl" autocomplete="off" value="${escapeAttr(s.baseUrl)}" />
          <label for="token" style="margin-top:0.75rem">Token</label>
          <input type="password" id="token" autocomplete="off" value="${escapeAttr(s.token)}" />
          <div class="row" style="margin-top:0.85rem">
            <button type="button" class="btn btn-ghost" id="btn-save">Save</button>
            <button type="button" class="btn btn-ghost" id="btn-ping">Ping bridge</button>
          </div>
          <p class="hint" id="health-meta"></p>
        </div>

        <div class="card">
          <h2>CLI tools detected</h2>
          <div class="tools" id="tools-box">
            <span class="tool-tag off">…</span>
          </div>
          <p class="hint">Run is only supported for <strong>codex</strong> and <strong>claude</strong>.</p>
        </div>
      </div>

      <div class="card" style="margin-top:1rem">
        <h2>Run</h2>
        <fieldset>
          <legend>Tool</legend>
          <div class="radio-row">
            <label><input type="radio" name="tool" value="codex" checked /> codex</label>
            <label><input type="radio" name="tool" value="claude" /> claude</label>
          </div>
        </fieldset>
        <label for="cwd" style="margin-top:0.85rem">Working directory (optional)</label>
        <input type="text" id="cwd" placeholder="/path/to/project" autocomplete="off" />
        <label for="prompt" style="margin-top:0.75rem">Prompt</label>
        <textarea id="prompt" placeholder="Describe what you want the CLI to do…"></textarea>
        <div class="row" style="margin-top:0.75rem">
          <div class="toggle">
            <label><input type="checkbox" id="stream" checked /> Stream response (NDJSON)</label>
          </div>
        </div>
        <div class="row" style="margin-top:0.85rem">
          <button type="button" class="btn btn-primary" id="btn-run">Run</button>
          <button type="button" class="btn btn-danger hidden" id="btn-stop">Stop</button>
          <button type="button" class="btn btn-ghost" id="btn-clear">Clear output</button>
        </div>
      </div>

      <div class="card" style="margin-top:1rem">
        <h2>Output</h2>
        <div class="output" id="output" role="log" aria-live="polite"></div>
      </div>
    </div>
  `);

  app.appendChild(root);

  const $ = (id) => root.querySelector(`#${id}`);
  const baseUrlEl = $("baseUrl");
  const tokenEl = $("token");
  const toolsBox = $("tools-box");
  const healthMeta = $("health-meta");
  const connPill = $("conn-pill");
  const connLabel = $("conn-label");
  const outputEl = $("output");
  const streamEl = $("stream");
  const btnRun = $("btn-run");
  const btnStop = $("btn-stop");
  const btnClear = $("btn-clear");
  const btnSave = $("btn-save");
  const btnPing = $("btn-ping");

  function appendOutput(text, cls) {
    const span = document.createElement("div");
    if (cls) span.className = cls;
    span.textContent = text;
    outputEl.appendChild(span);
    outputEl.scrollTop = outputEl.scrollHeight;
  }

  function appendEventLine(obj) {
    const wrap = document.createElement("div");
    wrap.className = "line-event";
    const meta = document.createElement("div");
    meta.className = "meta";
    meta.textContent = `${obj.source || "?"}`;
    const body = document.createElement("pre");
    body.style.margin = "0.25rem 0 0";
    body.style.whiteSpace = "pre-wrap";
    body.style.fontFamily = "inherit";
    body.textContent =
      typeof obj.payload === "string"
        ? obj.payload
        : JSON.stringify(obj.payload, null, 2);
    wrap.appendChild(meta);
    wrap.appendChild(body);
    outputEl.appendChild(wrap);
    outputEl.scrollTop = outputEl.scrollHeight;
  }

  async function ping() {
    const baseUrl = baseUrlEl.value.trim();
    const token = tokenEl.value.trim();
    connPill.dataset.state = "warn";
    connLabel.textContent = "Checking…";
    healthMeta.textContent = "";

    try {
      const res = await bridgeFetch(baseUrl, "/health", token);
      if (!res.ok) {
        throw new Error(res.status === 403 ? "Unauthorized (check token)" : `HTTP ${res.status}`);
      }
      const data = await res.json();
      connPill.dataset.state = "ok";
      connLabel.textContent = "Connected";
      healthMeta.textContent = `${data.platform} · ${data.arch} · bridge port ${data.port}`;
      return true;
    } catch (e) {
      connPill.dataset.state = "bad";
      connLabel.textContent = "Offline";
      healthMeta.textContent = e.message || String(e);
      return false;
    }
  }

  async function loadTools() {
    const baseUrl = baseUrlEl.value.trim();
    const token = tokenEl.value.trim();
    toolsBox.innerHTML = '<span class="tool-tag off">…</span>';
    try {
      const res = await bridgeFetch(baseUrl, "/tools", token);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const t = await res.json();
      toolsBox.innerHTML = "";
      for (const name of ["codex", "claude", "cursor"]) {
        const on = !!t[name];
        const tag = el(
          `<span class="tool-tag ${on ? "on" : "off"}">${name}${on ? "" : " · missing"}</span>`
        );
        toolsBox.appendChild(tag);
      }
    } catch {
      toolsBox.innerHTML = '<span class="tool-tag off">Could not load</span>';
    }
  }

  async function runBuffered() {
    const baseUrl = baseUrlEl.value.trim();
    const token = tokenEl.value.trim();
    const tool = root.querySelector('input[name="tool"]:checked')?.value || "codex";
    const prompt = root.querySelector("#prompt").value;
    const cwdRaw = root.querySelector("#cwd").value.trim();
    const body = { tool, prompt };
    if (cwdRaw) body.cwd = cwdRaw;

    btnRun.disabled = true;
    appendOutput(`— POST /run (${tool}) —`, "meta");

    try {
      const res = await bridgeFetch(baseUrl, "/run", token, {
        method: "POST",
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        appendOutput(JSON.stringify(data, null, 2), "err");
        return;
      }
      if (data.success) {
        appendOutput(data.output || "(empty stdout)", "ok");
      } else {
        appendOutput(data.error || JSON.stringify(data), "err");
      }
    } catch (e) {
      appendOutput(e.message || String(e), "err");
    } finally {
      btnRun.disabled = false;
    }
  }

  async function runStream() {
    const baseUrl = baseUrlEl.value.trim();
    const token = tokenEl.value.trim();
    const tool = root.querySelector('input[name="tool"]:checked')?.value || "codex";
    const prompt = root.querySelector("#prompt").value;
    const cwdRaw = root.querySelector("#cwd").value.trim();
    const body = { tool, prompt };
    if (cwdRaw) body.cwd = cwdRaw;

    streamAbort = new AbortController();
    btnRun.disabled = true;
    btnStop.classList.remove("hidden");
    appendOutput(`— POST /run/stream (${tool}) —`, "meta");

    try {
      const res = await fetch(`${baseUrl.replace(/\/$/, "")}/run/stream`, {
        method: "POST",
        headers: authHeaders(token),
        body: JSON.stringify(body),
        signal: streamAbort.signal,
      });

      if (!res.ok) {
        const errText = await res.text();
        appendOutput(errText || `HTTP ${res.status}`, "err");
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
            appendOutput(line, "");
            continue;
          }
          if (msg.type === "event") {
            appendEventLine({ source: msg.source, payload: msg.payload });
          } else if (msg.type === "done") {
            appendOutput(`done (code ${msg.code})`, "ok");
          } else if (msg.type === "aborted") {
            appendOutput(`aborted: ${msg.message || ""}`, "err");
          } else if (msg.type === "error") {
            appendOutput(
              `error${msg.fatal ? " (fatal)" : ""}: ${msg.message || JSON.stringify(msg)}`,
              "err"
            );
          } else {
            appendOutput(JSON.stringify(msg), "");
          }
        }
      }
    } catch (e) {
      if (e.name === "AbortError") {
        appendOutput("Stopped by user.", "meta");
      } else {
        appendOutput(e.message || String(e), "err");
      }
    } finally {
      streamAbort = null;
      btnRun.disabled = false;
      btnStop.classList.add("hidden");
    }
  }

  btnSave.addEventListener("click", () => {
    saveSettings({
      baseUrl: baseUrlEl.value.trim(),
      token: tokenEl.value.trim(),
    });
    healthMeta.textContent = "Saved to this browser.";
    ping().then((ok) => ok && loadTools());
  });

  btnPing.addEventListener("click", () => {
    ping().then((ok) => ok && loadTools());
  });

  btnClear.addEventListener("click", () => {
    outputEl.innerHTML = "";
  });

  btnRun.addEventListener("click", () => {
    if (streamEl.checked) runStream();
    else runBuffered();
  });

  btnStop.addEventListener("click", () => {
    streamAbort?.abort();
  });

  baseUrlEl.addEventListener("change", () => ping().then((ok) => ok && loadTools()));
  tokenEl.addEventListener("change", () => ping().then((ok) => ok && loadTools()));

  ping().then((ok) => ok && loadTools());

  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(() => {
    ping().then((ok) => ok && loadTools());
  }, 15000);

  window.addEventListener(
    "beforeunload",
    () => {
      if (pollTimer) clearInterval(pollTimer);
    },
    { once: true }
  );
}

render();
