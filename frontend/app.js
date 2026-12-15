"use strict";
const $ = (s) => document.querySelector(s);
const esc = (v) =>
  String(v ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
const money = (v) =>
  new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    maximumFractionDigits: 0,
  }).format(v || 0);
const stamp = (v) => (v ? new Date(v * 1000).toLocaleString("en-IN") : "");
const state = {
  user: null,
  clinics: [],
  clinic: null,
  view: "overview",
  threads: [],
  appts: [],
  jobs: [],
  leads: [],
  doctors: [],
  services: [],
  entitlements: {},
  report: {},
  status: {},
  selectedThread: null,
  enquiries: { items: [], counts: {}, overdue: 0 },
  enquiryFilters: { status: "", source: "", owner: "", overdue: false, q: "" },
  reportPeriod: { period: "30d", start: "", end: "" },
  performance: null,
  followups: null,
  readiness: null,
  timelineDay: "",
  timelineDoctor: null,
  doctorDate: "",
  reviews: null,
  presets: [],
  copilotResult: null,
  voice: null,
  queue: null,
  queueDate: "",
  onboardingOptions: null,
  recalls: null,
  recallCampaigns: [],
  recallKind: "six_month_checkup",
  recallDays: "",
  recallDraft: null,
};
let refreshTimer, toastTimer;
let clerkInstance = null;
let authConfig = { clerk_enabled: false, clerk_publishable_key: null, mode: "demo" };

async function getClerkToken() {
  if (!clerkInstance || !clerkInstance.session) return null;
  try {
    return await clerkInstance.session.getToken();
  } catch {
    return null;
  }
}

async function initClerk(publishableKey, frontendOrigin) {
  if (!publishableKey || !frontendOrigin) return null;
  if (clerkInstance) return clerkInstance;
  await new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.async = true;
    script.crossOrigin = "anonymous";
    script.setAttribute("data-clerk-publishable-key", publishableKey);
    script.src = `${frontendOrigin}/npm/@clerk/clerk-js@latest/dist/clerk.browser.js`;
    script.onload = resolve;
    script.onerror = () => reject(new Error("Could not load Clerk authentication script"));
    document.head.appendChild(script);
  });
  if (!window.Clerk) return null;
  await window.Clerk.load();
  clerkInstance = window.Clerk;
  return clerkInstance;
}

function mountClerkLogin(hasSignedInClerkUser = false) {
  if (!clerkInstance) return;
  const target = $("#clerk-auth");
  if (!target) return;
  target.hidden = false;
  $("#local-auth-wrap").hidden = true;
  target.textContent = hasSignedInClerkUser ? "Switch Clerk account" : "Sign in with Clerk";
  target.onclick = async () => {
    try {
      if (clerkInstance.user) await clerkInstance.signOut();
      const workspaceUrl = new URL("/app", location.origin).href;
      await clerkInstance.redirectToSignIn({
        signInFallbackRedirectUrl: workspaceUrl,
        signUpFallbackRedirectUrl: workspaceUrl,
      });
    } catch {
      toast("Could not open Clerk sign-in. Please try again.", true);
    }
  };
}

