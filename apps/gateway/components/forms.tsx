"use client";

import { useActionState } from "react";
import { createKey, createTeam, login } from "@/app/admin/actions";

// Small client components for forms whose result must be shown once
// (a new API key is displayed a single time and never stored in plain text).

/**
 * The admin password form.
 * @returns The form.
 */
export function LoginForm() {
  const [state, action, pending] = useActionState(login, null);
  return (
    <form action={action} style={{ display: "grid", gap: 12, marginTop: 16 }}>
      <input type="password" name="password" placeholder="Password" autoFocus required />
      <button disabled={pending}>{pending ? "Checking…" : "Log in"}</button>
      {state?.error && <span className="pill bad" style={{ justifySelf: "start" }}>{state.error}</span>}
    </form>
  );
}

/**
 * Shows a new API key once, with a warning to copy it now.
 * @param props.k - The key.
 * @returns The key box.
 */
function ShowKey({ k }: { k: string }) {
  return (
    <div className="key">
      <b>Copy this key now; it is shown only once.</b>
      <br />
      <code>{k}</code>
    </div>
  );
}

/**
 * The New team form; shows the first key after creating.
 * @returns The form.
 */
export function CreateTeamForm() {
  const [state, action, pending] = useActionState(createTeam, null);
  return (
    <div className="card">
      <form action={action} className="row">
        <label>Name<input type="text" name="name" placeholder="payments-team" required /></label>
        <label>Requests / min<input type="number" name="rpm" defaultValue={60} min={1} /></label>
        <label>Monthly budget ₹ (blank = none)<input type="number" name="budget_inr" step="0.01" min={0} /></label>
        <label>
          Policy for "auto"
          <select name="policy" defaultValue="cheapest">
            <option>cheapest</option>
            <option>fastest</option>
            <option>quality</option>
          </select>
        </label>
        <button disabled={pending}>Create team + key</button>
      </form>
      {state?.error && <p className="pill bad">{state.error}</p>}
      {state?.key && (
        <>
          <ShowKey k={state.key} />
          <p className="small"><a href={`/admin/teams/${state.teamId}`}>Open team settings →</a></p>
        </>
      )}
    </div>
  );
}

/**
 * The form that adds another key to a team.
 * @param props.teamId - The team.
 * @returns The form.
 */
export function CreateKeyForm({ teamId }: { teamId: string }) {
  const [state, action, pending] = useActionState(createKey, null);
  return (
    <div>
      <form action={action} className="row">
        <input type="hidden" name="team_id" value={teamId} />
        <label>Requests / min<input type="number" name="rpm" defaultValue={60} min={1} /></label>
        <button disabled={pending}>Create another key</button>
      </form>
      {state?.key && <ShowKey k={state.key} />}
    </div>
  );
}
