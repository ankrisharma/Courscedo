"use strict";

const knowledgePath = "/v1/knowledge-base";
const libraryForm = byId("library-form");
const libraryFiles = byId("library-files");
const libraryList = byId("library-list");
const publishButton = byId("publish-draft");
const restorePublishedButton = byId("restore-published");
const signInForm = byId("sign-in-form");
const signInError = byId("sign-in-error");
let activeAccount;
let knowledgeState;
let knowledgeRequest;
let directUpload = false;

function ownsCourse() {
  return activeAccount?.role === "owner" && activeAccount.courses.includes(courseSelector.value);
}

function renderAccess() {
  const allowed = ownsCourse();
  byId("role-label").textContent = allowed ? "Course owner" : "Learner";
  byId("show-library").hidden = !allowed;
  byId("show-tests").hidden = !allowed;
  if (!allowed && feed.hidden) showWorkspace("chat");
}

function showKnowledgeView(view) {
  byId("published-panel").hidden = view !== "published";
  byId("draft-panel").hidden = view !== "draft";
  for (const name of ["published", "draft"]) {
    byId(`view-${name}`).setAttribute("aria-pressed", String(name === view));
  }
}

function renderKnowledge(state) {
  knowledgeState = state;
  if (state && Object.hasOwn(state, "directUpload")) directUpload = state.directUpload;
  const published = state?.published ?? [];
  const draft = state?.draft ?? [];
  const draftNames = new Set(draft.map(file => file.filename));
  const missing = published.filter(file => !draftNames.has(file.filename)).length;
  restorePublishedButton.hidden = !missing;
  const missingNote = byId("missing-published-note");
  missingNote.hidden = !missing;
  missingNote.textContent = missing === 1
    ? "One published file is missing from this draft."
    : `${missing} published files are missing from this draft.`;
  byId("published-status").textContent = state
    ? `Version ${state.publishedVersion} · ${published.length} ${published.length === 1 ? "file" : "files"}`
    : "Loading course materials…";
  byId("published-files").replaceChildren(...published.map(file =>
    element("li", file.filename, "library-row library-file")));
  libraryList.replaceChildren(...draft.map(file => {
    const row = element("li", undefined, "library-row");
    const name = element("span", undefined, "library-file");
    name.append(element("strong", file.filename));
    if (file.test_issue) name.append(element("span", file.test_issue, "library-size"));
    const remove = element("button", "Remove", "secondary");
    remove.type = "button";
    remove.setAttribute("aria-label", `Remove ${file.filename} from draft`);
    remove.addEventListener("click", () => updateKnowledge({
      path: `/documents/${file.id}`, method: "DELETE", message: "Document removed from the draft.",
    }));
    row.append(name, remove);
    return row;
  }));
  libraryList.hidden = !draft.length;
  byId("draft-status").textContent = !state ? "Loading draft…" : !state.changed
    ? "The draft matches the published materials."
    : state.tested ? "The current draft passed its tests and can be published."
      : "The draft has unpublished changes. Run document tests before publishing.";
  byId("test-draft-status").textContent = state ? `Testing draft revision ${state.draftVersion}` : "Loading draft…";
  byId("test-selected-files").replaceChildren(...draft.map(file => element("li", file.filename)));
  publishButton.disabled = !state?.changed || !state.tested || Boolean(knowledgeRequest);
}

async function uploadDocuments(files, course) {
  if (!directUpload) {
    const body = new FormData();
    for (const file of files) body.append("documents", file);
    return api(knowledgePath + "/documents", { body, course });
  }
  const { put } = await import("./blob-upload.js");
  const uploads = [];
  for (const file of files) {
    const { pathname, token } = await api(knowledgePath + "/uploads/token", { body: { size: file.size }, course });
    await put(pathname, file, { access: "private", token, contentType: file.type || "application/octet-stream" });
    uploads.push({ filename: file.name, pathname });
  }
  return api(knowledgePath + "/uploads/finish", { body: { files: uploads }, course });
}

