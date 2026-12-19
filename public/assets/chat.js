"use strict";

const byId = id => document.getElementById(id);
const sourceDialog = byId("source-dialog");
const feed = byId("feed");
const messages = byId("messages");
const question = byId("question");
const send = byId("send");
const courseSelector = byId("course-selector");
let chatScope;
let chatView = 0;
let selectedChat;
let currentThread;
let chatRows = [];
let historyTimer;
let submitting;
let retry;

async function api(path, { signal, body, method = body === undefined ? "GET" : "POST", course, includeRequestId = false, keepalive = false } = {}) {
  const headers = { Accept: "application/json" };
  if (method !== "GET") headers["X-Requested-With"] = "IncedoCourseAssistant";
  if (course) headers["X-Course"] = course;
  const multipart = body instanceof FormData;
  if (body !== undefined && !multipart) headers["Content-Type"] = "application/json";
  const response = await fetch(path, {
    method, headers, signal, keepalive,
    body: body === undefined || multipart ? body : JSON.stringify(body),
    cache: "no-store", redirect: "error", credentials: "same-origin",
  });
  if (!response.ok) {
    const error = new Error("API request failed");
    const payload = await response.json().catch(() => null);
    error.detail = typeof payload?.detail === "string" ? payload.detail : "";
    error.status = response.status;
    error.requestId = response.headers.get("X-Request-ID");
    if (error.status === 401 && path !== "/v1/session") document.dispatchEvent(new Event("session-expired"));
    throw error;
  }
  const data = await response.json();
  return includeRequestId ? { data, requestId: response.headers.get("X-Request-ID") } : data;
}

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function readChatPreference(key) {
  try { return localStorage.getItem(`courscedo:${key}`); } catch { return null; }
}

function saveChatPreference(key, value) {
  try { localStorage.setItem(`courscedo:${key}`, value); } catch { /* Browser storage is optional. */ }
}

const themeSwitch = byId("theme-switch");
function setTheme(dark) {
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  document.querySelector('meta[name="theme-color"]').content = dark ? "#191716" : "#f8f6f3";
  themeSwitch.setAttribute("aria-checked", String(dark));
}
const preferredTheme = readChatPreference("theme");
setTheme(preferredTheme ? preferredTheme === "dark" : matchMedia("(prefers-color-scheme: dark)").matches);
themeSwitch.addEventListener("click", () => {
  const dark = themeSwitch.getAttribute("aria-checked") !== "true";
  setTheme(dark);
  saveChatPreference("theme", dark ? "dark" : "light");
});

function renderChatHeading() {
  byId("workspace-heading").textContent =
    currentThread?.title ?? chatRows.find(chat => chat.id === selectedChat)?.title ?? "New chat";
}

function setSidebar(open) {
  byId("app-shell").classList.toggle("sidebar-open", open);
  byId("toggle-sidebar").setAttribute("aria-expanded", String(open));
}

byId("toggle-sidebar").addEventListener("click", () =>
  setSidebar(!byId("app-shell").classList.contains("sidebar-open")));

const waiting = turn => turn.status === "queued" || turn.status === "running";

function updateComposer() {
  question.disabled = !chatScope || Boolean(selectedChat && !currentThread);
  send.disabled = question.disabled || submitting === chatView || Boolean(currentThread?.turns.some(waiting));
}

function resetConversation(id) {
  chatView++;
  selectedChat = id;
  currentThread = undefined;
  retry = undefined;
  if (sourceDialog.open) sourceDialog.close();
  messages.replaceChildren();
  byId("welcome").hidden = false;
  byId("composer-note").textContent = "";
  question.value = "";
  updateComposer();
  if (!feed.hidden) renderChatHeading();
  feed.scrollTop = 0;
}

function appendMessage(label, type, text) {
  const article = element("article", undefined, `message ${type}`);
  article.append(element("h2", label));
  if (text) article.append(element("p", text));
  messages.append(article);
  return article;
}

function renderAnswer(article, answer) {
  if (!answer.claims.length) {
    article.append(element("p", answer.answer));
    return;
  }
  if (answer.status === "conflict") {
    article.append(element("p", "I found differing guidance in the available current sources.", "response-note"));
  }
  for (const claim of answer.claims) {
    const paragraph = element("p", claim.text);
    for (const id of claim.citation_ids) {
      const citation = answer.citations.find(item => item.id === id);
      if (!citation?.evidence) continue;
      const button = element("button", `[${id}]`, "citation");
      button.type = "button";
      button.setAttribute("aria-label", `Open citation ${id}, ${citation.title}`);
      button.addEventListener("click", () => renderSource(citation.evidence));
      paragraph.append(button);
    }
    article.append(paragraph);
  }
  if (answer.status === "partial") {
    article.append(element("p", "I couldn’t verify the rest from the available course materials.", "response-note"));
  }
}

function renderSource(source) {
  byId("source-title").textContent = source.title;
  byId("source-location").textContent = [
    `Version ${source.version}`,
    source.page === null ? source.locator : `Page ${source.page} · ${source.locator}`,
    source.status === "archived" ? "Archived" : "Current",
  ].join(" · ");
  byId("source-content").textContent = source.text;
  if (!sourceDialog.open) sourceDialog.showModal();
}

