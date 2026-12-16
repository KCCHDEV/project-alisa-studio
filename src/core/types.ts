import { z } from 'zod';

export type Role = 'system' | 'user' | 'assistant' | 'tool';

/** Execution modes exposed by the Codex-style workspace UI. */
export type AgentMode = 'ask' | 'plan' | 'code' | 'auto';

export type PlanItemStatus = 'pending' | 'in_progress' | 'completed' | 'blocked';

export interface PlanItem {
  id: string;
  title: string;
  status: PlanItemStatus;
}

export type GoalStatus = 'active' | 'completed' | 'paused' | 'blocked';

export interface GoalStep {
  id: string;
  title: string;
  status: PlanItemStatus;
}

export interface Goal {
  id: string;
  title: string;
  description?: string;
  status: GoalStatus;
  progress: number;
  steps: GoalStep[];
  createdAt: number;
  updatedAt: number;
}

export type SwarmAgentRole = 'explorer' | 'planner' | 'builder' | 'reviewer';
export type SwarmAgentStatus = 'queued' | 'working' | 'done' | 'error' | 'cancelled';

export interface SwarmAgent {
  id: string;
  role: SwarmAgentRole;
  label: string;
  status: SwarmAgentStatus;
  detail?: string;
  model?: string;
  startedAt?: number;
  completedAt?: number;
  durationMs?: number;
}

export interface ContextUsage {
  usedTokens: number;
  maxTokens: number;
  percent: number;
}

export interface ToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

export interface Message {
  id: string;
  role: Role;
  content: string;
  name?: string;
  tool_call_id?: string;
  tool_calls?: ToolCall[];
  timestamp: number;
  metadata?: {
    thought?: string;
    model?: string;
    tokensUsed?: number;
    cost?: number;
    error?: boolean;
    retryable?: boolean;
    supervisor?: boolean;
    supervisorRound?: number;
    directiveType?: 'continuation' | 'steering';
    /** Set on messages produced by an external CLI agent run. */
    cliAgent?: string;
  };
}

export interface ToolDefinition<TParams = any, TResult = any> {
  name: string;
  description: string;
  parameters: z.ZodType<TParams>;
  execute: (args: TParams, context: ExecutionContext) => Promise<TResult>;
  requiresApproval?: boolean;
}

/** A command to spawn instead of the host shell (sandbox container or WSL). */
export interface CommandPlan {
  command: string;
  args: string[];
  label: string;
}

export interface ExecutionContext {
  cwd: string;
  sessionId: string;
  env: Record<string, string>;
  /**
   * Set when the project runs agent commands in a Docker/Podman sandbox or WSL.
   * Returns null for folders the runtime cannot see, which then run on the host.
   */
  execWrapper?: (command: string, hostDir: string) => CommandPlan | null;
  /** Skill folders of plugins the project enabled in Alisa's plugin store. */
  pluginSkills?: { plugin: string; dir: string }[];
  emitEvent: (event: AgentEvent) => void;
  signal?: AbortSignal;
  requestApproval?: (action: string, details: Record<string, any>) => Promise<boolean>;
  goal?: Goal;
  updateGoal?: (goal: Goal | undefined) => void;
  /**
   * Present only for the coordinator agent. Its presence is what unlocks the
   * delegation and verification tools, so an ordinary worker can never spawn
   * other agents.
   */
  coordinator?: CoordinatorBridge;
}

/**
 * The slice of the orchestrator a coordinator agent is allowed to touch.
 *
 * Keeping this an interface rather than importing the registries directly is
 * what lets the coordinator be tested without a live server, and keeps the tool
 * surface narrow enough to reason about.
 */
export interface CoordinatorBridge {
  listWorkers(): WorkerHandle[];
  delegate(request: DelegateRequest): Promise<WorkerHandle>;
  getWorker(id: string): WorkerHandle | undefined;
  collectWorker(id: string): Promise<WorkerReport>;
  mergeWorker(request: MergeRequest): Promise<MergeReport>;
  removeWorker(id: string, deleteBranch: boolean): Promise<void>;
  verify(request: VerifyRequest, signal?: AbortSignal): Promise<VerifyReport>;
  stopAll(): number;
}