function toast(text, error = false) {
  $("#toast").textContent = text;
  $("#toast").className = error ? "error" : "";
  $("#toast").hidden = false;
  const modalToast = $("#modal-toast");
  if (modalToast && $("#modal")?.open) {
    modalToast.textContent = text;
    modalToast.className = error ? "modal-toast error" : "modal-toast";
    modalToast.hidden = false;
  }
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    $("#toast").hidden = true;
    if (modalToast) modalToast.hidden = true;
  }, 6000);
}
async function api(path, options = {}) {
  const token = await getClerkToken();
  const headers = {
    "Content-Type": "application/json",
    "X-CSRF-Token": state.user?.csrf || "",
    ...(options.headers || {}),
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await fetch(path, {
    credentials: "same-origin",
    ...options,
    headers,
  });
  let data;
  try {
    data = await response.json();
  } catch {
    data = { detail: "Server response could not be read" };
  }
  if (!response.ok) {
    const wrongCurrentPassword =
      path === "/api/auth/password" && /incorrect/i.test(String(data.detail || ""));
    if (response.status === 401 && state.user && !wrongCurrentPassword) showLogin();
    const detail = Array.isArray(data.detail)
      ? data.detail
          .map((d) => {
            const field = d.loc?.slice(1).join(".");
            const message = String(d.msg).replace(/^Value error, /, "");
            return field ? `${field}: ${message}` : message;
          })
          .join("; ")
      : data.detail;
    throw Error(detail || "Request failed");
  }
  return data;
}
function post(path, data = {}) {
  return api(path, { method: "POST", body: JSON.stringify(data) });
}
function resetClinicViewState() {
  state.selectedThread = null;
  state.doctors = [];
  state.services = [];
  state.timelineDoctor = state.user?.role === "doctor" ? state.user.doctor_id || null : null;
  state.doctorDate = "";
  state.copilotResult = null;
  state.enquiries = { items: [], counts: {}, overdue: 0 };
  state.performance = null;
  state.followups = null;
  state.reviews = null;
  state.queue = null;
  state.queueDate = "";
  state.recalls = null;
  state.recallCampaigns = [];
  state.recallDraft = null;
}
function showLogin(errorText = "") {
  if ($("#modal")?.open) $("#modal").close();
  if ($("#modal-toast")) {
    $("#modal-toast").hidden = true;
    $("#modal-toast").textContent = "";
  }
  state.user = null;
  state.clinics = [];
  state.clinic = null;
  state.view = "overview";
  state.threads = [];
  state.appts = [];
  state.jobs = [];
  state.leads = [];
  state.entitlements = {};
  state.report = {};
  state.readiness = null;
  state.voice = null;
  resetClinicViewState();
  $("#content").innerHTML = "";
  $("#workspace").hidden = true;
  $("#login").hidden = false;
  $("#login-error").textContent = errorText || "";
  clearInterval(refreshTimer);
  if (authConfig.clerk_enabled && clerkInstance) {
    mountClerkLogin(Boolean(clerkInstance.user));
  }
}
function pill(text, type = "") {
  return `<span class="pill ${type}">${esc(text)}</span>`;
}
function empty(title, body = "") {
  return `<div class="empty"><h3>${esc(title)}</h3><p>${esc(body)}</p></div>`;
}
const titles = {
  overview: "Overview",
  doctor: "My Today",
  appointments: "Appointments",
  queue: "Token queue",
  inbox: "Conversations",
  delivery: "Message delivery",
  settings: "Clinic settings",
  demo: "Try the demo",
  leads: "Sales enquiries",
  waitlist: "Cancellation waitlist",
  enquiries: "Patient enquiries",
  recalls: "Patient recalls",
  reports: "Performance",
  reviews: "Reviews & feedback",
  voice: "Voice AI & minutes",
  followups: "Follow-ups",
  setup: "Go-live setup",
  admin: "Admin monitor",
};
async function launch() {
  state.clinics = await api("/api/clinics");
  state.clinic =
    state.clinics.find((c) => c.id === state.clinic?.id) ||
    state.clinics[0] ||
    null;
  $("#clinic-select").innerHTML = state.clinics
    .map((c) => `<option value="${c.id}">${esc(c.name)}</option>`)
    .join("");
  if (state.clinic) $("#clinic-select").value = state.clinic.id;
  $("#login").hidden = true;
  $("#workspace").hidden = false;
  $("#account").textContent = `${state.user.username} · ${state.user.role}`;
  $("#environment").textContent =
    state.user.mode === "production"
      ? "Clinic workspace"
      : "Demo workspace";
  $("#demo-nav").hidden = state.user.mode === "production" || state.user.role === "doctor";
  $("#leads-nav").hidden = state.user.role !== "admin";
  if ($("#admin-nav")) $("#admin-nav").hidden = state.user.role !== "admin";
  const isReceptionist = state.user.role === "receptionist";
  const isDoctor = state.user.role === "doctor";
  if ($("#change-password-btn")) {
    $("#change-password-btn").hidden = state.user.auth_provider === "clerk";
  }
  if ($("#doctor-nav")) $("#doctor-nav").hidden = isReceptionist;
  for (const view of ["reports", "recalls", "reviews", "voice", "setup", "settings"]) {
    const btn = $(`#workspace-nav button[data-view=${view}]`);
    if (btn) btn.hidden = isReceptionist || isDoctor;
  }
  for (const view of ["overview", "enquiries", "followups", "inbox", "delivery"]) {
    const btn = $(`#workspace-nav button[data-view=${view}]`);
    if (btn) btn.hidden = isDoctor;
  }
  if (isDoctor && state.user.doctor_id) {
    state.timelineDoctor = state.user.doctor_id;
  }
  if (isDoctor && !["doctor", "appointments", "queue"].includes(state.view)) {
    state.view = "doctor";
  }
  await load();
  clearInterval(refreshTimer);
  refreshTimer = setInterval(() => {
    if (
      !document.hidden &&
      !$("#modal").open &&
      state.view !== "settings" &&
      state.view !== "demo"
    )
      load(false).catch((e) => toast(e.message, true));
  }, 15000);
}
async function load(render = true) {
  if (!state.clinic) {
    renderView();
    return;
  }
  const id = state.clinic.id;
  const isDoctor = state.user?.role === "doctor";
  const isReceptionist = state.user?.role === "receptionist";
  const results = await Promise.all([
    isDoctor ? Promise.resolve([]) : api(`/api/threads?clinic_id=${id}`),
    api(`/api/appointments?clinic_id=${id}`),
    isDoctor ? Promise.resolve([]) : api(`/api/jobs?clinic_id=${id}`),
    isDoctor ? Promise.resolve({}) : api(`/api/reports?clinic_id=${id}`),
    api("/api/status"),
    api(`/api/clinics/${id}/entitlements`),
    isDoctor ? Promise.resolve({ counts: { overdue: 0, today: 0 } }) : api(`/api/followups?clinic_id=${id}`),
    isDoctor || isReceptionist ? Promise.resolve(null) : api(`/api/voice/calls?clinic_id=${id}`),
  ]);
  if (state.clinic.id !== id) return;
  [state.threads, state.appts, state.jobs, state.report, state.status, state.entitlements, state.followups, state.voice] =
    results;
  // Readiness changes only when someone acts on it, so it is not part of the 15-second refresh.
  if (!isDoctor && !isReceptionist && (render || state.view === "setup" || !state.readiness || state.readiness.clinic_id !== id)) {
    const readiness = await api(`/api/clinics/${id}/readiness`);
    if (state.clinic?.id !== id) return;
    state.readiness = readiness;
    paintSetupBadge();
  }
  const dueNow = state.followups.counts.overdue + state.followups.counts.today;
  $("#followup-count").textContent = dueNow || "";
  $("#followup-count").title = dueNow ? `${state.followups.counts.overdue} overdue · ${state.followups.counts.today} due today` : "";
  const voiceBadge = $("#voice-badge");
  if (voiceBadge && state.voice?.usage) {
    const vu = state.voice.usage;
    voiceBadge.textContent =
      vu.alert_level === "exceeded"
        ? "LIMIT"
        : vu.alert_level === "warning"
          ? `${vu.usage_percent}%`
          : "";
    voiceBadge.title = vu.alert_message || "";
  }
  $("#waitlist-nav").hidden =
    state.user.role === "receptionist" || state.user.role === "doctor" || !state.entitlements.limits?.waitlist;
  $("#attention-count").textContent =
    state.threads.filter((t) => t.attention).length || "";
  const missing = [];
  if (state.status.kapso_sandbox) $("#environment").textContent = "WhatsApp sandbox";
  if (state.status.database === "postgresql" && state.status.database_healthy === false)
    missing.push("PostgreSQL is unavailable. New changes may fail to save.");
  if (!state.status.worker_healthy)
    missing.push("Message worker is offline. Queued messages will wait.");
  if (!state.status.kapso_configured && (state.status.kapso_sandbox || state.user.mode === "production"))
    missing.push("Set the WhatsApp API key and webhook signing secret on the server.");
  if (!state.clinic.number_id && (state.status.kapso_sandbox || state.user.mode === "production"))
    missing.push("Connect this clinic’s WhatsApp number before activation.");
  if (!state.clinic.enabled)
    missing.push("Automation is paused for this clinic.");
  $("#connection-banner").hidden = !missing.length;
  $("#connection-banner").textContent = missing.join(" ");
  const focused = document.activeElement;
  if (!render && $("#content").contains(focused) && focused.matches("input, select, textarea")) return;
  if (render || !["settings", "demo"].includes(state.view)) {
    if (state.view === "inbox" && !render) {
      renderThreadList();
      await renderMessages();
    } else if (state.view === "enquiries" && !render && $("#enquiry-rows")) {
      await refreshEnquiries();
    } else if (state.view === "reports" && !render && $("#report-body")) {
      await refreshReport();
    } else if (state.view === "followups" && !render && $("#followup-sections")) {
      paintFollowups();
    } else if (state.view === "voice" && !render && $("#voice-body")) {
      paintVoice();
    } else if (state.view === "doctor" && !render && $("#doctor-body")) {
      await refreshDoctorView();
    } else if (state.view === "queue" && !render && $("#queue-body")) {
      await refreshQueue();
    } else if (state.view === "recalls" && !render && $("#recalls-body")) {
      await refreshRecalls();
    } else renderView();
  }
}
async function getOnboardingOptions() {
  state.onboardingOptions ||= await api("/api/onboarding/options");
  return state.onboardingOptions;
}

function workspaceOnboardingForm({ business_types, workflows, specialties }) {
  const zones = Intl.supportedValuesOf?.("timeZone") || [];
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Kolkata";
  return `<form id="onboarding-workspace-form" class="workspace-onboarding">
    <section class="onboarding-section">
      <h2>Your business</h2>
      <div class="form-grid">
        <label>Business type<select name="business_type" required>${business_types.map((type) => `<option value="${esc(type.id)}" ${type.id === "custom" ? "selected" : ""}>${esc(type.label)}</option>`).join("")}</select></label>
        <label>Business name<input name="name" required minlength="2" maxlength="120" autocomplete="organization"></label>
        <label>Business phone<input name="phone" type="tel" autocomplete="tel" placeholder="+91 98765 43210" required></label>
        <label>Time zone<input name="timezone" list="workspace-timezones" value="${esc(timezone)}" required></label>
        <datalist id="workspace-timezones">${["UTC", "Asia/Kolkata", ...zones].map((zone) => `<option value="${esc(zone)}"></option>`).join("")}</datalist>
        <label class="full"><span data-workspace-location-label>Location or service area (optional)</span><input name="address" maxlength="600" autocomplete="street-address"></label>
      </div>
    </section>
    <section class="onboarding-section">
      <fieldset class="onboarding-workflows">
        <legend>How should Jyutrix help?</legend>
        ${Object.entries(workflows).map(([value, workflow]) => `<label class="onboarding-choice"><input type="radio" name="booking_mode" value="${esc(value)}" required ${value === "enquiries" ? "checked" : ""}><span><strong>${esc(workflow.label)}</strong><small>${esc(workflow.description)}</small></span></label>`).join("")}
      </fieldset>
    </section>
    <section class="onboarding-section">
      <h2>Hours and services</h2>
      <div class="form-grid">
        <label>Opens<input name="open" type="time" value="09:00" required></label>
        <label>Closes<input name="close" type="time" value="19:00" required></label>
        <fieldset class="full onboarding-days"><legend>Closed days</legend>${["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((day, i) => `<label class="check-label"><input type="checkbox" name="closed_days" value="${i}"> ${day}</label>`).join("")}</fieldset>
        <fieldset class="full form-grid onboarding-fields" data-workspace-fields="appointments" hidden disabled>
          <legend>Appointments</legend>
          <label><span data-workspace-staff-label>Team member name (optional)</span><input name="doctor" maxlength="120"></label>
          <label>Role label<input name="staff_label" maxlength="40" placeholder="Team member"></label>
          <label>Appointment length (minutes)<input name="duration" type="number" min="5" max="120" value="30" required></label>
          <label>Starting price per service, ₹ (optional)<input name="fee" type="number" min="0" max="1000000" step="1" placeholder="Leave blank for a quote"></label>
        </fieldset>
        <fieldset class="full form-grid onboarding-fields" data-workspace-fields="tokens" hidden disabled>
          <legend>Walk-in queue</legend>
          <label>Daily token capacity<input name="max_tokens" type="number" min="1" max="500" value="30" required></label>
          <label>Minutes per customer<input name="avg_minutes" type="number" min="1" max="120" value="10" required></label>
        </fieldset>
        <fieldset class="full onboarding-fields" data-workspace-fields="healthcare" hidden disabled>
          <label>Clinic specialty (optional)<select name="vertical"><option value="">Start with my own services</option>${specialties.map((specialty) => `<option value="${esc(specialty.id)}">${esc(specialty.label)}</option>`).join("")}</select></label>
        </fieldset>
        <label class="full">Services you offer (one per line, optional)<textarea name="services" rows="3" maxlength="1210"></textarea></label>
        <label>Common question (optional)<input name="faq_question" maxlength="200" placeholder="Do you take walk-ins?"></label>
        <label>Approved answer<input name="faq_answer" maxlength="1000"></label>
      </div>
    </section>
    <p class="onboarding-error" role="alert" hidden></p>
    <div class="form-actions"><button class="primary" type="submit">Create workspace</button><p class="hint">Automation starts paused. You’ll review and test it in Go-live setup.</p></div>
  </form>`;
}

function syncWorkspaceOnboarding(form, applyDefault = false) {
  const type = state.onboardingOptions.business_types.find((item) => item.id === form.elements.business_type.value);
  if (applyDefault) {
    form.querySelector(`[name="booking_mode"][value="${type.workflow}"]`).checked = true;
    form.elements.staff_label.value = type.staffLabel;
  }
  const mode = form.elements.booking_mode.value;
  const healthcare = type.id === "healthcare";
  const shown = {
    appointments: mode === "slots" || mode === "hybrid",
    tokens: mode === "tokens" || mode === "hybrid",
    healthcare,
  };
  for (const group of form.querySelectorAll("[data-workspace-fields]")) {
    group.hidden = group.disabled = !shown[group.dataset.workspaceFields];
  }
  form.elements.address.required = healthcare;
  form.elements.doctor.required = healthcare && shown.appointments;
  form.elements.services.placeholder = type.example;
  form.querySelector("[data-workspace-location-label]").textContent = healthcare ? "Clinic address" : "Location or service area (optional)";
  form.querySelector("[data-workspace-staff-label]").textContent = `${type.staffLabel} name${form.elements.doctor.required ? "" : " (optional)"}`;
}

async function renderWorkspaceOnboarding() {
  const target = $("#content");
  if (target.querySelector("#onboarding-workspace-form")) return;
  $("#page-title").textContent = "Set up your workspace";
  if (!["admin", "owner"].includes(state.user.role)) {
    target.innerHTML = '<p class="panel">Ask your workspace owner to assign you.</p>';
    return;
  }
  try {
    const options = await getOnboardingOptions();
    if (state.clinic || !state.user) return;
    target.innerHTML = workspaceOnboardingForm(options);
    syncWorkspaceOnboarding($("#onboarding-workspace-form"), true);
  } catch (error) {
    if (!state.clinic && state.user) target.innerHTML = `<p class="panel" role="alert">${esc(error.message)}</p>`;
  }
}

function renderView() {
  const isDoctor = state.user?.role === "doctor";
  const isReceptionist = state.user?.role === "receptionist";
  const isAdmin = state.user?.role === "admin";
  if (
    (["leads", "admin"].includes(state.view) && !isAdmin) ||
    (["reports", "recalls", "reviews", "voice", "setup", "settings"].includes(state.view) && (isReceptionist || isDoctor)) ||
    (["overview", "enquiries", "followups", "inbox", "delivery"].includes(state.view) && isDoctor)
  ) {
    state.view = isDoctor ? "doctor" : "overview";
  }
  const business = state.clinic?.business_type && state.clinic.business_type !== "healthcare";
  const enquiryOnly = Boolean(state.clinic?.business_type) && state.clinic.booking_mode === "enquiries";
  const appointmentWorkflow = !state.clinic?.business_type || ["slots", "hybrid"].includes(state.clinic.booking_mode);
  document.querySelectorAll("#workspace-nav button[data-view]").forEach((button) => {
    if (button.dataset.view === "queue") button.hidden = enquiryOnly;
    if (button.dataset.view === "appointments") button.hidden = !appointmentWorkflow && !state.appts.length;
    if (button.dataset.view === "settings") button.querySelector("span").textContent = business ? "Business settings" : "Clinic settings";
    const active = button.dataset.view === state.view;
    button.classList.toggle("active", active);
    if (active) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  });
  document.querySelectorAll("#workspace-nav .nav-group").forEach((group) => {
    const hasVisible = [...group.querySelectorAll("button[data-view]")].some((b) => !b.hidden);
    group.hidden = !hasVisible;
  });
  $("#page-title").textContent = business && state.view === "settings" ? "Business settings" : titles[state.view];
  if (state.view === "leads" && isAdmin) {
    renderLeads();
    return;
  }
  if (state.view === "admin" && isAdmin) {
    renderAdminMonitor();
    return;
  }
  if (!state.clinic) {
    void renderWorkspaceOnboarding();
    return;
  }
  const renderer = ({
    overview: renderOverview,
    doctor: renderDoctorView,
    appointments: renderAppointments,
    queue: renderQueue,
    inbox: renderInbox,
    delivery: renderDelivery,
    settings: renderSettings,
    demo: renderDemo,
    waitlist: renderWaitlist,
    enquiries: renderEnquiries,
    recalls: renderRecalls,
    reports: renderReports,
    reviews: renderReviews,
    voice: renderVoice,
    followups: renderFollowups,
    setup: renderSetup,
  })[state.view];
  if (!renderer) {
    state.view = isDoctor ? "doctor" : "overview";
    renderOverview();
    return;
  }
  renderer();
}
function renderOverview() {
  const clinic = state.clinic;
  const report = state.report;
  const date = new Intl.DateTimeFormat("en-IN", {
    weekday: "long",
    day: "numeric",
    month: "long",
    timeZone: clinic.timezone,
  }).format(new Date());
  const today = clinicTodayStr();
  const appointments = state.appts.filter(
    (appointment) =>
      appointment.source !== "demo" &&
      appointment.status === "confirmed" &&
      new Date(appointment.starts * 1000).toLocaleDateString("en-CA", { timeZone: clinic.timezone }) === today,
  );
  const attention = state.threads.filter((thread) => thread.attention).slice(0, 5);
  const metrics = [
    { label: "Appointments today", value: report.today, detail: "Confirmed appointments" },
    { label: "Needs attention", value: report.needs_attention, detail: "Patient conversations", priority: report.needs_attention > 0 },
    { label: "Attended visits", value: report.attended, detail: "Completed by clinic staff" },
    { label: "Payments recorded", value: money(report.recorded_payments), detail: "Recorded by clinic staff" },
  ];
  const activity = [
    ["Patient enquiries", report.enquiries],
    ["Bookings created", report.booked],
    ["No-shows recorded", report.no_shows],
    ["Messages this month", report.monthly_messages, report.monthly_limit],
  ];

  $("#content").innerHTML = `
    <section class="hero" aria-label="Clinic overview">
      <div>
        <time datetime="${esc(today)}">${esc(date)}</time>
        <h2>${esc(clinic.name)}</h2>
        <div class="status-line">
          ${pill(clinic.enabled ? "Automation enabled" : "Automation paused", clinic.enabled ? "good" : "warn")}
          ${pill(clinic.number_id ? "Number configured" : "WhatsApp setup needed", clinic.number_id ? "" : "warn")}
        </div>
      </div>
      <button type="button" class="primary" data-action="new-appointment"><span aria-hidden="true">+</span> New appointment</button>
    </section>
    <section class="metrics" aria-label="Key clinic metrics">
      ${metrics.map(({ label, value, detail, priority }) => `
        <div class="metric${priority ? " priority" : ""}">
          <p>${label}</p><strong>${esc(value ?? 0)}</strong><small>${detail}</small>
        </div>`).join("")}
    </section>
    <div class="two-col">
      <section class="panel">
        <div class="panel-heading">
          <div><h3>Today’s schedule</h3><p>${esc(clinic.doctor)}</p></div>
          <button type="button" class="quiet" data-view="appointments">View schedule <span aria-hidden="true">→</span></button>
        </div>
        ${appointments.length
          ? appointments.slice(0, 5).map((appointment) => `
              <div class="list-row">
                <div><strong>${esc(appointment.name)}</strong><p>${esc(appointment.label)}</p></div>
                ${pill("Confirmed", "good")}
              </div>`).join("")
          : empty("No appointments today", "Confirmed live appointments will appear here.")}
      </section>
      <section class="panel">
        <div class="panel-heading">
          <div><h3>Needs staff attention</h3><p>Patient requests and delivery issues</p></div>
          <button type="button" class="quiet" data-view="inbox">Open inbox <span aria-hidden="true">→</span></button>
        </div>
        ${attention.length
          ? attention.map((thread) => `
              <div class="list-row">
                <div><strong>${esc(thread.name)}</strong><p>${esc(thread.attention)}</p></div>
                <button type="button" class="secondary" data-action="open-thread" data-id="${thread.id}">Open</button>
              </div>`).join("")
          : empty("You’re all caught up", "Conversations that need staff attention appear here.")}
      </section>
    </div>
    <section class="panel activity-panel">
      <div class="panel-heading">
        <div><h3>Clinic activity</h3><p>Live records only</p></div>
        ${["admin", "owner"].includes(state.user.role) ? '<button type="button" class="quiet" data-view="reports">View performance <span aria-hidden="true">→</span></button>' : ""}
      </div>
      <div class="metrics">
        ${activity.map(([label, value, limit]) => `
          <div><p>${label}</p><h2>${esc(value ?? 0)}${limit != null ? ` <small>/ ${esc(limit)}</small>` : ""}</h2></div>`).join("")}
      </div>
      ${report.definition ? `<p class="hint">${esc(report.definition)}</p>` : ""}
    </section>`;
}
function clinicTodayStr() {
  try {
    return new Date().toLocaleDateString("en-CA", {
      timeZone: state.clinic?.timezone || "Asia/Kolkata",
    });
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}
async function refreshTimeline() {
  const wrap = $("#quick-timeline");
  if (!wrap || state.view !== "appointments" || !state.clinic) return;
  const clinicId = state.clinic.id;
  const day = state.timelineDay || clinicTodayStr();
  const params = new URLSearchParams({ clinic_id: String(clinicId), day });
  const scopedDoc = state.user?.role === "doctor" && state.user.doctor_id ? state.user.doctor_id : state.timelineDoctor;
  if (scopedDoc) params.set("doctor_id", String(scopedDoc));
  try {
    const data = await api(`/api/schedule/timeline?${params}`);
    if (!$("#quick-timeline") || state.clinic.id !== clinicId) return;
    if (data.closed) {
      wrap.innerHTML = `<p class="hint">Clinic / ${esc(data.doctor)} is closed on ${esc(data.date)}.</p>`;
      return;
    }
    const now = Math.floor(Date.now() / 1000);
    wrap.innerHTML = `<div class="timeline-grid">${data.slots
      .map((s) => {
        if (s.status === "break") {
          return `<div class="slot-tile is-break"><strong>${esc(s.time_label)}</strong><small>Break</small></div>`;
        }
        if (s.status === "past") {
          return `<div class="slot-tile is-past"><strong>${esc(s.time_label)}</strong><small>Passed</small></div>`;
        }
        if (s.status === "available") {
          return `<button type="button" class="slot-tile is-open ${s.walkin_priority ? "is-peak" : ""}" data-action="quick-block-slot" data-iso="${esc(s.iso)}" data-doctor="${s.doctor_id}" data-service="${s.service_id}" title="Click to block this slot for a walk-in or phone call"><strong>${esc(s.time_label)}</strong><small>${s.walkin_priority ? "Peak · Tap to block" : "Open · Tap to block"}</small></button>`;
        }
        if (s.status === "held") {
          const secs = Math.max(1, (s.hold_expires || now) - now);
          const mins = Math.ceil(secs / 60);
          return `<div class="slot-tile is-held" title="A patient selected this slot on WhatsApp and has ${mins}m to reply YES"><strong>${esc(s.time_label)}</strong><small>WhatsApp hold · ${mins}m</small></div>`;
        }
        if (s.status === "blocked") {
          return `<button type="button" class="slot-tile is-blocked" data-action="edit-patient" data-id="${s.appointment_id}" title="Quick-blocked slot — click to add patient name or release"><strong>${esc(s.time_label)}</strong><small>${esc(s.patient_name || "Blocked")}</small></button>`;
        }
        return `<button type="button" class="slot-tile is-booked" data-action="edit-patient" data-id="${s.appointment_id}" title="Booked — click to update patient details"><strong>${esc(s.time_label)}</strong><small>${esc(s.patient_name || "Booked")} · ${esc(s.source || "")}</small></button>`;
      })
      .join("")}</div>`;
  } catch (e) {
    wrap.innerHTML = `<p class="hint">${esc(e.message)}</p>`;
  }
}
function reminderStatusMeta(response) {
  if (!response || response === "pending") return null;
  const labels = {
    confirmed: ["Reminder: confirmed", "good"],
    reschedule_requested: ["Reschedule requested", "warn"],
    cancelled: ["Cancelled via reminder", "bad"],
    sent: ["Reminder sent", ""],
    failed: ["Reminder failed", "bad"],
  };
  return labels[response] || [`Reminder: ${String(response).replaceAll("_", " ")}`, ""];
}
function scopedAppointments() {
  const lockedDoctorId = state.user?.role === "doctor" ? state.user.doctor_id || null : null;
  return lockedDoctorId ? state.appts.filter((a) => a.doctor_id === lockedDoctorId) : state.appts;
}
function renderDoctorView() {
  $("#content").innerHTML = `<div id="doctor-body"><p class="panel" role="status">Loading today’s patient queue…</p></div>`;
  refreshDoctorView().catch((e) => {
    if ($("#doctor-body")) {
      $("#doctor-body").innerHTML = `<div class="panel"><p role="alert">${esc(e.message)}</p><button type="button" class="secondary" data-action="refresh-doctor-view">Try again</button></div>`;
    }
  });
}
async function refreshDoctorView() {
  if (!state.clinic || state.view !== "doctor") return;
  const clinic = state.clinic;
  const day = state.doctorDate || clinicTodayStr();
  const [doctors, queueBoard] = await Promise.all([
    api(`/api/doctors?clinic_id=${clinic.id}`),
    api(`/api/queue?clinic_id=${clinic.id}&date=${day}`),
  ]);
  if (state.clinic?.id !== clinic.id || state.view !== "doctor") return;
  state.doctors = doctors;
  state.queue = queueBoard;
  paintDoctorView();
}
function paintDoctorView() {
  const target = $("#doctor-body");
  if (!target || !state.clinic) return;
  const clinic = state.clinic;
  const todayStr = clinicTodayStr();
  const viewDate = state.doctorDate || todayStr;
  const isToday = viewDate === todayStr;
  const lockedDoctorId = state.user?.role === "doctor" ? state.user.doctor_id || null : null;
  const activeDoctors = (state.doctors || []).filter((d) => d.active);
  const selectedDoctorId =
    lockedDoctorId ||
    (state.timelineDoctor && activeDoctors.some((d) => d.id === state.timelineDoctor)
      ? state.timelineDoctor
      : null);

  const dayAppts = state.appts
    .filter((a) => {
      if (a.source === "demo" || a.status === "cancelled") return false;
      const dStr = new Date(a.starts * 1000).toLocaleDateString("en-CA", {
        timeZone: clinic.timezone || "Asia/Kolkata",
      });
      if (dStr !== viewDate) return false;
      if (selectedDoctorId && a.doctor_id !== selectedDoctorId) return false;
      return true;
    })
    .sort((a, b) => a.starts - b.starts);

  const confirmedCount = dayAppts.filter((a) => a.status === "confirmed").length;
  const attendedCount = dayAppts.filter((a) => a.status === "completed").length;
  const noShowCount = dayAppts.filter((a) => a.status === "no_show").length;

  const board = state.queue;
  const waitingTokens = (board?.sessions || []).reduce(
    (acc, s) => acc + (s.tokens ? s.tokens.filter((tk) => tk.status === "waiting").length : 0),
    0,
  );
  const servingList = (board?.sessions || [])
    .map((s) => (s.tokens || []).find((tk) => tk.status === "serving"))
    .filter(Boolean);

  const filterHtml =
    !lockedDoctorId && activeDoctors.length > 1
      ? `<label class="inline-filter">Doctor <select id="doctor-view-filter"><option value="">All doctors</option>${activeDoctors.map((d) => `<option value="${d.id}" ${selectedDoctorId === d.id ? "selected" : ""}>${esc(d.name)}</option>`).join("")}</select></label>`
      : "";

  const metricsHtml = `<div class="metrics">${[
    ["Waiting / Confirmed", confirmedCount, isToday ? `Scheduled for ${todayStr}` : `Scheduled for ${viewDate}`],
    ["Walk-in tokens waiting", waitingTokens, servingList.length ? `Now serving #${servingList[0].token_number}` : "No token active"],
    [isToday ? "Attended today" : "Attended", attendedCount, isToday ? "Marked completed" : `Completed on ${viewDate}`],
    ["No-shows", noShowCount, isToday ? "Missed today" : `Missed on ${viewDate}`],
  ]
    .map(([l, v, s]) => `<div class="metric"><p>${esc(l)}</p><strong>${esc(v)}</strong><small>${esc(s)}</small></div>`)
    .join("")}</div>`;

  const queueHtml =
    clinic.booking_mode !== "slots" && clinic.booking_mode !== "enquiries" && board
      ? `<section class="panel"><div class="panel-heading"><div><h3>${isToday ? "Today’s" : `${esc(viewDate)}`} walk-in token queue</h3><p>Call the next waiting patient or mark the current token done.</p></div><div class="actions"><button type="button" class="secondary" data-action="refresh-doctor-view">Refresh</button></div></div>${
          board.sessions
            .map((s) => {
              const serving = (s.tokens || []).find((tk) => tk.status === "serving");
              const waiting = (s.tokens || []).filter((tk) => tk.status === "waiting");
              return `<div class="session-box"><div class="session-head"><strong>${esc(s.label)}</strong> <span>${s.start}–${s.end}</span> <button type="button" class="primary" data-action="queue-next" data-session="${esc(s.id)}">Call next patient →</button></div>${
                serving
                  ? `<p>Now serving: <strong>Token #${esc(serving.token_number)} · ${esc(serving.patient_name)}</strong>${serving.notes ? ` <span class="hint">(${esc(serving.notes)})</span>` : ""} <button type="button" class="secondary" data-action="token-status" data-id="${serving.id}" data-status="completed">Mark done</button></p>`
                  : `<p class="hint">No token currently serving in this session.</p>`
              }${
                waiting.length
                  ? `<p class="hint">Waiting (${waiting.length}): ${waiting.slice(0, 8).map((w) => `#${w.token_number} ${esc(w.patient_name)}${w.notes ? ` (${esc(w.notes)})` : ""}`).join(" · ")}</p>`
                  : ""
              }</div>`;
            })
            .join("")
        }</section>`
      : "";

  const apptsHtml = `<section class="panel"><div class="panel-heading"><div><h3>${isToday ? `Today’s appointments (${todayStr})` : `Appointments (${viewDate})`}</h3><p>Chair-side view of live patients${lockedDoctorId ? "" : " across clinic doctors"}.</p></div><div class="actions">${filterHtml}<input id="doctor-view-date" type="date" value="${esc(viewDate)}" aria-label="Schedule date">${!isToday ? '<button type="button" class="secondary" data-action="doctor-today">Today</button>' : ""}<button type="button" class="secondary" data-action="print-doctor-day">Print / PDF</button></div></div>${
    dayAppts.length
      ? `<div class="table-wrap"><table><thead><tr><th>Time</th><th>Patient</th><th>Service</th><th>Doctor</th><th>Status</th><th>Action</th></tr></thead><tbody>${dayAppts
          .map((a) => {
            const rem = reminderStatusMeta(a.reminder_response);
            return `<tr><td><strong>${esc(a.label)}</strong></td><td><strong>${esc(a.name)}</strong><small>${esc(a.contact)}</small></td><td>${esc(a.service)}</td><td>${esc(a.doctor)}</td><td>${pill(a.status.replace("_", " "), a.status === "completed" ? "good" : a.status === "no_show" ? "bad" : "")}${rem ? `<div class="sub-pill">${pill(rem[0], rem[1])}</div>` : ""}</td><td class="actions">${
              a.status === "confirmed"
                ? `<button type="button" class="secondary" data-action="complete" data-id="${a.id}">Attended</button><button type="button" class="quiet" data-action="no-show" data-id="${a.id}">No-show</button>`
                : `<span class="hint">—</span>`
            }</td></tr>`;
          })
          .join("")}</tbody></table></div>`
      : empty(isToday ? "No appointments scheduled for today" : `No appointments scheduled for ${viewDate}`, "Confirmed WhatsApp, phone, and walk-in bookings for this date appear here automatically.")
  }</section>`;

  target.innerHTML = `${metricsHtml}${queueHtml}${apptsHtml}`;
  const docFilter = $("#doctor-view-filter");
  if (docFilter) {
    docFilter.addEventListener("change", () => {
      state.timelineDoctor = docFilter.value ? Number(docFilter.value) : null;
      paintDoctorView();
    });
  }
}

function renderAppointments() {
  const rows = scopedAppointments();
  const dayVal = state.timelineDay || clinicTodayStr();
  $("#content").innerHTML =
    `<section class="panel"><div class="panel-heading"><div><h3>One-tap desk timeline</h3><p>Tap any open slot to block it immediately for a phone call or walk-in—WhatsApp stops offering it right away. Add the patient’s name later when the desk is quiet.</p></div><div class="actions"><input id="timeline-day" type="date" value="${esc(dayVal)}" aria-label="Timeline date"><button class="secondary" data-action="refresh-timeline">Refresh slots</button></div></div><div class="timeline-legend"><span><i class="dot-open"></i> Open (tap to block)</span><span><i class="dot-peak"></i> Walk-in priority (request only)</span><span><i class="dot-held"></i> 5-min WhatsApp hold</span><span><i class="dot-blocked"></i> Desk quick-block</span><span><i class="dot-booked"></i> Confirmed</span></div><div id="quick-timeline"><p class="hint">Loading today’s slots…</p></div></section><section class="panel"><div class="panel-heading"><div><h3>All appointments</h3><p>WhatsApp, phone, and walk-in bookings in one live schedule.</p></div><button class="primary" data-action="new-appointment">+ Book appointment</button></div><div class="toolbar"><input id="appointment-search" placeholder="Search patient or contact" aria-label="Search appointments"><select id="appointment-filter" class="status-filter" aria-label="Filter appointments"><option value="">All statuses</option>${["confirmed", "completed", "no_show", "cancelled"].map((s) => `<option>${s}</option>`).join("")}</select><button class="secondary" data-action="export">Export CSV</button></div><div class="table-wrap"><table><thead><tr><th>Patient</th><th>Appointment</th><th>Status</th><th>Source</th><th>Actions</th></tr></thead><tbody id="appointment-rows">${rows.map((a) => appointmentRow(a)).join("")}</tbody></table></div>${!rows.length ? empty("No appointments yet", "Tap a slot above to quick-block, book manually, or let patients confirm on WhatsApp.") : ""}</section>`;
  refreshTimeline();
}
function appointmentRow(a) {
  return `<tr data-search="${esc((a.name + " " + a.contact).toLowerCase())}" data-status="${a.status}"><td><strong>${esc(a.name)}</strong><small>${esc(a.contact || "No phone entered yet")}</small></td><td>${esc(a.label)}<small>${esc(a.doctor || "")} · ${esc(a.service || "")}</small><small>#${a.id}${a.paid_amount ? " · " + money(a.paid_amount) : ""}${a.reminder_response && a.reminder_response !== "pending" ? " · reminder: " + esc(a.reminder_response.replaceAll("_", " ")) : ""}</small></td><td>${pill(a.status, a.status === "confirmed" || a.status === "completed" ? "good" : "")}</td><td>${pill(a.is_quick_block ? "quick-block" : a.source, a.source === "demo" ? "warn" : "")}</td><td><div class="actions">${a.status === "confirmed" ? `<button class="secondary" data-action="edit-patient" data-id="${a.id}">${a.is_quick_block ? "Add details" : "Edit"}</button><button class="secondary" data-action="complete" data-id="${a.id}">Complete</button><button class="secondary" data-action="reschedule" data-id="${a.id}">Move</button><button class="quiet" data-action="no-show" data-id="${a.id}">No-show</button><button class="danger" data-action="cancel" data-id="${a.id}">Cancel</button>` : ""}<button class="quiet" data-action="payment" data-id="${a.id}">Record payment</button></div></td></tr>`;
}
function renderInbox() {
  if (!state.threads.find((t) => t.id === state.selectedThread))
    state.selectedThread = state.threads[0]?.id || null;
  $("#content").innerHTML =
    `<div class="inbox-layout"><div id="thread-list" class="thread-list" aria-label="Patient conversations"></div><section class="panel chat-panel" id="conversation" tabindex="-1" aria-label="Selected conversation"></section></div>`;
  renderThreadList();
  renderMessages().catch((e) => toast(e.message, true));
}
function renderThreadList() {
  if (!$("#thread-list")) return;
  $("#thread-list").innerHTML = state.threads.length
    ? state.threads
        .map(
          (t) =>
            `<button class="thread-item ${t.id === state.selectedThread ? "selected" : ""}" data-action="open-thread" data-id="${t.id}"><div><strong>${esc(t.name)}</strong>${pill(t.channel === "demo" ? "Demo" : t.mode, t.mode === "human" ? "warn" : "")}</div><p>${esc(t.attention || t.last)}</p><small>${esc(t.contact)}</small></button>`,
        )
        .join("")
    : empty("No conversations", "Incoming patient messages appear here.");
}
async function renderMessages() {
  const t = state.threads.find((t) => t.id === state.selectedThread);
  if (!$("#conversation")) return;
  if (!t) {
    delete $("#conversation").dataset.threadId;
    $("#conversation").innerHTML = empty(
      "A conversation starts here",
      "Select a patient to see the history and reply.",
    );
    return;
  }
  const id = t.id;
  const messages = await api(`/api/threads/${id}/messages`);
  if (state.selectedThread !== id || !$("#conversation")) return;
  const prevThreadId = Number($("#conversation").dataset.threadId || 0);
  const draft = prevThreadId === id ? $("#reply-text")?.value || "" : "";
  $("#conversation").dataset.threadId = String(id);
  $("#conversation").innerHTML =
    `<div class="chat-header"><div class="panel-heading"><div><h3>${esc(t.name)}</h3><p>${esc(t.contact)} · ${esc(t.channel)}</p></div><div class="actions"><button class="secondary" data-action="${t.mode === "human" ? "resume" : "takeover"}" data-id="${id}">${t.mode === "human" ? "Resume automation" : "Take over"}</button>${state.user.role !== "receptionist" ? `<button class="danger" data-action="erase" data-id="${id}">Delete patient data</button>` : ""}</div></div>${t.attention ? `<p class="hint">${esc(t.attention)}</p>` : ""}<div class="status-line">${pill(t.mode === "human" ? "Staff in control" : "Automated replies", t.mode === "human" ? "warn" : "good")}${pill(t.opted_out ? "Messages stopped" : t.consent ? "Reminders permitted" : "No reminder permission")}</div></div><div class="chat-stream" id="chat-stream">${messages.map((m) => `<div class="bubble ${m.direction}">${esc(m.text)}<small>${esc(stamp(m.created))} · ${esc(m.status)}</small></div>`).join("")}</div><div class="chat-reply"><form id="reply-form"><input id="reply-text" name="text" placeholder="Write a reply…" required maxlength="4000" aria-label="Reply" ${t.opted_out ? "disabled" : ""}><button class="primary" ${t.opted_out ? "disabled" : ""}>Send reply</button></form><p class="hint">Sending a reply takes over the conversation.${t.channel === "demo" ? " This is a local demo; nothing is sent." : ""}</p></div>`;
  $("#reply-text").value = draft;
  $("#chat-stream").scrollTop = $("#chat-stream").scrollHeight;
}
function renderDelivery() {
  $("#content").innerHTML =
    `<section class="panel"><div class="panel-heading"><div><h3>Every message, accounted for</h3><p>Accepted means the provider accepted the send; delivered/read receipts arrive separately.</p></div>${pill(state.status.worker_healthy ? "Worker online" : "Worker offline", state.status.worker_healthy ? "good" : "bad")}</div><div class="table-wrap"><table><thead><tr><th>Job</th><th>State</th><th>Next attempt / due</th><th>Details</th><th></th></tr></thead><tbody>${state.jobs.map((j) => `<tr><td>#${j.id}<small>${esc(j.kind)}</small></td><td>${pill(j.status, ["failed", "uncertain"].includes(j.status) ? "bad" : "")}</td><td>${esc(stamp(j.due))}<small>${j.attempts} attempt(s)</small></td><td>${esc(j.error || "—")}</td><td>${["failed", "uncertain"].includes(j.status) ? `<button class="secondary" data-action="retry" data-id="${j.id}">Review & retry</button>` : ""}</td></tr>`).join("")}</tbody></table></div>${!state.jobs.length ? empty("No queued messages", "WhatsApp replies and reminders are tracked here.") : ""}<p class="hint">An uncertain send is never automatically retried. Check Kapso logs before sending again to avoid duplicates.</p></section>`;
}
function clinicFields(c = {}) {
  const business = c.business_type && c.business_type !== "healthcare";
  const s = c.schedule || {
    open: "09:00",
    close: "19:00",
    duration: 30,
    closed_days: [6],
    breaks: [{ start: "13:00", end: "14:00" }],
    leave_dates: [],
    walkin_windows: [],
  };
  const ww = (s.walkin_windows || [])[0] || {};
  return `<div class="form-grid"><label>${business ? "Business name" : "Clinic name"}<input name="name" value="${esc(c.name || "")}" required maxlength="120"></label><label>${esc(business ? c.staff_label || "Team member" : "Doctor")} name<input name="doctor" value="${esc(c.doctor || "")}" required maxlength="120"></label><label>${business ? "Business phone" : "Clinic phone"}<input name="phone" value="${esc(c.phone || "")}" placeholder="+919…" required></label><label>${business ? "Starting service price" : "Consultation fee"} (₹)<input name="fee" type="number" min="0" value="${esc(c.fee ?? 500)}" required></label><label class="full">${business ? "Location or service area" : "Address"}<input name="address" value="${esc(c.address || "")}" ${business ? "" : "required"} maxlength="600"></label>${workspaceSettingsFields(c)}<label>Timezone<select name="timezone">${[...new Set([c.timezone || "Asia/Kolkata", "Asia/Kolkata", "UTC"])].map((z) => `<option value="${esc(z)}" ${c.timezone === z ? "selected" : ""}>${esc(z)}</option>`).join("")}</select></label><label>Appointment duration (minutes)<input name="duration" type="number" min="5" max="120" value="${esc(s.duration)}" required></label><label>Opens<input name="open" type="time" value="${esc(s.open)}" required></label><label>Closes<input name="close" type="time" value="${esc(s.close)}" required></label><label>Break starts (optional)<input name="break_start" type="time" value="${esc(s.breaks[0]?.start || "")}"></label><label>Break ends<input name="break_end" type="time" value="${esc(s.breaks[0]?.end || "")}"></label><label>Peak walk-in priority starts (optional)<input name="walkin_start" type="time" value="${esc(ww.start || "")}"></label><label>Peak walk-in priority ends<input name="walkin_end" type="time" value="${esc(ww.end || "")}"></label><p class="hint full">During a walk-in priority window, WhatsApp marks slots as <em>request only</em> and routes patient requests to your inbox instead of auto-confirming.</p><div class="full"><label>Closed days</label><div class="status-line">${["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((d, i) => `<label class="check-label"><input type="checkbox" name="closed_days" value="${i}" ${s.closed_days.includes(i) ? "checked" : ""}>${d}</label>`).join("")}</div></div><label class="full">Leave dates (one YYYY-MM-DD per line)<textarea name="leave_dates">${esc(s.leave_dates.join("\n"))}</textarea></label><label class="full">Authorized staff WhatsApp numbers (one per line)<textarea name="staff_phones" placeholder="+919876543210">${esc((c.staff_phones || []).join("\n"))}</textarea><p class="hint">Receptionists and doctors listed here can text <code>BLOCK 11:00 Ramesh</code>, <code>WALKIN 4:30</code>, <code>UNBLOCK 11:00</code>, or <code>SLOTS</code> to your clinic WhatsApp number to update availability in 2 seconds.</p></label><label class="full">Google review link (optional)<input name="google_review_url" type="url" value="${esc(c.google_review_url || "")}" placeholder="https://g.page/r/.../review" maxlength="500"><p class="hint">Every patient who receives the post-visit feedback request gets the same optional Google review link.</p></label><label class="full">Website chat widget greeting<input name="widget_greeting" value="${esc(c.widget_greeting || "")}" placeholder="Hi! Ask about consultation fees, timings, or book on WhatsApp." maxlength="300"></label><label class="full">Approved service descriptions (one per line)<textarea name="services">${esc((c.services || ["Dental consultation"]).join("\n"))}</textarea><p class="hint">Patient-facing approved descriptions. Booking duration and fee are configured separately in Growth scheduling below.</p></label><label>WhatsApp phone number ID<input name="number_id" value="${esc(c.number_id || "")}" placeholder="From Kapso" ${state.user.role !== "admin" ? "disabled" : ""}></label><label>Monthly outgoing message allowance<input name="monthly_limit" type="number" min="1" value="${esc(c.monthly_limit ?? 2000)}" ${state.user.role !== "admin" ? "disabled" : ""}></label><label>Plan<select name="plan" ${state.user.role !== "admin" ? "disabled" : ""}>${["Pilot", "Starter", "Growth"].map((p) => `<option value="${p}" ${(c.plan || "Pilot") === p ? "selected" : ""}>${p}</option>`).join("")}</select></label><label>Monthly subscription (₹)<input name="monthly_fee" type="number" min="0" value="${esc(c.monthly_fee ?? 4999)}" ${state.user.role !== "admin" ? "disabled" : ""}></label><label>Plan expiry (optional)<input name="pilot_end" type="date" value="${c.pilot_end ? new Date(c.pilot_end * 1000).toISOString().slice(0, 10) : ""}" ${state.user.role !== "admin" ? "disabled" : ""}></label><div class="status-line"><label class="check-label"><input name="enabled" type="checkbox" ${c.enabled ? "checked" : ""}>Enable automated replies</label><label class="check-label"><input name="widget_enabled" type="checkbox" ${c.widget_enabled !== false ? "checked" : ""}>Enable embeddable website chat widget</label><label class="check-label"><input name="review_requests_enabled" type="checkbox" ${c.review_requests_enabled !== false ? "checked" : ""}>Send post-visit review check on completion</label><label class="check-label"><input name="template_approved" type="checkbox" ${c.template_approved ? "checked" : ""}>Reminder template approved</label><label class="check-label"><input name="reminder_buttons_approved" type="checkbox" ${c.reminder_buttons_approved ? "checked" : ""}>Quick-reply reminder template approved</label><label class="check-label"><input name="missed_call_template_approved" type="checkbox" ${c.missed_call_template_approved ? "checked" : ""}>Missed-call template approved</label><label class="check-label"><input name="review_template_approved" type="checkbox" ${c.review_template_approved ? "checked" : ""}>Review-request template approved</label><p class="hint">Quick replies, missed-call replies outside 24h, and review requests outside 24h require approved Meta templates. See docs/KAPSO.md before enabling.</p></div><div class="full"><label>Approved questions & answers</label><p class="hint">Only add administrative answers approved by the clinic.</p><div id="faq-rows">${(c.faqs || []).map((f) => faqRow(f)).join("")}</div><div class="actions"><button type="button" class="secondary" data-action="add-faq">+ Add answer</button><button type="button" class="quiet" data-action="import-knowledge">+ Import from notes</button></div></div></div>`;
}
function workspaceSettingsFields(c) {
  if (!c.business_type) return "";
  return `<label>Workflow<select name="booking_mode">${Object.entries(queueModes).map(([value, [label]]) =>
    `<option value="${value}" ${c.booking_mode === value ? "selected" : ""}>${esc(label)}</option>`).join("")}</select></label>
    <label>Staff role label<input name="staff_label" maxlength="40" value="${esc(c.staff_label)}"></label>`;
}
function faqRow(f = {}) {
  return `<div class="faq-row"><input class="faq-question" value="${esc(f.question || "")}" placeholder="Patient question" aria-label="FAQ question" required maxlength="300"><textarea class="faq-answer" placeholder="Approved answer" aria-label="FAQ answer" required maxlength="1200">${esc(f.answer || "")}</textarea><button type="button" class="quiet" data-action="remove-faq" aria-label="Remove answer">✕</button></div>`;
}
function readClinic(form) {
  const d = new FormData(form),
    old = state.clinic || {};
  return {
    name: d.get("name"),
    booking_mode: d.get("booking_mode") || old.booking_mode,
    staff_label: d.get("staff_label") ?? undefined,
    doctor: d.get("doctor"),
    phone: d.get("phone"),
    address: d.get("address"),
    timezone: d.get("timezone"),
    fee: Number(d.get("fee")),
    schedule: {
      open: d.get("open"),
      close: d.get("close"),
      duration: Number(d.get("duration")),
      closed_days: d.getAll("closed_days").map(Number),
      breaks: d.get("break_start")
        ? [{ start: d.get("break_start"), end: d.get("break_end") }]
        : [],
      walkin_windows:
        d.get("walkin_start") && d.get("walkin_end")
          ? [{ start: d.get("walkin_start"), end: d.get("walkin_end") }]
          : [],
      leave_dates: String(d.get("leave_dates"))
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean),
    },
    staff_phones: String(d.get("staff_phones") || "")
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean),
    google_review_url: String(d.get("google_review_url") || "").trim() || null,
    review_requests_enabled: d.has("review_requests_enabled"),
    widget_enabled: d.has("widget_enabled"),
    widget_greeting: String(d.get("widget_greeting") || "").trim(),
    services: String(d.get("services"))
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean),
    faqs: [...form.querySelectorAll(".faq-row")].map((row) => ({
      question: row.querySelector("input").value,
      answer: row.querySelector("textarea").value,
    })),
    number_id:
      state.user.role === "admin" ? d.get("number_id") || null : old.number_id,
    enabled: d.has("enabled"),
    template_approved: d.has("template_approved"),
    reminder_buttons_approved: d.has("reminder_buttons_approved"),
    missed_call_template_approved: d.has("missed_call_template_approved"),
    review_template_approved: d.has("review_template_approved"),
    plan: state.user.role === "admin" ? d.get("plan") : old.plan,
    monthly_fee:
      state.user.role === "admin"
        ? Number(d.get("monthly_fee"))
        : old.monthly_fee,
    monthly_limit:
      state.user.role === "admin"
        ? Number(d.get("monthly_limit"))
        : old.monthly_limit,
    pilot_end:
      state.user.role === "admin"
        ? d.get("pilot_end")
          ? Math.floor(
              new Date(d.get("pilot_end") + "T23:59:59Z").getTime() / 1000,
            )
          : null
        : old.pilot_end,
  };
}
function doctorFormHtml(doctor = {}) {
  const schedule = doctor.schedule || state.clinic.schedule;
  const ww = (schedule.walkin_windows || [])[0] || {};
  return `<form id="growth-doctor-form" data-id="${esc(doctor.id || "")}"><div class="form-grid"><label>Doctor name<input name="name" value="${esc(doctor.name || "")}" required minlength="2" maxlength="120"></label><label>Opens<input name="open" type="time" value="${esc(schedule.open)}" required></label><label>Closes<input name="close" type="time" value="${esc(schedule.close)}" required></label><label>Appointment duration (minutes)<input name="duration" type="number" min="5" max="120" value="${esc(schedule.duration)}" required></label><label>Break starts<input name="break_start" type="time" value="${esc(schedule.breaks[0]?.start || "")}"></label><label>Break ends<input name="break_end" type="time" value="${esc(schedule.breaks[0]?.end || "")}"></label><label>Walk-in priority starts<input name="walkin_start" type="time" value="${esc(ww.start || "")}"></label><label>Walk-in priority ends<input name="walkin_end" type="time" value="${esc(ww.end || "")}"></label><div class="full"><label>Closed days</label><div class="status-line">${["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((d, i) => `<label class="check-label"><input type="checkbox" name="closed_days" value="${i}" ${(schedule.closed_days || []).includes(i) ? "checked" : ""}>${d}</label>`).join("")}</div></div><label class="full">Leave dates (one YYYY-MM-DD per line)<textarea name="leave_dates">${esc((schedule.leave_dates || []).join("\n"))}</textarea></label><label class="check-label"><input type="checkbox" name="active" ${doctor.active === false ? "" : "checked"}> Active for new bookings</label></div><div class="form-actions"><button class="primary">Save doctor</button></div></form>`;
}
function serviceFormHtml(service = {}) {
  return `<form id="growth-service-form" data-id="${service.id || ""}"><div class="form-grid"><label>Service name<input name="name" value="${esc(service.name || "")}" required minlength="2" maxlength="120"></label><label>Duration (minutes)<input name="duration" type="number" min="5" max="240" value="${service.duration || 30}" required></label><label>Consultation fee (₹)<input name="fee" type="number" min="0" max="100000" value="${service.fee ?? 500}" required></label><label class="check-label"><input type="checkbox" name="active" ${service.active === false ? "" : "checked"}> Active for new bookings</label></div><div class="form-actions"><button class="primary">Save service</button></div></form>`;
}
function readDoctorForm(form) {
  const data = new FormData(form);
  return {
    name: data.get("name"),
    active: data.has("active"),
    schedule: {
      open: data.get("open"),
      close: data.get("close"),
      duration: Number(data.get("duration")),
      closed_days: data.getAll("closed_days").map(Number),
      breaks: data.get("break_start") ? [{ start: data.get("break_start"), end: data.get("break_end") }] : [],
      walkin_windows:
        data.get("walkin_start") && data.get("walkin_end")
          ? [{ start: data.get("walkin_start"), end: data.get("walkin_end") }]
          : [],
      leave_dates: String(data.get("leave_dates")).split("\n").map((s) => s.trim()).filter(Boolean),
    },
  };
}
async function renderGrowthCatalog() {
  const target = $("#growth-catalog-content");
  if (!target) return;
  try {
    const clinicId = state.clinic.id;
    const [entitlements, doctors, services, presets] = await Promise.all([
      api(`/api/clinics/${clinicId}/entitlements`),
      api(`/api/doctors?clinic_id=${clinicId}`),
      api(`/api/services?clinic_id=${clinicId}`),
      state.presets.length ? Promise.resolve(state.presets) : api("/api/vertical-presets"),
    ]);
    if (state.clinic?.id !== clinicId || !$("#growth-catalog-content")) return;
    state.entitlements = entitlements;
    state.doctors = doctors;
    state.services = services;
    state.presets = presets;
    const editable = state.user.role !== "receptionist";
    const canAddDoctor = editable && entitlements.usage.doctors < entitlements.limits.max_doctors;
    const canAddService = editable && entitlements.usage.services < entitlements.limits.max_services;
    const presetHtml = editable && (!state.clinic.business_type || state.clinic.business_type === "healthcare")
      ? `<div class="preset-bar"><strong>1-click specialty catalog</strong><select id="preset-select" aria-label="Specialty preset">${presets.map((p) => `<option value="${esc(p.id)}" ${state.clinic.vertical === p.id ? "selected" : ""}>${esc(p.label)} (${p.services.length} services)</option>`).join("")}</select><button type="button" class="secondary" data-action="apply-preset">Load services &amp; FAQs</button></div>`
      : "";
    target.innerHTML = `${presetHtml}<div class="status-line">${pill(`${entitlements.plan} plan`)}${pill(`${entitlements.usage.doctors}/${entitlements.limits.max_doctors} doctors`)}${pill(`${entitlements.usage.services}/${entitlements.limits.max_services} services`)}</div><p class="hint">Growth supports up to five active doctors with doctor-specific schedules. Your current plan caps are enforced on the server. The cancellation waitlist is available on Growth; payment links are not available yet.</p><div class="two-col"><section><div class="panel-heading"><h3>Doctors</h3>${editable ? `<button class="secondary" data-action="new-doctor" ${canAddDoctor ? "" : "disabled title=\"Plan doctor limit reached\""}>+ Add doctor</button>` : ""}</div>${doctors.map((doctor) => `<div class="list-row"><div><strong>${esc(doctor.name)}</strong><p>${esc(doctor.schedule.open)}–${esc(doctor.schedule.close)} · ${doctor.schedule.duration} min · ${doctor.active ? "active" : "inactive"}</p></div>${editable ? `<button class="secondary" data-action="edit-doctor" data-id="${doctor.id}">Edit</button>` : ""}</div>`).join("")}</section><section><div class="panel-heading"><h3>Services</h3>${editable ? `<button class="secondary" data-action="new-service" ${canAddService ? "" : "disabled title=\"Plan service limit reached\""}>+ Add service</button>` : ""}</div>${services.map((service) => `<div class="list-row"><div><strong>${esc(service.name)}</strong><p>${service.duration} min · ${money(service.fee)} · ${service.active ? "active" : "inactive"}</p></div>${editable ? `<button class="secondary" data-action="edit-service" data-id="${service.id}">Edit</button>` : ""}</div>`).join("")}</section></div>`;
  } catch (error) {
    toast(error.message, true);
  }
}

