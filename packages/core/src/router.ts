import type { Provider } from "./providers";
import type { PolicyName, Team } from "./types";

// Turns the "model" a caller sends into an ordered list of providers to try.
//
//   "cheapest" | "fastest" | "quality"  -> that policy
//   "groq" or "groq/<anything>"        -> groq first, then the team's policy order
//   "mock"                              -> the mock provider only (load test)
//   anything else, including "auto"     -> the team's default policy
//
// The gateway walks the list in order and falls back to the next one on failure.

export const POLICIES: PolicyName[] = ["cheapest", "fastest", "quality"];

export interface Route {
  route: string;
  policy: PolicyName;
  candidates: Provider[];
  /** True when the caller chose a provider or policy by name (A/B splits leave these alone). */
  pinned: boolean;
}

/**
 * Sorts providers for a routing policy.
 * @param policy - "cheapest" (by price), "fastest" (by speed rank) or "quality" (by quality score).
 * @param providers - The providers to sort; the list passed in is not changed.
 * @returns A new list, best first.
 */
export function orderByPolicy(policy: PolicyName, providers: Provider[]): Provider[] {
  const list = [...providers];
  switch (policy) {
    case "cheapest":
      return list.sort((a, b) => a.usdPer1mIn + a.usdPer1mOut - (b.usdPer1mIn + b.usdPer1mOut));
    case "fastest":
      return list.sort((a, b) => a.speedRank - b.speedRank);
    case "quality":
      return list.sort((a, b) => b.quality - a.quality);
  }
}

/**
 * Turns the model a caller sent into the ordered list of providers to try.
 * @param model - The request's model: a policy name, a provider name (optionally "groq/..."), "mock", or anything else (e.g. "auto").
 * @param team - The caller's team (its default policy).
 * @param providers - All providers.
 * @returns The route name, the policy used, the candidates in order, and whether the caller pinned it.
 */
export function resolveRoute(model: string, team: Team, providers: Provider[]): Route {
  const real = providers.filter((p) => p.name !== "mock");
  const name = (model ?? "").trim().toLowerCase();

  if (name === "mock") {
    const mock = providers.find((p) => p.name === "mock");
    if (mock) return { route: model, policy: team.defaultPolicy, candidates: [mock], pinned: true };
  }

  if ((POLICIES as string[]).includes(name)) {
    const policy = name as PolicyName;
    return { route: model, policy, candidates: orderByPolicy(policy, real), pinned: true };
  }

  const pinnedName = name.split("/")[0];
  const pinned = real.find((p) => p.name === pinnedName);
  const ordered = orderByPolicy(team.defaultPolicy, real);
  if (pinned) {
    return { route: model, policy: team.defaultPolicy, candidates: [pinned, ...ordered.filter((p) => p !== pinned)], pinned: true };
  }
  return { route: model, policy: team.defaultPolicy, candidates: ordered, pinned: false };
}
