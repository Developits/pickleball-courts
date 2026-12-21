import { useContext, useState } from "react";
import { useTournamentResource, useTournamentCommand } from "../hooks/useTournament";
import { ResourceFeedback, CommandFeedback } from "./Feedback";
import { AuthContext } from "../../../contexts/AuthContext";

export default function Registration({ event, permissions, onChanged, onReload }) {
  const user = useContext(AuthContext)?.user ?? null;
  const command = useTournamentCommand();
  const [categoryId, setCategoryId] = useState("");
  const [partnerId, setPartnerId] = useState("");
  const [drawCategoryId, setDrawCategoryId] = useState("");
  const [schedule, setSchedule] = useState({});
  const [completion, setCompletion] = useState({});

  const categories = useTournamentResource(`/api/tournaments/${event.id}/categories?limit=100`);
  const entries = useTournamentResource(`/api/tournaments/${event.id}/entries?limit=100`);
  const members = useTournamentResource(`/api/tournaments/${event.id}/eligible-members?limit=100`);
  const matches = useTournamentResource(`/api/tournaments/${event.id}/matches?limit=100`);
  const courts = useTournamentResource("/api/court/list");

  const entryList = entries.data?.entries ?? [];
  const matchList = matches.data?.matches ?? [];
  const categoryName = (id) => categories.data?.categories.find((c) => c.id === id)?.name || "Category";
  const entryLabel = (entryId) => {
    if (!entryId) return "TBD";
    const entry = entryList.find((e) => e.id === entryId);
    if (!entry) return "Entry";
    const names = entry.members.map((m) => m.name).join(" + ");
    return entry.seed ? `#${entry.seed} ${names}` : names;
  };
  const refresh = () => { entries.reload(); matches.reload(); onChanged(); };
  const run = async (path, method, payload) => {
    const result = await command.run(path, method, payload);
    if (result) refresh();
    return result;
  };

  const createEntry = async (submitEvent) => {
    submitEvent.preventDefault();
    await run(`/api/tournaments/${event.id}/entries`, "POST", {
      category_id: categoryId, partner_user_id: Number(partnerId),
    });
  };
  const respond = (entry, action) =>
    run(`/api/tournaments/${event.id}/entries/${entry.id}/respond`, "POST", { action });
  const withdraw = (entry) =>
    run(`/api/tournaments/${event.id}/entries/${entry.id}/withdraw`, "POST", {});
  const setRegistration = (action) =>
    run(`/api/tournaments/${event.id}/registration`, "POST", { action, expected_revision: event.revision });
  const generateDraw = () =>
    run(`/api/tournaments/${event.id}/draw`, "POST", { category_id: drawCategoryId, expected_revision: event.revision });

  const scheduleMatch = async (match) => {
    const value = schedule[match.id] || {};
    const startEpoch = value.start ? Math.floor(new Date(value.start).getTime() / 1000) : null;
    if (!value.court || !startEpoch) return;
    await run(`/api/tournaments/${event.id}/matches/${match.id}`, "PATCH", {
      court_id: Number(value.court), scheduled_start_at: startEpoch, expected_revision: match.revision,
    });
  };
  const completeMatch = async (match) => {
    const value = completion[match.id] || {};
    if (!value.score || !value.winner) return;
    await run(`/api/tournaments/${event.id}/matches/${match.id}/complete`, "POST", {
      score_text: value.score, winner_entry_id: value.winner, expected_revision: match.revision,
    });
  };
  const setScheduleField = (matchId, key, value) =>
    setSchedule((prev) => ({ ...prev, [matchId]: { ...prev[matchId], [key]: value } }));
  const setCompletionField = (matchId, key, value) =>
    setCompletion((prev) => ({ ...prev, [matchId]: { ...prev[matchId], [key]: value } }));

  const isOpen = event.registration_status === "open";
  const isClosed = event.registration_status === "closed";

  return <section className="card space-y-6">
    <div>
      <h2 className="text-xl font-bold mb-3">Registration &amp; matches</h2>
      <ResourceFeedback resource={entries} />
      <CommandFeedback command={command} onReload={() => { refresh(); onReload(); }} />
      <p className="text-sm text-gray-600">
        Registration status: <strong>{event.registration_status}</strong>
        {event.registration_deadline_at && <> · deadline {new Date(event.registration_deadline_at * 1000).toLocaleString()}</>}
      </p>
      {permissions.can_edit && <div className="flex flex-wrap gap-2 mt-3">
        {event.registration_status === "draft" && (
          <button type="button" className="btn btn-secondary" disabled={command.busy} onClick={() => setRegistration("open")}>Open registration</button>
        )}
        {isOpen && (
          <button type="button" className="btn btn-secondary" disabled={command.busy} onClick={() => setRegistration("close")}>Close registration</button>
        )}
        {isClosed && <span className="flex flex-wrap items-end gap-2">
          <label className="text-sm">Category
            <select className="block border rounded p-2" value={drawCategoryId} onChange={(e) => setDrawCategoryId(e.target.value)}>
              <option value="">Select category</option>
              {categories.data?.categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </label>
          <button type="button" className="btn btn-primary" disabled={command.busy || !drawCategoryId} onClick={generateDraw}>Generate draw</button>
        </span>}
      </div>}
    </div>

    {isOpen && <form onSubmit={createEntry} className="border rounded-lg p-4 space-y-3">
      <h3 className="font-bold">Enter a category (doubles)</h3>
      <fieldset disabled={command.busy} className="space-y-3">
        <label className="block">Category
          <select required className="block w-full border rounded p-2" value={categoryId} onChange={(e) => setCategoryId(e.target.value)}>
            <option value="">Select category</option>
            {categories.data?.categories.filter((c) => c.is_active).map((c) => (
              <option key={c.id} value={c.id}>{c.name} (team of {c.team_size})</option>
            ))}
          </select>
        </label>
        <label className="block">Partner (approved member)
          <select required className="block w-full border rounded p-2" value={partnerId} onChange={(e) => setPartnerId(e.target.value)}>
            <option value="">Select partner</option>
            {members.data?.users.map((u) => <option key={u.id} value={u.id}>{u.name} · {u.student_id}</option>)}
          </select>
        </label>
        <p className="text-sm text-gray-600">Your partner must accept the invitation before the entry is confirmed and seeded.</p>
        <button className="btn btn-primary" type="submit">{command.busy ? "Sending…" : "Send partner invitation"}</button>
      </fieldset>
    </form>}

    <div>
      <h3 className="font-bold mb-2">Entries</h3>
      {entryList.length === 0 && <p className="text-sm text-gray-600">No entries yet.</p>}
      <ul className="space-y-3">{entryList.map((entry) => {
        const myPartnerRow = entry.members.find((m) => m.user_id === user?.id && m.member_role === "partner");
        const isCaptain = entry.created_by_user_id === user?.id;
        return <li key={entry.id} className="border rounded p-3">
          <p className="font-semibold">{categoryName(entry.category_id)} — {entry.status}{entry.seed ? ` · seed #${entry.seed}` : ""}</p>
          <p className="text-sm text-gray-600">{entry.members.map((m) => `${m.name} (${m.member_role}, ${m.status})`).join(" + ")}</p>
          <div className="flex flex-wrap gap-2 mt-2">
            {myPartnerRow?.status === "invited" && isOpen && <>
              <button type="button" className="btn btn-primary" disabled={command.busy} onClick={() => respond(entry, "accept")}>Accept invitation</button>
              <button type="button" className="btn btn-secondary" disabled={command.busy} onClick={() => respond(entry, "reject")}>Reject</button>
            </>}
            {isCaptain && ["pending", "confirmed"].includes(entry.status) && isOpen && (
              <button type="button" className="underline text-red-700" disabled={command.busy} onClick={() => withdraw(entry)}>Withdraw entry</button>
            )}
          </div>
        </li>;
      })}</ul>
    </div>

    <div>
      <h3 className="font-bold mb-2">Bracket &amp; schedule</h3>
      {matchList.length === 0 && <p className="text-sm text-gray-600">No draw generated yet.</p>}
      <ul className="space-y-3">{matchList.map((match) => {
        const canFinish = match.status !== "completed" && match.entry1_id && match.entry2_id;
        return <li key={match.id} className="border rounded p-3">
          <p className="font-semibold">{categoryName(match.category_id)} · Round {match.round} · Match {match.position}</p>
          <p className="text-sm text-gray-600">
            {entryLabel(match.entry1_id)} vs {entryLabel(match.entry2_id)} — {match.status}
            {match.scheduled_start_at && <> · {new Date(match.scheduled_start_at * 1000).toLocaleString()}</>}
            {match.status === "completed" && <> · Score {match.score_text} · Winner {entryLabel(match.winner_entry_id)}</>}
          </p>
          {permissions.can_operate && match.status !== "completed" && <div className="flex flex-wrap items-end gap-2 mt-2">
            <label className="text-sm">Court
              <select className="block border rounded p-2" value={schedule[match.id]?.court || ""} onChange={(e) => setScheduleField(match.id, "court", e.target.value)}>
                <option value="">Select court</option>
                {courts.data?.courts.map((c) => <option key={c.id} value={c.id}>{c.campus_name ? `${c.campus_name} · ` : ""}{c.name}</option>)}
              </select>
            </label>
            <label className="text-sm">Start (30-min slot)
              <input type="datetime-local" className="block border rounded p-2" value={schedule[match.id]?.start || ""} onChange={(e) => setScheduleField(match.id, "start", e.target.value)} />
            </label>
            <button type="button" className="btn btn-secondary" disabled={command.busy} onClick={() => scheduleMatch(match)}>Schedule</button>
          </div>}
          {permissions.can_operate && canFinish && <div className="flex flex-wrap items-end gap-2 mt-2">
            <label className="text-sm">Score
              <input className="block border rounded p-2" maxLength={120} placeholder="11-9, 11-7" value={completion[match.id]?.score || ""} onChange={(e) => setCompletionField(match.id, "score", e.target.value)} />
            </label>
            <label className="text-sm">Winner
              <select className="block border rounded p-2" value={completion[match.id]?.winner || ""} onChange={(e) => setCompletionField(match.id, "winner", e.target.value)}>
                <option value="">Select winner</option>
                <option value={match.entry1_id}>{entryLabel(match.entry1_id)}</option>
                <option value={match.entry2_id}>{entryLabel(match.entry2_id)}</option>
              </select>
            </label>
            <button type="button" className="btn btn-primary" disabled={command.busy} onClick={() => completeMatch(match)}>Record result</button>
          </div>}
        </li>;
      })}</ul>
    </div>
  </section>;
}
