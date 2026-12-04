import mongoose from "mongoose";

const recipientSchema = new mongoose.Schema({
  candidate: { type: mongoose.Schema.Types.ObjectId, required: true },
  email: { type: String, required: true }
}, { _id: false });

const queueSchema = new mongoose.Schema({
  createdBy: { type: mongoose.Schema.Types.ObjectId, required: true, ref: "User" },
  requestId: { type: String, required: true },
  fromEmail: { type: String, required: true },
  subject: { type: String, required: true },
  message: { type: String, required: true },
  messageHtml: String,
  template: { job: mongoose.Schema.Types.ObjectId, title: String, location: String, salary: String },
  batchSize: { type: Number, enum: [10, 20], required: true },
  recipients: [recipientSchema],
  matched: { type: Number, required: true },
  total: { type: Number, required: true },
  cursor: { type: Number, default: 0 },
  sent: { type: Number, default: 0 },
  failed: { type: Number, default: 0 },
  skipped: { type: Number, default: 0 },
  review: { type: Number, default: 0 },
  consecutiveFailures: { type: Number, default: 0 },
  lastIssue: String,
  status: { type: String, enum: ["Queued", "Paused", "Completed", "Cancelled"], default: "Queued" },
  active: { type: Boolean, default: true },
  nextAt: { type: Date, default: Date.now },
  leaseUntil: { type: Date, default: null },
  leaseToken: String
}, { timestamps: true });

queueSchema.index({ organization: 1, createdBy: 1, requestId: 1 }, { unique: true });
queueSchema.index({ organization: 1, fromEmail: 1 }, { unique: true, partialFilterExpression: { active: true } });
queueSchema.index({ organization: 1, status: 1, nextAt: 1 });

export default mongoose.model("CandidateEmailQueue", queueSchema);
