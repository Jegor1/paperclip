import { useQuery } from "@tanstack/react-query";
import { activityApi, type RunForIssue } from "../../api/activity";
import { queryKeys } from "../../lib/queryKeys";
import { Link } from "@/lib/router";

const PHASES = [
  ["development", "Development"],
  ["review", "Review"],
  ["qa", "QA"],
  ["release", "Release"],
] as const;

type PhaseRow = { label: string; run: RunForIssue | null };

export function IssuePhaseRuns({ issueId }: { issueId: string }) {
  const { data: runs = [] } = useQuery({
    queryKey: queryKeys.issues.runs(issueId),
    queryFn: () => activityApi.runsForIssue(issueId),
  });
  const rows: PhaseRow[] = PHASES.flatMap(([phase, label]): PhaseRow[] => {
    const phaseRuns = runs.filter((run) => run.taskPhase === phase);
    return phaseRuns.length ? phaseRuns.map((run) => ({ label, run })) : [{ label, run: null }];
  });
  return (
    <div className="overflow-x-auto" data-testid="issue-phase-runs">
      <table className="min-w-[420px] w-full text-left text-xs" aria-label="Task model by phase">
        <thead className="text-muted-foreground">
          <tr><th className="py-1 pr-2 font-medium">Phase</th><th className="py-1 pr-2 font-medium">Agent</th><th className="py-1 pr-2 font-medium">Provider</th><th className="py-1 font-medium">Model</th></tr>
        </thead>
        <tbody>
          {rows.map(({ label, run }) => (
            <tr key={run?.runId ?? label} className="border-t border-border/50">
              <th scope="row" className="py-1 pr-2 font-medium">{label}</th>
              <td className="py-1 pr-2">{run ? <Link to={`/agents/${run.agentId}`} className="hover:underline">{run.agentName ?? run.agentId}</Link> : null}</td>
              <td className="py-1 pr-2">{run?.provider ?? ""}</td>
              <td className="py-1 break-all" title={run?.model ?? undefined}>{run?.model ?? ""}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
