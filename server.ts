import "dotenv/config";
import crypto from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express, { NextFunction, Request, Response } from "express";
import cookieParser from "cookie-parser";
import {
  APP_MODE,
  Appointment,
  Clinic,
  HttpError,
  KAPSO_API_KEY,
  KAPSO_WEBHOOK_SECRET,
  PUBLIC_URL,
  Service,
  TokenSessionConfig,
  VERTICAL_PRESETS,
  VOICE_TOOL_KEY,
  db,
  defaultSchedule,
  defaultTokenSessions,
  digestToken,
  ensureCatalog,
  hashPassword,
  limitsFor,
  nowSec,
  planName,
  verifyPassword,
} from "./src/store.js";
import {
  asStamp,
  available,
  book,
  cancelReminders,
  createSlotHold,
  dayTimeline,
  defaultDoctor,
  defaultService,
  localParts,
  parseDateStr,
  readable,
  reschedule,
  toLocalIso,
} from "./src/booking.js";
import {
  OPEN_STATUSES,
  SOURCES,
  STATUSES,
  addEvent,
  applyFollowup,
  asEnquiryDict,
  createManualEnquiry,
  followupQueue,
} from "./src/enquiries.js";
import {
  answerPublicClinicQuestion,
  getThread,
  inbound,
  offerWaitlistForSlot,
  queueReply,
  takeover,
  triggerPostVisitReview,
} from "./src/receptionist.js";
import { answerCopilotQuestion } from "./src/copilot.js";
import {
  VOICE_PACKS,
  normalizeVoiceWebhookPayload,
  packById,
  recordVoiceCall,
  voiceUsageForMonth,
} from "./src/voice.js";
import { RECALL_TEMPLATES, findRecallCandidates, launchRecallCampaign } from "./src/recalls.js";
import { advanceQueueSession, getQueueBoard, getTokenSessions, issueQueueToken } from "./src/queue.js";
import { clearSignoff, computeReadiness, enableAutomation, setSignoff } from "./src/readiness.js";
import { exportPerformanceCsv, performanceReport, resolvePeriod } from "./src/reports.js";
import { kapsoSandbox, normalizeKapsoPayload, normalizeMetaPayload, verifyKapsoSignature, webhookPayloadKind } from "./src/kapso.js";
import {
  CLERK_PUBLISHABLE_KEY,
  clerkFrontendOrigin,
  isClerkEnabled,
  resolveOrProvisionClerkUser,
  verifyClerkBearerToken,
} from "./src/clerk.js";
import {
  checkDatabaseHealth,
  getDatabaseDialect,
  initPersistence,
  isPostgresConfigured,
  persistState,
} from "./src/persistence.js";
import { cancelPausedSends, recoverInterruptedJobs, retentionDays, runWorkerTick, startWorker } from "./src/worker.js";
import { BUSINESS_TYPES, WORKFLOWS, bookingMode, readWorkspaceSetup } from "./src/onboarding.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND_DIR = path.resolve(__dirname, "frontend");
const PAGE_CSP = [
  "default-src 'self'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "object-src 'none'",
  "img-src 'self' data:",
  "style-src 'self'",
  "script-src 'self'",
  "connect-src 'self'",
];
const clerkOrigin = clerkFrontendOrigin();
const clerkChallenge = "https://challenges.cloudflare.com https://*.protect.clerk.com";
const workspaceCsp = clerkOrigin
  ? PAGE_CSP.map((directive) => {
      if (directive.startsWith("script-src")) return `${directive} ${clerkOrigin} ${clerkChallenge}`;
      if (directive.startsWith("connect-src")) return `${directive} ${clerkOrigin} https://*.protect.clerk.com:*`;
      return directive;
    }).concat(`frame-src 'self' ${clerkChallenge}`, "worker-src 'self' blob:").join("; ")
  : PAGE_CSP.join("; ");

// Number of reverse proxies in front of the app (Caddy or Traefik = 1). Express then takes the
// client address the nearest trusted proxy recorded, so a spoofed X-Forwarded-For entry is ignored.
function trustProxyHops(): number {
  const raw = (process.env.TRUST_PROXY_HOPS ?? "").trim();
  if (!raw) return 1;
  const hops = Number(raw);
  if (!Number.isInteger(hops) || hops < 0) {
    throw new Error("TRUST_PROXY_HOPS must be a whole number of proxies (0 or more)");
  }
  return hops;
}

const app = express();
app.set("trust proxy", trustProxyHops());
app.use((req, res, next) => {
  if (APP_MODE === "production") res.setHeader("Strict-Transport-Security", "max-age=31536000");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "same-origin");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  if (/^\/api(?:\/|$)/i.test(req.path) || req.path === "/health") {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
  } else {
    const workspace = /^\/(?:app\/?|static\/index\.html)$/i.test(req.path);
    res.setHeader("Content-Security-Policy", workspace ? workspaceCsp : PAGE_CSP.join("; "));
  }
  next();
});
app.use(cookieParser());
app.use(
  express.json({
    limit: "256kb",
    verify: (req: any, _res, buf) => {
      req.rawBody = buf;
    },
  }),
);

interface Principal {
  id: number;
  username: string;
  email: string | null;
  role: "admin" | "owner" | "receptionist";
  clinic_id: number | null;
  csrf: string;
  auth_provider: "clerk" | "local";
}

declare global {
  namespace Express {
    interface Request {
      principal?: Principal;
      rawBody?: Buffer;
    }
  }
}

function isHttps(req: Request): boolean {
  const proto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim();
  return req.secure || proto === "https";
}

function setSessionCookie(req: Request, res: Response, token: string): void {
  const secure = isHttps(req);
  res.cookie("jyutrix_session", token, {
    httpOnly: true,
    secure,
    sameSite: secure ? "none" : "lax",
    maxAge: 43200 * 1000,
    path: "/",
  });
}

function clearSessionCookie(req: Request, res: Response): void {
  const secure = isHttps(req);
  res.clearCookie("jyutrix_session", {
    path: "/",
    secure,
    sameSite: secure ? "none" : "lax",
  });
}

async function requireAuth(req: Request, _res: Response, next: NextFunction): Promise<void> {
  try {
    // 1. Clerk Bearer JWT authentication
    const authHeader = String(req.headers.authorization || "");
    if (isClerkEnabled() && authHeader.startsWith("Bearer ")) {
      const jwt = authHeader.slice(7).trim();
      const identity = await verifyClerkBearerToken(jwt);
      if (!identity) {
        return next(new HttpError(401, "Invalid or expired Clerk session"));
      }
      const prevUserCount = db.users.length;
      const user = resolveOrProvisionClerkUser(identity);
      if (!user.active) {
        return next(new HttpError(401, "Account inactive"));
      }
      if (db.users.length !== prevUserCount) {
        await persistState();
      }
      req.principal = {
        id: user.id,
        username: user.username,
        email: user.email || identity.email || null,
        role: user.role,
        clinic_id: user.clinic_id,
        csrf: "clerk-bearer",
        auth_provider: "clerk",
      };
      return next();
    }

    // 2. Built-in cookie session + CSRF authentication
    const token = String(req.cookies?.jyutrix_session || "");
    const session = token ? db.sessions.get(digestToken(token)) : undefined;
    if (!session || session.expires <= nowSec()) {
      return next(new HttpError(401, "Please sign in"));
    }
    const user = db.users.find((u) => u.id === session.user_id);
    if (!user || !user.active) {
      return next(new HttpError(401, "Account inactive"));
    }
    if (!["GET", "HEAD", "OPTIONS"].includes(req.method)) {
      const headerCsrf = String(req.headers["x-csrf-token"] || "");
      const a = Buffer.from(headerCsrf, "utf8");
      const b = Buffer.from(session.csrf, "utf8");
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        return next(new HttpError(403, "Invalid request token"));
      }
    }
    req.principal = {
      id: user.id,
      username: user.username,
      email: user.email || null,
      role: user.role,
      clinic_id: user.clinic_id,
      csrf: session.csrf,
      auth_provider: "local",
    };
    return next();
  } catch (err) {
    return next(err);
  }
}

function checkScope(user: Principal, clinicId: number): void {
  if (user.role !== "admin" && user.clinic_id !== clinicId) {
    throw new HttpError(404, "Clinic not found");
  }
}

function adminOnly(user: Principal): void {
  if (user.role !== "admin") {
    throw new HttpError(403, "Administrator access required");
  }
}

function ownerOrAdmin(user: Principal): void {
  if (user.role === "receptionist") {
    throw new HttpError(403, "Owner access required");
  }
}

function intParam(value: unknown, name = "id"): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) {
    throw new HttpError(422, `Invalid ${name}`);
  }
  return n;
}

function sanitizeReviewUrl(raw: unknown): string | null {
  const value = String(raw ?? "").trim();
  if (!value) return null;
  if (value.length > 500) {
    throw new HttpError(422, "Google review link is too long");
  }
  try {
    const parsed = new URL(value);
    if (!["https:", "http:"].includes(parsed.protocol)) {
      throw new HttpError(422, "Google review link must start with https:// or http://");
    }
    return parsed.toString();
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(422, "Google review link must be a valid https:// URL");
  }
}

function applyPresetToClinic(clinic: Clinic, presetId: string, replaceFaqs = false) {
  const preset = VERTICAL_PRESETS.find((p) => p.id === presetId);
  if (!preset) {
    throw new HttpError(404, "Unknown specialty preset");
  }
  ensureCatalog(clinic);
  const limits = limitsFor(clinic);
  const existingNames = new Set(
    db.services
      .filter((s) => s.clinic_id === clinic.id)
      .map((s) => s.name.trim().toLowerCase()),
  );
  let activeCount = db.services.filter((s) => s.clinic_id === clinic.id && s.active).length;
  let addedServices = 0;
  let skippedCap = 0;

  for (const item of preset.services) {
    const key = item.name.trim().toLowerCase();
    if (existingNames.has(key)) continue;
    if (activeCount >= limits.max_services) {
      skippedCap += 1;
      continue;
    }
    const created: Service = {
      id: db.nextId("services"),
      clinic_id: clinic.id,
      name: item.name,
      duration: item.duration,
      fee: item.fee,
      active: true,
    };
    db.services.push(created);
    existingNames.add(key);
    activeCount += 1;
    addedServices += 1;
  }

  const labelSet = new Set((clinic.services || []).map((s) => s.trim().toLowerCase()));
  for (const item of preset.services) {
    if (!labelSet.has(item.name.trim().toLowerCase())) {
      clinic.services.push(item.name);
      labelSet.add(item.name.trim().toLowerCase());
    }
  }

  if (replaceFaqs) {
    clinic.faqs = preset.faqs.map((f) => ({ ...f }));
  } else {
    const existingQs = new Set((clinic.faqs || []).map((f) => f.question.trim().toLowerCase()));
    for (const faq of preset.faqs) {
      if (!existingQs.has(faq.question.trim().toLowerCase())) {
        clinic.faqs.push({ ...faq });
        existingQs.add(faq.question.trim().toLowerCase());
      }
    }
  }
  clinic.vertical = preset.id;
  clearSignoff(clinic, "prices_checked");
  return { preset, addedServices, skippedCap };
}

function clinicDict(c: Clinic) {
  return {
    id: c.id,
    name: c.name,
    doctor: c.doctor,
    phone: c.phone,
    address: c.address,
    timezone: c.timezone,
    fee: c.fee,
    schedule: c.schedule,
    services: c.services,
    faqs: c.faqs,
    number_id: c.number_id,
    enabled: c.enabled,
    template_approved: c.template_approved,
    reminder_buttons_approved: c.reminder_buttons_approved,
    plan: c.plan,
    monthly_fee: c.monthly_fee,
    monthly_limit: c.monthly_limit,
    pilot_end: c.pilot_end,
    staff_phones: c.staff_phones || [],
    business_type: c.business_type || null,
    staff_label: c.staff_label || "Doctor",
    vertical: c.vertical || "dental",
    google_review_url: c.google_review_url || null,
    review_requests_enabled: c.review_requests_enabled !== false,
    voice_pack: c.voice_pack || "none",
    voice_minutes_included: c.voice_minutes_included ?? packById(c.voice_pack).minutes,
    voice_extra_rate: c.voice_extra_rate ?? 15,
    voice_cost_per_min: c.voice_cost_per_min ?? 6,
    voice_alert_threshold_pct: c.voice_alert_threshold_pct ?? 80,
    booking_mode: c.booking_mode || "slots",
    token_sessions: getTokenSessions(c),
    widget_enabled: c.widget_enabled !== false,
    widget_greeting: c.widget_greeting || "",
  };
}

function apptDict(a: Appointment, c: Clinic) {
  const doctor = a.doctor_id ? db.doctors.find((d) => d.id === a.doctor_id) : null;
  const service = a.service_id ? db.services.find((s) => s.id === a.service_id) : null;
  return {
    id: a.id,
    clinic_id: a.clinic_id,
    name: a.name,
    contact: a.contact,
    starts: a.starts,
    ends: a.ends,
    status: a.status,
    source: a.source,
    is_quick_block: a.request_key.startsWith("quick-block:") || a.request_key.startsWith("staff-wa:"),
    paid_amount: a.paid_amount,
    reminder_response: a.reminder_response,
    reminder_response_at: a.reminder_response_at,
    doctor_id: a.doctor_id,
    doctor: doctor ? doctor.name : c.doctor,
    service_id: a.service_id,
    service: service ? service.name : "Consultation",
    service_fee: a.service_fee,
    label: readable(c, a.starts),
    consent: a.consent,
  };
}

function wrap(fn: (req: Request, res: Response) => unknown | Promise<unknown>, mutate = false) {
  return (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(fn(req, res))
      .then(async (result) => {
        if (mutate) {
          await persistState();
        }
        return result;
      })
      .catch(next);
  };
}

