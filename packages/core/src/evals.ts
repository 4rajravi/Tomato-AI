import type { Db } from "./db";
import { newId } from "./keys";
import { renderTemplate, type PromptRegistry } from "./prompts";
import { costInrMicro, type Provider } from "./providers";
import type { ChatMessage } from "./types";

// Evals (M6): score prompt versions on a fixed dataset, across models.
//
// A dataset is a list of cases: an input message, optional template variables,
// and the expected answer. A run takes N prompt versions x M models (e.g. v1
// and v2 on groq and anthropic), asks every combination every case, and scores:
//   - accuracy: share of cases whose reply contains the expected text
//     (case-insensitive), or equals it when match = "exact"
//   - latency (p50) and cost (average rupees per case)
// The run happens in the background (waitUntil); the admin page polls it.
// Eval calls go straight to the providers, so they never count against a
// team's budget or rate limit, and they never hit the cache.

export interface EvalCase {
  input: string;
  variables?: Record<string, unknown>;
  expected: string;
  match?: "contains" | "exact";
}

export interface EvalResult {
  version: number;
  model: string; // provider name
  caseIndex: number;
  output: string;
  pass: boolean;
  latencyMs: number;
  costInrMicro: number;
  error?: string;
}

export interface EvalSummary {
  version: number;
  model: string;
  cases: number;
  passed: number;
  accuracy: number;
  p50Ms: number;
  avgCostInr: number;
  errors: number;
}

/**
 * Scores one eval output against the expected answer (case-insensitive).
 * @param output - The model's reply.
 * @param c - The case: expected text and match mode ("exact", or "contains" by default).
 * @returns true if it passed.
 */
export function scoreCase(output: string, c: EvalCase): boolean {
  const out = output.trim().toLowerCase();
  const exp = c.expected.trim().toLowerCase();
  return c.match === "exact" ? out === exp : out.includes(exp);
}

/**
 * Groups eval results by prompt version and model.
 * @param results - Every case result of a run.
 * @returns One row per version and model: cases, passed, accuracy, p50 latency, average cost and errors.
 */
