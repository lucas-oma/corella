import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Link, useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";

import AppShell from "@/components/AppShell";
import {
  ApiError,
  api,
  type ActionItem,
  type CopilotInsight,
  type HookLog,
  type Meeting,
  type TranscriptSegment,
} from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { meetingsListPath, meetingsTabFromState } from "@/lib/meetingsTab";
import { parseSentiment, SENTIMENTS, type Sentiment } from "@/lib/sentiment";
import {
  speakerShareFromApi,
  speakerShareFromSegments,
  type SpeakerShareSlice,
} from "@/lib/speakerShare";
import { isOrgAdmin } from "@/lib/org";
import { useConfirm } from "@/lib/confirm";
import TalkShareBar from "@/components/TalkShareBar";

const POLL_INTERVAL_MS = 3000;
// Same-room diarization (server/app/workers/tasks.py:reconcile_diarization)
// runs periodically as a background Celery task, independent of the live WS
// session — it keeps running and correctly labels a segment even after the
// call has ended and this page has already loaded, but nothing pushes that
// update to an already-loaded page on its own. These bound how long the
// transcript-loading effect below re-polls specifically for segments still
// missing a real speaker_label.
//
// A real, non-obvious segment can also never resolve at all — a voice that
// never accumulates enough assigned speech to clear the guest floor
// (diarization_guest_min_ms/diarization_guest_min_share in
// app/core/config.py) across the *whole* call stays permanently unlabeled;
// confirmed live in this app's own real Postgres data: meetings that ended
// 20+ minutes ago still carry unresolved live segments, and nothing is ever
// going to revisit them again. So this poll is gated on the meeting having
// ended *recently* (see isDiarizationRecent below) — an old meeting reopened
// later shows its final state immediately, no fake "Identifying…" spinner
// replaying on every visit; only a meeting that just finished gets the
// benefit of the doubt and a real chance to catch up. The window itself is
// generous (well above the reconciliation loop's own ~25s interval) because
// a real reconciliation pass is a full diarize() call — genuinely tens of
// seconds under load, not the near-instant per-utterance resolution this
// constant was originally sized for before that architecture changed.
const DIARIZATION_GRACE_MS = 90000;
const DIARIZATION_POLL_INTERVAL_MS = 4000;
// The auto-generated post-call report (server/app/workers/tasks.py:
// _generate_report_async, dispatched fire-and-forget once a meeting reaches
// "ready") is a real LLM call, not instant — bounds how long the "ready"
// catch-up effect below re-polls for it before giving up and falling back
// to the manual "Generate report" button.
const REPORT_GRACE_MS = 60000;
const REPORT_POLL_INTERVAL_MS = 4000;

