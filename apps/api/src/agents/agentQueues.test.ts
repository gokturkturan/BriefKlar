import { randomUUID } from "node:crypto";
import { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AgentMessage, LetterExtraction, ProgressEvent } from "@briefklar/shared";
import { env } from "../config/env";
import { LLMError } from "../llm/errors";
import { LLMValidationError } from "../llm/generateStructured";
import { currentAgentScope } from "./agentScope";
import {
  decodeCaseFile,
  encodeCaseFile,
  mergeCaseFile,
  QueuedAgentExecutor,
  reviveError,
  serializeError,
  startAgentWorkers,
} from "./agentQueues";
import type { AgentStore } from "./agentStore";
import { analyseLetter, type LetterAgents } from "./analyseLetter";
import type { DocumentCaseFile } from "./documentCaseFile";
import { Orchestrator } from "./orchestrator";
import type { Agent } from "./types";

vi.mock("../lib/prisma", () => ({ prisma: {} }));

const RUN_ID = "00000000-0000-4000-8000-000000000001";

describe("case file codec", () => {
  it("leaves out the uploaded file and keeps dates", () => {
    const createdAt = new Date("2026-11-20T09:30:00.000Z");
    const caseFile = { documentId: "doc-1", file: Buffer.from("%PDF"), savedExtraction: { id: "e-1", createdAt } };

    const decoded = decodeCaseFile<typeof caseFile>(encodeCaseFile(caseFile));

    expect(decoded).toEqual({ documentId: "doc-1", savedExtraction: { id: "e-1", createdAt } });
    expect(decoded.savedExtraction.createdAt).toBeInstanceOf(Date);
  });

  it("takes over what the agent wrote and keeps the file", () => {
    const file = Buffer.from("%PDF");
    const target: Record<string, unknown> = { documentId: "doc-1", file, verdict: { issues: [] } };

    mergeCaseFile(target, { documentId: "doc-1", model: "m", extraction: { urgency: "HIGH" } });

    expect(target).toEqual({ documentId: "doc-1", file, model: "m", extraction: { urgency: "HIGH" } });
  });
});

describe("errors across processes", () => {
  it("revives an LLMError with its code and retry decision", () => {
    const err = new LLMError("429 from provider", true, "Rate limited", "AI_RATE_LIMITED", 429, "model-a");

    const revived = reviveError(serializeError(err));

    expect(revived).toBeInstanceOf(LLMError);
    expect(revived).toMatchObject({
      message: "429 from provider",
      retryable: true,
      userMessage: "Rate limited",
      code: "AI_RATE_LIMITED",
      statusCode: 429,
      model: "model-a",
    });
  });

  it("revives a validation error as its class and other errors by name", () => {
    expect(reviveError(serializeError(new LLMValidationError("bad JSON")))).toBeInstanceOf(LLMValidationError);
    const other = new TypeError("boom");
    expect(reviveError(serializeError(other))).toMatchObject({ name: "TypeError", message: "boom" });
  });
});

/** The queues need Redis (REDIS_URL); without it this part is not run */
async function redisReachable(): Promise<boolean> {
  const redis = new Redis(env.REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 0, connectTimeout: 1000 });
  try {
    await redis.connect();
    return (await redis.ping()) === "PONG";
  } catch {
    return false;
  } finally {
    redis.disconnect();
  }
}

const redisUp = await redisReachable();

function memoryStore() {
  const messages: AgentMessage[] = [];
  const store: AgentStore = {
    startRun: async () => ({ id: RUN_ID }),
    recordMessage: async (message) => {
      messages.push(message);
    },
    llmCallCount: async () => 0,
    finishRun: vi.fn(async () => {}),
    waitForUser: vi.fn(async () => {}),
    resumeRun: vi.fn(async () => true),
  };
  return { store, messages };
}

const extraction = { letterType: "TAX", urgency: "HIGH", deadlines: [] } as unknown as LetterExtraction;

