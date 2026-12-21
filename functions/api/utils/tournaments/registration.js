import { createSuccessResponse, createErrorResponse } from "../jwt.js";
import { currentActor, assertAuthority, authoritySQL, eligibleSQL } from "./policy.js";
import { TournamentError, requireValue, uuid, userId, revision, readBody, allowFields, page, text } from "./validation.js";
import { command, auditInsert, commandGuard, runCommand } from "./audit.js";
import { eventGuard } from "./repository.js";

// Tournament registration -> result (BR-18..BR-22, DATABASE.md §7.2).
// Drafts stay staff-only; once registration opens, eligible members may
// read the event/categories, create entries and respond to invitations.

const SLOT_SECONDS = 1800;
const MAX_DRAW_ENTRIES = 64;

function paginated(rows, key, limit, offset) {
  return { [key]: rows.slice(0, limit), has_more: rows.length > limit, next_offset: rows.length > limit ? offset + limit : null };
}
async function selectPage(db, request, sql, args, key) {
  const { limit, offset } = page(request);
  const rows = await db.prepare(`${sql} LIMIT ? OFFSET ?`).bind(...args, limit + 1, offset).all();
  return paginated(rows.results, key, limit, offset);
}
async function hasAuthority(db, actor, eventId, action) {
  const guard = authoritySQL(actor.id, eventId, action);
  return Boolean(await db.prepare(`SELECT 1 AS allowed WHERE ${guard.sql}`).bind(...guard.args).first());
}
async function loadEvent(db, id) {
  return db.prepare("SELECT * FROM tournaments WHERE id=?").bind(id).first();
}
async function isStaffReader(db, actor, id) {
  return hasAuthority(db, actor, id, "read");
}
async function requireVisibleEvent(db, actor, id) {
  const event = await loadEvent(db, id);
  requireValue(event, "Tournament not found", 404);
  if (await isStaffReader(db, actor, id)) return { event, isStaff: true };
  requireValue(["open", "closed"].includes(event.registration_status), "Tournament not found", 404);
  return { event, isStaff: false };
}
async function isOperator(db, actor, id) {
  if (await hasAuthority(db, actor, id, "edit")) return true;
  return actor.role === "admin" || actor.role === "supervisor"
    ? await hasAuthority(db, actor, id, "read")
    : false;
}
function notify(db, userIdValue, type, title, message) {
  return db.prepare("INSERT INTO notifications (user_id, type, title, message) VALUES (?,?,?,?)")
    .bind(userIdValue, type, title, message);
}
async function entryMembers(db, entryIds) {
  if (!entryIds.length) return {};
  const rows = await db.prepare(`
    SELECT em.entry_id, em.user_id, u.name, em.member_role, em.status, em.responded_at
    FROM tournament_entry_members em JOIN users u ON u.id = em.user_id
    WHERE em.entry_id IN (${entryIds.map(() => "?").join(",")})
    ORDER BY em.member_role DESC, em.created_at, em.user_id
  `).bind(...entryIds).all();
  const grouped = {};
  for (const row of rows.results) (grouped[row.entry_id] ??= []).push(row);
  return grouped;
}
function withMembers(entries, grouped) {
  return entries.map((entry) => ({
    ...entry,
    members: (grouped[entry.id] ?? []).map((m) => ({
      user_id: m.user_id, name: m.name, member_role: m.member_role, status: m.status, responded_at: m.responded_at,
    })),
  }));
}

