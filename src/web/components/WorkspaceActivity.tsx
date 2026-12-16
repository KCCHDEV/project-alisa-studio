import type { AgentStatus } from '../../core/types';

type ActivityTool = {
  toolName: string;
  args: Record<string, unknown>;
  status: string;
  agentRole?: string;
};

const actions: Record<string, string> = {
  read_file: 'กำลังอ่านไฟล์',
  write_file: 'กำลังเขียนไฟล์',
  patch_file: 'กำลังแก้ไขไฟล์',
  search_files: 'กำลังค้นหาไฟล์',
  list_directory: 'กำลังดูรายการไฟล์',
  update_plan: 'กำลังอัปเดตแผน',
  update_goal: 'กำลังอัปเดตเป้าหมาย',
  manage_skill: 'กำลังจัดการสกิล',
  terminal: 'กำลังรันคำสั่ง',
};

function target(tool: ActivityTool) {
  const value = tool.args.command || tool.args.path || tool.args.query;
  return typeof value === 'string' ? value : '';
}

export function RunningTool({ tool }: { tool: ActivityTool }) {
  const detail = target(tool);
  return <div className="studio-tool-line">
    <span aria-hidden="true">↳</span>
    <span>{actions[tool.toolName] || tool.toolName}</span>
    {detail && <code className="truncate" title={detail}>{detail}</code>}
    {tool.agentRole && <small>{tool.agentRole}</small>}
  </div>;
}

export function WorkspaceActivity({ status, detail = '', tools, streaming }: {
  status: AgentStatus; detail?: string; tools: ActivityTool[]; streaming: boolean;
}) {
  const waiting = status === 'waiting_approval';
  const active = status === 'acting' ? tools.find(tool => tool.status === 'running') : undefined;
  const label = waiting ? 'รอการอนุมัติ'
    : status === 'self_correcting' ? 'กำลังลองอีกครั้ง'
    : active ? actions[active.toolName] || 'กำลังใช้เครื่องมือ'
    : streaming ? 'กำลังเขียนคำตอบ'
    : status === 'thinking' ? 'กำลังคิด' : 'กำลังทำงาน';
  const cycle = detail.match(/^(?:(.+?) · )?Cycle (\d+)$/i);
  const note = waiting ? ''
    : active ? target(active) || active.toolName
    : cycle ? [cycle[1], 'รอบที่ ' + cycle[2]].filter(Boolean).join(' · ')
    : /^(Thinking[.…]*|Executing .+|Ready)$/i.test(detail) ? '' : detail;
  return <div role="status" className="studio-activity" data-waiting={waiting}>
    <svg aria-hidden="true" width="20" height="20" viewBox="0 0 10 10" fill="currentColor" shapeRendering="crispEdges">
      <path d="M4 0h1v2h1v1h1v1h2v1H7v1H6v1H5v2H4V7H3V6H2V5H0V4h2V3h1V2h1z" />
      <path fill="var(--studio-ivory)" d="M4 3h1v1h1v1H5v1H4V5H3V4h1zM8 0h1v1H8zM8 8h1v1H8z" />
    </svg>
    <span className="studio-activity-label">{label}</span>
    {!waiting && <span className="studio-activity-dots" aria-hidden="true"><i /><i /><i /></span>}
    {note && <span className={'studio-activity-note truncate' + (active ? ' font-mono' : '')} title={note}>{note}</span>}
  </div>;
}
