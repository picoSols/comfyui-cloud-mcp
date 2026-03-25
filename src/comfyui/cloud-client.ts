/**
 * Comfy Cloud client — implements the same interface as client.ts functions
 * but uses raw fetch against the Comfy Cloud API (https://cloud.comfy.org).
 *
 * All requests are authenticated via X-API-Key header.
 */

import { getCloudUrl, getApiKey } from "../config.js";
import { logger } from "../utils/logger.js";
import { ConnectionError, ComfyUIError } from "../utils/errors.js";
import type { SystemStats, QueueStatus, ObjectInfo } from "./types.js";
import type { HistoryEntry } from "./client.js";

// ── Helpers ──────────────────────────────────────────────────────────────

function cloudUrl(path: string): string {
  const base = getCloudUrl().replace(/\/+$/, "");
  const p = path.startsWith("/") ? path : `/${path}`;
  return `${base}${p}`;
}

function authHeaders(): Record<string, string> {
  return {
    "X-API-Key": getApiKey(),
    "Content-Type": "application/json",
  };
}

async function cloudFetch(
  path: string,
  init?: RequestInit,
): Promise<Response> {
  const url = cloudUrl(path);
  const headers = { ...authHeaders(), ...(init?.headers as Record<string, string> ?? {}) };
  try {
    const res = await fetch(url, { ...init, headers });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new ComfyUIError(
        `Cloud API error: ${res.status} ${res.statusText} — ${body}`,
        "CLOUD_API_ERROR",
        { url, status: res.status, body },
      );
    }
    return res;
  } catch (err) {
    if (err instanceof ComfyUIError) throw err;
    throw new ConnectionError(
      `Failed to reach Comfy Cloud at ${url}: ${err instanceof Error ? err.message : err}`,
    );
  }
}

// ── Cloud-specific types ────────────────────────────────────────────────

export interface CloudJobStatus {
  status: "pending" | "in_progress" | "completed" | "failed";
  prompt_id?: string;
  error?: string;
}

// ── Exported functions (mirror client.ts interface) ─────────────────────

/**
 * Submit a workflow to Comfy Cloud for execution.
 */
export async function enqueuePrompt(
  workflow: Record<string, unknown>,
): Promise<{ prompt_id: string; queue_remaining?: number }> {
  logger.info("Cloud: submitting workflow to Comfy Cloud");
  const res = await cloudFetch("/api/prompt", {
    method: "POST",
    body: JSON.stringify({ prompt: workflow }),
  });
  const data = (await res.json()) as { prompt_id: string; number?: number };
  logger.info("Cloud: workflow submitted", { prompt_id: data.prompt_id });
  return {
    prompt_id: data.prompt_id,
    queue_remaining: data.number,
  };
}

/**
 * Get execution history for a prompt from Comfy Cloud.
 */
export async function getHistory(
  promptId?: string,
): Promise<Record<string, HistoryEntry>> {
  if (!promptId) {
    // Cloud doesn't have a global history endpoint — return empty
    logger.warn("Cloud: get_history without prompt_id not supported, returning empty");
    return {};
  }
  const res = await cloudFetch(`/api/history_v2/${promptId}`);
  const data = await res.json();

  // Comfy Cloud may return the data in a different shape than local ComfyUI.
  // Normalize to the expected { [promptId]: HistoryEntry } format.
  if (data && typeof data === "object") {
    // If already keyed by prompt_id
    if ((data as Record<string, unknown>)[promptId]) {
      return data as Record<string, HistoryEntry>;
    }
    // If the response IS the history entry itself (not wrapped)
    return { [promptId]: data as HistoryEntry };
  }

  return {};
}

/**
 * Get system stats. Cloud may or may not support this.
 * Returns mock data if the endpoint is unavailable.
 */
export async function getSystemStats(): Promise<SystemStats> {
  try {
    const res = await cloudFetch("/system_stats");
    return (await res.json()) as unknown as SystemStats;
  } catch {
    logger.info("Cloud: /system_stats not available, returning cloud placeholder");
    return {
      system: {
        os: "cloud",
        python_version: "cloud",
        embedded_python: false,
        comfyui_version: "cloud",
      },
      devices: [
        {
          name: "Comfy Cloud GPU",
          type: "cloud",
          index: 0,
          vram_total: 0,
          vram_free: 0,
          torch_vram_total: 0,
          torch_vram_free: 0,
        },
      ],
    };
  }
}

/**
 * Get queue status. In cloud mode, we derive this from job status polling
 * or return an empty queue since the cloud manages its own queue.
 */
export async function getQueue(): Promise<QueueStatus> {
  // Cloud doesn't expose a traditional queue endpoint.
  // Return empty — individual job status is available via getJobStatus.
  return {
    queue_running: [],
    queue_pending: [],
  };
}

/**
 * Interrupt/cancel a job. Cloud may support cancellation via a different endpoint.
 */
export async function interrupt(promptId?: string): Promise<void> {
  if (!promptId) {
    throw new ComfyUIError(
      "Cancel requires a prompt_id in Comfy Cloud mode (no concept of 'current job').",
      "CLOUD_UNSUPPORTED",
    );
  }
  // Try to cancel via Cloud API — endpoint may vary
  try {
    await cloudFetch(`/api/job/${promptId}/cancel`, { method: "POST" });
    logger.info("Cloud: job cancelled", { prompt_id: promptId });
  } catch (err) {
    logger.warn("Cloud: cancel may not be supported", {
      prompt_id: promptId,
      error: err instanceof Error ? err.message : err,
    });
    throw new ComfyUIError(
      `Failed to cancel cloud job ${promptId}. Cloud cancellation may not be supported.`,
      "CLOUD_CANCEL_ERROR",
    );
  }
}

