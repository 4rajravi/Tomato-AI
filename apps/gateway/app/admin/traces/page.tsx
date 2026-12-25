import { drainTraces, getRuntime, recentTraces } from "@tomato/core";
import { TraceTable } from "@/components/trace-table";

export const dynamic = "force-dynamic";

/**
 * Lists the newest traces, with filters.
 * @param props.searchParams - team, session, and errors=1 for failures only.
 * @returns The page.
 */
export default async function Traces({ searchParams }: { searchParams: Promise<{ team?: string; session?: string; errors?: string }> }) {
  const q = await searchParams;
  const rt = getRuntime();
  await drainTraces(rt.queue, rt.db).catch(() => 0);
  const rows = await recentTraces(rt.db, { teamId: q.team || undefined, sessionId: q.session || undefined, errorsOnly: q.errors === "1", limit: 100 });
  return (
    <main>
      <h1>Traces</h1>
      <p className="muted small">Every request, newest first. Text is stored only after PII redaction, and cut to 400 characters.</p>
      <form className="row card">
        <label>Team id<input type="text" name="team" defaultValue={q.team ?? ""} /></label>
        <label>Session (X-Tomato-Session)<input type="text" name="session" defaultValue={q.session ?? ""} /></label>
        <label>Only errors<select name="errors" defaultValue={q.errors ?? ""}><option value="">no</option><option value="1">yes</option></select></label>
        <button>Filter</button>
      </form>
      <TraceTable rows={rows} />
    </main>
  );
}
