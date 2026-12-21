import { authenticateRequest } from "../utils/auth.js";
import { createSuccessResponse, createErrorResponse } from "../utils/jwt.js";

function validSubscription(body) {
  const endpoint = body?.endpoint;
  const p256dh = body?.keys?.p256dh;
  const auth = body?.keys?.auth;
  if (typeof endpoint !== "string" || endpoint.length > 2048) return null;
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.hostname !== "localhost") return null;
  if (typeof p256dh !== "string" || p256dh.length > 128) return null;
  if (typeof auth !== "string" || auth.length > 64) return null;
  const userAgent = typeof body.user_agent === "string" && body.user_agent.length <= 512
    ? body.user_agent
    : null;
  return { endpoint, p256dh, auth, userAgent };
}

export async function onRequestPost(context) {
  const { request, env } = context;
  try {
    const authResult = await authenticateRequest(request, env);
    if (!authResult.authenticated) return authResult.error;

    let body;
    try {
      body = await request.json();
    } catch {
      return createErrorResponse("Invalid JSON body", 400);
    }
    const subscription = validSubscription(body);
    if (!subscription) {
      return createErrorResponse("Invalid push subscription", 400);
    }

    await env.DB.prepare(`
      INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, user_agent, created_at, last_seen_at)
      VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
      ON CONFLICT(endpoint) DO UPDATE SET
        user_id = excluded.user_id,
        p256dh = excluded.p256dh,
        auth = excluded.auth,
        user_agent = excluded.user_agent,
        last_seen_at = CURRENT_TIMESTAMP
    `).bind(
      authResult.user.userId,
      subscription.endpoint,
      subscription.p256dh,
      subscription.auth,
      subscription.userAgent,
    ).run();

    return createSuccessResponse({ success: true }, 201);
  } catch (error) {
    console.error("Error saving push subscription:", error);
    return createErrorResponse("Failed to save push subscription", 500);
  }
}

export async function onRequestDelete(context) {
  const { request, env } = context;
  try {
    const authResult = await authenticateRequest(request, env);
    if (!authResult.authenticated) return authResult.error;

    let body;
    try {
      body = await request.json();
    } catch {
      return createErrorResponse("Invalid JSON body", 400);
    }
    if (typeof body?.endpoint !== "string" || !body.endpoint) {
      return createErrorResponse("endpoint is required", 400);
    }

    await env.DB.prepare("DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?")
      .bind(authResult.user.userId, body.endpoint)
      .run();

    return createSuccessResponse({ success: true });
  } catch (error) {
    console.error("Error deleting push subscription:", error);
    return createErrorResponse("Failed to delete push subscription", 500);
  }
}
