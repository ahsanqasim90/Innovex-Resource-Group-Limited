import { QueueClient } from "@vercel/queue";
import "../server/src/tenancy/tenantPlugin.js";
import { connectDB } from "../server/src/config/db.js";
import { CandidateQueueDelay, processCandidateEmailQueue } from "../server/src/services/candidateEmailQueueService.js";

const queue = new QueueClient();
let database;

export default queue.handleNodeCallback(async (message) => {
  database ||= connectDB().catch((error) => {
    database = undefined;
    throw error;
  });
  await database;
  await processCandidateEmailQueue(message);
}, {
  visibilityTimeoutSeconds: 90,
  retry: (error) => ({ afterSeconds: error instanceof CandidateQueueDelay ? error.afterSeconds : 60 })
});
