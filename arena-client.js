// Online rooms for Nitro Kickoff on Supabase Realtime (Vercel cannot hold sockets open).
//
// Everyone in a room joins one Realtime channel. The oldest player (by join order, agreed by all
// through Presence) is the host: the host's browser keeps the room (who is on which team, the
// settings, whether the match started) and passes the match state on, as the Arena server did.
// Everyone else sends the host their controls. When the host leaves, the next player takes over.
//
// shortcut: the room is only as trustworthy as its players. Names come from the browser, and
// anyone holding the public Supabase key could join a channel. Fine for a casual game; use a
// private channel with a signed token if rooms ever need to be locked down.

const MAX_PER_TEAM = 3;
const MAPS = new Set(['grass', 'neon', 'spud', 'frost']);
const LENGTHS = new Set([120, 180, 300]);
const DIFFS = new Set(['rookie', 'pro', 'ace']);

// makeChannel(topic, presenceKey) -> a Supabase Realtime channel (broadcast self:false, presence on)
// me: { id, name }.  onMessage(m): what the game used to get from the socket.  onLost(): connection dropped.
export function joinArena({ makeChannel, me, code, create, onMessage, onLost }) {
  const ch = makeChannel('kickoff:' + code, me.id);
  const refused = new Set();
  const teams = {};
  const known = new Set();
  const room = { started: false, cfg: { map: 'grass', len: 180, diff: 'pro' } };
  let lobby = null; // the last lobby seen, so a new host can carry the room on
  let tracked = false, closed = false, wasHost = false, said = false;

  const people = () => {
    const out = [], state = ch.presenceState();
    for (const key of Object.keys(state)) for (const m of state[key]) out.push({ id: m.id, name: m.name, n: m.n });
    return out.sort((a, b) => a.n - b.n || (a.id < b.id ? -1 : 1));
  };
  const roster = () => people().filter((p) => !refused.has(p.id));
  const hostId = () => (roster()[0] || {}).id;
  const isHost = () => hostId() === me.id;
  const bcast = (payload) => ch.send({ type: 'broadcast', event: 'm', payload });
  const tell = (to, m) => bcast({ to, m });
  const toAll = (m) => { bcast({ m }); onMessage(m); };

  const lobbyMsg = () => {
    const list = roster();
    for (const p of list) {
      if (teams[p.id] !== undefined) continue;
      const blue = list.filter((q) => teams[q.id] === 0).length, orange = list.filter((q) => teams[q.id] === 1).length;
      teams[p.id] = blue <= orange ? 0 : 1;
    }
    return { t: 'lobby', started: room.started, cfg: room.cfg, players: list.map((p) => ({ id: p.id, name: p.name, team: teams[p.id], host: p.id === me.id })) };
  };
  const pushLobby = () => { lobby = lobbyMsg(); toAll(lobby); };

  const setTeam = (id, team) => {
    if (room.started || (team !== 0 && team !== 1)) return;
    if (roster().filter((p) => teams[p.id] === team && p.id !== id).length >= MAX_PER_TEAM) return;
    teams[id] = team; pushLobby();
  };

  // What the Arena server did with a message from a player (the host's own messages come through here too).
  const hostHandle = (from, m) => {
    if (!m || typeof m.t !== 'string' || refused.has(from)) return;
    const mine = from === me.id;
    switch (m.t) {
      case 'ping': if (!mine) tell(from, { t: 'pong', ts: m.ts }); break;
      case 'team': setTeam(from, m.team); break;
      case 'cfg': {
        if (!mine || room.started || !m.cfg) break;
        if (MAPS.has(m.cfg.map)) room.cfg.map = m.cfg.map;
        if (LENGTHS.has(m.cfg.len)) room.cfg.len = m.cfg.len;
        if (DIFFS.has(m.cfg.diff)) room.cfg.diff = m.cfg.diff;
        pushLobby(); break;
      }
      case 'start': if (mine && !room.started) { room.started = true; toAll({ t: 'start', cfg: room.cfg, roster: lobbyMsg().players }); } break;
      case 'end': if (mine && room.started) { room.started = false; pushLobby(); } break;
      case 'in': if (!mine && room.started) onMessage({ ...m, id: from }); break; // a guest's controls go to the host's game
      case 'snap': case 'fx': if (mine) bcast({ m }); break; // the host's match state goes to everyone else
      default:
    }
  };

  const hostSync = (justBecame) => {
    if (justBecame && lobby) {
      room.cfg = lobby.cfg;
      for (const p of lobby.players) teams[p.id] = p.team;
      if (lobby.started) toAll({ t: 'closed', reason: 'The host left, so the match ended.' });
    }
    const list = roster();
    for (const p of list) {
      if (known.has(p.id)) continue;
      if (p.id !== me.id && (room.started || known.size >= MAX_PER_TEAM * 2)) {
        refused.add(p.id);
        tell(p.id, { t: 'denied', code: 4423, reason: room.started ? 'That match has already started.' : 'That room is full.' });
      } else known.add(p.id);
    }
    for (const id of [...known]) {
      if (list.some((p) => p.id === id)) continue;
      known.delete(id); delete teams[id];
      if (room.started) toAll({ t: 'left', id });
    }
    pushLobby();
  };

  const onSync = () => {
    if (closed) return;
    const list = people();
    if (!tracked) { // the first look at the room, before joining it
      tracked = true;
      if (create && list.length) return void onMessage({ t: 'denied', code: 4409, reason: 'That room code is taken. Try again.' });
      if (!create && !list.length) return void onMessage({ t: 'denied', code: 4404, reason: 'No room with that code.' });
      // join after everyone already here, so a skewed clock can never steal the host
      return void ch.track({ id: me.id, name: me.name, n: list.length ? Math.max(...list.map((p) => p.n)) + 1 : 1 });
    }
    if (!list.some((p) => p.id === me.id) || refused.has(me.id)) return;
    const host = isHost();
    if (!said) { said = true; api.ready = true; onMessage({ t: 'hello', id: me.id, host }); }
    if (host) hostSync(!wasHost && said && lobby !== null);
    wasHost = host;
  };

  ch.on('presence', { event: 'sync' }, onSync);
  ch.on('broadcast', { event: 'm' }, ({ payload }) => {
    if (closed || !payload || !payload.m) return;
    if (payload.to && payload.to !== me.id) return;
    if (payload.from) { if (isHost()) hostHandle(payload.from, payload.m); return; } // a guest's message is for the host only
    if (payload.m.t === 'lobby') lobby = payload.m;
    onMessage(payload.m);
  });
  ch.subscribe((status) => {
    if (closed || status === 'SUBSCRIBED') return;
    if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') { closed = true; onLost(); }
  });
  // an empty room may never raise a presence event: look anyway
  const look = setTimeout(() => { if (!tracked) onSync(); }, 2000);

  const api = {
    ready: false,
    send(m) {
      if (closed || !m || typeof m.t !== 'string') return;
      if (isHost()) hostHandle(me.id, m);
      else if (m.t === 'in' || m.t === 'team' || m.t === 'ping') bcast({ to: hostId(), from: me.id, m });
    },
    close() {
      if (closed) return;
      closed = true; clearTimeout(look);
      try { ch.untrack(); } catch (e) { /* already gone */ }
      try { ch.unsubscribe(); } catch (e) { /* already gone */ }
    },
  };
  return api;
}
