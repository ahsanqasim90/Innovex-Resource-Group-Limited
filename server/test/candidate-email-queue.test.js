import assert from "node:assert/strict";
import test from "node:test";
import mongoose from "mongoose";
import nodemailer from "nodemailer";
import "../src/tenancy/tenantPlugin.js";
import Candidate from "../src/models/Candidate.js";
import CandidateEmailQueue from "../src/models/CandidateEmailQueue.js";
import EmailAccount from "../src/models/EmailAccount.js";
import EmailLog from "../src/models/EmailLog.js";
import Organization from "../src/models/Organization.js";
import User from "../src/models/User.js";
import router from "../src/routes/candidateRoutes.js";
import { runWithTenant } from "../src/tenancy/tenantContext.js";
import { candidateEmailDelay, processCandidateEmailQueue } from "../src/services/candidateEmailQueueService.js";

const id = () => new mongoose.Types.ObjectId();
const account = { address: "recruiting@example.com", host: "mail.example.com", user: "recruiting@example.com", pass: "test" };
const query = (result) => ({
  select() { return this; },
  sort() { return this; },
  limit() { return this; },
  lean: async () => result
});

test("schedules every candidate in the filtered segment, excluding invalid, restricted and duplicate addresses", async (t) => {
  const rows = Array.from({ length: 249 }, (_, index) => ({ _id: id(), email: `candidate${index}@example.com` }));
  rows[0].status = "Do Not Contact";
  rows[1].email = "";
  rows[2].email = rows[3].email;
  t.mock.method(Candidate, "find", (filter) => {
    assert.ok(filter.desiredRole.$in[0].test("Support Worker"));
    assert.ok(filter.$or.some(({ postcode }) => postcode?.test("SO16 1AA")));
    assert.ok(filter.$or.some(({ postcode }) => postcode?.test("BH12 1AA")));
    return query(rows);
  });
  t.mock.method(CandidateEmailQueue, "findOne", () => query(null));
  t.mock.method(CandidateEmailQueue, "create", async (job) => {
    assert.equal(job.recipients.length, 246);
    assert.equal(job.recipients.at(-1).email, rows.at(-1).email);
    return { ...job, _id: id(), status: "Queued", cursor: 0, skipped: 0, sent: 0, failed: 0 };
  });
  const handler = router.stack.find((layer) => layer.route?.path === "/email-queues" && layer.route.methods.post).route.stack.at(-1).handle;
  const response = await runWithTenant({ organizationId: String(id()), emailAccounts: [account] }, () => new Promise((resolve, reject) => {
    handler({
      user: { _id: id(), role: "admin" },
      body: {
        filters: { postcode: "SO, BH", roles: '["Support Worker"]' },
        requestId: "df08d878-3820-4d34-b7d1-5a82435389b7", expectedMatches: 249,
        batchSize: 20, fromEmail: account.address, subject: "Vacancy", message: "Hello {{name}}"
      }
    }, { status(code) { assert.equal(code, 202); return this; }, json: resolve }, reject);
  }));
  assert.equal(response.pending, 246);
  assert.equal(response.skipped, 3);
  assert.equal(candidateEmailDelay(10, 10), 15);
  assert.equal(candidateEmailDelay(10, 20), 3);
  assert.equal(candidateEmailDelay(20, 20), 15);
});

test("the background worker personalises and logs a send only once if a queue message is redelivered", async (t) => {
  const organizationId = String(id());
  const queueId = String(id());
  const candidate = { _id: id(), name: "Test Candidate", email: "candidate@example.com", desiredRole: "Support Worker" };
  const job = {
    _id: queueId, createdBy: id(), fromEmail: account.address, status: "Queued", total: 1,
    subject: "A role for {{name}}", message: "Hello {{name}}", cursor: 0, consecutiveFailures: 0,
    recipients: [{ candidate: candidate._id, email: candidate.email }], nextAt: new Date(0), leaseUntil: null, batchSize: 10
  };
  t.mock.method(Organization, "findById", () => query({ status: "Active", slug: "test" }));
  t.mock.method(EmailAccount, "find", () => ({ select: async () => [{ toRuntimeAccount: () => account }] }));
  t.mock.method(User, "findById", () => query({ _id: job.createdBy, role: "admin", isActive: true }));
  t.mock.method(Candidate, "findOne", () => query(candidate));
  t.mock.method(Candidate, "exists", async () => null);
  t.mock.method(Candidate, "updateOne", async () => ({ modifiedCount: 1 }));
  t.mock.method(EmailLog, "aggregate", async () => []);
  t.mock.method(EmailLog, "find", () => query([]));
  t.mock.method(EmailLog, "exists", async () => null);
  const log = t.mock.method(EmailLog, "create", async (entry) => {
    assert.equal(entry.status, "Sent");
    assert.equal(entry.subject, "A role for Test Candidate");
  });
  t.mock.method(CandidateEmailQueue, "findOne", () => query(job.status === "Queued" ? { ...job } : null));
  t.mock.method(CandidateEmailQueue, "updateOne", async (_, update) => {
    Object.assign(job, update.$set);
    return { modifiedCount: 1 };
  });
  t.mock.method(CandidateEmailQueue, "findOneAndUpdate", (_, update) => {
    Object.assign(job, update.$set);
    job.cursor += update.$inc.cursor;
    return query(job);
  });
  const sendMail = t.mock.fn(async (mail) => {
    assert.equal(mail.to, candidate.email);
    assert.match(mail.text, /Hello Test Candidate/);
    return { accepted: [mail.to], messageId: "mock-message" };
  });
  t.mock.method(nodemailer, "createTransport", () => ({ sendMail }));
  const event = { organizationId, queueId, cursor: 0 };
  await processCandidateEmailQueue(event);
  await processCandidateEmailQueue(event);
  assert.equal(job.status, "Completed");
  assert.equal(sendMail.mock.callCount(), 1);
  assert.equal(log.mock.callCount(), 1);
});