function passwordFormHtml() {
  return `<form id="password-form"><div class="form-grid"><label>Current password<input name="current" type="password" required autocomplete="current-password"></label><label>New password (8+ characters)<input name="new" type="password" required minlength="8" maxlength="128" autocomplete="new-password"></label></div><div class="form-actions"><button class="secondary">Change password & sign out</button></div></form>`;
}
function renderSettings() {
  const c = state.clinic;
  const canManageStaff = state.user.role === "admin" || state.user.role === "owner";
  const postgres = state.status.database === "postgresql";
  const databaseHealthy = state.status.database_healthy;
  const databaseLabel = postgres ? (databaseHealthy ? "PostgreSQL connected" : "PostgreSQL unavailable") : "In-memory demo storage";
  const databaseTone = postgres ? (databaseHealthy ? "good" : "bad") : "warn";
  const showPasswordPanel = state.user.auth_provider !== "clerk";
  const voiceUrl = `${location.origin}/api/voice/tools`;
  const voiceWebhookUrl = `${location.origin}/api/voice/webhook`;
  const widgetSnippet = `<script src="${location.origin}/widget.js" data-clinic-id="${c.id}" async></script>`;
  $("#content").innerHTML =
    `<section class="panel"><div class="panel-heading"><div><h3>Approved clinic information</h3><p>This information guides patient replies and appointment availability.</p></div>${state.user.role === "admin" ? '<button class="secondary" data-action="new-clinic">+ Add workspace</button>' : ""}</div>${state.user.role === "receptionist" ? '<p class="hint">Ask the clinic owner to update settings.</p>' : `<form id="settings-form">${clinicFields(c)}<div class="form-actions"><button class="primary">Save clinic settings</button><p class="hint">Schedule changes affect new bookings. Review existing appointments separately.</p></div></form>`}</section><section class="panel"><div class="panel-heading"><div><h3>Embeddable Website Chat &amp; Lead Widget</h3><p>Paste this 1-line script before <code>&lt;/body&gt;</code> on the clinic’s website. Answers approved FAQs, captures callback leads directly into your <strong>Enquiries</strong> tab, and hands off to WhatsApp booking.</p></div>${pill(c.widget_enabled !== false ? "Widget active" : "Widget paused", c.widget_enabled !== false ? "good" : "warn")}</div><code id="widget-embed-code" class="embed-code">${esc(widgetSnippet)}</code><div class="actions"><button type="button" class="secondary" data-action="copy-widget-snippet">Copy 1-line embed snippet</button><button type="button" class="primary" data-action="preview-widget">Test widget live →</button></div></section><section class="panel"><h3>WhatsApp activation</h3><div class="setup-step"><span>1</span><div><strong>Connect the clinic’s number in Kapso</strong><p>Use the clinic-owned account. Save its phone number ID above.</p></div></div><div class="setup-step"><span>2</span><div><strong>Register the clinic webhook</strong><p>${state.status.kapso_sandbox ? "Choose Kapso events and select Message received. Use the HTTPS address of the sandbox webhook receiver." : "Use a Meta-format webhook and the signing secret configured on the server."}</p></div></div><div class="setup-step"><span>3</span><div><strong>${state.status.kapso_sandbox ? "Test with the activated phone" : "Approve the reminder template and test"}</strong><p>${state.status.kapso_sandbox ? "Send BOOK from the activated test phone and check for a reply. The sandbox supports text messages." : "Test booking, cancellation, staff takeover and message delivery with a staff phone and fictional details."}</p></div></div><div class="status-line">${pill(state.status.kapso_configured ? "Credentials entered" : "Credentials missing", "warn")}${pill(databaseLabel, databaseTone)}${pill(state.status.ai_mode)}</div></section><section class="panel"><div class="panel-heading"><div><h3>Inbound AI Voice Receptionist (Vapi / Bolna / Plivo)</h3><p>Connect your voice AI provider to check live slots, log booking requests with a 5-minute soft hold, and meter monthly call minutes.</p></div>${pill(state.status.voice_tools_configured ? "VOICE_TOOL_KEY configured" : "Set VOICE_TOOL_KEY on server", state.status.voice_tools_configured ? "good" : "warn")}</div><p class="hint">Point your voice agent tool webhook to the Tool URL below with header <code>Authorization: Bearer &lt;VOICE_TOOL_KEY&gt;</code> and <code>clinic_id: ${c.id}</code>. Supported actions: <code>info</code>, <code>availability</code>, and <code>request</code>.</p><div class="copy-row"><code id="voice-tool-url">${esc(voiceUrl)}</code><button type="button" class="secondary" data-action="copy-voice-url">Copy Tool URL</button></div><p class="hint voice-webhook-hint">Point your provider’s <strong>end-of-call / call-completed webhook</strong> to the Metering URL below to log duration, billable minutes, outcomes, and transcripts automatically in the <strong>Voice AI</strong> tab:</p><div class="copy-row"><code id="voice-webhook-url">${esc(voiceWebhookUrl)}</code><button type="button" class="secondary" data-action="copy-voice-webhook">Copy Metering URL</button></div></section><section class="panel"><div class="panel-heading"><div><h3>Growth scheduling</h3><p>Manage doctor-specific availability, service durations, and specialty presets.</p></div></div><div id="growth-catalog-content"><p class="hint">Loading Growth plan details…</p></div></section>${canManageStaff ? `<section class="panel"><div class="panel-heading"><h3>Clinic staff access</h3><button class="secondary" data-action="new-user">+ Add staff account</button></div><div id="users-list"></div></section>` : ""}${showPasswordPanel ? `<section class="panel password-panel"><h3>Change your password</h3>${passwordFormHtml()}</section>` : ""}`;
  renderGrowthCatalog();
  if (canManageStaff)
    Promise.all([
      api("/api/users"),
      api(`/api/doctors?clinic_id=${c.id}`),
    ])
      .then(([users, doctors]) => {
        if (state.clinic?.id !== c.id || state.view !== "settings" || !$("#users-list")) return;
        state.doctors = doctors || [];
        const doctorNames = new Map(state.doctors.map((d) => [d.id, d.name]));
        $("#users-list").innerHTML = users
          .map((u) => {
            const linkedDoc =
              u.role === "doctor"
                ? u.doctor_id
                  ? doctorNames.get(u.doctor_id) || `Doctor #${u.doctor_id}`
                  : "All clinic doctors"
                : "";
            return `<div class="list-row"><div><strong>${esc(u.username)}</strong>${u.email ? ` <small>${esc(u.email)}</small>` : ""}<p>${esc(u.role)}${linkedDoc ? ` · ${esc(linkedDoc)}` : ""} · clinic ${u.clinic_id ?? "all"} · ${u.active ? "active" : "disabled"}</p></div>${u.id !== state.user.id && u.active ? `<button class="danger" data-action="disable-user" data-id="${u.id}">Disable</button>` : ""}</div>`;
          })
          .join("");
      })
      .catch((e) => toast(e.message, true));
}
function renderWaitlist() {
  const clinicId = state.clinic.id;
  $("#content").innerHTML = `<section class="panel"><div class="panel-heading"><div><h3>Cancellation waitlist</h3><p>Consenting patients can receive one expiring offer when a suitable appointment opens.</p></div><button class="secondary" id="waitlist-refresh">Refresh</button></div><div id="waitlist-rows">Loading waitlist…</div><p class="hint">Offers are sent only when the patient has consented and a WhatsApp reply window is open. Otherwise the clinic must use its approved template and follow-up process. A waitlist offer is not a booked appointment.</p></section>`;
  api(`/api/waitlist?clinic_id=${clinicId}`)
    .then((entries) => {
      const target = $("#waitlist-rows");
      if (!target || state.view !== "waitlist" || state.clinic?.id !== clinicId) return;
      if (!entries.length) {
        target.innerHTML = empty("No waitlist requests", "Patients can message WAITLIST and confirm consent to join.");
        return;
      }
      target.innerHTML = `<div class="table-wrap"><table><thead><tr><th>Patient</th><th>State</th><th>Offer</th><th>Joined</th><th></th></tr></thead><tbody>${entries.map((entry) => `<tr><td><strong>${esc(entry.name)}</strong><small>${esc(entry.contact)}</small></td><td>${pill(entry.status, entry.status === "waiting" ? "warn" : entry.status === "booked" ? "good" : "")}</td><td>${entry.offered_starts ? `${esc(stamp(entry.offered_starts))}<small>${esc(entry.doctor)} · ${esc(entry.service)} · expires ${esc(stamp(entry.expires))}</small>` : "—"}</td><td>${esc(stamp(entry.created))}</td><td>${["waiting", "offered"].includes(entry.status) ? `<button class="danger" data-action="cancel-waitlist" data-id="${entry.id}">Remove</button>` : ""}</td></tr>`).join("")}</tbody></table></div>`;
    })
    .catch((error) => toast(error.message, true));
}

