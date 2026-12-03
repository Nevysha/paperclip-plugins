import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { PLUGIN_RPC_ERROR_CODES, definePlugin, runWorker, type PluginContext } from "@paperclipai/plugin-sdk";
import {
  DEFAULT_LIMITS, ROUTINES, claimsLegacyFlags, decide, isOverLimit, isRoutineKey, managedRoutines, parseGateConfig, takeLegacyFlags, toFlags,
  toRelease, type GateConfig, type GateLimits, type RoutineFlags, warnsForMissingSetting, weekLimit,
} from "./gate.js";
import { needsRenewal, parseCredentials, toUsageFile, toWindows, type UsageResult } from "./usage.js";

const CACHE_MS = 2 * 60 * 1000; // The usage endpoint rate-limits, and the header doesn't need to be fresher than this.
const PUBLISH_MS = 5 * 60 * 1000;
const LIMITS_KEY = { scopeKind: "instance" as const, stateKey: "gate-settings" };
const flagsKey = (companyId: string) => ({ scopeKind: "company" as const, scopeId: companyId, stateKey: "gate-routines" });
const USAGE_FILE = process.env.CLAUDE_USAGE_FILE?.trim() || join(homedir(), ".paperclip-dev", "claude-usage.json");
const SIGNED_OUT = "Run `claude` on this machine to sign in, then check again.";

const execFileAsync = promisify(execFile);

// Companies the host refused to the scheduled check, because they have no plugin settings saved.
// The check skips them until their settings are saved (onConfigChanged) or the worker restarts.
const unconfigured = new Set<string>();
const isScopeDenied = (err: unknown) =>
  (err as { code?: unknown } | null)?.code === PLUGIN_RPC_ERROR_CODES.INVOCATION_SCOPE_DENIED;

let lastGood: Extract<UsageResult, { status: "ok" }> | null = null;
let cached: { expires: number; result: Promise<UsageResult> } | null = null;

// Checks run every 5 minutes, so each problem is logged once until it clears.
const warned = new Set<string>();
function warnOnce(ctx: PluginContext, key: string, message: string, meta: Record<string, unknown>) {
  if (warned.has(key)) return;
  warned.add(key);
  ctx.logger.warn(message, meta);
}

const CREDENTIALS_FILE = join(process.env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), ".claude"), ".credentials.json");
const RENEW_RETRY_MS = 5 * 60 * 1000;
let lastRenewAttempt = 0;

async function readCredentials(): Promise<string | null> {
  try {
    return await readFile(CREDENTIALS_FILE, "utf8");
  } catch {
    return null;
  }
}

function claudeBin(): string {
  const configured = process.env.CLAUDE_BIN?.trim();
  if (configured) return configured;
  const local = join(homedir(), ".local", "bin", "claude");
  return existsSync(local) ? local : "claude";
}

// The access token lasts about 8 hours. `claude auth status` swaps it for a new one with the stored refresh
// token when it's close to expiry: no model call, no usage. Its output names the account, so it's discarded.
async function renewLogin(log: PluginContext["logger"]): Promise<void> {
  if (Date.now() - lastRenewAttempt < RENEW_RETRY_MS) return;
  lastRenewAttempt = Date.now();
  try {
    await execFileAsync(claudeBin(), ["auth", "status"], { timeout: 60_000 });
  } catch (err) {
    // A non-zero exit can still have renewed it; the next read says.
    log.warn("claude auth status failed", { error: String((err as Error).message).slice(0, 200) });
  }
  const after = await readCredentials();
  if (!after || needsRenewal(after)) log.warn("Renewing the Claude login didn't extend it. Run `claude` on this machine.");
  else log.info("Renewed the Claude login");
}

