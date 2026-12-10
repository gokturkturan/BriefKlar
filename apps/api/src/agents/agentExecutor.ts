import { runInAgentScope } from "./agentScope";
import type { Agent, AgentContext, AgentReply, AgentTask } from "./types";

/** One task the orchestrator gives an agent, with the id of its stored task message */
export interface AgentAssignment<C> {
  agent: Agent<C>;
  task: AgentTask;
  context: AgentContext<C>;
  /** The AgentMessage that holds the task; unique per dispatch */
  messageId: string;
}

/**
 * Where an agent does its work. The orchestrator stays the hub either way: it stores the task and
 * the reply, keeps the run's limits and decides what comes next; the executor only decides in
 * which process the agent's `handle` runs.
 */
export interface AgentExecutor {
  run<C>(assignment: AgentAssignment<C>): Promise<AgentReply>;
}

/**
 * The agent runs in the process of the orchestrator, inside its scope, so every model request
 * made inside is logged with the run and the agent (agentScope.ts).
 */
export const inProcessExecutor: AgentExecutor = {
  run({ agent, task, context }) {
    return runInAgentScope({ runId: context.runId, agent: agent.name }, () => agent.handle(task, context));
  },
};
