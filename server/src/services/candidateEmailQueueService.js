import { randomUUID } from "node:crypto";
import Candidate from "../models/Candidate.js";
import CandidateEmailQueue from "../models/CandidateEmailQueue.js";
import EmailAccount from "../models/EmailAccount.js";
import EmailLog from "../models/EmailLog.js";
import Organization from "../models/Organization.js";
import User from "../models/User.js";
import { canUseSender } from "../config/emailAccounts.js";
import { hasPermission } from "../config/permissions.js";
import { runWithTenant } from "../tenancy/tenantContext.js";
import { forEachActiveOrganization } from "../tenancy/tenantJobs.js";
import { sendCandidateOutreachEmail, describeMailError } from "./emailService.js";
import { applyCandidateEmailTemplate } from "./candidateEmailTemplate.js";
import { workspaceAccessState } from "./subscriptionService.js";
import {
  bouncedRecipientSet, hasReachedDailyLimit, hasReachedHourlyLimit,
  mailboxSentLastHour, mailboxSentLastDay, rollingWindowStart
} from "./mailboxLimitService.js";

export const CANDIDATE_EMAIL_TOPIC = "candidate-email-delivery";
const MINUTE = 60_000;
const LEASE_MS = 3 * MINUTE;
const DUPLICATE_DAYS = Number(process.env.OUTREACH_DUPLICATE_WINDOW_DAYS || 7);

export function queueSummary(job) {
  const remaining = job.total - job.cursor;
  return {
    id: job._id, status: job.status, subject: job.subject, fromEmail: job.fromEmail,
    batchSize: job.batchSize, matched: job.matched, total: job.total,
    sent: job.sent, failed: job.failed, skipped: job.skipped + job.matched - job.total,
    review: job.review, pending: job.status === "Cancelled" ? 0 : remaining,
    cancelled: job.status === "Cancelled" ? remaining : 0,
    nextAt: job.status === "Queued" ? job.nextAt : null,
    lastIssue: job.lastIssue, createdAt: job.createdAt
  };
}

export function candidateEmailDelay(cursor, batchSize) {
  return cursor % batchSize === 0 ? 15 : 3;
}

export class CandidateQueueDelay extends Error {
  constructor(afterSeconds) {
    super("Candidate email queue is waiting to continue");
    this.afterSeconds = afterSeconds;
  }
}

export async function publishCandidateEmailQueue(job, recoveryKey = "") {
  if (!process.env.VERCEL || job.status !== "Queued") return;
  const { send } = await import("@vercel/queue");
  await send(CANDIDATE_EMAIL_TOPIC, {
    organizationId: String(job.organization),
    queueId: String(job._id),
    cursor: job.cursor
  }, {
    delaySeconds: Math.max(0, Math.ceil((job.nextAt.getTime() - Date.now()) / 1000)),
    retentionSeconds: 7 * 24 * 3600,
    idempotencyKey: `candidate-email-${job._id}-${job.cursor}${recoveryKey}`
  });
}

async function postpone(job, seconds, reason) {
  await CandidateEmailQueue.updateOne({ _id: job._id, cursor: job.cursor, status: "Queued", leaseUntil: null }, {
    $set: { nextAt: new Date(Date.now() + seconds * 1000), lastIssue: reason }
  });
  throw new CandidateQueueDelay(seconds);
}

async function finishRecipient(job, token, outcome, reason = "") {
  const cursor = job.cursor + 1;
  const complete = cursor >= job.total;
  const consecutiveFailures = outcome === "failed" || outcome === "review" ? job.consecutiveFailures + 1 : 0;
  const paused = consecutiveFailures >= 3;
  const filter = { _id: job._id, cursor: job.cursor, leaseToken: token };
  const update = {
    $inc: { cursor: 1, [outcome]: 1 },
    $set: {
      leaseUntil: null, leaseToken: "", consecutiveFailures,
      nextAt: new Date(Date.now() + candidateEmailDelay(cursor, job.batchSize) * 1000),
      lastIssue: reason
    }
  };
  const saved = await CandidateEmailQueue.findOneAndUpdate({ ...filter, status: "Queued" }, {
    ...update,
    $set: { ...update.$set, active: !complete, status: complete ? "Completed" : paused ? "Paused" : "Queued" }
  }, { new: true }).lean();
  // Cancellation can happen while SMTP is in flight. Still record the result,
  // and leave the unsent recipients cancelled.
  if (!saved) await CandidateEmailQueue.updateOne({ ...filter, status: "Cancelled" }, update);
  if (saved) await publishCandidateEmailQueue(saved);
}