// Static frontend & pages
function escapePublicText(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

const operatorName = escapePublicText(process.env.PUBLIC_OPERATOR_NAME?.trim() || "Jyutrix");
const operatorAddress = escapePublicText(process.env.PUBLIC_OPERATOR_ADDRESS?.trim() || "");
const hostingLocation = escapePublicText(process.env.PUBLIC_HOSTING_LOCATION?.trim() || "");
const supportEmail = process.env.PUBLIC_SUPPORT_EMAIL?.trim() || "";
const salesNumber = process.env.PUBLIC_SALES_WHATSAPP?.trim().replace(/^\+/, "") || "";
const contactLinks: string[] = [];
if (/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(supportEmail)) {
  contactLinks.push(`<a href="mailto:${encodeURI(supportEmail)}">${escapePublicText(supportEmail)}</a>`);
}
if (/^[1-9]\d{7,14}$/.test(salesNumber)) {
  contactLinks.push(`<a href="https://wa.me/${salesNumber}">WhatsApp</a>`);
}
const publicText: Record<string, string> = {
  OPERATOR: [operatorName, operatorAddress].filter(Boolean).join(", "),
  HOSTING: hostingLocation ? ` Hosting location: ${hostingLocation}.` : "",
  CONTACT: contactLinks.join(" · ") || '<a href="/#request">Contact Jyutrix</a>',
  SALES_WHATSAPP: /^[1-9]\d{7,14}$/.test(salesNumber)
    ? `<p class="request-alt"><a class="button button-light" href="https://wa.me/${salesNumber}">Ask about Jyutrix on WhatsApp</a></p>`
    : "",
  RETENTION_DAYS: String(retentionDays()),
};

for (const [route, file] of [["/", "marketing.html"], ["/privacy", "privacy.html"], ["/terms", "terms.html"]]) {
  app.get(route, wrap(async (_req, res) => {
    const template = await readFile(path.join(FRONTEND_DIR, file), "utf8");
    res.type("html").send(template.replace(/<!--PUBLIC:([A-Z_]+)-->/g, (_match, name) => publicText[name] ?? ""));
  }));
}

// Search engines: allow the public pages, keep the clinic app and API out of results.
app.get("/robots.txt", (_req, res) => {
  res.type("text/plain").send(`User-agent: *\nAllow: /\nDisallow: /app\nDisallow: /api\n\nSitemap: ${PUBLIC_URL}/sitemap.xml\n`);
});

app.get("/sitemap.xml", (_req, res) => {
  const urls = ["/", "/privacy", "/terms"]
    .map((p) => `  <url><loc>${PUBLIC_URL}${p}</loc></url>`)
    .join("\n");
  res
    .type("application/xml")
    .send(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`);
});

app.get("/favicon.svg", (_req, res) => {
  res.setHeader("Cache-Control", "public, max-age=86400");
  res.type("image/svg+xml").sendFile(path.join(FRONTEND_DIR, "favicon.svg"));
});

app.get("/favicon.ico", (_req, res) => {
  res.redirect(301, "/favicon.svg");
});

app.get(["/app", "/app/"], (_req, res) => {
  res.sendFile(path.join(FRONTEND_DIR, "index.html"));
});

app.get(["/widget.js", "/widget.css"], (req, res) => {
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
  res.setHeader("Cache-Control", "public, max-age=300");
  const asset = /^\/widget\.css\/?$/i.test(req.path) ? "widget.css" : "widget.js";
  res.sendFile(path.join(FRONTEND_DIR, asset));
});

app.use("/static", express.static(FRONTEND_DIR));

// Public health check: says only whether the app and its database are up. Setup details
// (database type, mode, providers) stay behind sign-in at /api/status.
app.get("/health", async (_req, res) => {
  try {
    await checkDatabaseHealth();
    res.json({ status: "ok" });
  } catch (err) {
    console.error("[Jyutrix] Health check failed:", err);
    res.status(503).json({ status: "error" });
  }
});

// Public auth configuration (used by frontend to mount Clerk when configured)
app.get("/api/auth/config", (_req, res) => {
  res.json({
    mode: APP_MODE,
    clerk_enabled: isClerkEnabled(),
    clerk_publishable_key: isClerkEnabled() ? CLERK_PUBLISHABLE_KEY : null,
    clerk_frontend_origin: clerkOrigin,
  });
});

// Public sales leads
app.post(
  "/api/leads",
  wrap(async (req, res) => {
    const ip = req.ip || "unknown";
    db.checkRateLimit(`sales-lead:${ip}`, 20, 3600);
    const body = req.body || {};
    if (String(body.website || "").trim()) {
      return res.status(201).json({ ok: true });
    }
    const name = String(body.name || "").trim();
    const clinic_name = String(body.clinic_name || "").trim();
    const city = String(body.city || "").trim();
    const phone = String(body.phone || "").trim();
    const email = String(body.email || "").trim() || null;
    const note = String(body.note || "").trim();
    if (name.length < 2 || clinic_name.length < 2 || city.length < 2 || !phone || !body.consent) {
      throw new HttpError(422, "Please complete all required fields and consent.");
    }
    const lead = {
      id: db.nextId("leads"),
      name,
      clinic_name,
      city,
      phone,
      email,
      note,
      status: "new" as const,
      consent: true,
      created: nowSec(),
    };
    db.leads.push(lead);
    db.audit("public_website", "sales_lead.created", lead.id);
    await persistState();
    res.status(201).json({ ok: true, message: "Thanks — our team will contact you about the demo." });
  }),
);

app.get(
  "/api/leads",
  requireAuth,
  wrap((req, res) => {
    adminOnly(req.principal!);
    res.json([...db.leads].sort((a, b) => b.id - a.id).slice(0, 500));
  }),
);

app.patch(
  "/api/leads/:leadId",
  requireAuth,
  wrap(async (req, res) => {
    adminOnly(req.principal!);
    const leadId = intParam(req.params.leadId, "lead_id");
    const lead = db.leads.find((l) => l.id === leadId);
    if (!lead) throw new HttpError(404, "Lead not found");
    const status = String(req.body?.status || "");
    if (!["new", "contacted", "qualified", "won", "closed"].includes(status)) {
      throw new HttpError(422, "Invalid lead stage");
    }
    lead.status = status as typeof lead.status;
    lead.updated = nowSec();
    db.audit(req.principal!.username, "sales_lead.status_changed", lead.id);
    await persistState();
    res.json({ ok: true });
  }),
);

app.delete(
  "/api/leads/:leadId",
  requireAuth,
  wrap(async (req, res) => {
    adminOnly(req.principal!);
    const leadId = intParam(req.params.leadId, "lead_id");
    const idx = db.leads.findIndex((l) => l.id === leadId);
    if (idx === -1) throw new HttpError(404, "Lead not found");
    db.audit(req.principal!.username, "sales_lead.deleted", leadId);
    db.leads.splice(idx, 1);
    await persistState();
    res.json({ ok: true });
  }),
);

// Authentication (local + Clerk)
app.post(
  "/api/auth/login",
  wrap(async (req, res) => {
    const ip = req.ip || "unknown";
    db.checkRateLimit(`login:${ip}`, 30, 300);
    const username = String(req.body?.username || "").trim();
    const password = String(req.body?.password || "");
    const user = db.users.find(
      (u) => u.username === username || (u.email && u.email.toLowerCase() === username.toLowerCase()),
    );
    const fallback = `${"0".repeat(32)}$${"0".repeat(128)}`;
    const valid = verifyPassword(password, user ? user.password_hash : fallback);
    if (!user || !valid || !user.active) {
      throw new HttpError(401, "Invalid credentials");
    }
    const token = crypto.randomBytes(40).toString("base64url");
    const csrf = crypto.randomBytes(32).toString("base64url");
    db.sessions.set(digestToken(token), {
      token_hash: digestToken(token),
      csrf,
      user_id: user.id,
      expires: nowSec() + 43200,
    });
    db.audit(user.username, "auth.login", user.id, user.clinic_id);
    await persistState();
    setSessionCookie(req, res, token);
    res.json({
      id: user.id,
      csrf,
      username: user.username,
      email: user.email || null,
      role: user.role,
      clinic_id: user.clinic_id,
      mode: APP_MODE,
      auth_provider: "local",
    });
  }),
);

// Self-serve clinic owner registration (used when Clerk is not enabled)
app.post(
  "/api/auth/register",
  wrap(async (req, res) => {
    const ip = req.ip || "unknown";
    db.checkRateLimit(`register:${ip}`, 10, 3600);
    const email = String(req.body?.email || "").trim().toLowerCase();
    const username = String(req.body?.username || email || "").trim();
    const password = String(req.body?.password || "");
    if (username.length < 3 || username.length > 100) {
      throw new HttpError(422, "Username or email must be 3–100 characters");
    }
    if (password.length < 12 || password.length > 128) {
      throw new HttpError(422, "Password must be at least 12 characters");
    }
    if (db.users.some((u) => u.username === username || (email && u.email === email))) {
      throw new HttpError(409, "An account with this username or email already exists");
    }
    const user = {
      id: db.nextId("users"),
      username,
      email: email || null,
      clerk_user_id: null,
      password_hash: hashPassword(password),
      role: "owner" as const,
      clinic_id: null,
      active: true,
    };
    db.users.push(user);
    const token = crypto.randomBytes(40).toString("base64url");
    const csrf = crypto.randomBytes(32).toString("base64url");
    db.sessions.set(digestToken(token), {
      token_hash: digestToken(token),
      csrf,
      user_id: user.id,
      expires: nowSec() + 43200,
    });
    db.audit(user.username, "auth.registered", user.id, null);
    await persistState();
    setSessionCookie(req, res, token);
    res.status(201).json({
      id: user.id,
      csrf,
      username: user.username,
      email: user.email,
      role: user.role,
      clinic_id: null,
      mode: APP_MODE,
      auth_provider: "local",
    });
  }),
);

app.get(
  "/api/auth/me",
  requireAuth,
  wrap((req, res) => {
    res.json({ ...req.principal!, mode: APP_MODE });
  }),
);

app.post(
  "/api/auth/logout",
  requireAuth,
  wrap(async (req, res) => {
    const token = String(req.cookies?.jyutrix_session || "");
    if (token) {
      db.sessions.delete(digestToken(token));
      await persistState();
    }
    clearSessionCookie(req, res);
    res.json({ ok: true });
  }),
);

app.post(
  "/api/auth/password",
  requireAuth,
  wrap(async (req, res) => {
    if (req.principal!.auth_provider === "clerk") {
      throw new HttpError(400, "Manage your password through your Clerk account settings");
    }
    const user = db.users.find((u) => u.id === req.principal!.id);
    if (!user) throw new HttpError(401, "Account not found");
    const current = String(req.body?.current || "");
    const nextPass = String(req.body?.new || "");
    if (!verifyPassword(current, user.password_hash)) {
      throw new HttpError(401, "Current password incorrect");
    }
    if (nextPass.length < 16 || nextPass.length > 128) {
      throw new HttpError(422, "New password must be between 16 and 128 characters");
    }
    user.password_hash = hashPassword(nextPass);
    for (const [k, s] of db.sessions.entries()) {
      if (s.user_id === user.id) db.sessions.delete(k);
    }
    db.audit(req.principal!.username, "auth.password_changed", user.id, user.clinic_id);
    await persistState();
    clearSessionCookie(req, res);
    res.json({ ok: true, sign_in_again: true });
  }),
);

app.get("/api/onboarding/options", requireAuth, (_req, res) => {
  res.json({
    business_types: BUSINESS_TYPES,
    workflows: WORKFLOWS,
    specialties: VERTICAL_PRESETS.map(({ id, label }) => ({ id, label })),
  });
});

// The existing path also serves the adaptive workspace setup.
app.post(
  "/api/onboarding/clinic",
  requireAuth,
  wrap(async (req, res) => {
    const user = db.users.find((u) => u.id === req.principal!.id);
    if (!user) throw new HttpError(401, "Account not found");
    ownerOrAdmin(req.principal!);
    if (user.role !== "admin" && user.clinic_id !== null) {
      throw new HttpError(409, "Your account is already linked to a clinic");
    }
    const b = req.body || {};
    const workspace = b.business_type === undefined ? null : readWorkspaceSetup(b);
    const name = workspace?.name ?? String(b.name || "").trim();
    const doctor = workspace?.doctor ?? String(b.doctor || "").trim();
    const phone = workspace?.phone ?? String(b.phone || "").trim();
    const address = workspace?.address ?? String(b.address || "").trim();
    if (!workspace && (name.length < 2 || doctor.length < 2 || !phone || address.length < 4)) {
      throw new HttpError(422, "Clinic name, primary doctor, phone, and address are required");
    }

    const sched = workspace?.schedule ?? defaultSchedule();
    if (!workspace) {
      if (b.open) sched.open = String(b.open);
      if (b.close) sched.close = String(b.close);
      if (b.duration) sched.duration = Math.max(5, Math.min(120, Number(b.duration)));
    }
    const verticalId = workspace
      ? (workspace.type.id === "healthcare" ? String(b.vertical || "").trim() : "")
      : String(b.vertical || "dental").trim();
    const matchedPreset = VERTICAL_PRESETS.find((p) => p.id === verticalId) || null;
    const services = workspace?.services.length ? workspace.services : Array.isArray(b.services) && b.services.length && !workspace
      ? b.services.map((s: any) => String(s).trim()).filter(Boolean)
      : matchedPreset
        ? matchedPreset.services.map((s) => s.name)
        : workspace ? (workspace.mode === "slots" || workspace.mode === "hybrid" ? ["Appointment"] : []) : ["General consultation"];

    const clinic: Clinic = {
      id: db.nextId("clinics"),
      name,
      doctor,
      phone,
      address,
      timezone: workspace?.timezone ?? String(b.timezone || "Asia/Kolkata"),
      fee: workspace?.fee ?? Math.max(0, Number(b.fee ?? matchedPreset?.default_fee ?? 500)),
      schedule: sched,
      services,
      faqs: workspace?.faqs ?? [
        {
          question: "Do you accept UPI or card payments?",
          answer: "Yes, UPI and card payments are accepted at reception.",
        },
      ],
      number_id: null,
      enabled: false,
      template_approved: false,
      reminder_buttons_approved: false,
      plan: "Pilot",
      monthly_fee: 4999,
      monthly_limit: 2000,
      pilot_end: null,
      followup_hours: 4,
      baseline: null,
      onboarding: {},
      staff_phones: Array.isArray(b.staff_phones)
        ? b.staff_phones.map((p: any) => String(p).trim()).filter(Boolean)
        : [],
      vertical: matchedPreset?.id ?? (workspace ? "custom" : "dental"),
      business_type: workspace?.type.id,
      staff_label: workspace?.staffLabel,
      google_review_url: sanitizeReviewUrl(b.google_review_url),
      review_requests_enabled: b.review_requests_enabled !== false,
      booking_mode: workspace?.mode ?? bookingMode(b.booking_mode) ?? "hybrid",
      token_sessions: workspace?.tokenSessions ?? defaultTokenSessions(),
      widget_enabled: true,
      widget_greeting: workspace
        ? `Hi! Welcome to ${name}. Ask about hours, services or how to reach our team.`
        : `Hi! Welcome to ${name}. Ask about fees, timings, or services—or book on WhatsApp.`,
    };
    db.clinics.push(clinic);
    if (workspace?.services.length) {
      for (const name of workspace.services) {
        db.services.push({ id: db.nextId("services"), clinic_id: clinic.id, name, duration: sched.duration, fee: clinic.fee, active: true });
      }
    }
    ensureCatalog(clinic);
    if (matchedPreset) {
      applyPresetToClinic(clinic, matchedPreset.id, false);
    }

    if (user.role !== "admin") {
      user.clinic_id = clinic.id;
      user.role = "owner";
    }
    db.audit(user.username, "clinic.self_onboarded", clinic.id, clinic.id);
    await persistState();
    res.status(201).json(clinicDict(clinic));
  }),
);

// Clinics
app.get(
  "/api/clinics",
  requireAuth,
  wrap((req, res) => {
    const list =
      req.principal!.role === "admin"
        ? db.clinics
        : db.clinics.filter((c) => c.id === req.principal!.clinic_id);
    res.json([...list].sort((a, b) => a.id - b.id).map(clinicDict));
  }),
);

app.post(
  "/api/clinics",
  requireAuth,
  wrap(async (req, res) => {
    adminOnly(req.principal!);
    const b = req.body || {};
    const clinic: Clinic = {
      id: db.nextId("clinics"),
      name: String(b.name || "").trim(),
      doctor: String(b.doctor || "").trim(),
      phone: String(b.phone || "").trim(),
      address: String(b.address || "").trim(),
      timezone: String(b.timezone || "Asia/Kolkata"),
      fee: Number(b.fee ?? 500),
      schedule: b.schedule || defaultSchedule(),
      services: Array.isArray(b.services) && b.services.length ? b.services : ["General consultation"],
      faqs: Array.isArray(b.faqs) ? b.faqs : [],
      number_id: b.number_id || null,
      // New clinics start paused: automation is switched on from Go-live setup once it is complete.
      enabled: false,
      template_approved: Boolean(b.template_approved),
      reminder_buttons_approved: Boolean(b.reminder_buttons_approved),
      plan: String(b.plan || "Pilot"),
      monthly_fee: Number(b.monthly_fee ?? 4999),
      monthly_limit: Number(b.monthly_limit ?? 2000),
      pilot_end: b.pilot_end ?? null,
      followup_hours: 4,
      baseline: null,
      onboarding: {},
      staff_phones: Array.isArray(b.staff_phones)
        ? b.staff_phones.map((p: any) => String(p).trim()).filter(Boolean)
        : [],
      vertical: String(b.vertical || "dental").trim() || "dental",
      google_review_url: sanitizeReviewUrl(b.google_review_url),
      review_requests_enabled: b.review_requests_enabled !== false,
      booking_mode: bookingMode(b.booking_mode) ?? "hybrid",
      token_sessions: defaultTokenSessions(),
      widget_enabled: b.widget_enabled !== false,
      widget_greeting: String(b.widget_greeting || "").trim().slice(0, 300),
    };
    if (!clinic.name || !clinic.doctor || !clinic.phone || !clinic.address) {
      throw new HttpError(422, "Name, doctor, phone, and address are required");
    }
    db.clinics.push(clinic);
    ensureCatalog(clinic);
    db.audit(req.principal!.username, "clinic.created", clinic.id, clinic.id);
    await persistState();
    res.json(clinicDict(clinic));
  }),
);

app.put(
  "/api/clinics/:clinicId",
  requireAuth,
  wrap(async (req, res) => {
    const clinicId = intParam(req.params.clinicId, "clinic_id");
    checkScope(req.principal!, clinicId);
    ownerOrAdmin(req.principal!);
    const clinic = db.clinics.find((c) => c.id === clinicId);
    if (!clinic) throw new HttpError(404, "Clinic not found");

    const previousPlan = planName(clinic.plan);
    const { doctors, services } = ensureCatalog(clinic);
    const b = req.body || {};
    const before = structuredClone(clinic);
    const turningOn = Boolean(b.enabled) && !clinic.enabled;
    const targetPlan = req.principal!.role === "admin" && b.plan ? String(b.plan) : clinic.plan;
    const tempClinic = { ...clinic, plan: targetPlan };
    const limits = limitsFor(tempClinic);
    const activeDoctors = db.doctors.filter((d) => d.clinic_id === clinicId && d.active).length;
    const activeServices = db.services.filter((s) => s.clinic_id === clinicId && s.active).length;
    if (activeDoctors > limits.max_doctors || activeServices > limits.max_services) {
      throw new HttpError(409, "Deactivate catalog items above the target plan limits before downgrading");
    }

    clinic.name = String(b.name ?? clinic.name).trim();
    clinic.doctor = String(b.doctor ?? clinic.doctor).trim();
    clinic.phone = String(b.phone ?? clinic.phone).trim();
    clinic.address = String(b.address ?? clinic.address).trim();
    clinic.timezone = String(b.timezone ?? clinic.timezone);
    clinic.fee = Number(b.fee ?? clinic.fee);
    if (b.schedule) clinic.schedule = b.schedule;
    if (Array.isArray(b.services)) clinic.services = b.services;
    if (Array.isArray(b.faqs)) clinic.faqs = b.faqs;
    if (Array.isArray(b.staff_phones)) {
      clinic.staff_phones = b.staff_phones.map((p: any) => String(p).trim()).filter(Boolean).slice(0, 20);
    }
    if (b.vertical !== undefined) {
      clinic.vertical = String(b.vertical || "dental").trim().slice(0, 40) || "dental";
    }
    if (clinic.business_type && typeof b.staff_label === "string" && b.staff_label.trim()) {
      clinic.staff_label = b.staff_label.trim().slice(0, 40);
    }
    if (b.google_review_url !== undefined) {
      clinic.google_review_url = sanitizeReviewUrl(b.google_review_url);
    }
    if (b.review_requests_enabled !== undefined) {
      clinic.review_requests_enabled = Boolean(b.review_requests_enabled);
    }
    if (b.widget_enabled !== undefined) {
      clinic.widget_enabled = Boolean(b.widget_enabled);
    }
    if (b.widget_greeting !== undefined) {
      clinic.widget_greeting = String(b.widget_greeting || "").trim().slice(0, 300);
    }
    const requestedMode = bookingMode(b.booking_mode);
    if (requestedMode) clinic.booking_mode = requestedMode;
    if (!b.enabled) clinic.enabled = false;
    clinic.template_approved = Boolean(b.template_approved);
    clinic.reminder_buttons_approved = Boolean(b.reminder_buttons_approved);
    if (req.principal!.role === "admin") {
      clinic.number_id = b.number_id || null;
      clinic.plan = targetPlan;
      clinic.monthly_fee = Number(b.monthly_fee ?? clinic.monthly_fee);
      clinic.monthly_limit = Number(b.monthly_limit ?? clinic.monthly_limit);
      clinic.pilot_end = b.pilot_end ?? null;
    }
    if (turningOn) {
      try {
        enableAutomation(clinic, req.principal!.username);
      } catch (err) {
        // Nothing in this save is kept when the checklist refuses it.
        for (const key of Object.keys(clinic)) delete (clinic as unknown as Record<string, unknown>)[key];
        Object.assign(clinic, before);
        throw err;
      }
    }

    if (previousPlan === "Starter") {
      if (doctors[0]) {
        doctors[0].schedule = structuredClone(clinic.schedule);
        doctors[0].name = clinic.doctor;
      }
      if (services[0]) {
        services[0].name = (clinic.services?.[0] || "General consultation").slice(0, 120);
        services[0].fee = clinic.fee;
        services[0].duration = clinic.schedule?.duration || services[0].duration;
      }
    }

    if (!clinic.enabled) pauseClinicAutomation(clinic, req.principal!.username);
    db.audit(req.principal!.username, "clinic.updated", clinic.id, clinic.id);
    await persistState();
    res.json(clinicDict(clinic));
  }),
);

// Users (admin manages all clinics; owner manages staff in their own clinic)
app.get(
  "/api/users",
  requireAuth,
  wrap((req, res) => {
    ownerOrAdmin(req.principal!);
    const list =
      req.principal!.role === "admin"
        ? db.users
        : db.users.filter((u) => u.clinic_id === req.principal!.clinic_id);
    res.json(
      [...list]
        .sort((a, b) => a.id - b.id)
        .map((u) => ({
          id: u.id,
          username: u.username,
          email: u.email || null,
          role: u.role,
          clinic_id: u.clinic_id,
          active: u.active,
        })),
    );
  }),
);

app.post(
  "/api/users",
  requireAuth,
  wrap(async (req, res) => {
    ownerOrAdmin(req.principal!);
    const b = req.body || {};
    const clinicId =
      req.principal!.role === "admin" ? intParam(b.clinic_id, "clinic_id") : req.principal!.clinic_id!;
    checkScope(req.principal!, clinicId);
    if (!db.clinics.some((c) => c.id === clinicId)) {
      throw new HttpError(404, "Clinic not found");
    }
    const email = String(b.email || "").trim().toLowerCase() || null;
    const username = String(b.username || email || "").trim();
    const password = String(b.password || (isClerkEnabled() ? crypto.randomBytes(24).toString("hex") : ""));
    const role = String(b.role || "receptionist");
    if (username.length < 3 || password.length < 16 || !["owner", "receptionist"].includes(role)) {
      throw new HttpError(422, "Valid username, 16+ char password, and role are required");
    }
    if (db.users.some((u) => u.username === username || (email && u.email === email))) {
      throw new HttpError(409, "Username or email already exists");
    }
    const account = {
      id: db.nextId("users"),
      username,
      email,
      clerk_user_id: null,
      password_hash: hashPassword(password),
      role: role as "owner" | "receptionist",
      clinic_id: clinicId,
      active: true,
    };
    db.users.push(account);
    db.audit(req.principal!.username, "user.created", account.id, account.clinic_id);
    await persistState();
    res.json({ id: account.id, username: account.username, email: account.email, role: account.role });
  }),
);

app.post(
  "/api/users/:userId/disable",
  requireAuth,
  wrap(async (req, res) => {
    ownerOrAdmin(req.principal!);
    const userId = intParam(req.params.userId, "user_id");
    if (userId === req.principal!.id) {
      throw new HttpError(409, "Cannot disable your own account");
    }
    const user = db.users.find((u) => u.id === userId);
    if (!user) throw new HttpError(404, "User not found");
    if (req.principal!.role !== "admin" && user.clinic_id !== req.principal!.clinic_id) {
      throw new HttpError(403, "Cannot manage users outside your clinic");
    }
    user.active = false;
    for (const [k, s] of db.sessions.entries()) {
      if (s.user_id === user.id) db.sessions.delete(k);
    }
    db.audit(req.principal!.username, "user.disabled", user.id, user.clinic_id);
    await persistState();
    res.json({ ok: true });
  }),
);

// Entitlements, Doctors, Services
app.get(
  "/api/clinics/:clinicId/entitlements",
  requireAuth,
  wrap((req, res) => {
    const clinicId = intParam(req.params.clinicId, "clinic_id");
    checkScope(req.principal!, clinicId);
    const clinic = db.clinics.find((c) => c.id === clinicId);
    if (!clinic) throw new HttpError(404, "Clinic not found");
    ensureCatalog(clinic);
    const doctors = db.doctors.filter((d) => d.clinic_id === clinicId && d.active).length;
    const services = db.services.filter((s) => s.clinic_id === clinicId && s.active).length;
    res.json({
      plan: planName(clinic.plan),
      limits: limitsFor(clinic),
      usage: { doctors, services },
    });
  }),
);

app.get(
  "/api/doctors",
  requireAuth,
  wrap((req, res) => {
    const clinicId = intParam(req.query.clinic_id, "clinic_id");
    checkScope(req.principal!, clinicId);
    const clinic = db.clinics.find((c) => c.id === clinicId);
    if (!clinic) throw new HttpError(404, "Clinic not found");
    const { doctors } = ensureCatalog(clinic);
    res.json(doctors.map((d) => ({ id: d.id, name: d.name, schedule: d.schedule, active: d.active })));
  }),
);

app.post(
  "/api/clinics/:clinicId/doctors",
  requireAuth,
  wrap(async (req, res) => {
    const clinicId = intParam(req.params.clinicId, "clinic_id");
    checkScope(req.principal!, clinicId);
    ownerOrAdmin(req.principal!);
    const clinic = db.clinics.find((c) => c.id === clinicId);
    if (!clinic) throw new HttpError(404, "Clinic not found");
    ensureCatalog(clinic);
    const cap = limitsFor(clinic).max_doctors;
    const count = db.doctors.filter((d) => d.clinic_id === clinicId && d.active).length;
    if (count >= cap) {
      throw new HttpError(403, `${planName(clinic.plan)} supports up to ${cap} active doctor(s)`);
    }
    const b = req.body || {};
    const doctor = {
      id: db.nextId("doctors"),
      clinic_id: clinicId,
      name: String(b.name || "").trim(),
      schedule: b.schedule || structuredClone(clinic.schedule),
      active: b.active !== false,
    };
    if (doctor.name.length < 2) throw new HttpError(422, "Doctor name is required");
    db.doctors.push(doctor);
    db.audit(req.principal!.username, "doctor.created", doctor.id, clinicId);
    await persistState();
    res.json({ id: doctor.id, name: doctor.name, schedule: doctor.schedule, active: doctor.active });
  }),
);

app.put(
  "/api/doctors/:doctorId",
  requireAuth,
  wrap(async (req, res) => {
    const doctorId = intParam(req.params.doctorId, "doctor_id");
    const doctor = db.doctors.find((d) => d.id === doctorId);
    if (!doctor) throw new HttpError(404, "Doctor not found");
    checkScope(req.principal!, doctor.clinic_id);
    ownerOrAdmin(req.principal!);
    const clinic = db.clinics.find((c) => c.id === doctor.clinic_id)!;
    const b = req.body || {};
    const active = b.active !== false;
    if (active && !doctor.active) {
      const count = db.doctors.filter((d) => d.clinic_id === clinic.id && d.active).length;
      if (count >= limitsFor(clinic).max_doctors) {
        throw new HttpError(403, "Doctor limit for this plan reached");
      }
    }
    doctor.name = String(b.name ?? doctor.name).trim();
    doctor.schedule = b.schedule || doctor.schedule;
    doctor.active = active;
    db.audit(req.principal!.username, "doctor.updated", doctor.id, clinic.id);
    await persistState();
    res.json({ id: doctor.id, name: doctor.name, schedule: doctor.schedule, active: doctor.active });
  }),
);

app.get(
  "/api/services",
  requireAuth,
  wrap((req, res) => {
    const clinicId = intParam(req.query.clinic_id, "clinic_id");
    checkScope(req.principal!, clinicId);
    const clinic = db.clinics.find((c) => c.id === clinicId);
    if (!clinic) throw new HttpError(404, "Clinic not found");
    const { services } = ensureCatalog(clinic);
    res.json(
      services.map((s) => ({ id: s.id, name: s.name, duration: s.duration, fee: s.fee, active: s.active })),
    );
  }),
);

app.post(
  "/api/clinics/:clinicId/services",
  requireAuth,
  wrap(async (req, res) => {
    const clinicId = intParam(req.params.clinicId, "clinic_id");
    checkScope(req.principal!, clinicId);
    ownerOrAdmin(req.principal!);
    const clinic = db.clinics.find((c) => c.id === clinicId);
    if (!clinic) throw new HttpError(404, "Clinic not found");
    ensureCatalog(clinic);
    const cap = limitsFor(clinic).max_services;
    const count = db.services.filter((s) => s.clinic_id === clinicId && s.active).length;
    if (count >= cap) {
      throw new HttpError(403, `${planName(clinic.plan)} supports up to ${cap} active services`);
    }
    const b = req.body || {};
    const service = {
      id: db.nextId("services"),
      clinic_id: clinicId,
      name: String(b.name || "").trim(),
      duration: Number(b.duration || 30),
      fee: Number(b.fee ?? 500),
      active: b.active !== false,
    };
    if (service.name.length < 2) throw new HttpError(422, "Service name is required");
    db.services.push(service);
    db.audit(req.principal!.username, "service.created", service.id, clinicId);
    await persistState();
    res.json({
      id: service.id,
      name: service.name,
      duration: service.duration,
      fee: service.fee,
      active: service.active,
    });
  }),
);

app.put(
  "/api/services/:serviceId",
  requireAuth,
  wrap(async (req, res) => {
    const serviceId = intParam(req.params.serviceId, "service_id");
    const service = db.services.find((s) => s.id === serviceId);
    if (!service) throw new HttpError(404, "Service not found");
    checkScope(req.principal!, service.clinic_id);
    ownerOrAdmin(req.principal!);
    const clinic = db.clinics.find((c) => c.id === service.clinic_id)!;
    const b = req.body || {};
    const active = b.active !== false;
    if (active && !service.active) {
      const count = db.services.filter((s) => s.clinic_id === clinic.id && s.active).length;
      if (count >= limitsFor(clinic).max_services) {
        throw new HttpError(403, "Service limit for this plan reached");
      }
    }
    service.name = String(b.name ?? service.name).trim();
    service.duration = Number(b.duration ?? service.duration);
    service.fee = Number(b.fee ?? service.fee);
    service.active = active;
    db.audit(req.principal!.username, "service.updated", service.id, clinic.id);
    await persistState();
    res.json({
      id: service.id,
      name: service.name,
      duration: service.duration,
      fee: service.fee,
      active: service.active,
    });
  }),
);

// Availability & Appointments
app.get(
  "/api/availability",
  requireAuth,
  wrap((req, res) => {
    const clinicId = intParam(req.query.clinic_id, "clinic_id");
    checkScope(req.principal!, clinicId);
    const clinic = db.clinics.find((c) => c.id === clinicId);
    if (!clinic) throw new HttpError(404, "Clinic not found");
    const day = req.query.day ? parseDateStr(String(req.query.day)).iso : null;
    const doctorId = req.query.doctor_id ? intParam(req.query.doctor_id, "doctor_id") : null;
    const serviceId = req.query.service_id ? intParam(req.query.service_id, "service_id") : null;

    const { doctors, services } = ensureCatalog(clinic);
    const selectedDoctor = doctorId
      ? db.doctors.find((d) => d.id === doctorId)
      : doctors.find((d) => d.active);
    const selectedService = serviceId
      ? db.services.find((s) => s.id === serviceId)
      : services.find((s) => s.active);

    const slots = available(clinic, { targetDate: day, doctorId, serviceId });
    res.json(
      slots.map((s) => ({
        starts: s,
        label: readable(clinic, s),
        iso: toLocalIso(clinic, s),
        doctor_id: selectedDoctor?.id ?? null,
        doctor: selectedDoctor?.name ?? clinic.doctor,
        service_id: selectedService?.id ?? null,
        service: selectedService?.name ?? "Consultation",
        fee: selectedService?.fee ?? clinic.fee,
      })),
    );
  }),
);

// Live day timeline (shows available, 5-min WhatsApp holds, quick-blocked, booked & walk-in priority slots)
app.get(
  "/api/schedule/timeline",
  requireAuth,
  wrap((req, res) => {
    const clinicId = intParam(req.query.clinic_id, "clinic_id");
    checkScope(req.principal!, clinicId);
    const clinic = db.clinics.find((c) => c.id === clinicId);
    if (!clinic) throw new HttpError(404, "Clinic not found");
    const day = req.query.day ? parseDateStr(String(req.query.day)).iso : null;
    const doctorId = req.query.doctor_id ? intParam(req.query.doctor_id, "doctor_id") : null;
    const serviceId = req.query.service_id ? intParam(req.query.service_id, "service_id") : null;
    res.json(dayTimeline(clinic, { targetDate: day, doctorId, serviceId }));
  }),
);

// One-tap reception Quick Block (no patient name/phone required — fill in later when desk is quiet)
app.post(
  "/api/appointments/quick-block",
  requireAuth,
  wrap(async (req, res) => {
    const b = req.body || {};
    const clinicId = intParam(b.clinic_id, "clinic_id");
    checkScope(req.principal!, clinicId);
    const clinic = db.clinics.find((c) => c.id === clinicId);
    if (!clinic) throw new HttpError(404, "Clinic not found");
    if (!b.scheduled_at) {
      throw new HttpError(422, "Slot time is required");
    }
    const kind = b.kind === "phone" ? "Phone call" : "Walk-in";
    const label = String(b.name || "").trim() || `${kind} — quick block`;
    const contact = String(b.contact || "").trim().replace(/^\+/, "");
    const starts = asStamp(String(b.scheduled_at), clinic);
    const doctorId = b.doctor_id ? Number(b.doctor_id) : null;
    const serviceId = b.service_id ? Number(b.service_id) : null;

    const a = book(
      clinic,
      null,
      starts,
      `quick-block:${clinic.id}:${doctorId || 0}:${starts}:${crypto.randomUUID()}`,
      {
        source: "staff",
        name: label,
        contact,
        consent: false,
        doctorId,
        serviceId,
      },
    );
    db.audit(req.principal!.username, "appointment.quick_blocked", a.id, clinic.id);
    await persistState();
    res.status(201).json(apptDict(a, clinic));
  }),
);

app.get(
  "/api/appointments",
  requireAuth,
  wrap((req, res) => {
    const clinicId = intParam(req.query.clinic_id, "clinic_id");
    checkScope(req.principal!, clinicId);
    const clinic = db.clinics.find((c) => c.id === clinicId);
    if (!clinic) throw new HttpError(404, "Clinic not found");
    const list = db.appointments
      .filter((a) => a.clinic_id === clinicId)
      .sort((a, b) => b.starts - a.starts)
      .slice(0, 500);
    res.json(list.map((a) => apptDict(a, clinic)));
  }),
);

app.post(
  "/api/appointments",
  requireAuth,
  wrap(async (req, res) => {
    const b = req.body || {};
    const clinicId = intParam(b.clinic_id, "clinic_id");
    checkScope(req.principal!, clinicId);
    const clinic = db.clinics.find((c) => c.id === clinicId);
    if (!clinic) throw new HttpError(404, "Clinic not found");

    const contact = String(b.contact || "").trim().replace(/^\+/, "");
    const name = String(b.name || "").trim();
    if (!name || !contact || !b.scheduled_at) {
      throw new HttpError(422, "Name, phone, and appointment slot are required");
    }
    const thread =
      db.threads.find((t) => t.clinic_id === clinic.id && t.contact === contact && t.channel === "whatsapp") ||
      null;
    if (b.consent && thread && !thread.opted_out) {
      thread.consent = true;
    }
    const a = book(
      clinic,
      thread,
      asStamp(String(b.scheduled_at), clinic),
      `manual:${clinic.id}:${b.request_key || crypto.randomUUID()}`,
      {
        source: "staff",
        name,
        contact,
        consent: Boolean(b.consent) && !(thread && thread.opted_out),
        doctorId: b.doctor_id ? Number(b.doctor_id) : null,
        serviceId: b.service_id ? Number(b.service_id) : null,
      },
    );
    db.audit(req.principal!.username, "appointment.staff_created", a.id, clinic.id);
    if (thread && !thread.opted_out) {
      const doctor = a.doctor_id ? db.doctors.find((d) => d.id === a.doctor_id) : null;
      const service = a.service_id ? db.services.find((s) => s.id === a.service_id) : null;
      queueReply(
        clinic,
        thread,
        `Appointment #${a.id} confirmed for ${readable(clinic, a.starts)} with ${doctor ? doctor.name : clinic.doctor}, ${service ? service.name : "Consultation"}. Reply CANCEL or STAFF for changes.`,
        `manual-confirm:${a.id}`,
        "staff",
      );
      void runWorkerTick();
    }
    await persistState();
    res.json(apptDict(a, clinic));
  }),
);

