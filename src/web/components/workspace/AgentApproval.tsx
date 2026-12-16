export interface PendingAgentApproval {
  resolveId: string;
  action: string;
  details: unknown;
}

export function AgentApproval({ approval, onDecision }: {
  approval: PendingAgentApproval;
  onDecision: (approved: boolean) => void;
}) {
  return (
    <section className="shrink-0 border-y border-amber-300/25 bg-amber-300/10 px-4 py-3 text-xs" aria-label="Agent approval">
      <p className="font-semibold text-amber-100">Approval required · {approval.action}</p>
      <pre className="my-2 max-h-28 overflow-auto whitespace-pre-wrap break-all text-slate-300">
        {JSON.stringify(approval.details, null, 2)}
      </pre>
      <div className="flex gap-2">
        <button type="button" className="studio-button" onClick={() => onDecision(false)}>Deny</button>
        <button type="button" className="studio-button studio-button-primary" onClick={() => onDecision(true)}>Approve</button>
      </div>
    </section>
  );
}
