import { useEffect, useRef, useState } from "react";
import { AlertTriangle } from "lucide-react";
import type { ProviderQuotaResult, QuotaHistory, SubscriptionUsageTrend } from "@paperclipai/shared";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { cn } from "@/lib/utils";
import {
  PROVIDER_NAME,
  PROVIDER_VENDOR,
  QUOTA_WARNING_PERCENT,
  WINDOW_NAME,
  formatQuotaPercent,
  historyPanels,
  planQuotaCards,
  trendRows,
  type HistoryPanelView,
  type PlanQuotaAccountView,
  type PlanQuotaCardView,
  type PlanQuotaWindowView,
  type TrendRow,
} from "../lib/plan-quota";

/** AGE-7561: plan quotas, quota history and subscription token trend (Design AGE-7559). */
export interface PlanQuotaDashboardProps {
  quotas: ProviderQuotaResult[] | undefined;
  quotaLoading: boolean;
  quotaFailed: boolean;
  history: QuotaHistory | undefined;
  historyFailed: boolean;
  trend: SubscriptionUsageTrend | undefined;
  trendFailed: boolean;
}

const dateTime = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZoneName: "short" });
const formatDateTime = (iso: string) => {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : dateTime.format(date);
};
const formatNumber = (value: number) => value.toLocaleString();
const sourceName = (source: string | null, vendor: string) => source && source !== "managed-connection" ? `${vendor} (${source})` : vendor;

function QuotaWindowRow({ provider, window }: { provider: string; window: PlanQuotaWindowView }) {
  const name = WINDOW_NAME[window.kind];
  const percent = window.usedPercent;
  return (
    <div data-quota-window={window.kind} className="space-y-1.5">
      {percent === null ? (
        <>
          <p className="text-sm font-medium">{name}: quota not available</p>
          <p className="text-xs text-muted-foreground">The provider did not report a percentage for this window.</p>
        </>
      ) : (
        <>
          <div className="flex items-baseline justify-between gap-2 text-sm">
            <span className="font-medium">{name}</span>
            <span className="tabular-nums">{formatQuotaPercent(percent)} used</span>
          </div>
          <div
            role="progressbar"
            aria-label={`${provider}, ${name} quota, ${formatQuotaPercent(percent)} used; warning threshold ${QUOTA_WARNING_PERCENT}%`}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.min(100, Math.max(0, percent))}
            className="relative h-2 w-full overflow-hidden border border-border"
          >
            <div
              className={cn("absolute inset-y-0 left-0", window.warning ? "bg-(--status-task-blocked)" : "bg-(--status-task-done)")}
              style={{ width: `${Math.min(100, Math.max(0, percent))}%` }}
            />
            <div aria-hidden="true" className="absolute inset-y-0 w-px bg-foreground/60" style={{ left: `${QUOTA_WARNING_PERCENT}%` }} />
          </div>
          {window.warning ? (
            <p className="flex items-start gap-1.5 text-xs font-medium text-(--status-task-blocked)">
              <AlertTriangle aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>Quota at 80% or more. Check availability before starting more runs.</span>
            </p>
          ) : null}
        </>
      )}
      <p className="text-xs text-muted-foreground">
        {window.resetsAt ? `Resets ${formatDateTime(window.resetsAt)}` : "Reset time not available"}
      </p>
    </div>
  );
}

function AccountBlock({ provider, account }: { provider: PlanQuotaCardView["provider"]; account: PlanQuotaAccountView }) {
  const name = PROVIDER_NAME[provider];
  if (account.state === "not_connected") {
    return <p className="text-sm text-muted-foreground">{name} account not connected. Connect the account to see the plan quota.</p>;
  }
  if (account.state === "permission_denied") {
    return <p className="text-sm text-muted-foreground">You do not have access to the plan quota for this account.</p>;
  }
  return (
    <div className="space-y-3">
      {account.label ? <p className="text-xs text-muted-foreground">Account: {account.label}</p> : null}
      {account.state === "unavailable" ? (
        <p className="text-sm text-muted-foreground">Plan quota is currently unavailable. Updates will resume automatically.</p>
      ) : (
        account.windows.map(window => <QuotaWindowRow key={window.kind} provider={name} window={window} />)
      )}
      <div className="space-y-0.5 border-t border-border pt-2 text-xs text-muted-foreground">
        <p>Source: {sourceName(account.source, PROVIDER_VENDOR[provider])}</p>
        <p>{account.capturedAt ? `Updated ${formatDateTime(account.capturedAt)}` : "Last update not available"}</p>
      </div>
    </div>
  );
}

