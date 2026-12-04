import EmailLog from "../models/EmailLog.js";

// Hostinger caps how many emails one mailbox may send per day; Innovex's plan allows 3,000.
// Going over gets the mailbox throttled or blocked, which stops every employee using it.
// Override with MAILBOX_DAILY_LIMIT in the environment if the plan ever changes.
export function mailboxDailyLimit() {
  const configured = Number(process.env.MAILBOX_DAILY_LIMIT);
  return Number.isFinite(configured) && configured > 0 ? Math.floor(configured) : 3000;
}

export function startOfUtcDay(date = new Date()) {
  const start = new Date(date);
  start.setUTCHours(0, 0, 0, 0);
  return start;
}

// Counts recipients (to + cc + bcc) sent from this mailbox since midnight UTC.
export async function mailboxSentToday(fromEmail, date = new Date()) {
  const rows = await EmailLog.aggregate([
    { $match: { fromEmail: String(fromEmail || "").toLowerCase().trim(), status: "Sent", createdAt: { $gte: startOfUtcDay(date) } } },
    { $group: { _id: null, total: { $sum: { $add: [{ $size: { $ifNull: ["$to", []] } }, { $size: { $ifNull: ["$cc", []] } }, { $size: { $ifNull: ["$bcc", []] } }] } } } }
  ]);
  return rows[0]?.total || 0;
}

export function dailyLimitReason(fromEmail, used, limit = mailboxDailyLimit()) {
  return `Today's sending limit for ${fromEmail} has been reached (${used} of ${limit}). Please continue tomorrow, or send from a different mailbox.`;
}

export function hasReachedDailyLimit(used, sentThisRun, limit = mailboxDailyLimit()) {
  return used + sentThisRun >= limit;
}

export function mailboxHourlyLimit() {
  const configured = Number(process.env.MAILBOX_HOURLY_LIMIT);
  return Number.isFinite(configured) && configured > 0 ? Math.floor(configured) : 250;
}

export function rollingWindowStart(date = new Date(), hours = 24) {
  return new Date(new Date(date).getTime() - hours * 60 * 60 * 1000);
}

async function mailboxRecipientsSince(fromEmail, since) {
  const normalized = String(fromEmail || "").toLowerCase().trim();
  if (!normalized) return 0;
  // Bounced messages still consumed the provider's allowance, so include them.
  const rows = await EmailLog.aggregate([
    { $match: { fromEmail: normalized, status: { $in: ["Sent", "Bounced"] }, createdAt: { $gte: since } } },
    { $group: { _id: null, total: { $sum: { $add: [{ $size: { $ifNull: ["$to", []] } }, { $size: { $ifNull: ["$cc", []] } }, { $size: { $ifNull: ["$bcc", []] } }] } } } }
  ]);
  return rows[0]?.total || 0;
}

export async function mailboxSentLastDay(fromEmail, date = new Date()) {
  return mailboxRecipientsSince(fromEmail, rollingWindowStart(date, 24));
}

export async function mailboxSentLastHour(fromEmail, date = new Date()) {
  return mailboxRecipientsSince(fromEmail, rollingWindowStart(date, 1));
}

export function hasReachedHourlyLimit(used, sentThisRun, limit = mailboxHourlyLimit()) {
  return used + sentThisRun >= limit;
}

export async function bouncedRecipientSet(addresses = [], since = rollingWindowStart(new Date(), 24 * 180)) {
  const normalized = [...new Set(addresses.map((value) => String(value || "").toLowerCase().trim()).filter(Boolean))];
  if (!normalized.length) return new Set();
  const rows = await EmailLog.find({
    status: "Bounced",
    bounceType: "Hard",
    createdAt: { $gte: since },
    $or: [{ to: { $in: normalized } }, { cc: { $in: normalized } }, { bcc: { $in: normalized } }]
  }).select("to cc bcc").lean();
  const bounced = new Set();
  rows.forEach((row) => [...(row.to || []), ...(row.cc || []), ...(row.bcc || [])].forEach((address) => {
    const value = String(address || "").toLowerCase().trim();
    if (normalized.includes(value)) bounced.add(value);
  }));
  return bounced;
}
