import "dotenv/config";
import { z } from "zod";

const PROVIDERS = ["anthropic", "openai"] as const;
export type ProviderName = (typeof PROVIDERS)[number];

const EnvSchema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    PORT: z.coerce.number().int().positive().default(4000),
    DATABASE_URL: z.string().min(1),
    REDIS_URL: z.string().min(1),
    UPLOAD_DIR: z.string().default("./uploads"),
    WEB_ORIGIN: z.string().default("http://localhost:5173"),

    // Letters the worker analyses at the same time
    DOCUMENT_WORKER_CONCURRENCY: z.coerce.number().int().positive().default(2),
    // true: each agent of the letter analysis runs as a job on its own queue, served by agent
    // workers (npm run start:agents), which can be scaled one agent at a time. false: the agents
    // run inside the worker. The messages and limits of a run are the same either way.
    AGENT_QUEUES: z
      .enum(["true", "false"])
      .default("false")
      .transform((value) => value === "true"),
    // How long the worker waits for an agent's reply, including the time the job waits for a free agent worker
    AGENT_QUEUE_TIMEOUT_MS: z.coerce.number().int().positive().default(5 * 60 * 1000),
    // Agents an agent worker serves, comma separated (intake, extractor, verifier, deadline,
    // translator); empty = all of them
    AGENT_WORKER_AGENTS: z.string().default(""),
    // Jobs an agent worker runs at the same time, per agent
    AGENT_WORKER_CONCURRENCY: z.coerce.number().int().positive().default(2),

    // Which provider answers, which one takes over when it is down, and which one embeds the
    // knowledge base. Changing the embedding provider requires running knowledge:seed again.
    // Model names change often, so models are configuration, not code.
    LLM_PROVIDER: z.enum(PROVIDERS).default("anthropic"),
    LLM_FALLBACK_PROVIDER: z.union([z.enum(PROVIDERS), z.literal("")]).default("openai"),
    LLM_EMBEDDING_PROVIDER: z.union([z.enum(PROVIDERS), z.literal("")]).default(""),
    // The provider of the verifier agent, which checks the analysis against the letter. Another
    // model than the extractor's, so the same misreading is not confirmed. Empty = no verification.
    LLM_VERIFIER_PROVIDER: z.union([z.enum(PROVIDERS), z.literal("")]).default("openai"),

    // Claude (Anthropic). Anthropic has no embedding model.
    ANTHROPIC_API_KEY: z.string().default(""),
    ANTHROPIC_MODEL: z.string().default("claude-haiku-5-5"),
    ANTHROPIC_FALLBACK_MODEL: z.string().default(""),
    // Only for keys that are not scoped to a workspace: the workspace the requests run in
    ANTHROPIC_WORKSPACE_ID: z.string().default(""),

    // OpenAI
    OPENAI_API_KEY: z.string().default(""),
    OPENAI_MODEL: z.string().default("gpt-6-luna"),
    OPENAI_FALLBACK_MODEL: z.string().default(""),
    OPENAI_EMBEDDING_MODEL: z.string().default("text-embedding-3-small"),
  })
  .transform((env) => ({
    ...env,
    // Anthropic has no embedding model, so OpenAI embeds unless configured otherwise
    LLM_EMBEDDING_PROVIDER: env.LLM_EMBEDDING_PROVIDER || "openai",
  }))
  .superRefine((env, ctx) => {
    if (env.LLM_EMBEDDING_PROVIDER === "anthropic") {
      ctx.addIssue({ code: "custom", path: ["LLM_EMBEDDING_PROVIDER"], message: "Anthropic has no embedding model" });
    }
    const used = new Set([
      env.LLM_PROVIDER,
      env.LLM_FALLBACK_PROVIDER,
      env.LLM_EMBEDDING_PROVIDER,
      env.LLM_VERIFIER_PROVIDER,
    ]);
    const keys = { anthropic: "ANTHROPIC_API_KEY", openai: "OPENAI_API_KEY" } as const;
    for (const provider of PROVIDERS) {
      if (used.has(provider) && !env[keys[provider]]) {
        ctx.addIssue({ code: "custom", path: [keys[provider]], message: `Needed for the ${provider} provider` });
      }
    }
  });

const parsed = EnvSchema.safeParse(process.env);

if (!parsed.success) {
  console.error("Invalid environment variables:", z.flattenError(parsed.error).fieldErrors);
  process.exit(1);
}

export const env = parsed.data;
