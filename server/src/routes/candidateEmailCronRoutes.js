import express from "express";
import { recoverCandidateEmailQueues } from "../services/candidateEmailQueueService.js";
import { rejectUnlessCron } from "../utils/cronAuth.js";

const router = express.Router();

router.get("/recover", async (req, res, next) => {
  try {
    if (rejectUnlessCron(req, res)) return;
    await recoverCandidateEmailQueues();
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

export default router;