app.patch(
  "/api/appointments/:appointmentId",
  requireAuth,
  wrap(async (req, res) => {
    const appointmentId = intParam(req.params.appointmentId, "appointment_id");
    const a = db.appointments.find((x) => x.id === appointmentId);
    if (!a) throw new HttpError(404, "Appointment not found");
    checkScope(req.principal!, a.clinic_id);
    const c = db.clinics.find((x) => x.id === a.clinic_id)!;
    const b = req.body || {};

    if (b.status === "confirmed" && a.status !== "confirmed") {
      throw new HttpError(409, "Create a new booking to reactivate a closed appointment");
    }
    if (b.scheduled_at || b.doctor_id || b.service_id) {
      if (a.status !== "confirmed") {
        throw new HttpError(409, "Only confirmed appointments can be rescheduled");
      }
      const oldStart = a.starts;
      const oldDoctorId = a.doctor_id;
      const oldServiceId = a.service_id;
      const starts = b.scheduled_at ? asStamp(String(b.scheduled_at), c) : a.starts;
      reschedule(
        c,
        a,
        starts,
        b.doctor_id ? Number(b.doctor_id) : null,
        b.service_id ? Number(b.service_id) : null,
      );
      if (oldStart !== a.starts || oldDoctorId !== a.doctor_id || oldServiceId !== a.service_id) {
        offerWaitlistForSlot(c, oldStart, oldDoctorId, oldServiceId, a.source === "demo");
      }
    }
    const prevStatus = a.status;
    if (b.status) {
      if (!["confirmed", "completed", "no_show", "cancelled"].includes(b.status)) {
        throw new HttpError(422, "Invalid status");
      }
      a.status = b.status;
      if (a.status !== "confirmed") cancelReminders(a);
      if (a.status === "cancelled") {
        offerWaitlistForSlot(c, a.starts, a.doctor_id, a.service_id, a.source === "demo");
      }
    }
    if (b.name !== undefined) {
      const nextName = String(b.name || "").trim().slice(0, 120);
      if (!nextName) throw new HttpError(422, "Patient name cannot be empty");
      a.name = nextName;
    }
    if (b.contact !== undefined) {
      a.contact = String(b.contact || "").trim().replace(/^\+/, "").slice(0, 40);
    }
    if (b.paid_amount !== undefined && b.paid_amount !== null) {
      a.paid_amount = Number(b.paid_amount);
    }
    db.audit(req.principal!.username, "appointment.updated", a.id, c.id);
    const thread = a.thread_id ? db.threads.find((t) => t.id === a.thread_id) : null;
    if (thread && thread.channel === "whatsapp" && !thread.opted_out && (b.scheduled_at || b.status === "cancelled")) {
      queueReply(
        c,
        thread,
        `Appointment #${a.id}: ${a.status}, ${readable(c, a.starts)}. Reply STAFF for help.`,
        `update:${a.id}:${crypto.randomUUID()}`,
        "staff",
      );
      void runWorkerTick();
    }
    if (a.status === "completed" && prevStatus !== "completed" && c.review_requests_enabled !== false) {
      const review = triggerPostVisitReview(c, a);
      if (review && a.source !== "demo") {
        void runWorkerTick();
      }
    }
    await persistState();
    res.json(apptDict(a, c));
  }),
);

