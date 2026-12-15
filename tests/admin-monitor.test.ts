import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { login, startServer, TEST_ADMIN_PASSWORD } from "./helpers/server.js";

describe("Admin monitor (/api/admin/overview)", () => {
  let srv: Awaited<ReturnType<typeof startServer>>;
  const OWNER_PASS = "owner-monitor-test-pass-1234";
  const RECEP_PASS = "recep-monitor-test-pass-1234";

  before(async () => {
    srv = await startServer();
    const admin = await login(srv.base, "admin", TEST_ADMIN_PASSWORD);

    await admin.ok("POST", "/api/clinics", {
      name: "Hyderabad Skin Clinic",
      doctor: "Dr. Lakshmi",
      phone: "+919848044444",
      address: "Jubilee Hills, Hyderabad",
      plan: "Growth",
      monthly_fee: 8999,
      monthly_limit: 5000,
    });

    await admin.ok("POST", "/api/users", {
      username: "clinic_owner",
      password: OWNER_PASS,
      role: "owner",
      clinic_id: 1,
    });

    await admin.ok("POST", "/api/users", {
      username: "clinic_recep",
      password: RECEP_PASS,
      role: "receptionist",
      clinic_id: 1,
    });
  });

  after(async () => {
    await srv?.stop();
  });

  test("rejects unauthenticated requests", async () => {
    const res = await fetch(`${srv.base}/api/admin/overview`);
    assert.equal(res.status, 401);
  });

  test("forbids clinic owner and receptionist accounts", async () => {
    const owner = await login(srv.base, "clinic_owner", OWNER_PASS);
    const recep = await login(srv.base, "clinic_recep", RECEP_PASS);

    const ownerRes = await owner.status("GET", "/api/admin/overview");
    const recepRes = await recep.status("GET", "/api/admin/overview");

    assert.equal(ownerRes.status, 403);
    assert.equal(recepRes.status, 403);
  });

  test("returns multi-clinic health, MRR, and audit logs for platform admin", async () => {
    const admin = await login(srv.base, "admin", TEST_ADMIN_PASSWORD);
    const data = await admin.ok("GET", "/api/admin/overview");

    assert.equal(data.system.mode, "demo");
    assert.equal(data.system.worker_healthy, true);
    assert.equal(data.totals.clinics, 2);
    assert.ok(data.totals.mrr_inr >= 4999 + 8999);
    assert.equal(data.clinics.length, 2);
    assert.equal(data.clinics[1].name, "Hyderabad Skin Clinic");
    assert.equal(data.clinics[1].plan, "Growth");
    assert.ok(Array.isArray(data.problem_jobs));
    assert.ok(Array.isArray(data.recent_audits));
    assert.ok(data.recent_audits.length > 0);
  });
});
