import { Queue, QueueEvents, Worker, type Job } from "bullmq";
import { isErrorCode, PROCESSING_STEPS, type AgentName, type ProcessingStep } from "@briefklar/shared";
import { createRedisConnection } from "../lib/redis";
import { LLMError } from "../llm/errors";
import { LLMValidationError } from "../llm/generateStructured";
import { inProcessExecutor, type AgentAssignment, type AgentExecutor } from "./agentExecutor";
import type { Agent, AgentReply, AgentTask } from "./types";

/**
 * Distributed agents: every agent has its own BullMQ queue, and a task of the orchestrator is a
 * job on the queue of its agent. Agent workers (agentWorker.ts) take the jobs, so a busy agent
 * (the extractor) can get more processes than a cheap one (the deadline agent).
 *
 * The orchestrator stays the hub: it adds the job, waits for it and stores the reply as before,
 * so the messages, the limits and the retries of the run do not change. The plan is decided step
 * by step (a correction round only follows a `revise`), which is why the jobs are added one at a
 * time instead of as a fixed tree. The case file travels with the job as JSON and comes back with
 * what the agent wrote; the uploaded file is not sent, the agent worker reads it from storage.
 */

export const agentQueueName = (agent: AgentName): string => `agent-${agent}`;

export interface AgentJobData {
  runId: string;
  task: AgentTask;
  /** The case file, encoded with encodeCaseFile */
  caseFile: string;
}

export type AgentJobResult =
  | { ok: true; reply: AgentReply; caseFile: string }
  | { ok: false; error: SerializedError };

/** An agent did not answer in time: no worker serves its queue, or all of them are busy */
export class AgentQueueTimeoutError extends Error {
  constructor(agent: AgentName, timeoutMs: number) {
    super(`No reply from the ${agent} agent's queue within ${Math.round(timeoutMs / 1000)}s`);
    this.name = "AgentQueueTimeoutError";
  }
}

// --- The case file as JSON ---------------------------------------------------------------------

/**
 * JSON of a case file. Buffers (the uploaded file) are left out, dates (a stored analysis'
 * createdAt) are kept as dates.
 */
export function encodeCaseFile(caseFile: object): string {
  return JSON.stringify(caseFile, function (this: Record<string, unknown>, key, value: unknown) {
    const raw = this[key];
    if (Buffer.isBuffer(raw)) return undefined;
    if (raw instanceof Date) return { $date: raw.toISOString() };
    return value;
  });
}

export function decodeCaseFile<C>(json: string): C {
  return JSON.parse(json, (_key, value: unknown) => {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const keys = Object.keys(value);
      const date = (value as { $date?: unknown }).$date;
      if (keys.length === 1 && typeof date === "string") return new Date(date);
    }
    return value;
  }) as C;
}

/**
 * Takes over what the agent wrote into the orchestrator's case file. Buffers stay (the agent
 * worker does not send the file back); every other field is what the agent left.
 */
export function mergeCaseFile(target: object, updated: object): void {
  const into = target as Record<string, unknown>;
  for (const key of Object.keys(into)) {
    if (!(key in updated) && !Buffer.isBuffer(into[key])) delete into[key];
  }
  Object.assign(into, updated);
}

// --- Errors across processes -------------------------------------------------------------------

export interface SerializedError {
  name: string;
  message: string;
  /** Set for an LLMError, so the job decides about retries and the page shows the same message */
  llm?: { retryable: boolean; userMessage: string; code: string; statusCode?: number; model?: string };
}

export function serializeError(err: unknown): SerializedError {
  if (err instanceof LLMError) {
    const { retryable, userMessage, code, statusCode, model } = err;
    return { name: err.name, message: err.message, llm: { retryable, userMessage, code, statusCode, model } };
  }
  if (err instanceof Error) return { name: err.name, message: err.message };
  return { name: "Error", message: String(err) };
}

/** The error the agent threw, as the class the job's error handling knows */
export function reviveError(error: SerializedError): Error {
  if (error.llm && isErrorCode(error.llm.code)) {
    const { retryable, userMessage, code, statusCode, model } = error.llm;
    return new LLMError(error.message, retryable, userMessage, code, statusCode, model);
  }
  if (error.name === "LLMValidationError") return new LLMValidationError(error.message);
  const revived = new Error(error.message);
  revived.name = error.name;
  return revived;
}

// --- The orchestrator's side -------------------------------------------------------------------

function isStepProgress(value: unknown): value is { step: ProcessingStep } {
  const step = (value as { step?: unknown } | null)?.step;
  return typeof step === "string" && (PROCESSING_STEPS as readonly string[]).includes(step);
}

interface AgentChannel {
  queue: Queue<AgentJobData, AgentJobResult>;
  events: QueueEvents;
  ready: Promise<unknown>;
}

