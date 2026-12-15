/* Passwords people choose must be 8–128 characters, for staff accounts and password changes alike. */
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import { TEST_ADMIN_PASSWORD, login, startServer } from "./helpers/server.js";
import type { Client } from "./helpers/server.js";

let server: Awaited<ReturnType<typeof startServer>>;
let admin: Client;

before(async () => {
  server = await startServer();
  admin = await login(server.base, "admin", TEST_ADMIN_PASSWORD);
});

after(async () => {
  await server.stop();
});

describe("password length", () => {
  test("a staff account needs at least 8 characters", async () => {
    const short = await admin.status("POST", "/api/users", {
      username: "short-pass",
      password: "1234567",
      role: "receptionist",
      clinic_id: 1,
    });
    assert.equal(short.status, 422);

    await admin.ok("POST", "/api/users", {
      username: "eight-pass",
      password: "abcd1234",
      role: "receptionist",
      clinic_id: 1,
    });
    await login(server.base, "eight-pass", "abcd1234");
  });

  test("a password change accepts 8 characters and refuses 7", async () => {
    await admin.ok("POST", "/api/users", {
      username: "changer",
      password: "first-pass",
      role: "owner",
      clinic_id: 1,
    });
    const user = await login(server.base, "changer", "first-pass");

    const tooShort = await user.status("POST", "/api/auth/password", { current: "first-pass", new: "1234567" });
    assert.equal(tooShort.status, 422);

    await user.ok("POST", "/api/auth/password", { current: "first-pass", new: "newpass8" });
    await login(server.base, "changer", "newpass8");
  });

  test("passwords over 128 characters are refused", async () => {
    const res = await admin.status("POST", "/api/users", {
      username: "long-pass",
      password: "x".repeat(129),
      role: "receptionist",
      clinic_id: 1,
    });
    assert.equal(res.status, 422);
  });
});