// Conversations / Threads
app.get(
  "/api/threads",
  requireAuth,
  wrap((req, res) => {
    const clinicId = intParam(req.query.clinic_id, "clinic_id");
    checkScope(req.principal!, clinicId);
    const list = db.threads
      .filter((t) => t.clinic_id === clinicId)
      .sort((a, b) => b.updated - a.updated)
      .slice(0, 200);
    res.json(
      list.map((t) => {
        const last = db.messages
          .filter((m) => m.thread_id === t.id)
          .sort((a, b) => b.id - a.id)[0];
        return {
          id: t.id,
          name: t.name,
          contact: t.contact,
          mode: t.mode,
          channel: t.channel,
          attention: t.attention,
          updated: t.updated,
          consent: t.consent,
          opted_out: t.opted_out,
          last: last ? last.text : "",
        };
      }),
    );
  }),
);

function getScopedThread(threadId: number, user: Principal) {
  const t = db.threads.find((x) => x.id === threadId);
  if (!t) throw new HttpError(404, "Conversation not found");
  checkScope(user, t.clinic_id);
  return t;
}

app.get(
  "/api/threads/:threadId/messages",
  requireAuth,
  wrap((req, res) => {
    const t = getScopedThread(intParam(req.params.threadId, "thread_id"), req.principal!);
    const msgs = db.messages
      .filter((m) => m.thread_id === t.id)
      .sort((a, b) => a.id - b.id)
      .slice(0, 500);
    res.json(
      msgs.map((m) => ({
        id: m.id,
        direction: m.direction,
        text: m.text,
        status: m.status,
        created: m.created,
      })),
    );
  }),
);

app.post(
  "/api/threads/:threadId/takeover",
  requireAuth,
  wrap(async (req, res) => {
    const t = getScopedThread(intParam(req.params.threadId, "thread_id"), req.principal!);
    takeover(t, "Staff handling conversation", req.principal!.username);
    await persistState();
    res.json({ ok: true });
  }),
);

app.post(
  "/api/threads/:threadId/resume",
  requireAuth,
  wrap(async (req, res) => {
    const t = getScopedThread(intParam(req.params.threadId, "thread_id"), req.principal!);
    t.mode = "bot";
    t.state = {};
    t.attention = "";
    t.generation += 1;
    db.audit(req.principal!.username, "conversation.resumed", t.id, t.clinic_id);
    await persistState();
    res.json({ ok: true });
  }),
);

app.post(
  "/api/threads/:threadId/reply",
  requireAuth,
  wrap(async (req, res) => {
    const t = getScopedThread(intParam(req.params.threadId, "thread_id"), req.principal!);
    const text = String(req.body?.text || "").trim();
    if (!text) throw new HttpError(422, "Reply text required");
    if (t.opted_out) throw new HttpError(409, "Patient opted out");
    if (t.channel === "whatsapp" && t.last_inbound < nowSec() - 86400) {
      throw new HttpError(409, "24-hour reply window closed");
    }
    const c = db.clinics.find((x) => x.id === t.clinic_id)!;
    takeover(t, "Staff handling conversation", req.principal!.username);
    queueReply(c, t, text, `staff:${crypto.randomUUID()}`, "staff");
    t.updated = nowSec();
    await persistState();
    void runWorkerTick();
    res.json({ ok: true });
  }),
);

