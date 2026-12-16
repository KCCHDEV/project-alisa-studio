import { Agent, type AgentOptions } from './agent.ts';
import { ToolRegistry } from '../tools/registry.ts';
import { COORDINATOR_TOOLS, coordinatorSystemPrompt } from './coordinator.ts';
import { LLMClient } from '../llm/client.ts';
import type { AgentEvent, CoordinatorBridge, Goal, Message } from './types.ts';

export interface SuperAgentOptions {
  cwd: string;
  sessionId: string;
  /** The goal the coordinator has to satisfy. */
  goal: string;
  coordinator: CoordinatorBridge;
  workspace: string;
  maxParallel: number;
  cliAgents: Array<{ id: string; label: string }>;
  autoApprove: boolean;
  signal?: AbortSignal;
  stopWorker?: (id: string) => void;
  llmConfig: ConstructorParameters<typeof LLMClient>[0];
  contextWindow?: number;
  maxIterations?: number;
  /** Existing session goal to track, distinct from the `goal` task text. */
  sessionGoal?: Goal;
  onEvent: (event: AgentEvent) => void;
  onGoalUpdate?: (goal: Goal | undefined) => void;
  requestApproval?: AgentOptions['requestApproval'];
  pluginSkills?: AgentOptions['pluginSkills'];
  alwaysOnRules?: AgentOptions['alwaysOnRules'];
}

export interface SuperAgentResult {
  status: 'done' | 'error' | 'cancelled';
  detail: string;
  /** Final assistant message, used as the coordinator's own report. */
  summary: string;
  messages: Message[];
  workersStarted: number;
}

/**
 * Build the coordinator's tool set.
 *
 * It keeps the ordinary worker tools, because a coordinator still has to read
 * code to write good subtask prompts, and adds the coordination tools on top.
 */
export function createCoordinatorToolRegistry(): ToolRegistry {
  const registry = new ToolRegistry();
  for (const tool of COORDINATOR_TOOLS) registry.register(tool);
  return registry;
}

/**
 * Run the Super Agent: one agent whose tools include delegating work to other
 * agents and verifying the result with the project's own checks.
 *
 * The coordinator bridge is attached to the agent rather than passed per tool
 * call, so a worker agent — which never sets it — cannot reach the delegation
 * tools even if it guesses a tool name.
 */
export async function runSuperAgent(options: SuperAgentOptions): Promise<SuperAgentResult> {
  options.signal?.throwIfAborted();
  const startedWorkers = new Set<string>();
  const bridge: CoordinatorBridge = {
    delegate: async request => {
      options.signal?.throwIfAborted();
      const worker = await options.coordinator.delegate(request);
      startedWorkers.add(worker.id);
      if (options.signal?.aborted) options.stopWorker?.(worker.id);
      return worker;
    },
    listWorkers: () => options.coordinator.listWorkers(),
    getWorker: id => options.coordinator.getWorker(id),
    collectWorker: id => options.coordinator.collectWorker(id),
    mergeWorker: request => options.coordinator.mergeWorker(request),
    removeWorker: (id, deleteBranch) => options.coordinator.removeWorker(id, deleteBranch),
    verify: request => options.coordinator.verify(request, options.signal),
    stopAll: () => options.coordinator.stopAll(),
  };

  const agent = new Agent({
    cwd: options.cwd,
    sessionId: options.sessionId,
    mode: 'code',
    // The coordinator spends its budget on planning and judging rather than on
    // editing files, but it still needs room for a delegate/poll/merge loop.
    maxIterations: options.maxIterations ?? 80,
    contextWindow: options.contextWindow,
    autoApprove: options.autoApprove,
    goal: options.sessionGoal,
    llm: new LLMClient(options.llmConfig),
    toolRegistry: createCoordinatorToolRegistry(),
    coordinator: bridge,
    requestApproval: options.requestApproval,
    pluginSkills: options.pluginSkills,
    alwaysOnRules: options.alwaysOnRules,
    onEvent: options.onEvent,
    onGoalUpdate: options.onGoalUpdate,
  });

  const systemPrompt = coordinatorSystemPrompt({
    workspace: options.workspace,
    maxParallel: options.maxParallel,
    cliAgents: options.cliAgents,
    autoApprove: options.autoApprove,
  });

  const goalTurn = buildGoalTurn(options.goal);
  const seeded: Message[] = [
    { id: `sys_${Date.now()}`, role: 'system', content: systemPrompt, timestamp: Date.now() },
    {
      id: `user_${Date.now()}`,
      role: 'user',
      content: goalTurn,
      timestamp: Date.now(),
    },
  ];

  const stop = () => {
    agent.abort();
    for (const id of startedWorkers) options.stopWorker?.(id);
  };
  options.signal?.addEventListener('abort', stop, { once: true });
  let messages: Message[];
  try {
    messages = await agent.runTask(goalTurn, seeded, []);
  } finally {
    options.signal?.removeEventListener('abort', stop);
  }
  const status = agent.getStatus();
  const lastAssistant = [...messages].reverse().find(message => message.role === 'assistant' && message.content.trim());

  const result: SuperAgentResult = {
    status: status === 'done' ? 'done' : status === 'idle' ? 'cancelled' : 'error',
    detail: status === 'done'
      ? 'Coordinator finished'
      : status === 'idle'
        ? 'Cancelled'
        : 'Coordinator ended without finishing',
    summary: lastAssistant?.content ?? '',
    messages,
    workersStarted: startedWorkers.size,
  };

  options.onEvent({ type: 'status_change', status: status === 'done' ? 'done' : status === 'idle' ? 'idle' : 'error', detail: result.detail });
  return result;
}

/**
 * The goal turn.
 *
 * It restates the working rules on the user side too, because models weight the
 * most recent instruction more heavily than the system prompt.
 */
function buildGoalTurn(goal: string): string {
  return [
    `Goal: ${goal}`,
    '',
    'Work through this using delegate_tasks, check_workers, collect_worker, run_verification and merge_worker.',
    'Start by deciding the subtasks, then delegate. Poll until the workers finish, read what they report, run the checks yourself, and only then merge what is good.',
    'When a check fails, send the failing test names back verbatim in a follow-up task.',
  ].join('\n');
}
