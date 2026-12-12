// The room rules in arena-client.js, with an in-memory stand-in for a Supabase Realtime channel.
// Run: node tests/arena.test.mjs
import assert from 'node:assert/strict';
import { joinArena } from '../arena-client.js';

const rooms = new Map(); // topic -> channels
function makeChannel(topic, key) {
  const peers = rooms.get(topic) || rooms.set(topic, new Set()).get(topic);
  const cb = { presence: [], broadcast: [], status: null };
  const me = { key, meta: null };
  const ch = {
    on(type, filter, fn) { cb[type].push(fn); return ch; },
    subscribe(fn) { cb.status = fn; peers.add(ch); queueMicrotask(() => { fn('SUBSCRIBED'); sync(ch); }); return ch; },
    presenceState() { const s = {}; for (const p of peers) if (p.me.meta) s[p.me.key] = [p.me.meta]; return s; },
    track(meta) { me.meta = meta; queueMicrotask(() => peers.forEach(sync)); },
    untrack() { me.meta = null; },
    unsubscribe() { me.meta = null; peers.delete(ch); queueMicrotask(() => peers.forEach(sync)); },
    send({ payload }) { for (const p of peers) if (p !== ch) queueMicrotask(() => p.cb.broadcast.forEach((fn) => fn({ payload: JSON.parse(JSON.stringify(payload)) }))); },
    cb, me,
  };
  return ch;
}
const sync = (ch) => queueMicrotask(() => ch.cb.presence.forEach((fn) => fn()));
const tick = () => new Promise((r) => setTimeout(r, 5));

function player(name, code, create) {
  const got = [];
  const api = joinArena({ makeChannel, me: { id: name + '1', name }, code, create, onMessage: (m) => got.push(m), onLost: () => got.push({ t: 'LOST' }) });
  return { name, got, api, last: (t) => [...got].reverse().find((m) => m.t === t), all: (t) => got.filter((m) => m.t === t) };
}
let n = 0;
const ok = (m) => console.log(`ok ${++n} ${m}`);

// 1. create a room, a second player joins and lands on the other team
const A = player('Ann', 'ABCDE', true); await tick();
assert.equal(A.last('hello').host, true, 'the creator is the host');
const B = player('Bo', 'ABCDE', false); await tick();
let L = A.last('lobby');
assert.deepEqual(L.players.map((p) => [p.name, p.team, p.host]), [['Ann', 0, true], ['Bo', 1, false]]);
assert.equal(B.last('hello').host, false);
assert.deepEqual(B.last('lobby').players.map((p) => p.name), ['Ann', 'Bo'], 'the guest sees the same lobby');
ok('a room is created, a guest joins, teams are balanced, one host');

// 2. only the host changes settings; bad values are ignored; guests can pick a team
B.api.send({ t: 'cfg', cfg: { map: 'neon' } }); await tick();
assert.equal(A.last('lobby').cfg.map, 'grass', 'a guest cannot change the settings');
A.api.send({ t: 'cfg', cfg: { map: 'neon', len: 999, diff: 'ace' } }); await tick();
L = B.last('lobby');
assert.deepEqual(L.cfg, { map: 'neon', len: 180, diff: 'ace' }, 'valid values apply, invalid ones are ignored');
B.api.send({ t: 'team', team: 0 }); await tick();
assert.equal(A.last('lobby').players.find((p) => p.name === 'Bo').team, 0);
ok('only the host changes settings; players can switch teams');

// 3. a match: start, controls go to the host, snapshots go to the guests
A.api.send({ t: 'start' }); await tick();
assert.equal(B.last('start').roster.length, 2);
assert.ok(A.last('start'), 'the host gets the start too');
B.api.send({ t: 'in', q: 1, th: 1 }); await tick();
assert.deepEqual(A.last('in') && [A.last('in').id, A.last('in').th], ['Bo1', 1], 'controls reach the host, tagged with who sent them');
assert.equal(B.all('in').length, 0);
A.api.send({ t: 'snap', x: 1 }); await tick();
assert.equal(B.last('snap').x, 1);
assert.equal(A.all('snap').length, 0, 'the host does not get its own snapshots back');
B.api.send({ t: 'snap', x: 9 }); await tick();
assert.equal(A.all('snap').length, 0, 'a guest cannot send match state');
ok('controls go to the host, match state goes to everyone else');

// 4. a late joiner is refused while the match runs, and is not in the lobby
const C = player('Cy', 'ABCDE', false); await tick();
assert.equal(C.last('denied').code, 4423);
assert.ok(!A.last('lobby').players.some((p) => p.name === 'Cy'));
C.api.close();
ok('a match in progress refuses new players');

// 5. the host leaves mid-match: the next player takes over and the match ends
A.api.close(); await tick();
assert.match(B.last('closed').reason, /host left/);
L = B.last('lobby');
assert.deepEqual([L.players.length, L.players[0].name, L.players[0].host, L.started], [1, 'Bo', true, false]);
B.api.send({ t: 'cfg', cfg: { map: 'frost' } });
assert.equal(B.last('lobby').cfg.map, 'frost', 'the new host can change settings');
ok('when the host leaves, the next player is host and the match ends');

// 6. codes: unknown room, taken code
const D = player('Di', 'ZZZZZ', false); await tick();
assert.equal(D.last('denied').code, 4404);
const E = player('Ed', 'ABCDE', true); await tick();
assert.equal(E.last('denied').code, 4409);
ok('unknown room codes and taken codes are refused');

// 7. a room holds six players
const F = player('Fa', 'FULL', true); await tick();
const rest = ['G', 'H', 'I', 'J', 'K'].map((x) => player(x, 'FULL', false)); await tick();
assert.equal(F.last('lobby').players.length, 6);
const extra = player('L', 'FULL', false); await tick();
assert.equal(extra.last('denied').code, 4423);
assert.equal(F.last('lobby').players.length, 6, 'the seventh player is not added');
const t = F.last('lobby').players; assert.equal(t.filter((p) => p.team === 0).length, 3);
ok('a room holds three a side and refuses a seventh player');
console.log(`all ${n} passed`);
process.exit(0);
