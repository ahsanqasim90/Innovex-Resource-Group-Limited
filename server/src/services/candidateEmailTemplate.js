export function applyCandidateEmailTemplate(template, candidate, job = {}) {
  const values = {
    name: candidate.name || "there",
    jobTitle: job.title || job.jobTitle || "",
    location: job.location || "",
    salary: job.salary || "",
    company: job.company || "Innovex Resource Group Limited",
    role: candidate.desiredRole || ""
  };
  return String(template || "").replace(/\{\{\s*(name|jobTitle|location|role|salary|company)\s*\}\}/gi, (_, key) => values[key] || "");
}
