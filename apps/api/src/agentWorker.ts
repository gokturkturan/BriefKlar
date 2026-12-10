import { env } from "./config/env";
import { startAgentWorkers } from "./agents/agentQueues";
import { LETTER_AGENTS } from "./agents/analyseLetter";
import { prisma } from "./lib/prisma";

/**
 * The agent workers, for AGENT_QUEUES=true: a process that takes the jobs of the letter agents
 * (agents/agentQueues.ts). AGENT_WORKER_AGENTS picks the agents, so busy ones can get processes
 * of their own, e.g. AGENT_WORKER_AGENTS=extractor,verifier on several machines and one process
 * for the rest.
 */
const letterAgents = Object.values(LETTER_AGENTS);
const wanted = env.AGENT_WORKER_AGENTS.split(",")
  .map((name) => name.trim())
  .filter(Boolean);

const unknown = wanted.filter((name) => !letterAgents.some((agent) => agent.name === name));
if (unknown.length > 0) {
  const known = letterAgents.map((agent) => agent.name).join(", ");
  console.error(`AGENT_WORKER_AGENTS: unknown agent(s) ${unknown.join(", ")}; the letter agents are ${known}`);
  process.exit(1);
}
if (!env.AGENT_QUEUES) {
  console.warn("AGENT_QUEUES is not true: the worker runs the agents itself and sends no jobs here");
}

const agents = wanted.length > 0 ? letterAgents.filter((agent) => wanted.includes(agent.name)) : letterAgents;
const stopAgents = startAgentWorkers(agents, { concurrency: env.AGENT_WORKER_CONCURRENCY });
console.log(`Agent workers for ${agents.map((agent) => agent.name).join(", ")}`);

const shutdown = async () => {
  await stopAgents();
  await prisma.$disconnect();
  process.exit(0);
};
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
