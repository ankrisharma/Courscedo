"use strict";

const byId = (id) => document.getElementById(id);
const accessDialog = byId("access-dialog");
const sourceDialog = byId("source-dialog");
const feed = byId("feed");
const messages = byId("messages");
const question = byId("question");
const send = byId("send");
let credential = "";
let activeQuestion;
let activeSource;
let activeConnection;

async function api(path, { token = credential, signal, body, includeRequestId = false } = {}) {
  const headers = { "Authorization": `Bearer ${token}`, "Accept": "application/json" };
  const multipart = body instanceof FormData;
  if (body !== undefined && !multipart) headers["Content-Type"] = "application/json";
  const response = await fetch(path, {
    method: body === undefined ? "GET" : "POST",
    headers,
    body: body === undefined || multipart ? body : JSON.stringify(body),
    signal,
    cache: "no-store",
    redirect: "error",
    credentials: "omit",
  });
  if (!response.ok) {
    const error = new Error("API request failed");
    const payload = await response.json().catch(() => null);
    error.detail = typeof payload?.detail === "string" ? payload.detail : "";
    error.status = response.status;
    error.requestId = response.headers.get("X-Request-ID");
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

function setConnection(role) {
  byId("access-state").textContent = role === "service_desk" ? "Service desk" : role === "employee" ? "Employee" : "Disconnected";
  byId("access-action").textContent = role ? "Disconnect" : "Connect";
  byId("access").setAttribute("aria-label", role ? `Disconnect ${byId("access-state").textContent}` : "Connect to IT support");
  document.dispatchEvent(new CustomEvent("knowledge-session", { detail: role }));
}

function resetConversation() {
  activeQuestion?.abort();
  activeQuestion = undefined;
  if (sourceDialog.open) sourceDialog.close();
  activeSource?.abort();
  messages.replaceChildren();
  byId("welcome").hidden = false;
  byId("composer-note").textContent = "";
  question.value = "";
  send.disabled = false;
  feed.scrollTop = 0;
}

function disconnect() {
  credential = "";
  setConnection(null);
  resetConversation();
}

function connectDialog() {
  byId("access-error").textContent = "";
  if (!accessDialog.open) accessDialog.showModal();
  byId("token").focus();
}

function appendMessage(label, type, text) {
  const article = element("article", undefined, `message ${type}`);
  article.append(element("h2", label));
  if (text) article.append(element("p", text));
  messages.append(article);
  feed.scrollTop = feed.scrollHeight;
  return article;
}

function renderAnswer(article, answer) {
  article.replaceChildren(element("h2", "IT assistant"));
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
      const citation = answer.citations.find((item) => item.id === id);
      if (!citation) continue;
      const button = element("button", `[${id}]`, "citation");
      button.type = "button";
      button.setAttribute("aria-label", `Open citation ${id}, ${citation.title}`);
      button.addEventListener("click", () => openCitation(citation));
      paragraph.append(button);
    }
    article.append(paragraph);
  }
  if (answer.status === "partial") {
    article.append(element("p", "I couldn’t verify the rest from the available IT support sources.", "response-note"));
  }
}

async function openCitation(citation) {
  if (!credential) return connectDialog();
  const url = new URL(citation.url, window.location.origin);
  if (url.origin !== window.location.origin || url.pathname !== "/v1/citations") return;
  activeSource?.abort();
  const controller = new AbortController();
  activeSource = controller;
  byId("source-title").textContent = "Source evidence";
  byId("source-location").textContent = "";
  byId("source-content").textContent = "Loading source…";
  if (!sourceDialog.open) sourceDialog.showModal();
  try {
    const source = await api(url, { signal: controller.signal });
    if (activeSource !== controller || controller.signal.aborted) return;
    renderSource(source);
  } catch (error) {
    if (activeSource !== controller || controller.signal.aborted) return;
    if (error.status === 401) {
      disconnect();
      return connectDialog();
    }
    byId("source-content").textContent = "This source could not be opened. It may have changed or your access may have changed.";
    if (error.requestId) byId("source-location").textContent = `Request ID ${error.requestId}`;
  }
}

function renderSource(source) {
  byId("source-title").textContent = source.title;
  byId("source-location").textContent = [
    `Version ${source.version}`,
    source.page === null ? `Record ${source.locator}` : `Page ${source.page} · ${source.locator}`,
    source.status === "archived" ? "Archived" : "Current",
  ].join(" · ");
  byId("source-content").textContent = source.text;
  if (!sourceDialog.open) sourceDialog.showModal();
}

byId("access").addEventListener("click", () => credential ? disconnect() : connectDialog());
byId("new-chat").addEventListener("click", () => {
  resetConversation();
  question.focus();
});
byId("close-access").addEventListener("click", () => accessDialog.close());
byId("close-source").addEventListener("click", () => sourceDialog.close());
accessDialog.addEventListener("close", () => {
  activeConnection?.abort();
  byId("token").value = "";
});
sourceDialog.addEventListener("close", () => {
  activeSource?.abort();
  activeSource = undefined;
  byId("source-title").textContent = "Source evidence";
  byId("source-location").textContent = "";
  byId("source-content").textContent = "";
});

byId("access-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const token = byId("token").value.trim();
  if (!token || activeConnection) return;
  const controller = new AbortController();
  activeConnection = controller;
  byId("connect").disabled = true;
  byId("access-error").textContent = "";
  try {
    const session = await api("/v1/session", { token, signal: controller.signal });
    if (controller.signal.aborted) return;
    credential = token;
    setConnection(session.role);
    accessDialog.close();
    if (byId("test-workspace").hidden) question.focus();
    else byId("tests-title").focus();
  } catch (error) {
    if (controller.signal.aborted) return;
    byId("access-error").textContent = error.status === 401 ? "That token was not accepted." : "Could not connect to IT support. Try again.";
  } finally {
    activeConnection = undefined;
    byId("connect").disabled = false;
  }
});

for (const suggestion of document.querySelectorAll("[data-question]")) {
  suggestion.addEventListener("click", () => {
    question.value = suggestion.dataset.question;
    question.focus();
  });
}

byId("question-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const text = question.value.trim();
  if (!text || activeQuestion) return;
  if (!credential) return connectDialog();

  const controller = new AbortController();
  activeQuestion = controller;
  byId("welcome").hidden = true;
  appendMessage("You", "user", text);
  const article = appendMessage("IT assistant", "assistant", "Checking the available sources…");
  send.disabled = true;
  byId("composer-note").textContent = "Working on your question…";
  question.value = "";
  try {
    const answer = await api("/v1/questions", { body: { question: text }, signal: controller.signal });
    if (activeQuestion !== controller || controller.signal.aborted) return;
    renderAnswer(article, answer);
  } catch (error) {
    if (activeQuestion !== controller || controller.signal.aborted) return;
    if (error.status === 401) {
      disconnect();
      question.value = text;
      return connectDialog();
    }
    article.classList.add("error");
    article.replaceChildren(element("h2", "IT assistant"), element("p", "The question could not be completed. Try again."));
    if (error.requestId) article.append(element("p", `Request ID ${error.requestId}`, "request-reference"));
  } finally {
    if (activeQuestion === controller) {
      activeQuestion = undefined;
      send.disabled = false;
      byId("composer-note").textContent = "";
      feed.scrollTop = feed.scrollHeight;
    }
  }
});
