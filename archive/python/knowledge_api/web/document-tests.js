"use strict";

const testWorkspace = byId("test-workspace");
const testForm = byId("test-form");
const testFields = byId("test-fields");
const testCases = byId("test-cases");
const testDocuments = byId("test-documents");
const testResults = byId("test-results");
const testStatus = byId("test-status");
const testError = byId("test-error");
let activeTest;

function showWorkspace(tests) {
  testWorkspace.hidden = !tests;
  feed.hidden = tests;
  byId("composer-area").hidden = tests;
  byId("new-chat").hidden = tests;
  byId("workspace-title").textContent = tests ? "Evaluation" : "IT support";
  byId(tests ? "show-tests" : "show-chat").setAttribute("aria-current", "page");
  byId(tests ? "show-chat" : "show-tests").removeAttribute("aria-current");
  (tests ? byId("tests-title") : question).focus();
}

function syncSources() {
  const uploading = testForm.elements["test-source"].value === "uploads";
  byId("test-uploads").hidden = !uploading;
  testDocuments.required = uploading;
}

function numberCases() {
  const count = testCases.children.length;
  Array.from(testCases.children).forEach((row, index) => {
    row.querySelector("legend").textContent = `Case ${index + 1}`;
    const remove = row.querySelector(".remove-case");
    remove.disabled = count === 1;
    remove.setAttribute("aria-label", `Remove case ${index + 1}`);
  });
  byId("add-test").disabled = count >= 10;
}

function addCase(values = {}) {
  const row = byId("test-case-template").content.firstElementChild.cloneNode(true);
  for (const [name, value] of Object.entries(values)) {
    row.querySelector(`[name="${name}"]`).value = value;
  }
  row.querySelector(".remove-case").addEventListener("click", () => {
    const next = row.nextElementSibling || row.previousElementSibling;
    row.remove();
    numberCases();
    next.querySelector('input[name="question"]').focus();
  });
  testCases.append(row);
  numberCases();
  return row.querySelector('input[name="question"]');
}

function clearReport() {
  testResults.replaceChildren();
  testResults.hidden = true;
  testStatus.textContent = "";
  testError.textContent = "";
}

function renderReport(report, requestId) {
  const summary = element("div", undefined, "test-card test-summary");
  const label = report.source === "uploads" ? "Uploaded documents" : "Pilot index";
  summary.append(
    element("h2", "Test results"),
    element("p", `${report.passed} passed · ${report.failed} failed · ${report.error} errors`, "test-counts"),
    element("p", `${label} · ${(report.duration_ms / 1000).toFixed(2)} s`, "test-metadata"),
  );
  if (report.documents.length) {
    const files = element("ul", undefined, "test-files");
    for (const file of report.documents) {
      const unit = file.passages === 1 ? "passage" : "passages";
      files.append(element("li", `${file.filename} · ${file.passages} ${unit}`));
    }
    summary.append(files);
  }
  if (requestId) summary.append(element("p", `Request ID ${requestId}`, "test-metadata"));
  testResults.append(summary);

  for (const result of report.cases) {
    const card = element("article", undefined, "test-card result-card");
    const header = element("div", undefined, "result-heading");
    const badge = { passed: "Passed", failed: "Failed", error: "Error" }[result.outcome];
    header.append(element("h3", result.question), element("span", badge, `test-outcome ${result.outcome}`));
    const role = result.role === "employee" ? "Employee" : "Service desk";
    card.append(header, element("p", `${role} · Expected ${result.expected_status} · ${result.duration_ms} ms`, "test-metadata"));
    if (result.status) card.append(element("p", `Returned ${result.status}`, "test-metadata"));
    if (result.expected_text) card.append(element("p", `Expected text “${result.expected_text}”`, "test-metadata"));
    if (result.failures.length) {
      const failures = element("ul", undefined, "result-failures");
      for (const reason of result.failures) failures.append(element("li", reason));
      card.append(failures);
    }
    if (result.answer) card.append(element("p", result.answer, "result-answer"));
    if (result.evidence.length) {
      const sources = element("div", undefined, "result-evidence");
      for (const source of result.evidence) {
        const button = element("button", `[${source.id}] ${source.title}`, "citation");
        button.type = "button";
        button.addEventListener("click", () => renderSource(source));
        sources.append(button);
      }
      card.append(sources);
    }
    testResults.append(card);
  }
  testResults.hidden = false;
}

byId("show-chat").addEventListener("click", () => showWorkspace(false));
byId("show-tests").addEventListener("click", () => showWorkspace(true));
for (const input of testForm.querySelectorAll('[name="test-source"]')) input.addEventListener("change", syncSources);
byId("add-test").addEventListener("click", () => addCase().focus());
byId("example-test").addEventListener("click", () => {
  testForm.elements["test-source"].value = "pilot";
  syncSources();
  testCases.replaceChildren();
  addCase({
    question: "Who approves a standard laptop request?",
    expected_text: "Line manager",
  }).focus();
  addCase({
    question: "Are standard laptops in stock right now?",
    expected_status: "fallback",
  });
});

document.addEventListener("knowledge-session", ({ detail: role }) => {
  const allowed = role === "service_desk";
  byId("test-access").hidden = allowed;
  testForm.hidden = !allowed;
  if (allowed) return;
  activeTest?.abort();
  activeTest = undefined;
  testFields.disabled = false;
  testForm.reset();
  testCases.replaceChildren();
  addCase();
  syncSources();
  clearReport();
});

testForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (activeTest || testForm.hidden) return;
  clearReport();
  const files = testDocuments.required ? Array.from(testDocuments.files) : [];
  if (files.length > 5 || files.reduce((sum, file) => sum + file.size, 0) >= 12 * 1024 * 1024) {
    testError.textContent = "Choose up to five documents under 12 MiB total.";
    return;
  }
  const rows = Array.from(testCases.children, (row) =>
    Object.fromEntries(Array.from(row.querySelectorAll("[name]"), (field) => [field.name, field.value.trim()])),
  );
  if (rows.some((row) => !row.question)) {
    testError.textContent = "Enter a question for every case.";
    return;
  }

  const body = new FormData();
  body.set("cases", JSON.stringify(rows));
  for (const file of files) body.append("documents", file);
  const controller = new AbortController();
  activeTest = controller;
  testFields.disabled = true;
  testStatus.textContent = files.length ? "Indexing documents and running tests…" : "Running tests against the pilot index…";
  try {
    const response = await api("/v1/document-tests", { body, signal: controller.signal, includeRequestId: true });
    if (activeTest !== controller) return;
    renderReport(response.data, response.requestId);
    testStatus.textContent = "Test run complete.";
    if (!testWorkspace.hidden) testResults.focus();
  } catch (error) {
    if (activeTest !== controller) return;
    if (error.status === 401) {
      disconnect();
      connectDialog();
      return;
    }
    const suffix = error.requestId ? ` Request ID ${error.requestId}.` : "";
    testError.textContent = (error.detail || "The test run could not be completed.") + suffix;
    testStatus.textContent = "";
  } finally {
    if (activeTest === controller) {
      activeTest = undefined;
      testFields.disabled = false;
    }
  }
});

addCase();
