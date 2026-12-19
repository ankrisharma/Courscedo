"use strict";

let dark = matchMedia("(prefers-color-scheme: dark)").matches;
try {
  const theme = localStorage.getItem("courscedo:theme");
  if (theme) dark = theme === "dark";
} catch { /* Browser storage is optional. */ }
document.documentElement.dataset.theme = dark ? "dark" : "light";
document.querySelector('meta[name="theme-color"]').content = dark ? "#191716" : "#f8f6f3";

const form = document.getElementById("signup-form");
const passwordField = document.getElementById("signup-password");
const confirmation = document.getElementById("signup-confirm");
const errorNotice = document.getElementById("signup-error");
const submit = form.querySelector('button[type="submit"]');

form.addEventListener("submit", async event => {
  event.preventDefault();
  errorNotice.textContent = "";
  if (passwordField.value !== confirmation.value) {
    errorNotice.textContent = "The passwords do not match.";
    confirmation.focus();
    return;
  }
  submit.disabled = true;
  submit.textContent = "Creating account…";
  try {
    const response = await fetch("/v1/signup", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Requested-With": "IncedoCourseAssistant" },
      body: JSON.stringify({ email: form.elements.email.value, password: passwordField.value }),
      credentials: "same-origin",
    });
    if (!response.ok) {
      const error = await response.json().catch(() => null);
      errorNotice.textContent = error?.detail || "Could not create your account. Try again.";
      return;
    }
    form.reset();
    location.replace("/");
  } catch {
    errorNotice.textContent = "Could not connect to Courscedo. Try again.";
  } finally {
    submit.disabled = false;
    submit.textContent = "Create account";
  }
});
