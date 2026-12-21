import { authenticateRequest } from '../utils/auth.js';
import { createSuccessResponse, createErrorResponse } from '../utils/jwt.js';
import { applyRateLimit } from '../utils/rateLimit.js';

export async function onRequestGet(context) {
  const { request, env } = context;

  try {
    const rateLimitResult = await applyRateLimit(request, env, { key: 'campuses', max: 20, windowSeconds: 60 });
    if (rateLimitResult.error) {
      return rateLimitResult.error;
    }

    const authResult = await authenticateRequest(request, env);
    if (!authResult.authenticated) {
      return authResult.error;
    }

    const campuses = await env.DB.prepare(
      `SELECT id, name FROM campuses ORDER BY id ASC`
    ).all();

    return createSuccessResponse({
      campuses: campuses.results
    });
  } catch (error) {
    console.error('Error fetching campuses:', error);
    return createErrorResponse('Failed to fetch campuses', 500);
  }
}