export async function handleRegistration(context, resource) {
  const { request, env } = context, db = env.DB, method = request.method;
  const params = context.params || {};
  try {
    const identity = await currentActor(request, env);
    if (identity.response) return identity.response;
    const actor = identity.user;
    const id = uuid(params.tournamentId, "tournament ID");

    if (resource === "eligibleMembers") {
      requireValue(method === "GET", "Method not allowed", 405);
      await requireVisibleEvent(db, actor, id);
      const result = await selectPage(db, request,
        `SELECT u.id, u.name, u.student_id, u.role FROM users u
         WHERE ${eligibleSQL("u")} AND u.id <> ? ORDER BY u.name COLLATE NOCASE, u.id`, [actor.id], "users");
      return createSuccessResponse(result);
    }

    if (resource === "entries" && method === "GET") {
      const { isStaff } = await requireVisibleEvent(db, actor, id);
      const args = [id];
      let visibility = "";
      if (!isStaff) {
        visibility = `AND (e.status = 'confirmed' OR EXISTS (
          SELECT 1 FROM tournament_entry_members em WHERE em.entry_id = e.id AND em.user_id = ?))`;
        args.push(actor.id);
      }
      const result = await selectPage(db, request,
        `SELECT e.* FROM tournament_entries e WHERE e.tournament_id = ? ${visibility}
         ORDER BY e.created_at, e.id`, args, "entries");
      result.entries = withMembers(result.entries, await entryMembers(db, result.entries.map((e) => e.id)));
      return createSuccessResponse(result);
    }

    if (resource === "entries" && method === "POST") {
      const { event } = await requireVisibleEvent(db, actor, id);
      const body = await readBody(request);
      allowFields(body, ["category_id", "partner_user_id"]);
      const categoryId = uuid(body.category_id, "category ID");
      const partnerId = userId(body.partner_user_id);
      requireValue(partnerId !== actor.id, "Choose a different partner");
      requireValue(event.registration_status === "open", "Registration is not open", 409);
      const category = await db.prepare(
        "SELECT * FROM tournament_categories WHERE id=? AND tournament_id=?",
      ).bind(categoryId, id).first();
      requireValue(category, "Category not found", 404);
      requireValue(category.is_active === 1, "Category is not active", 409);
      requireValue(category.team_size >= 2, "Category needs at least two players", 409);
      const partner = await db.prepare(
        `SELECT id FROM users u WHERE u.id=? AND ${eligibleSQL("u")}`,
      ).bind(partnerId).first();
      requireValue(partner, "Partner is not an eligible member", 400);
      const alreadyIn = await db.prepare(`
        SELECT 1 FROM tournament_entry_members em
        JOIN tournament_entries e ON e.id = em.entry_id
        WHERE em.user_id = ? AND em.status = 'accepted' AND e.tournament_id = ?
          AND e.category_id = ? AND e.status IN ('pending', 'confirmed')
      `).bind(actor.id, id, categoryId).first();
      requireValue(!alreadyIn, "You already have an entry in this category", 409);
      const op = await command(request, actor, "entry.create", id, body);
      op.targetId = crypto.randomUUID();
      const guard = "EXISTS(SELECT 1 FROM tournaments t WHERE t.id=? AND t.registration_status='open')";
      const audit = auditInsert(db, op, id, "entry", event.revision, null,
        { entry_id: op.targetId, category_id: categoryId, partner_user_id: partnerId, status: "pending" },
        guard, [id]);
      const insertEntry = db.prepare(`
        INSERT INTO tournament_entries (id, tournament_id, category_id, status, seed, created_by_user_id, created_at, updated_at, revision)
        SELECT ?, ?, ?, 'pending', NULL, ?, ?, ?, 1 WHERE ${commandGuard}
      `).bind(op.targetId, id, categoryId, actor.id, op.now, op.now, op.id);
      const member = (uid, role, status, respondedAt) => db.prepare(`
        INSERT INTO tournament_entry_members (entry_id, user_id, member_role, status, invited_by_user_id, responded_at, created_at)
        SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${commandGuard}
      `).bind(op.targetId, uid, role, status, actor.id, respondedAt, op.now, op.id);
      const result = await runCommand(db, op, [
        audit, insertEntry,
        member(actor.id, "captain", "accepted", op.now),
        member(partnerId, "partner", "invited", null),
        notify(db, partnerId, "tournament_invite", "Tournament partner invitation",
          `User #${actor.id} invited you to join a tournament entry. Open the tournament to accept or reject.`),
      ]);
      return createSuccessResponse({ ...result, entry_id: op.targetId, status: "pending" }, result.replayed ? 200 : 201);
    }

    if (resource === "entryRespond" || resource === "entryWithdraw") {
      requireValue(method === "POST", "Method not allowed", 405);
      const entryId = uuid(params.entryId, "entry ID");
      const { event } = await requireVisibleEvent(db, actor, id);
      const entry = await db.prepare(
        "SELECT * FROM tournament_entries WHERE id=? AND tournament_id=?",
      ).bind(entryId, id).first();
      requireValue(entry, "Entry not found", 404);
      const body = await readBody(request);

      if (resource === "entryWithdraw") {
        allowFields(body, []);
        requireValue(entry.created_by_user_id === actor.id, "Only the captain can withdraw this entry", 403);
        requireValue(["pending", "confirmed"].includes(entry.status), "Entry cannot be withdrawn", 409);
        const inBracket = await db.prepare(
          "SELECT 1 FROM tournament_matches WHERE entry1_id=? OR entry2_id=?",
        ).bind(entryId, entryId).first();
        requireValue(!inBracket, "Entry is already in the draw", 409);
        const op = await command(request, actor, "entry.withdraw", entryId, body);
        const guard = "EXISTS(SELECT 1 FROM tournament_entries e WHERE e.id=? AND e.created_by_user_id=? AND e.status IN ('pending','confirmed'))";
        const audit = auditInsert(db, op, id, "entry", event.revision, { status: entry.status },
          { entry_id: entryId, status: "withdrawn" }, guard, [entryId, actor.id]);
        const update = db.prepare(`
          UPDATE tournament_entries SET status='withdrawn', updated_at=?, revision=revision+1
          WHERE id=? AND ${commandGuard}
        `).bind(op.now, entryId, op.id);
        const result = await runCommand(db, op, [audit, update]);
        return createSuccessResponse({ ...result, entry_id: entryId, status: "withdrawn" });
      }

      allowFields(body, ["action"]);
      requireValue(["accept", "reject"].includes(body.action), "Invalid action");
      const accept = body.action === "accept";
      requireValue(event.registration_status === "open", "Registration is not open", 409);
      requireValue(entry.status === "pending", "Entry is not waiting for a partner", 409);
      const member = await db.prepare(
        "SELECT * FROM tournament_entry_members WHERE entry_id=? AND user_id=?",
      ).bind(entryId, actor.id).first();
      requireValue(member?.member_role === "partner" && member?.status === "invited",
        "No pending invitation for this entry", 403);
      const category = await db.prepare(
        "SELECT * FROM tournament_categories WHERE id=?",
      ).bind(entry.category_id).first();
      if (accept) {
        const conflict = await db.prepare(`
          SELECT 1 FROM tournament_entry_members em
          JOIN tournament_entries e2 ON e2.id = em.entry_id
          WHERE em.user_id = ? AND em.status = 'accepted'
            AND e2.tournament_id = ? AND e2.category_id = ? AND e2.status = 'confirmed' AND e2.id <> ?
        `).bind(actor.id, id, entry.category_id, entryId).first();
        requireValue(!conflict, "You already have a confirmed entry in this category", 409);
      }
      const acceptedCount = accept && category.team_size === 2 ? category.team_size : null;
      const op = await command(request, actor, accept ? "entry.accept" : "entry.reject", entryId, body);
      const guardParts = [
        "EXISTS(SELECT 1 FROM tournaments t WHERE t.id=? AND t.registration_status='open')",
        "EXISTS(SELECT 1 FROM tournament_entries e WHERE e.id=? AND e.status='pending')",
        "EXISTS(SELECT 1 FROM tournament_entry_members em WHERE em.entry_id=? AND em.user_id=? AND em.member_role='partner' AND em.status='invited')",
      ];
      const guardArgs = [id, entryId, entryId, actor.id];
      if (accept) {
        guardParts.push(`NOT EXISTS(SELECT 1 FROM tournament_entry_members em2
          JOIN tournament_entries e2 ON e2.id = em2.entry_id
          WHERE em2.user_id = ? AND em2.status = 'accepted' AND e2.tournament_id = ?
            AND e2.category_id = ? AND e2.status = 'confirmed' AND e2.id <> ?)`);
        guardArgs.push(actor.id, id, entry.category_id, entryId);
      }
      const audit = auditInsert(db, op, id, "entry", event.revision, { status: entry.status },
        { entry_id: entryId, action: body.action }, guardParts.join(" AND "), guardArgs);
      const statements = [audit, db.prepare(`
        UPDATE tournament_entry_members SET status=?, responded_at=?
        WHERE entry_id=? AND user_id=? AND ${commandGuard}
      `).bind(accept ? "accepted" : "rejected", op.now, entryId, actor.id, op.id)];
      let newStatus = entry.status;
      if (accept && acceptedCount) {
        newStatus = "confirmed";
        statements.push(db.prepare(`
          UPDATE tournament_entries SET status='confirmed', updated_at=?, revision=revision+1
          WHERE id=? AND ${commandGuard}
        `).bind(op.now, entryId, op.id));
      } else if (!accept) {
        newStatus = "rejected";
        statements.push(db.prepare(`
          UPDATE tournament_entries SET status='rejected', updated_at=?, revision=revision+1
          WHERE id=? AND ${commandGuard}
        `).bind(op.now, entryId, op.id));
      }
      statements.push(notify(db, entry.created_by_user_id, "tournament_entry",
        accept ? "Tournament partner accepted" : "Tournament partner declined",
        `Partner ${accept ? "accepted" : "declined"} your tournament invitation.`));
      const result = await runCommand(db, op, statements);
      return createSuccessResponse({ ...result, entry_id: entryId, status: newStatus });
    }

    if (resource === "registrationControl") {
      requireValue(method === "POST", "Method not allowed", 405);
      const event = await (async () => { await assertAuthority(db, actor, id, "edit"); return loadEvent(db, id); })();
      requireValue(event, "Tournament not found", 404);
      const body = await readBody(request);
      allowFields(body, ["action", "expected_revision"]);
      requireValue(["open", "close"].includes(body.action), "Invalid action");
      const expected = revision(body.expected_revision);
      const opening = body.action === "open";
      const fromStatus = opening ? "draft" : "open";
      const toStatus = opening ? "open" : "closed";
      const op = await command(request, actor, opening ? "registration.open" : "registration.close", id, body);
      const guard = eventGuard(actor, id, expected);
      guard.sql += " AND EXISTS(SELECT 1 FROM tournaments t WHERE t.id=? AND t.registration_status=?)";
      guard.args.push(id, fromStatus);
      const audit = auditInsert(db, op, id, "registration", expected + 1,
        { registration_status: event.registration_status }, { registration_status: toStatus }, guard.sql, guard.args);
      const update = db.prepare(`
        UPDATE tournaments SET registration_status=?, revision=revision+1, updated_at=?
        WHERE id=? AND ${commandGuard}
      `).bind(toStatus, op.now, id, op.id);
      const statements = [audit, update];
      if (!opening) {
        statements.push(db.prepare(`
          UPDATE tournament_entries SET status='expired', updated_at=?, revision=revision+1
          WHERE tournament_id=? AND status='pending' AND ${commandGuard}
        `).bind(op.now, id, op.id));
      }
      const result = await runCommand(db, op, statements);
      return createSuccessResponse({ ...result, registration_status: toStatus });
    }

    if (resource === "matches" && method === "GET") {
      const { event } = await requireVisibleEvent(db, actor, id);
      requireValue(event.draw_generated_at || event.registration_status === "closed",
        "Draw has not been generated yet", 409);
      const result = await selectPage(db, request,
        "SELECT * FROM tournament_matches WHERE tournament_id=? ORDER BY category_id, round, position",
        [id], "matches");
      return createSuccessResponse(result);
    }

    if (resource === "draw") {
      requireValue(method === "POST", "Method not allowed", 405);
      const event = await (async () => { await assertAuthority(db, actor, id, "edit"); return loadEvent(db, id); })();
      requireValue(event, "Tournament not found", 404);
      const body = await readBody(request);
      allowFields(body, ["category_id", "expected_revision"]);
      const categoryId = uuid(body.category_id, "category ID");
      const expected = revision(body.expected_revision);
      const category = await db.prepare(
        "SELECT * FROM tournament_categories WHERE id=? AND tournament_id=?",
      ).bind(categoryId, id).first();
      requireValue(category, "Category not found", 404);
      requireValue(event.registration_status === "closed", "Close registration before generating the draw", 409);
      const existing = await db.prepare(
        "SELECT 1 FROM tournament_matches WHERE category_id=? LIMIT 1",
      ).bind(categoryId).first();
      requireValue(!existing, "Draw already generated for this category", 409);
      const confirmed = (await db.prepare(`
        SELECT e.id, e.created_at, partner.responded_at AS accepted_at
        FROM tournament_entries e
        JOIN tournament_entry_members partner
          ON partner.entry_id = e.id AND partner.member_role = 'partner' AND partner.status = 'accepted'
        WHERE e.tournament_id = ? AND e.category_id = ? AND e.status = 'confirmed'
        ORDER BY partner.responded_at ASC, e.created_at ASC, e.rowid ASC
      `).bind(id, categoryId).all()).results;
      requireValue(confirmed.length >= 2, "At least two confirmed entries are required", 409);
      requireValue(confirmed.length <= MAX_DRAW_ENTRIES, `Draw supports at most ${MAX_DRAW_ENTRIES} entries`, 409);

      const bracketSize = 2 ** Math.ceil(Math.log2(confirmed.length));
      const seedOrder = (size) => {
        if (size === 2) return [1, 2];
        const prev = seedOrder(size / 2);
        const out = [];
        for (const seed of prev) out.push(seed, size + 1 - seed);
        return out;
      };
      const slots = seedOrder(bracketSize).map((seed) => confirmed[seed - 1]?.id ?? null);
      const rounds = Math.log2(bracketSize);
      const matchesByRound = [];
      for (let round = 1; round <= rounds; round += 1) {
        const count = bracketSize / 2 ** round;
        const rowSet = [];
        for (let position = 1; position <= count; position += 1) {
          rowSet.push({
            id: crypto.randomUUID(), round, position,
            entry1: round === 1 ? slots[(position - 1) * 2] : null,
            entry2: round === 1 ? slots[(position - 1) * 2 + 1] : null,
            nextMatch: null, nextSlot: null,
          });
        }
        matchesByRound.push(rowSet);
      }
      for (let round = 1; round < rounds; round += 1) {
        for (const match of matchesByRound[round - 1]) {
          const targetIndex = Math.floor((match.position - 1) / 2);
          const target = matchesByRound[round][targetIndex];
          match.nextMatch = target.id;
          match.nextSlot = (match.position - 1) % 2 + 1;
        }
      }
      const allMatches = matchesByRound.flat();
      const op = await command(request, actor, "draw.generate", categoryId, body);
      const guard = eventGuard(actor, id, expected);
      guard.sql += ` AND EXISTS(SELECT 1 FROM tournaments t WHERE t.id=? AND t.registration_status='closed')
        AND NOT EXISTS(SELECT 1 FROM tournament_matches m WHERE m.category_id=?)`;
      guard.args.push(id, categoryId);
      const audit = auditInsert(db, op, id, "draw", expected + 1, null,
        { category_id: categoryId, entries: confirmed.length, bracket_size: bracketSize }, guard.sql, guard.args);
      const statements = [audit];
      // Insert later rounds first so next_match_id FK targets exist.
      for (const match of [...allMatches].sort((a, b) => b.round - a.round)) {
        const byeWinner = match.round === 1 && (match.entry1 === null) !== (match.entry2 === null)
          ? (match.entry1 ?? match.entry2) : null;
        statements.push(db.prepare(`
          INSERT INTO tournament_matches
            (id, tournament_id, category_id, round, position, entry1_id, entry2_id, next_match_id, next_slot,
             scheduled_court_id, scheduled_start_at, status, score_text, winner_entry_id,
             completed_by_user_id, completed_at, created_at, updated_at, revision)
          SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, 1 WHERE ${commandGuard}
        `).bind(
          match.id, id, categoryId, match.round, match.position, match.entry1, match.entry2,
          match.nextMatch, match.nextSlot,
          byeWinner ? "completed" : "scheduled", byeWinner ? "bye" : null, byeWinner,
          byeWinner ? actor.id : null, byeWinner ? op.now : null, op.now, op.now, op.id,
        ));
      }
      confirmed.forEach((entry, index) => {
        statements.push(db.prepare(`
          UPDATE tournament_entries SET seed=?, updated_at=? WHERE id=? AND ${commandGuard}
        `).bind(index + 1, op.now, entry.id, op.id));
      });
      for (const match of allMatches) {
        const byeWinner = match.round === 1 && (match.entry1 === null) !== (match.entry2 === null)
          ? (match.entry1 ?? match.entry2) : null;
        if (byeWinner && match.nextMatch) {
          const column = match.nextSlot === 1 ? "entry1_id" : "entry2_id";
          statements.push(db.prepare(`
            UPDATE tournament_matches SET ${column}=?, updated_at=?, revision=revision+1
            WHERE id=? AND ${commandGuard}
          `).bind(byeWinner, op.now, match.nextMatch, op.id));
        }
      }
      statements.push(db.prepare(`
        UPDATE tournaments SET draw_generated_at=?, revision=revision+1, updated_at=?
        WHERE id=? AND ${commandGuard}
      `).bind(op.now, op.now, id, op.id));
      const result = await runCommand(db, op, statements);
      return createSuccessResponse({ ...result, category_id: categoryId, bracket_size: bracketSize, entries: confirmed.length });
    }

    if (resource === "matchSchedule" || resource === "matchComplete") {
      requireValue(method === (resource === "matchSchedule" ? "PATCH" : "POST"), "Method not allowed", 405);
      const matchId = uuid(params.matchId, "match ID");
      await requireVisibleEvent(db, actor, id);
      requireValue(await isOperator(db, actor, id), "Supervisor or organizer access required", 403);
      const match = await db.prepare(
        "SELECT * FROM tournament_matches WHERE id=? AND tournament_id=?",
      ).bind(matchId, id).first();
      requireValue(match, "Match not found", 404);
      const body = await readBody(request);

      if (resource === "matchSchedule") {
        allowFields(body, ["court_id", "scheduled_start_at", "expected_revision"]);
        const courtId = userId(body.court_id);
        const start = body.scheduled_start_at;
        requireValue(Number.isSafeInteger(start) && Math.abs(start) <= 8640000000000,
          "Invalid scheduled_start_at: use UTC epoch seconds");
        const expected = revision(body.expected_revision);
        const court = await db.prepare("SELECT * FROM courts WHERE id=?").bind(courtId).first();
        requireValue(court, "Court not found", 404);
        requireValue(court.status !== "occupied", "Court is currently occupied by a casual match", 409);
        requireValue(match.status !== "completed", "Completed matches are locked", 409);
        const end = start + SLOT_SECONDS;
        const courtClash = await db.prepare(`
          SELECT 1 FROM tournament_matches
          WHERE scheduled_court_id = ? AND id <> ? AND status IN ('scheduled', 'in_progress')
            AND scheduled_start_at < ? AND ? < scheduled_start_at + ${SLOT_SECONDS}
        `).bind(courtId, matchId, end, start).first();
        requireValue(!courtClash, "Court already has a match in that 30-minute slot", 409);
        const playerIds = (await db.prepare(`
          SELECT DISTINCT em.user_id FROM tournament_entry_members em
          WHERE em.entry_id IN (?, ?) AND em.status = 'accepted'
        `).bind(match.entry1_id, match.entry2_id).all()).results.map((r) => r.user_id);
        if (playerIds.length) {
          const overlaps = (await db.prepare(`
            SELECT m.entry1_id, m.entry2_id FROM tournament_matches m
            WHERE m.tournament_id = ? AND m.id <> ? AND m.status IN ('scheduled', 'in_progress')
              AND m.scheduled_start_at IS NOT NULL
              AND m.scheduled_start_at < ? AND ? < m.scheduled_start_at + ${SLOT_SECONDS}
          `).bind(id, matchId, end, start).all()).results;
          const overlapEntryIds = overlaps.flatMap((m) => [m.entry1_id, m.entry2_id]).filter(Boolean);
          let playerClash = false;
          if (overlapEntryIds.length) {
            const clash = await db.prepare(`
              SELECT 1 FROM tournament_entry_members em
              WHERE em.entry_id IN (${overlapEntryIds.map(() => "?").join(",")})
                AND em.status = 'accepted' AND em.user_id IN (${playerIds.map(() => "?").join(",")})
            `).bind(...overlapEntryIds, ...playerIds).first();
            playerClash = Boolean(clash);
          }
          requireValue(!playerClash, "A player already has a match in that slot", 409);
        }
        const op = await command(request, actor, "match.schedule", matchId, body);
        const guard = `EXISTS(SELECT 1 FROM tournament_matches m WHERE m.id=? AND m.status<>'completed' AND m.revision=?)`;
        const audit = auditInsert(db, op, id, "match", expected + 1, { scheduled_court_id: match.scheduled_court_id, scheduled_start_at: match.scheduled_start_at },
          { court_id: courtId, scheduled_start_at: start }, guard, [matchId, expected]);
        const update = db.prepare(`
          UPDATE tournament_matches SET scheduled_court_id=?, scheduled_start_at=?, updated_at=?, revision=revision+1
          WHERE id=? AND ${commandGuard}
        `).bind(courtId, start, op.now, matchId, op.id);
        const result = await runCommand(db, op, [audit, update]);
        return createSuccessResponse({ ...result, match_id: matchId, scheduled_court_id: courtId, scheduled_start_at: start });
      }

      allowFields(body, ["score_text", "winner_entry_id", "expected_revision"]);
      const score = text(body.score_text, "score", 120, true);
      const winner = uuid(body.winner_entry_id, "winner entry ID");
      const expected = revision(body.expected_revision);
      requireValue(match.entry1_id && match.entry2_id, "Match entries are not both decided yet", 409);
      requireValue(winner === match.entry1_id || winner === match.entry2_id, "Winner must be one of the two entries", 400);
      requireValue(match.status !== "completed", "Completed matches are locked", 409);
      const op = await command(request, actor, "match.complete", matchId, body);
      const guardParts = ["EXISTS(SELECT 1 FROM tournament_matches m WHERE m.id=? AND m.status<>'completed' AND m.revision=?)",
        "EXISTS(SELECT 1 FROM tournament_matches m WHERE m.id=? AND m.entry1_id IS NOT NULL AND m.entry2_id IS NOT NULL)"];
      const guardArgs = [matchId, expected, matchId];
      if (match.next_match_id) {
        guardParts.push("NOT EXISTS(SELECT 1 FROM tournament_matches n WHERE n.id=? AND n.status='completed')");
        guardArgs.push(match.next_match_id);
      }
      const audit = auditInsert(db, op, id, "match", expected + 1, { status: match.status },
        { score_text: score, winner_entry_id: winner }, guardParts.join(" AND "), guardArgs);
      const statements = [audit, db.prepare(`
        UPDATE tournament_matches
        SET status='completed', score_text=?, winner_entry_id=?, completed_by_user_id=?, completed_at=?,
            updated_at=?, revision=revision+1
        WHERE id=? AND ${commandGuard}
      `).bind(score, winner, actor.id, op.now, op.now, matchId, op.id)];
      if (match.next_match_id) {
        const column = match.next_slot === 1 ? "entry1_id" : "entry2_id";
        statements.push(db.prepare(`
          UPDATE tournament_matches SET ${column}=?, updated_at=?, revision=revision+1
          WHERE id=? AND ${commandGuard}
        `).bind(winner, op.now, match.next_match_id, op.id));
      }
      const result = await runCommand(db, op, statements);
      return createSuccessResponse({ ...result, match_id: matchId, status: "completed", winner_entry_id: winner });
    }

    throw new TournamentError(405, "Method not allowed");
  } catch (error) {
    if (error instanceof TournamentError) return createErrorResponse(error.message, error.status);
    if (/no such table: .*?(?:tournament_entries|tournament_entry_members|tournament_matches)/i.test(error.message)) {
      return createErrorResponse("Tournament registration migration is required", 503);
    }
    if (/UNIQUE constraint/i.test(error.message)) return createErrorResponse("A record with that identifier already exists", 409);
    console.error("Tournament registration request failed:", error);
    return createErrorResponse("Unable to complete tournament registration request", 500);
  }
}