function renderAdminMonitor() {
  $("#content").innerHTML = `<div id="admin-monitor-body"><p class="panel" role="status">Loading platform monitor…</p></div>`;
  refreshAdminMonitor().catch((e) => {
    if ($("#admin-monitor-body")) {
      $("#admin-monitor-body").innerHTML = `<div class="panel"><p role="alert">${esc(e.message)}</p><button type="button" class="secondary" data-action="refresh-admin">Try again</button></div>`;
    }
  });
}

async function refreshAdminMonitor() {
  if (state.user?.role !== "admin" || state.view !== "admin") return;
  const data = await api("/api/admin/overview");
  if (state.view !== "admin") return;
  const target = $("#admin-monitor-body");
  if (!target) return;

  const sys = data.system;
  const t = data.totals;
  const p = sys.persistence || {};
  const problemTotal = t.failed_jobs + t.uncertain_jobs;
  const actionNow = problemTotal + t.needs_attention;
  if ($("#admin-alert-count")) {
    $("#admin-alert-count").textContent = actionNow || "";
  }

  const healthPills = [
    pill(
      sys.database_healthy ? `DB: ${sys.database}` : `DB ERROR (${sys.database})`,
      sys.database_healthy ? "good" : "bad",
    ),
    pill(
      sys.worker_healthy ? "Worker online" : "Worker offline",
      sys.worker_healthy ? "good" : "bad",
    ),
    pill(
      sys.kapso_configured ? (sys.kapso_sandbox ? "Kapso sandbox" : "Kapso ready") : "Kapso unset",
      sys.kapso_configured ? "good" : "warn",
    ),
  ].join(" ");

  const topBar = `<section class="panel"><div class="panel-heading"><div><h3>Platform health</h3><div class="status-line">${healthPills}</div></div><div class="actions"><button type="button" class="secondary" data-action="refresh-admin">Refresh</button><button type="button" class="secondary" data-view="leads">Sales enquiries (${t.sales_leads_open})</button><button type="button" class="primary" data-action="new-clinic">+ Add clinic</button></div></div></section>`;

  const metricsHtml = `<div class="metrics">${[
    ["Needs action now", actionNow, problemTotal ? `${problemTotal} failed/uncertain sends · ${t.needs_attention} chats` : `${t.needs_attention} chats waiting for staff`],
    ["Live clinics", `${t.live_clinics} / ${t.clinics}`, `${t.paused_clinics} paused`],
    ["Active MRR", money(t.mrr_inr), "Active plans + voice (excl. GST)"],
    ["Bookings today", t.live_appointments_today, `${t.live_appointments_30d} in last 30d · ${t.open_enquiries} open enq`],
  ]
    .map(([l, v, s]) => `<div class="metric"><p>${esc(l)}</p><strong>${esc(v)}</strong><small>${esc(s)}</small></div>`)
    .join("")}</div>`;

  const clinicAlerts = data.clinics.filter(
    (c) => !c.enabled || !c.number_id || c.needs_attention > 0 || c.failed_jobs + c.uncertain_jobs > 0,
  );
  const actionSection =
    data.problem_jobs.length || clinicAlerts.length
      ? `<section class="panel"><div class="panel-heading"><div><h3>Needs attention (80/20 action queue)</h3><p>Only items blocking patient replies, bookings, or go-live.</p></div>${pill(`${data.problem_jobs.length + clinicAlerts.length} item(s)`, "warn")}</div>${
          data.problem_jobs.length
            ? `<div class="table-wrap"><table><thead><tr><th>Clinic</th><th>Issue</th><th>Error</th><th>Action</th></tr></thead><tbody>${data.problem_jobs
                .slice(0, 10)
                .map(
                  (j) =>
                    `<tr><td><strong>${esc(j.clinic_name)}</strong></td><td>${pill(`${j.kind} ${j.status}`, j.status === "uncertain" ? "warn" : "bad")}</td><td>${esc(j.error || "—")}</td><td class="actions"><button type="button" class="secondary" data-action="admin-open-clinic" data-id="${j.clinic_id}" data-target-view="delivery">Inspect</button><button type="button" class="quiet" data-action="admin-retry-job" data-id="${j.id}" data-status="${esc(j.status)}">Retry</button></td></tr>`,
                )
                .join("")}</tbody></table></div>`
            : ""
        }${
          clinicAlerts.length
            ? `<div class="table-wrap"><table><thead><tr><th>Clinic</th><th>Attention reason</th><th>Action</th></tr></thead><tbody>${clinicAlerts
                .map((c) => {
                  const reasons = [];
                  if (!c.number_id) reasons.push("No WhatsApp number");
                  if (!c.enabled) reasons.push("Automation paused");
                  if (c.needs_attention) reasons.push(`${c.needs_attention} chat(s) need reply`);
                  return `<tr><td><strong>${esc(c.name)}</strong></td><td>${esc(reasons.join(" · "))}</td><td class="actions"><button type="button" class="secondary" data-action="admin-open-clinic" data-id="${c.id}" data-target-view="${c.needs_attention ? "inbox" : "setup"}">${c.needs_attention ? "Open inbox" : "Finish setup"}</button></td></tr>`;
                })
                .join("")}</tbody></table></div>`
            : ""
        }</section>`
      : `<section class="panel"><div class="panel-heading"><div><h3>All clinics healthy</h3><p>Zero failed sends, zero stalled chats, and all clinics are live.</p></div>${pill("All clear", "good")}</div></section>`;

  const clinicsHtml = `<section class="panel"><div class="panel-heading"><div><h3>Clinics (${data.clinics.length})</h3><p>Status, templates, and live bookings per clinic.</p></div></div>${
    data.clinics.length
      ? `<div class="table-wrap"><table><thead><tr><th>Clinic &amp; Plan</th><th>WhatsApp</th><th>Bookings &amp; Enq</th><th>Actions</th></tr></thead><tbody>${data.clinics
          .map((c) => {
            const pilotInfo = c.pilot_end
              ? ` · ends ${new Date(c.pilot_end * 1000).toLocaleDateString("en-IN")}`
              : "";
            return `<tr><td><strong>${esc(c.name)}</strong><small>${esc(c.plan)} (${money(c.monthly_fee)}/mo${esc(pilotInfo)})</small></td><td>${c.enabled ? pill("Live", "good") : pill("Paused", "warn")}<small>${c.templates_approved_count}/4 templates · ${c.messages_this_month}/${c.monthly_limit} msgs</small></td><td><strong>${c.live_bookings_today}</strong> today · ${c.live_bookings_30d} (30d)<small>${c.attended_30d} attended · ${c.open_enquiries} open enq</small></td><td class="actions"><button type="button" class="secondary" data-action="admin-open-clinic" data-id="${c.id}" data-target-view="overview">Open</button><button type="button" class="quiet" data-action="admin-open-clinic" data-id="${c.id}" data-target-view="setup">Setup</button>${c.enabled ? `<button type="button" class="danger" data-action="admin-pause-clinic" data-id="${c.id}">Pause</button>` : ""}</td></tr>`;
          })
          .join("")}</tbody></table></div>`
      : empty("No clinics yet", "Click Add clinic above to onboard your first clinic.")
  }</section>`;

  const detailsHtml = `<section class="panel"><details><summary><strong>System internals &amp; recent audit log (${data.recent_audits.length})</strong></summary><p class="hint">Mode: ${esc(sys.mode)} · Retention: ${esc(sys.retention_days)}d · Active sessions: ${esc(sys.active_sessions)} · DB flushes: ${esc(p.flushes ?? 0)} · Full rewrites: ${esc(p.fullRewrites ?? 0)} · Last flush: ${esc(p.lastFlushMs ?? 0)} ms (${esc(p.lastRowsWritten ?? 0)} rows)</p>${
    data.recent_audits.length
      ? `<div class="table-wrap"><table><thead><tr><th>Time</th><th>Scope</th><th>Actor</th><th>Action</th><th>Target</th></tr></thead><tbody>${data.recent_audits
          .map(
            (a) =>
              `<tr><td>${esc(stamp(a.created))}</td><td><strong>${esc(a.clinic_name)}</strong></td><td>${esc(a.actor)}</td><td><code>${esc(a.action)}</code></td><td>${esc(a.target)}</td></tr>`,
          )
          .join("")}</tbody></table></div>`
      : empty("No audit events yet")
  }</details></section>`;

  target.innerHTML = `${topBar}${metricsHtml}${actionSection}${clinicsHtml}${detailsHtml}`;
}

function renderLeads() {
  $("#content").innerHTML = `<section class="panel"><div class="panel-heading"><div><h3>Website demo requests</h3><p>Keep sales follow-up in one place. Only administrator accounts can access these enquiries.</p></div></div><div id="leads-list">Loading enquiries…</div><p class="hint">Contact people only about their demo request. Delete records when no longer needed or when deletion is requested.</p></section>`;
  api("/api/leads")
    .then((leads) => {
      state.leads = leads;
      const target = $("#leads-list");
      if (!target || state.view !== "leads") return;
      if (!leads.length) {
        target.innerHTML = empty("No demo requests yet", "Requests submitted on the public Jyutrix site will appear here.");
        return;
      }
      target.innerHTML = `<div class="table-wrap"><table><thead><tr><th>Contact</th><th>Clinic</th><th>Request</th><th>Received</th><th>Stage</th><th></th></tr></thead><tbody>${leads.map((lead) => `<tr><td><strong>${esc(lead.name)}</strong><small><a href="tel:${esc(lead.phone)}">${esc(lead.phone)}</a>${lead.email ? `<br><a href="mailto:${esc(lead.email)}">${esc(lead.email)}</a>` : ""}</small></td><td>${esc(lead.clinic_name)}<small>${esc(lead.city)}</small></td><td>${esc(lead.note || "—")}</td><td>${esc(stamp(lead.created))}</td><td><select data-lead-id="${lead.id}" aria-label="Follow-up stage for ${esc(lead.name)}">${["new", "contacted", "qualified", "won", "closed"].map((stage) => `<option value="${stage}" ${stage === lead.status ? "selected" : ""}>${stage}</option>`).join("")}</select></td><td><button class="danger" data-action="delete-lead" data-id="${lead.id}">Delete</button></td></tr>`).join("")}</tbody></table></div>`;
    })
    .catch((error) => toast(error.message, true));
}