function formatTimestamp(ms: number): string {
  const totalSeconds = Math.floor(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${seconds.toString().padStart(2, "0")}`;
}

/** Per-meeting LLM cost is usually a few tenths of a cent — "$0.00" at two
 * decimal places would misleadingly read as free, so show more precision
 * below a cent. */
function formatCost(usd: number): string {
  return usd < 0.01 ? `$${usd.toFixed(4)}` : `$${usd.toFixed(2)}`;
}

function prettyLogText(raw: string | null): string {
  if (!raw) return "";
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

function AdminHookLogs({ logs }: { logs: HookLog[] }) {
  if (logs.length === 0) return null;
  const pre = logs.filter((log) => log.phase === "pre");
  const post = logs.filter((log) => log.phase === "post");
  return (
    <details className="card mt-6 p-5">
      <summary className="cursor-pointer text-sm font-medium text-ink dark:text-ink-inverted">
        API logs
        <span className="ml-2 font-normal text-ink-subtle">
          {pre.length} pre · {post.length} post · admin only
        </span>
      </summary>
      <div className="mt-4 space-y-4">
        {logs.map((log) => (
          <HookLogEntry key={log.id} log={log} />
        ))}
      </div>
    </details>
  );
}

function HookLogEntry({ log }: { log: HookLog }) {
  const ok = log.outcome === "success";
  return (
    <div className="rounded-sm border border-border p-3 dark:border-border-dark">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="font-medium text-ink dark:text-ink-inverted">
          {log.phase === "pre" ? "Pre-call" : log.phase === "post" ? "Post-call" : log.phase}
        </span>
        <span className={ok ? "text-status-info" : "text-status-danger"}>{log.outcome}</span>
        <span className="font-mono text-ink-muted">
          {log.method} {log.url}
        </span>
        {log.response_status != null && <span className="text-ink-subtle">HTTP {log.response_status}</span>}
        {log.duration_ms != null && <span className="text-ink-subtle">{log.duration_ms} ms</span>}
        {log.ran_async && <span className="text-ink-subtle">async</span>}
      </div>
      {log.error && <p className="mt-2 text-xs text-status-danger">{log.error}</p>}
      {log.request_headers && (
        <HookLogBlock label="Request headers" text={prettyLogText(log.request_headers)} />
      )}
      {log.request_body && <HookLogBlock label="Request body" text={prettyLogText(log.request_body)} />}
      {log.response_body && <HookLogBlock label="Response" text={prettyLogText(log.response_body)} />}
    </div>
  );
}

function HookLogBlock({ label, text }: { label: string; text: string }) {
  return (
    <details className="mt-2">
      <summary className="cursor-pointer text-xs text-ink-subtle">{label}</summary>
      <pre className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-sm bg-black/[0.03] p-2 font-mono text-[11px] text-ink dark:bg-white/[0.04] dark:text-ink-inverted">
        {text}
      </pre>
    </details>
  );
}

function CapturedActionItemsDialog({
  open,
  items,
  onClose,
}: {
  open: boolean;
  items: ActionItem[];
  onClose: () => void;
}) {
  const titleId = useId();
  const closeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    closeRef.current?.focus();
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") onClose();
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="card flex max-h-[min(32rem,90vh)] w-full max-w-lg flex-col p-6"
        onClick={(event) => event.stopPropagation()}
      >
        <h2 id={titleId} className="font-serif text-lg text-ink dark:text-ink-inverted">
          Captured during the call
        </h2>
        <p className="mt-1 text-sm text-ink-muted">
          Raw live-copilot items, including duplicates. The report list above is the
          deduped digest.
        </p>
        <ul className="mt-4 min-h-0 flex-1 space-y-2 overflow-y-auto pr-1">
          {items.map((item) => (
            <li key={item.id} className="text-sm text-ink dark:text-ink-inverted">
              {item.text}
            </li>
          ))}
        </ul>
        <div className="mt-5 flex justify-end">
          <button ref={closeRef} type="button" onClick={onClose} className="btn-secondary">
            Close
          </button>
        </div>
      </div>
    </div>
  );
}

/** A resolved identity linked to an enrolled account (segment.linked_user_id)
 * is viewer-relative: the account owner sees "Me" here (first person, their
 * own meeting), anyone else with legitimate access (an admin, per Phase J —
 * a group member never reaches this view at all) sees the real name.
 *
 * A live-recorded segment with no speaker_label is not the same as one
 * that's genuinely just the channel owner talking alone — same-room
 * diarization (server/app/workers/tasks.py:reconcile_diarization) runs
 * periodically as a background task and can still be catching up right
 * after the call ends, and this segment might turn out to belong to a
 * different speaker entirely once it does. Worse, a segment can stay
 * unresolved *permanently* — a voice that never accumulates enough real
 * assigned speech across the whole call to clear the guest floor
 * (diarization_guest_min_ms/_min_share) never gets a real label, by
 * design, not a bug. Guessing "Me" for either case is a real
 * mislabeling risk (a previously-reported bug this project already fixed
 * once, for the "still catching up" half of it) — it falsely claims a
 * specific identity (the account owner) for a segment that was never
 * actually confirmed to be them, which could just as easily be a guest.
 * "Unknown" is the honest label once the catch-up window has actually
 * given up — see DIARIZATION_GRACE_MS and the transcript-loading effect
 * below. */
function speakerLabel(
  segment: TranscriptSegment,
  viewerId: string | undefined,
  diarizationCatchingUp: boolean,
): string | null {
  if (segment.speaker_label) {
    return segment.linked_user_id && segment.linked_user_id === viewerId
      ? "Me"
      : segment.speaker_label;
  }
  if (segment.channel === "me" || segment.channel === "them") {
    return diarizationCatchingUp ? "Identifying…" : "Unknown";
  }
  return null;
}

const CAPTURE_APP_LABEL: Record<string, string> = {
  meet: "Google Meet",
  teams: "Teams",
  zoom: "Zoom",
  other: "Browser meeting",
};

function captureBadge(mode: string | undefined, app: string | null | undefined): string {
  if (mode === "upload") return "Upload";
  if (mode === "meeting_tab") return CAPTURE_APP_LABEL[app ?? ""] ?? "Browser meeting";
  return "Open mic";
}

/** Any live-recorded (me/them) segment whose speaker hasn't been resolved
 * yet — see speakerLabel's docstring for why that's not the same as "just
 * the channel owner." */
function hasUnresolvedLiveSpeaker(segments: TranscriptSegment[]): boolean {
  return segments.some(
    (s) => (s.channel === "me" || s.channel === "them") && !s.speaker_label,
  );
}

const CHART_W = 320;
const CHART_H = 72;

function nearestPointIndex<T extends { x: number }>(points: T[], relX: number): number {
  let nearest = 0;
  for (let i = 1; i < points.length; i++) {
    if (Math.abs(points[i].x - relX) < Math.abs(points[nearest].x - relX)) nearest = i;
  }
  return nearest;
}

function SectionTitle({ children }: { children: React.ReactNode }) {
  return (
    <h2 className="mb-3 font-serif text-base text-ink dark:text-ink-inverted">{children}</h2>
  );
}

/** Inline-SVG line chart of coach_score over the call clock. One series,
 * one hue. Hover + click-to-seek, same as the transcript rows. */
function CoachScoreTimeline({
  insights,
  onSeek,
}: {
  insights: CopilotInsight[];
  onSeek: (ms: number) => void;
}) {
  const [hoverIndex, setHoverIndex] = useState<number | null>(null);
  const svgRef = useRef<SVGSVGElement>(null);

  const scored = insights.filter((i): i is CopilotInsight & { coach_score: number } => i.coach_score !== null);
  if (scored.length === 0) {
    return (
      <div>
        <SectionTitle>Score over time</SectionTitle>
        <p className="text-xs text-ink-subtle">No live score yet.</p>
      </div>
    );
  }

  const maxMs = Math.max(1, scored[scored.length - 1].at_ms);
  const x = (ms: number) => (ms / maxMs) * CHART_W;
  const y = (score: number) => CHART_H - (score / 100) * CHART_H;
  const points = scored.map((i) => ({ x: x(i.at_ms), y: y(i.coach_score), insight: i }));
  const path = points.map((p, i) => `${i === 0 ? "M" : "L"}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
  const hovered = hoverIndex !== null ? points[hoverIndex] : null;

  function onMove(e: React.MouseEvent<SVGSVGElement>) {
    const rect = svgRef.current?.getBoundingClientRect();
    if (!rect) return;
    const relX = ((e.clientX - rect.left) / rect.width) * CHART_W;
    setHoverIndex(nearestPointIndex(points, relX));
  }

  return (
    <div className="relative">
      <SectionTitle>Score over time</SectionTitle>
      <svg
        ref={svgRef}
        viewBox={`0 0 ${CHART_W} ${CHART_H}`}
        className="w-full cursor-pointer overflow-visible"
        style={{ height: CHART_H }}
        onMouseMove={onMove}
        onMouseLeave={() => setHoverIndex(null)}
        onClick={() => hovered && onSeek(hovered.insight.at_ms)}
      >
        {[0, 50, 100].map((score) => (
          <line
            key={score}
            x1={0}
            x2={CHART_W}
            y1={y(score)}
            y2={y(score)}
            className="stroke-border dark:stroke-border-dark"
            strokeWidth={1}
          />
        ))}
        <path
          d={path}
          fill="none"
          className="stroke-accent dark:stroke-ink-inverted"
          strokeWidth={2}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        {hovered && (
          <>
            <line
              x1={hovered.x}
              x2={hovered.x}
              y1={0}
              y2={CHART_H}
              className="stroke-ink-subtle"
              strokeWidth={1}
              strokeDasharray="2,2"
            />
            <circle
              cx={hovered.x}
              cy={hovered.y}
              r={3.5}
              className="fill-accent stroke-surface-raised dark:fill-ink-inverted dark:stroke-surface-dark-raised"
              strokeWidth={2}
            />
          </>
        )}
      </svg>
      {hovered && (
        <div
          className="pointer-events-none absolute rounded-sm border border-border bg-surface-raised px-2 py-1 text-xs shadow-card dark:border-border-dark dark:bg-surface-dark-raised"
          style={{
            left: `${Math.min(85, Math.max(0, (hovered.x / CHART_W) * 100))}%`,
            top: `${(hovered.y / CHART_H) * 100}%`,
            transform:
              hovered.y < CHART_H / 2
                ? "translate(-50%, 8px)"
                : "translate(-50%, calc(-100% - 8px))",
          }}
        >
          <span className="font-medium text-ink dark:text-ink-inverted">
            {hovered.insight.coach_score}/100
          </span>
          <span className="ml-1.5 text-ink-subtle">{formatTimestamp(hovered.insight.at_ms)}</span>
        </div>
      )}
    </div>
  );
}

function SentimentTimeline({
  insights,
  onSeek,
}: {
  insights: CopilotInsight[];
  onSeek: (ms: number) => void;
}) {
  const [hoverIndex, setHoverIndex] = useState<number | null>(null);
  const svgRef = useRef<SVGSVGElement>(null);

  const stepped = insights
    .map((insight) => {
      const sentiment = parseSentiment(insight.sentiment);
      return sentiment ? { insight, sentiment } : null;
    })
    .filter((row): row is { insight: CopilotInsight; sentiment: Sentiment } => row !== null);

  if (stepped.length === 0) {
    return (
      <div>
        <SectionTitle>Sentiment over time</SectionTitle>
        <p className="text-xs text-ink-subtle">No live sentiment yet.</p>
      </div>
    );
  }

  const maxMs = Math.max(1, stepped[stepped.length - 1].insight.at_ms);
  const x = (ms: number) => (ms / maxMs) * CHART_W;
  const y = (sentiment: Sentiment) =>
    CHART_H - (SENTIMENTS.indexOf(sentiment) / (SENTIMENTS.length - 1)) * CHART_H;
  const points = stepped.map((row) => ({
    x: x(row.insight.at_ms),
    y: y(row.sentiment),
    insight: row.insight,
    sentiment: row.sentiment,
  }));
  const path = points.map((p, i) => `${i === 0 ? "M" : "L"}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
  const hovered = hoverIndex !== null ? points[hoverIndex] : null;

  function onMove(e: React.MouseEvent<SVGSVGElement>) {
    const rect = svgRef.current?.getBoundingClientRect();
    if (!rect) return;
    const relX = ((e.clientX - rect.left) / rect.width) * CHART_W;
    setHoverIndex(nearestPointIndex(points, relX));
  }

  return (
    <div className="relative">
      <SectionTitle>Sentiment over time</SectionTitle>
      <svg
        ref={svgRef}
        viewBox={`0 0 ${CHART_W} ${CHART_H}`}
        className="w-full cursor-pointer overflow-visible"
        style={{ height: CHART_H }}
        onMouseMove={onMove}
        onMouseLeave={() => setHoverIndex(null)}
        onClick={() => hovered && onSeek(hovered.insight.at_ms)}
      >
        {[0, 3, 7].map((index) => (
          <line
            key={index}
            x1={0}
            x2={CHART_W}
            y1={y(SENTIMENTS[index])}
            y2={y(SENTIMENTS[index])}
            className="stroke-border dark:stroke-border-dark"
            strokeWidth={1}
          />
        ))}
        <path
          d={path}
          fill="none"
          className="stroke-accent dark:stroke-ink-inverted"
          strokeWidth={2}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        {hovered && (
          <>
            <line
              x1={hovered.x}
              x2={hovered.x}
              y1={0}
              y2={CHART_H}
              className="stroke-ink-subtle"
              strokeWidth={1}
              strokeDasharray="2,2"
            />
            <circle
              cx={hovered.x}
              cy={hovered.y}
              r={3.5}
              className="fill-accent stroke-surface-raised dark:fill-ink-inverted dark:stroke-surface-dark-raised"
              strokeWidth={2}
            />
          </>
        )}
      </svg>
      {hovered && (
        <div
          className="pointer-events-none absolute rounded-sm border border-border bg-surface-raised px-2 py-1 text-xs shadow-card dark:border-border-dark dark:bg-surface-dark-raised"
          style={{
            left: `${Math.min(85, Math.max(0, (hovered.x / CHART_W) * 100))}%`,
            top: `${(hovered.y / CHART_H) * 100}%`,
            transform:
              hovered.y < CHART_H / 2
                ? "translate(-50%, 8px)"
                : "translate(-50%, calc(-100% - 8px))",
          }}
        >
          <span className="font-medium text-ink dark:text-ink-inverted">{hovered.sentiment}</span>
          <span className="ml-1.5 text-ink-subtle">{formatTimestamp(hovered.insight.at_ms)}</span>
        </div>
      )}
    </div>
  );
}

export default function MeetingDetail() {
  const { meetingId } = useParams<{ meetingId: string }>();
  const navigate = useNavigate();
  const location = useLocation();
  const { user } = useAuth();
  const confirm = useConfirm();
  const [searchParams] = useSearchParams();
  const audioRef = useRef<HTMLAudioElement>(null);
  const seekedFromSearchRef = useRef(false);

  const [meeting, setMeeting] = useState<Meeting | null>(null);
  // A group-mate's meeting, opened from the Dashboard's Group tab — report
  // only (summary/talk-ratio/action items, read-only), never the raw
  // transcript/audio/delete/report-generation controls. The server enforces
  // this too (GET /{id} itself 404s for anyone else), this is just what
  // the UI shows once it *has* been let in.
  const isOwner = meeting ? meeting.owner_id === user?.id : true;
  // Org owner/admin (and instance super_admin) get full read-only access
  // (audio + transcript, not just the report) — but never the write
  // controls below, which stay strictly isOwner. Server-enforced too.
  const isAdmin = isOrgAdmin(user) || Boolean(user?.is_super_admin);
  const canViewFull = isOwner || isAdmin;
  const [transcript, setTranscript] = useState<TranscriptSegment[] | null>(null);
  const [insights, setInsights] = useState<CopilotInsight[] | null>(null);
  // True while the transcript-loading effect below is still re-polling for
  // same-room diarization to catch up on any segment it loaded without a
  // resolved speaker yet — see speakerLabel's docstring.
  const [diarizationCatchingUp, setDiarizationCatchingUp] = useState(false);
  const [audioUrl, setAudioUrl] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [actionItems, setActionItems] = useState<ActionItem[]>([]);
  const [showCaptured, setShowCaptured] = useState(false);
  const [speakerShare, setSpeakerShare] = useState<SpeakerShareSlice[] | null>(null);
  const [providerConnected, setProviderConnected] = useState<boolean | null>(null);
  const [generatingReport, setGeneratingReport] = useState(false);
  const [reportError, setReportError] = useState<string | null>(null);
  // True while the "ready" catch-up effect below is still waiting on the
  // auto-generated report to land — see REPORT_GRACE_MS's docstring.
  const [reportPending, setReportPending] = useState(false);
  const [hookLogs, setHookLogs] = useState<HookLog[] | null>(null);

  async function onDelete() {
    if (!meetingId) return;
    const ok = await confirm({
      title: "Delete this meeting?",
      description: "The recording, transcript, and report will be removed. This can't be undone.",
      confirmLabel: "Delete meeting",
      variant: "danger",
    });
    if (!ok) return;
    setDeleting(true);
    try {
      await api.deleteMeeting(meetingId);
      navigate(meetingsListPath(meetingsTabFromState(location.state)));
    } finally {
      setDeleting(false);
    }
  }

  // Poll while the recording is still being processed; stop once it lands
  // on a terminal status (ready/failed).
  useEffect(() => {
    if (!meetingId) return;

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;

    async function poll() {
      const current = await api.getMeeting(meetingId!);
      if (cancelled) return;
      setMeeting(current);
      if (current.status === "recording" || current.status === "processing") {
        timer = setTimeout(poll, POLL_INTERVAL_MS);
      }
    }

    poll();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [meetingId]);

  // Admin-only hook logs. Regular users never call this route (403). Poll
  // while the meeting is still in flight, and briefly after ready, so an
  // async pre/post can appear without a refresh.
  useEffect(() => {
    if (!meetingId || !isAdmin) {
      setHookLogs(null);
      return;
    }

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const started = Date.now();

    async function poll() {
      try {
        const logs = await api.getMeetingHookLogs(meetingId!);
        if (!cancelled) setHookLogs(logs);
      } catch {
        if (!cancelled) setHookLogs([]);
      }
      const inFlight = meeting?.status === "recording" || meeting?.status === "processing";
      const recentReady =
        meeting?.status === "ready" && Date.now() - started < REPORT_GRACE_MS + 30_000;
      if (!cancelled && (inFlight || recentReady || !meeting?.status)) {
        timer = setTimeout(poll, 4000);
      }
    }

    poll();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [meetingId, isAdmin, meeting?.status]);

  // Once the transcript is ready, load it plus the audio (as an object URL,
  // since <audio src> can't carry our Authorization header) — for the owner
  // or an admin. Skipped for a group-mate's meeting — the server would 404
  // both anyway (never group-visible, only report-visible), no point
  // attempting either fetch.
  useEffect(() => {
    if (!meetingId || meeting?.status !== "ready") return;
    let cancelled = false;

    if (canViewFull) {
      // Always fetch the transcript once meeting is ready. Separately,
      // re-poll for a bounded window while a live-recorded segment is still
      // missing a resolved speaker — see speakerLabel's and
      // DIARIZATION_GRACE_MS's docstrings above. Only worth re-polling if
      // the call ended recently enough that the backend could still be
      // working on it; an old meeting (or one with no ended_at) gets its
      // final state immediately ("Unknown" for anything that never
      // resolved) instead of a 90-second spinner — and must still load the
      // transcript either way (previously the !endedRecently branch only
      // cleared the spinner flag and never called getTranscript, leaving
      // the page stuck on "Loading transcript…" forever after refresh).
      // Insights (persisted live-copilot cycles) never change after the
      // call ends — unlike the transcript, no re-poll loop needed, one
      // fetch is enough.
      api.getCopilotInsights(meetingId).then((fresh) => {
        if (!cancelled) setInsights(fresh);
      });

      const endedRecently =
        !!meeting.ended_at && Date.now() - new Date(meeting.ended_at).getTime() < DIARIZATION_GRACE_MS;
      (async () => {
        if (!endedRecently) {
          setDiarizationCatchingUp(false);
          const fresh = await api.getTranscript(meetingId);
          if (!cancelled) setTranscript(fresh);
          return;
        }
        const deadline = Date.now() + DIARIZATION_GRACE_MS;
        while (!cancelled) {
          const fresh = await api.getTranscript(meetingId);
          if (cancelled) return;
          setTranscript(fresh);
          const stillPending = hasUnresolvedLiveSpeaker(fresh);
          if (!stillPending || Date.now() >= deadline) {
            setDiarizationCatchingUp(false);
            return;
          }
          setDiarizationCatchingUp(true);
          await new Promise((resolve) => setTimeout(resolve, DIARIZATION_POLL_INTERVAL_MS));
        }
      })();
      if (meeting.has_audio) {
        api.getAudioObjectUrl(meetingId).then(setAudioUrl);
      }
    }
    if (isOwner) {
      api.getProviderStatus().then((statuses) => setProviderConnected(statuses.some((s) => s.connected)));
    }

    // Report generation (server/app/workers/tasks.py:_generate_report_async)
    // is dispatched fire-and-forget right after a meeting reaches "ready"
    // (both the upload-processing and live-finalize success paths) — so a
    // page that loads right at that transition fetches action items before
    // the real report has landed, and (since the meeting-status poll above
    // stops the instant it sees "ready") never learns the summary/title/etc.
    // arrived either. Same bounded-catch-up shape as the diarization
    // re-poll above: keep re-fetching for a while, stop the moment real
    // content shows up or the window runs out — a meeting whose owner has
    // no connected provider never gets an auto report at all (the backend
    // skips it silently), so this must give up eventually rather than poll
    // forever, falling back to the "Generate report" button as it always
    // has.
    (async () => {
      const deadline = Date.now() + REPORT_GRACE_MS;
      let items = await api.listActionItems(meetingId);
      if (cancelled) return;
      setActionItems(items);
      // A recorded failure means the auto report already ran and won't
      // land on its own — show it (and Retry) instead of a spinner.
      if (meeting.summary || meeting.report_error) return;
      setReportPending(true);
      while (!cancelled && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, REPORT_POLL_INTERVAL_MS));
        if (cancelled) return;
        const [fresh, freshItems] = await Promise.all([api.getMeeting(meetingId), api.listActionItems(meetingId)]);
        if (cancelled) return;
        items = freshItems;
        if (fresh.summary || fresh.report_error) {
          setMeeting(fresh);
          setActionItems(items);
          break;
        }
      }
      if (!cancelled) setReportPending(false);
    })();

    return () => {
      cancelled = true;
    };
  }, [meetingId, meeting?.status, meeting?.has_audio, isOwner, canViewFull]);

  async function onGenerateReport() {
    if (!meetingId) return;
    const hasReport = Boolean(meeting?.summary);
    if (hasReport) {
      const ok = await confirm({
        title: "Regenerate this report?",
        description: "The current summary, topics, and action-item digest will be replaced. Items captured during the call are kept.",
        confirmLabel: "Regenerate",
      });
      if (!ok) return;
    }
    setReportError(null);
    setGeneratingReport(true);
    try {
      const report = await api.generateReport(meetingId);
      setMeeting((prev) =>
        prev
          ? {
              ...prev,
              title: report.title,
              summary: report.summary,
              key_topics: report.key_topics,
              sentiment: report.sentiment,
              notable_quotes: report.notable_quotes,
              coach_score: report.coach_score,
              estimated_cost_usd: report.estimated_cost_usd,
              report_error: null,
            }
          : prev,
      );
      setActionItems(await api.listActionItems(meetingId));
      setSpeakerShare(speakerShareFromApi(report.speaker_share));
    } catch (err) {
      const message = err instanceof ApiError ? err.message : "Couldn't generate the report";
      setReportError(message);
      // The server persisted this too (meetings.report_error) — mirror it so
      // the card reads the same as it will after a reload.
      if (err instanceof ApiError) setMeeting((prev) => (prev ? { ...prev, report_error: message } : prev));
    } finally {
      setGeneratingReport(false);
    }
  }

  const reportReady = Boolean(meeting?.summary);
  const shownSpeakerShare = useMemo(
    () =>
      speakerShareFromSegments(transcript ?? [], meeting?.capture_mode, user?.id) ?? speakerShare,
    [transcript, meeting?.capture_mode, user?.id, speakerShare],
  );
  const liveActionItems = actionItems.filter((item) => item.source !== "report");
  const shownActionItems = reportReady
    ? actionItems.filter((item) => item.source === "report")
    : actionItems;
  const canShowCaptured = reportReady && liveActionItems.length > 0;

  async function onToggleActionItem(item: ActionItem) {
    if (!meetingId) return;
    const nextStatus = item.status === "open" ? "done" : "open";
    setActionItems((prev) => prev.map((i) => (i.id === item.id ? { ...i, status: nextStatus } : i)));
    try {
      await api.updateActionItem(meetingId, item.id, nextStatus);
    } catch {
      setActionItems((prev) => prev.map((i) => (i.id === item.id ? { ...i, status: item.status } : i)));
    }
  }

  useEffect(() => {
    return () => {
      if (audioUrl) URL.revokeObjectURL(audioUrl);
    };
  }, [audioUrl]);

  // Deep-linked from a Dashboard search result (?t=<start_ms>) — position
  // the playhead at the matched moment once the audio is actually mounted,
  // without auto-playing (a search click is a real user gesture, but
  // suddenly-playing audio on arrival is still a surprising thing to do to
  // someone). Only once per page load — audioUrl can change identity again
  // later (e.g. StrictMode/effect re-runs) and shouldn't re-trigger this.
  useEffect(() => {
    if (seekedFromSearchRef.current || !audioUrl || !audioRef.current) return;
    const t = searchParams.get("t");
    if (t === null) return;
    seekedFromSearchRef.current = true;
    seekTo(Number(t), false);
  }, [audioUrl, searchParams]);

  function seekTo(ms: number, autoplay = true) {
    if (!audioRef.current) return;
    audioRef.current.currentTime = ms / 1000;
    if (autoplay) audioRef.current.play().catch(() => {});
  }

  return (
    <AppShell>
      <div className="flex items-center justify-between">
        <Link
          to={meetingsListPath(meetingsTabFromState(location.state))}
          className="text-sm text-ink-muted hover:text-ink dark:hover:text-ink-inverted"
        >
          ← Meetings
        </Link>
        {meeting && isOwner && (
          <button
            onClick={onDelete}
            disabled={deleting}
            className="text-sm text-ink-subtle hover:text-status-danger"
          >
            {deleting ? "Deleting…" : "Delete meeting"}
          </button>
        )}
      </div>

      {!meeting && <p className="mt-6 text-sm text-ink-muted">Loading…</p>}

      {meeting && (
        <>
          <div className="mt-2 flex items-center gap-2">
            <h1 className="font-serif text-2xl text-ink dark:text-ink-inverted">{meeting.title}</h1>
            {meeting.call_type && (
              <span className="rounded-sm border border-border px-2 py-0.5 text-xs text-ink-muted dark:border-border-dark">
                {meeting.call_type.name}
              </span>
            )}
            <span className="rounded-sm border border-border px-2 py-0.5 text-xs text-ink-muted dark:border-border-dark">
              {captureBadge(meeting.capture_mode, meeting.capture_app)}
            </span>
          </div>
          <p className="mt-1 text-sm text-ink-muted">
            {!isOwner && <>{meeting.owner_name} · </>}
            {new Date(meeting.created_at).toLocaleString()}
          </p>

          {!isOwner && !canViewFull && (
            <p className="mt-2 text-xs text-ink-subtle">
              Shared from your group — you can see the report below, not the full recording.
            </p>
          )}

          {!isOwner && canViewFull && (
            <p className="mt-2 text-xs text-ink-subtle">
              Viewing as admin — full recording and transcript.
            </p>
          )}

          {meeting.status === "processing" && (
            <div className="card mt-6 p-6 text-center">
              <p className="text-sm text-ink-muted">
                {isOwner
                  ? "Transcribing your recording — this page will update automatically."
                  : "This meeting is still being processed."}
              </p>
            </div>
          )}

          {meeting.status === "recording" && (
            <div className="card mt-6 p-6 text-center">
              {meeting.api_key_name ? (
                // No "Go to live session" link here on purpose — that
                // would open a second WebSocket session on top of the
                // one the API integration already has open. The backend
                // rejects a second connection outright now (app/ws/
                // live_session.py's recording lock), but there's no
                // reason to even offer the dead end in the first place.
                <p className="text-sm text-ink-muted">
                  Being recorded via <span className="text-status-info">{meeting.api_key_name}</span> — this
                  page will update automatically once it finishes.
                </p>
              ) : (
                <>
                  <p className="text-sm text-ink-muted">This meeting hasn't been recorded yet.</p>
                  {isOwner && (
                    <Link to={`/meetings/${meeting.id}/live`} className="btn-primary mt-4 inline-flex">
                      Go to live session
                    </Link>
                  )}
                </>
              )}
            </div>
          )}

          {meeting.status === "failed" && (
            <div className="card mt-6 border-status-danger/30 p-6">
              <p className="text-sm font-medium text-status-danger">Processing failed</p>
              {meeting.processing_error && (
                <p className="mt-1 text-sm text-ink-muted">{meeting.processing_error}</p>
              )}
            </div>
          )}

          {meeting.status === "ready" && (
            <div className="mt-6 space-y-4">
              {audioUrl && (
                <audio ref={audioRef} src={audioUrl} controls className="w-full">
                  <track kind="captions" />
                </audio>
              )}

              <div className="card p-6">
                <div className="mb-3 flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <h2 className="font-serif text-lg text-ink dark:text-ink-inverted">Report</h2>
                    {meeting.api_key_name && (
                      <span className="max-w-full truncate rounded-sm border border-status-info/30 px-2 py-0.5 text-xs text-status-info">
                        API: {meeting.api_key_name}
                      </span>
                    )}
                    {meeting.sentiment && (
                      <span className="rounded-sm border border-border px-2 py-0.5 text-xs text-ink-muted dark:border-border-dark">
                        {meeting.sentiment}
                      </span>
                    )}
                    {meeting.coach_score !== null && meeting.coach_score !== undefined && (
                      <span className="rounded-sm border border-border px-2 py-0.5 text-xs text-ink-muted dark:border-border-dark">
                        Score: {meeting.coach_score}/100
                      </span>
                    )}
                    {meeting.estimated_cost_usd !== null && meeting.estimated_cost_usd !== undefined && (
                      <span
                        className="rounded-sm border border-border px-2 py-0.5 text-xs text-ink-muted dark:border-border-dark"
                        title="Best-effort estimate based on token usage, not an authoritative bill"
                      >
                        Est. cost: {formatCost(meeting.estimated_cost_usd)}
                      </span>
                    )}
                  </div>
                  {isOwner && meeting.summary && (
                    <button
                      onClick={onGenerateReport}
                      disabled={generatingReport || providerConnected === false}
                      className="text-xs text-ink-muted hover:text-ink dark:hover:text-ink-inverted"
                    >
                      {generatingReport ? "Regenerating…" : "Regenerate"}
                    </button>
                  )}
                </div>

                {(reportError ?? meeting.report_error) && (
                  <p className="mb-3 text-sm text-status-danger">
                    Report failed: {reportError ?? meeting.report_error}
                  </p>
                )}

                {!isOwner && !meeting.summary && !meeting.report_error && actionItems.length === 0 && (
                  <p className="text-sm text-ink-muted">
                    {reportPending ? "Generating report…" : "No report yet."}
                  </p>
                )}

                {isOwner && !meeting.summary && (
                  <>
                    {reportPending ? (
                      <p className="text-sm text-ink-muted">Generating report…</p>
                    ) : providerConnected === false ? (
                      <p className="text-sm text-ink-muted">
                        Connect an LLM provider in Settings to generate a summary and action items.
                      </p>
                    ) : (
                      <button
                        onClick={onGenerateReport}
                        disabled={generatingReport || providerConnected === null}
                        className="btn-secondary"
                      >
                        {generatingReport ? "Generating…" : meeting.report_error ? "Retry" : "Generate report"}
                      </button>
                    )}
                  </>
                )}

                {meeting.summary && (
                  <p className="text-sm text-ink dark:text-ink-inverted">{meeting.summary}</p>
                )}

                {meeting.key_topics && meeting.key_topics.length > 0 && (
                  <div className="mt-3 flex flex-wrap gap-1.5">
                    {meeting.key_topics.map((topic) => (
                      <span
                        key={topic}
                        className="rounded-full bg-black/[0.03] px-2.5 py-0.5 text-xs text-ink-muted dark:bg-white/[0.06]"
                      >
                        {topic}
                      </span>
                    ))}
                  </div>
                )}

                {meeting.notable_quotes && meeting.notable_quotes.length > 0 && (
                  <ul className="mt-4 space-y-2">
                    {meeting.notable_quotes.map((quote, i) => (
                      <li
                        key={i}
                        className="border-l-2 border-border pl-3 text-sm italic text-ink-muted dark:border-border-dark"
                      >
                        "{quote}"
                      </li>
                    ))}
                  </ul>
                )}

                {(shownActionItems.length > 0 || canShowCaptured) && (
                  <div className="mt-4">
                    <div className="mb-1.5 flex items-baseline justify-between gap-3">
                      <p className="label">Action items</p>
                      {canShowCaptured && (
                        <button
                          type="button"
                          onClick={() => setShowCaptured(true)}
                          className="text-xs text-accent hover:underline"
                        >
                          See all captured ({liveActionItems.length})
                        </button>
                      )}
                    </div>
                    <ul className="space-y-1.5">
                      {shownActionItems.map((item) => (
                        <li key={item.id} className="flex items-start gap-2 text-sm">
                          <input
                            type="checkbox"
                            checked={item.status === "done"}
                            onChange={isOwner ? () => onToggleActionItem(item) : undefined}
                            disabled={!isOwner}
                            className="mt-0.5"
                          />
                          <span
                            className={
                              item.status === "done"
                                ? "text-ink-subtle line-through"
                                : "text-ink dark:text-ink-inverted"
                            }
                          >
                            {item.text}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                <CapturedActionItemsDialog
                  open={showCaptured}
                  items={liveActionItems}
                  onClose={() => setShowCaptured(false)}
                />
              </div>

              {canViewFull && (
                <>
                  <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
                    <div className="card p-5">
                      <CoachScoreTimeline insights={insights ?? []} onSeek={seekTo} />
                    </div>
                    <div className="card p-5">
                      <SentimentTimeline insights={insights ?? []} onSeek={seekTo} />
                    </div>
                    <div className="card p-5">
                      <SectionTitle>Talk share</SectionTitle>
                      {shownSpeakerShare && shownSpeakerShare.length > 0 ? (
                        <TalkShareBar slices={shownSpeakerShare} />
                      ) : (
                        <p className="text-xs text-ink-subtle">No speaker share yet.</p>
                      )}
                    </div>
                    <div className="min-w-0 md:col-span-2">
                    {transcript === null && (
                      <p className="text-sm text-ink-muted">Loading transcript…</p>
                    )}

                    {transcript?.length === 0 && (
                      <div className="card p-10 text-center">
                        <p className="text-sm text-ink-muted">
                          No speech was detected in this recording.
                        </p>
                      </div>
                    )}

                    {transcript && transcript.length > 0 && (
                      <ol className="card divide-y divide-border dark:divide-border-dark">
                        {transcript.map((segment) => {
                          const label = speakerLabel(segment, user?.id, diarizationCatchingUp);
                          return (
                            <li key={segment.id}>
                              <button
                                onClick={() => seekTo(segment.start_ms)}
                                className="flex w-full gap-4 px-5 py-3 text-left transition-colors hover:bg-black/[0.02] dark:hover:bg-white/[0.03]"
                              >
                                <span className="w-12 shrink-0 pt-0.5 font-mono text-xs text-ink-subtle">
                                  {formatTimestamp(segment.start_ms)}
                                </span>
                                <span>
                                  {label && (
                                    <span
                                      className={`mr-2 text-xs font-medium text-ink-muted ${
                                        label === "Identifying…" || label === "Unknown"
                                          ? "italic opacity-70"
                                          : ""
                                      }`}
                                    >
                                      {label}
                                    </span>
                                  )}
                                  <span className="text-sm text-ink dark:text-ink-inverted">
                                    {segment.text}
                                  </span>
                                </span>
                              </button>
                            </li>
                          );
                        })}
                      </ol>
                    )}
                    </div>

                  <div className="card h-fit p-5">
                    <SectionTitle>Copilot insights</SectionTitle>

                    {insights === null && (
                      <p className="text-xs text-ink-subtle">Loading…</p>
                    )}

                    {insights?.length === 0 && (
                      <p className="text-xs text-ink-subtle">No suggestions or blockers yet.</p>
                    )}

                    {insights && insights.length > 0 && (
                      <>
                        {insights.every((i) => !i.suggestion && i.blockers.length === 0) ? (
                          <p className="text-xs text-ink-subtle">Nothing flagged.</p>
                        ) : (
                        <ul className="space-y-3">
                          {insights
                            .filter((i) => i.suggestion || i.blockers.length > 0)
                            .map((insight) => (
                              <li key={insight.id}>
                                <button
                                  onClick={() => seekTo(insight.at_ms)}
                                  className="flex w-full items-start gap-2 text-left transition-colors hover:bg-black/[0.02] dark:hover:bg-white/[0.03]"
                                >
                                  <span className="w-10 shrink-0 pt-0.5 font-mono text-xs text-ink-subtle">
                                    {formatTimestamp(insight.at_ms)}
                                  </span>
                                  <span className="min-w-0 space-y-1">
                                    {insight.suggestion && (
                                      <p className="text-sm text-ink dark:text-ink-inverted">
                                        {insight.suggestion}
                                      </p>
                                    )}
                                    {insight.blockers.map((b, i) => (
                                      <p key={i} className="text-xs text-status-danger">
                                        {b}
                                      </p>
                                    ))}
                                  </span>
                                </button>
                              </li>
                            ))}
                        </ul>
                        )}
                      </>
                    )}
                  </div>
                </div>
                </>
              )}
            </div>
          )}

          {isAdmin && hookLogs && <AdminHookLogs logs={hookLogs} />}
        </>
      )}
    </AppShell>
  );
}