async function updateKnowledge({ path = "", method = "GET", body, files, message } = {}) {
  if (!ownsCourse()) return;
  if (knowledgeRequest) return knowledgeRequest;
  const course = courseSelector.value;
  const account = activeAccount;
  const status = byId("library-status");
  const errorNotice = byId("library-error");
  errorNotice.textContent = "";
  if (method !== "GET") status.textContent = "Saving changes…";
  for (const control of libraryForm.elements) control.disabled = true;
  for (const button of libraryList.querySelectorAll("button")) button.disabled = true;
  publishButton.disabled = true;
  restorePublishedButton.disabled = true;
  courseSelector.disabled = true;
  knowledgeRequest = (files ? uploadDocuments(files, course) : api(knowledgePath + path, { method, body, course }))
    .then(state => {
      if (account !== activeAccount) return;
      renderKnowledge(state);
      if (message) status.textContent = message;
      if (files) libraryForm.reset();
      return state;
    })
    .catch(error => {
      if (account !== activeAccount) return;
      status.textContent = "";
      errorNotice.textContent = error.detail || "The knowledge base request could not be completed.";
    })
    .finally(() => {
      knowledgeRequest = undefined;
      courseSelector.disabled = false;
      for (const control of libraryForm.elements) control.disabled = false;
      for (const button of libraryList.querySelectorAll("button")) button.disabled = false;
      publishButton.disabled = !knowledgeState?.changed || !knowledgeState.tested;
      restorePublishedButton.disabled = false;
    });
  return knowledgeRequest;
}

function showAccount(account) {
  activeAccount = account;
  byId("app-shell").hidden = !account;
  byId("sign-in").hidden = Boolean(account);
  byId("account-email").textContent = account?.email ?? "";
  byId("account-menu").open = false;
  for (const option of courseSelector.options) {
    const available = !account || account.courses.includes(option.value);
    option.disabled = !available;
    option.hidden = !available;
  }
  const recentCourse = account && readChatPreference(`course:${account.email}`);
  if (account?.courses.includes(recentCourse)) courseSelector.value = recentCourse;
  else if (account && !account.courses.includes(courseSelector.value)) courseSelector.value = account.courses[0];
  changeCourse();
  showWorkspace("chat");
  if (!account) byId("sign-in-email").focus();
}

async function restoreSession() {
  const submit = signInForm.querySelector('[type="submit"]');
  submit.disabled = true;
  try {
    showAccount((await api("/v1/session")).account);
  } catch {
    signInError.textContent = "Could not connect to the app. Try signing in.";
  } finally {
    submit.disabled = false;
  }
}

byId("sign-out").addEventListener("click", async event => {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    await api("/v1/session", { method: "DELETE" });
    signInError.textContent = "";
    signInForm.reset();
    showAccount(null);
  } catch {
    byId("composer-note").textContent = "Could not sign out. Try again.";
    showWorkspace("chat");
  } finally {
    button.disabled = false;
  }
});
document.addEventListener("session-expired", () => {
  showAccount(null);
  signInError.textContent = "Your session expired. Sign in again.";
});
signInForm.addEventListener("submit", async event => {
  event.preventDefault();
  const submit = signInForm.querySelector('[type="submit"]');
  const email = byId("sign-in-email").value;
  const password = byId("sign-in-password").value;
  signInError.textContent = "";
  submit.disabled = true;
  try {
    const session = await api("/v1/session", { body: { email, password } });
    signInForm.reset();
    showAccount(session.account);
  } catch (error) {
    signInError.textContent = error.detail || "Could not sign in.";
    byId("sign-in-password").focus();
  } finally {
    submit.disabled = false;
  }
});

byId("view-published").addEventListener("click", () => showKnowledgeView("published"));
byId("view-draft").addEventListener("click", () => showKnowledgeView("draft"));
restorePublishedButton.addEventListener("click", () => updateKnowledge({
  path: "/restore-published", method: "POST", message: "Missing published files restored to the draft.",
}));
publishButton.addEventListener("click", () => {
  if (!knowledgeState?.tested || !knowledgeState.changed) return;
  updateKnowledge({ path: "/publish", method: "POST", body: { revision: knowledgeState.draftVersion },
    message: "Draft published. Learner chat now uses these materials." }).then(state => {
    if (state) showKnowledgeView("published");
  });
});
libraryForm.addEventListener("submit", event => {
  event.preventDefault();
  const files = Array.from(libraryFiles.files);
  if (files.length > 5 || files.reduce((sum, file) => sum + file.size, 0) >= 12 * 1024 * 1024) {
    byId("library-error").textContent = "Choose up to five files under 12 MiB total.";
    return;
  }
  updateKnowledge({ files, method: "POST", message: "Files saved to the draft." });
});