describe.skipIf(!redisUp)("agents on their own queues", () => {
  const prefix = `briefklar-test-${randomUUID()}`;
  const scopes: unknown[] = [];

  const agents: LetterAgents = {
    intake: {
      name: "intake",
      async handle(_task, { caseFile }) {
        caseFile.intake = { isOfficialLetter: true, scanQuality: "GOOD", model: "m" } as DocumentCaseFile["intake"];
        return { kind: "result", wrote: ["intake"], summary: "official" };
      },
    },
    extractor: {
      name: "extractor",
      async handle(task, { caseFile, report }) {
        scopes.push(currentAgentScope());
        await report("extracting");
        caseFile.extraction = extraction;
        caseFile.model = "m";
        caseFile.promptVersion = "extract-letter@3";
        if (task.notes.length > 0) caseFile.revisions = (caseFile.revisions ?? 0) + 1;
        return { kind: "result", wrote: ["extraction"], summary: task.notes.length ? "revised" : "analysed" };
      },
    },
    verifier: {
      name: "verifier",
      async handle(_task, { caseFile }) {
        if (caseFile.revisions) return { kind: "result", wrote: ["verdict"], summary: "ok" };
        return {
          kind: "revise",
          target: "extraction",
          issues: [{ field: "urgency", problem: "too high", evidence: "Bitte zahlen Sie bei Gelegenheit" }],
        };
      },
    },
    deadline: {
      name: "deadline",
      usesModel: false,
      async handle(_task, { caseFile }) {
        caseFile.savedExtraction = { id: "e-1", createdAt: new Date("2026-11-20T09:30:00.000Z") } as DocumentCaseFile["savedExtraction"];
        return { kind: "result", wrote: ["extraction", "deadlines"], summary: "stored" };
      },
    },
    translator: {
      name: "translator",
      async handle() {
        throw new LLMError("overloaded", true, "Overloaded", "AI_OVERLOADED", 503);
      },
    },
  };

  let stopWorkers: () => Promise<void>;
  let executor: QueuedAgentExecutor;

  beforeAll(() => {
    stopWorkers = startAgentWorkers(Object.values(agents) as Agent<DocumentCaseFile>[], { concurrency: 1, prefix });
    executor = new QueuedAgentExecutor(10_000, prefix);
  });

  afterAll(async () => {
    await executor.close();
    await stopWorkers();
    const redis = new Redis(env.REDIS_URL);
    const keys = await redis.keys(`${prefix}:*`);
    if (keys.length > 0) await redis.del(...keys);
    redis.disconnect();
  });

  it("runs the plan of a letter through the queues with the same messages", async () => {
    const { store, messages } = memoryStore();
    const file = Buffer.from("%PDF");
    const caseFile: DocumentCaseFile = {
      documentId: "doc-1",
      fileKey: "file-1",
      mimeType: "application/pdf",
      language: "en",
      file,
    };
    const progress: ProgressEvent[] = [];
    const orchestrator = new Orchestrator(RUN_ID, caseFile, {
      store,
      executor,
      onProgress: async (event) => {
        progress.push(event);
      },
    });

    await analyseLetter(orchestrator, agents);

    expect(messages.map((m) => `${m.from}>${m.to}:${m.payload.kind}`)).toEqual([
      "orchestrator>intake:task",
      "intake>orchestrator:result",
      "orchestrator>extractor:task",
      "extractor>orchestrator:result",
      "orchestrator>verifier:task",
      "verifier>orchestrator:revise",
      "orchestrator>extractor:task",
      "extractor>orchestrator:result",
      "orchestrator>verifier:task",
      "verifier>orchestrator:result",
      "orchestrator>deadline:task",
      "deadline>orchestrator:result",
    ]);
    // What the agents wrote in the agent workers is in the orchestrator's case file
    expect(caseFile.intake?.isOfficialLetter).toBe(true);
    expect(caseFile.revisions).toBe(1);
    expect(caseFile.savedExtraction?.createdAt).toBeInstanceOf(Date);
    expect(caseFile.file).toBe(file);
    // The correction notes reached the extractor's worker with the task
    const correction = messages[6].payload;
    expect(correction.kind === "task" && correction.notes).toHaveLength(1);
    // Steps reported in the agent worker reach the browser, and requests are logged with the run
    await vi.waitFor(() =>
      expect(progress).toContainEqual({ status: "PROCESSING", step: "extracting", agent: "extractor" }),
    );
    expect(scopes).toContainEqual({ runId: RUN_ID, agent: "extractor" });
  });

  it("stores an agent's failure and throws it as the class the job knows", async () => {
    const { store, messages } = memoryStore();
    const caseFile: DocumentCaseFile = { documentId: "doc-2", fileKey: "f", mimeType: "application/pdf", language: "tr" };
    const orchestrator = new Orchestrator(RUN_ID, caseFile, { store, executor, onProgress: async () => {} });

    const failure = orchestrator.dispatch(agents.translator, "Translate");

    await expect(failure).rejects.toBeInstanceOf(LLMError);
    await expect(failure).rejects.toMatchObject({ code: "AI_OVERLOADED", retryable: true });
    expect(messages.at(-1)?.payload).toMatchObject({ kind: "error", code: "AI_OVERLOADED", retryable: true });
  });

  it("gives up when no worker serves the agent's queue", async () => {
    const lonely = new QueuedAgentExecutor(300, `${prefix}-unserved`);
    const { store } = memoryStore();
    const caseFile: DocumentCaseFile = { documentId: "doc-3", fileKey: "f", mimeType: "application/pdf", language: null };
    const orchestrator = new Orchestrator(RUN_ID, caseFile, { store, executor: lonely, onProgress: async () => {} });

    await expect(orchestrator.dispatch(agents.intake, "Classify")).rejects.toMatchObject({
      name: "AgentQueueTimeoutError",
    });
    await lonely.close();
  });
});
