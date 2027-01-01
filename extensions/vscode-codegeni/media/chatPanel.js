(function () {
  const vscode = acquireVsCodeApi();
  const $ = (id) => document.getElementById(id);

  const chatEl = $("chat");
  const emptyEl = $("empty");
  const promptEl = $("prompt");
  const sendBtn = $("send");
  const cancelBtn = $("cancel");
  const clearBtn = $("clear");
  const modeSelect = $("modeSelect");
  const statusEl = $("status");
  const statusText = $("statusText");
  const connectBtn = $("connect");
  const projectBtn = $("project");
  const timelineList = $("timelineList");
  const toolLogEntries = $("toolLogEntries");

  let isStreaming = false;

  // Restore an unsent draft across panel reloads.
  const saved = vscode.getState() || {};
  if (saved.draft) promptEl.value = saved.draft;
  promptEl.addEventListener("input", () => vscode.setState({ ...(vscode.getState() || {}), draft: promptEl.value }));

  function escapeHtml(text) {
    return String(text).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  }

  /** Minimal, safe Markdown: fenced code, inline code, bold. Everything is escaped first. */
  function renderMarkdown(text) {
    const parts = String(text || "").split(/```/);
    return parts
      .map((part, i) => {
        if (i % 2 === 1) {
          const body = part.replace(/^[\w+-]*\n/, "");
          return `<pre><code>${escapeHtml(body.replace(/\n$/, ""))}</code></pre>`;
        }
        return escapeHtml(part)
          .replace(/`([^`\n]+)`/g, "<code>$1</code>")
          .replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>");
      })
      .join("");
  }

  function renderMessages(messages) {
    chatEl.querySelectorAll(".message").forEach((el) => el.remove());
    emptyEl.style.display = messages.length ? "none" : "block";
    messages.forEach((message) => {
      const box = document.createElement("div");
      box.className = `message ${message.role}${message.status === "error" ? " error" : ""}`;

      const meta = document.createElement("div");
      meta.className = "meta";
      const who = message.role === "user" ? "You" : "Eshi";
      const state = message.status === "streaming" ? " • working…" : message.status === "error" ? " • error" : "";
      meta.textContent = `${who} • ${new Date(message.createdAt).toLocaleTimeString()}${state}`;
      box.appendChild(meta);

      const content = document.createElement("div");
      content.className = "content";
      content.innerHTML = renderMarkdown(message.content);
      box.appendChild(content);

      if (message.role === "assistant" && message.status === "streaming" && message.events && message.events.length) {
        const steps = document.createElement("div");
        steps.className = "steps";
        steps.textContent = message.events
          .filter((e) => e.stage === "tool" || e.stage === "error")
          .slice(-4)
          .map((e) => (e.stage === "error" ? "✗ " : "⚙ ") + e.message)
          .join("\n");
        box.appendChild(steps);
      }

      if (message.diffTargets && message.diffTargets.length) {
        const files = document.createElement("div");
        files.className = "files";
        const label = document.createElement("span");
        label.textContent = "Changed:";
        files.appendChild(label);
        message.diffTargets.forEach((path) => {
          const btn = document.createElement("button");
          btn.className = "secondary";
          btn.textContent = path;
          btn.title = "Show diff";
          btn.addEventListener("click", () => vscode.postMessage({ type: "chat:openDiff", path }));
          files.appendChild(btn);
        });
        box.appendChild(files);
      }
      chatEl.appendChild(box);
    });
    chatEl.scrollTop = chatEl.scrollHeight;
  }

  function renderTimeline(events) {
    timelineList.innerHTML = "";
    events.forEach((event) => {
      const item = document.createElement("li");
      item.textContent = `[${event.stage}] ${event.message}`;
      timelineList.appendChild(item);
    });
  }

  function renderToolLogs(logs) {
    toolLogEntries.innerHTML = "";
    logs.forEach((log) => {
      const title = document.createElement("div");
      const args = log.args && (log.args.path || log.args.command || log.args.pattern || log.args.file);
      title.textContent = `${log.tool}${args ? " " + String(args).split("\n")[0] : ""}  (exit ${log.exitCode ?? "?"})`;
      toolLogEntries.appendChild(title);
      if (log.stdout || log.stderr) {
        const pre = document.createElement("pre");
        pre.textContent = [log.stdout, log.stderr].filter(Boolean).join("\n").slice(0, 4000);
        toolLogEntries.appendChild(pre);
      }
    });
  }

  function renderStatus(s) {
    statusEl.className = s.state;
    const where = s.remote ? `${s.brainUrl.replace(/^https?:\/\//, "")}` : s.brainUrl.includes("localhost") ? "local brain" : s.brainUrl;
    const project = s.project ? ` · ${s.remote ? "project" : "folder"} ${s.project}` : "";
    const model = s.model ? ` · ${s.model}` : "";
    const label = s.state === "checking" ? "Checking…" : s.state === "connected" ? "Connected" : "Not ready";
    statusText.innerHTML = `${escapeHtml(label)} — ${escapeHtml(where + project + model)}` +
      (s.error ? `<span class="err">${escapeHtml(s.error)}</span>` : "");
    connectBtn.textContent = s.state === "connected" ? "Server…" : "Connect…";
    projectBtn.style.display = s.remote ? "inline-block" : "none";
  }

  function send() {
    const text = promptEl.value.trim();
    if (!text || isStreaming) return;
    vscode.postMessage({ type: "chat:send", text });
    promptEl.value = "";
    vscode.setState({ ...(vscode.getState() || {}), draft: "" });
  }

  sendBtn.addEventListener("click", send);
  promptEl.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      send();
    }
  });
  cancelBtn.addEventListener("click", () => vscode.postMessage({ type: "chat:cancel" }));
  clearBtn.addEventListener("click", () => vscode.postMessage({ type: "chat:clear" }));
  modeSelect.addEventListener("change", () => vscode.postMessage({ type: "chat:mode", mode: modeSelect.value }));
  connectBtn.addEventListener("click", () => vscode.postMessage({ type: "chat:connect" }));
  projectBtn.addEventListener("click", () => vscode.postMessage({ type: "chat:selectProject" }));
  statusText.addEventListener("click", () => vscode.postMessage({ type: "chat:refreshStatus" }));

  window.addEventListener("message", (event) => {
    const { type, payload } = event.data || {};
    if (type === "session:update") {
      const messages = payload.messages || [];
      isStreaming = Boolean(payload.isStreaming);
      sendBtn.disabled = isStreaming;
      cancelBtn.disabled = !isStreaming;
      modeSelect.value = payload.mode || "auto";
      renderMessages(messages);
      const last = messages.filter((m) => m.role === "assistant").at(-1);
      renderTimeline((last && last.events) || []);
      renderToolLogs((last && last.toolLogs) || []);
    } else if (type === "status") {
      renderStatus(payload);
    }
  });

  vscode.postMessage({ type: "chat:ready" });
})();