const ENQUIRY_STATUSES = ["new", "contacted", "interested", "booked", "lost"];
const SOURCE_LABELS = { whatsapp: "WhatsApp", website: "Website", phone: "Phone", walk_in: "Walk-in" };
const dayInput = (epoch) => {
  if (!epoch) return "";
  const d = new Date(epoch * 1000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
function enquiryQuery() {
  const f = state.enquiryFilters;
  const p = new URLSearchParams({ clinic_id: String(state.clinic.id) });
  if (f.status) p.set("status", f.status);
  if (f.source) p.set("source", f.source);
  if (f.owner === "me") p.set("assigned_to", state.user.username);
  else if (f.owner) p.set("assigned_to", f.owner);
  if (f.overdue) p.set("overdue", "true");
  if (f.q.trim()) p.set("q", f.q.trim());
  return p.toString();
}
function enquiryChips() {
  const c = state.enquiries.counts || {},
    f = state.enquiryFilters;
  const chip = (label, count, attrs, active, tone = "") =>
    `<button type="button" class="chip ${active ? "active" : ""} ${tone}" data-action="enquiry-chip" ${attrs} aria-pressed="${active}">${esc(label)} <b>${count ?? 0}</b></button>`;
  return [
    chip("All", Object.values(c).reduce((a, b) => a + b, 0), 'data-status=""', !f.status && !f.overdue),
    chip("Overdue", state.enquiries.overdue, 'data-overdue="1"', f.overdue, "bad"),
    ...ENQUIRY_STATUSES.map((s) => chip(s, c[s], `data-status="${s}"`, f.status === s && !f.overdue)),
  ].join("");
}
function enquiryRow(e) {
  const open = ["new", "contacted", "interested"].includes(e.status);
  const followup = open
    ? `<input type="date" data-enquiry-followup="${e.id}" value="${dayInput(e.next_followup)}" aria-label="Follow-up date for ${esc(e.name)}">${e.overdue ? pill("Overdue", "bad") : ""}`
    : "—";
  return `<tr><td><strong>${esc(e.name)}</strong><small>${esc(e.contact)}</small>${e.service_interest ? `<small>${esc(e.service_interest)}</small>` : ""}</td><td><select data-enquiry-status="${e.id}" aria-label="Status for ${esc(e.name)}" ${e.status === "booked" ? "disabled" : ""}>${ENQUIRY_STATUSES.map((s) => `<option value="${s}" ${s === e.status ? "selected" : ""} ${s === "booked" && e.status !== "booked" ? "disabled" : ""}>${s}</option>`).join("")}</select></td><td>${esc(SOURCE_LABELS[e.source] || e.source)}</td><td>${followup}</td><td>${esc(e.assigned_to || "—")}</td><td>${esc(stamp(e.last_activity))}</td><td><div class="actions"><button class="secondary" data-action="open-enquiry" data-id="${e.id}">Details</button>${e.thread_id ? `<button class="quiet" data-action="open-thread" data-id="${e.thread_id}">Chat</button>` : ""}</div></td></tr>`;
}
function paintEnquiries() {
  const rows = $("#enquiry-rows");
  if (!rows || state.view !== "enquiries") return;
  $("#enquiry-chips").innerHTML = enquiryChips();
  const items = state.enquiries.items;
  rows.innerHTML = items.map(enquiryRow).join("");
  $("#enquiry-empty").innerHTML = items.length
    ? ""
    : empty("No enquiries here", "New WhatsApp enquiries appear automatically. Add phone and walk-in enquiries with the button above.");
}
async function refreshEnquiries() {
  const clinicId = state.clinic.id;
  const data = await api(`/api/enquiries?${enquiryQuery()}`);
  if (state.clinic.id !== clinicId) return;
  state.enquiries = data;
  paintEnquiries();
}
function renderEnquiries() {
  const f = state.enquiryFilters;
  $("#content").innerHTML = `<section class="panel"><div class="panel-heading"><div><h3>Everyone who asked, in one list</h3><p>WhatsApp enquiries are added automatically. A status becomes <em>booked</em> only when an appointment exists. Follow-ups here are reminders for your team; nothing is sent to patients.</p></div><button class="primary" data-action="new-enquiry">+ Add enquiry</button></div><div class="chips" id="enquiry-chips">${enquiryChips()}</div><div class="toolbar"><input id="enquiry-search" type="search" placeholder="Search name or phone" aria-label="Search enquiries" value="${esc(f.q)}"><select id="enquiry-source" aria-label="Filter by source"><option value="">All sources</option>${Object.entries(SOURCE_LABELS).map(([k, v]) => `<option value="${k}" ${f.source === k ? "selected" : ""}>${v}</option>`).join("")}</select><select id="enquiry-owner" aria-label="Filter by owner"><option value="">Anyone</option><option value="me" ${f.owner === "me" ? "selected" : ""}>Assigned to me</option><option value="unassigned" ${f.owner === "unassigned" ? "selected" : ""}>Unassigned</option></select></div><div class="table-wrap"><table><thead><tr><th>Patient</th><th>Status</th><th>Source</th><th>Follow-up</th><th>Owner</th><th>Last activity</th><th></th></tr></thead><tbody id="enquiry-rows"></tbody></table></div><div id="enquiry-empty"></div></section>`;
  refreshEnquiries().catch((e) => toast(e.message, true));
}
function enquiryModal(e) {
  const mine = e.assigned_to === state.user.username;
  const canSelfAssign = state.user.clinic_id === e.clinic_id;
  const events = [...e.events]
    .reverse()
    .map(
      (ev) =>
        `<div class="list-row"><div><strong>${esc(ev.type === "note" ? "Note" : ev.type === "status" ? "Status" : ev.type === "assigned" ? "Assignment" : "Created")}</strong><p>${esc(ev.text)}</p></div><small>${esc(ev.actor)} · ${esc(stamp(ev.t))}</small></div>`,
    )
    .join("");
  modal(
    `${e.name} · ${e.contact}`,
    `<p class="hint">${esc(SOURCE_LABELS[e.source] || e.source)} · ${esc(e.status)}${e.appointment_id ? ` · appointment #${e.appointment_id}` : ""}${e.service_interest ? ` · ${esc(e.service_interest)}` : ""}</p>${canSelfAssign ? `<div class="actions"><button class="secondary" data-action="enquiry-assign" data-id="${e.id}" data-mine="${mine ? "" : "1"}">${mine ? "Unassign me" : "Assign to me"}</button></div>` : '<p class="hint">Enquiries can only be self-assigned by staff linked to this clinic.</p>'}<form id="enquiry-note-form" data-id="${e.id}"><label>Add a note<textarea name="text" rows="3" maxlength="1000" required></textarea></label><div class="form-actions"><button class="primary">Save note</button></div></form><h3>Timeline</h3>${events || empty("No activity yet")}`,
  );
}
function newEnquiryModal() {
  modal(
    "Add an enquiry",
    `<form id="enquiry-form"><div class="form-grid"><label>Name<input name="name" required maxlength="120"></label><label>Phone<input name="contact" placeholder="+919…" required></label><label>How did they reach you?<select name="source"><option value="phone">Phone</option><option value="walk_in">Walk-in</option><option value="website">Website</option></select></label><label>Interested in<input name="service_interest" maxlength="120" list="enquiry-services"><datalist id="enquiry-services">${(state.clinic.services || []).map((s) => `<option value="${esc(s)}">`).join("")}</datalist></label><label class="full">Note<textarea name="note" rows="3" maxlength="1000"></textarea></label></div><div class="form-actions"><button class="primary">Save enquiry</button></div><p class="hint">If this phone number already has an enquiry, the details are added to that record instead of creating a duplicate.</p></form>`,
  );
}

const SETUP_PHASES = [
  ["setup", "1. Set up", "Everything here must be done before automation can be switched on."],
  ["test", "2. Test", "The bot only answers while automation is on, so switch it on, then test before announcing the number to patients."],
  ["launch", "3. Agree and launch", "Only the clinic can confirm these. Tick each one once it is true; your name and the date are recorded."],
];
function paintSetupBadge() {
  const r = state.readiness;
  const left = r ? r.progress.total - r.progress.done : 0;
  $("#setup-count").textContent = r && !r.ready && left ? left : "";
  $("#setup-count").title = left ? `${left} step(s) left before this clinic is ready for patients` : "";
}
function setupItem(item, canSign) {
  const tick = `<span class="tick ${item.done ? "done" : ""}" aria-hidden="true">${item.done ? "✓" : "○"}</span>`;
  let action = "";
  if (item.kind === "manual")
    action = `<label class="check-label"><input type="checkbox" data-signoff="${esc(item.key)}" ${item.done ? "checked" : ""} ${canSign ? "" : "disabled"}> Confirmed</label>`;
  else if (!item.done && item.view)
    action = `<button class="secondary" data-view="${esc(item.view)}">Open</button>`;
  const signed = item.signed_by ? `<small>Confirmed by ${esc(item.signed_by)} · ${esc(stamp(item.signed_at))}</small>` : "";
  return `<div class="list-row setup-row"><div class="setup-main">${tick}<div><strong>${esc(item.title)}</strong>${item.required ? "" : ` ${pill("Recommended")}`}<p>${esc(item.detail)}</p>${signed}</div></div><div>${action}</div></div>`;
}
function paintSetup() {
  const r = state.readiness,
    target = $("#setup-body");
  if (!r || !target || state.view !== "setup") return;
  const canAct = state.user.role !== "receptionist";
  const left = r.progress.total - r.progress.done;
  const connected = r.items.find((i) => i.key === "number")?.done && r.items.find((i) => i.key === "inbound_seen")?.done;
  const enableButton = r.enabled
    ? (canAct ? '<button class="secondary" data-action="pause-automation">Pause automation</button>' : pill("Automation is on", "good"))
    : `<button class="primary" data-action="enable-automation" ${canAct && r.can_enable ? "" : "disabled"}>Turn on automation for testing</button>`;
  target.innerHTML = `<section class="panel"><div class="panel-heading"><div><h3>${r.ready ? "Ready for patients" : "Not ready for patients yet"}</h3><p>${r.progress.done} of ${r.progress.total} required steps done${left ? ` · ${left} to go` : ""}</p></div>${enableButton}</div><progress max="${r.progress.total}" value="${r.progress.done}" aria-label="Setup progress"></progress>${!r.enabled && !r.can_enable ? `<p class="hint">Finish the set-up steps below to switch automation on.${canAct ? "" : " An owner or administrator switches it on."}</p>` : ""}${r.ready ? `<p class="hint">Every required step is done. Keep the live acceptance checklist (docs/LIVE_ACCEPTANCE.md) for your records. This checklist is a guide, not a certification.</p>` : ""}</section><section class="panel"><details ${connected ? "" : "open"}><summary><strong>Connect the clinic's WhatsApp number</strong></summary><ol class="steps"><li>In Kapso, connect the clinic-owned number and copy its WhatsApp phone number ID.</li><li>An administrator saves that ID in Clinic settings. Leave automation paused for now.</li><li>${state.status.kapso_sandbox ? "Register a <strong>Kapso event</strong> webhook using the public HTTPS address of your sandbox receiver and this path:" : "Register a <strong>Meta-format</strong> webhook to this address:"}<div class="copy-row"><code id="webhook-url">${esc(state.status.kapso_sandbox ? new URL(r.webhook_url).pathname : r.webhook_url)}</code><button class="secondary" data-action="copy-webhook">Copy</button></div></li><li>Send a message from a staff phone to the number. When it shows in Conversations, the connection works.</li></ol><p class="hint">The provider keys live on the server, never in the browser. Details: docs/KAPSO.md.</p></details></section>${SETUP_PHASES.map(([phase, title, hint]) => `<section class="panel"><div class="panel-heading"><div><h3>${esc(title)}</h3><p>${esc(hint)}</p></div></div>${r.items.filter((i) => i.phase === phase).map((i) => setupItem(i, canAct)).join("")}</section>`).join("")}`;
}
function renderSetup() {
  const clinicId = state.clinic.id;
  $("#content").innerHTML = `<div id="setup-body">Loading…</div>`;
  api(`/api/clinics/${clinicId}/readiness`)
    .then((data) => {
      if (state.clinic?.id !== clinicId || state.view !== "setup" || !$("#setup-body")) return;
      state.readiness = data;
      paintSetupBadge();
      paintSetup();
    })
    .catch((e) => toast(e.message, true));
}

const FOLLOWUP_OUTCOMES = [
  ["reached", "Spoke to them"],
  ["interested", "Spoke to them — interested"],
  ["no_answer", "No answer"],
  ["snooze", "Not now — remind me later"],
  ["lost", "Not going ahead"],
];
const REMIND_OPTIONS = [
  ["", "Automatic"],
  ["1", "Tomorrow"],
  ["2", "In 2 days"],
  ["3", "In 3 days"],
  ["7", "In a week"],
  ["14", "In 2 weeks"],
  ["30", "In a month"],
];
function followupRow(e) {
  return `<tr><td><strong>${esc(e.name)}</strong><small>${esc(e.contact)}</small>${e.service_interest ? `<small>${esc(e.service_interest)}</small>` : ""}</td><td>${e.next_followup ? esc(stamp(e.next_followup)) : "No date set"}${e.no_answers ? `<small>${e.no_answers} unanswered call${e.no_answers > 1 ? "s" : ""}</small>` : ""}</td><td>${esc(e.status)}<small>${esc(SOURCE_LABELS[e.source] || e.source)}${e.assigned_to ? ` · ${esc(e.assigned_to)}` : ""}</small></td><td><div class="actions"><button class="primary" data-action="log-followup" data-id="${e.id}">Log follow-up</button>${e.thread_id ? `<button class="quiet" data-action="open-thread" data-id="${e.thread_id}">Chat</button>` : ""}<button class="quiet" data-action="open-enquiry-from-queue" data-id="${e.id}">Details</button></div></td></tr>`;
}
function followupSection(title, hint, rows, tone = "") {
  return `<section class="panel"><div class="panel-heading"><div><h3>${esc(title)} ${rows.length ? pill(String(rows.length), tone) : ""}</h3><p>${esc(hint)}</p></div></div>${rows.length ? `<div class="table-wrap"><table><thead><tr><th>Patient</th><th>Due</th><th>Status</th><th></th></tr></thead><tbody>${rows.map(followupRow).join("")}</tbody></table></div>` : empty("Nothing here")}</section>`;
}
function paintFollowups() {
  const q = state.followups,
    target = $("#followup-sections");
  if (!q || !target || state.view !== "followups") return;
  const all = [...q.overdue, ...q.today, ...q.unscheduled];
  target.innerHTML =
    followupSection("Overdue", "Call these first. Oldest are at the top.", q.overdue, "bad") +
    followupSection("Due today", "Still to come before the clinic closes.", q.today, "warn") +
    followupSection("No follow-up date", "Open enquiries that nobody has scheduled. Log a follow-up to set one, or mark them as not going ahead.", q.unscheduled) +
    `<p class="hint">${q.counts.upcoming} more follow-up(s) are scheduled for later. Booked and lost enquiries leave this list automatically, and so does anyone who replies STOP on WhatsApp.${all.length ? "" : " Nothing needs a call right now."}</p>`;
  state.followupItems = all;
}
function renderFollowups() {
  const canEdit = state.user.role !== "receptionist";
  const q = state.followups,
    hours = q?.followup_hours ?? 4;
  const options = [...new Set([1, 2, 4, 8, 24, 48, 72, hours])].sort((a, b) => a - b);
  const clinicId = state.clinic.id;
  $("#content").innerHTML = `<section class="panel"><div class="panel-heading"><div><h3>People to call back</h3><p>Reminders for your team only. Nothing is sent to patients from this screen.</p></div>${canEdit ? `<label class="inline-field">First reminder after<select id="followup-hours" aria-label="Hours before the first follow-up reminder">${options.map((h) => `<option value="${h}" ${h === hours ? "selected" : ""}>${h} hour${h > 1 ? "s" : ""}</option>`).join("")}</select></label>` : ""}</div><p class="hint">New enquiries are due this many hours after they arrive, moved to the next time the clinic is open (reception hours, closed days and leave).</p></section><div id="followup-sections">Loading…</div>`;
  api(`/api/followups?clinic_id=${clinicId}`)
    .then((data) => {
      if (state.clinic?.id !== clinicId || state.view !== "followups") return;
      state.followups = data;
      paintFollowups();
    })
    .catch((e) => toast(e.message, true));
}
function followupModal(e) {
  modal(
    `Follow up with ${e.name}`,
    `<form id="followup-form" data-id="${e.id}"><p class="hint">${esc(e.contact)}${e.service_interest ? ` · ${esc(e.service_interest)}` : ""}${e.no_answers ? ` · ${e.no_answers} unanswered call(s) so far` : ""}</p><div class="form-grid"><label>What happened?<select name="outcome" id="followup-outcome">${FOLLOWUP_OUTCOMES.map(([k, v]) => `<option value="${k}">${v}</option>`).join("")}</select></label><label>Remind me again<select name="next_in_days" id="followup-next">${REMIND_OPTIONS.map(([k, v]) => `<option value="${k}">${v}</option>`).join("")}</select></label><label class="full">Note<textarea name="note" rows="3" maxlength="1000"></textarea></label></div><div class="form-actions"><button class="primary">Save</button></div><p class="hint" id="followup-help"></p></form>`,
  );
  updateFollowupHelp();
}
function updateFollowupHelp() {
  const out = $("#followup-outcome")?.value;
  const help = {
    reached: "Leave the reminder on Automatic to finish with no further reminder, or pick a day to call again.",
    interested: "Marks them as interested. Pick a day to call again, or leave Automatic for no further reminder.",
    no_answer: `Automatic tries again after ${state.followups?.followup_hours ?? 4} hour(s) of clinic time.`,
    snooze: "Choose when to be reminded; Automatic is not available for this option.",
    lost: "Closes the enquiry. If they message again it reopens.",
  }[out];
  if ($("#followup-help")) $("#followup-help").textContent = help || "";
}

const PERIOD_OPTIONS = [
  ["today", "Today"],
  ["7d", "Last 7 days"],
  ["30d", "Last 30 days"],
  ["month", "This month"],
  ["all", "All time"],
  ["custom", "Custom range"],
];
const rate = (v) => (v === null || v === undefined ? "—" : `${v}%`);
function reportQuery() {
  const r = state.reportPeriod;
  const p = new URLSearchParams({ clinic_id: String(state.clinic.id), period: r.period });
  if (r.period === "custom") {
    p.set("start", r.start);
    p.set("end", r.end);
  }
  return p.toString();
}
function reportTable(headers, rows) {
  if (!rows.length) return empty("Nothing recorded in this period");
  return `<div class="table-wrap"><table><thead><tr>${headers.map((h) => `<th>${esc(h)}</th>`).join("")}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c, i) => (i === 0 ? `<td><strong>${esc(c)}</strong></td>` : `<td>${esc(c)}</td>`)).join("")}</tr>`).join("")}</tbody></table></div>`;
}
function paintReport() {
  const d = state.performance,
    target = $("#report-body");
  if (!d || !target || state.view !== "reports") return;
  const e = d.enquiries,
    a = d.attendance,
    b = d.bookings,
    m = d.messaging;
  const cards = [
    ["Enquiries", e.total, `${e.open} still open · ${e.lost} lost`],
    ["Enquiry → booking", rate(e.conversion_rate), `${e.booked} of ${e.total} have a booking`],
    ["Bookings made", b.made, `${b.whatsapp} WhatsApp · ${b.staff} by staff`],
    ["Attendance", rate(a.attendance_rate), `${a.attended} attended · ${a.no_shows} no-shows`],
    ["No-show rate", rate(a.no_show_rate), a.unrecorded ? `${a.unrecorded} past visit(s) not yet marked` : "Recorded outcomes only"],
    ["Messaging problems", m.failed + m.uncertain, `${m.failed} failed · ${m.uncertain} uncertain · ${m.needs_attention} chats need attention`],
  ];
  const sourceName = (s) => SOURCE_LABELS[s] || s;
  const money0 = (v) => (v ? money(v) : "—");
  const cmp = d.comparison;
  const canEdit = state.user.role !== "receptionist";
  const bl = d.baseline || {};
  const labels = { enquiries_per_week: "Enquiries per week", bookings_per_week: "Bookings per week", no_show_percent: "No-show rate (%)" };
  const baselinePanel = `<section class="panel"><div class="panel-heading"><div><h3>Before and during the pilot</h3><p>Enter the clinic’s typical weekly numbers from before Jyutrix, then compare any range of 7 days or more.</p></div></div>${
    cmp && Object.keys(cmp).length
      ? reportTable(["Measure", "Before", "Now", "Change"], Object.entries(cmp).map(([k, v]) => [labels[k], v.baseline, v.current, `${v.change > 0 ? "+" : ""}${v.change}`]))
      : `<p class="hint">${d.baseline ? "Choose a range of at least 7 days to see the comparison." : "No baseline saved yet."}</p>`
  }${canEdit ? `<form id="baseline-form"><div class="form-grid"><label>Enquiries per week before<input name="enquiries_per_week" type="number" min="0" max="100000" value="${esc(bl.enquiries_per_week ?? "")}"></label><label>Bookings per week before<input name="bookings_per_week" type="number" min="0" max="100000" value="${esc(bl.bookings_per_week ?? "")}"></label><label>No-show rate before (%)<input name="no_show_percent" type="number" min="0" max="100" value="${esc(bl.no_show_percent ?? "")}"></label></div><div class="form-actions"><button class="secondary">Save baseline</button></div></form>` : ""}</section>`;
  target.innerHTML = `<div class="metrics report-metrics">${cards.map(([l, v, s]) => `<div class="metric"><p>${esc(l)}</p><strong>${esc(v)}</strong><small>${esc(s)}</small></div>`).join("")}</div><div class="two-col"><section class="panel"><div class="panel-heading"><div><h3>Where enquiries come from</h3><p>${esc(d.period.label)} · ${e.overdue_followups} follow-up(s) overdue now</p></div></div>${reportTable(["Source", "Enquiries", "Booked", "Conversion"], e.by_source.map((s) => [sourceName(s.source), s.enquiries, s.booked, rate(s.conversion_rate)]))}${b.direct_without_enquiry ? `<p class="hint">${b.direct_without_enquiry} booking(s) were made by staff for people with no earlier enquiry. They are counted as bookings, not as converted enquiries.</p>` : ""}</section>${baselinePanel}</div><section class="panel"><div class="panel-heading"><div><h3>By doctor</h3><p>Visits scheduled in the period</p></div></div>${reportTable(["Doctor", "Booked", "Attended", "No-shows", "Cancelled", "Payments recorded"], d.by_doctor.map((r) => [r.name, r.booked, r.attended, r.no_shows, r.cancelled, money0(r.recorded_payments)]))}</section><section class="panel"><div class="panel-heading"><div><h3>By service</h3><p>Visits scheduled in the period</p></div></div>${reportTable(["Service", "Booked", "Attended", "No-shows", "Cancelled", "Payments recorded"], d.by_service.map((r) => [r.name, r.booked, r.attended, r.no_shows, r.cancelled, money0(r.recorded_payments)]))}</section>${d.series ? `<section class="panel"><details><summary><strong>Day by day</strong></summary>${reportTable(["Date", "Enquiries", "Bookings made"], [...d.series].reverse().map((r) => [r.date, r.enquiries, r.bookings]))}</details></section>` : ""}<p class="hint">${esc(d.definition)}</p>`;
}
async function refreshReport() {
  const clinicId = state.clinic.id,
    r = state.reportPeriod;
  if (r.period === "custom" && (!r.start || !r.end)) return;
  const data = await api(`/api/reports/performance?${reportQuery()}`);
  if (state.clinic.id !== clinicId) return;
  state.performance = data;
  paintReport();
}
function renderReviews() {
  const clinicId = state.clinic.id;
  $("#content").innerHTML = `<section class="panel"><div class="panel-heading"><div><h3>Post-visit reviews &amp; private recovery</h3><p>Eligible patients receive a private feedback request and the same optional public review link. Low feedback ratings alert reception for follow-up.</p></div><button class="secondary" data-view="settings">Configure review link</button></div><div id="reviews-body"><p class="hint">Loading patient reviews…</p></div></section>`;
  api(`/api/reviews?clinic_id=${clinicId}`)
    .then((data) => {
      const target = $("#reviews-body");
      if (!target || state.view !== "reviews" || state.clinic?.id !== clinicId) return;
      state.reviews = data;
      const s = data.summary;
      const stars = (n) => (n ? `<span class="star-rating">${"★".repeat(n)}${"☆".repeat(5 - n)}</span> ${n}/5` : "Awaiting reply");
      const statusPill = (st) =>
        st === "happy_link_sent"
          ? pill("Google link sent", "good")
          : st === "responded"
            ? pill("Feedback received", "good")
          : st === "escalated"
            ? pill("Private escalation", "bad")
            : pill("Waiting for rating", "warn");
      const cards = [
        ["Feedback checks sent", s.total, `${s.pending} awaiting reply`],
        ["Average rating", s.average_rating !== null ? `★ ${s.average_rating}` : "—", `${s.responses} patient rating(s)`],
        ["Private escalations", s.escalated, "Low ratings for staff follow-up"],
      ];
      target.innerHTML = `<div class="status-line review-status">${pill(data.review_requests_enabled ? "Auto post-visit check ON" : "Auto post-visit check OFF", data.review_requests_enabled ? "good" : "warn")}${pill(data.google_review_url ? "Google Review link configured" : "Add Google Review link in Settings", data.google_review_url ? "good" : "warn")}</div><div class="metrics">${cards.map(([l, v, sub]) => `<div class="metric"><p>${esc(l)}</p><strong>${esc(v)}</strong><small>${esc(sub)}</small></div>`).join("")}</div>${
        data.items.length
          ? `<div class="table-wrap"><table><thead><tr><th>Patient</th><th>Rating</th><th>Outcome</th><th>Feedback note</th><th>Requested</th><th></th></tr></thead><tbody>${data.items.map((r) => `<tr><td><strong>${esc(r.patient_name)}</strong><small>${esc(r.contact)} · Appt #${r.appointment_id}</small></td><td>${stars(r.rating)}</td><td>${statusPill(r.status)}</td><td>${esc(r.feedback_note || "—")}</td><td>${esc(stamp(r.created))}</td><td>${r.thread_id ? `<button class="secondary" data-action="open-thread" data-id="${r.thread_id}">Open chat</button>` : ""}</td></tr>`).join("")}</tbody></table></div>`
          : empty("No review checks sent yet", "Mark any appointment as Completed on the Appointments tab to send an automatic 1–5 feedback check.")
      }`;
    })
    .catch((e) => toast(e.message, true));
}

function paintCopilotResult() {
  const target = $("#copilot-result");
  if (!target) return;
  const res = state.copilotResult;
  if (!res) {
    target.innerHTML = "";
    return;
  }
  target.innerHTML = `<div class="copilot-answer"><p>${esc(res.answer)}</p><div class="copilot-meta">${pill(res.intent.replaceAll("_", " "), "good")}<span>${esc(res.period)}</span><span>Read-only verified clinic totals</span></div></div>`;
}

function formatDur(sec) {
  const s = Math.max(0, Math.round(sec || 0));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}m ${String(rem).padStart(2, "0")}s`;
}