async function auditDelivery(job, user, candidate, subject, message, delivery) {
  try {
    await EmailLog.create({
      fromEmail: job.fromEmail,
      fromName: "Innovex Resource Group Limited",
      to: [candidate.email], subject, message,
      targetType: "Candidate", targetId: candidate._id,
      status: delivery.sent ? "Sent" : "Failed",
      error: delivery.sent ? delivery.sentFolderError || "" : delivery.reason || "",
      smtpMessageId: delivery.messageId || delivery.info?.messageId || "",
      smtpResponse: delivery.smtpResponse || delivery.info?.response || "",
      acceptedRecipients: delivery.acceptedRecipients || delivery.info?.accepted || [],
      rejectedRecipients: delivery.rejectedRecipients || delivery.info?.rejected || [],
      sentBy: { user: user._id, name: user.name, email: user.email, role: user.role }
    });
    if (!delivery.sent) return "";
    const now = new Date();
    await Candidate.updateOne({ _id: candidate._id }, {
      $set: { lastContactedAt: now, lastCommunicationAt: now },
      $push: { outreachHistory: { $each: [{
        job: job.template?.job, jobTitle: job.template?.title, subject, message, status: "Emailed", sentAt: now
      }], $position: 0, $slice: 20 } }
    });
    await Candidate.updateOne({ _id: candidate._id, status: "Available" }, { $set: { status: "Contacted" } });
    return delivery.sentFolderError || "";
  } catch {
    return "Mail was processed, but its email log or candidate history could not be saved.";
  }
}

