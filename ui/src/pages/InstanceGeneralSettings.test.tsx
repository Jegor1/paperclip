// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queryKeys } from "@/lib/queryKeys";
import { InstanceGeneralSettings } from "./InstanceGeneralSettings";

const mockAuthApi = vi.hoisted(() => ({ signOut: vi.fn() }));
const mockHealthApi = vi.hoisted(() => ({ get: vi.fn() }));
const mockInstanceSettingsApi = vi.hoisted(() => ({
  getGeneral: vi.fn(),
  updateGeneral: vi.fn(),
}));

vi.mock("@/api/auth", () => ({ authApi: mockAuthApi }));
vi.mock("@/api/health", () => ({ healthApi: mockHealthApi }));
vi.mock("@/api/instanceSettings", () => ({ instanceSettingsApi: mockInstanceSettingsApi }));
vi.mock("../context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }),
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const SELF_HOSTED_HEALTH = {
  status: "ok" as const,
  deploymentMode: "authenticated" as const,
  deploymentExposure: "private" as const,
  authReady: true,
  bootstrapStatus: "ready" as const,
  bootstrapInviteActive: false,
};

describe("InstanceGeneralSettings global running runs limit", () => {
  let container: HTMLDivElement;
  let root: Root | null;
  let queryClient: QueryClient;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = null;
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    mockInstanceSettingsApi.getGeneral.mockResolvedValue({
      censorUsernameInLogs: false,
      feedbackDataSharingPreference: "not_allowed",
      backupRetention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
    });
  });

  afterEach(() => {
    flushSync(() => root?.unmount());
    queryClient.clear();
    container.remove();
    vi.clearAllMocks();
  });

  async function renderPage(health: Record<string, unknown>) {
    mockHealthApi.get.mockResolvedValue(health);
    queryClient.setQueryData(queryKeys.health, health);
    root = createRoot(container);
    flushSync(() => {
      root?.render(
        <QueryClientProvider client={queryClient}>
          <InstanceGeneralSettings />
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => expect(container.textContent).toContain("Backup retention"));
  }

  it("shows the global running runs limit and saves a new value within 1..64", async () => {
    await renderPage(SELF_HOSTED_HEALTH);
    const input = container.querySelector<HTMLInputElement>('[aria-label="Global running runs limit"]');
    expect(input?.value).toBe("12");
    const save = Array.from(container.querySelectorAll("button"))
      .find((button) => button.textContent?.trim() === "Save");
    expect(save?.disabled).toBe(true);

    const setValue = (value: string) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      flushSync(() => {
        setter.call(input, value);
        input!.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };

    setValue("65");
    expect(save?.disabled).toBe(true);
    setValue("0");
    expect(save?.disabled).toBe(true);
    setValue("20");
    expect(save?.disabled).toBe(false);
    flushSync(() => save?.click());

    await vi.waitFor(() => expect(mockInstanceSettingsApi.updateGeneral).toHaveBeenCalledOnce());
    expect(mockInstanceSettingsApi.updateGeneral.mock.calls[0]?.[0]).toEqual({ maxGlobalRunningRuns: 20 });
  });
});