function renderHistory() {
  byId("chat-history-list").replaceChildren(...chatRows.map(chat => {
    const row = element("li");
    const button = element("button", undefined, "history-chat");
    button.type = "button";
    button.title = chat.title;
    if (chat.id === selectedChat) button.setAttribute("aria-current", "true");
    button.append(element("span", chat.title, "history-title"));
    if (chat.pending) button.append(element("span", "In progress", "history-progress"));
    button.addEventListener("click", () => openChat(chat.id));
    row.append(button);
    return row;
  }));
  byId("chat-history-note").textContent = chatRows.length ? "" : "No chats for this course yet.";
}

function renderThread(thread) {
  if (JSON.stringify(currentThread) === JSON.stringify(thread)) return;
  currentThread = thread;
  messages.replaceChildren();
  byId("welcome").hidden = Boolean(thread.turns.length);
  for (const turn of thread.turns) {
    appendMessage("You", "user", turn.question);
    if (waiting(turn)) appendMessage("Courscedo", "pending", "Answering…");
    else if (turn.answer) renderAnswer(appendMessage("Courscedo", "assistant"), turn.answer);
    else appendMessage("Courscedo", "error", "The answer could not be completed. Send the question again to retry.");
  }
  byId("composer-note").textContent = thread.turns.some(waiting)
    ? "Answering on the server. You can close this tab." : "";
  updateComposer();
  if (!feed.hidden) renderChatHeading();
  feed.scrollTop = feed.scrollHeight;
}

function pollHistory() {
  if (!chatScope || historyTimer || !(chatRows.some(chat => chat.pending) || currentThread?.turns.some(waiting))) return;
  historyTimer = setTimeout(async () => {
    historyTimer = undefined;
    await Promise.all([refreshHistory(), refreshThread()]);
    pollHistory();
  }, 2000);
}

async function refreshHistory(scope = chatScope) {
  if (!scope) return;
  try {
    const { chats } = await api("/v1/chats", { course: scope.course });
    if (scope !== chatScope) return;
    if (JSON.stringify(chatRows) !== JSON.stringify(chats)) {
      chatRows = chats;
      renderHistory();
    }
    pollHistory();
    return chats;
  } catch (error) {
    if (scope === chatScope) byId("chat-history-note").textContent = error.detail || "Could not load chats.";
  }
}

async function refreshThread(id = selectedChat, view = chatView, scope = chatScope) {
  if (!id || !scope) return;
  try {
    const thread = await api(`/v1/chats/${id}`, { course: scope.course });
    if (view === chatView && scope === chatScope && id === selectedChat) renderThread(thread);
  } catch (error) {
    if (view === chatView && scope === chatScope && id === selectedChat) {
      byId("composer-note").textContent = error.detail || "Could not load this chat.";
    }
  }
}

function openChat(id, scope = chatScope) {
  resetConversation(id);
  saveChatPreference(`chat:${scope.email}:${scope.course}`, id);
  showWorkspace("chat");
  setSidebar(false);
  renderHistory();
  return refreshThread().then(() => {
    if (!feed.hidden && selectedChat === id && scope === chatScope && !question.disabled) question.focus();
  });
}

async function loadChatHistory() {
  clearTimeout(historyTimer);
  historyTimer = undefined;
  chatScope = activeAccount ? { email: activeAccount.email, course: courseSelector.value } : undefined;
  const scope = chatScope;
  resetConversation();
  chatRows = [];
  renderHistory();
  if (!scope) return;
  setSidebar(false);
  saveChatPreference(`course:${scope.email}`, scope.course);
  const view = chatView;
  const chats = await refreshHistory(scope);
  if (scope !== chatScope || view !== chatView || question.value || submitting === view || !chats?.length) return;
  const preferred = readChatPreference(`chat:${scope.email}:${scope.course}`);
  const recent = chats.find(chat => chat.id === preferred) ?? chats[0];
  if (feed.hidden) {
    selectedChat = recent.id;
    renderHistory();
    await refreshThread();
  } else await openChat(recent.id, scope);
}

byId("new-chat").addEventListener("click", () => {
  resetConversation();
  showWorkspace("chat");
  setSidebar(false);
  renderHistory();
  question.focus();
});
byId("close-source").addEventListener("click", () => sourceDialog.close());
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && chatScope) {
    void refreshHistory();
    void refreshThread();
  }
});

byId("question-form").addEventListener("submit", async event => {
  event.preventDefault();
  const text = question.value.trim();
  const scope = chatScope;
  const view = chatView;
  if (!text || !scope || send.disabled) return;
  const id = selectedChat;
  const requestId = retry?.text === text && retry?.id === id ? retry.requestId : crypto.randomUUID();
  submitting = view;
  updateComposer();
  byId("composer-note").textContent = "Saving your question…";
  try {
    const path = id ? `/v1/chats/${id}/questions` : "/v1/chats";
    const thread = await api(path, { course: scope.course, keepalive: true, body: { question: text, requestId } });
    if (view === chatView && scope === chatScope) {
      selectedChat = thread.id;
      saveChatPreference(`chat:${scope.email}:${scope.course}`, thread.id);
      retry = undefined;
      if (question.value.trim() === text) question.value = "";
      renderThread(thread);
    }
    if (scope === chatScope) void refreshHistory(scope);
  } catch (error) {
    if (view !== chatView || scope !== chatScope) return;
    retry = { id, text, requestId };
    if (id && !currentThread) currentThread = { id, title: "New chat", turns: [] };
    byId("composer-note").textContent = error.detail || "Could not send your question. Try again.";
    if (error.status === 409) void refreshThread();
  } finally {
    if (submitting === view) submitting = undefined;
    if (view === chatView) updateComposer();
    pollHistory();
  }
});
