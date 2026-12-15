import { BOOKING_MODES, BookingMode, HttpError, defaultSchedule } from "./store.js";

export const BUSINESS_TYPES = [
  { id: "healthcare", label: "Clinic or healthcare", staffLabel: "Doctor", workflow: "slots", example: "Consultation" },
  { id: "beauty", label: "Salon, spa or wellness", staffLabel: "Stylist", workflow: "hybrid", example: "Haircut" },
  { id: "auto", label: "Vehicle service or repair", staffLabel: "Technician", workflow: "slots", example: "Vehicle inspection" },
  { id: "education", label: "Education or coaching", staffLabel: "Instructor", workflow: "slots", example: "Trial class" },
  { id: "home_services", label: "Home or field services", staffLabel: "Specialist", workflow: "enquiries", example: "Installation" },
  { id: "retail", label: "Retail or customer support", staffLabel: "Team member", workflow: "enquiries", example: "Product support" },
  { id: "custom", label: "Something else", staffLabel: "Team member", workflow: "enquiries", example: "Initial consultation" },
] as const;

export const WORKFLOWS = {
  slots: { label: "Appointments", description: "Offer available times and let customers confirm a booking." },
  tokens: { label: "Walk-in queue", description: "Issue a queue token and let staff call customers in order." },
  hybrid: { label: "Appointments + queue", description: "Let customers book a time or join the walk-in queue." },
  enquiries: { label: "Enquiries + callbacks", description: "Answer approved questions and send follow-up requests to staff." },
} satisfies Record<BookingMode, { label: string; description: string }>;

export function bookingMode(value: unknown): BookingMode | undefined {
  return BOOKING_MODES.find((mode) => mode === value);
}

export function readWorkspaceSetup(body: Record<string, unknown>) {
  const text = (value: unknown) => typeof value === "string" ? value.trim() : "";
  const type = BUSINESS_TYPES.find((business) => business.id === body.business_type);
  const mode = bookingMode(body.booking_mode);
  if (!type || !mode) throw new HttpError(422, "Choose a business type and workflow");

  const name = text(body.name);
  const staffLabel = text(body.staff_label) || type.staffLabel;
  const needsDoctor = type.id === "healthcare" && (mode === "slots" || mode === "hybrid");
  const doctor = text(body.doctor) || (needsDoctor ? "" : name);
  const phone = text(body.phone).replace(/[\s().-]/g, "");
  const address = text(body.address);
  const timezone = text(body.timezone) || "Asia/Kolkata";
  if (name.length < 2 || name.length > 120 || !/^\+?[1-9]\d{7,14}$/.test(phone)) {
    throw new HttpError(422, "Enter your business name and phone number with country code");
  }
  if (doctor.length < 2 || doctor.length > 120 || staffLabel.length > 40 || address.length > 600 ||
    (type.id === "healthcare" && address.length < 4)) {
    throw new HttpError(422, "Check the staff name, role and location. Clinics need an address.");
  }
  try {
    new Intl.DateTimeFormat("en", { timeZone: timezone });
  } catch {
    throw new HttpError(422, "Choose a valid time zone");
  }

  const schedule = defaultSchedule();
  schedule.open = text(body.open) || schedule.open;
  schedule.close = text(body.close) || schedule.close;
  schedule.duration = Number(body.duration ?? 30);
  schedule.breaks = [];
  const isTime = (value: string) => /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
  if (!isTime(schedule.open) || !isTime(schedule.close) || schedule.open >= schedule.close ||
    !Number.isInteger(schedule.duration) || schedule.duration < 5 || schedule.duration > 120 ||
    (body.closed_days !== undefined && (!Array.isArray(body.closed_days) ||
      body.closed_days.some((day) => !Number.isInteger(day) || day < 0 || day > 6)))) {
    throw new HttpError(422, "Check opening hours, closed days and appointment length");
  }
  schedule.closed_days = Array.isArray(body.closed_days) ? [...new Set(body.closed_days)] : schedule.closed_days;

  const fee = Math.round(Number(body.fee ?? 0));
  const maxTokens = Number(body.max_tokens ?? 30);
  const wait = Number(body.avg_minutes ?? 10);
  if (!Number.isFinite(fee) || fee < 0 || fee > 1_000_000 || !Number.isInteger(maxTokens) ||
    maxTokens < 1 || maxTokens > 500 || !Number.isInteger(wait) || wait < 1 || wait > 120) {
    throw new HttpError(422, "Check the price, queue capacity and estimated service time");
  }
  const services: string[] = Array.isArray(body.services) ? [...new Set(body.services.map(text).filter(Boolean))] : [];
  if (services.length > 10 || services.some((service) => service.length > 120)) {
    throw new HttpError(422, "Enter up to 10 services, with at most 120 characters each");
  }
  const question = text(body.faq_question);
  const answer = text(body.faq_answer);
  if (Boolean(question) !== Boolean(answer) || question.length > 200 || answer.length > 1000) {
    throw new HttpError(422, "Enter both the FAQ question and reply, or leave both empty");
  }

  return {
    type, mode, name, staffLabel, doctor, phone, address, timezone, schedule, fee, services,
    faqs: question ? [{ question, answer }] : [],
    tokenSessions: [{ id: "main", label: "Walk-in queue", start: schedule.open, end: schedule.close, max_tokens: maxTokens, avg_minutes: wait }],
  };
}