export function summarize(results: EvalResult[]): EvalSummary[] {
  const groups = new Map<string, EvalResult[]>();
  for (const r of results) {
    const k = `${r.version}|${r.model}`;
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  return [...groups.values()].map((rs) => {
    const lat = rs.map((r) => r.latencyMs).sort((a, b) => a - b);
    const passed = rs.filter((r) => r.pass).length;
    return {
      version: rs[0]!.version,
      model: rs[0]!.model,
      cases: rs.length,
      passed,
      accuracy: passed / rs.length,
      p50Ms: lat[Math.floor((lat.length - 1) / 2)] ?? 0,
      avgCostInr: rs.reduce((s, r) => s + r.costInrMicro, 0) / rs.length / 1e6,
      errors: rs.filter((r) => r.error).length,
    };
  }).sort((a, b) => a.version - b.version || a.model.localeCompare(b.model));
}

/**
 * Eval datasets and runs: runs prompt versions against models on a labelled dataset and scores the answers.
 */
export class Evals {
  /**
   * @param db - The database (eval_datasets and eval_runs tables).
   * @param prompts - The prompt registry, to read each version's template.
   * @param providers - The providers that can be evaluated.
   * @param usdToInr - Exchange rate for cost.
   */
  constructor(private db: Db, private prompts: PromptRegistry, private providers: Provider[], private usdToInr: number) {}

  /**
   * Saves a labelled dataset for a prompt.
   * @param promptId - The prompt it tests.
   * @param name - Display name.
   * @param cases - The cases: input, expected answer, optional variables and match mode.
   * @returns The new dataset id.
   * @throws Error when there are no cases.
   */
  async createDataset(promptId: string, name: string, cases: EvalCase[]): Promise<string> {
    if (!cases.length) throw new Error("A dataset needs at least one case.");
    const id = newId("ds");
    await this.db.query(`INSERT INTO eval_datasets (id, prompt_id, name, cases) VALUES ($1, $2, $3, $4::jsonb)`, [id, promptId, name, JSON.stringify(cases)]);
    return id;
  }

  /**
   * Lists datasets, newest first.
   * @param promptId - Only this prompt's datasets, or all when left out.
   * @returns The datasets with their cases.
   */
  async listDatasets(promptId?: string) {
    const rows = await this.db.query(`SELECT * FROM eval_datasets WHERE ($1::text IS NULL OR prompt_id = $1) ORDER BY created_at DESC`, [promptId ?? null]);
    return rows.map((r) => ({ id: r.id as string, promptId: r.prompt_id as string, name: r.name as string, cases: (typeof r.cases === "string" ? JSON.parse(r.cases) : r.cases) as EvalCase[] }));
  }

  /**
   * Lists eval runs, newest first.
   * @param promptId - Only this prompt's runs, or all when left out.
   * @param limit - The most to return.
   * @returns The runs with their summaries.
   */
  async listRuns(promptId?: string, limit = 20) {
    const rows = await this.db.query(`SELECT * FROM eval_runs WHERE ($1::text IS NULL OR prompt_id = $1) ORDER BY created_at DESC LIMIT $2`, [promptId ?? null, limit]);
    return rows.map(runFromRow);
  }

  /**
   * Reads one eval run.
   * @param id - The run id.
   * @returns The run, or null.
   */
  async getRun(id: string) {
    const rows = await this.db.query(`SELECT * FROM eval_runs WHERE id = $1`, [id]);
    return rows[0] ? runFromRow(rows[0]) : null;
  }

  /**
   * Starts an eval run: saves the run row, then runs every version × model × case in the background.
   * @param promptId - The prompt.
   * @param datasetId - The dataset to run.
   * @param versions - Prompt versions to compare, e.g. [1, 2].
   * @param models - Provider names to run them on.
   * @returns The run id, and the background work (the caller passes it to waitUntil).
   * @throws Error when a provider is unknown or has no key.
   */
  async start(promptId: string, datasetId: string, versions: number[], models: string[]): Promise<{ runId: string; work: Promise<void> }> {
    const providers = models.map((m) => {
      const p = this.providers.find((x) => x.name === m);
      if (!p || !p.available) throw new Error(`Provider ${m} is not configured.`);
      return p;
    });
    const runId = newId("run");
    await this.db.query(`INSERT INTO eval_runs (id, prompt_id, dataset_id, versions, models) VALUES ($1, $2, $3, $4, $5)`, [runId, promptId, datasetId, versions, models]);
    const work = this.execute(runId, promptId, datasetId, versions, providers).catch(async (e) => {
      await this.db.query(`UPDATE eval_runs SET status = 'failed', error = $2, finished_at = now() WHERE id = $1`, [runId, String(e).slice(0, 500)]);
    });
    return { runId, work };
  }

  /**
   * Runs all cases (4 at a time) and saves the results and summary on the run.
   * @param runId - The run.
   * @param promptId - The prompt.
   * @param datasetId - The dataset.
   * @param versions - Versions to run.
   * @param providers - Providers to run them on.
   * @returns Nothing.
   * @throws Error when the dataset or a version is missing (start() marks the run failed).
   */
  private async execute(runId: string, promptId: string, datasetId: string, versions: number[], providers: Provider[]) {
    const ds = (await this.listDatasets(promptId)).find((d) => d.id === datasetId);
    if (!ds) throw new Error("dataset not found");
    const templates = new Map<number, string>();
    for (const v of versions) {
      const pv = await this.prompts.get(promptId, v);
      if (!pv) throw new Error(`version ${v} not found`);
      templates.set(v, pv.template);
    }

    const jobs: (() => Promise<EvalResult>)[] = [];
    for (const v of versions) {
      for (const p of providers) {
        ds.cases.forEach((c, i) => jobs.push(() => this.runCase(v, templates.get(v)!, p, c, i)));
      }
    }
    const results = await pool(jobs, 4);
    await this.db.query(
      `UPDATE eval_runs SET status = 'done', results = $2::jsonb, summary = $3::jsonb, finished_at = now() WHERE id = $1`,
      [runId, JSON.stringify(results), JSON.stringify(summarize(results))],
    );
  }

  /**
   * Runs one case: renders the version's template as the system message and calls the provider directly.
   * @param version - Prompt version number.
   * @param template - That version's text.
   * @param p - The provider.
   * @param c - The case.
   * @param caseIndex - The case's position in the dataset.
   * @returns The result: output, pass or fail, latency, cost and any error.
   */
  private async runCase(version: number, template: string, p: Provider, c: EvalCase, caseIndex: number): Promise<EvalResult> {
    const messages: ChatMessage[] = [
      { role: "system", content: renderTemplate(template, c.variables ?? {}) },
      { role: "user", content: c.input },
    ];
    const t0 = performance.now();
    try {
      const res = await p.chat({ messages, max_tokens: 400, stream: false }, AbortSignal.timeout(30_000));
      const latencyMs = Math.round(performance.now() - t0);
      if (!res.ok) return { version, model: p.name, caseIndex, output: "", pass: false, latencyMs, costInrMicro: 0, error: `HTTP ${res.status}` };
      const json = (await res.json()) as any;
      const output = String(json.choices?.[0]?.message?.content ?? "");
      const u = json.usage ?? { prompt_tokens: 0, completion_tokens: 0 };
      return { version, model: p.name, caseIndex, output: output.slice(0, 500), pass: scoreCase(output, c), latencyMs, costInrMicro: costInrMicro(p, u.prompt_tokens, u.completion_tokens, this.usdToInr) };
    } catch (e) {
      return { version, model: p.name, caseIndex, output: "", pass: false, latencyMs: Math.round(performance.now() - t0), costInrMicro: 0, error: String(e).slice(0, 200) };
    }
  }
}

/**
 * Turns an eval_runs row into a run object.
 * @param r - The row.
 * @returns The run.
 */
function runFromRow(r: Record<string, any>) {
  /**
   * Parses a JSON column that may come back as text.
   * @param v - The value.
   * @returns The parsed value.
   */
  const j = (v: unknown) => (typeof v === "string" ? JSON.parse(v) : v);
  return {
    id: r.id as string,
    promptId: r.prompt_id as string,
    datasetId: r.dataset_id as string,
    versions: (r.versions as number[]).map(Number),
    models: r.models as string[],
    status: r.status as "running" | "done" | "failed",
    summary: j(r.summary) as EvalSummary[],
    results: j(r.results) as EvalResult[],
    error: r.error as string | null,
    createdAt: new Date(r.created_at).toISOString(),
    finishedAt: r.finished_at ? new Date(r.finished_at).toISOString() : null,
  };
}

/**
 * Runs async jobs with at most `size` running at once. Keeps result order.
 * @param jobs - Functions that each start one job.
 * @param size - The most jobs at the same time.
 * @returns The results, in the same order as jobs.
 */
async function pool<T>(jobs: (() => Promise<T>)[], size: number): Promise<T[]> {
  const out: T[] = new Array(jobs.length);
  let next = 0;
  /**
   * Takes the next job until none are left.
   * @returns Nothing.
   */
  const worker = async () => {
    while (next < jobs.length) {
      const i = next++;
      out[i] = await jobs[i]!();
    }
  };
  await Promise.all(Array.from({ length: Math.min(size, jobs.length) }, worker));
  return out;
}

// ---- demo content: lets the admin page show v1 vs v2 in one click ----------------

export const DEMO_PROMPT_ID = "order-intent";

export const DEMO_V1 = `You are a helpful assistant for {{shop}}. Read the customer's message and say what they want.`;

export const DEMO_V2 = `You classify customer messages for {{shop}}, an Indian online store.
Reply with exactly one label and nothing else:
- refund: they want money back
- cancel: they want to cancel an order that has not shipped
- track: they ask where an order is or when it arrives
- return: they want to send an item back or exchange it
- other: anything else`;

export const DEMO_CASES: EvalCase[] = [
  { input: "I want my money back for order ORD-1001, the mixer is broken", expected: "refund", variables: { shop: "Tomato" } },
  { input: "Where is my parcel? It was supposed to come yesterday", expected: "track", variables: { shop: "Tomato" } },
  { input: "Please cancel the order I placed an hour ago", expected: "cancel", variables: { shop: "Tomato" } },
  { input: "The shoes don't fit, can I exchange them for a bigger size?", expected: "return", variables: { shop: "Tomato" } },
  { input: "Do you have a store in Pune?", expected: "other", variables: { shop: "Tomato" } },
  { input: "paisa wapas chahiye, product kharab hai", expected: "refund", variables: { shop: "Tomato" } },
  { input: "When will order ORD-1004 be delivered?", expected: "track", variables: { shop: "Tomato" } },
  { input: "I got the wrong colour, I'd like to send it back", expected: "return", variables: { shop: "Tomato" } },
];

/**
 * Creates the demo prompt (v1 live, v2 waiting) and its 8-case dataset, once.
 * @param prompts - The prompt registry.
 * @param evals - The evals store.
 * @returns Nothing.
 */
export async function seedDemoPrompt(prompts: PromptRegistry, evals: Evals): Promise<void> {
  if (await prompts.get(DEMO_PROMPT_ID)) return;
  await prompts.create(DEMO_PROMPT_ID, DEMO_V1, "Classify a customer message into an intent label", "first try: vague");
  await prompts.addVersion(DEMO_PROMPT_ID, DEMO_V2, "explicit labels, one-word answer");
  await evals.createDataset(DEMO_PROMPT_ID, "8 labelled customer messages", DEMO_CASES);
}
