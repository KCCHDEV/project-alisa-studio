import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { API_BASE } from './WorktreeTile';
import { commandList, matches, parseCommand, skillRequest, type Command } from '../commands';
import type { AgentMode } from '../../core/types';

type Options = {
  studio?: boolean; workspace: string; worktreeId?: string;
  input: string; change: (text: string) => void;
  busy: boolean; connected: boolean; yolo: boolean; status: string;
  messages: { role: string; text: string }[];
  run: (id: string, args: string) => void;
  send: (prompt: string, mode?: AgentMode, skills?: string[]) => void;
};

export function useCommands(o: Options) {
  const [extras, setExtras] = useState<Command[]>([]);
  const [revision, setRevision] = useState(0);
  const [index, select] = useState(0);
  const [dismissed, dismiss] = useState(false);
  const [output, report] = useState('');
  const [preview, setPreview] = useState<ReturnType<typeof skillRequest>>();
  const [loaded, setLoaded] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  const scope = o.workspace + '|' + (o.worktreeId || '');
  useEffect(() => {
    const controller = new AbortController();
    setExtras([]);
    setLoaded(false);
    setPreview(undefined);
    report('');
    fetch(API_BASE + '/api/commands?worktreeId=' + encodeURIComponent(o.worktreeId || ''), { signal: controller.signal })
      .then(async res => {
        if (!res.ok) throw Error();
        const data = await res.json();
        if (!controller.signal.aborted) {
          setLoaded(true);
          setExtras(data.commands);
          if (revision) report('Loaded ' + data.commands.length + ' project commands and skills.');
        }
      }).catch(() => { if (revision && !controller.signal.aborted) report('Could not refresh project commands.'); });
    return () => controller.abort();
  }, [scope, revision]);
  const list = useMemo(() => commandList(!!o.studio, extras), [o.studio, extras]);
  const parsed = parseCommand(o.input, list);
  const visible = !dismissed && parsed && !/\s/.test(o.input) ? matches(list, parsed.name) : [];
  const active = Math.min(index, visible.length - 1);
  useEffect(() => {
    panel.current?.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' });
  }, [active, o.input]);
  function change(value: string) {
    select(0);
    dismiss(false);
    report('');
    setPreview(undefined);
    o.change(value);
  }
  function fill(command: Command) {
    change('/' + command.id + ' ');
    dismiss(true);
  }
  function execute(command: Command, args = '') {
    const { id } = command;
    setPreview(undefined);
    dismiss(true);
    report('');
    if (o.busy && !['stats','status','doctor','usage','help','tasks','stop','permissions','skills','copy','export','context','activity'].includes(id)) {
      report('Wait for this run to finish or use /stop.');
      return;
    }
    if (command.template || command.skill) {
      try {
        const request = skillRequest(command, args, list);
        if (request.preview) setPreview(request);
        else if (o.connected) o.send(request.prompt, undefined, request.skills);
        else report('Waiting for the backend.');
      } catch (err) { report(String(err)); }
      return;
    }
    if (command.mode && !args && ['ask','plan','code','auto'].includes(id)) {
      o.change('');
      o.run('mode', id);
      return;
    }
    if (command.prompt || id === 'retry') {
      const prompt = id === 'retry' ? [...o.messages].reverse().find(m => m.role === 'user')?.text
        : command.prompt + (args ? '\n\n' + args : '');
      if (!prompt) return report('No previous prompt.');
      if (!o.connected) return report('Waiting for the backend.');
      o.send(prompt, command.mode);
      return;
    }
    if (command.args && !command.args.startsWith('[') && !args) return fill(command);
    if (!command.args && args) return report('This command takes no arguments. Use /help ' + id);
    if (id === 'mode' && !['ask','plan','auto','code'].includes(args)) return report('Use /mode ask, plan, code or auto.');
    if (id === 'yolo' && !o.yolo && !window.confirm('Enable YOLO and bypass approval prompts across the app?')) return;
    o.change('');
    switch (id) {
      case 'help':
      case 'skills': {
        const results = id === 'skills' ? list.filter(c => ['Project','Skill'].includes(c.group)) : matches(list, args.replace(/^\//, ''));
        report(results.map(c => '/' + c.id + ' ' + (c.args || '') + (c.aliases?.length ? ' (/' + c.aliases.join(', /') + ')' : '') + '  ·  ' + c.detail).join('\n') || 'No matching commands. Try /reload.');
        break;
      }
      case 'stats': {
        const prompts = o.messages.filter(m => m.role === 'user').length;
        const replies = o.messages.filter(m => m.role === 'agent' || m.role === 'assistant').length;
        const characters = o.messages.reduce((sum, m) => sum + m.text.length, 0);
        report([prompts + ' prompts', replies + ' replies', characters.toLocaleString() + ' characters'].join(' · '));
        break;
      }
      case 'doctor':
        report([o.status, 'WebSocket · ' + (o.connected ? 'connected' : 'offline'),
          'Command discovery · ' + (loaded ? extras.length + ' entries loaded' : 'unavailable, try /reload'),
          'Commands · ' + list.length].join('\n'));
        break;
      case 'status': report(o.status); break;
      case 'permissions': report(o.yolo ? 'YOLO enabled. Use /yolo to restore approvals.' : 'Approval prompts enabled.'); break;
      case 'reload-plugins': setRevision(n => n + 1); break;
      case 'usage': window.dispatchEvent(new Event('alisa:quota')); break;
      case 'copy': {
        const reply = [...o.messages].reverse().find(m => ['assistant','agent'].includes(m.role));
        if (!reply) return report('No reply to copy.');
        void navigator.clipboard.writeText(reply.text).then(() => report('Copied latest reply.'), () => report('Clipboard unavailable.'));
        break;
      }
      case 'export': {
        const text = o.messages.map(m => '## ' + m.role + '\n\n' + m.text).join('\n\n');
        const link = document.createElement('a');
        link.href = URL.createObjectURL(new Blob([text], { type: 'text/markdown' }));
        link.download = 'alisa-' + Date.now() + '.md';
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 10000);
        break;
      }
      default: o.run(id, args);
    }
  }

  function submit() {
    if (!parsed) return false;
    if (!parsed.name) { execute(list[0]); return true; }
    if (!parsed.command) {
      dismiss(true);
      report('Unknown command /' + parsed.name + '. Type /help to browse commands.');
    } else execute(parsed.command, parsed.args);
    return true;
  }

  function key(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing) return true;
    if (event.key === 'Escape' && (visible.length || output || preview)) {
      event.preventDefault();
      dismiss(true); report(''); setPreview(undefined);
      return true;
    }
    if (event.shiftKey) return false;
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && parsed) { event.preventDefault(); submit(); return true; }
    if (visible.length && ['ArrowDown','ArrowUp','Tab','Enter'].includes(event.key)) {
      event.preventDefault();
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') select((active + (event.key === 'ArrowDown' ? 1 : -1) + visible.length) % visible.length);
      else if (event.key === 'Tab' || (!parsed?.command && !index && parsed?.name)) fill(visible[active]);
      else execute(visible[active]);
      return true;
    }
    if (parsed && event.key === 'Enter') { event.preventDefault(); submit(); return true; }
    return false;
  }
  const menu = (visible.length || output || preview) ? <div className="absolute inset-x-0 bottom-full z-30 mb-1 overflow-hidden rounded-lg border border-sky-200/20 bg-[#0d1a30] text-xs text-slate-200 shadow-xl">
    <div className="flex items-center justify-between border-b border-white/10 px-3 py-2 text-[10px] text-amber-200">
      {preview ? 'Review project instructions before sending' : output ? 'Alisa commands' : 'Commands · ↑ ↓ select · Tab complete · Enter run'}
      <button type="button" onClick={() => { dismiss(true); report(''); setPreview(undefined); }}>Esc ×</button>
    </div>
    {preview || output ? <pre className="max-h-[32vh] overflow-auto whitespace-pre-wrap break-words p-3 leading-6">{preview?.prompt || output}</pre> :
      <div ref={panel} role="listbox" aria-label="Commands" className="tab-scroll max-h-[32vh] overflow-y-auto p-1">
        {visible.map((c, i) => <button type="button" key={c.id} role="option" aria-selected={i === active}
          onMouseDown={e => e.preventDefault()} onClick={() => execute(c)}
          className="flex w-full items-center gap-3 rounded px-2 py-2 text-left hover:bg-white/5 aria-selected:bg-sky-300/15">
          <span className="max-w-[48%] truncate font-mono text-amber-100">/{c.id}{c.args && <span className="ml-1 text-slate-400">{c.args}</span>}</span>
          <span className="min-w-0 flex-1 truncate text-slate-300">{c.detail}</span>
          <span className="hidden text-[10px] text-sky-300 md:block">{c.group}</span>
        </button>)}
      </div>}
    {preview && <button type="button" disabled={o.busy || !o.connected} className="m-2 rounded bg-amber-200 px-3 py-1 text-slate-900" onClick={() => { o.send(preview.prompt, undefined, preview.skills); setPreview(undefined); }}>Send to agent</button>}
  </div> : null;
  return { key, menu, change, submit, parsed };
}
