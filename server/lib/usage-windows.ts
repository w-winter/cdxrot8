import type { RateLimitRecord } from "./types.js";

export const PRIMARY_WINDOW_SECONDS = 5 * 60 * 60;
export const WEEKLY_WINDOW_SECONDS = 7 * 24 * 60 * 60;

export function usageWindows(rateLimit: RateLimitRecord | null | undefined) {
  const windows = [rateLimit?.primaryWindow, rateLimit?.secondaryWindow];
  return {
    primary: windows.find((window) => window?.limitWindowSeconds === PRIMARY_WINDOW_SECONDS) ?? null,
    weekly: windows.find((window) => window?.limitWindowSeconds === WEEKLY_WINDOW_SECONDS) ?? null,
  };
}