async function processRecipient(queueId, expectedCursor) {
  const job = await CandidateEmailQueue.findOne({ _id: queueId, status: "Queued" }).lean();
  if (!job) return;
  if (job.cursor !== expectedCursor) {
    await publishCandidateEmailQueue(job);
    return;
  }
  const now = Date.now();
  if (job.nextAt.getTime() > now) throw new CandidateQueueDelay(Math.ceil((job.nextAt.getTime() - now) / 1000));
  if (job.leaseUntil?.getTime() > now) throw new CandidateQueueDelay(30);

  const user = await User.findById(job.createdBy).select("_id name email role permissions assignedSenderEmails isActive").lean();
  if (!user?.isActive || !hasPermission(user, "talentPool.send") || !canUseSender(user, job.fromEmail)) {
    await CandidateEmailQueue.updateOne({ _id: job._id, cursor: job.cursor, status: "Queued", leaseUntil: job.leaseUntil }, {
      $set: { status: "Paused", lastIssue: "The queue owner no longer has access to the selected mailbox or to Talent Pool sending." }
    });
    return;
  }
  if (!job.leaseUntil) {
    const [daily, hourly] = await Promise.all([mailboxSentLastDay(job.fromEmail), mailboxSentLastHour(job.fromEmail)]);
    if (hasReachedDailyLimit(daily, 0)) await postpone(job, 1800, "Waiting for the mailbox’s daily allowance to refresh.");
    if (hasReachedHourlyLimit(hourly, 0)) await postpone(job, 300, "Waiting for the mailbox’s hourly allowance to refresh.");
  }

  const recipient = job.recipients[job.cursor];
  const candidate = await Candidate.findOne({
    _id: recipient.candidate, email: recipient.email, status: { $ne: "Do Not Contact" }
  }).select("name email desiredRole").lean();
  const subject = candidate ? applyCandidateEmailTemplate(job.subject, candidate, job.template) : "";
  const [bounced, optedOut, recentlySent] = candidate ? await Promise.all([
    bouncedRecipientSet([candidate.email]),
    Candidate.exists({ email: candidate.email, status: "Do Not Contact" }),
    EmailLog.exists({
      targetType: "Candidate", status: { $in: ["Sent", "Bounced"] }, subject,
      createdAt: { $gte: rollingWindowStart(new Date(), 24 * DUPLICATE_DAYS) },
      $or: [{ targetId: candidate._id }, { to: candidate.email }]
    })
  ]) : [new Set(), null, null];
  const token = randomUUID();
  const claimed = await CandidateEmailQueue.updateOne({
    _id: job._id, status: "Queued", cursor: job.cursor, leaseUntil: job.leaseUntil, nextAt: { $lte: new Date() }
  }, { $set: { leaseToken: token, leaseUntil: new Date(now + LEASE_MS) } });
  if (!claimed.modifiedCount) throw new CandidateQueueDelay(15);
  if (job.leaseUntil) {
    await finishRecipient(job, token, "review", "A send was interrupted. Check the mailbox before resending to that candidate.");
    return;
  }

  if (!candidate || bounced.has(recipient.email) || optedOut || recentlySent) {
    await finishRecipient(job, token, "skipped");
    return;
  }
  const message = applyCandidateEmailTemplate(job.message, candidate, job.template);
  const messageHtml = applyCandidateEmailTemplate(job.messageHtml, candidate, job.template);
  let delivery;
  try {
    delivery = await sendCandidateOutreachEmail({ candidate, subject, message, messageHtml, fromEmail: job.fromEmail });
  } catch (error) {
    delivery = { sent: false, reason: describeMailError(error) };
  }
  const note = await auditDelivery(job, user, candidate, subject, message, delivery);
  const ambiguous = !delivery.sent && ["ETIMEDOUT", "ECONNECTION", "ESOCKET"].includes(delivery.code);
  await finishRecipient(job, token, delivery.sent ? "sent" : ambiguous ? "review" : "failed", delivery.reason || note);
}

export async function processCandidateEmailQueue({ organizationId, queueId, cursor }) {
  if (![organizationId, queueId].every((id) => /^[a-f\d]{24}$/i.test(id)) || !Number.isInteger(cursor) || cursor < 0) return;
  const organization = await Organization.findById(organizationId).lean();
  if (!workspaceAccessState(organization).allowed) throw new CandidateQueueDelay(3600);
  return runWithTenant({ organizationId, organizationSlug: organization.slug }, async () => {
    const accounts = await EmailAccount.find({}).select("+passEncrypted");
    return runWithTenant({ emailAccounts: accounts.map((account) => account.toRuntimeAccount()) }, () => processRecipient(queueId, cursor));
  });
}

export async function recoverCandidateEmailQueues() {
  const staleBefore = new Date(Date.now() - 20 * MINUTE);
  const day = new Date().toISOString().slice(0, 10);
  await forEachActiveOrganization(async () => {
    const jobs = await CandidateEmailQueue.find({ status: "Queued", nextAt: { $lt: staleBefore } }).lean();
    await Promise.all(jobs.map((job) => publishCandidateEmailQueue(job, `-recovery-${day}`)));
  });
}

export function startCandidateEmailQueues() {
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await forEachActiveOrganization(async (organization) => {
        const jobs = await CandidateEmailQueue.find({ status: "Queued", nextAt: { $lte: new Date() } }).lean();
        await Promise.all(jobs.map((job) => processCandidateEmailQueue({
          organizationId: String(organization._id), queueId: String(job._id), cursor: job.cursor
        }).catch((error) => {
          if (!(error instanceof CandidateQueueDelay)) console.error("Candidate email queue could not continue", error.name);
        })));
      });
    } catch (error) {
      console.error("Candidate email queues could not be checked", error.name);
    } finally {
      running = false;
    }
  }, 3000);
  timer.unref();
  return timer;
}
