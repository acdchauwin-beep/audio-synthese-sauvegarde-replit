import { randomUUID } from "node:crypto";

// Analyses en cours ou terminées, gardées en mémoire du serveur.
// Si le serveur redémarre, elles sont perdues (l'enregistrement reste sur l'appareil de l'utilisateur).

export type JobStatus = "queued" | "running" | "done" | "error";

export type Job = {
  id: string;
  status: JobStatus;
  fileName: string;
  createdAt: number;
  updatedAt: number;
  result?: unknown;
  error?: string;
};

const MAX_CONCURRENT_JOBS = 2;
const MAX_QUEUED_JOBS = 8;
const JOB_TTL_MS = 6 * 60 * 60 * 1000;

const jobs = new Map<string, Job>();
const waiting: Array<() => Promise<void>> = [];
let active = 0;

export function createJob(fileName: string): Job {
  const now = Date.now();
  const job: Job = { id: randomUUID(), status: "queued", fileName, createdAt: now, updatedAt: now };
  jobs.set(job.id, job);
  return job;
}

export function getJob(id: string): Job | undefined {
  return jobs.get(id);
}

export function updateJob(id: string, patch: Partial<Omit<Job, "id" | "createdAt">>): void {
  const job = jobs.get(id);
  if (!job) return;
  Object.assign(job, patch, { updatedAt: Date.now() });
}

export function queueIsFull(): boolean {
  return waiting.length >= MAX_QUEUED_JOBS;
}

function pump(): void {
  while (active < MAX_CONCURRENT_JOBS && waiting.length > 0) {
    const task = waiting.shift();
    if (!task) break;
    active += 1;
    task()
      .catch(() => undefined)
      .finally(() => {
        active -= 1;
        pump();
      });
  }
}

export function enqueueJob(task: () => Promise<void>): void {
  waiting.push(task);
  pump();
}

// Nettoyage des anciennes analyses (toutes les 10 minutes).
const cleanup = setInterval(() => {
  const limit = Date.now() - JOB_TTL_MS;
  for (const [id, job] of jobs) {
    if (job.updatedAt < limit && (job.status === "done" || job.status === "error")) jobs.delete(id);
  }
}, 10 * 60 * 1000);
cleanup.unref();