/** Announces only changes of the warning set, never unchanged refreshes. */
function useWarningAnnouncement(cards: PlanQuotaCardView[]) {
  const signature = cards.flatMap(card => card.accounts.flatMap(account => account.windows
    .filter(window => window.warning).map(window => `${PROVIDER_NAME[card.provider]} ${WINDOW_NAME[window.kind]}`))).join(", ");
  const previous = useRef<string | null>(null);
  const [message, setMessage] = useState("");
  useEffect(() => {
    if (previous.current !== null && previous.current !== signature) {
      setMessage(signature ? `Quota at 80% or more: ${signature}.` : "No plan quota at 80% or more.");
    }
    previous.current = signature;
  }, [signature]);
  return message;
}

function HistoryChart({ panel }: { panel: HistoryPanelView }) {
  const width = 320;
  const height = 120;
  const allTimes = panel.series.flatMap(series => series.points.map(point => Date.parse(point.observedAt)));
  const min = Math.min(...allTimes);
  const max = Math.max(...allTimes);
  const x = (iso: string) => max === min ? width / 2 : ((Date.parse(iso) - min) / (max - min)) * (width - 8) + 4;
  const y = (percent: number) => height - (Math.min(100, Math.max(0, percent)) / 100) * height;
  return (
    <svg aria-hidden="true" viewBox={`0 0 ${width} ${height}`} className="h-28 w-full border border-border">
      <line x1={0} x2={width} y1={y(QUOTA_WARNING_PERCENT)} y2={y(QUOTA_WARNING_PERCENT)} className="stroke-muted-foreground" strokeDasharray="4 3" />
      {panel.series.map(series => series.points.map(point => (
        series.kind === "five_hour"
          ? <circle key={`${series.key}:${point.observedAt}`} cx={x(point.observedAt)} cy={y(point.usedPercent)} r={3} className="fill-foreground" />
          : <rect key={`${series.key}:${point.observedAt}`} x={x(point.observedAt) - 3} y={y(point.usedPercent) - 3} width={6} height={6} className="fill-muted-foreground" />
      )))}
    </svg>
  );
}