app.delete(
  "/api/threads/:threadId/patient",
  requireAuth,
  wrap(async (req, res) => {
    const t = getScopedThread(intParam(req.params.threadId, "thread_id"), req.principal!);
    ownerOrAdmin(req.principal!);
    const cid = t.clinic_id;
    const contact = t.contact;
    const phone = /^[+\d\s().-]+$/.test(contact) ? contact.replace(/\D/g, "") : "";
    const sameContact = (value: unknown) => typeof value === "string" &&
      (value === contact || (phone && /^[+\d\s().-]+$/.test(value) && phone === value.replace(/\D/g, "")));
    const tids = new Set(db.threads.filter((x) => x.clinic_id === cid && sameContact(x.contact)).map((x) => x.id));
    const forPatient = (x: { clinic_id: number; contact: string; thread_id?: number | null }) =>
      x.clinic_id === cid && (sameContact(x.contact) || (x.thread_id != null && tids.has(x.thread_id)));
    const appointments = db.appointments.filter(forPatient);
    const appointmentIds = new Set(appointments.map((a) => a.id));
    const enquiries = db.enquiries.filter(forPatient);
    const enquiryIds = new Set(enquiries.map((e) => e.id));
    for (const a of appointments) {
      cancelReminders(a);
      a.name = "Deleted patient";
      a.contact = "deleted";
      a.thread_id = null;
      a.consent = false;
    }
    db.jobs = db.jobs.filter(
      (j) => !(j.clinic_id === cid && ((j.thread_id != null && tids.has(j.thread_id)) ||
        (j.appointment_id != null && appointmentIds.has(j.appointment_id)) || sameContact(j.payload?.contact))),
    );
    db.enquiries = db.enquiries.filter((e) => !enquiryIds.has(e.id));
    db.holds = db.holds.filter((h) => !tids.has(h.thread_id));
    db.waitlist = db.waitlist.filter((entry) => !forPatient(entry));
    db.reviews = db.reviews.filter((r) => !forPatient(r) && !(r.clinic_id === cid && appointmentIds.has(r.appointment_id)));
    db.voice_calls = db.voice_calls.filter((call) => !forPatient(call) &&
      !(call.clinic_id === cid && call.enquiry_id != null && enquiryIds.has(call.enquiry_id)));
    db.recall_dispatches = db.recall_dispatches.filter((r) => !forPatient(r) &&
      !(r.clinic_id === cid && r.appointment_id != null && appointmentIds.has(r.appointment_id)));
    for (const token of db.queue_tokens.filter(forPatient)) {
      token.patient_name = "Deleted patient";
      token.contact = "";
      token.notes = "";
      token.thread_id = null;
      if (["waiting", "serving"].includes(token.status)) token.status = "cancelled";
    }
    db.messages = db.messages.filter((m) => !tids.has(m.thread_id));
    db.threads = db.threads.filter((x) => !tids.has(x.id));
    db.audit(req.principal!.username, "patient.erased", t.id, cid);
    await persistState();
    res.json({ ok: true });
  }),
);

// Enquiries & Follow-ups
app.get(
  "/api/enquiries",
  requireAuth,
  wrap((req, res) => {
    const clinicId = intParam(req.query.clinic_id, "clinic_id");
    checkScope(req.principal!, clinicId);
    if (!db.clinics.some((c) => c.id === clinicId)) throw new HttpError(404, "Clinic not found");
    const status = req.query.status ? String(req.query.status) : null;
    const source = req.query.source ? String(req.query.source) : null;
    const assignedTo = req.query.assigned_to ? String(req.query.assigned_to) : null;
    const overdue = String(req.query.overdue || "") === "true";
    const q = req.query.q ? String(req.query.q).trim().toLowerCase() : "";
    const limit = Math.max(1, Math.min(Number(req.query.limit || 200), 500));

    if (status && !(STATUSES as readonly string[]).includes(status)) {
      throw new HttpError(422, "Unknown status");
    }
    if (source && !(SOURCES as readonly string[]).includes(source)) {
      throw new HttpError(422, "Unknown source");
    }

    const now = nowSec();
    const all = db.enquiries.filter((e) => e.clinic_id === clinicId);
    const counts: Record<string, number> = { new: 0, contacted: 0, interested: 0, booked: 0, lost: 0 };
    for (const e of all) counts[e.status] = (counts[e.status] || 0) + 1;
    const overdueCount = all.filter(
      (e) =>
        (OPEN_STATUSES as readonly string[]).includes(e.status) &&
        e.next_followup !== null &&
        e.next_followup <= now,
    ).length;

    let rows = all;
    if (status) rows = rows.filter((e) => e.status === status);
    if (source) rows = rows.filter((e) => e.source === source);
    if (assignedTo === "unassigned") rows = rows.filter((e) => e.assigned_to === null);
    else if (assignedTo) rows = rows.filter((e) => e.assigned_to === assignedTo);
    if (overdue) {
      rows = rows.filter(
        (e) =>
          (OPEN_STATUSES as readonly string[]).includes(e.status) &&
          e.next_followup !== null &&
          e.next_followup <= now,
      );
    }
    if (q) {
      rows = rows.filter((e) => e.name.toLowerCase().includes(q) || e.contact.toLowerCase().includes(q));
    }
    rows = [...rows].sort((a, b) => b.last_activity - a.last_activity).slice(0, limit);

    res.json({
      items: rows.map((e) => asEnquiryDict(e, now)),
      counts,
      overdue: overdueCount,
    });
  }),
);

app.post(
  "/api/enquiries",
  requireAuth,
  wrap(async (req, res) => {
    const b = req.body || {};
    const clinicId = intParam(b.clinic_id, "clinic_id");
    checkScope(req.principal!, clinicId);
    const clinic = db.clinics.find((c) => c.id === clinicId);
    if (!clinic) throw new HttpError(404, "Clinic not found");
    const name = String(b.name || "").trim();
    const contact = String(b.contact || "").trim();
    const source = String(b.source || "phone");
    if (!name || !contact || !(SOURCES as readonly string[]).includes(source)) {
      throw new HttpError(422, "Name, phone, and valid source are required");
    }
    const { enquiry, created } = createManualEnquiry(
      clinic,
      {
        name,
        contact,
        source: source as "whatsapp" | "website" | "phone" | "walk_in",
        service_interest: String(b.service_interest || "").trim(),
        note: String(b.note || "").trim(),
      },
      req.principal!.username,
    );
    db.audit(
      req.principal!.username,
      created ? "enquiry.created" : "enquiry.merged",
      enquiry.id,
      clinic.id,
    );
    await persistState();
    res.json({ ...asEnquiryDict(enquiry), created });
  }),
);

app.patch(
  "/api/enquiries/:enquiryId",
  requireAuth,
  wrap(async (req, res) => {
    const enquiryId = intParam(req.params.enquiryId, "enquiry_id");
    const e = db.enquiries.find((x) => x.id === enquiryId);
    if (!e) throw new HttpError(404, "Enquiry not found");
    checkScope(req.principal!, e.clinic_id);
    const b = req.body || {};
    const actor = req.principal!.username;
    const now = nowSec();

    if ("assigned_to" in b && b.assigned_to !== e.assigned_to) {
      if (b.assigned_to !== null) {
        const assignee = db.users.find(
          (u) =>
            u.username === b.assigned_to &&
            u.active &&
            (u.clinic_id === e.clinic_id || u.role === "admin"),
        );
        if (!assignee) throw new HttpError(422, "Assign to an active user of this clinic");
      }
      addEvent(e, "assigned", `Assigned to ${b.assigned_to || "nobody"}`, actor);
      e.assigned_to = b.assigned_to;
    }
    if (b.service_interest !== undefined && b.service_interest !== null) {
      e.service_interest = String(b.service_interest);
    }
    if (b.status && b.status !== e.status) {
      if (b.status === "booked") {
        throw new HttpError(409, "Create an appointment to mark an enquiry as booked");
      }
      if (!(STATUSES as readonly string[]).includes(b.status)) {
        throw new HttpError(422, "Unknown status");
      }
      addEvent(e, "status", `${e.status} → ${b.status}`, actor);
      e.status = b.status;
      if (b.status === "lost") {
        e.next_followup = null;
      } else if (!("next_followup" in b) && e.next_followup && e.next_followup <= now) {
        e.next_followup = null;
      }
    }
    if ("next_followup" in b) {
      e.next_followup = ["booked", "lost"].includes(e.status)
        ? null
        : b.next_followup === null
          ? null
          : Number(b.next_followup);
    }
    e.last_activity = now;
    db.audit(actor, "enquiry.updated", e.id, e.clinic_id);
    await persistState();
    res.json(asEnquiryDict(e, now));
  }),
);

app.post(
  "/api/enquiries/:enquiryId/notes",
  requireAuth,
  wrap(async (req, res) => {
    const enquiryId = intParam(req.params.enquiryId, "enquiry_id");
    const e = db.enquiries.find((x) => x.id === enquiryId);
    if (!e) throw new HttpError(404, "Enquiry not found");
    checkScope(req.principal!, e.clinic_id);
    const text = String(req.body?.text || "").trim();
    if (!text) throw new HttpError(422, "Note text is required");
    addEvent(e, "note", text, req.principal!.username);
    e.last_activity = nowSec();
    db.audit(req.principal!.username, "enquiry.note_added", e.id, e.clinic_id);
    await persistState();
    res.json(asEnquiryDict(e));
  }),
);

app.get(
  "/api/followups",
  requireAuth,
  wrap((req, res) => {
    const clinicId = intParam(req.query.clinic_id, "clinic_id");
    checkScope(req.principal!, clinicId);
    const clinic = db.clinics.find((c) => c.id === clinicId);
    if (!clinic) throw new HttpError(404, "Clinic not found");
    res.json(followupQueue(clinic));
  }),
);

app.post(
  "/api/enquiries/:enquiryId/followup",
  requireAuth,
  wrap(async (req, res) => {
    const enquiryId = intParam(req.params.enquiryId, "enquiry_id");
    const e = db.enquiries.find((x) => x.id === enquiryId);
    if (!e) throw new HttpError(404, "Enquiry not found");
    checkScope(req.principal!, e.clinic_id);
    const clinic = db.clinics.find((c) => c.id === e.clinic_id)!;
    const b = req.body || {};
    applyFollowup(
      clinic,
      e,
      String(b.outcome || ""),
      b.next_in_days !== undefined && b.next_in_days !== null ? Number(b.next_in_days) : null,
      String(b.note || "").trim(),
      req.principal!.username,
    );
    await persistState();
    res.json(asEnquiryDict(e));
  }),
);

app.put(
  "/api/clinics/:clinicId/followup-settings",
  requireAuth,
  wrap(async (req, res) => {
    const clinicId = intParam(req.params.clinicId, "clinic_id");
    checkScope(req.principal!, clinicId);
    ownerOrAdmin(req.principal!);
    const clinic = db.clinics.find((c) => c.id === clinicId);
    if (!clinic) throw new HttpError(404, "Clinic not found");
    const hours = Number(req.body?.hours);
    if (!Number.isFinite(hours) || hours < 1 || hours > 168) {
      throw new HttpError(422, "Hours must be between 1 and 168");
    }
    clinic.followup_hours = Math.round(hours);
    db.audit(req.principal!.username, "clinic.followup_hours_set", clinic.id, clinic.id);
    await persistState();
    res.json({ followup_hours: clinic.followup_hours });
  }),
);

// Waitlist
app.get(
  "/api/waitlist",
  requireAuth,
  wrap((req, res) => {
    const clinicId = intParam(req.query.clinic_id, "clinic_id");
    checkScope(req.principal!, clinicId);
    const clinic = db.clinics.find((c) => c.id === clinicId);
    if (!clinic) throw new HttpError(404, "Clinic not found");
    if (!limitsFor(clinic).waitlist) {
      throw new HttpError(403, "Waitlist is available on the Growth plan");
    }
    const list = db.waitlist
      .filter((e) => e.clinic_id === clinicId)
      .sort((a, b) => b.created - a.created)
      .slice(0, 500);
    res.json(
      list.map((entry) => ({
        id: entry.id,
        name: entry.name,
        contact: entry.contact,
        status: entry.status,
        created: entry.created,
        expires: entry.expires,
        offered_starts: entry.offered_starts,
        doctor:
          (entry.offered_doctor_id && db.doctors.find((d) => d.id === entry.offered_doctor_id)?.name) ||
          "Any doctor",
        service:
          (entry.offered_service_id && db.services.find((s) => s.id === entry.offered_service_id)?.name) ||
          "Any service",
      })),
    );
  }),
);

app.post(
  "/api/waitlist/:entryId/cancel",
  requireAuth,
  wrap(async (req, res) => {
    const entryId = intParam(req.params.entryId, "entry_id");
    const entry = db.waitlist.find((e) => e.id === entryId);
    if (!entry) throw new HttpError(404, "Waitlist entry not found");
    checkScope(req.principal!, entry.clinic_id);
    const clinic = db.clinics.find((c) => c.id === entry.clinic_id)!;
    const released =
      entry.status === "offered" && entry.offered_starts
        ? ([entry.offered_starts, entry.offered_doctor_id, entry.offered_service_id] as const)
        : null;
    entry.status = "cancelled";
    entry.expires = null;
    db.audit(req.principal!.username, "waitlist.cancelled", entry.id, clinic.id);
    if (released) {
      offerWaitlistForSlot(clinic, released[0], released[1], released[2]);
    }
    await persistState();
    res.json({ ok: true });
  }),
);

// Demo conversation
app.post(
  "/api/demo/message",
  requireAuth,
  wrap(async (req, res) => {
    if (APP_MODE === "production") {
      throw new HttpError(404, "Demo disabled in production");
    }
    const b = req.body || {};
    const clinicId = intParam(b.clinic_id, "clinic_id");
    checkScope(req.principal!, clinicId);
    const clinic = db.clinics.find((c) => c.id === clinicId);
    if (!clinic) throw new HttpError(404, "Clinic not found");
    const contact = String(b.contact || "").trim();
    const name = String(b.name || "Demo patient").trim();
    const text = String(b.text || "").trim();
    if (!contact || !text) throw new HttpError(422, "Contact and message text are required");
    const { thread, reply } = inbound(clinic, contact, name, text, crypto.randomUUID(), { channel: "demo" });
    await persistState();
    res.json({ thread_id: thread.id, reply, mode: thread.mode, state: thread.state });
  }),
);