function paintVoice() {
  const target = $("#voice-body");
  if (!target || state.view !== "voice" || !state.voice) return;
  const { usage: u, packs, calls } = state.voice;
  const canEdit = state.user.role !== "receptionist";
  const isDemo = state.user.mode !== "production";
  const meterClass = u.alert_level === "exceeded" ? "bad" : u.alert_level === "warning" ? "warn" : "";
  const meterWidth = Math.min(100, Math.max(0, u.usage_percent || 0));
  const alertHtml =
    u.alert_level === "exceeded" || u.alert_level === "warning"
      ? `<div class="voice-alert ${meterClass}">${esc(u.alert_message)}</div>`
      : "";
  const outcomePill = (o) => {
    const label = String(o || "").replaceAll("_", " ");
    if (o === "booking_requested" || o === "reminder_confirmed") return pill(label, "good");
    if (o === "transferred") return pill(label, "warn");
    if (o === "missed" || o === "voicemail") return pill(label, "bad");
    return pill(label);
  };
  const marginText =
    state.user.role === "admin"
      ? `Est. cost ${money(u.estimated_provider_cost_inr)} · Contrib. ${money(u.estimated_contribution_inr)}`
      : `${money(u.pack_monthly_fee)}/mo · Extra ₹${u.extra_rate_inr}/min`;

  const cards = `
    <div class="metrics">
      <div class="metric">
        <p>Minutes used (${esc(u.month)})</p>
        <strong>${u.minutes_used} <small>/ ${u.minutes_included} min</small></strong>
        <div class="voice-meter ${meterClass}"><i></i></div>
        <small>${u.usage_percent}% of monthly pack · alert at ${u.alert_threshold_pct}%</small>
      </div>
      <div class="metric">
        <p>Voice calls this month</p>
        <strong>${u.total_calls}</strong>
        <small>${u.inbound_calls} inbound · ${u.outbound_calls} outbound · ${u.booking_requests} booking req</small>
      </div>
      <div class="metric">
        <p>${u.overage_minutes > 0 ? "Overage minutes" : "Minutes remaining"}</p>
        <strong>${u.overage_minutes > 0 ? `+${u.overage_minutes} min` : `${u.minutes_remaining} min`}</strong>
        <small>${u.overage_minutes > 0 ? `Extra charge: ${money(u.overage_charge_inr)} (₹${u.extra_rate_inr}/min)` : `Avg call: ${formatDur(u.avg_duration_seconds)}`}</small>
      </div>
      <div class="metric">
        <p>Active voice pack</p>
        <strong class="voice-pack-price">${esc(u.pack_label.split("—")[0].trim())}</strong>
        <small>${esc(marginText)}</small>
      </div>
    </div>
  `;

  const packPanel = canEdit
    ? `<section class="panel"><div class="panel-heading"><div><h3>Prepaid minute pack &amp; usage alerts</h3><p>Meter every connected AI call against prepaid monthly minutes so voice telephony costs never run unmonitored.</p></div><button type="button" class="secondary" data-view="settings">Voice webhook setup</button></div><form id="voice-pack-form"><div class="form-grid"><label>Monthly voice minute pack<select name="voice_pack">${packs.map((p) => `<option value="${esc(p.id)}" ${p.id === u.pack_id ? "selected" : ""}>${esc(p.label)}${p.monthly_fee ? ` · ${money(p.monthly_fee)}/mo` : ""}</option>`).join("")}</select></label><label>Warning alert threshold (%)<input name="voice_alert_threshold_pct" type="number" min="50" max="99" value="${u.alert_threshold_pct}" required></label></div><div class="form-actions"><button class="primary">Save voice pack</button><p class="hint">Extra minutes beyond pack allowance are tracked at ₹${u.extra_rate_inr}/min.</p></div></form></section>`
    : "";

  const logPanel = `<section class="panel"><div class="panel-heading"><div><h3>AI voice call log &amp; transcripts</h3><p>Inbound &amp; outbound AI calls recorded via <code>POST /api/voice/webhook</code> (Vapi, Bolna, Plivo, Retell).</p></div><div class="actions">${isDemo && canEdit ? `<button type="button" class="primary" data-action="simulate-voice-call">+ Simulate AI voice call</button>` : ""}<button type="button" class="secondary" data-action="refresh-voice">Refresh</button></div></div>${
    calls.length
      ? `<div class="table-wrap"><table><thead><tr><th>Caller</th><th>Channel</th><th>Duration / Billable</th><th>Outcome</th><th>Summary</th><th>Time</th><th></th></tr></thead><tbody>${calls
          .map(
            (c) =>
              `<tr><td><strong>${esc(c.caller_name)}</strong><small>${esc(c.contact || "No caller ID")}</small></td><td>${pill(c.direction, c.direction === "inbound" ? "good" : "")} <small>${esc(c.provider)}</small></td><td><strong>${c.billable_minutes} min</strong><small>${formatDur(c.duration_seconds)}</small></td><td>${outcomePill(c.outcome)}</td><td>${esc(c.summary || "—")}</td><td>${esc(stamp(c.created))}</td><td><div class="actions">${c.transcript ? `<button type="button" class="secondary" data-action="view-transcript" data-id="${c.id}">Transcript</button>` : ""}${c.thread_id ? `<button type="button" class="quiet" data-action="open-thread" data-id="${c.thread_id}">Chat</button>` : ""}</div></td></tr>`,
          )
          .join("")}</tbody></table></div>`
      : empty(
          "No voice calls logged yet",
          "Connect your Vapi/Bolna end-of-call webhook in Clinic Settings or simulate a call in demo mode.",
        )
  }</section>`;

  target.innerHTML = `${alertHtml}${cards}${packPanel}${logPanel}`;
  const meter = target.querySelector(".voice-meter > i");
  if (meter) meter.style.width = `${meterWidth}%`;
}

function renderVoice() {
  const clinicId = state.clinic.id;
  $("#content").innerHTML = `<div id="voice-body"><p class="hint">Loading voice usage and call logs…</p></div>`;
  api(`/api/voice/calls?clinic_id=${clinicId}`)
    .then((data) => {
      if (state.clinic?.id !== clinicId || state.view !== "voice" || !$("#voice-body")) return;
      state.voice = data;
      paintVoice();
    })
    .catch((e) => toast(e.message, true));
}

async function refreshQueue() {
  if (!state.clinic || state.view !== "queue") return;
  const clinicId = state.clinic.id;
  const date = state.queueDate || clinicTodayStr();
  const data = await api(`/api/queue?clinic_id=${clinicId}&date=${encodeURIComponent(date)}`);
  if (state.view !== "queue" || state.clinic?.id !== clinicId || date !== (state.queueDate || clinicTodayStr())) return;
  if ($("#queue-body .queue-grid") && JSON.stringify(state.queue) === JSON.stringify(data)) return;
  state.queue = data;
  paintQueue();
}

const queueModes = {
  slots: ["Fixed times", "Staff can issue tokens here. WhatsApp booking uses timed appointments."],
  tokens: ["Tokens only", "Patients can text TOKEN on WhatsApp to join the queue."],
  hybrid: ["Hybrid", "Patients can book a time or text TOKEN on WhatsApp to join the queue."],
  enquiries: ["Enquiries", "Your team follows up on requests from the inbox."],
};

function renderQueueToken(token) {
  const { id, token_number: number, patient_name: name, source, contact, status } = token;
  const statuses = { waiting: "Waiting", serving: "Serving", completed: "Completed", skipped: "Skipped", cancelled: "Cancelled" };
  const sources = { walk_in: "Walk-in", phone: "Phone", whatsapp: "WhatsApp", demo: "Demo" };
  const action = (label, nextStatus, style) =>
    `<button type="button" class="${style}" data-action="token-status" data-id="${esc(id)}" data-status="${nextStatus}" aria-label="${label} token ${esc(number)}">${label}</button>`;
  let actions = "";
  if (status === "waiting") actions = action("Call", "serving", "secondary") + action("Skip", "skipped", "quiet");
  if (status === "serving") actions = action("Done", "completed", "secondary");
  if (actions) actions += action("Cancel", "cancelled", "danger");

  return `<li class="queue-token" data-queue-status="${esc(status)}">
    <span class="queue-token-number" aria-label="Token ${esc(number)}">#${esc(number)}</span>
    <div class="queue-token-patient">
      <strong>${esc(name)}</strong>
      <small>${esc(sources[source] || source)}${contact ? ` · ${esc(contact)}` : ""}</small>
    </div>
    <span class="queue-token-status">${esc(statuses[status] || status)}</span>
    ${actions ? `<div class="queue-token-actions">${actions}</div>` : ""}
  </li>`;
}

