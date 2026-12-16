import type { AppContext } from "../core/context.js";
import {
  applyCloudflareSelfUpdate,
  getUpdateStatus,
  saveSelfUpdateConfig,
  summarizeSelfUpdateConfig,
  type SelfUpdateConfigPatch,
} from "./engine.js";

export async function handleGetUpdatesApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const forceCheck = c.req.query("refresh") === "1" || c.req.query("refresh") === "true";
  const status = await getUpdateStatus(runtime, { forceCheck, readCacheOnly: !forceCheck });
  return c.json(status);
}

export async function handlePutUpdatesApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const body = (await c.req.json().catch(() => ({}))) as SelfUpdateConfigPatch;
  const saved = await saveSelfUpdateConfig(runtime, body);
  return c.json({
    ok: true,
    selfUpdate: summarizeSelfUpdateConfig(runtime, saved),
  });
}

export async function handleCheckUpdatesApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const status = await getUpdateStatus(runtime, { forceCheck: true });
  return c.json(status);
}

export async function handleApplyUpdateApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const body = (await c.req.json().catch(() => ({}))) as { force?: boolean };
  try {
    const result = await applyCloudflareSelfUpdate(runtime, { force: body.force === true });
    return c.json({ ok: true, ...result });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return c.json({ error: "update_failed", message }, 400);
  }
}
