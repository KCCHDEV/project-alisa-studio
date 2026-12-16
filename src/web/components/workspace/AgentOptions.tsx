import { ShieldAlert } from 'lucide-react';
import type { TerminalAgent } from '../../core-api';
import { dangerousOptions, toggleOption } from '../../agent-workspace';

const GROUP_LABELS: Record<string, string> = {
  mode: 'Permission mode',
  session: 'Session',
};

interface AgentOptionsPickerProps {
  agent: TerminalAgent | undefined;
  chosen: string[];
  onChange: (chosen: string[]) => void;
  disabled?: boolean;
}

/**
 * Launch options of one agent (permission mode, continue the last chat…), as
 * chips. A mode that lets the agent act without asking shows a warning with
 * the exact flag it adds.
 */
export function AgentOptionsPicker(props: AgentOptionsPickerProps) {
  const { agent, chosen, onChange, disabled } = props;
  const options = agent?.options ?? [];
  if (!agent) return null;
  if (!options.length) {
    return <p className="text-[10px] text-slate-600">{agent.label} has no launch options here; it starts with its own defaults.</p>;
  }
  const groups = [...new Set(options.map(option => option.group))];
  const risky = dangerousOptions(agent, chosen);

  return (
    <div className="space-y-2" data-agent-options={agent.id}>
      {groups.map(group => {
        const inGroup = options.filter(option => option.group === group);
        const none = !inGroup.some(option => chosen.includes(option.id));
        return (
          <div key={group} className="flex flex-wrap items-center gap-1.5" role="radiogroup" aria-label={`${agent.label}: ${GROUP_LABELS[group] ?? group}`}>
            <span className="w-28 shrink-0 text-[10px] text-slate-500">{GROUP_LABELS[group] ?? group}</span>
            <button
              type="button"
              role="radio"
              aria-checked={none}
              disabled={disabled}
              onClick={() => onChange(chosen.filter(id => !inGroup.some(option => option.id === id)))}
              className={'rounded-md border px-2 py-0.5 text-[10px] transition disabled:opacity-50 ' + (none ? 'border-white/30 bg-white/[0.10] text-white' : 'border-white/10 text-slate-400 hover:bg-white/[0.06]')}
            >
              {group === 'mode' ? 'Default' : 'New'}
            </button>
            {inGroup.map(option => {
              const on = chosen.includes(option.id);
              return (
                <button
                  key={option.id}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  disabled={disabled}
                  data-agent-option={option.id}
                  onClick={() => onChange(toggleOption(agent, chosen, option.id))}
                  title={`${option.hint} · ${option.args.join(' ')}`}
                  className={'flex items-center gap-1 rounded-md border px-2 py-0.5 text-[10px] transition disabled:opacity-50 ' + (on
                    ? (option.danger ? 'border-rose-300/60 bg-rose-400/20 text-rose-100' : 'border-pink-300/50 bg-pink-300/15 text-pink-100')
                    : (option.danger ? 'border-rose-300/20 text-rose-200/80 hover:bg-rose-400/10' : 'border-white/10 text-slate-300 hover:bg-white/[0.06]'))}
                >
                  {option.danger && <ShieldAlert className="h-3 w-3" />}
                  {option.label}
                </button>
              );
            })}
          </div>
        );
      })}
      {risky.length > 0 && (
        <div role="alert" className="flex items-start gap-2 rounded-lg border border-rose-300/30 bg-rose-400/[0.09] px-2.5 py-2 text-[10px] leading-relaxed text-rose-100">
          <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-300" />
          <span>
            {risky.map(option => option.label).join(', ')}: {agent.label} edits, deletes and runs commands without asking you first.
            Use it in a worktree you can throw away. Adds <span className="font-mono">{risky.flatMap(option => option.args).join(' ')}</span>.
            If {agent.label} asks you to confirm this mode, that answer is yours to give in its terminal.
          </span>
        </div>
      )}
    </div>
  );
}
