"use strict";

const testWorkspace = byId("test-workspace");
const testForm = byId("test-form");
const testFields = byId("test-fields");
const testCases = byId("test-cases");
const testResults = byId("test-results");
const testStatus = byId("test-status");
const testError = byId("test-error");
let activeTest;

function showWorkspace(view) {
  if (view !== "chat" && !ownsCourse()) return;
  setSidebar(false);
  const chat = view === "chat";
  feed.hidden = !chat;
  byId("composer-area").hidden = !chat;
  if (chat) renderChatHeading();
  else byId("workspace-heading").textContent = view === "library" ? "Knowledge Base" : "Document tests";
  byId("library-workspace").hidden = view !== "library";
  testWorkspace.hidden = view !== "tests";
  document.querySelector(".navigation [aria-current]").removeAttribute("aria-current");
  byId(`show-${view}`).setAttribute("aria-current", "page");
  byId({ chat: "question", library: "library-title", tests: "tests-title" }[view]).focus();
  if (!chat) updateKnowledge();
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
  const label = `Draft revision ${report.revision}`;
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
    card.append(header, element("p", `Expected ${result.expected_status} · ${result.duration_ms} ms`, "test-metadata"));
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

byId("show-chat").addEventListener("click", () => showWorkspace("chat"));
byId("show-tests").addEventListener("click", () => showWorkspace("tests"));
byId("show-library").addEventListener("click", () => showWorkspace("library"));
byId("library-open-tests").addEventListener("click", () => showWorkspace("tests"));
byId("return-to-draft").addEventListener("click", () => {
  showKnowledgeView("draft");
  showWorkspace("library");
});
byId("add-test").addEventListener("click", () => addCase().focus());

testForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (activeTest || !ownsCourse()) return;
  clearReport();
  if (!knowledgeState?.draft.length) {
    testError.textContent = "Add readable documents to the draft first.";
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
  const controller = new AbortController();
  activeTest = controller;
  testFields.disabled = true;
  testStatus.textContent = "Indexing documents and running tests…";
  try {
    const response = await api(knowledgePath + "/tests", { body, signal: controller.signal,
      course: courseSelector.value, includeRequestId: true });
    if (activeTest !== controller) return;
    renderReport(response.data, response.requestId);
    testStatus.textContent = response.data.tested
      ? "The tested draft is ready to publish."
      : response.data.failed || response.data.error
        ? "Resolve the failed or incomplete tests before publishing."
        : "Publication requires a current draft and at least one passing answer with expected text and a citation.";
    if (!testWorkspace.hidden) testResults.focus();
  } catch (error) {
    if (activeTest !== controller) return;
    const suffix = error.requestId ? ` Request ID ${error.requestId}.` : "";
    testError.textContent = (error.detail || "The test run could not be completed.") + suffix;
    testStatus.textContent = "";
  } finally {
    if (activeTest === controller) {
      activeTest = undefined;
      testFields.disabled = false;
      updateKnowledge();
    }
  }
});

function changeCourse() {
  byId("course-welcome-title").textContent = courseSelector.selectedOptions[0].textContent;
  activeTest?.abort();
  activeTest = undefined;
  testFields.disabled = false;
  clearReport();
  testCases.replaceChildren();
  addCase();
  libraryForm.reset();
  byId("library-status").textContent = "";
  byId("library-error").textContent = "";
  renderKnowledge(undefined);
  loadChatHistory();
  renderAccess();
  if (ownsCourse() && feed.hidden) updateKnowledge();
}

courseSelector.addEventListener("change", changeCourse);
restoreSession();
