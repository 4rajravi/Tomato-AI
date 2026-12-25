"use server";

import { waitUntil } from "@vercel/functions";
import { generateApiKey, getRuntime, POLICIES, seedDemoPrompt, seedShop, type PolicyName } from "@tomato/core";
import { cookies } from "next/headers";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { COOKIE, passwordMatches, requireAdmin, sessionToken } from "@/lib/admin-auth";

// Server actions behind the admin pages. Every one checks the admin cookie
// first. Changes that affect live traffic bump the config version, so every
// gateway instance picks them up on its next request (no deploy).

/**
 * Reads a form field as trimmed text.
 * @param f - The form.
 * @param k - Field name.
 * @returns The text, or "".
 */
const str = (f: FormData, k: string) => String(f.get(k) ?? "").trim();
/**
 * Reads an optional non-negative number from a form.
 * @param f - The form.
 * @param k - Field name.
 * @returns The number, or null when blank.
 * @throws Error when it is not a non-negative number.
 */
const numOrNull = (f: FormData, k: string) => {
  const v = str(f, k);
  if (v === "") return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${k} must be a non-negative number`);
  return n;
};

/**
 * Checks the admin password and sets the session cookie for 12 hours.
 * @param _ - Previous form state (unused).
 * @param f - The login form (password).
 * @returns {error} on a wrong password; on success it redirects to /admin.
 */
export async function login(_: unknown, f: FormData) {
  if (!passwordMatches(String(f.get("password") ?? ""))) return { error: "Wrong password." };
  (await cookies()).set(COOKIE, sessionToken(), { httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: 60 * 60 * 12 });
  redirect("/admin");
}

/**
 * Deletes the session cookie and returns to the login page.
 * @returns Nothing (redirects).
 */
export async function logout() {
  (await cookies()).delete(COOKIE);
  redirect("/admin");
}

/**
 * Creates a team and its first API key from the New team form.
 * @param _ - Previous form state (unused).
 * @param f - Name, rpm, monthly budget and policy.
 * @returns The new key (shown once) and team id, or {error}.
 */
export async function createTeam(_: unknown, f: FormData): Promise<{ key?: string; teamId?: string; error?: string }> {
  await requireAdmin();
  try {
    const name = str(f, "name") || "team";
    const rpm = Math.max(1, Math.floor(Number(str(f, "rpm") || 60)));
    const budget = numOrNull(f, "budget_inr");
    const policy = (str(f, "policy") || "cheapest") as PolicyName;
    if (!POLICIES.includes(policy)) throw new Error("unknown policy");
    const k = generateApiKey();
    const { team } = await getRuntime().store.createTeamWithKey(
      { name, budgetInrMicro: budget === null ? null : Math.round(budget * 1e6), budgetTokens: null, blockedTopics: [], defaultPolicy: policy },
      { hash: k.hash, prefix: k.prefix, rpm },
    );
    revalidatePath("/admin/teams");
    return { key: k.key, teamId: team.id };
  } catch (e) {
    return { error: (e as Error).message };
  }
}

/**
 * Saves a team's settings, then bumps the config version so every instance uses them on the next request.
 * @param f - The team settings form.
 * @returns Nothing.
 */
export async function updateTeam(f: FormData) {
  await requireAdmin();
  const rt = getRuntime();
  const id = str(f, "id");
  const budget = numOrNull(f, "budget_inr");
  const tokens = numOrNull(f, "budget_tokens");
  const abProvider = str(f, "ab_provider");
  const abPercent = Math.min(100, Math.max(0, Number(str(f, "ab_percent") || 0)));
  await rt.store.updateTeam(id, {
    name: str(f, "name") || undefined,
    defaultPolicy: str(f, "policy") as PolicyName,
    budgetInrMicro: budget === null ? null : Math.round(budget * 1e6),
    budgetTokens: tokens === null ? null : Math.round(tokens),
    blockedTopics: str(f, "blocked_topics").split(",").map((s) => s.trim()).filter(Boolean),
    cache: {
      enabled: f.get("cache_enabled") === "on",
      threshold: Math.min(1, Math.max(0.5, Number(str(f, "cache_threshold") || 0.9))),
      ttlSeconds: Math.max(10, Math.floor(Number(str(f, "cache_ttl_s") || 3600))),
    },
    shadowProvider: str(f, "shadow_provider") || null,
    ab: abProvider && abPercent > 0 ? { provider: abProvider, percent: abPercent } : null,
  });
  await rt.limits.bumpConfigVersion();
  revalidatePath(`/admin/teams/${id}`);
}

/**
 * Adds another API key to a team.
 * @param _ - Previous form state (unused).
 * @param f - Team id and rpm.
 * @returns The new key (shown once).
 */
export async function createKey(_: unknown, f: FormData): Promise<{ key?: string; error?: string }> {
  await requireAdmin();
  const teamId = str(f, "team_id");
  const rpm = Math.max(1, Math.floor(Number(str(f, "rpm") || 60)));
  const k = generateApiKey();
  await getRuntime().store.createKey(teamId, { hash: k.hash, prefix: k.prefix, rpm });
  revalidatePath(`/admin/teams/${teamId}`);
  return { key: k.key };
}

/**
 * Changes a key's rpm or revokes it; bumps the config version so a revoked key stops working everywhere at once.
 * @param f - Key id, team id, rpm and/or status.
 * @returns Nothing.
 */
export async function setKey(f: FormData) {
  await requireAdmin();
  const rt = getRuntime();
  const rpm = str(f, "rpm");
  await rt.store.updateKey(str(f, "key_id"), {
    status: (str(f, "status") || undefined) as "active" | "revoked" | undefined,
    rpm: rpm ? Math.max(1, Math.floor(Number(rpm))) : undefined,
  });
  await rt.limits.bumpConfigVersion(); // a revoked key stops working on every instance now
  revalidatePath(`/admin/teams/${str(f, "team_id")}`);
}

// ---- prompts and evals

/**
 * Creates a prompt with v1 live.
 * @param f - Id, description, template and notes.
 * @returns Nothing.
 */
export async function createPrompt(f: FormData) {
  await requireAdmin();
  await getRuntime().prompts.create(str(f, "id"), String(f.get("template") ?? ""), str(f, "description"), str(f, "notes"));
  revalidatePath("/admin/prompts");
}

/**
 * Adds a new version to a prompt (not live until promoted).
 * @param f - Prompt id, template and notes.
 * @returns Nothing.
 */
export async function addVersion(f: FormData) {
  await requireAdmin();
  await getRuntime().prompts.addVersion(str(f, "id"), String(f.get("template") ?? ""), str(f, "notes"));
  revalidatePath("/admin/prompts");
}

/**
 * Makes a prompt version live for every caller, with no deploy.
 * @param f - Prompt id and version.
 * @returns Nothing.
 */
export async function promote(f: FormData) {
  await requireAdmin();
  await getRuntime().prompts.promote(str(f, "id"), Number(str(f, "version")));
  revalidatePath("/admin/prompts");
}

/**
 * Creates the demo prompt and dataset if they are missing.
 * @returns Nothing.
 */
export async function loadDemo() {
  await requireAdmin();
  const rt = getRuntime();
  await seedDemoPrompt(rt.prompts, rt.evals);
  revalidatePath("/admin/prompts");
}

/**
 * Starts an eval run in the background.
 * @param f - Prompt id, dataset id, and the versions and models ticked.
 * @returns Nothing.
 * @throws Error when no version or no model is ticked.
 */
export async function startEval(f: FormData) {
  await requireAdmin();
  const versions = f.getAll("versions").map(Number).filter(Boolean);
  const models = f.getAll("models").map(String);
  if (!versions.length || !models.length) throw new Error("Pick at least one version and one model.");
  const { work } = await getRuntime().evals.start(str(f, "prompt_id"), str(f, "dataset_id"), versions, models);
  waitUntil(work); // runs in the background; the page shows "running" until it finishes
  revalidatePath("/admin/prompts");
}

/**
 * Reloads the refund agent's demo orders and clears refunds.
 * @returns Nothing.
 */
export async function resetShop() {
  await requireAdmin();
  await seedShop(getRuntime().db);
  revalidatePath("/agent");
}
