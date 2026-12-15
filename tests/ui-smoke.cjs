/* DOM integration checks. Not a substitute for visual browser QA. */
const assert = require("node:assert/strict"),
  fs = require("node:fs"),
  path = require("node:path");
const { JSDOM } = require(process.env.JSDOM_PATH || "jsdom");
const root = path.resolve(__dirname, ".."),
  base = process.env.UI_TEST_URL || "http://127.0.0.1:8001";
const html = fs.readFileSync(path.join(root, "frontend/index.html"), "utf8");
const dom = new JSDOM(html, {
  url: base,
  runScripts: "outside-only",
  pretendToBeVisual: true,
});
const w = dom.window;
let cookie = "",
  errors = [];
const apiCalls = [];
w.fetch = async (url, options = {}) => {
  const headers = { ...options.headers };
  if (cookie) headers.Cookie = cookie;
  const r = await fetch(new URL(url, base), { ...options, headers });
  const set = r.headers.get("set-cookie");
  if (set) cookie = set.split(";")[0];
  apiCalls.push([url, r.status]);
  return r;
};
w.confirm = () => true;
w.alert = () => {};
w.HTMLDialogElement.prototype.showModal = function () {
  if (this.open) {
    throw new w.DOMException("The element already has an 'open' attribute.", "InvalidStateError");
  }
  this.open = true;
};
w.HTMLDialogElement.prototype.close = function () {
  if (!this.open) return;
  this.open = false;
  this.dispatchEvent(new w.Event("close"));
};
w.addEventListener("error", (e) => errors.push(e.message));
w.console.error = (...a) => errors.push(a.join(" "));
w.eval(fs.readFileSync(path.join(root, "frontend/app.js"), "utf8"));
const $ = (s) => w.document.querySelector(s);
async function waitFor(fn, label) {
  for (let i = 0; i < 200; i++) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw Error("Timed out: " + label + " / " + errors.join("; "));
}
function click(selector) {
  assert($(selector), "Missing " + selector);
  $(selector).click();
}
function submit(form) {
  $(form).dispatchEvent(
    new w.Event("submit", { bubbles: true, cancelable: true }),
  );
}
(async () => {
  await waitFor(() => !$("#demo-login").hidden, "demo login");
  $("#login-form [name=username]").value = "admin";
  $("#login-form [name=password]").value = "ui-test-password-12345";
  submit("#login-form");
  await waitFor(
    () => !$("#workspace").hidden && $("#content .hero"),
    "login/overview",
  );
  assert($("#content").textContent.includes("Demo Dental Clinic"));
  click("nav [data-view=demo]");
  assert($("#demo-form"));
  for (const text of ["BOOK", "1", "YES"]) {
    $("#demo-form [name=text]").value = text;
    submit("#demo-form");
    await waitFor(
      () => $("#demo-chat").textContent.startsWith("You: " + text),
      "demo " + text,
    );
  }
  assert($("#demo-chat").textContent.includes("Confirmed:"));
  click("nav [data-view=appointments]");
  click("#refresh");
  await waitFor(() => $("#appointment-rows tr"), "appointments");
  assert($("#appointment-rows").textContent.includes("Demo patient"));
  click('nav [data-view="queue"]');
  await waitFor(() => $("#queue-session-morning"), "morning queue");
  const morning = 'section[aria-labelledby="queue-session-morning"]';
  const queueDay = "2024-06-15";
  $("#queue-date").value = queueDay;
  $("#queue-date").dispatchEvent(new w.Event("change", { bubbles: true }));
  await waitFor(() => $('[data-action="queue-today"]'), "selected queue date");
  click('[data-action="set-booking-mode"][data-mode="hybrid"]');
  await waitFor(() => $('[data-mode="hybrid"][aria-pressed="true"]'), "selected booking mode");
  assert.equal($("#queue-date").value, queueDay);
  assert($(`${morning} [data-action="queue-next"]`).disabled);
  click(`${morning} [data-action="issue-token"]`);
  $("#issue-token-form [name=patient_name]").value = "Queue test patient";
  submit("#issue-token-form");
  await waitFor(() => $(`${morning} .queue-service-next`)?.textContent.includes("Queue test patient"), "waiting patient shown next");
  click(`${morning} [data-action="queue-next"]`);
  await waitFor(() => $(`${morning} [data-queue-status="serving"]`), "patient called");
  assert.equal($(`${morning} [data-action="queue-next"]`).textContent, "Finish visit");
  click(`${morning} [data-action="queue-next"]`);
  await waitFor(() => $(`${morning} [data-queue-status="completed"]`), "visit completed");
  click('[data-action="set-booking-mode"][data-mode="slots"]');
  await waitFor(() => $('[data-mode="slots"][aria-pressed="true"]'), "restore booking mode");
  click('[data-action="queue-today"]');
  await waitFor(() => $("#queue-date").value !== queueDay && $(`${morning} .queue-empty`), "return to today's empty queue");

  click("nav [data-view=settings]");
  assert($("#settings-form"));
  await waitFor(
    () => $("#growth-catalog-content")?.textContent.includes("Starter plan"),
    "Growth plan catalog",
  );
  $("#settings-form [name=name]").value =
    'Demo <img src=x onerror="window.xss=true"> Dental';
  submit("#settings-form");
  await waitFor(
    () => $("#toast").textContent === "Clinic saved",
    "save settings",
  );
  assert.equal(w.xss, undefined);
  assert.equal($("#clinic-select img"), null);
  // Exercise the same widget script embedded by clinic sites, including its consent guard.
  w.eval(fs.readFileSync(path.join(root, "frontend/widget.js"), "utf8"));
  await w.JyutrixWidget.open(1);
  const widget = $("#jyutrix-widget-host").shadowRoot;
  [...widget.querySelectorAll(".jw-tab")].find((tab) => tab.textContent === "Request callback").click();
  const callbackForm = widget.querySelector(".jw-lead-form");
  const consent = callbackForm.elements.consent;
  assert.equal(consent.type, "checkbox");
  assert.equal(consent.required, true);
  assert.equal(consent.checked, false);
  assert.match(consent.labels[0].textContent, /contact me about this request/);
  const privacy = callbackForm.querySelector("a");
  assert.equal(privacy.href, new URL("/privacy", base).href);
  assert.equal(privacy.target, "_blank");
  assert.equal(privacy.rel, "noopener noreferrer");
  assert.match(callbackForm.textContent, /emergencies.+medical information/);
  callbackForm.elements.name.value = "Widget Tester";
  callbackForm.elements.contact.value = "919999000003";
  const sendCallback = () => callbackForm.dispatchEvent(new w.Event("submit", { bubbles: true, cancelable: true }));
  assert.equal(callbackForm.checkValidity(), false);
  const requestsBefore = apiCalls.length;
  sendCallback();
  assert.equal(apiCalls.length, requestsBefore);
  assert.equal(callbackForm.querySelector("button").disabled, false);
  consent.checked = true;
  assert.equal(callbackForm.checkValidity(), true);
  sendCallback();
  await waitFor(() => callbackForm.querySelector(".jw-status").textContent.includes("Reception received"), "widget callback");
  assert.equal(consent.checked, false);
  w.JyutrixWidget.close();
  // Duplicate script injection keeps a single widget host and CSS defines [hidden] rule for .jw-launcher.
  w.eval(fs.readFileSync(path.join(root, "frontend/widget.js"), "utf8"));
  assert.equal(w.document.querySelectorAll("#jyutrix-widget-host").length, 1);
  const widgetCss = fs.readFileSync(path.join(root, "frontend/widget.css"), "utf8");
  assert.match(widgetCss, /\.jw-launcher\[hidden\]\s*\{\s*display:\s*none;/);
  const stylesCss = fs.readFileSync(path.join(root, "frontend/styles.css"), "utf8");
  assert.match(stylesCss, /@media print[\s\S]*margin-left:\s*0/);
  $("#settings-form [name=plan]").value = "Growth";
  submit("#settings-form");
  await waitFor(() => !$("#waitlist-nav").hidden, "Growth waitlist entitlement");
  click("nav [data-view=waitlist]");
  await waitFor(() => $("#content .empty"), "waitlist view");
  assert($("#content").textContent.includes("No waitlist requests"));
  click("nav [data-view=overview]");
  assert.equal($("#content .hero img"), null);
  // Patient-controlled text must render as text in schedule and conversation views.
  click("nav [data-view=demo]");
  $("#demo-form [name=contact]").value = "919999000002";
  $("#demo-form [name=name]").value = '<img src=x onerror="window.xss=true">';
  for (const text of ["BOOK", "1", "YES"]) {
    $("#demo-form [name=text]").value = text;
    submit("#demo-form");
    await waitFor(
      () => $("#demo-chat").textContent.startsWith("You: " + text),
      "second demo " + text,
    );
  }
  click("nav [data-view=appointments]");
  click("#refresh");
  await waitFor(
    () => $("#appointment-rows")?.textContent.includes("<img"),
    "patient name",
  );
  assert.equal($("#appointment-rows img"), null);
  click("nav [data-view=inbox]");
  await waitFor(() => $("#chat-stream"), "inbox");
  assert.equal($("#thread-list img"), null);
  click("#conversation [data-action=takeover]");
  await waitFor(() => $("#conversation [data-action=resume]"), "takeover");
  $("#reply-text").value = "Reception here";
  submit("#reply-form");
  await waitFor(
    () => $("#chat-stream")?.textContent.includes("Reception here"),
    "staff reply",
  );
  const threadItems = w.document.querySelectorAll("#thread-list .thread-item");
  assert(threadItems.length >= 2, "expected at least 2 threads for draft isolation check");
  const firstThreadId = $("#conversation").dataset.threadId;
  $("#reply-text").value = "Unsent draft for first patient";
  threadItems[1].click();
  await waitFor(
    () => $("#conversation")?.dataset.threadId && $("#conversation").dataset.threadId !== firstThreadId,
    "switched inbox thread",
  );
  assert.equal($("#reply-text").value, "", "draft reply must not leak across threads");
  click("nav [data-view=delivery]");
  assert($("#content").textContent.includes("Every message, accounted for"));

  // Enquiry modal note update in-place must not throw InvalidStateError and hides admin self-assign.
  click("nav [data-view=enquiries]");
  await waitFor(() => $('[data-action="new-enquiry"]'), "enquiries tab");
  click('[data-action="new-enquiry"]');
  await waitFor(() => $("#modal").open && $("#enquiry-form"), "new enquiry modal");
  $("#enquiry-form [name=name]").value = "Batch1 Modal Test";
  $("#enquiry-form [name=contact]").value = "+919999000044";
  submit("#enquiry-form");
  await waitFor(() => !$("#modal").open && $("#enquiry-rows")?.textContent.includes("Batch1 Modal Test"), "enquiry saved");
  const detailsBtn = [...w.document.querySelectorAll("#enquiry-rows [data-action=open-enquiry]")].pop();
  assert(detailsBtn, "expected details button for Batch1 Modal Test");
  detailsBtn.click();
  await waitFor(() => $("#modal").open && $("#enquiry-note-form"), "open enquiry modal");
  assert.equal($("#modal [data-action=enquiry-assign]"), null, "platform admin should not see clinic-only Assign to me");
  $("#enquiry-note-form [name=text]").value = "Batch1 follow-up note";
  submit("#enquiry-note-form");
  await waitFor(() => $("#modal").open && $("#modal-body").textContent.includes("Batch1 follow-up note"), "in-modal enquiry note refresh");
  assert.equal($("#modal-toast").hidden, false);
  assert.match($("#modal-toast").textContent, /Note saved/);
  click("#close-modal");
  assert.equal($("#modal-toast").hidden, true);

  // Switch away from an admin-only view and log in as non-admin without crashing renderView().
  click("nav [data-view=leads]");
  click("#logout");
  await waitFor(() => !$("#login").hidden, "logout");
  click("#tab-register");
  $("#register-form [name=email]").value = "workspace-owner@example.test";
  $("#register-form [name=password]").value = "workspace-test-password-123";
  submit("#register-form");
  await waitFor(() => $("#onboarding-workspace-form"), "workspace onboarding");
  const setupForm = $("#onboarding-workspace-form");
  assert(setupForm.querySelector('[data-workspace-fields="appointments"]').hidden);
  setupForm.elements.business_type.value = "beauty";
  setupForm.elements.business_type.dispatchEvent(new w.Event("change", { bubbles: true }));
  assert.equal(setupForm.elements.booking_mode.value, "hybrid");
  assert(!setupForm.querySelector('[data-workspace-fields="appointments"]').hidden);
  assert(!setupForm.querySelector('[data-workspace-fields="tokens"]').hidden);
  setupForm.elements.business_type.value = "custom";
  setupForm.elements.business_type.dispatchEvent(new w.Event("change", { bubbles: true }));
  assert(setupForm.querySelector('[data-workspace-fields="tokens"]').hidden);
  setupForm.elements.name.value = "Fictional Follow-up Team";
  setupForm.elements.phone.value = "+919999000033";
  submit("#onboarding-workspace-form");
  await waitFor(() => $("#setup-body")?.textContent.includes("required steps done"), "new workspace go-live checklist");
  assert($("#clinic-select").textContent.includes("Fictional Follow-up Team"));

  // Doctor UI flow: My Today, date picker, Print button, scoped tabs, and Change password modal
  click("#logout");
  await waitFor(() => !$("#login").hidden, "logout before doctor login");
  $("#login-form [name=username]").value = "doctor";
  $("#login-form [name=password]").value = "demo-doctor-2026";
  submit("#login-form");
  await waitFor(() => !$("#workspace").hidden && $("#doctor-body") && $("#doctor-view-date"), "doctor My Today landing");
  assert.equal($("#workspace-nav [data-view=settings]").hidden, true);
  assert.equal($("#workspace-nav [data-view=overview]").hidden, true);
  assert.equal($("#workspace-nav [data-view=inbox]").hidden, true);
  assert.equal($("#workspace-nav [data-view=doctor]").hidden, false);
  assert($('[data-action="print-doctor-day"]'), "missing Print / PDF button in My Today");
  w.print = () => {
    w.__printed = true;
  };
  click('[data-action="print-doctor-day"]');
  assert.equal(w.__printed, true);
  $("#doctor-view-date").value = "2024-06-15";
  $("#doctor-view-date").dispatchEvent(new w.Event("change", { bubbles: true }));
  await waitFor(() => $('[data-action="doctor-today"]'), "doctor custom date selected");
  click('[data-action="doctor-today"]');
  await waitFor(() => !$('[data-action="doctor-today"]'), "doctor returned to today");
  assert.equal($("#change-password-btn").hidden, false);
  click('nav [data-view="queue"]');
  await waitFor(() => $("#queue-session-morning"), "doctor queue view");
  for (const modeBtn of w.document.querySelectorAll('[data-action="set-booking-mode"]')) {
    assert.equal(modeBtn.disabled, true, "doctor must not be allowed to switch booking mode");
  }
  click("#change-password-btn");
  await waitFor(() => $("#modal").open && $("#modal #password-form"), "doctor password modal");
  click("#close-modal");

  assert.equal(errors.length, 0, errors.join("; "));
  console.log(
    "DOM smoke checks passed: login, booking, token queue, settings, widget consent, inbox, delivery, logout and adaptive onboarding.",
  );
  console.log("HTTP requests:", apiCalls.length);
  dom.window.close();
})().catch((e) => {
  console.error(e);
  dom.window.close();
  process.exitCode = 1;
});
