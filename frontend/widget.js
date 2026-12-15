(function () {
  "use strict";

  if (window.JyutrixWidget && document.getElementById("jyutrix-widget-host")) {
    return;
  }

  var scriptEl = document.currentScript;
  var scriptSrc = (scriptEl && scriptEl.src) || window.location.origin + "/widget.js";
  var origin;
  try {
    origin = new URL(scriptSrc, window.location.href).origin;
  } catch (e) {
    origin = window.location.origin;
  }

  var initialClinicId = scriptEl && scriptEl.getAttribute("data-clinic-id");

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function safeWhatsAppUrl(rawUrl) {
    if (typeof rawUrl !== "string") return "";
    if (rawUrl.indexOf("https://wa.me/") === 0) return rawUrl;
    return "";
  }

  var state = {
    host: null,
    shadow: null,
    clinicId: null,
    info: null,
    open: false,
    tab: "chat",
    messages: [],
  };

  function ensureHost() {
    if (state.host && document.body.contains(state.host)) return;
    var existing = document.getElementById("jyutrix-widget-host");
    if (existing && existing !== state.host) existing.remove();
    var host = document.createElement("div");
    host.id = "jyutrix-widget-host";
    document.body.appendChild(host);
    var shadow = host.attachShadow({ mode: "open" });
    var stylesheet = document.createElement("link");
    stylesheet.rel = "stylesheet";
    stylesheet.href = origin + "/widget.css";
    shadow.appendChild(stylesheet);

    var launcher = el("button", "jw-launcher");
    launcher.type = "button";
    launcher.hidden = true;
    launcher.setAttribute("aria-label", "Open clinic chat");
    launcher.appendChild(el("span", "jw-dot"));
    var launcherText = el("span", "jw-launcher-label", "Chat with clinic");
    launcher.appendChild(launcherText);

    var panel = el("section", "jw-panel");
    panel.hidden = true;

    shadow.appendChild(panel);
    shadow.appendChild(launcher);

    launcher.addEventListener("click", function () {
      state.open = !state.open;
      panel.hidden = !state.open;
      if (state.open) renderPanel();
    });

    state.host = host;
    state.shadow = shadow;
    state.launcher = launcher;
    state.launcherText = launcherText;
    state.panel = panel;
  }

  function clearChildren(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function appendMessage(role, text) {
    state.messages.push({ role: role, text: String(text || "") });
  }

  async function askClinic(question) {
    var q = String(question || "").trim();
    if (!q || !state.clinicId) return;
    appendMessage("user", q);
    renderPanel();
    try {
      var res = await fetch(origin + "/api/public/widget/" + encodeURIComponent(state.clinicId) + "/ask", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ question: q }),
      });
      var data = await res.json().catch(function () {
        return {};
      });
      if (!res.ok) {
        appendMessage("bot", data.detail || "Sorry, I could not answer right now.");
      } else {
        appendMessage("bot", data.reply || "Please call the clinic for help.");
      }
    } catch (e) {
      appendMessage("bot", "Could not reach the clinic right now. Please try WhatsApp below.");
    }
    renderPanel();
  }

  function renderPanel() {
    var panel = state.panel;
    if (!panel) return;
    clearChildren(panel);

    var info = state.info;

    // Header
    var head = el("div", "jw-head");
    var headLeft = el("div");
    headLeft.appendChild(el("div", "jw-head-title", info ? info.name : "Clinic Assistant"));
    headLeft.appendChild(
      el(
        "div",
        "jw-head-sub",
        !info ? "Loading details…" :
          info.business_type && info.business_type !== "healthcare"
            ? (info.address || "Questions and callbacks")
            : info.doctor + " · Fee ₹" + info.fee,
      ),
    );
    var closeBtn = el("button", "jw-close", "✕");
    closeBtn.type = "button";
    closeBtn.setAttribute("aria-label", "Close chat");
    closeBtn.addEventListener("click", function () {
      state.open = false;
      panel.hidden = true;
    });
    head.appendChild(headLeft);
    head.appendChild(closeBtn);
    panel.appendChild(head);

    // Tabs
    var tabs = el("div", "jw-tabs");
    var chatTab = el("button", "jw-tab" + (state.tab === "chat" ? " active" : ""), "Ask a question");
    chatTab.type = "button";
    chatTab.addEventListener("click", function () {
      state.tab = "chat";
      renderPanel();
    });
    var leadTab = el("button", "jw-tab" + (state.tab === "lead" ? " active" : ""), "Request callback");
    leadTab.type = "button";
    leadTab.addEventListener("click", function () {
      state.tab = "lead";
      renderPanel();
    });
    tabs.appendChild(chatTab);
    tabs.appendChild(leadTab);
    panel.appendChild(tabs);

    // Body
    var body = el("div", "jw-body");
    if (!info) {
      body.appendChild(el("div", "jw-msg bot", "Loading clinic information…"));
      panel.appendChild(body);
      return;
    }

    if (state.tab === "chat") {
      state.messages.forEach(function (m) {
        body.appendChild(el("div", "jw-msg " + m.role, m.text));
      });

      var chips = el("div", "jw-chips");
      var quickQuestions = ["Consultation fee", "Clinic timings", "Address", "Services"];
      (info.faqs || []).slice(0, 3).forEach(function (f) {
        if (f && f.question) quickQuestions.push(f.question);
      });
      quickQuestions.forEach(function (qText) {
        var chip = el("button", "jw-chip", qText);
        chip.type = "button";
        chip.addEventListener("click", function () {
          askClinic(qText);
        });
        chips.appendChild(chip);
      });
      body.appendChild(chips);
      panel.appendChild(body);

      var askForm = el("form", "jw-ask-form");
      var input = el("input", "jw-input");
      input.type = "text";
      input.placeholder = "Ask about fees, timings, services…";
      input.maxLength = 400;
      input.required = true;
      var sendBtn = el("button", "jw-btn", "Send");
      sendBtn.type = "submit";
      askForm.appendChild(input);
      askForm.appendChild(sendBtn);
      askForm.addEventListener("submit", function (ev) {
        ev.preventDefault();
        var val = input.value.trim();
        if (!val) return;
        input.value = "";
        askClinic(val);
      });
      panel.appendChild(askForm);
    } else {
      var intro = el(
        "div",
        "jw-msg bot",
        "Leave your contact details and our reception desk will call or WhatsApp you to confirm a slot.",
      );
      body.appendChild(intro);

      var leadForm = el("form", "jw-lead-form");

      var nameLbl = el("label", "jw-label", "Your name");
      var nameInput = el("input", "jw-input");
      nameInput.name = "name";
      nameInput.required = true;
      nameInput.maxLength = 120;
      nameInput.placeholder = "e.g. Ananya Sharma";
      nameLbl.appendChild(nameInput);

      var phoneLbl = el("label", "jw-label", "Phone / WhatsApp number");
      var phoneInput = el("input", "jw-input");
      phoneInput.name = "contact";
      phoneInput.required = true;
      phoneInput.maxLength = 30;
      phoneInput.placeholder = "+91 98765 43210";
      phoneLbl.appendChild(phoneInput);

      var svcLbl = el("label", "jw-label", "What do you need help with?");
      var svcInput = el("textarea", "jw-textarea");
      svcInput.name = "service_interest";
      svcInput.maxLength = 300;
      svcInput.placeholder = "e.g. Dental checkup tomorrow evening";
      svcLbl.appendChild(svcInput);

      var notice = el("p", "jw-notice", "For callback requests only. For emergencies, seek immediate care. Please leave out medical information.");
      var consentLabel = el("label", "jw-consent");
      var consentInput = el("input");
      consentInput.type = "checkbox";
      consentInput.name = "consent";
      consentInput.required = true;
      consentLabel.appendChild(consentInput);
      consentLabel.appendChild(el("span", "", "I agree to the clinic using these details to contact me about this request."));

      var privacyLink = el("a", "jw-privacy", "Privacy notice");
      privacyLink.href = origin + "/privacy";
      privacyLink.target = "_blank";
      privacyLink.rel = "noopener noreferrer";

      var statusBox = el("div", "jw-status");
      statusBox.setAttribute("role", "status");
      statusBox.hidden = true;

      var submitBtn = el("button", "jw-btn", "Request callback");
      submitBtn.type = "submit";

      leadForm.appendChild(nameLbl);
      leadForm.appendChild(phoneLbl);
      leadForm.appendChild(svcLbl);
      leadForm.appendChild(notice);
      leadForm.appendChild(consentLabel);
      leadForm.appendChild(privacyLink);
      leadForm.appendChild(statusBox);
      leadForm.appendChild(submitBtn);

      leadForm.addEventListener("submit", async function (ev) {
        ev.preventDefault();
        if (!consentInput.checked || submitBtn.disabled) return;
        submitBtn.disabled = true;
        statusBox.hidden = true;
        try {
          var res = await fetch(
            origin + "/api/public/widget/" + encodeURIComponent(state.clinicId) + "/lead",
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                name: nameInput.value.trim(),
                contact: phoneInput.value.trim(),
                service_interest: svcInput.value.trim(),
                consent: consentInput.checked,
              }),
            },
          );
          var data = await res.json().catch(function () {
            return {};
          });
          if (!res.ok) {
            statusBox.className = "jw-status error";
            statusBox.textContent = data.detail || "Could not submit your request.";
            statusBox.hidden = false;
          } else {
            statusBox.className = "jw-status";
            statusBox.textContent =
              "Thanks! Reception received your enquiry (#" + data.enquiry_id + ") and will reach out shortly.";
            statusBox.hidden = false;
            leadForm.reset();
          }
        } catch (e) {
          statusBox.className = "jw-status error";
          statusBox.textContent = "Network error. Please try WhatsApp below.";
          statusBox.hidden = false;
        } finally {
          submitBtn.disabled = false;
        }
      });

      body.appendChild(leadForm);
      panel.appendChild(body);
    }

    // Footer with WhatsApp handoff
    var footer = el("div", "jw-footer");
    var waHref = safeWhatsAppUrl(info.whatsapp_url);
    if (waHref) {
      var handoffLabel = info.booking_mode === "enquiries" ? "Chat on WhatsApp" :
        info.booking_mode === "tokens" ? "Join the queue on WhatsApp" : "Book on WhatsApp";
      var waLink = el("a", "jw-wa", handoffLabel + " →");
      waLink.href = waHref;
      waLink.target = "_blank";
      waLink.rel = "noopener noreferrer";
      footer.appendChild(waLink);
    }
    footer.appendChild(el("span", "jw-credit", "Powered by Jyutrix"));
    panel.appendChild(footer);

    body.scrollTop = body.scrollHeight;
  }

  async function mount(clinicId, openImmediately) {
    if (!clinicId) return false;
    ensureHost();
    if (String(state.clinicId) !== String(clinicId) || !state.info) {
      state.clinicId = String(clinicId);
      state.info = null;
      state.messages = [];
      state.tab = "chat";
      try {
        var res = await fetch(origin + "/api/public/widget/" + encodeURIComponent(state.clinicId));
        if (!res.ok) {
          state.open = false;
          if (state.launcher) state.launcher.hidden = true;
          if (state.panel) state.panel.hidden = true;
          return false;
        }
        var info = await res.json();
        state.info = info;
        if (state.launcher) state.launcher.hidden = false;
        if (state.launcherText) state.launcherText.textContent = "Chat · " + info.name;
        appendMessage(
          "bot",
          info.widget_greeting ||
            "Hi! Ask about " + info.name + "'s fees, timings, or services—or book on WhatsApp.",
        );
      } catch (e) {
        state.open = false;
        if (state.launcher) state.launcher.hidden = true;
        if (state.panel) state.panel.hidden = true;
        return false;
      }
    }
    if (openImmediately) {
      state.open = true;
      state.panel.hidden = false;
    }
    if (state.open) renderPanel();
    return true;
  }

  window.JyutrixWidget = {
    open: function (clinicId) {
      return mount(clinicId || initialClinicId, true);
    },
    close: function () {
      state.open = false;
      if (state.panel) state.panel.hidden = true;
    },
  };

  if (initialClinicId) {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", function () {
        mount(initialClinicId, false);
      });
    } else {
      mount(initialClinicId, false);
    }
  }
})();