/**
 * Runs each agent as a job on its queue and waits for the reply. Progress steps the agent
 * reports reach the orchestrator through the queue's events, so the browser sees them as before.
 */
export class QueuedAgentExecutor implements AgentExecutor {
  private readonly channels = new Map<AgentName, AgentChannel>();
  /** Progress callbacks of the jobs this process waits for, by job id */
  private readonly reporters = new Map<string, (step: ProcessingStep) => Promise<void>>();

  constructor(
    private readonly timeoutMs: number,
    /** BullMQ key prefix; tests use their own */
    private readonly prefix?: string,
  ) {}

  async run<C>({ agent, task, context, messageId }: AgentAssignment<C>): Promise<AgentReply> {
    const channel = this.channel(agent.name);
    await channel.ready; // listening before the job is added, so no event is missed
    this.reporters.set(messageId, context.report);

    try {
      const job = await channel.queue.add(
        agent.name,
        { runId: context.runId, task, caseFile: encodeCaseFile(context.caseFile as object) },
        { jobId: messageId },
      );

      let result: AgentJobResult;
      try {
        result = await job.waitUntilFinished(channel.events, this.timeoutMs);
      } catch (err) {
        if (err instanceof Error && /timed out/.test(err.message)) {
          // A job nobody took is not worth doing later; one that is running cannot be removed
          await job.remove().catch(() => {});
          throw new AgentQueueTimeoutError(agent.name, this.timeoutMs);
        }
        throw err; // the agent worker failed outside the agent (crash, stalled job)
      }

      if (!result.ok) throw reviveError(result.error);
      mergeCaseFile(context.caseFile as object, decodeCaseFile<object>(result.caseFile));
      return result.reply;
    } finally {
      this.reporters.delete(messageId);
    }
  }

  async close(): Promise<void> {
    const channels = [...this.channels.values()];
    this.channels.clear();
    await Promise.allSettled(channels.flatMap((c) => [c.queue.close(), c.events.close()]));
  }

  private channel(agent: AgentName): AgentChannel {
    let channel = this.channels.get(agent);
    if (!channel) {
      const name = agentQueueName(agent);
      const queue = new Queue<AgentJobData, AgentJobResult>(name, {
        connection: createRedisConnection(),
        prefix: this.prefix,
        defaultJobOptions: {
          // The document job retries the run; an agent job is tried once
          attempts: 1,
          removeOnComplete: { age: 3600, count: 1000 },
          removeOnFail: { count: 5000 },
        },
      });
      const events = new QueueEvents(name, { connection: createRedisConnection(), prefix: this.prefix });
      events.on("progress", ({ jobId, data }) => {
        const report = this.reporters.get(jobId);
        if (report && isStepProgress(data)) {
          report(data.step).catch((err: unknown) => console.error(`Could not pass on progress of ${jobId}:`, err));
        }
      });
      channel = { queue, events, ready: events.waitUntilReady() };
      this.channels.set(agent, channel);
    }
    return channel;
  }
}

// --- The agent workers' side -------------------------------------------------------------------

/** Runs one agent job: the agent works on the case file of the job and its reply goes back */
export async function runAgentJob<C>(agent: Agent<C>, job: Job<AgentJobData>): Promise<AgentJobResult> {
  const { runId, task } = job.data;
  const caseFile = decodeCaseFile<C>(job.data.caseFile);
  try {
    const reply = await inProcessExecutor.run({
      agent,
      task,
      messageId: job.id ?? "",
      context: { runId, caseFile, report: (step) => job.updateProgress({ step }) },
    });
    return { ok: true, reply, caseFile: encodeCaseFile(caseFile as object) };
  } catch (err) {
    // A failure of the agent is an answer too: the orchestrator stores it and the document job
    // decides about retries, as when the agent runs in its process
    return { ok: false, error: serializeError(err) };
  }
}

/** Starts a worker for each agent's queue; returns a function that stops them */
export function startAgentWorkers<C>(
  agents: Agent<C>[],
  options: { concurrency: number; prefix?: string },
): () => Promise<void> {
  const workers = agents.map((agent) => {
    const worker = new Worker<AgentJobData, AgentJobResult>(agentQueueName(agent.name), (job) => runAgentJob(agent, job), {
      connection: createRedisConnection(),
      prefix: options.prefix,
      concurrency: options.concurrency,
      // A job left behind by a crashed worker fails instead of running twice; the document job retries the run
      maxStalledCount: 0,
    });
    worker.on("ready", () => console.log(`Agent worker listening on queue "${agentQueueName(agent.name)}"`));
    worker.on("failed", (job, err) => console.error(`Agent job ${job?.id} (${agent.name}) failed:`, err.message));
    return worker;
  });
  return async () => {
    await Promise.allSettled(workers.map((worker) => worker.close()));
  };
}