// Kapso WhatsApp webhook: Meta-format (kind=meta) or Kapso event format (what sandbox numbers send)
app.post(
  "/webhooks/kapso/:clinicId",
  wrap(async (req, res) => {
    const clinicId = intParam(req.params.clinicId, "clinic_id");
    const raw = req.rawBody || Buffer.from(JSON.stringify(req.body || {}), "utf8");
    const sig = String(req.headers["x-webhook-signature"] || "");
    if (!verifyKapsoSignature(raw, sig)) {
      throw new HttpError(401, "Invalid signature");
    }
    const body = req.body;
    const kind = webhookPayloadKind(body);
    if (!kind) {
      throw new HttpError(
        422,
        "Unrecognised webhook payload: register a Kapso kind=meta webhook (recommended) or a Kapso event webhook",
      );
    }
    if (kapsoSandbox && kind !== "kapso") {
      throw new HttpError(422, "The sandbox requires a Kapso event webhook");
    }
    const records =
      kind === "meta"
        ? normalizeMetaPayload(body)
        : normalizeKapsoPayload(body, String(req.headers["x-webhook-event"] || ""));
    const rawIdem = String(req.headers["x-idempotency-key"] || "") || crypto.createHash("sha256").update(raw).digest("hex");
    const deliveryKey = crypto.createHash("sha256").update(`${clinicId}:${rawIdem}`).digest("hex");

    const clinic = db.clinics.find((c) => c.id === clinicId);
    if (!clinic || !clinic.number_id || (kapsoSandbox && clinic !== db.clinics[0])) {
      throw new HttpError(404, "Clinic number not configured");
    }
    if (records.length > 100) {
      throw new HttpError(422, "Too many events in one delivery");
    }
    const now = nowSec();
    const rank: Record<string, number> = {
      queued: 0,
      accepted: 1,
      sent: 2,
      delivered: 3,
      read: 4,
      failed: -1,
    };

    for (const r of records) {
      if (r.number_id !== clinic.number_id) {
        throw new HttpError(403, "Webhook number does not match clinic");
      }
      if (!r.provider_id) {
        throw new HttpError(422, "Message id required");
      }
      if (r.type === "inbound" && !r.contact) {
        throw new HttpError(422, "Sender identity required");
      }
    }
    const eligible = kapsoSandbox
      ? records.filter((record) => record.type === "status" || record.contact === kapsoSandbox.tester)
      : records;
    if (records.length && !eligible.length) {
      return res.json({ ok: true, accepted: 0 });
    }
    if (db.deliveries.has(deliveryKey)) {
      // A previous request may have queued the delivery in memory and then failed to save it.
      await persistState();
      return res.json({ ok: true, duplicate: true });
    }
    for (const r of eligible) {
      if (r.type === "inbound") {
        const jobKey = `inbound:${clinic.id}:${r.provider_id}`;
        const existsJob = db.jobs.some((j) => j.key === jobKey);
        const existsMsg = db.messages.some((m) => m.provider_id === r.provider_id);
        if (!existsJob && !existsMsg) {
          db.jobs.push({
            id: db.nextId("jobs"),
            clinic_id: clinic.id,
            thread_id: null,
            appointment_id: null,
            key: jobKey,
            kind: "inbound",
            status: "pending",
            attempts: 0,
            due: now,
            error: "",
            message_id: null,
            payload: r,
            created: now,
          });
        }
      } else if (["sent", "delivered", "read", "failed"].includes(r.status)) {
        const msg = db.messages.find((m) => {
          if (m.provider_id !== r.provider_id) return false;
          const th = db.threads.find((t) => t.id === m.thread_id);
          return th?.clinic_id === clinicId;
        });
        if (msg) {
          if (
            (r.status === "failed" && !["delivered", "read"].includes(msg.status)) ||
            (rank[r.status] ?? 0) > (rank[msg.status] ?? 0)
          ) {
            msg.status = r.status;
          }
          for (const job of db.jobs.filter((j) => j.message_id === msg.id)) {
            job.status = msg.status;
            if (msg.status === "failed") {
              job.error = "Provider reported delivery failure";
              const th = db.threads.find((t) => t.id === msg.thread_id);
              if (th) th.attention = job.error;
            }
          }
        }
      }
    }

    db.deliveries.add(deliveryKey);
    await persistState();
    void runWorkerTick();
    res.json({ ok: true, accepted: eligible.length });
  }),
);

// Jobs
app.get(
  "/api/jobs",
  requireAuth,
  wrap((req, res) => {
    const clinicId = intParam(req.query.clinic_id, "clinic_id");
    checkScope(req.principal!, clinicId);
    res.json(
      db.jobs
        .filter((j) => j.clinic_id === clinicId)
        .sort((a, b) => b.id - a.id)
        .slice(0, 200)
        .map((j) => ({
          id: j.id,
          kind: j.kind,
          status: j.status,
          attempts: j.attempts,
          due: j.due,
          error: j.error,
          thread_id: j.thread_id,
        })),
    );
  }),
);

app.post(
  "/api/jobs/:jobId/retry",
  requireAuth,
  wrap(async (req, res) => {
    const jobId = intParam(req.params.jobId, "job_id");
    const job = db.jobs.find((j) => j.id === jobId);
    if (!job) throw new HttpError(404, "Job not found");
    checkScope(req.principal!, job.clinic_id);
    if (!["failed", "uncertain"].includes(job.status)) {
      throw new HttpError(409, "Job is not failed or uncertain");
    }
    if (job.status === "uncertain" && !req.body?.reviewed_provider_logs) {
      throw new HttpError(
        409,
        "Review provider logs and acknowledge the send did not succeed before retrying",
      );
    }
    job.status = "pending";
    job.due = nowSec();
    job.attempts = 0;
    job.error = "";
    db.audit(req.principal!.username, "job.retry", job.id, job.clinic_id);
    await persistState();
    void runWorkerTick();
    res.json({ ok: true });
  }),
);

// Overview & Performance Reports
app.get(
  "/api/reports",
  requireAuth,
  wrap((req, res) => {
    const clinicId = intParam(req.query.clinic_id, "clinic_id");
    checkScope(req.principal!, clinicId);
    const c = db.clinics.find((x) => x.id === clinicId);
    if (!c) throw new HttpError(404, "Clinic not found");
    const appts = db.appointments.filter((a) => a.clinic_id === clinicId && a.source !== "demo");
    const today = localParts(c.timezone, nowSec()).dateStr;
    const threads = db.threads.filter((t) => t.clinic_id === clinicId && t.channel !== "demo");
    const now = new Date();
    const monthStart = Math.floor(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0) / 1000);
    const usage = db.jobs.filter(
      (j) =>
        j.clinic_id === clinicId &&
        ["outbound", "reminder"].includes(j.kind) &&
        ["accepted", "sent", "delivered", "read", "uncertain"].includes(j.status) &&
        j.created >= monthStart,
    ).length;

    res.json({
      enquiries: threads.length,
      booked: appts.length,
      attended: appts.filter((a) => a.status === "completed").length,
      no_shows: appts.filter((a) => a.status === "no_show").length,
      today: appts.filter((a) => a.status === "confirmed" && localParts(c.timezone, a.starts).dateStr === today).length,
      needs_attention: threads.filter((t) => Boolean(t.attention)).length,
      recorded_payments: appts.reduce((sum, a) => sum + (a.paid_amount || 0), 0),
      estimated_booking_value: appts
        .filter((a) => ["confirmed", "completed"].includes(a.status))
        .reduce((sum, a) => sum + (a.service_id ? a.service_fee : c.fee), 0),
      monthly_messages: usage,
      monthly_limit: c.monthly_limit,
      definition:
        "Operational totals across all retained live data. Bookings include staff bookings; payments are staff recorded, not payment-gateway verified. No incremental revenue claim.",
    });
  }),
);

app.get(
  "/api/reports/performance",
  requireAuth,
  wrap((req, res) => {
    const clinicId = intParam(req.query.clinic_id, "clinic_id");
    checkScope(req.principal!, clinicId);
    const c = db.clinics.find((x) => x.id === clinicId);
    if (!c) throw new HttpError(404, "Clinic not found");
    const period = String(req.query.period || "30d");
    const start = req.query.start ? String(req.query.start) : null;
    const end = req.query.end ? String(req.query.end) : null;
    const window = resolvePeriod(c, period, start, end);
    res.json(performanceReport(c, window));
  }),
);