function renderQueueSession(session) {
  const next = session.tokens.find((token) => token.status === "waiting");
  const serving = session.now_serving !== null;
  const advanceLabel = serving ? (next ? "Finish & call next" : "Finish visit") : "Call next";
  const headingId = `queue-session-${esc(session.id)}`;
  const stats = [
    ["Waiting", session.waiting_count],
    ["Est. wait", `${session.estimated_wait_minutes} min`],
    ["Spots left", `${session.remaining_capacity} / ${session.max_tokens}`],
  ];

  return `<section class="queue-card" aria-labelledby="${headingId}">
    <div class="queue-card-header">
      <h2 id="${headingId}">${esc(session.label)}</h2>
      <p>${esc(session.start)}–${esc(session.end)} <span aria-hidden="true">·</span> ${esc(session.avg_minutes)} min per patient</p>
    </div>
    <div class="queue-service">
      <div class="queue-service-slot">
        <span class="queue-service-label">Now serving</span>
        <strong class="queue-service-value${serving ? "" : " is-idle"}">${serving ? `#${esc(session.now_serving)}` : "Idle"}</strong>
        ${session.now_serving_patient ? `<span class="queue-service-patient">${esc(session.now_serving_patient)}</span>` : ""}
      </div>
      <div class="queue-service-slot queue-service-next">
        <span class="queue-service-label">Up next</span>
        <strong class="queue-service-value${next ? "" : " is-idle"}">${next ? `#${esc(next.token_number)}` : "No one waiting"}</strong>
        ${next ? `<span class="queue-service-patient">${esc(next.patient_name)}</span>` : ""}
      </div>
    </div>
    <dl class="queue-stats">
      ${stats.map(([label, value]) => `<div><dt>${label}</dt><dd>${esc(value)}</dd></div>`).join("")}
    </dl>
    <div class="queue-card-actions">
      <button type="button" class="${serving || next ? "secondary" : "primary"}" data-action="issue-token" data-session="${esc(session.id)}" ${session.remaining_capacity === 0 ? "disabled" : ""}>+ Issue token</button>
      <button type="button" class="${serving || next ? "primary" : "secondary"}" data-action="queue-next" data-session="${esc(session.id)}" ${serving || next ? "" : "disabled"}>${esc(advanceLabel)}</button>
    </div>
    <div class="queue-list">
      <div class="queue-list-heading"><h3>Tokens</h3><span>${session.remaining_capacity ? `Next to issue #${esc(session.next_token)}` : "Session full"}</span></div>
      ${session.tokens.length
        ? `<ul aria-label="${esc(session.label)} tokens">${session.tokens.map(renderQueueToken).join("")}</ul>`
        : '<p class="queue-empty">No tokens issued yet</p>'}
    </div>
  </section>`;
}

function paintQueue() {
  const target = $("#queue-body");
  if (!target || !state.queue) return;
  const q = state.queue;
  const mode = queueModes[q.booking_mode] || queueModes.slots;
  const dateFocused = document.activeElement?.id === "queue-date";
  target.innerHTML = `<div class="queue-toolbar">
    <div class="queue-mode-control">
      <span id="queue-mode-label">Booking mode</span>
      <div class="queue-modes" role="group" aria-labelledby="queue-mode-label">
        ${Object.entries(queueModes).map(([value, [label]]) =>
          `<button type="button" data-action="set-booking-mode" data-mode="${value}" aria-pressed="${q.booking_mode === value}" ${!["admin", "owner"].includes(state.user.role) ? "disabled" : ""}>${label}</button>`
        ).join("")}
      </div>
      <p>${mode[1]}</p>
    </div>
    <div class="queue-date-control">
      <label for="queue-date">Queue date</label>
      <div>
        <input id="queue-date" type="date" value="${esc(q.date)}">
        ${q.date !== clinicTodayStr() ? '<button type="button" class="secondary" data-action="queue-today">Today</button>' : ""}
      </div>
    </div>
  </div>
  <div class="queue-grid">${q.sessions.map(renderQueueSession).join("")}</div>`;
  if (dateFocused) $("#queue-date").focus({ preventScroll: true });
}

function renderQueue() {
  $("#content").innerHTML = '<div id="queue-body"><p class="panel" role="status">Loading token queue…</p></div>';
  const target = $("#queue-body");
  refreshQueue().catch((e) => {
    if (target.isConnected) {
      target.innerHTML = `<div class="panel"><p role="alert">${esc(e.message)}</p><button type="button" class="secondary" data-action="refresh-queue">Try again</button></div>`;
    }
  });
}

async function refreshRecalls() {
  if (!state.clinic || state.view !== "recalls") return;
  const clinicId = state.clinic.id;
  const params = new URLSearchParams({ clinic_id: String(clinicId), kind: state.recallKind });
  if (state.recallDays !== "" && state.recallDays !== null) params.set("days", String(state.recallDays));
  const [candData, campaigns] = await Promise.all([
    api(`/api/recalls/candidates?${params}`),
    api(`/api/recalls/campaigns?clinic_id=${clinicId}`),
  ]);
  if (state.view !== "recalls" || state.clinic?.id !== clinicId) return;
  state.recalls = candData;
  state.recallCampaigns = campaigns;
  paintRecalls();
}

function paintRecalls() {
  const target = $("#recalls-body");
  if (!target || !state.recalls) return;
  const r = state.recalls;
  const canLaunch = state.user.role !== "receptionist";
  const c = r.counts;
  const metricsHtml = `<div class="metrics">${[
    ["Matching past patients", c.total, "No upcoming visit booked"],
    ["Eligible to nudge", c.eligible, "Consented & not opted out"],
    ["Auto-skipped (opt-out)", c.opted_out, "STOP strictly honored"],
    ["Campaigns launched", state.recallCampaigns.length, "Tracked recall runs"],
  ]
    .map(([l, v, s]) => `<div class="metric"><p>${l}</p><strong>${esc(v)}</strong><small>${s}</small></div>`)
    .join("")}</div>`;

  const draft = state.recallDraft?.kind === r.kind ? state.recallDraft : null;
  const builderHtml = `<section class="panel"><div class="panel-heading"><div><h3>Patient reactivation &amp; recall campaign</h3><p>Auto-nudge past patients due for a 6-month cleaning/checkup or who missed/cancelled a slot using approved WhatsApp templates. Opted-out contacts are automatically excluded.</p></div>${pill("Opt-out protected", "good")}</div><form id="recall-campaign-form"><div class="form-grid"><label>Campaign type<select id="recall-kind" name="kind">${r.templates.map((t) => `<option value="${esc(t.id)}" ${t.id === r.kind ? "selected" : ""}>${esc(t.label)}</option>`).join("")}</select></label><label>Visit age threshold (days)<input id="recall-days" name="days" type="number" min="0" max="3650" value="${esc(state.recallDays !== "" ? state.recallDays : r.template.default_days)}"><p class="hint">Use <code>180</code> for 6-month dental recalls, or <code>0</code> to preview recently completed visits in demo mode.</p></label><label>Approved WhatsApp template name<input name="template_name" value="${esc(draft?.template_name ?? r.template.template_name)}" required maxlength="120"></label><label>Campaign label<input name="name" value="${esc(draft?.name ?? r.template.label)}" required maxlength="140"></label><label class="full">Template message preview (use <code>{Patient}</code> for patient name)<textarea name="custom_message">${esc(draft?.custom_message ?? r.template.preview)}</textarea></label></div><div class="form-actions">${canLaunch ? `<button class="primary" ${c.eligible === 0 ? "disabled" : ""}>Send recall nudge to ${c.eligible} eligible patient(s) →</button>` : `<p class="hint">Ask the clinic owner to launch recall campaigns.</p>`}<button type="button" class="secondary" data-action="refresh-recalls">Refresh candidates</button></div></form></section>`;

  const candidatesHtml = `<section class="panel"><div class="panel-heading"><div><h3>Candidate patients</h3><p>Patients with an upcoming confirmed visit are excluded automatically.</p></div></div>${
    r.candidates.length
      ? `<div class="table-wrap"><table><thead><tr><th>Patient</th><th>Last visit</th><th>Reason</th><th>Channel</th><th>Eligibility</th></tr></thead><tbody>${r.candidates
          .map(
            (p) =>
              `<tr><td><strong>${esc(p.patient_name)}</strong><small>${esc(p.contact)}</small></td><td>${esc(stamp(p.last_visit))}</td><td>${esc(p.reason)}</td><td>${pill(p.channel, p.channel === "demo" ? "warn" : "")}</td><td>${p.eligible ? pill("Eligible", "good") : p.opted_out ? pill("Opted out (skipped)", "bad") : pill("No consent (skipped)", "warn")}</td></tr>`,
          )
          .join("")}</tbody></table></div>`
      : empty(
          "No past patients match this threshold yet",
          "Mark an appointment completed or cancelled (or set threshold days to 0 in demo mode) to preview recall candidates.",
        )
  }</section>`;

  const historyHtml = `<section class="panel"><div class="panel-heading"><div><h3>Past recall campaigns</h3><p>Audit trail of every recall run and how many opted-out contacts were protected.</p></div></div>${
    state.recallCampaigns.length
      ? `<div class="table-wrap"><table><thead><tr><th>Campaign</th><th>Template</th><th>Sent / Queued</th><th>Skipped (opt-out / no consent)</th><th>Launched</th></tr></thead><tbody>${state.recallCampaigns
          .map(
            (x) =>
              `<tr><td><strong>${esc(x.name)}</strong><small>${esc(x.kind)}</small></td><td><code>${esc(x.template_name)}</code></td><td>${pill(`${x.sent_count} / ${x.target_count}`, "good")}</td><td>${x.skipped_opted_out ? pill(`${x.skipped_opted_out} skipped`, "warn") : "0"}</td><td>${esc(stamp(x.created))}<small>by ${esc(x.created_by)}</small></td></tr>`,
          )
          .join("")}</tbody></table></div>`
      : empty("No recall campaigns launched yet", "Launch a campaign above to nudge overdue patients.")
  }</section>`;

  target.innerHTML = `${metricsHtml}${builderHtml}${candidatesHtml}${historyHtml}`;
}

function renderRecalls() {
  $("#content").innerHTML = `<div id="recalls-body"><p class="hint">Loading recall candidates…</p></div>`;
  refreshRecalls().catch((e) => toast(e.message, true));
}

function renderReports() {
  const r = state.reportPeriod;
  const canCopilot = state.user.role !== "receptionist";
  const copilotPanel = canCopilot
    ? `<section class="panel"><div class="panel-heading"><div><h3>Owner reporting copilot</h3><p>Ask questions about today’s bookings, conversion rates, busiest doctor, overdue follow-ups, voice minutes, or patient reviews. Backed strictly by verified clinic records (read-only).</p></div>${pill("Clinic-scoped", "good")}</div><form id="copilot-form" class="copilot-form"><input name="question" id="copilot-input" placeholder="Ask e.g. How many voice minutes have we used? or Appointments today?" required maxlength="400" aria-label="Ask reporting copilot"><button class="primary">Ask</button></form><div class="chips">${["Appointments today", "Enquiry conversion rate", "Busiest doctor this month", "Overdue follow-ups", "Patient review rating", "Voice AI minutes used", "Cancellation & no-show rate"].map((q) => `<button type="button" class="chip" data-action="copilot-chip" data-question="${esc(q)}">${esc(q)}</button>`).join("")}</div><div id="copilot-result"></div></section>`
    : "";
  $("#content").innerHTML = `${copilotPanel}<section class="panel"><div class="panel-heading"><div><h3>How the clinic is doing</h3><p>Operational counts from live records. Demo data is never included.</p></div><div class="actions"><button class="primary" type="button" data-action="copy-weekly-summary">Copy 1-page WhatsApp summary</button><button class="secondary" type="button" data-action="print-report">Print / PDF</button><button class="secondary" data-action="export-report">Export CSV</button></div></div><div class="toolbar"><select id="report-period" aria-label="Report period">${PERIOD_OPTIONS.map(([k, v]) => `<option value="${k}" ${r.period === k ? "selected" : ""}>${v}</option>`).join("")}</select><input id="report-start" type="date" aria-label="Start date" value="${esc(r.start)}" ${r.period === "custom" ? "" : "hidden"}><input id="report-end" type="date" aria-label="End date" value="${esc(r.end)}" ${r.period === "custom" ? "" : "hidden"}></div></section><div id="report-body">Loading report…</div>`;
  paintCopilotResult();
  refreshReport().catch((e) => toast(e.message, true));
}
function buildWeeklySummaryText() {
  const d = state.performance;
  if (!d || !state.clinic) return "";
  const e = d.enquiries,
    a = d.attendance,
    b = d.bookings,
    m = d.messaging;
  const lines = [
    `*${state.clinic.name} — Front Desk Summary (${d.period.label})*`,
    `• Enquiries: ${e.total} (${e.booked} booked · ${rate(e.conversion_rate)} conversion)`,
    `• Bookings made: ${b.made} (${b.whatsapp} WhatsApp · ${b.staff} phone/walk-in)`,
    `• Attended: ${a.attended} (${rate(a.attendance_rate)}) · No-shows: ${a.no_shows} (${rate(a.no_show_rate)})`,
    `• Overdue follow-ups now: ${e.overdue_followups}`,
    `• Delivery issues: ${m.failed} failed · ${m.uncertain} uncertain`,
  ];
  if (d.comparison && Object.keys(d.comparison).length) {
    lines.push("• Baseline comparison:");
    if (d.comparison.no_show_percent) {
      const c = d.comparison.no_show_percent;
      lines.push(`  - No-show rate: ${c.baseline}% before → ${c.current}% now (${c.change > 0 ? "+" : ""}${c.change}%)`);
    }
    if (d.comparison.bookings_per_week) {
      const c = d.comparison.bookings_per_week;
      lines.push(`  - Bookings/wk: ${c.baseline} before → ${c.current} now (${c.change > 0 ? "+" : ""}${c.change})`);
    }
  }
  lines.push("_Operational counts from Jyutrix live records (excludes demo data)._");
  return lines.join("\n");
}
async function exportReport() {
  const token = await getClerkToken();
  const response = await fetch(`/api/reports/export?${reportQuery()}`, {
    credentials: "same-origin",
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (!response.ok) {
    let detail = "Export failed";
    try {
      detail = (await response.json()).detail || detail;
    } catch {}
    throw Error(detail);
  }
  const url = URL.createObjectURL(await response.blob()),
    link = document.createElement("a");
  link.href = url;
  link.download = `jyutrix-report-${state.reportPeriod.period}.csv`;
  link.click();
  URL.revokeObjectURL(url);
}

function renderDemo() {
  const canSimulateMissedCall = ["admin", "owner"].includes(state.user?.role);
  $("#content").innerHTML =
    `<section class="panel"><div class="panel-heading"><div><h3>Try a patient conversation</h3><p>Same booking engine, separate demo records. No WhatsApp messages are sent.</p></div><div class="actions">${canSimulateMissedCall ? '<button type="button" class="secondary" data-action="simulate-missed-call">Simulate missed call →</button>' : ""}${pill("Demo only", "warn")}</div></div><form id="demo-form"><div class="form-grid"><label>Patient name<input name="name" value="Demo patient" required></label><label>Demo contact<input name="contact" value="919999000001" required></label></div><div class="demo-chat" id="demo-chat">Send BOOK → choose 1 → send YES (or send TOKEN → choose 1 for queue mode). No booking is created until confirmation.</div><div class="demo-quick">${["Hello", "BOOK", "TOKEN", "1", "YES", "FEES", "RESCHEDULE", "CANCEL", "STAFF", "STOP", "START"].map((t) => `<button type="button" class="secondary" data-action="demo-quick" data-text="${t}">${t}</button>`).join("")}</div><div class="form-actions"><input name="text" placeholder="Type a patient message…" required maxlength="4000" aria-label="Demo patient message"><button class="primary">Send</button></div></form><p class="hint">The prototype recognizes selected Telugu/Hindi phrases; replies currently use English. Full translated conversation quality requires separate acceptance testing.</p></section>`;
}
function modal(title, html) {
  $("#modal-title").textContent = title;
  if ($("#modal-toast")) {
    $("#modal-toast").hidden = true;
    $("#modal-toast").textContent = "";
  }
  $("#modal-body").innerHTML = html;
  if (!$("#modal").open) $("#modal").showModal();
}
async function newAppointment(moveId = null) {
  const a = state.appts.find((x) => x.id === moveId);
  const clinicId = state.clinic.id;
  const [doctors, services] = await Promise.all([
    api(`/api/doctors?clinic_id=${clinicId}`),
    api(`/api/services?clinic_id=${clinicId}`),
  ]);
  if (state.clinic?.id !== clinicId) return;
  state.doctors = doctors;
  state.services = services;
  const activeDoctors = doctors.filter((d) => d.active);
  const activeServices = services.filter((s) => s.active);
  if (!activeDoctors.length || !activeServices.length) {
    toast("Add an active doctor and service before booking", true);
    return;
  }
  const lockedDoctorId = state.user?.role === "doctor" ? state.user.doctor_id || null : null;
  const doctorId = lockedDoctorId || a?.doctor_id || activeDoctors[0].id;
  const serviceId = a?.service_id || activeServices[0].id;
  const slots = await api(`/api/availability?clinic_id=${clinicId}&doctor_id=${doctorId}&service_id=${serviceId}`);
  if (state.clinic?.id !== clinicId) return;
  const ro = moveId ? "disabled" : "";
  modal(
    moveId ? "Reschedule appointment" : "Book an appointment",
    `<form id="appointment-form" data-move="${esc(moveId || "")}"><div class="form-grid"><label>Patient name<input name="name" value="${esc(a?.name || "")}" ${moveId ? "disabled" : "required"}></label><label>Patient phone<input name="contact" value="${esc(a?.contact || "")}" placeholder="+919…" ${moveId ? "disabled" : "required"}></label><label>Doctor<select name="doctor_id" id="booking-doctor">${activeDoctors.map((d) => `<option value="${d.id}" ${d.id === doctorId ? "selected" : ""}>${esc(d.name)}</option>`).join("")}</select></label><label>Service<select name="service_id" id="booking-service">${activeServices.map((s) => `<option value="${s.id}" ${s.id === serviceId ? "selected" : ""}>${esc(s.name)} · ${s.duration} min · ${money(s.fee)}</option>`).join("")}</select></label><label class="full">Find a date<input id="booking-day" type="date"></label><label class="full">Available slot<select name="scheduled_at" id="slot-select" required>${slots.map((s) => `<option value="${esc(s.iso)}">${esc(s.label)}</option>`).join("")}</select></label><label class="full check-label"><input name="consent" type="checkbox" ${a?.consent ? "checked" : ""} ${ro}>Patient agreed to appointment messages on WhatsApp</label></div><div class="form-actions"><button class="primary">${moveId ? "Confirm new time" : "Confirm booking"}</button></div><p class="hint">${moveId ? "Rescheduling updates time, doctor, and service. Use Edit on the appointment row to change patient details." : "Availability is checked again for this doctor and service when you confirm."}</p></form>`,
  );
}

async function refreshBookingSlots() {
  const form = $("#appointment-form");
  if (!form || !state.clinic) return;
  const clinicId = state.clinic.id;
  const date = $("#booking-day").value;
  const params = new URLSearchParams({
    clinic_id: String(clinicId),
    doctor_id: $("#booking-doctor").value,
    service_id: $("#booking-service").value,
  });
  if (date) params.set("day", date);
  const slots = await api(`/api/availability?${params}`);
  if (state.clinic?.id !== clinicId || !$("#slot-select")) return;
  $("#slot-select").innerHTML = slots
    .map((slot) => `<option value="${esc(slot.iso)}">${esc(slot.label)}</option>`)
    .join("");
  if (!slots.length) toast("No slots available for this doctor, service and date");
}
function filterAppointments() {
  const q = $("#appointment-search").value.toLowerCase(),
    status = $("#appointment-filter").value;
  document
    .querySelectorAll("#appointment-rows tr")
    .forEach(
      (r) =>
        (r.hidden =
          !r.dataset.search.includes(q) ||
          (status && r.dataset.status !== status)),
    );
}
function exportCSV() {
  const safe = (v) => {
    let s = String(v ?? "");
    if (/^[=+@\-\t\r]/.test(s)) s = "'" + s;
    return '"' + s.replaceAll('"', '""') + '"';
  };
  const rows = [
    ["id", "name", "contact", "date", "status", "source", "paid_amount"],
    ...scopedAppointments().map((a) => [
      a.id,
      a.name,
      a.contact,
      a.label,
      a.status,
      a.source,
      a.paid_amount,
    ]),
  ];
  const blob = new Blob(
    ["\ufeff" + rows.map((r) => r.map(safe).join(",")).join("\r\n")],
    { type: "text/csv;charset=utf-8" },
  );
  const url = URL.createObjectURL(blob),
    a = document.createElement("a");
  a.href = url;
  a.download = "clinic-appointments.csv";
  a.click();
  URL.revokeObjectURL(url);
}
document.addEventListener("click", async (event) => {
  const button = event.target.closest("button");
  if (!button) return;
  try {
    if (button.dataset.view) {
      state.view = button.dataset.view;
      $("#nav-toggle").setAttribute("aria-expanded", "false");
      renderView();
      $("#page-title").focus();
      return;
    }
    if (button.id === "waitlist-refresh") {
      renderWaitlist();
      return;
    }
    const action = button.dataset.action,
      id = Number(button.dataset.id);
    if (!action) return;
    if (action === "cancel-waitlist") {
      if (!confirm("Remove this patient from the cancellation waitlist?")) return;
      await post(`/api/waitlist/${id}/cancel`);
      renderWaitlist();
      toast("Waitlist entry removed");
    } else if (action === "delete-lead") {
      if (!confirm("Delete this demo request and its contact details? This cannot be undone.")) return;
      await api(`/api/leads/${id}`, { method: "DELETE" });
      renderLeads();
      toast("Enquiry deleted");
    } else if (action === "open-thread") {
      state.selectedThread = id;
      if (state.view !== "inbox") {
        state.view = "inbox";
        renderView();
      } else {
        renderThreadList();
        await renderMessages();
        $("#conversation")?.focus();
      }
    } else if (action === "new-doctor") {
      modal("Add doctor", doctorFormHtml());
    } else if (action === "edit-doctor") {
      const doctor = state.doctors.find((item) => item.id === id);
      if (doctor) modal("Edit doctor schedule", doctorFormHtml(doctor));
    } else if (action === "new-service") {
      modal("Add service", serviceFormHtml());
    } else if (action === "edit-service") {
      const service = state.services.find((item) => item.id === id);
      if (service) modal("Edit service", serviceFormHtml(service));
    } else if (action === "new-clinic") {
      const options = await getOnboardingOptions();
      modal("Add workspace", workspaceOnboardingForm(options));
      syncWorkspaceOnboarding($("#onboarding-workspace-form"), true);
    } else if (action === "new-appointment") await newAppointment();
    else if (action === "reschedule") await newAppointment(id);
    else if (action === "refresh-timeline") await refreshTimeline();
    else if (action === "quick-block-slot") {
      button.disabled = true;
      try {
        const created = await post("/api/appointments/quick-block", {
          clinic_id: state.clinic.id,
          scheduled_at: button.dataset.iso,
          doctor_id: Number(button.dataset.doctor) || undefined,
          service_id: Number(button.dataset.service) || undefined,
          kind: "walk_in",
        });
        await load();
        toast(`Blocked ${created.label} — WhatsApp won’t double-book it.`);
      } finally {
        button.disabled = false;
      }
    } else if (action === "edit-patient") {
      const a = state.appts.find((x) => x.id === id);
      if (!a) return;
      modal(
        "Update patient details",
        `<form id="edit-patient-form" data-id="${a.id}"><p class="hint">${esc(a.label)} · ${esc(a.doctor || "")}</p><div class="form-grid"><label>Patient name<input name="name" value="${esc(a.name)}" required maxlength="120"></label><label>Phone (optional)<input name="contact" value="${esc(a.contact || "")}" placeholder="+919…" maxlength="40"></label></div><div class="form-actions"><button class="primary">Save details</button>${a.status === "confirmed" ? `<button type="button" class="danger" data-action="release-block" data-id="${a.id}">Release slot</button>` : ""}</div></form>`,
      );
    } else if (action === "release-block") {
      if (!confirm("Release this slot so WhatsApp patients can book it again?")) return;
      await api(`/api/appointments/${id}`, {
        method: "PATCH",
        body: JSON.stringify({ status: "cancelled" }),
      });
      $("#modal").close();
      await load();
      toast("Slot released back to WhatsApp availability");
    } else if (["complete", "no-show", "cancel"].includes(action)) {
      if (
        !confirm(
          `Mark appointment #${id} ${action === "complete" ? "completed" : action === "no-show" ? "no-show" : "cancelled"}?`,
        )
      )
        return;
      await api(`/api/appointments/${id}`, {
        method: "PATCH",
        body: JSON.stringify({
          status:
            action === "complete"
              ? "completed"
              : action === "no-show"
                ? "no_show"
                : "cancelled",
        }),
      });
      await load();
      toast("Appointment updated");
    } else if (action === "payment") {
      modal(
        "Record payment",
        `<form id="payment-form" data-id="${id}"><label>Amount paid (₹)<input name="amount" type="number" min="0" max="10000000" required></label><div class="form-actions"><button class="primary">Save recorded payment</button></div><p class="hint">This records a payment reported by staff; it does not collect money.</p></form>`,
      );
    } else if (action === "takeover" || action === "resume") {
      await post(`/api/threads/${id}/${action}`);
      await load();
      toast(action === "resume" ? "Automation resumed" : "You are in control");
    } else if (action === "erase") {
      if (
        !confirm(
          "Delete this patient’s conversation data and anonymize appointment records? This cannot be undone.",
        )
      )
        return;
      await api(`/api/threads/${id}/patient`, { method: "DELETE" });
      state.selectedThread = null;
      await load();
      toast("Patient data deleted");
    } else if (action === "retry") {
      const j = state.jobs.find((j) => j.id === id);
      if (
        !confirm(
          j.status === "uncertain"
            ? "Have you checked Kapso logs and confirmed this message was NOT sent? Only continue after that check."
            : "Have you fixed the reported issue and checked this retry will not duplicate a delivered message?",
        )
      )
        return;
      await post(`/api/jobs/${id}/retry`, { reviewed_provider_logs: true });
      await load();
      toast("Retry queued");
    } else if (action === "add-faq")
      $("#faq-rows").insertAdjacentHTML("beforeend", faqRow());
    else if (action === "import-knowledge") {
      modal(
        "Draft FAQs from clinic notes",
        `<form id="knowledge-import-form"><p class="hint">Paste brochure text, website details, preparation instructions, or Q&amp;A notes. Drafts are added to the form for your review—nothing is published until you click Save.</p><label>Clinic notes<textarea name="text" rows="8" required minlength="10" maxlength="8000" placeholder="Example:&#10;Q: Do you accept dental insurance?&#10;A: Yes, we provide itemized bills for reimbursement.&#10;&#10;Parking: Free basement parking available behind Pillar 42."></textarea></label><div class="form-actions"><button class="primary">Extract draft FAQs →</button></div></form>`,
      );
    } else if (action === "remove-faq") button.closest(".faq-row").remove();
    else if (action === "change-password") {
      if (state.view === "settings" && $("#password-form")) {
        $("#password-form [name=current]")?.focus();
        return;
      }
      modal("Change your password", passwordFormHtml());
    }
    else if (action === "new-user") {
      const doctorOpts = (state.doctors || []).filter((d) => d.active);
      modal(
        "Add clinic staff",
        `<form id="user-form"><div class="form-grid"><label>Username<input name="username" required minlength="3"></label><label>Work email (for Clerk sign-in)<input name="email" type="email" placeholder="reception@clinic.com"></label>${authConfig.clerk_enabled ? "" : `<label>Temporary password (8+ characters)<input name="password" type="password" required minlength="8" maxlength="128" autocomplete="new-password"></label>`}<label>Role<select name="role"><option value="receptionist">Receptionist</option><option value="doctor">Doctor</option><option value="owner">Owner</option></select></label>${doctorOpts.length ? `<label>Link to doctor profile (for Doctor role)<select name="doctor_id"><option value="">All clinic doctors</option>${doctorOpts.map((d) => `<option value="${d.id}">${esc(d.name)}</option>`).join("")}</select></label>` : ""}</div><div class="form-actions"><button class="primary">Create account</button></div><p class="hint">Account is restricted to ${esc(state.clinic.name)}.${authConfig.clerk_enabled ? " When they sign up in Clerk with this email, they automatically join your clinic." : " Share credentials securely; staff can change their password after login."}</p></form>`,
      );
    }
    else if (action === "disable-user") {
      if (!confirm("Disable this staff account and revoke its sessions?"))
        return;
      await post(`/api/users/${id}/disable`);
      renderSettings();
    } else if (action === "demo-quick") {
      $("#demo-form [name=text]").value = button.dataset.text;
      $("#demo-form").requestSubmit();
    } else if (action === "new-enquiry") newEnquiryModal();
    else if (action === "open-enquiry") {
      const found = state.enquiries.items.find((item) => item.id === id);
      if (found) enquiryModal(found);
    } else if (action === "enquiry-chip") {
      const f = state.enquiryFilters;
      f.overdue = button.dataset.overdue === "1";
      f.status = f.overdue ? "" : button.dataset.status || "";
      await refreshEnquiries();
    } else if (action === "enquiry-assign") {
      const updated = await api(`/api/enquiries/${id}`, {
        method: "PATCH",
        body: JSON.stringify({
          assigned_to: button.dataset.mine ? state.user.username : null,
        }),
      });
      await refreshEnquiries();
      enquiryModal(updated);
    } else if (action === "log-followup" || action === "open-enquiry-from-queue") {
      const found = (state.followupItems || []).find((item) => item.id === id);
      if (!found) return;
      if (action === "log-followup") followupModal(found);
      else enquiryModal(found);
    } else if (action === "enable-automation") {
      if (!confirm("Turn on automation for this clinic? The bot will start answering messages sent to the clinic's WhatsApp number.")) return;
      state.readiness = await post(`/api/clinics/${state.clinic.id}/enable-automation`);
      state.clinic.enabled = true;
      paintSetupBadge();
      paintSetup();
      await load(false);
      toast("Automation is on. Now run the tests below.");
    } else if (action === "pause-automation") {
      state.readiness = await post(`/api/clinics/${state.clinic.id}/pause-automation`);
      state.clinic.enabled = false;
      paintSetupBadge();
      paintSetup();
      await load(false);
      toast("Automation paused. Staff can still send replies.");
    } else if (action === "copy-webhook") {
      try {
        await navigator.clipboard.writeText($("#webhook-url").textContent);
        toast("Webhook address copied");
      } catch {
        toast("Could not copy. Select the address and copy it manually.", true);
      }
    } else if (action === "copy-voice-url") {
      try {
        await navigator.clipboard.writeText($("#voice-tool-url").textContent);
        toast("Voice tool endpoint copied");
      } catch {
        toast("Could not copy. Select the URL and copy it manually.", true);
      }
    } else if (action === "copy-voice-webhook") {
      try {
        await navigator.clipboard.writeText($("#voice-webhook-url").textContent);
        toast("Voice metering webhook URL copied");
      } catch {
        toast("Could not copy. Select the URL and copy it manually.", true);
      }
    } else if (action === "refresh-voice") {
      renderVoice();
    } else if (action === "view-transcript") {
      const call = (state.voice?.calls || []).find((c) => c.id === id);
      if (!call) return;
      modal(
        `Call transcript · ${call.caller_name}`,
        `<p class="hint call-detail">${esc(call.direction)} · ${esc(call.provider)} · ${call.billable_minutes} billable min (${formatDur(call.duration_seconds)}) · ${esc(stamp(call.created))}</p>${call.summary ? `<p class="call-detail"><strong>Summary:</strong> ${esc(call.summary)}</p>` : ""}<div class="transcript-box">${esc(call.transcript || "No transcript recorded.")}</div>`,
      );
    } else if (action === "simulate-voice-call") {
      modal(
        "Simulate AI voice call (demo)",
        `<form id="simulate-voice-form"><div class="form-grid"><label>Caller name<input name="caller_name" value="Priya Menon" required maxlength="120"></label><label>Phone number<input name="contact" value="+919848055112" required></label><label>Direction<select name="direction"><option value="inbound" selected>Inbound receptionist</option><option value="outbound">Outbound reminder call</option></select></label><label>Outcome<select name="outcome"><option value="booking_requested" selected>Booking requested</option><option value="info_answered">Info answered</option><option value="reminder_confirmed">Reminder confirmed</option><option value="transferred">Transferred to staff</option><option value="missed">Missed</option></select></label><label>Call duration (seconds)<input name="duration_seconds" type="number" min="15" max="3600" value="165" required></label></div><div class="form-actions"><button class="primary">Log simulated call</button></div><p class="hint">Logs a demo call into your minute meter immediately. Disabled in production mode.</p></form>`,
      );
    } else if (action === "apply-preset") {
      const presetId = $("#preset-select")?.value;
      if (!presetId) return;
      button.disabled = true;
      try {
        const res = await post(`/api/clinics/${state.clinic.id}/apply-preset`, {
          preset_id: presetId,
        });
        state.clinic = res.clinic;
        await renderGrowthCatalog();
        const extra = res.skipped_due_to_plan_cap
          ? ` (${res.skipped_due_to_plan_cap} skipped by plan cap)`
          : "";
        toast(`Loaded ${res.label}: +${res.added_services} service(s)${extra}`);
      } finally {
        button.disabled = false;
      }
    } else if (action === "copilot-chip") {
      const q = button.dataset.question;
      if (!q) return;
      const input = $("#copilot-input");
      if (input) input.value = q;
      $("#copilot-form")?.requestSubmit();
    } else if (action === "copy-widget-snippet") {
      try {
        await navigator.clipboard.writeText($("#widget-embed-code").textContent);
        toast("1-line website widget embed snippet copied");
      } catch {
        toast("Could not copy. Select the snippet and copy it manually.", true);
      }
    } else if (action === "preview-widget") {
      const clinicId = state.clinic.id;
      let opened = false;
      if (window.JyutrixWidget) {
        opened = await window.JyutrixWidget.open(clinicId);
      } else {
        await new Promise((resolve, reject) => {
          const s = document.createElement("script");
          s.src = `/widget.js`;
          s.onload = resolve;
          s.onerror = () => reject(new Error("Could not load widget.js"));
          document.head.appendChild(s);
        });
        if (window.JyutrixWidget) opened = await window.JyutrixWidget.open(clinicId);
      }
      if (opened === false) {
        toast("Widget is paused for this clinic. Enable it in settings and save first.", true);
      }
    } else if (action === "refresh-queue") {
      await refreshQueue();
    } else if (action === "refresh-doctor-view") {
      await refreshDoctorView();
    } else if (action === "doctor-today") {
      state.doctorDate = "";
      await refreshDoctorView();
      $("#doctor-view-date")?.focus();
    } else if (action === "queue-today") {
      state.queueDate = "";
      await refreshQueue();
      $("#queue-date")?.focus();
    } else if (action === "set-booking-mode") {
      const mode = button.dataset.mode;
      if (!mode || mode === state.queue?.booking_mode) return;
      const clinicId = state.clinic.id;
      const saved = await api(`/api/clinics/${state.clinic.id}/queue-settings`, {
        method: "PUT",
        body: JSON.stringify({ booking_mode: mode }),
      });
      if (state.clinic?.id !== clinicId) return;
      state.clinic = saved.clinic;
      await refreshQueue();
      $(`[data-action="set-booking-mode"][data-mode="${mode}"]`)?.focus();
      toast(`Booking mode set to ${queueModes[mode][0]}`);
    } else if (action === "issue-token") {
      const sessionId = button.dataset.session || "morning";
      modal(
        "Issue queue token",
        `<form id="issue-token-form" data-session="${esc(sessionId)}"><div class="form-grid"><label>Patient name<input name="patient_name" required minlength="2" maxlength="120" placeholder="e.g. Suresh Reddy"></label><label>Phone (optional)<input name="contact" placeholder="+9198…" maxlength="20"></label><label>Source<select name="source"><option value="walk_in" selected>Walk-in desk</option><option value="phone">Phone call</option></select></label><label>Notes (optional)<input name="notes" placeholder="e.g. Follow-up check" maxlength="200"></label></div><div class="form-actions"><button class="primary">Issue token →</button></div></form>`,
      );
    } else if (action === "queue-next") {
      const sessionId = button.dataset.session || "morning";
      const clinicId = state.clinic.id;
      const date = state.queue?.date || clinicTodayStr();
      const expectedDate = state.view === "doctor" ? state.doctorDate || clinicTodayStr() : state.queueDate || clinicTodayStr();
      button.disabled = true;
      try {
        const res = await post("/api/queue/next", { clinic_id: clinicId, session_id: sessionId, date });
        if (!["queue", "doctor"].includes(state.view) || state.clinic?.id !== clinicId || date !== expectedDate) return;
        state.queue = res.board;
        if (state.view === "doctor") paintDoctorView();
        else paintQueue();
        toast(res.serving
          ? `Now serving token #${res.serving.token_number} (${res.serving.patient_name})`
          : "Visit completed. No one waiting.");
      } finally {
        button.disabled = false;
      }
    } else if (action === "token-status") {
      const status = button.dataset.status;
      if (!status) return;
      await api(`/api/queue/tokens/${id}`, {
        method: "PATCH",
        body: JSON.stringify({ status }),
      });
      if (state.view === "doctor") await refreshDoctorView();
      else await refreshQueue();
      toast(`Token marked ${status}`);
    } else if (action === "refresh-recalls") {
      await refreshRecalls();
    } else if (action === "simulate-missed-call") {
      const form = $("#demo-form");
      const name = form?.querySelector("[name=name]")?.value || "Demo caller";
      const contact = form?.querySelector("[name=contact]")?.value || "919999000001";
      const res = await post(`/api/clinics/${state.clinic.id}/missed-call/simulate`, {
        caller_name: name,
        caller_phone: contact,
      });
      if ($("#demo-chat")) {
        $("#demo-chat").textContent =
          `[Missed call from ${name} (${contact})]\n\nAuto-WhatsApp reply: ${res.reply_preview || "Paused or opted out (" + res.whatsapp_status + ")"}\n\nNext: reply BOOK or FEES below to continue as this patient.`;
      }
      toast("Missed call simulated");
    } else if (action === "copy-weekly-summary") {
      const text = buildWeeklySummaryText();
      if (!text) {
        toast("Report is still loading", true);
        return;
      }
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text).catch(() => {});
      }
      modal(
        "Weekly 1-page doctor summary",
        `<p class="hint">Ready to paste into the clinic owner’s WhatsApp. Copied to clipboard where supported.</p><textarea class="full" rows="10" readonly>${esc(text)}</textarea>`,
      );
      toast("Weekly summary ready");
    } else if (action === "print-report" || action === "print-doctor-day") {
      window.print();
    } else if (action === "refresh-admin") {
      await refreshAdminMonitor();
    } else if (action === "admin-open-clinic") {
      const targetView = button.dataset.targetView || "overview";
      const found = state.clinics.find((c) => c.id === id);
      if (found) {
        state.clinic = found;
        $("#clinic-select").value = String(found.id);
      }
      state.view = targetView;
      await load();
    } else if (action === "admin-pause-clinic") {
      if (!confirm("Pause WhatsApp automation for this clinic?")) return;
      await post(`/api/clinics/${id}/pause-automation`);
      await launch();
      state.view = "admin";
      renderView();
      toast("Clinic automation paused");
    } else if (action === "admin-retry-job") {
      const st = button.dataset.status;
      if (
        !confirm(
          st === "uncertain"
            ? "Did you verify in Kapso that this message was NOT sent?"
            : "Retry this failed job now?",
        )
      ) {
        return;
      }
      await post(`/api/jobs/${id}/retry`, { reviewed_provider_logs: true });
      await refreshAdminMonitor();
      toast("Retry queued");
    } else if (action === "export-report") await exportReport();
    else if (action === "export") exportCSV();
  } catch (e) {
    toast(e.message, true);
  }
});
document.addEventListener("submit", async (event) => {
  const form = event.target;
  event.preventDefault();
  const button = form.querySelector("[type=submit],button:not([type=button])");
  if (button) button.disabled = true;
  try {
    if (form.id === "login-form") {
      const d = Object.fromEntries(new FormData(form));
      state.user = await post("/api/auth/login", d);
      await launch();
      $("#login-error").textContent = "";
    } else if (form.id === "register-form") {
      const d = Object.fromEntries(new FormData(form));
      state.user = await post("/api/auth/register", {
        email: d.email,
        username: d.email,
        password: d.password,
      });
      await launch();
      $("#login-error").textContent = "";
    } else if (form.id === "onboarding-workspace-form") {
      const d = new FormData(form);
      const error = form.querySelector(".onboarding-error");
      error.hidden = true;
      let created;
      try {
        created = await post("/api/onboarding/clinic", {
          ...Object.fromEntries(d),
          closed_days: d.getAll("closed_days").map(Number),
          services: String(d.get("services") || "").split("\n").map((s) => s.trim()).filter(Boolean),
        });
      } catch (e) {
        error.textContent = e.message;
        error.hidden = false;
        return;
      }
      state.clinic = created;
      state.view = "setup";
      if ($("#modal").open) $("#modal").close();
      await launch();
      toast("Workspace created. Review Go-live setup to test it.");
    } else if (form.id === "copilot-form") {
      const question = String(new FormData(form).get("question") || "").trim();
      if (!question) return;
      state.copilotResult = await post("/api/copilot/query", {
        clinic_id: state.clinic.id,
        question,
      });
      paintCopilotResult();
    } else if (form.id === "voice-pack-form") {
      const d = new FormData(form);
      const saved = await api(`/api/clinics/${state.clinic.id}/voice-pack`, {
        method: "PUT",
        body: JSON.stringify({
          voice_pack: d.get("voice_pack"),
          voice_alert_threshold_pct: Number(d.get("voice_alert_threshold_pct")),
        }),
      });
      state.clinic = saved.clinic;
      await load();
      toast(`Voice pack saved: ${saved.usage.pack_label}`);
    } else if (form.id === "simulate-voice-form") {
      const d = new FormData(form);
      const logged = await post("/api/voice/simulate", {
        clinic_id: state.clinic.id,
        caller_name: d.get("caller_name"),
        contact: d.get("contact"),
        direction: d.get("direction"),
        outcome: d.get("outcome"),
        duration_seconds: Number(d.get("duration_seconds")),
      });
      $("#modal").close();
      await load();
      toast(`Logged ${logged.call.billable_minutes} min call (${logged.usage.minutes_used}/${logged.usage.minutes_included} min used)`);
    } else if (form.id === "settings-form") {
      const data = readClinic(form);
      const c = await api(`/api/clinics/${state.clinic.id}`, { method: "PUT", body: JSON.stringify(data) });
      state.clinic = c;
      if ($("#modal").open) $("#modal").close();
      await launch();
      toast("Clinic saved");
    } else if (form.id === "growth-doctor-form") {
      const id = Number(form.dataset.id);
      await api(
        id
          ? `/api/doctors/${id}`
          : `/api/clinics/${state.clinic.id}/doctors`,
        {
          method: id ? "PUT" : "POST",
          body: JSON.stringify(readDoctorForm(form)),
        },
      );
      $("#modal").close();
      await renderGrowthCatalog();
      toast("Doctor schedule saved");
    } else if (form.id === "growth-service-form") {
      const id = Number(form.dataset.id);
      const data = {
        ...Object.fromEntries(new FormData(form)),
        duration: Number(new FormData(form).get("duration")),
        fee: Number(new FormData(form).get("fee")),
        active: new FormData(form).has("active"),
      };
      await api(
        id
          ? `/api/services/${id}`
          : `/api/clinics/${state.clinic.id}/services`,
        {
          method: id ? "PUT" : "POST",
          body: JSON.stringify(data),
        },
      );
      $("#modal").close();
      await renderGrowthCatalog();
      toast("Service saved");
    } else if (form.id === "appointment-form") {
      const d = new FormData(form),
        id = Number(form.dataset.move);
      if (id)
        await api(`/api/appointments/${id}`, {
          method: "PATCH",
          body: JSON.stringify({
            scheduled_at: d.get("scheduled_at"),
            doctor_id: Number(d.get("doctor_id")),
            service_id: Number(d.get("service_id")),
          }),
        });
      else
        await post("/api/appointments", {
          clinic_id: state.clinic.id,
          name: d.get("name"),
          contact: d.get("contact"),
          scheduled_at: d.get("scheduled_at"),
          consent: d.has("consent"),
          doctor_id: Number(d.get("doctor_id")),
          service_id: Number(d.get("service_id")),
          request_key: crypto.randomUUID(),
        });
      $("#modal").close();
      await load();
      toast("Appointment confirmed");
    } else if (form.id === "reply-form") {
      await post(`/api/threads/${state.selectedThread}/reply`, {
        text: $("#reply-text").value,
      });
      $("#reply-text").value = "";
      await load();
      toast("Reply queued");
    } else if (form.id === "demo-form") {
      const d = Object.fromEntries(new FormData(form)),
        r = await post("/api/demo/message", {
          ...d,
          clinic_id: state.clinic.id,
        });
      $("#demo-chat").textContent =
        `You: ${d.text}\n\nReception: ${r.reply || "Staff has control; automated replies are paused."}\n\nConversation mode: ${r.mode}`;
      form.querySelector("[name=text]").value = "";
    } else if (form.id === "knowledge-import-form") {
      const text = form.querySelector("[name=text]").value;
      const res = await post(`/api/clinics/${state.clinic.id}/knowledge/draft`, { text });
      if (!res.drafts?.length) {
        toast("No Q&A pairs found — try formatting as 'Q: ... A: ...' or 'Topic: details'", true);
        return;
      }
      for (const item of res.drafts) {
        $("#faq-rows").insertAdjacentHTML("beforeend", faqRow(item));
      }
      $("#modal").close();
      toast(`Added ${res.drafts.length} draft FAQ(s) — review and click Save clinic`);
    } else if (form.id === "user-form") {
      await post("/api/users", {
        ...Object.fromEntries(new FormData(form)),
        clinic_id: state.clinic.id,
      });
      $("#modal").close();
      renderSettings();
      toast("Staff account created");
    } else if (form.id === "password-form") {
      await post("/api/auth/password", Object.fromEntries(new FormData(form)));
      if ($("#modal").open) $("#modal").close();
      showLogin();
      toast("Password changed. Sign in again.");
    } else if (form.id === "followup-form") {
      const d = new FormData(form);
      const body = { outcome: d.get("outcome"), note: d.get("note") };
      if (d.get("next_in_days")) body.next_in_days = Number(d.get("next_in_days"));
      if (body.outcome === "snooze" && !body.next_in_days) {
        toast("Choose when to be reminded", true);
        return;
      }
      await post(`/api/enquiries/${form.dataset.id}/followup`, body);
      $("#modal").close();
      await load();
      toast("Follow-up saved");
    } else if (form.id === "baseline-form") {
      const body = {};
      for (const [k, v] of new FormData(form)) body[k] = v === "" ? null : Number(v);
      await api(`/api/clinics/${state.clinic.id}/baseline`, { method: "PUT", body: JSON.stringify(body) });
      await refreshReport();
      toast("Baseline saved");
    } else if (form.id === "enquiry-form") {
      const d = Object.fromEntries(new FormData(form));
      const saved = await post("/api/enquiries", { ...d, clinic_id: state.clinic.id });
      $("#modal").close();
      await refreshEnquiries();
      toast(saved.created ? "Enquiry added" : "Added to the existing enquiry for this number");
    } else if (form.id === "enquiry-note-form") {
      const updated = await post(`/api/enquiries/${form.dataset.id}/notes`, {
        text: new FormData(form).get("text"),
      });
      enquiryModal(updated);
      await refreshEnquiries();
      toast("Note saved");
    } else if (form.id === "edit-patient-form") {
      const d = new FormData(form);
      await api(`/api/appointments/${form.dataset.id}`, {
        method: "PATCH",
        body: JSON.stringify({
          name: d.get("name"),
          contact: d.get("contact"),
        }),
      });
      $("#modal").close();
      await load();
      toast("Patient details saved");
    } else if (form.id === "payment-form") {
      await api(`/api/appointments/${form.dataset.id}`, {
        method: "PATCH",
        body: JSON.stringify({
          paid_amount: Number(new FormData(form).get("amount")),
        }),
      });
      $("#modal").close();
      await load();
      toast("Payment recorded");
    } else if (form.id === "issue-token-form") {
      const d = new FormData(form);
      const issued = await post("/api/queue/tokens", {
        clinic_id: state.clinic.id,
        date: state.queue?.date || clinicTodayStr(),
        session_id: form.dataset.session || "morning",
        patient_name: d.get("patient_name"),
        contact: d.get("contact"),
        source: d.get("source"),
        notes: d.get("notes"),
      });
      $("#modal").close();
      await refreshQueue();
      toast(`Issued Token #${issued.token.token_number} (Est. wait ~${issued.estimated_wait_minutes}m)`);
    } else if (form.id === "recall-campaign-form") {
      const eligibleCount = state.recalls?.counts?.eligible ?? 0;
      if (!confirm(`Send recall nudge via WhatsApp to ${eligibleCount} eligible patient(s)?`)) {
        return;
      }
      const d = new FormData(form);
      const res = await post("/api/recalls/campaigns", {
        clinic_id: state.clinic.id,
        kind: d.get("kind"),
        name: d.get("name"),
        template_name: d.get("template_name"),
        custom_message: d.get("custom_message"),
        days: d.get("days") !== "" ? Number(d.get("days")) : null,
      });
      state.recallDraft = null;
      await refreshRecalls();
      toast(
        `Recall launched: ${res.campaign.sent_count} nudged, ${res.campaign.skipped_opted_out} opted-out/no-consent skipped`,
      );
    }
  } catch (e) {
    if (form.id === "login-form" || form.id === "register-form") $("#login-error").textContent = e.message;
    else toast(e.message, true);
  } finally {
    if (button) button.disabled = false;
  }
});
let enquirySearchTimer;
document.addEventListener("input", (event) => {
  if (["appointment-search", "appointment-filter"].includes(event.target.id))
    filterAppointments();
  if (event.target.id === "enquiry-search") {
    state.enquiryFilters.q = event.target.value;
    clearTimeout(enquirySearchTimer);
    enquirySearchTimer = setTimeout(
      () => refreshEnquiries().catch((e) => toast(e.message, true)),
      300,
    );
  }
});
document.addEventListener("change", async (event) => {
  try {
    const onboarding = event.target.closest("#onboarding-workspace-form");
    if (onboarding && ["business_type", "booking_mode"].includes(event.target.name)) {
      syncWorkspaceOnboarding(onboarding, event.target.name === "business_type");
    }
    if (event.target.id === "clinic-select") {
      state.clinic = state.clinics.find(
        (c) => c.id === Number(event.target.value),
      );
      resetClinicViewState();
      await load();
    }
    if (["booking-day", "booking-doctor", "booking-service"].includes(event.target.id)) {
      await refreshBookingSlots();
    }
    if (event.target.id === "timeline-day") {
      state.timelineDay = event.target.value;
      await refreshTimeline();
    }
    if (event.target.id === "queue-date") {
      state.queueDate = event.target.value;
      await refreshQueue();
    }
    if (event.target.id === "doctor-view-date") {
      state.doctorDate = event.target.value;
      await refreshDoctorView();
    }
    if (event.target.id === "recall-kind") {
      state.recallKind = event.target.value;
      state.recallDays = "";
      state.recallDraft = null;
      await refreshRecalls();
    }
    if (event.target.id === "recall-days") {
      const recallForm = $("#recall-campaign-form");
      state.recallDraft = recallForm
        ? {
            kind: state.recallKind,
            name: recallForm.querySelector("[name=name]")?.value ?? "",
            template_name: recallForm.querySelector("[name=template_name]")?.value ?? "",
            custom_message: recallForm.querySelector("[name=custom_message]")?.value ?? "",
          }
        : null;
      state.recallDays = event.target.value;
      await refreshRecalls();
    }
    if (event.target.id === "appointment-filter") filterAppointments();
    if (event.target.matches("[data-signoff]")) {
      const box = event.target;
      try {
        state.readiness = await api(`/api/clinics/${state.clinic.id}/onboarding/${box.dataset.signoff}`, {
          method: "PUT",
          body: JSON.stringify({ done: box.checked }),
        });
        paintSetupBadge();
      } finally {
        paintSetup();
      }
    }
    if (event.target.id === "followup-outcome") updateFollowupHelp();
    if (event.target.id === "followup-hours") {
      await api(`/api/clinics/${state.clinic.id}/followup-settings`, {
        method: "PUT",
        body: JSON.stringify({ hours: Number(event.target.value) }),
      });
      toast("Saved. Applies to new enquiries.");
      await load();
    }
    if (["report-period", "report-start", "report-end"].includes(event.target.id)) {
      const r = state.reportPeriod;
      if (event.target.id === "report-period") r.period = event.target.value;
      if (event.target.id === "report-start") r.start = event.target.value;
      if (event.target.id === "report-end") r.end = event.target.value;
      $("#report-start").hidden = $("#report-end").hidden = r.period !== "custom";
      await refreshReport();
    }
    if (["enquiry-source", "enquiry-owner"].includes(event.target.id)) {
      state.enquiryFilters[event.target.id === "enquiry-source" ? "source" : "owner"] =
        event.target.value;
      await refreshEnquiries();
    }
    if (event.target.matches("[data-enquiry-status], [data-enquiry-followup]")) {
      const isStatus = event.target.matches("[data-enquiry-status]");
      const id = event.target.dataset.enquiryStatus || event.target.dataset.enquiryFollowup;
      const body = isStatus
        ? { status: event.target.value }
        : {
            next_followup: event.target.value
              ? Math.floor(new Date(`${event.target.value}T09:00:00`).getTime() / 1000)
              : null,
          };
      try {
        await api(`/api/enquiries/${id}`, { method: "PATCH", body: JSON.stringify(body) });
        toast(isStatus ? "Status updated" : "Follow-up date saved");
      } finally {
        await refreshEnquiries();
      }
    }
    if (event.target.matches("[data-lead-id]")) {
      await api(`/api/leads/${event.target.dataset.leadId}`, {
        method: "PATCH",
        body: JSON.stringify({ status: event.target.value }),
      });
      toast("Enquiry stage updated");
    }
  } catch (e) {
    toast(e.message, true);
  }
});
document.addEventListener("click", (event) => {
  const tab = event.target.closest("[data-auth-tab]");
  if (!tab) return;
  const isReg = tab.dataset.authTab === "register";
  $("#login-form").hidden = isReg;
  $("#register-form").hidden = !isReg;
  $("#tab-signin").className = isReg ? "quiet" : "secondary";
  $("#tab-register").className = isReg ? "secondary" : "quiet";
  $("#tab-signin").setAttribute("aria-pressed", String(!isReg));
  $("#tab-register").setAttribute("aria-pressed", String(isReg));
  $("#login-error").textContent = "";
});
const navToggle = $("#nav-toggle");
navToggle.addEventListener("click", () => {
  const open = navToggle.getAttribute("aria-expanded") === "true";
  navToggle.setAttribute("aria-expanded", String(!open));
});
navToggle.closest("aside").addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || navToggle.getAttribute("aria-expanded") !== "true") return;
  navToggle.setAttribute("aria-expanded", "false");
  navToggle.focus();
});
document.querySelectorAll("[data-password-toggle]").forEach((button) => {
  button.addEventListener("click", () => {
    const input = document.getElementById(button.getAttribute("aria-controls"));
    const show = input.type === "password";
    input.type = show ? "text" : "password";
    button.textContent = show ? "Hide" : "Show";
    button.setAttribute("aria-label", show ? "Hide password" : "Show password");
  });
});
$("#close-modal").addEventListener("click", () => $("#modal").close());
$("#modal").addEventListener("close", () => {
  if ($("#modal-toast")) {
    $("#modal-toast").hidden = true;
    $("#modal-toast").textContent = "";
  }
});
$("#logout").addEventListener("click", async () => {
  try {
    if (clerkInstance && clerkInstance.user) {
      await clerkInstance.signOut();
    } else {
      await post("/api/auth/logout");
    }
    showLogin();
  } catch (e) {
    toast(e.message, true);
  }
});
$("#refresh").addEventListener("click", async (event) => {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    await load();
  } catch (error) {
    toast(error.message, true);
  } finally {
    button.disabled = false;
  }
});
(async () => {
  try {
    const cfg = await fetch("/api/auth/config")
      .then((r) => r.json())
      .catch(() => ({ clerk_enabled: false }));
    authConfig = cfg;
    if (cfg.mode === "demo" && !cfg.clerk_enabled) {
      $("#demo-login").hidden = false;
      $("#login-form [name=username]").value = "admin";
    }
    if (cfg.clerk_enabled && cfg.clerk_publishable_key) {
      await initClerk(cfg.clerk_publishable_key, cfg.clerk_frontend_origin);
      if (clerkInstance && clerkInstance.user) {
        try {
          state.user = await api("/api/auth/me");
          await launch();
          return;
        } catch (err) {
          showLogin(err?.message || "Your Clerk account could not sign into this workspace.");
          return;
        }
      }
      showLogin();
      return;
    }
    state.user = await api("/api/auth/me");
    await launch();
  } catch {
    showLogin();
  }
})();
