import { supervisorOrAdmin } from "../utils/auth";
import { createSuccessResponse, createErrorResponse } from "../utils/jwt";
import { resolveCampus } from "../utils/campus";

export async function onRequestPost(context) {
  const { request, env } = context;
  
  try {
    const authResult = await supervisorOrAdmin(request, env);
    
    if (!authResult.authenticated) {
      return authResult.error;
    }
    
    const supervisorId = authResult.user.userId;

    // Optional campus_id; the QR binds to that campus's open session today.
    let requestedCampusId = null;
    try {
      const rawBody = await request.text();
      if (rawBody) {
        requestedCampusId = JSON.parse(rawBody)?.campus_id ?? null;
      }
    } catch {
      requestedCampusId = null;
    }
    const campus = await resolveCampus(env, requestedCampusId);
    if (!campus) {
      return createErrorResponse("Campus not found", 404);
    }
    const shanghaiNow = new Date(Date.now() + 8 * 60 * 60 * 1000);
    const todayDate = shanghaiNow.toISOString().split('T')[0];
    const openSession = await env.DB.prepare(`
      SELECT id FROM court_sessions WHERE date = ? AND campus_id = ? AND is_open = true
    `).bind(todayDate, campus.id).first();

    const settings = await env.DB.prepare(`
      SELECT value FROM settings WHERE key = 'team_invite_expiry_minutes'
    `).first();
    
    const expiryMinutes = parseInt(settings?.value || "2", 10);
    
    const token = generateRandomToken(32);
    const expiresAt = new Date(Date.now() + expiryMinutes * 60 * 1000).toISOString();
    
    await env.DB.prepare(`
      DELETE FROM qr_tokens WHERE expires_at < datetime('now')
    `).run();
    
    await env.DB.prepare(`
      INSERT INTO qr_tokens (token, supervisor_id, session_id, expires_at)
      VALUES (?, ?, ?, ?)
    `).bind(token, supervisorId, openSession?.id ?? null, expiresAt).run();
    
    return createSuccessResponse({
      success: true,
      token: token,
      expires_at: expiresAt,
      expires_in_seconds: expiryMinutes * 60,
      scan_url: token, // Just send the plain token, not a URL
    }, 201);
  } catch (error) {
    console.error("Error generating QR token:", error);
    return createErrorResponse("Failed to generate QR token", 500);
  }
}

function generateRandomToken(length) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let result = '';
  const randomValues = new Uint32Array(length);
  crypto.getRandomValues(randomValues);
  for (let i = 0; i < length; i++) {
    result += chars[randomValues[i] % chars.length];
  }
  return result;
}