app.get(
  "/api/reports/export",
  requireAuth,
  wrap((req, res) => {
    const clinicId = intParam(req.query.clinic_id, "clinic_id");
    checkScope(req.principal!, clinicId);
    const c = db.clinics.find((x) => x.id === clinicId);
    if (!c) throw new HttpError(404, "Clinic not found");
    const period = String(req.query.period || "30d");
    const start = req.query.start ? String(req.query.start) : null;
    const end = req.query.end ? String(req.query.end) : null;
    const window = resolvePeriod(c, period, start, end);
    const data = performanceReport(c, window);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="jyutrix-report-${data.period.key}.csv"`);
    res.send(exportPerformanceCsv(data, c.name));
  }),
);

app.put(
  "/api/clinics/:clinicId/baseline",
  requireAuth,
  wrap(async (req, res) => {
    const clinicId = intParam(req.params.clinicId, "clinic_id");
    checkScope(req.principal!, clinicId);
    ownerOrAdmin(req.principal!);
    const c = db.clinics.find((x) => x.id === clinicId);
    if (!c) throw new HttpError(404, "Clinic not found");
    const b = req.body || {};
    c.baseline = {
      enquiries_per_week: b.enquiries_per_week ?? null,
      bookings_per_week: b.bookings_per_week ?? null,
      no_show_percent: b.no_show_percent ?? null,
      set_on: nowSec(),
    };
    db.audit(req.principal!.username, "clinic.baseline_set", c.id, c.id);
    await persistState();
    res.json(c.baseline);
  }),
);

// Readiness / Go-live setup
app.get(
  "/api/clinics/:clinicId/readiness",
  requireAuth,
  wrap((req, res) => {
    const clinicId = intParam(req.params.clinicId, "clinic_id");
    checkScope(req.principal!, clinicId);
    const c = db.clinics.find((x) => x.id === clinicId);
    if (!c) throw new HttpError(404, "Clinic not found");
    res.json(computeReadiness(c));
  }),
);

app.put(
  "/api/clinics/:clinicId/onboarding/:key",
  requireAuth,
  wrap(async (req, res) => {
    const clinicId = intParam(req.params.clinicId, "clinic_id");
    checkScope(req.principal!, clinicId);
    ownerOrAdmin(req.principal!);
    const c = db.clinics.find((x) => x.id === clinicId);
    if (!c) throw new HttpError(404, "Clinic not found");
    setSignoff(c, String(req.params.key), Boolean(req.body?.done), req.principal!.username);
    await persistState();
    res.json(computeReadiness(c));
  }),
);

app.post(
  "/api/clinics/:clinicId/enable-automation",
  requireAuth,
  wrap(async (req, res) => {
    const clinicId = intParam(req.params.clinicId, "clinic_id");
    checkScope(req.principal!, clinicId);
    ownerOrAdmin(req.principal!);
    const c = db.clinics.find((x) => x.id === clinicId);
    if (!c) throw new HttpError(404, "Clinic not found");
    enableAutomation(c, req.principal!.username);
    await persistState();
    res.json(computeReadiness(c));
  }),
);

function pauseClinicAutomation(clinic: Clinic, actor: string): void {
  clinic.enabled = false;
  cancelPausedSends(clinic.id);
  for (const thread of db.threads) {
    if (thread.clinic_id === clinic.id && thread.channel === "whatsapp" && thread.mode === "bot") {
      takeover(thread, "Clinic automation paused", actor);
    }
  }
}

app.post(
  "/api/clinics/:clinicId/pause-automation",
  requireAuth,
  wrap(async (req, res) => {
    const clinicId = intParam(req.params.clinicId, "clinic_id");
    checkScope(req.principal!, clinicId);
    ownerOrAdmin(req.principal!);
    const clinic = db.clinics.find((c) => c.id === clinicId);
    if (!clinic) throw new HttpError(404, "Clinic not found");
    pauseClinicAutomation(clinic, req.principal!.username);
    db.audit(req.principal!.username, "automation.paused", clinic.id, clinic.id);
    await persistState();
    res.json(computeReadiness(clinic));
  }),
);

// Vertical Service Presets (1-click specialty catalogs)
app.get(
  "/api/vertical-presets",
  requireAuth,
  wrap((_req, res) => {
    res.json(VERTICAL_PRESETS);
  }),
);

app.post(
  "/api/clinics/:clinicId/apply-preset",
  requireAuth,
  wrap(async (req, res) => {
    const clinicId = intParam(req.params.clinicId, "clinic_id");
    checkScope(req.principal!, clinicId);
    ownerOrAdmin(req.principal!);
    const clinic = db.clinics.find((c) => c.id === clinicId);
    if (!clinic) throw new HttpError(404, "Clinic not found");
    const presetId = String(req.body?.preset_id || "").trim();
    const replaceFaqs = Boolean(req.body?.replace_faqs);
    const { preset, addedServices, skippedCap } = applyPresetToClinic(clinic, presetId, replaceFaqs);
    db.audit(req.principal!.username, "clinic.preset_applied", preset.id, clinicId);
    await persistState();
    res.json({
      preset: preset.id,
      label: preset.label,
      added_services: addedServices,
      skipped_due_to_plan_cap: skippedCap,
      clinic: clinicDict(clinic),
      services: db.services.filter((s) => s.clinic_id === clinicId),
    });
  }),
);

// Post-visit Reviews & Reputation Manager
app.get(
  "/api/reviews",
  requireAuth,
  wrap((req, res) => {
    const clinicId = intParam(req.query.clinic_id, "clinic_id");
    checkScope(req.principal!, clinicId);
    const clinic = db.clinics.find((c) => c.id === clinicId);
    if (!clinic) throw new HttpError(404, "Clinic not found");
    const items = db.reviews
      .filter((r) => r.clinic_id === clinicId)
      .sort((a, b) => b.created - a.created);
    const rated = items.filter((r) => typeof r.rating === "number");
    const avg = rated.length
      ? Number((rated.reduce((sum, r) => sum + (r.rating || 0), 0) / rated.length).toFixed(1))
      : null;
    res.json({
      google_review_url: clinic.google_review_url || null,
      review_requests_enabled: clinic.review_requests_enabled !== false,
      summary: {
        total: items.length,
        responses: rated.length,
        pending: items.filter((r) => r.status === "requested").length,
        average_rating: avg,
        happy_links_sent: items.filter((r) => r.status === "happy_link_sent").length,
        escalated: items.filter((r) => r.status === "escalated").length,
      },
      items,
    });
  }),
);

// Read-only Owner Reporting Copilot (deterministic, clinic-scoped, zero arbitrary SQL)
app.post(
  "/api/copilot/query",
  requireAuth,
  wrap((req, res) => {
    ownerOrAdmin(req.principal!);
    const clinicId = intParam(req.body?.clinic_id, "clinic_id");
    checkScope(req.principal!, clinicId);
    const clinic = db.clinics.find((c) => c.id === clinicId);
    if (!clinic) throw new HttpError(404, "Clinic not found");
    const question = String(req.body?.question || "").trim();
    if (!question || question.length > 400) {
      throw new HttpError(422, "Ask a question between 1 and 400 characters");
    }
    const result = answerCopilotQuestion(clinic, question);
    db.audit(req.principal!.username, "copilot.queried", result.intent, clinic.id);
    res.json(result);
  }),
);

function verifyVoiceBearer(req: Request): void {
  if (!VOICE_TOOL_KEY) {
    throw new HttpError(503, "Voice tool API key is not configured on this server");
  }
  const authHeader = String(req.headers.authorization || "");
  const presented = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  const a = Buffer.from(presented, "utf8");
  const b = Buffer.from(VOICE_TOOL_KEY, "utf8");
  if (!presented || a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    throw new HttpError(401, "Invalid voice tool authorization key");
  }
}

// Inbound AI Voice Receptionist Tool API (docs/VOICE.md — Vapi / Bolna / Plivo)
app.post(
  "/api/voice/tools",
  wrap(async (req, res) => {
    verifyVoiceBearer(req);

    const body = req.body || {};
    const action = String(body.action || "").trim().toLowerCase();
    const clinicId = intParam(body.clinic_id, "clinic_id");
    const clinic = db.clinics.find((c) => c.id === clinicId);
    if (!clinic) throw new HttpError(404, "Clinic not found");
    const catalog = ensureCatalog(clinic);

    if (action === "info") {
      res.json({
        clinic_id: clinic.id,
        name: clinic.name,
        doctor: clinic.doctor,
        phone: clinic.phone,
        address: clinic.address,
        timezone: clinic.timezone,
        fee: clinic.fee,
        schedule: clinic.schedule,
        doctors: catalog.doctors.filter((d) => d.active).map((d) => ({ id: d.id, name: d.name })),
        services: catalog.services
          .filter((s) => s.active)
          .map((s) => ({ id: s.id, name: s.name, duration: s.duration, fee: s.fee })),
        faqs: clinic.faqs,
        policy:
          "Read-only approved clinic facts. Do not give medical advice and never cancel or reschedule bookings over unauthenticated phone calls.",
      });
      return;
    }

    if (action === "availability") {
      const targetDate = body.date ? parseDateStr(String(body.date)).iso : localParts(clinic.timezone, nowSec()).dateStr;
      const doctor = body.doctor_id
        ? catalog.doctors.find((d) => d.id === Number(body.doctor_id) && d.active) || defaultDoctor(clinic)
        : defaultDoctor(clinic);
      const service = body.service_id
        ? catalog.services.find((s) => s.id === Number(body.service_id) && s.active) || defaultService(clinic)
        : defaultService(clinic);
      const slots = available(clinic, {
        targetDate,
        count: 6,
        doctorId: doctor?.id ?? null,
        serviceId: service?.id ?? null,
      });
      res.json({
        clinic_id: clinic.id,
        timezone: clinic.timezone,
        date: targetDate,
        doctor: doctor?.name || clinic.doctor,
        service: service?.name || "Consultation",
        slots: slots.map((s) => ({
          starts: s,
          iso: toLocalIso(clinic, s),
          label: readable(clinic, s),
        })),
      });
      return;
    }

    if (action === "request") {
      const callId = String(body.call_id || "").trim().slice(0, 120);
      const contact = String(body.contact || "").replace(/\D/g, "").slice(0, 20);
      const name = String(body.name || "").trim().slice(0, 120);
      const note = String(body.note || "").trim().slice(0, 500);
      if (callId.length < 3 || contact.length < 7 || name.length < 2) {
        throw new HttpError(422, "call_id, valid phone contact, and patient name are required");
      }

      const idempotencyKey = `voice:${clinic.id}:${callId}`;
      const existingMsg = db.messages.find((m) => m.provider_id === idempotencyKey);
      if (existingMsg) {
        const existingEnquiry = db.enquiries.find(
          (e) => e.clinic_id === clinic.id && e.thread_id === existingMsg.thread_id,
        );
        res.json({
          status: "pending_staff_confirmation",
          duplicate: true,
          call_id: callId,
          thread_id: existingMsg.thread_id,
          enquiry_id: existingEnquiry?.id ?? null,
          slot_held: false,
          hold_expires: null,
          message: "Voice request already logged for clinic staff confirmation.",
        });
        return;
      }

      const thread = getThread(clinic, contact, name, "whatsapp");
      thread.name = name;
      thread.updated = nowSec();

      const doctor = body.doctor_id
        ? catalog.doctors.find((d) => d.id === Number(body.doctor_id) && d.active) || defaultDoctor(clinic)
        : defaultDoctor(clinic);
      const service = body.service_id
        ? catalog.services.find((s) => s.id === Number(body.service_id) && s.active) || defaultService(clinic)
        : defaultService(clinic);

      let requestedStarts: number | null = null;
      let requestedLabel = "";
      if (body.scheduled_at) {
        try {
          requestedStarts = asStamp(String(body.scheduled_at), clinic);
          requestedLabel = readable(clinic, requestedStarts);
        } catch {
          requestedStarts = null;
        }
      }

      const summaryText = `[AI Voice Receptionist · Call ${callId}] Caller ${name} (${contact}) requested ${
        requestedLabel ? `slot ${requestedLabel}` : "an appointment callback"
      }.${note ? ` Notes: ${note}` : ""}`;
      db.messages.push({
        id: db.nextId("messages"),
        thread_id: thread.id,
        direction: "in",
        text: summaryText,
        provider_id: idempotencyKey,
        status: "received",
        created: nowSec(),
      });

      const { enquiry } = createManualEnquiry(
        clinic,
        {
          name,
          contact,
          source: "phone",
          service_interest: note || (requestedLabel ? `Voice request: ${requestedLabel}` : "Inbound AI voice call"),
          note: summaryText,
        },
        "voice_ai",
      );
      enquiry.thread_id = thread.id;

      takeover(
        thread,
        `Voice AI call request${requestedLabel ? ` (${requestedLabel})` : ""} — staff confirmation required`,
        "voice_ai",
      );

      let holdExpires: number | null = null;
      if (requestedStarts !== null) {
        try {
          const hold = createSlotHold(clinic, thread, requestedStarts, doctor?.id ?? null, service?.id ?? null);
          holdExpires = hold.expires;
        } catch {
          holdExpires = null;
        }
      }

      db.audit("voice_ai", "voice.request_created", callId, clinic.id);
      await persistState();

      res.status(201).json({
        status: "pending_staff_confirmation",
        duplicate: false,
        call_id: callId,
        thread_id: thread.id,
        enquiry_id: enquiry.id,
        slot_held: Boolean(holdExpires),
        hold_expires: holdExpires,
        message:
          "Request logged in clinic inbox and enquiries for staff confirmation. Nothing is confirmed until reception approves.",
      });
      return;
    }

    throw new HttpError(422, "Unsupported action; use info, availability, or request");
  }),
);

// Voice Call-Ended Metering Webhook (Vapi end-of-call-report, Bolna, Plivo, Retell)
app.post(
  "/api/voice/webhook",
  wrap(async (req, res) => {
    verifyVoiceBearer(req);
    const normalized = normalizeVoiceWebhookPayload(req.body || {});
    const clinic = db.clinics.find((c) => c.id === normalized.clinic_id);
    if (!clinic) throw new HttpError(404, "Clinic not found");
    const result = recordVoiceCall(clinic, normalized);
    await persistState();
    res.status(result.created ? 201 : 200).json(result);
  }),
);

// Voice Minute Usage & Call Log Dashboard
app.get(
  "/api/voice/calls",
  requireAuth,
  wrap((req, res) => {
    const clinicId = intParam(req.query.clinic_id, "clinic_id");
    checkScope(req.principal!, clinicId);
    const clinic = db.clinics.find((c) => c.id === clinicId);
    if (!clinic) throw new HttpError(404, "Clinic not found");
    const calls = db.voice_calls
      .filter((c) => c.clinic_id === clinicId)
      .sort((a, b) => b.created - a.created)
      .slice(0, 100);
    res.json({
      usage: voiceUsageForMonth(clinic),
      packs: VOICE_PACKS,
      calls,
    });
  }),
);

app.put(
  "/api/clinics/:clinicId/voice-pack",
  requireAuth,
  wrap(async (req, res) => {
    const clinicId = intParam(req.params.clinicId, "clinic_id");
    checkScope(req.principal!, clinicId);
    ownerOrAdmin(req.principal!);
    const clinic = db.clinics.find((c) => c.id === clinicId);
    if (!clinic) throw new HttpError(404, "Clinic not found");
    const b = req.body || {};
    const packId = String(b.voice_pack || clinic.voice_pack || "none");
    const spec = VOICE_PACKS.find((p) => p.id === packId);
    if (!spec) {
      throw new HttpError(422, "Invalid voice_pack; choose none, starter_100, growth_300, or pro_500");
    }
    clinic.voice_pack = spec.id;
    clinic.voice_minutes_included =
      b.voice_minutes_included !== undefined && req.principal!.role === "admin"
        ? Math.max(0, Math.min(100000, Math.round(Number(b.voice_minutes_included))))
        : spec.minutes;
    if (b.voice_extra_rate !== undefined && req.principal!.role === "admin") {
      clinic.voice_extra_rate = Math.max(0, Math.min(500, Number(b.voice_extra_rate)));
    } else if (clinic.voice_extra_rate === undefined) {
      clinic.voice_extra_rate = spec.extra_rate;
    }
    if (b.voice_cost_per_min !== undefined && req.principal!.role === "admin") {
      clinic.voice_cost_per_min = Math.max(0, Math.min(500, Number(b.voice_cost_per_min)));
    }
    if (b.voice_alert_threshold_pct !== undefined) {
      clinic.voice_alert_threshold_pct = Math.max(
        50,
        Math.min(99, Math.round(Number(b.voice_alert_threshold_pct))),
      );
    }
    db.audit(req.principal!.username, "clinic.voice_pack_updated", `${spec.id} (${clinic.voice_minutes_included}m)`, clinicId);
    await persistState();
    res.json({
      clinic: clinicDict(clinic),
      usage: voiceUsageForMonth(clinic),
    });
  }),
);

// Demo-only simulated AI voice call for testing minute metering & transcripts
app.post(
  "/api/voice/simulate",
  requireAuth,
  wrap(async (req, res) => {
    if (APP_MODE === "production") {
      throw new HttpError(404, "Voice simulation is disabled in production");
    }
    ownerOrAdmin(req.principal!);
    const b = req.body || {};
    const clinicId = intParam(b.clinic_id, "clinic_id");
    checkScope(req.principal!, clinicId);
    const clinic = db.clinics.find((c) => c.id === clinicId);
    if (!clinic) throw new HttpError(404, "Clinic not found");
    const now = nowSec();
    const duration = Math.max(15, Math.min(3600, Math.round(Number(b.duration_seconds) || 135)));
    const direction = b.direction === "outbound" ? "outbound" : "inbound";
    const outcome = ["booking_requested", "info_answered", "transferred", "missed", "voicemail", "reminder_confirmed"].includes(
      String(b.outcome || ""),
    )
      ? String(b.outcome)
      : direction === "outbound"
        ? "reminder_confirmed"
        : "booking_requested";
    const callerName = String(b.caller_name || (direction === "outbound" ? "Meera Nair" : "Ravi Teja")).trim().slice(0, 120);
    const contact = String(b.contact || "919848055443").replace(/\D/g, "").slice(0, 20);
    const normalized = normalizeVoiceWebhookPayload({
      clinic_id: clinic.id,
      call_id: `sim-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      direction,
      provider: "demo",
      caller_name: callerName,
      contact,
      duration_seconds: duration,
      outcome,
      summary:
        String(b.summary || "").trim() ||
        (direction === "outbound"
          ? `Outbound confirmation call to ${callerName} completed (${Math.ceil(duration / 60)} min billed).`
          : `${callerName} called asking for consultation timing and requested a callback slot.`),
      transcript:
        String(b.transcript || "").trim() ||
        `AI: Hello, thank you for calling ${clinic.name}! How can I help you today?\nCaller (${callerName}): Hi, I would like to book an appointment with ${clinic.doctor} this week.\nAI: Consultation fee is ₹${clinic.fee}. I have logged your request and our reception desk will confirm your slot shortly.`,
      started_at: now - duration,
      ended_at: now,
    });
    const result = recordVoiceCall(clinic, normalized);
    await persistState();
    res.status(201).json(result);
  }),
);

// Public Embeddable Website Chat & Lead Widget API (unauthenticated, public-safe clinic facts only, rate-limited)
function setWidgetCors(res: Response): void {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
}

function buildWhatsAppHandoffUrl(clinic: Clinic): string | null {
  const digits = String(clinic.phone || "").replace(/\D/g, "");
  if (digits.length < 8) return null;
  const action = clinic.booking_mode === "enquiries" ? "ask about your services." :
    clinic.booking_mode === "tokens" ? "request a queue token." : "book an appointment.";
  const text = encodeURIComponent(`Hi ${clinic.name}, I visited your website and would like to ${action}`);
  return `https://wa.me/${digits}?text=${text}`;
}

app.options(["/api/public/widget/:clinicId", "/api/public/widget/:clinicId/:action"], (_req, res) => {
  setWidgetCors(res);
  res.status(204).end();
});

app.get(
  "/api/public/widget/:clinicId",
  wrap((req, res) => {
    setWidgetCors(res);
    const ip = req.ip || "unknown";
    db.checkRateLimit(`widget-info:${ip}`, 120, 300);
    const clinicId = intParam(req.params.clinicId, "clinic_id");
    const clinic = db.clinics.find((c) => c.id === clinicId);
    if (!clinic || clinic.widget_enabled === false) {
      throw new HttpError(404, "Widget is not available for this clinic");
    }
    const { services } = ensureCatalog(clinic);
    res.json({
      id: clinic.id,
      name: clinic.name,
      doctor: clinic.doctor,
      address: clinic.address,
      phone: clinic.phone,
      fee: clinic.fee,
      timezone: clinic.timezone,
      booking_mode: clinic.booking_mode || "slots",
      business_type: clinic.business_type || null,
      schedule: {
        open: clinic.schedule.open,
        close: clinic.schedule.close,
        closed_days: clinic.schedule.closed_days || [],
      },
      services: services
        .filter((s) => s.active)
        .map((s) => ({ name: s.name, duration: s.duration, fee: s.fee })),
      faqs: (clinic.faqs || []).slice(0, 12).map((f) => ({ question: f.question, answer: f.answer })),
      widget_greeting:
        clinic.widget_greeting ||
        `Hi! Welcome to ${clinic.name}. Ask about fees, timings, or services—or book on WhatsApp.`,
      whatsapp_url: buildWhatsAppHandoffUrl(clinic),
    });
  }),
);

app.post(
  "/api/public/widget/:clinicId/ask",
  wrap((req, res) => {
    setWidgetCors(res);
    const ip = req.ip || "unknown";
    db.checkRateLimit(`widget-ask:${ip}`, 30, 300);
    const clinicId = intParam(req.params.clinicId, "clinic_id");
    const clinic = db.clinics.find((c) => c.id === clinicId);
    if (!clinic || clinic.widget_enabled === false) {
      throw new HttpError(404, "Widget is not available for this clinic");
    }
    const question = String(req.body?.question || "").trim();
    if (!question || question.length > 400) {
      throw new HttpError(422, "Enter a question between 1 and 400 characters");
    }
    ensureCatalog(clinic);
    const result = answerPublicClinicQuestion(clinic, question);
    res.json(result);
  }),
);

