// Multi-campus helpers (BR-16, migrate_010).
// Default campus is Pukou Main Campus so existing single-campus clients
// keep working when they send no campus_id.
export const DEFAULT_CAMPUS_NAME = "Pukou Main Campus";

export async function resolveCampus(env, campusId) {
  if (campusId !== undefined && campusId !== null && campusId !== "") {
    const id = Number(campusId);
    if (!Number.isSafeInteger(id) || id < 1) {
      return null;
    }
    return env.DB.prepare(`SELECT id, name FROM campuses WHERE id = ?`)
      .bind(id)
      .first();
  }

  const fallback = await env.DB.prepare(
    `SELECT id, name FROM campuses WHERE name = ?`,
  )
    .bind(DEFAULT_CAMPUS_NAME)
    .first();
  if (fallback) {
    return fallback;
  }
  return env.DB.prepare(`SELECT id, name FROM campuses ORDER BY id ASC`)
    .bind()
    .first();
}