/**
 * Delete a specific queued item. Not supported in cloud mode.
 */
export async function deleteQueueItem(_id: string): Promise<void> {
  throw new ComfyUIError(
    "Deleting individual queue items is not supported in Comfy Cloud mode. Use cancel_job with a prompt_id instead.",
    "CLOUD_UNSUPPORTED",
  );
}

/**
 * Clear all queued items. Not supported in cloud mode.
 */
export async function clearQueue(): Promise<void> {
  throw new ComfyUIError(
    "Clearing the queue is not supported in Comfy Cloud mode.",
    "CLOUD_UNSUPPORTED",
  );
}

/**
 * Get job status from Comfy Cloud (cloud-specific endpoint).
 */
export async function getJobStatus(promptId: string): Promise<CloudJobStatus> {
  const res = await cloudFetch(`/api/job/${promptId}/status`);
  return (await res.json()) as CloudJobStatus;
}

/**
 * Get the URL for an output image from Comfy Cloud.
 * The cloud /api/view endpoint returns a 302 redirect to a signed URL.
 */
export async function getOutputImageUrl(filename: string): Promise<string> {
  const url = cloudUrl(`/api/view?filename=${encodeURIComponent(filename)}&type=output`);
  const res = await fetch(url, {
    headers: { "X-API-Key": getApiKey() },
    redirect: "manual", // Don't follow redirect — we want the signed URL
  });

  // 302 redirect — the Location header has the signed URL
  if (res.status === 302 || res.status === 301) {
    const location = res.headers.get("location");
    if (location) return location;
  }

  // If no redirect, the response body might contain the image directly
  // or return the URL in JSON
  if (res.ok) {
    const contentType = res.headers.get("content-type") ?? "";
    if (contentType.includes("application/json")) {
      const data = (await res.json()) as { url?: string };
      if (data.url) return data.url;
    }
    // The URL itself works as a direct download
    return url;
  }

  throw new ComfyUIError(
    `Failed to get output image URL for ${filename}: ${res.status}`,
    "CLOUD_API_ERROR",
  );
}

/**
 * Verify the API key is valid by calling the /api/user endpoint.
 */
export async function verifyApiKey(): Promise<boolean> {
  try {
    await cloudFetch("/api/user");
    return true;
  } catch {
    return false;
  }
}

/**
 * Get object info (node definitions). Cloud may support this if running ComfyUI behind the API.
 */
export async function getObjectInfo(): Promise<ObjectInfo> {
  throw new ComfyUIError(
    "get_node_info (object_info) is not available in Comfy Cloud mode. Node definitions depend on the cloud worker's installed nodes.",
    "CLOUD_UNSUPPORTED",
  );
}

/**
 * Get samplers list. Not available in cloud mode without object_info.
 */
export async function getSamplers(): Promise<string[]> {
  // Return common sampler names as a convenience
  return [
    "euler", "euler_ancestral", "heun", "heunpp2", "dpm_2", "dpm_2_ancestral",
    "lms", "dpm_fast", "dpm_adaptive", "dpmpp_2s_ancestral", "dpmpp_sde",
    "dpmpp_sde_gpu", "dpmpp_2m", "dpmpp_2m_sde", "dpmpp_2m_sde_gpu",
    "dpmpp_3m_sde", "dpmpp_3m_sde_gpu", "ddpm", "lcm", "ddim", "uni_pc",
    "uni_pc_bh2",
  ];
}

/**
 * Get schedulers list. Not available in cloud mode without object_info.
 */
export async function getSchedulers(): Promise<string[]> {
  return [
    "normal", "karras", "exponential", "sgm_uniform", "simple", "ddim_uniform",
    "beta",
  ];
}

/**
 * Get checkpoints list. Not available in cloud mode.
 */
export async function getCheckpoints(): Promise<string[]> {
  throw new ComfyUIError(
    "Listing local checkpoints is not supported in Comfy Cloud mode. Cloud workers have their own model libraries.",
    "CLOUD_UNSUPPORTED",
  );
}

/**
 * Get LoRAs list. Not available in cloud mode.
 */
export async function getLoRAs(): Promise<string[]> {
  throw new ComfyUIError(
    "Listing local LoRAs is not supported in Comfy Cloud mode.",
    "CLOUD_UNSUPPORTED",
  );
}

/**
 * Get VAEs list. Not available in cloud mode.
 */
export async function getVAEs(): Promise<string[]> {
  throw new ComfyUIError(
    "Listing local VAEs is not supported in Comfy Cloud mode.",
    "CLOUD_UNSUPPORTED",
  );
}

/**
 * Get upscale models list. Not available in cloud mode.
 */
export async function getUpscaleModels(): Promise<string[]> {
  throw new ComfyUIError(
    "Listing local upscale models is not supported in Comfy Cloud mode.",
    "CLOUD_UNSUPPORTED",
  );
}

/**
 * Get logs. Not available in cloud mode.
 */
export async function getLogs(): Promise<string[]> {
  throw new ComfyUIError(
    "Server logs are not available in Comfy Cloud mode.",
    "CLOUD_UNSUPPORTED",
  );
}

/**
 * Get ComfyUI path. Not applicable in cloud mode.
 */
export function getComfyUIPath(): string | undefined {
  return undefined;
}