function QuotaHistoryPanel({ history, failed }: { history: QuotaHistory | undefined; failed: boolean }) {
  const panels = historyPanels(history);
  const hasData = panels.some(panel => panel.series.length > 0);
  return (
    <section aria-label="Plan quota history" className="space-y-3">
      <Card className="gap-3 py-4">
        <CardHeader className="gap-1 px-5">
          <CardTitle className="text-base">Plan quota history</CardTitle>
          <p className="text-xs text-muted-foreground">
            Percentages reported by the providers since the first reading; warning threshold 80%. These are sampled plan quotas, not agent run tokens.
          </p>
          {history?.coverage ? (
            <p className="text-xs text-muted-foreground">
              Observed period: from {formatDateTime(history.coverage.firstObservedAt)} to {formatDateTime(history.coverage.lastObservedAt)}
            </p>
          ) : null}
        </CardHeader>
        <CardContent className="space-y-4 px-5">
          {!hasData ? (
            <p className="text-sm text-muted-foreground">
              {failed && !history
                ? "Quota history is currently unavailable."
                : "Quota history not available yet. Readings will appear once the provider reports a percentage."}
            </p>
          ) : (
            <>
              <div className="grid gap-4 md:grid-cols-2">
                {panels.map(panel => (
                  <div key={panel.provider} className="space-y-2">
                    <p className="text-sm font-medium">{PROVIDER_NAME[panel.provider]}</p>
                    {panel.series.length === 0 ? (
                      <p className="text-xs text-muted-foreground">No readings for {PROVIDER_NAME[panel.provider]}.</p>
                    ) : (
                      <>
                        <HistoryChart panel={panel} />
                        <ul className="space-y-0.5 text-xs text-muted-foreground">
                          <li>Legend: ● 5 hours · ■ Week · dashed line 80%</li>
                          {panel.series.map(series => (
                            <li key={series.key}>
                              {WINDOW_NAME[series.kind]}{series.accountLabel ? ` (${series.accountLabel})` : ""}: observed from {formatDateTime(series.firstObservedAt)} to {formatDateTime(series.lastObservedAt)}
                            </li>
                          ))}
                        </ul>
                      </>
                    )}
                  </div>
                ))}
              </div>
              {history && history.coverage && Date.parse(history.coverage.firstObservedAt) > Date.parse(history.from) ? (
                <p className="text-xs text-muted-foreground">
                  No readings from {formatDateTime(history.from)} to {formatDateTime(history.coverage.firstObservedAt)}: these days are empty, not 0%.
                </p>
              ) : null}
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <caption className="sr-only">Plan quota readings</caption>
                  <thead>
                    <tr className="text-left text-muted-foreground">
                      <th scope="col" className="py-1 pr-3 font-medium">Date and time</th>
                      <th scope="col" className="py-1 pr-3 font-medium">Provider</th>
                      <th scope="col" className="py-1 pr-3 font-medium">Window</th>
                      <th scope="col" className="py-1 text-right font-medium">Used</th>
                    </tr>
                  </thead>
                  <tbody>
                    {panels.flatMap(panel => panel.series.flatMap(series => series.points.map(point => (
                      <tr key={`${series.key}:${point.observedAt}`} className="border-t border-border">
                        <th scope="row" className="py-1 pr-3 text-left font-normal">{formatDateTime(point.observedAt)}</th>
                        <td className="py-1 pr-3">{PROVIDER_NAME[panel.provider]}</td>
                        <td className="py-1 pr-3">{WINDOW_NAME[series.kind]}</td>
                        <td className="py-1 text-right tabular-nums">{formatQuotaPercent(point.usedPercent)}</td>
                      </tr>
                    ))))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </CardContent>
      </Card>
    </section>
  );
}

function TrendChart({ rows }: { rows: TrendRow[] }) {
  const max = Math.max(1, ...rows.flatMap(row => [row.claude.tokens, row.codex.tokens]));
  const height = 120;
  const slot = 320 / rows.length;
  const bar = Math.max(2, slot / 3);
  return (
    <svg aria-hidden="true" viewBox={`0 0 320 ${height + 16}`} className="h-36 w-full">
      <defs>
        <pattern id="plan-quota-codex-hatch" width="4" height="4" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
          <rect width="4" height="4" className="fill-background" />
          <line x1="0" y1="0" x2="0" y2="4" className="stroke-foreground" strokeWidth="2" />
        </pattern>
      </defs>
      {rows.map((row, index) => {
        const claude = (row.claude.tokens / max) * height;
        const codex = (row.codex.tokens / max) * height;
        const left = index * slot + slot / 2 - bar;
        return (
          <g key={row.date}>
            <rect x={left} y={height - claude} width={bar} height={claude} className="fill-foreground" />
            <rect x={left + bar} y={height - codex} width={bar} height={codex} fill="url(#plan-quota-codex-hatch)" className="stroke-foreground" strokeWidth={codex > 0 ? 0.5 : 0} />
            <text x={index * slot + slot / 2} y={height + 12} textAnchor="middle" className="fill-muted-foreground text-[9px]">{row.date.slice(5)}</text>
          </g>
        );
      })}
    </svg>
  );
}

function SubscriptionTrendPanel({ trend: data, failed }: { trend: SubscriptionUsageTrend | undefined; failed: boolean }) {
  const trend = Array.isArray(data?.days) ? data : undefined;
  const rows = trend ? trendRows(trend) : [];
  return (
    <section aria-label="Agent usage via subscription" className="space-y-3">
      <Card className="gap-3 py-4">
        <CardHeader className="gap-1 px-5">
          <CardTitle className="text-base">Agent usage via subscription · last 7 days</CardTitle>
          <p className="text-xs text-muted-foreground">
            Daily tokens of Paperclip runs billed as subscription. This is not the remaining plan quota.
          </p>
        </CardHeader>
        <CardContent className="space-y-3 px-5">
          {!trend ? (
            <p className="text-sm text-muted-foreground">
              {failed || data ? "Agent usage via subscription is not available." : "Loading agent usage via subscription…"}
            </p>
          ) : (
            <>
              <p className="text-xs text-muted-foreground">Tokens · Legend: ■ Claude (solid) · ▨ Codex (hatched)</p>
              <TrendChart rows={rows} />
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <caption className="sr-only">Agent tokens and runs via subscription, last 7 days</caption>
                  <thead>
                    <tr className="text-left text-muted-foreground">
                      <th scope="col" className="py-1 pr-3 font-medium">Date</th>
                      <th scope="col" className="py-1 pr-3 text-right font-medium">Claude tokens</th>
                      <th scope="col" className="py-1 pr-3 text-right font-medium">Claude runs</th>
                      <th scope="col" className="py-1 pr-3 text-right font-medium">Codex tokens</th>
                      <th scope="col" className="py-1 text-right font-medium">Codex runs</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map(row => (
                      <tr key={row.date} className="border-t border-border tabular-nums">
                        <th scope="row" className="py-1 pr-3 text-left font-normal">{row.date}</th>
                        <td className="py-1 pr-3 text-right">{formatNumber(row.claude.tokens)}</td>
                        <td className="py-1 pr-3 text-right">{formatNumber(row.claude.runs)}</td>
                        <td className="py-1 pr-3 text-right">{formatNumber(row.codex.tokens)}</td>
                        <td className="py-1 text-right">{formatNumber(row.codex.runs)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p className="text-xs text-muted-foreground">
                Source: Paperclip run ledger · Days in UTC · Run data updated {formatDateTime(trend.to)}
              </p>
            </>
          )}
        </CardContent>
      </Card>
    </section>
  );
}

export function PlanQuotaDashboard(props: PlanQuotaDashboardProps) {
  const cards = planQuotaCards(props.quotas, props.quotaFailed);
  const announcement = useWarningAnnouncement(cards);
  return (
    <div className="space-y-4">
      <section aria-labelledby="plan-quotas-title" className="space-y-3">
        <div className="space-y-1">
          <h2 id="plan-quotas-title" className="text-base font-semibold">Plan quotas · provider data</h2>
          <p className="text-xs text-muted-foreground">Percentages show the quota used in the provider window.</p>
        </div>
        <div role="status" aria-live="polite" className="sr-only">{announcement}</div>
        <div className="grid gap-4 md:grid-cols-2">
          {cards.map(card => (
            <Card key={card.provider} aria-label={`${PROVIDER_NAME[card.provider]} plan quota`} className="gap-3 py-4">
              <CardHeader className="gap-0 px-5">
                <CardTitle className="text-base">{PROVIDER_NAME[card.provider]} · {PROVIDER_VENDOR[card.provider]}</CardTitle>
              </CardHeader>
              <CardContent className="space-y-4 px-5">
                {props.quotaLoading && !props.quotas ? (
                  <p className="text-sm text-muted-foreground">Loading plan quota…</p>
                ) : card.accounts.map(account => <AccountBlock key={account.key} provider={card.provider} account={account} />)}
              </CardContent>
            </Card>
          ))}
        </div>
      </section>
      <QuotaHistoryPanel history={props.history} failed={props.historyFailed} />
      <SubscriptionTrendPanel trend={props.trend} failed={props.trendFailed} />
    </div>
  );
}
