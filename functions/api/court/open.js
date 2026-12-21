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

    // Optional campus_id in JSON body; defaults to Pukou Main Campus.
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

    // Get today's date in Shanghai time (UTC+8)
    const now = new Date();
    const shanghaiNow = new Date(now.getTime() + 8 * 60 * 60 * 1000);
    const todayDate = shanghaiNow.toISOString().split('T')[0]; // YYYY-MM-DD

    // Check if there's already an open session for this campus today
    const existingSession = await env.DB.prepare(`
      SELECT * FROM court_sessions WHERE date = ? AND campus_id = ?
    `).bind(todayDate, campus.id).first();

    if (existingSession) {
      if (existingSession.is_open) {
        return createSuccessResponse({
          success: true,
          message: "Court is already open for today!",
          is_open: true,
          campus_id: campus.id,
          campus_name: campus.name,
        });
      } else {
        // Session exists but was closed - re-open it
        await env.DB.prepare(`
          UPDATE court_sessions
          SET is_open = true,
              opened_by_supervisor_id = ?,
              opened_at = CURRENT_TIMESTAMP,
              closed_at = NULL,
              closed_by_supervisor_id = NULL
          WHERE date = ? AND campus_id = ?
        `).bind(supervisorId, todayDate, campus.id).run();
      }
    } else {
      // Create new session
      await env.DB.prepare(`
        INSERT INTO court_sessions (date, campus_id, is_open, opened_by_supervisor_id, opened_at)
        VALUES (?, ?, true, ?, CURRENT_TIMESTAMP)
      `).bind(todayDate, campus.id, supervisorId).run();
    }

    return createSuccessResponse({
      success: true,
      message: "Court is now open!",
      is_open: true,
      date: todayDate,
      campus_id: campus.id,
      campus_name: campus.name,
    });
  } catch (error) {
    console.error("Error opening court:", error);
    return createErrorResponse("Failed to open court", 500);
  }
}