export interface DelegateRequest {
  title: string;
  prompt: string;
  engine: 'alisa' | 'cli';
  cliAgentId?: string;
  model?: string;
  /** Reuse an existing worktree instead of creating one. */
  reuseWorktreeId?: string;
}

export interface WorkerHandle {
  id: string;
  worktreeId: string;
  title: string;
  engine: 'alisa' | 'cli';
  cliAgentId?: string;
  branch: string;
  status: 'running' | 'done' | 'error' | 'cancelled';
  detail: string;
  startedAt: number;
  completedAt?: number;
  durationMs?: number;
  changedFiles: number;
  additions: number;
  deletions: number;
}

export interface WorkerReport {
  id: string;
  title: string;
  status: WorkerHandle['status'];
  detail: string;
  branch: string;
  summary: string;
  changedFiles: string[];
}

export interface MergeRequest {
  id: string;
  message?: string;
  /** Stage and commit outstanding changes before merging. */
  commitMessage?: string;
}

export interface MergeReport {
  merged: boolean;
  alreadyUpToDate: boolean;
  conflicted: boolean;
  message: string;
  branch: string;
}

export interface VerifyRequest {
  /** Verification runs here: a worktree, or the main workspace. */
  worktreeId?: string;
  includeBuild?: boolean;
  timeoutMs?: number;
}

export interface VerifyReport {
  worktreeId: string;
  passed: boolean;
  /** Compact per-command verdicts, already trimmed for a prompt. */
  checks: Array<{ kind: string; passed: boolean; summary: string }>;
  overall: string;
  failures: string[];
}

export type AgentStatus = 'idle' | 'thinking' | 'acting' | 'waiting_approval' | 'self_correcting' | 'error' | 'done';

export interface AgentEventMeta {
  agentId?: string;
  agentRole?: SwarmAgentRole;
}

export type AgentEvent =
  | ({ type: 'status_change'; status: AgentStatus; detail?: string } & AgentEventMeta)
  | ({ type: 'token_stream'; delta: string } & AgentEventMeta)
  | ({ type: 'thought_stream'; delta: string } & AgentEventMeta)
  | ({ type: 'stream_reset' } & AgentEventMeta)
  | ({ type: 'retry_attempt'; attempt: number; maxRetries: number; error: string; delayMs: number; model?: string; switchedTo?: string } & AgentEventMeta)
  | ({ type: 'context_usage'; usage: ContextUsage } & AgentEventMeta)
  | ({ type: 'plan_update'; items: PlanItem[] } & AgentEventMeta)
  | ({ type: 'goal_update'; goal?: Goal } & AgentEventMeta)
  | ({ type: 'swarm_update'; agents: SwarmAgent[]; phase?: string } & AgentEventMeta)
  | ({ type: 'tool_call_start'; toolName: string; toolCallId: string; args: Record<string, any> } & AgentEventMeta)
  | ({ type: 'tool_call_end'; toolName: string; toolCallId: string; result: any; error?: string } & AgentEventMeta)
  | ({ type: 'approval_requested'; action: string; details: Record<string, any>; resolveId: string } & AgentEventMeta)
  | ({ type: 'supervisor_intervention'; directive: string; reason: 'drift' | 'incomplete' | 'error' } & AgentEventMeta)
  | ({ type: 'message_added'; message: Message } & AgentEventMeta)
  | ({ type: 'session_updated'; activeFile?: string; modifiedFiles?: string[] } & AgentEventMeta)
  | ({ type: 'error'; message: string } & AgentEventMeta);

export interface SessionState {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  model: string;
  messages: Message[];
  activePlan: string[];
  modifiedFiles: string[];
  status: AgentStatus;
  mode?: AgentMode;
  plan?: PlanItem[];
  goal?: Goal;
  swarm?: boolean;
  contextUsage?: ContextUsage;
}