app.post(
  "/api/public/widget/:clinicId/lead",
  wrap(async (req, res) => {
    setWidgetCors(res);
    const ip = req.ip || "unknown";
    db.checkRateLimit(`widget-lead:${ip}`, 10, 300);
    const clinicId = intParam(req.params.clinicId, "clinic_id");
    const clinic = db.clinics.find((c) => c.id === clinicId);
    if (!clinic || clinic.widget_enabled === false) {
      throw new HttpError(404, "Widget is not available for this clinic");
    }
    const b = req.body || {};
    if (b.consent !== true) {
      throw new HttpError(422, "Consent is required for the clinic to contact you about this request");
    }
    const name = String(b.name || "").trim().slice(0, 120);
    const contact = String(b.contact || "").replace(/\D/g, "").slice(0, 20);
    const serviceInterest = String(b.service_interest || "").trim().slice(0, 300);
    if (name.length < 2 || contact.length < 7) {
      throw new HttpError(422, "Please enter your name and a valid phone number");
    }
    const { enquiry, created } = createManualEnquiry(
      clinic,
      {
        name,
        contact,
        source: "website",
        service_interest: serviceInterest || "Website chat callback request",
      },
      "website_widget",
    );
    if (!enquiry.events.some((event) => event.type === "consent" && event.actor === "website_widget")) {
      addEvent(enquiry, "note", "Captured via embeddable website widget", "website_widget");
      addEvent(enquiry, "consent", "Callback consent accepted", "website_widget");
    }
    db.audit("website_widget", created ? "enquiry.widget_created" : "enquiry.widget_reopened", enquiry.id, clinic.id);
    await persistState();
    res.status(created ? 201 : 200).json({
      ok: true,
      enquiry_id: enquiry.id,
      created,
      whatsapp_url: buildWhatsAppHandoffUrl(clinic),
    });
  }),
);

// Patient Reactivation & Recall Campaigns
app.get(
  "/api/recalls/candidates",
  requireAuth,
  wrap((req, res) => {
    const clinicId = intParam(req.query.clinic_id, "clinic_id");
    checkScope(req.principal!, clinicId);
    const clinic = db.clinics.find((c) => c.id === clinicId);
    if (!clinic) throw new HttpError(404, "Clinic not found");
    const rawKind = String(req.query.kind || "six_month_checkup");
    const kind = (rawKind in RECALL_TEMPLATES ? rawKind : "six_month_checkup") as keyof typeof RECALL_TEMPLATES;
    const daysParam = req.query.days !== undefined && req.query.days !== "" ? Number(req.query.days) : null;
    const candidates = findRecallCandidates(clinic, kind, daysParam);
    res.json({
      kind,
      template: {
        label: RECALL_TEMPLATES[kind].label,
        template_name: RECALL_TEMPLATES[kind].template_name,
        default_days: RECALL_TEMPLATES[kind].default_days,
        preview: RECALL_TEMPLATES[kind].buildMessage(clinic, "{Patient}"),
      },
      templates: Object.entries(RECALL_TEMPLATES).map(([id, t]) => ({
        id,
        label: t.label,
        template_name: t.template_name,
        default_days: t.default_days,
        preview: t.buildMessage(clinic, "{Patient}"),
      })),
      counts: {
        total: candidates.length,
        eligible: candidates.filter((c) => c.eligible).length,
        opted_out: candidates.filter((c) => c.opted_out).length,
        no_consent: candidates.filter((c) => !c.opted_out && !c.has_consent).length,
      },
      candidates,
    });
  }),
);

app.get(
  "/api/recalls/campaigns",
  requireAuth,
  wrap((req, res) => {
    const clinicId = intParam(req.query.clinic_id, "clinic_id");
    checkScope(req.principal!, clinicId);
    const campaigns = db.recall_campaigns
      .filter((c) => c.clinic_id === clinicId)
      .sort((a, b) => b.created - a.created)
      .slice(0, 50);
    res.json(campaigns);
  }),
);

app.post(
  "/api/recalls/campaigns",
  requireAuth,
  wrap(async (req, res) => {
    ownerOrAdmin(req.principal!);
    const b = req.body || {};
    const clinicId = intParam(b.clinic_id, "clinic_id");
    checkScope(req.principal!, clinicId);
    const clinic = db.clinics.find((c) => c.id === clinicId);
    if (!clinic) throw new HttpError(404, "Clinic not found");
    const rawKind = String(b.kind || "six_month_checkup");
    const kind = (rawKind in RECALL_TEMPLATES ? rawKind : "six_month_checkup") as keyof typeof RECALL_TEMPLATES;
    const days = b.days !== undefined && b.days !== "" && b.days !== null ? Number(b.days) : null;
    const result = launchRecallCampaign(clinic, {
      kind,
      name: b.name ? String(b.name) : undefined,
      template_name: b.template_name ? String(b.template_name) : undefined,
      custom_message: b.custom_message ? String(b.custom_message) : undefined,
      days,
      contacts: Array.isArray(b.contacts) ? b.contacts.map(String) : undefined,
      actor: req.principal!.username,
    });
    await persistState();
    void runWorkerTick();
    res.status(201).json(result);
  }),
);

// Token / Queue-Number Mode (Morning / Evening Sessions + Live Token #)
app.get(
  "/api/queue",
  requireAuth,
  wrap((req, res) => {
    const clinicId = intParam(req.query.clinic_id, "clinic_id");
    checkScope(req.principal!, clinicId);
    const clinic = db.clinics.find((c) => c.id === clinicId);
    if (!clinic) throw new HttpError(404, "Clinic not found");
    const date = req.query.date ? String(req.query.date) : null;
    res.json(getQueueBoard(clinic, date));
  }),
);

app.post(
  "/api/queue/tokens",
  requireAuth,
  wrap(async (req, res) => {
    const b = req.body || {};
    const clinicId = intParam(b.clinic_id, "clinic_id");
    checkScope(req.principal!, clinicId);
    const clinic = db.clinics.find((c) => c.id === clinicId);
    if (!clinic) throw new HttpError(404, "Clinic not found");
    const source = ["walk_in", "phone", "whatsapp", "demo"].includes(String(b.source))
      ? (String(b.source) as "walk_in" | "phone" | "whatsapp" | "demo")
      : "walk_in";
    const issued = issueQueueToken(clinic, {
      date: b.date ? String(b.date) : null,
      session_id: String(b.session_id || "morning"),
      patient_name: String(b.patient_name || ""),
      contact: b.contact ? String(b.contact) : "",
      source,
      notes: b.notes ? String(b.notes) : "",
      actor: req.principal!.username,
    });
    await persistState();
    res.status(201).json(issued);
  }),
);

app.patch(
  "/api/queue/tokens/:tokenId",
  requireAuth,
  wrap(async (req, res) => {
    const tokenId = intParam(req.params.tokenId, "token_id");
    const token = db.queue_tokens.find((t) => t.id === tokenId);
    if (!token) throw new HttpError(404, "Token not found");
    checkScope(req.principal!, token.clinic_id);
    const status = String(req.body?.status || "");
    if (!["waiting", "serving", "completed", "skipped", "cancelled"].includes(status)) {
      throw new HttpError(422, "Invalid token status");
    }
    const now = nowSec();
    if (status === "serving") {
      for (const other of db.queue_tokens) {
        if (
          other.clinic_id === token.clinic_id &&
          other.date === token.date &&
          other.session_id === token.session_id &&
          other.status === "serving" &&
          other.id !== token.id
        ) {
          other.status = "completed";
          other.completed_at = now;
        }
      }
      token.called_at = now;
    } else if (status === "completed") {
      token.completed_at = now;
    }
    token.status = status as typeof token.status;
    db.audit(req.principal!.username, `queue.token_${status}`, `${token.date} ${token.session_id} #${token.token_number}`, token.clinic_id);
    await persistState();
    res.json(token);
  }),
);

app.post(
  "/api/queue/next",
  requireAuth,
  wrap(async (req, res) => {
    const b = req.body || {};
    const clinicId = intParam(b.clinic_id, "clinic_id");
    checkScope(req.principal!, clinicId);
    const clinic = db.clinics.find((c) => c.id === clinicId);
    if (!clinic) throw new HttpError(404, "Clinic not found");
    const sessionId = String(b.session_id || "morning");
    const date = b.date ? String(b.date) : null;
    const result = advanceQueueSession(clinic, date, sessionId, req.principal!.username);
    await persistState();
    res.json({
      ...result,
      board: getQueueBoard(clinic, date),
    });
  }),
);

app.put(
  "/api/clinics/:clinicId/queue-settings",
  requireAuth,
  wrap(async (req, res) => {
    ownerOrAdmin(req.principal!);
    const clinicId = intParam(req.params.clinicId, "clinic_id");
    checkScope(req.principal!, clinicId);
    const clinic = db.clinics.find((c) => c.id === clinicId);
    if (!clinic) throw new HttpError(404, "Clinic not found");
    const b = req.body || {};
    const mode = bookingMode(b.booking_mode ?? clinic.booking_mode ?? "slots");
    if (!mode) throw new HttpError(422, "Choose appointments, tokens, hybrid or enquiries");
    clinic.booking_mode = mode;
    if (Array.isArray(b.token_sessions) && b.token_sessions.length > 0) {
      const cleaned: TokenSessionConfig[] = [];
      for (const raw of b.token_sessions.slice(0, 6)) {
        const id = String(raw?.id || "")
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9_-]/g, "")
          .slice(0, 32);
        const label = String(raw?.label || "").trim().slice(0, 60);
        const start = String(raw?.start || "09:30").trim();
        const end = String(raw?.end || "13:00").trim();
        const maxTokens = Math.max(1, Math.min(500, Math.round(Number(raw?.max_tokens) || 30)));
        const avgMinutes = Math.max(1, Math.min(120, Math.round(Number(raw?.avg_minutes) || 10)));
        if (!id || !label || !/^\d{2}:\d{2}$/.test(start) || !/^\d{2}:\d{2}$/.test(end)) {
          throw new HttpError(422, "Each queue session needs a valid id, label, and HH:MM start/end time");
        }
        cleaned.push({ id, label, start, end, max_tokens: maxTokens, avg_minutes: avgMinutes });
      }
      clinic.token_sessions = cleaned;
    }
    db.audit(req.principal!.username, "clinic.queue_settings_updated", clinic.booking_mode, clinicId);
    await persistState();
    res.json({
      clinic: clinicDict(clinic),
      board: getQueueBoard(clinic),
    });
  }),
);

// System status & Audit
app.get(
  "/api/status",
  requireAuth,
  wrap(async (_req, res) => {
    const databaseHealthy = await checkDatabaseHealth().then(() => true, () => false);
    res.json({
      mode: APP_MODE,
      database: getDatabaseDialect(),
      database_healthy: databaseHealthy,
      worker_healthy: db.workerHeartbeat > nowSec() - 60,
      worker_last_seen: db.workerHeartbeat || null,
      kapso_configured: Boolean(KAPSO_API_KEY && KAPSO_WEBHOOK_SECRET),
      kapso_sandbox: Boolean(kapsoSandbox),
      clerk_enabled: isClerkEnabled(),
      ai_mode: "Approved rules and FAQs only",
      voice_tools_configured: Boolean(VOICE_TOOL_KEY),
      voice_telephony_connected: false,
    });
  }),
);

app.get(
  "/api/audit",
  requireAuth,
  wrap((req, res) => {
    const clinicId = intParam(req.query.clinic_id, "clinic_id");
    checkScope(req.principal!, clinicId);
    ownerOrAdmin(req.principal!);
    res.json(
      db.audits
        .filter((a) => a.clinic_id === clinicId)
        .sort((a, b) => b.id - a.id)
        .slice(0, 100)
        .map((a) => ({
          actor: a.actor,
          action: a.action,
          target: a.target,
          created: a.created,
        })),
    );
  }),
);

// Error handler
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof HttpError) {
    return res.status(err.status).json({ detail: err.detail });
  }
  console.error("[Jyutrix] Unhandled error:", err);
  res.status(500).json({ detail: "Internal server error" });
});

function validateProductionConfig() {
  if (APP_MODE !== "production") return;
  if (!isPostgresConfigured()) {
    throw new Error("DATABASE_URL is required when APP_MODE=production");
  }
  const required = [
    "ADMIN_PASSWORD", "PUBLIC_URL", "KAPSO_API_KEY", "KAPSO_WEBHOOK_SECRET",
    "REMINDER_TEMPLATE", "TEMPLATE_LANGUAGE", "RETENTION_DAYS", "TRUST_PROXY_HOPS",
  ];
  const missing = required.filter((name) => !process.env[name]?.trim());
  if (missing.length) {
    throw new Error(`Missing production environment variables: ${missing.join(", ")}`);
  }
  if (!URL.canParse(PUBLIC_URL) || new URL(PUBLIC_URL).protocol !== "https:") {
    throw new Error("PUBLIC_URL must use HTTPS in production");
  }
  if (!/^[1-9]\d*$/.test(process.env.RETENTION_DAYS!.trim())) {
    throw new Error("RETENTION_DAYS must be a positive whole number in production");
  }
}

async function main() {
  if (APP_MODE !== "demo" && APP_MODE !== "production") {
    throw new Error("APP_MODE must be demo or production");
  }
  validateProductionConfig();
  const port = Number(process.env.PORT || 3000);
  const webhookPort = Number(process.env.KAPSO_SANDBOX_WEBHOOK_PORT || 3003);
  const sandboxClinicPhone = process.env.KAPSO_SANDBOX_CLINIC_PHONE?.trim();
  if (kapsoSandbox) {
    if (APP_MODE !== "demo" || isPostgresConfigured()) {
      throw new Error("Kapso sandbox requires APP_MODE=demo and an empty DATABASE_URL");
    }
    if (!/^\d+$/.test(kapsoSandbox.numberId) || !/^[1-9]\d{7,14}$/.test(kapsoSandbox.tester)) {
      throw new Error("Set KAPSO_SANDBOX_PHONE_NUMBER_ID and KAPSO_SANDBOX_TEST_PHONE with the country code");
    }
    if (!KAPSO_WEBHOOK_SECRET.trim()) {
      throw new Error("Set KAPSO_WEBHOOK_SECRET for the sandbox webhook");
    }
    if (sandboxClinicPhone && !/^\+[1-9]\d{7,14}$/.test(sandboxClinicPhone)) {
      throw new Error("KAPSO_SANDBOX_CLINIC_PHONE must include + and the country code");
    }
    if (!Number.isInteger(webhookPort) || webhookPort < 1 || webhookPort > 65535 || webhookPort === port) {
      throw new Error("KAPSO_SANDBOX_WEBHOOK_PORT must be a valid port separate from PORT");
    }
  }
  await initPersistence();
  db.bootstrap();
  recoverInterruptedJobs();
  if (kapsoSandbox) {
    db.clinics[0].number_id = kapsoSandbox.numberId;
    if (sandboxClinicPhone) db.clinics[0].phone = sandboxClinicPhone;
  }
  await persistState();
  startWorker();

  const host = kapsoSandbox ? "127.0.0.1" : "0.0.0.0";
  app.listen(port, host, () => {
    console.log(
      `Jyutrix Clinic Reception running on http://${host}:${port} (mode=${APP_MODE}, db=${getDatabaseDialect()}, clerk=${isClerkEnabled() ? "on" : "off"})`,
    );
  });
  if (kapsoSandbox) {
    const webhookPath = `/webhooks/kapso/${db.clinics[0].id}`;
    const receiver = createServer((req, res) => {
      if (req.method === "POST" && req.url === webhookPath) {
        app(req, res);
        return;
      }
      res.writeHead(404).end();
    });
    receiver.listen(webhookPort, host, () => {
      console.log(`Sandbox webhook receiver on http://${host}:${webhookPort}${webhookPath}`);
    });
  }
}

main().catch((err) => {
  console.error("[Jyutrix] Fatal startup error:", err);
  process.exit(1);
});
