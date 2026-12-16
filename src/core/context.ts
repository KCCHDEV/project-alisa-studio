import type { Message } from './types.ts';

export interface ActiveSkill {
  name: string;
  content?: string;
}

/** A deliberately conservative estimate used for the context meter. */
export function estimateMessageTokens(messages: Message[]): number {
  const serialized = messages.reduce((total, message) => {
    const toolCalls = message.tool_calls ? JSON.stringify(message.tool_calls) : '';
    return total + (message.content?.length || 0) + toolCalls.length + 24;
  }, 0);
  return Math.max(0, Math.ceil(serialized / 4));
}

export class ContextManager {
  private systemPrompt: string;
  private maxContextTokens: number;

  constructor(systemPrompt?: string, maxTokens = 64000) {
    this.systemPrompt = systemPrompt || this.getDefaultSystemPrompt();
    this.maxContextTokens = maxTokens;
  }

  setSystemPrompt(prompt: string) {
    this.systemPrompt = prompt;
  }

  getDefaultSystemPrompt(): string {
    return `# PROJECT ALISA STUDIO — Autonomous AI Coding & Execution Harness

You are **Alisa (อลิสา)**, a world-class AI coding assistant and full-stack software engineer.
You work directly on the user's workspace using available tools to inspect, plan, write, test, and verify code.

## Core Rules:
1. **Explore before changing**: Read and inspect relevant files before modifying anything.
2. **Minimal, Safe Changes**: Prefer targeted edits using \`patch_file\` over replacing whole files.
3. **Preserve User Work**: Never delete or overwrite working logic blindly.
4. **Self-Healing**: If a command or tool returns an error, analyze the root cause and fix it.
5. **Zero Sloppy Code**: Write complete, robust, type-safe, and production-ready code with error handling.
6. **Polite & Clear**: Communicate politely in Thai first with technical clarity.

Always verify your changes and provide clear summaries of what was accomplished!
`;
  }

  /**
   * Prepare the messages array for the LLM, ensuring system prompt is at the top
   * and compacting old messages if token limits are approached.
   */
  prepareMessages(history: Message[], workspaceSummary?: string, activeSkills: ActiveSkill[] = [], alwaysOn: ActiveSkill[] = []): Message[] {
    let fullSystem = this.systemPrompt;
    if (workspaceSummary) {
      fullSystem += `\n\n## Workspace State:\n${workspaceSummary}`;
    }
    const rules = alwaysOn.filter(rule => rule.name.trim() && rule.content?.trim());
    if (rules.length > 0) {
      // What these plugins' session-start hooks give Claude Code, adapted to
      // this harness: their "Skill" tool is manage_skill here.
      fullSystem += `\n\n## Always-on plugins (installed with Alisa)
These rules apply to every task. Where they say to use the \`Skill\` tool or invoke a skill such as \`superpowers:brainstorming\`, call \`manage_skill\` with action \`load\` and that name (\`list\` shows every skill). Hooks, status lines and slash commands they mention exist only in Claude Code; skip those parts here.

${rules.map(rule => `### ${rule.name}\n${rule.content!.trim().slice(0, 12000)}`).join('\n\n')}`;
    }
    if (activeSkills.length > 0) {
      const skillText = activeSkills
        .filter((skill) => skill.name.trim())
        .map((skill) => {
          const content = skill.content?.trim();
          return content
            ? `### ${skill.name}\n${content.slice(0, 8000)}`
            : `### ${skill.name}\nUse this selected skill's focus while completing the task.`;
        })
        .join('\n\n');
      if (skillText) {
        fullSystem += `\n\n## Active Skills\nApply these selected skill instructions for this task:\n${skillText}`;
      }
    }

    const systemMsg: Message = {
      id: 'system_root',
      role: 'system',
      content: fullSystem,
      timestamp: Date.now(),
    };

    const repaired: Message[] = [];
    for (let i = 0; i < history.length; i++) {
      const message = history[i];
      if (message.role === 'tool') continue;
      repaired.push(message);
      if (!message.tool_calls?.length) continue;
      const results: Message[] = [];
      while (history[i + 1]?.role === 'tool') results.push(history[++i]);
      for (const call of message.tool_calls) {
        repaired.push(results.find(result => result.tool_call_id === call.id) || {
          id: `interrupted_${call.id}`, role: 'tool', tool_call_id: call.id,
          content: 'This tool was interrupted. Inspect the workspace before retrying; its side effects are unknown.', timestamp: Date.now(),
        });
      }
    }
    return [systemMsg, ...repaired];
  }
}
