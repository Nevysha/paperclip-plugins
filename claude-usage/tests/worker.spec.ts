import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PLUGIN_RPC_ERROR_CODES } from "@paperclipai/plugin-sdk";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import type { Company } from "@paperclipai/shared";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/setup.generated.js", () => ({
  default: { companyId: "", projectId: "", timezone: "UTC", warnForMissingCompanySetting: false, routines: [] },
}));

const dir = mkdtempSync(join(tmpdir(), "claude-usage-worker-"));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.resetModules();
});

async function startWorker(configGet: (companyId?: string) => Promise<Record<string, unknown>>) {
  vi.stubEnv("CLAUDE_USAGE_FILE", join(dir, "usage.json"));
  vi.stubEnv("CLAUDE_CONFIG_DIR", join(dir, "no-login"));
  const ticks: Array<() => Promise<unknown>> = [];
  vi.spyOn(globalThis, "setInterval").mockImplementation(((fn: () => Promise<unknown>) => {
    ticks.push(fn);
    return { unref() {} };
  }) as unknown as typeof setInterval);
  const manifest = (await import("../src/manifest.js")).default;
  const plugin = (await import("../src/worker.js")).default;
  const harness = createTestHarness({ manifest });
  harness.seed({ companies: ["c-open", "c-shut", "c-flaky"].map((id) => ({ id }) as Company) });
  const get = vi.spyOn(harness.ctx.config, "get").mockImplementation(configGet);
  await plugin.definition.setup(harness.ctx);
  return { get, harness, plugin, scheduledTick: () => ticks[0]() };
}

const rpcError = (code: number) => Object.assign(new Error("refused"), { code });
const callsFor = (get: { mock: { calls: unknown[][] } }, companyId: string) => get.mock.calls.filter(([id]) => id === companyId).length;

describe("scheduled check", () => {
  it("stops reading the settings of a company the host refuses for lack of company context, and retries other failures", async () => {
    const { get, scheduledTick } = await startWorker(async (companyId) => {
      if (companyId === "c-shut") throw rpcError(PLUGIN_RPC_ERROR_CODES.INVOCATION_SCOPE_DENIED);
      if (companyId === "c-flaky") throw rpcError(PLUGIN_RPC_ERROR_CODES.TIMEOUT);
      return {};
    });
    await scheduledTick();
    await scheduledTick();
    expect(callsFor(get, "c-open")).toBe(3);
    expect(callsFor(get, "c-flaky")).toBe(3);
    expect(callsFor(get, "c-shut")).toBe(1);
  });

  it("reads a skipped company again once its settings are saved", async () => {
    let shutSaved = false;
    const { get, plugin, scheduledTick } = await startWorker(async (companyId) => {
      if (companyId === "c-shut" && !shutSaved) throw rpcError(PLUGIN_RPC_ERROR_CODES.INVOCATION_SCOPE_DENIED);
      return {};
    });
    await scheduledTick();
    expect(callsFor(get, "c-shut")).toBe(1);
    shutSaved = true;
    await plugin.definition.onConfigChanged?.({}, { companyId: "c-shut" });
    await scheduledTick();
    expect(callsFor(get, "c-shut")).toBe(2);
  });
});

describe("limit change from the panel", () => {
  it("gates only the page's company, without skipping the others in the scheduled check", async () => {
    // Like the host: an action run from c-open's page may read only c-open.
    let actionCompany: string | null = null;
    const { get, harness, scheduledTick } = await startWorker(async (companyId) => {
      if (actionCompany && companyId !== actionCompany) throw rpcError(PLUGIN_RPC_ERROR_CODES.INVOCATION_SCOPE_DENIED);
      return {};
    });
    await scheduledTick();
    get.mockClear();
    actionCompany = "c-open";
    await harness.performAction("setPauseAtPercent", { companyId: "c-open", percent: 80 });
    actionCompany = null;
    expect(get.mock.calls.every(([id]) => id === "c-open")).toBe(true);
    get.mockClear();
    await scheduledTick();
    expect(["c-open", "c-shut", "c-flaky"].map((id) => callsFor(get, id))).toEqual([1, 1, 1]);
  });
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));