// The token stays in this function: it's only sent to Anthropic, and is never returned or logged.
async function fetchUsage(log: PluginContext["logger"]): Promise<UsageResult> {
  const fallback = (result: UsageResult): UsageResult => (lastGood ? { ...lastGood, stale: true } : result);
  let raw = await readCredentials();
  if (needsRenewal(raw)) {
    await renewLogin(log);
    raw = await readCredentials();
  }
  const token = raw ? parseCredentials(raw) : null;
  if (!token) return fallback({ status: "signed_out", message: SIGNED_OUT });
  try {
    const res = await fetch("https://api.anthropic.com/api/oauth/usage", {
      headers: { Authorization: `Bearer ${token}`, "anthropic-beta": "oauth-2025-04-20" },
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 401 || res.status === 403) return fallback({ status: "signed_out", message: SIGNED_OUT });
    if (!res.ok) return fallback({ status: "unavailable", message: `Anthropic returned ${res.status}. It'll retry shortly.` });
    lastGood = { status: "ok", windows: toWindows(await res.json()), fetchedAt: new Date().toISOString(), stale: false };
    return lastGood;
  } catch {
    return fallback({ status: "unavailable", message: "Couldn't reach Anthropic. It'll retry shortly." });
  }
}

function getUsage(log: PluginContext["logger"]): Promise<UsageResult> {
  if (!cached || cached.expires <= Date.now()) {
    cached = { expires: Date.now() + CACHE_MS, result: fetchUsage(log) };
  }
  return cached.result;
}

async function readLimits(ctx: PluginContext): Promise<GateLimits> {
  const saved = (await ctx.state.get(LIMITS_KEY)) as Partial<GateLimits> | null;
  const limits: GateLimits = { pauseAtPercent: saved?.pauseAtPercent ?? DEFAULT_LIMITS.pauseAtPercent };
  if (saved?.weekPauseAtPercent !== undefined) limits.weekPauseAtPercent = saved.weekPauseAtPercent;
  return limits;
}

async function readFlags(ctx: PluginContext, companyId: string, claimLegacy = false): Promise<RoutineFlags> {
  const saved = await ctx.state.get(flagsKey(companyId));
  if (saved) return toFlags(saved);
  if (!claimsLegacyFlags(companyId)) return toFlags(null);
  const legacy = takeLegacyFlags(await ctx.state.get(LIMITS_KEY));
  if (!legacy.flags) return toFlags(null);
  if (claimLegacy) {
    await ctx.state.set(flagsKey(companyId), legacy.flags);
    await ctx.state.set(LIMITS_KEY, legacy.rest);
  }
  return legacy.flags;
}

async function readConfig(ctx: PluginContext, companyId: string): Promise<GateConfig> {
  return parseGateConfig(await ctx.config.get(companyId), companyId);
}

const optionalCompany = (params: Record<string, unknown>) =>
  typeof params.companyId === "string" && params.companyId ? params.companyId : null;

function requireCompany(params: Record<string, unknown>): string {
  const companyId = optionalCompany(params);
  if (!companyId) throw new Error("Open this from a company");
  return companyId;
}

// Lets agents check usage without touching the Claude login or the local API.
async function publishUsage(result: UsageResult, limits: GateLimits) {
  const tmp = `${USAGE_FILE}.tmp`;
  await mkdir(dirname(USAGE_FILE), { recursive: true });
  const gate = { pauseAtPercent: limits.pauseAtPercent, weekPauseAtPercent: weekLimit(limits) };
  await writeFile(tmp, `${JSON.stringify(toUsageFile(result, gate), null, 2)}\n`);
  await rename(tmp, USAGE_FILE);
}

/** Pauses or resumes the company's configured routines. No agent runs, so this costs no Claude usage. */
async function applyGate(ctx: PluginContext, companyId: string, result: UsageResult, limits: GateLimits, scheduled: boolean) {
  let config: GateConfig;
  try {
    config = await readConfig(ctx, companyId);
  } catch (err) {
    // Only a refusal to the scheduled check means the company has no settings; an action is refused any other company.
    if (scheduled && isScopeDenied(err)) unconfigured.add(companyId);
    const message = "No settings readable for a company, so its routines aren't gated";
    const meta = { companyId, error: String(err) };
    if (warnsForMissingSetting(companyId)) warnOnce(ctx, `settings:${companyId}`, message, meta);
    else ctx.logger.debug(message, meta);
    return;
  }
  warned.delete(`settings:${companyId}`);
  const routines = managedRoutines(config);
  if (config.routines.length && !routines.length) {
    warnOnce(ctx, `project:${companyId}`, "A company lists routines but no projectId, so none of them are managed", { companyId });
  } else {
    warned.delete(`project:${companyId}`);
  }
  const flags = await readFlags(ctx, companyId, true);
  const pausedByGate = { ...flags.pausedByGate };
  const release = toRelease(pausedByGate, routines.map((r) => r.key));
  for (const key of release) {
    try {
      const resolved = await ctx.routines.managed.get(key, companyId);
      if (resolved.routine?.status === "paused") await ctx.routines.managed.update(key, companyId, { status: "active" });
      delete pausedByGate[key];
    } catch (err) {
      ctx.logger.warn("Usage gate failed to resume a routine it no longer manages", { companyId, routine: key, error: String(err) });
    }
  }
  if (!routines.length) {
    if (release.length) await ctx.state.set(flagsKey(companyId), { ...flags, pausedByGate });
    return;
  }

  const known = result.status === "ok" && !result.stale;
  const windows = known ? result.windows : [];
  const percent = (key: string) => windows.find((w) => w.key === key)?.usedPercent ?? null;
  const over = known && isOverLimit({ session: percent("session"), week: percent("week") }, limits.pauseAtPercent, weekLimit(limits));

  for (const routine of routines) {
    try {
      const resolved = await ctx.routines.managed.reconcile(routine.key, companyId, {
        assigneeAgentId: routine.assigneeAgentId,
        projectId: config.projectId,
      });
      const status = resolved.routine?.status;
      if (!status) continue;
      const action = decide({ status, enabled: flags.enabled[routine.key] === true, over, pausedByGate: pausedByGate[routine.key] === true });
      if (action) await ctx.routines.managed.update(routine.key, companyId, { status: action === "pause" ? "paused" : "active" });
      pausedByGate[routine.key] = action === "pause" || (status === "paused" && pausedByGate[routine.key] === true && action !== "resume");
    } catch (err) {
      ctx.logger.warn("Usage gate failed for a routine", { companyId, routine: routine.key, error: String(err) });
    }
  }
  await ctx.state.set(flagsKey(companyId), { ...flags, pausedByGate });
}

async function companyIds(ctx: PluginContext): Promise<string[]> {
  const ids: string[] = [];
  try {
    for (let offset = 0; ; offset += 100) {
      const page = await ctx.companies.list({ limit: 100, offset });
      ids.push(...page.map((c) => c.id));
      if (page.length < 100) return ids;
    }
  } catch (err) {
    ctx.logger.warn("Listing the companies failed, so no routines are gated this round", { error: String(err) });
    return [];
  }
}

/**
 * A change from the panel. The host lets an action reach only the company of the page it was run from,
 * so the action gates that company alone (none without one), and the scheduled check gates the others.
 */
type Change =
  | { companyId: string | null; limits: (limits: GateLimits) => GateLimits }
  | { companyId: string; flags: (flags: RoutineFlags) => RoutineFlags };

// Ticks run one at a time, so a settings change can't race a scheduled check.
let queue: Promise<unknown> = Promise.resolve();
function tick(ctx: PluginContext, change?: Change) {
  const run = queue.then(async () => {
    let limits = await readLimits(ctx);
    if (change && "limits" in change) {
      limits = change.limits(limits);
      const saved = (await ctx.state.get(LIMITS_KEY)) as Record<string, unknown> | null;
      await ctx.state.set(LIMITS_KEY, { ...saved, ...limits });
    }
    if (change && "flags" in change) {
      await ctx.state.set(flagsKey(change.companyId), change.flags(await readFlags(ctx, change.companyId, true)));
    }
    const result = await getUsage(ctx.logger);
    await publishUsage(result, limits).catch((err) => ctx.logger.warn("Writing the usage file failed", { error: String(err) }));
    const companies = change
      ? (change.companyId ? [change.companyId] : [])
      : (await companyIds(ctx)).filter((id) => !unconfigured.has(id));
    for (const companyId of companies) {
      await applyGate(ctx, companyId, result, limits, !change).catch((err) =>
        ctx.logger.warn("Usage gate failed for a company", { companyId, error: String(err) }));
    }
  });
  queue = run.catch(() => undefined);
  return run;
}

async function routineViews(ctx: PluginContext, companyId: string) {
  const [config, flags] = await Promise.all([readConfig(ctx, companyId).catch(() => null), readFlags(ctx, companyId)]);
  if (!config) return [];
  return Promise.all(managedRoutines(config).map(async ({ key }) => {
    const resolved = await ctx.routines.managed.get(key, companyId);
    return {
      key,
      title: ROUTINES.find((r) => r.key === key)?.title ?? key,
      enabled: flags.enabled[key] === true,
      status: resolved.routine?.status ?? null,
      pausedByGate: flags.pausedByGate[key] === true,
    };
  }));
}

/** The limits are instance-wide, so they show without a company; the routines need one. */
async function gateView(ctx: PluginContext, companyId: string | null) {
  const [limits, routines] = await Promise.all([readLimits(ctx), companyId ? routineViews(ctx, companyId) : []]);
  return { pauseAtPercent: limits.pauseAtPercent, weekPauseAtPercent: weekLimit(limits), routines };
}

function validPercent(percent: unknown): number {
  if (typeof percent !== "number" || !Number.isInteger(percent) || percent < 1 || percent > 100) {
    throw new Error("The limit must be a whole number from 1 to 100");
  }
  return percent;
}

const plugin = definePlugin({
  async setup(ctx) {
    ctx.data.register("usage", () => getUsage(ctx.logger));
    ctx.data.register("gate", async (params) => gateView(ctx, optionalCompany(params)));

    ctx.actions.register("setRoutineEnabled", async (params) => {
      const companyId = requireCompany(params);
      const { key, enabled } = params;
      const configured = managedRoutines(await readConfig(ctx, companyId)).some((r) => r.key === key);
      if (!isRoutineKey(key) || !configured || typeof enabled !== "boolean") throw new Error("Unknown routine or value");
      await tick(ctx, { companyId, flags: (f) => ({ ...f, enabled: { ...f.enabled, [key]: enabled } }) });
      return gateView(ctx, companyId);
    });
    ctx.actions.register("setPauseAtPercent", async (params) => {
      const companyId = optionalCompany(params);
      const percent = validPercent(params.percent);
      await tick(ctx, { companyId, limits: (l) => ({ ...l, pauseAtPercent: percent }) });
      return gateView(ctx, companyId);
    });
    ctx.actions.register("setWeekPauseAtPercent", async (params) => {
      const companyId = optionalCompany(params);
      const percent = validPercent(params.percent);
      await tick(ctx, { companyId, limits: (l) => ({ ...l, weekPauseAtPercent: percent }) });
      return gateView(ctx, companyId);
    });

    const check = () => tick(ctx).catch((err) => ctx.logger.warn("Usage check failed", { error: String(err) }));
    void check();
    setInterval(check, PUBLISH_MS).unref();
  },

  // Each company's settings are read on every check, and nothing else is kept per worker, so one worker serves them all.
  multiCompanyConfig: true,

  // The host calls this when a company's settings are saved, instead of restarting the worker, and lets the
  // scheduled check reach that company from then on. It runs after the tick in progress, so a refusal that
  // tick is still handling can't put the company back on the list.
  async onConfigChanged(_config, context) {
    const companyId = context?.companyId;
    if (!companyId) return;
    queue = queue.then(() => { unconfigured.delete(companyId); });
  },

  async onHealth() {
    return { status: "ok", message: "Claude Usage is running" };
  },
});

export default plugin;
runWorker(plugin, import.meta.url);
