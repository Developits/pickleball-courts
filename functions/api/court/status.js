import { authenticateRequest } from "../utils/auth";
import { createSuccessResponse, createErrorResponse } from "../utils/jwt";
import {
  getCurrentCourtSession,
  getQueueLockState,
} from "../utils/courtSession";

export async function onRequestGet(context) {
  const { request, env } = context;

  try {
    const authResult = await authenticateRequest(request, env);

    if (!authResult.authenticated) {
      return authResult.error;
    }

    const campusParam = new URL(request.url).searchParams.get("campus_id");
    const courtSession = await getCurrentCourtSession(env, new Date(), campusParam ? Number(campusParam) : null);
    const queueLock = await getQueueLockState(env, courtSession.time);

    let campusName = null;
    if (courtSession.session?.campus_id) {
      const campus = await env.DB.prepare(`SELECT name FROM campuses WHERE id = ?`)
        .bind(courtSession.session.campus_id)
        .first();
      campusName = campus?.name ?? null;
    }

    return createSuccessResponse({
      is_open: courtSession.isOpen,
      date: courtSession.date,
      campus_id: courtSession.session?.campus_id ?? null,
      campus_name: campusName,
      current_shanghai_time: courtSession.time,
      is_queue_locked: queueLock.isQueueLocked
    });
  } catch (error) {
    console.error("Error getting court status:", error);
    return createErrorResponse("Failed to get court status", 500);
  }
}
