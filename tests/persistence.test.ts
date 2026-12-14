/* Database saving: only changed rows are written, and the database always mirrors memory.
 * Needs a throwaway PostgreSQL: set TEST_DATABASE_URL (the tests wipe the "public" schema). Skipped otherwise. */
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import net from "node:net";
import { Pool } from "pg";
import { freePort, login, productionTestEnv, startServer } from "./helpers/server.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
assert.ok(databaseUrl || process.env.REQUIRE_TEST_DATABASE !== "1", "TEST_DATABASE_URL is mandatory in CI");
const target = databaseUrl && new URL(databaseUrl);
if (target) {
  assert.ok(
    ["postgresql:", "postgres:"].includes(target.protocol) &&
      ["localhost", "127.0.0.1", "[::1]"].includes(target.hostname) &&
      target.pathname === "/jyutrix_test" && !target.search && !target.hash,
    "TEST_DATABASE_URL must point to the local disposable jyutrix_test database without URL options",
  );
}

describe("incremental database saves", { skip: databaseUrl ? false : "set TEST_DATABASE_URL to run" }, () => {
  let q: Pool;
  let store: typeof import("../src/store.js");
  let persistence: typeof import("../src/persistence.js");
  let db: any;
  const now = Math.floor(Date.now() / 1000);

  const message = (id: number, status = "queued") => ({
    id,
    thread_id: 1,
    direction: id % 2 ? "in" : "out",
    text: `Message number ${id}`,
    provider_id: `wamid.${id}`,
    status,
    created: now,
  });
  const appointment = (id: number, starts: number, status = "confirmed") => ({
    id,
    clinic_id: 1,
    doctor_id: 1,
    service_id: 1,
    contact: `9198000000${id}`,
    name: `Patient ${id}`,
    starts,
    ends: starts + 1800,
    status,
    source: "whatsapp",
  });
  const rows = async (table: string) => (await q.query(`SELECT data FROM ${table} ORDER BY id`)).rows.map((r) => r.data);
  const asJson = (v: unknown) => JSON.parse(JSON.stringify(v));
  const currentXid = async () => (await q.query("SELECT (txid_current() % 4294967296)::text AS x")).rows[0].x as string;
  const rowsTouchedSince = async (table: string, xid: string) =>
    (await q.query(`SELECT count(*)::int AS n FROM ${table} WHERE xmin::text::bigint > $1`, [xid])).rows[0].n as number;

  before(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.APP_MODE = "demo";
    process.env.ADMIN_PASSWORD = productionTestEnv.ADMIN_PASSWORD;
    process.env.KAPSO_API_KEY = productionTestEnv.KAPSO_API_KEY;
    process.env.KAPSO_BASE_URL = "http://127.0.0.1:1";
    q = new Pool({ connectionString: databaseUrl, max: 2 });
    const identity = await q.query("SELECT current_database() AS name");
    assert.equal(identity.rows[0].name, "jyutrix_test");
    await q.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    store = await import("../src/store.js");
    persistence = await import("../src/persistence.js");
    db = store.db;
    await persistence.initPersistence();
    db.bootstrap();
    db.threads.push({ id: 1, clinic_id: 1, contact: "919800000001", name: "Seed", channel: "whatsapp", mode: "bot", state: {}, generation: 0, attention: "", updated: now, last_inbound: now, consent: true, opted_out: false });
    for (let i = 1; i <= 20_000; i++) db.messages.push(message(i));
    await persistence.persistState();
  });

  after(async () => {
    await persistence?.closePersistence();
    await q?.end();
  });

  test("a save with nothing changed writes no rows", async () => {
    const x = await currentXid();
    await persistence.persistState();
    assert.equal(await rowsTouchedSince("messages", x), 0);
    assert.equal(await rowsTouchedSince("threads", x), 0);
  });

  test("changing one message writes exactly that row", async () => {
    const x = await currentXid();
    db.messages[5].status = "delivered";
    await persistence.persistState();
    assert.equal(await rowsTouchedSince("messages", x), 1);
    const saved = (await q.query("SELECT status FROM messages WHERE id = 6")).rows[0];
    assert.equal(saved.status, "delivered");
  });

  test("a save stays fast with a large history", async () => {
    db.messages[100].status = "read";
    const t0 = performance.now();
    await persistence.persistState();
    const ms = performance.now() - t0;
    assert.ok(ms < 2000, `one save took ${Math.round(ms)} ms with ${db.messages.length} messages stored`);
  });

  test("added, changed and removed rows are all mirrored in the database", async () => {
    db.messages.push(message(20_001));
    db.messages.splice(10, 1); // message 11 is erased
    db.appointments.push(appointment(1, now + 3600));
    db.appointments.push(appointment(2, now + 7200));
    await persistence.persistState();
    db.appointments[0].status = "cancelled";
    db.appointments.splice(1, 1); // appointment 2 is deleted
    await persistence.persistState();
    assert.deepEqual(await rows("messages"), asJson([...db.messages].sort((a: any, b: any) => a.id - b.id)));
    assert.deepEqual(await rows("appointments"), asJson(db.appointments));
    assert.equal((await q.query("SELECT count(*)::int AS n FROM messages WHERE id = 11")).rows[0].n, 0);
  });

  test("a new row that takes a slot freed in the same save does not trip the double-booking index", async () => {
    // appointment 3 holds the slot and is saved; then a lower-numbered row takes it while 3 is cancelled
    const slot = now + 20_000;
    db.appointments.push(appointment(3, slot));
    await persistence.persistState();
    db.appointments.unshift(appointment(2, slot));
    db.appointments.find((a: any) => a.id === 3).status = "cancelled";
    await persistence.persistState();
    const saved = (await q.query("SELECT id, status FROM appointments WHERE starts = $1 ORDER BY id", [slot])).rows;
    assert.deepEqual(saved, [{ id: 2, status: "confirmed" }, { id: 3, status: "cancelled" }]);
  });

  test("swapping two confirmed slots falls back to a full rewrite and still saves correctly", async () => {
    const s1 = now + 40_000;
    const s2 = now + 50_000;
    db.appointments.push(appointment(10, s1), appointment(11, s2));
    await persistence.persistState();
    const before = persistence.persistenceStats().fullRewrites;
    const a = db.appointments.find((x: any) => x.id === 10);
    const b = db.appointments.find((x: any) => x.id === 11);
    [a.starts, b.starts] = [b.starts, a.starts];
    [a.ends, b.ends] = [b.ends, a.ends];
    await persistence.persistState();
    assert.equal(persistence.persistenceStats().fullRewrites, before + 1);
    const saved = (await q.query("SELECT id, starts::text AS starts FROM appointments WHERE id IN (10, 11) ORDER BY id")).rows;
    assert.deepEqual(saved, [{ id: 10, starts: String(s2) }, { id: 11, starts: String(s1) }]);
    assert.deepEqual(await rows("appointments"), asJson(db.appointments.slice().sort((x: any, y: any) => x.id - y.id)));
  });

  test("expired login sessions and slot holds are not kept", async () => {
    db.sessions.set("tok-old", { token_hash: "tok-old", csrf: "c", user_id: 1, expires: now - 10 });
    db.sessions.set("tok-new", { token_hash: "tok-new", csrf: "c", user_id: 1, expires: now + 3600 });
    db.holds.push({ id: 1, clinic_id: 1, doctor_id: 1, thread_id: 1, starts: now + 100, ends: now + 1900, expires: now - 5 });
    await persistence.persistState();
    const sessions = (await q.query("SELECT token_hash FROM login_sessions ORDER BY token_hash")).rows.map((r) => r.token_hash);
    assert.deepEqual(sessions, ["tok-new"]);
    assert.equal((await q.query("SELECT count(*)::int AS n FROM slot_holds")).rows[0].n, 0);
  });

  test("only the most recent 5000 audit records are persisted", async () => {
    for (let i = 0; i < 5002; i++) db.audit("test", "test.audit", i, null);
    await persistence.persistState();
    const saved = await rows("audits");
    assert.deepEqual(saved, db.audits.slice(-5000));
  });

  test("an interrupted save rolls back all writes and can be retried", async () => {
    const before = await rows("messages");
    db.messages[0].text = "Updated before forced failure";
    await q.query(`
      CREATE FUNCTION reject_save() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'test interruption'; END;
      $$;
      CREATE TRIGGER reject_save BEFORE INSERT OR UPDATE ON jyutrix_meta
      FOR EACH STATEMENT EXECUTE FUNCTION reject_save();
    `);
    try {
      await assert.rejects(persistence.persistState(), /test interruption/);
      assert.deepEqual(await rows("messages"), before);
    } finally {
      await q.query("DROP TRIGGER reject_save ON jyutrix_meta; DROP FUNCTION reject_save()");
    }
    await persistence.persistState();
    assert.deepEqual((await rows("messages"))[0], db.messages[0]);
  });

  test("many simultaneous saves are combined and the final state is correct", async () => {
    const before = persistence.persistenceStats().flushes;
    const saves: Promise<void>[] = [];
    for (let i = 0; i < 25; i++) {
      db.messages[200 + i].status = `status-${i}`;
      saves.push(persistence.persistState());
    }
    await Promise.all(saves);
    const used = persistence.persistenceStats().flushes - before;
    assert.ok(used <= 3, `25 saves needed ${used} database writes`);
    const saved = await rows("messages");
    for (let i = 0; i < 25; i++) assert.equal(saved.find((m: any) => m.id === db.messages[200 + i].id).status, `status-${i}`);
  });

  test("a restart loads exactly what was saved, and the next save does not rewrite everything", async () => {
    const savedMessages = (await q.query("SELECT count(*)::int AS n FROM messages")).rows[0].n;
    assert.equal(savedMessages, db.messages.length);
    const x = await currentXid();
    const clinics = asJson(db.clinics);
    const appointments = asJson(db.appointments.slice().sort((a: any, b: any) => a.id - b.id));
    const session = asJson(db.sessions.get("tok-new"));
    await persistence.closePersistence();
    db.clinics = [];
    db.appointments = [];
    db.sessions.clear();
    await persistence.initPersistence();
    assert.equal(db.messages.length, savedMessages);
    assert.deepEqual(db.clinics, clinics);
    assert.deepEqual(db.appointments, appointments);
    assert.deepEqual(db.sessions.get("tok-new"), session);
    await persistence.persistState();
    for (const table of ["messages", "clinics", "appointments", "login_sessions"]) {
      assert.equal(await rowsTouchedSince(table, x), 0, table);
    }
  });

  test("outbound dispatch is committed before sending and a recovered dispatch is quarantined", async (t) => {
    const { runWorkerTick, recoverInterruptedJobs } = await import("../src/worker.js");
    const clinic = store.db.clinics[0];
    const thread = store.db.threads[0];
    clinic.enabled = true;
    clinic.number_id = "100001";
    thread.last_inbound = store.nowSec();
    const job: import("../src/store.js").Job = {
      id: 75_000, clinic_id: clinic.id, thread_id: thread.id, appointment_id: null,
      message_id: null, key: "audit-dispatch", kind: "outbound", status: "pending",
      attempts: 0, due: store.nowSec(), error: "", payload: { actor: "staff", text: "Test" },
      created: store.nowSec(),
    };
    const interrupted = { ...job, id: 75_001, key: "audit-interrupted", status: "dispatching", attempts: 1 };
    store.db.jobs.push(job, interrupted);
    await persistence.persistState();
    const statusOf = async (id: number) =>
      (await q.query("SELECT data->>'status' AS status FROM jobs WHERE id = $1", [id])).rows[0].status;
    let stateBeforeProvider;
    const provider = t.mock.method(globalThis, "fetch", async () => {
      stateBeforeProvider = await statusOf(job.id);
      return Response.json({ messages: [{ id: "wamid.TEST_DISPATCH" }] });
    });
    try {
      recoverInterruptedJobs();
      await runWorkerTick();
      assert.equal(stateBeforeProvider, "dispatching");
      assert.equal(provider.mock.callCount(), 1);
      assert.equal(await statusOf(job.id), "accepted");
      assert.equal(await statusOf(interrupted.id), "uncertain");
    } finally {
      store.db.jobs = store.db.jobs.filter((j) => j.id !== job.id && j.id !== interrupted.id);
      await persistence.persistState();
    }
  });

  test("production health returns 503 during a database disconnect and recovers", async () => {
    const upstream = new URL(databaseUrl!);
    const upstreamHost = upstream.hostname.replace(/^\[|\]$/g, "");
    const upstreamPort = Number(upstream.port || 5432);
    const port = await freePort();
    const sockets = new Set<net.Socket>();
    let disconnected = false;
    const proxy = net.createServer((incoming) => {
      if (disconnected) {
        incoming.destroy();
        return;
      }
      const outgoing = net.connect(upstreamPort, upstreamHost);
      sockets.add(incoming);
      incoming.on("error", () => outgoing.destroy());
      outgoing.on("error", () => incoming.destroy());
      incoming.on("close", () => { sockets.delete(incoming); outgoing.destroy(); });
      outgoing.on("close", () => incoming.destroy());
      incoming.pipe(outgoing).pipe(incoming);
    });
    await new Promise<void>((resolve, reject) => {
      proxy.once("error", reject);
      proxy.listen(port, "127.0.0.1", resolve);
    });
    upstream.hostname = "127.0.0.1";
    upstream.port = String(port);
    const env = { ...productionTestEnv, DATABASE_URL: upstream.href };
    let server: Awaited<ReturnType<typeof startServer>> | undefined;
    try {
      server = await startServer(env);
      const admin = await login(server.base, "admin", productionTestEnv.ADMIN_PASSWORD);
      const clinic = await admin.ok("POST", "/api/clinics", {
        name: "Database test clinic",
        doctor: "Test Doctor",
        phone: "+919999000004",
        address: "Fictional staging address",
        number_id: "100001",
      });
      const webhookBody = JSON.stringify({
        object: "whatsapp_business_account",
        entry: [{ changes: [{ field: "messages", value: {
          metadata: { phone_number_id: "100001" },
          statuses: [{ id: "wamid.database-test", status: "delivered" }],
        } }] }],
      });
      const signature = createHmac("sha256", productionTestEnv.KAPSO_WEBHOOK_SECRET).update(webhookBody).digest("hex");
      const delivery = () => fetch(`${server!.base}/webhooks/kapso/${clinic.id}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Webhook-Signature": signature },
        body: webhookBody,
      });
      const status = await admin.ok("GET", "/api/status");
      assert.equal(status.database, "postgresql");
      assert.equal(status.database_healthy, true);
      disconnected = true;
      for (const socket of sockets) socket.destroy();
      const response = await fetch(`${server.base}/health`);
      assert.equal(response.status, 503);
      assert.deepEqual(await response.json(), { status: "error" });
      assert.equal((await admin.ok("GET", "/api/status")).database_healthy, false);
      for (let attempt = 0; attempt < 2; attempt++) {
        const unacknowledged = await delivery();
        assert.equal(unacknowledged.status, 500);
        await unacknowledged.json();
      }
      disconnected = false;
      const recovered = await fetch(`${server.base}/health`);
      assert.equal(recovered.status, 200);
      assert.deepEqual(await recovered.json(), { status: "ok" });
      const retried = await delivery();
      assert.equal(retried.status, 200);
      assert.deepEqual(await retried.json(), { ok: true, duplicate: true });

      await server.stop();
      server = await startServer(env);
      const session = await fetch(`${server.base}/api/auth/me`, { headers: { Cookie: admin.cookie } });
      assert.equal(session.status, 200);
      assert.equal((await session.json()).username, "admin");
      assert.deepEqual(await (await delivery()).json(), { ok: true, duplicate: true });
    } finally {
      await server?.stop();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    }
  });
});
