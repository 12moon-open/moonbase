import { bytesToBase64url, bytesToHex } from "./encoding.js";
import { callLastfm, fold, fromTopTracks, readLastfm, topIndex } from "./lastfm.js";
import {
  API, BATCH, BATCHED, DEFAULT_SIMILAR_ALGORITHM, NEEDS_TOKEN, TAG_BATCH, callListenbrainz, parseBatch, parseSingle, parseTags, singleUrl,
} from "./listenbrainz.js";

// Music popularity relay: POST /v1/popularity/artist and /v1/popularity/album.
// Clients send names and MusicBrainz ids, never an account, a listen or an installation id.
// The answer leaves at once with what is kept; what is missing or older than REFRESH_AGE is
// queued and read by the scheduled run of every minute, at a pace set per source.
// Last.fm and ListenBrainz stay side by side, never added up: their scales differ.
// A request naming a language also gets Last.fm's text (artist biography, album wiki) in it.

export const REFRESH_AGE = 30 * 86400;
export const MAX_TRACKS = 200;
export const MAX_NAME = 300;
export const MAX_BODY = 64 * 1024;
export const USER_AGENT = "12moon-api/1.0 (+https://12moon.app)";
export const CREDITS = {
  lastfm: { name: "Last.fm", url: "https://www.last.fm" },
  listenbrainz: { name: "ListenBrainz", url: "https://listenbrainz.org", license: "CC0-1.0" },
};
const DEFAULTS = {
  LASTFM_CALLS_PER_MINUTE: 20,
  LISTENBRAINZ_CALLS_PER_MINUTE: 10,
  POPULARITY_REQUESTS_PER_HOUR: 1000,
  POPULARITY_QUEUED_PER_HOUR: 3000,
  POPULARITY_QUEUE_MAX: 200000,
};
const TABLES = { lastfm: "lastfm_entries", listenbrainz: "listenbrainz_entries" };
const SOURCES = ["lastfm", "listenbrainz"];
const RUN_MS = 50000;
const KEY_PAUSE = 6 * 3600; // Last.fm refused the key: only the maintainer can lift it.
const REFUSAL_PAUSE = 24 * 3600; // A 401 or 403 is not worked around.
const GIVE_UP_ATTEMPTS = 6;
const LISTENBRAINZ_ENTRIES_PER_CALL = 10; // Rough, for the retry estimate: lots of up to 100 ids, or one artist.
const MBID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;
const LANG = /^[a-z]{2}$/;

export function setting(env, name) {
  const value = Number(env?.[name]);
  return Number.isFinite(value) && value >= 1 ? Math.floor(value) : DEFAULTS[name];
}

const iso = (seconds) => new Date(seconds * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
const backoff = (n) => Math.min(3600, 60 * 2 ** Math.max(0, n));
const log = (event) => console.log(JSON.stringify({ popularity: event }));

// ---------------------------------------------------------------- requests

function fields(object, allowed, path) {
  if (!object || typeof object !== "object" || Array.isArray(object)) return { error: "invalid_field", field: path };
  for (const key of Object.keys(object)) if (!allowed.includes(key)) return { error: "unexpected_field", field: path ? `${path}.${key}` : key };
  return null;
}

const goodName = (v) => typeof v === "string" && v.trim().length >= 1 && v.length <= MAX_NAME && !CONTROL.test(v);
const goodMbid = (v) => v === undefined || (typeof v === "string" && MBID.test(v));
const badLang = (body) => (body.lang === undefined || (typeof body.lang === "string" && LANG.test(body.lang)) ? null : { error: "invalid_field", field: "lang" });

function checkArtist(artist, path) {
  const wrong = fields(artist, ["name", "mbid"], path);
  if (wrong) return wrong;
  if (!goodName(artist.name)) return { error: "invalid_field", field: `${path}.name` };
  if (!goodMbid(artist.mbid)) return { error: "invalid_field", field: `${path}.mbid` };
  return null;
}

/** Mirrors contract/v1/schemas/popularity-artist-request.schema.json. Null when valid. */
export function validateArtistRequest(body) {
  return fields(body, ["artist", "lang"], "") || checkArtist(body.artist, "artist") || badLang(body);
}

/** Mirrors contract/v1/schemas/popularity-album-request.schema.json. Null when valid. */
export function validateAlbumRequest(body) {
  const wrong = fields(body, ["album", "tracks", "lang"], "") || badLang(body) || fields(body.album, ["title", "artist", "release_group_mbid", "release_mbid"], "album");
  if (wrong) return wrong;
  if (!goodName(body.album.title)) return { error: "invalid_field", field: "album.title" };
  const artist = checkArtist(body.album.artist, "album.artist");
  if (artist) return artist;
  for (const key of ["release_group_mbid", "release_mbid"]) if (!goodMbid(body.album[key])) return { error: "invalid_field", field: `album.${key}` };
  if (body.tracks === undefined) return null;
  if (!Array.isArray(body.tracks)) return { error: "invalid_field", field: "tracks" };
  if (body.tracks.length > MAX_TRACKS) return { error: "too_many_tracks", field: "tracks" };
  for (const [i, track] of body.tracks.entries()) {
    const path = `tracks[${i}]`;
    const bad = fields(track, ["title", "recording_mbid", "artist"], path);
    if (bad) return bad;
    if (!goodName(track.title)) return { error: "invalid_field", field: `${path}.title` };
    if (!goodMbid(track.recording_mbid)) return { error: "invalid_field", field: `${path}.recording_mbid` };
    if (track.artist !== undefined) {
      const badArtist = checkArtist(track.artist, `${path}.artist`);
      if (badArtist) return badArtist;
    }
  }
  return null;
}

// ---------------------------------------------------------------- plans

const artistOf = (a) => ({ name: a.name.trim(), ...(a.mbid ? { mbid: a.mbid } : {}) });
const artistKey = (a) => (a.mbid ? `mb:${a.mbid}` : `n:${fold(a.name)}`);
const pick = (keys) => (value) => Object.fromEntries(keys.filter((k) => value[k] !== undefined).map((k) => [k, value[k]]));
const whole = (value) => value;

/** A slot of the answer: one entry of one source, and how its value is shown. */
function slot(source, key, request, priority, view = whole) {
  return { source, key, request, priority, view };
}
const skipped = (source, reason) => ({ source, skipped: reason });

function artistPlan(body, env) {
  const artist = artistOf(body.artist);
  const ak = artistKey(artist);
  const id = artist.mbid;
  const token = Boolean(env.LISTENBRAINZ_TOKEN);
  const lb = (kind, view) => {
    if (!id) return skipped("listenbrainz", "no_mbid");
    if (NEEDS_TOKEN.has(kind) && !token) return skipped("listenbrainz", "no_token");
    return slot("listenbrainz", `${kind}|${id}`, { mbid: id }, 0, view);
  };
  return {
    kind: "artist",
    sections: {
      stats: [slot("lastfm", `artist.info|${ak}`, artist, 0, pick(["name", "mbid", "url", "listeners", "plays"])), lb("artist.popularity")],
      tags: [slot("lastfm", `artist.info|${ak}`, artist, 0, (v) => ({ tags: v.tags || [] })), lb("artist.tags")],
      top_tracks: [slot("lastfm", `artist.top_tracks|${ak}`, artist, 0), lb("artist.top_recordings")],
      top_albums: [slot("lastfm", `artist.top_albums|${ak}`, artist, 0), lb("artist.top_release_groups")],
      similar: [slot("lastfm", `artist.similar|${ak}`, artist, 0), lb("artist.similar")],
      ...(body.lang ? { text: [slot("lastfm", `artist.text|${ak}|${body.lang}`, { ...artist, lang: body.lang }, 1)] } : {}),
    },
    lists: {},
  };
}

function albumPlan(body) {
  const album = body.album;
  const artist = artistOf(album.artist);
  const topKey = `artist.top_tracks|${artistKey(artist)}`;
  const albumLb = album.release_group_mbid
    ? slot("listenbrainz", `release_group|${album.release_group_mbid}`, { mbid: album.release_group_mbid }, 1, (v) => ({ ...v, by: "release_group" }))
    : album.release_mbid
      ? slot("listenbrainz", `release|${album.release_mbid}`, { mbid: album.release_mbid }, 1, (v) => ({ ...v, by: "release" }))
      : skipped("listenbrainz", "no_mbid");
  const tracks = (body.tracks || []).map((track) => {
    const own = track.artist ? artistOf(track.artist) : artist;
    const title = track.title.trim();
    const sameArtist = fold(own.name) === fold(artist.name);
    const request = { artist: own.name, title, ...(sameArtist ? { top: topKey } : {}) };
    return [
      { ...slot("lastfm", `track.info|${fold(own.name)}|${fold(title)}`, request, 2), top: sameArtist ? topKey : null, title },
      track.recording_mbid ? slot("listenbrainz", `recording|${track.recording_mbid}`, { mbid: track.recording_mbid }, 2) : skipped("listenbrainz", "no_mbid"),
    ];
  });
  const albumRequest = { artist: artist.name, title: album.title.trim(), ...(album.release_mbid ? { release_mbid: album.release_mbid } : {}) };
  return {
    kind: "album",
    sections: {
      album: [slot("lastfm", `album.info|${fold(artist.name)}|${fold(album.title)}`, albumRequest, 1), albumLb],
      ...(body.lang
        ? { text: [slot("lastfm", `album.text|${fold(artist.name)}|${fold(album.title)}|${body.lang}`, { ...albumRequest, lang: body.lang }, 1)] }
        : {}),
    },
    lists: { tracks },
    // The artist's chart gives the audience of most of its tracks in one call: read first, not shown.
    helpers: (body.tracks || []).length ? [slot("lastfm", topKey, artist, 0)] : [],
  };
}

// ---------------------------------------------------------------- store

async function readRows(db, source, keys) {
  const rows = new Map();
  const list = [...new Set(keys)];
  for (let i = 0; i < list.length; i += 90) {
    const chunk = list.slice(i, i + 90);
    const { results } = await db
      .prepare(`SELECT key, value, fetched_at, queued_at FROM ${TABLES[source]} WHERE key IN (${chunk.map(() => "?").join(", ")})`)
      .bind(...chunk)
      .all();
    for (const row of results) rows.set(row.key, row);
  }
  return rows;
}

async function sourceStates(db) {
  const { results } = await db.prepare("SELECT source, paused_until, reason, queued FROM popularity_sources").all();
  return Object.fromEntries(results.map((r) => [r.source, r]));
}

async function secretOf(db, day) {
  const secret = bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
  await db.prepare("INSERT OR IGNORE INTO popularity_secrets (day, secret) VALUES (?, ?)").bind(day, secret).run();
  return (await db.prepare("SELECT secret FROM popularity_secrets WHERE day = ?").bind(day).first()).secret;
}

async function hmac(secret, text) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return bytesToBase64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(text))));
}

/** Counts a request of an address for the current hour, without keeping the address. */
async function countCaller(db, address, now) {
  const marker = await hmac(await secretOf(db, iso(now).slice(0, 10)), address || "unknown");
  const row = await db
    .prepare(
      `INSERT INTO popularity_callers (marker, hour, requests, queued) VALUES (?, ?, 1, 0)
       ON CONFLICT (marker) DO UPDATE SET
         requests = CASE WHEN hour = excluded.hour THEN requests + 1 ELSE 1 END,
         queued = CASE WHEN hour = excluded.hour THEN queued ELSE 0 END,
         hour = excluded.hour
       RETURNING requests, queued`,
    )
    .bind(marker, Math.floor(now / 3600))
    .first();
  return { marker, ...row };
}

async function queue(db, source, slots, now) {
  if (!slots.length) return 0;
  const results = await db.batch(slots.map((s) => db
    .prepare(
      `INSERT INTO ${TABLES[source]} (key, request, priority, queued_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (key) DO UPDATE SET queued_at = excluded.queued_at, priority = MIN(priority, excluded.priority)
       WHERE queued_at IS NULL`,
    )
    .bind(s.key, JSON.stringify(s.request), s.priority, now)));
  const added = results.reduce((n, r) => n + (r.meta?.changes || 0), 0);
  if (added) await db.prepare("UPDATE popularity_sources SET queued = queued + ? WHERE source = ?").bind(added, source).run();
  return added;
}

// ---------------------------------------------------------------- answers

const ageState = (row, now) => (!row || row.fetched_at === null || row.fetched_at === undefined ? "pending" : now - row.fetched_at > REFRESH_AGE ? "stale" : "fresh");

function shown(row, view) {
  if (!row || row.fetched_at === null || row.fetched_at === undefined) return null;
  if (row.value === null || row.value === undefined) return { found: false, retrieved_at: iso(row.fetched_at) };
  return { found: true, retrieved_at: iso(row.fetched_at), ...view(JSON.parse(row.value)) };
}

/** Charts parsed once per answer or run, by entry key. */
function charts() {
  const kept = new Map();
  return (key, row) => {
    if (!row?.value) return null;
    if (!kept.has(key)) kept.set(key, topIndex(JSON.parse(row.value)));
    return kept.get(key);
  };
}

/**
 * Answers a request. Returns { status, body, headers }.
 * `address` is used only to count requests, through a keyed hash forgotten within a day.
 */
export async function popularity(kind, body, env, now, address) {
  const invalid = kind === "artist" ? validateArtistRequest(body) : kind === "album" ? validateAlbumRequest(body) : { error: "not_found" };
  if (invalid) return { status: invalid.error === "not_found" ? 404 : 422, body: invalid };
  const db = env.DB;
  const caller = await countCaller(db, address, now);
  const nextHour = 3600 - (now % 3600);
  if (caller.requests > setting(env, "POPULARITY_REQUESTS_PER_HOUR")) {
    return { status: 429, body: { error: "rate_limited", retry_after_s: nextHour }, headers: { "retry-after": String(nextHour) } };
  }

  const plan = kind === "artist" ? artistPlan(body, env) : albumPlan(body);
  const all = [...Object.values(plan.sections).flat(), ...Object.values(plan.lists).flat(2), ...(plan.helpers || [])].filter((s) => s.key);
  const rows = {};
  for (const source of SOURCES) rows[source] = await readRows(db, source, all.filter((s) => s.source === source).map((s) => s.key));
  const states = await sourceStates(db);
  const usable = { lastfm: Boolean(env.LASTFM_API_KEY), listenbrainz: true };

  const summary = Object.fromEntries(SOURCES.map((s) => [s, { states: new Set(), reasons: new Set(), oldest: null, wanted: new Map() }]));
  const note = (s, state, fetchedAt) => {
    const sum = summary[s.source];
    sum.states.add(state);
    if (fetchedAt !== null && fetchedAt !== undefined) sum.oldest = sum.oldest === null ? fetchedAt : Math.min(sum.oldest, fetchedAt);
    if (state !== "fresh" && !rows[s.source].get(s.key)?.queued_at) sum.wanted.set(s.key, s);
  };

  const chart = charts();
  const place = (s) => {
    if (s.skipped) {
      summary[s.source].reasons.add(s.skipped);
      summary[s.source].states.add("skipped");
      return null;
    }
    const row = rows[s.source].get(s.key);
    let state = ageState(row, now);
    if (s.top && state !== "fresh") {
      // A track missing from Last.fm's answers may be in its artist's chart, read with a single call.
      const top = rows.lastfm.get(s.top);
      const index = chart(s.top, top);
      const found = index && fromTopTracks(index, s.title);
      if (found && (state === "pending" || top.fetched_at > row.fetched_at)) {
        const topState = ageState(top, now);
        summary.lastfm.states.add(topState);
        summary.lastfm.oldest = summary.lastfm.oldest === null ? top.fetched_at : Math.min(summary.lastfm.oldest, top.fetched_at);
        return { found: true, retrieved_at: iso(top.fetched_at), ...found };
      }
    }
    note(s, state, row?.fetched_at);
    return shown(row, s.view);
  };

  const answer = { kind: plan.kind };
  for (const [name, slots] of Object.entries(plan.sections)) {
    answer[name] = {};
    for (const s of slots) {
      const part = place(s);
      if (part) answer[name][s.source] = part;
    }
  }
  for (const [name, list] of Object.entries(plan.lists)) {
    answer[name] = list.map((slots) => {
      const entry = {};
      for (const s of slots) {
        const part = place(s);
        if (part) entry[s.source] = part;
      }
      return entry;
    });
  }
  for (const s of plan.helpers || []) {
    const row = rows.lastfm.get(s.key);
    if (ageState(row, now) !== "fresh" && !row?.queued_at) summary.lastfm.wanted.set(s.key, s);
  }

  // Queue what is missing or old, within the limits of this address and of the queue.
  let room = setting(env, "POPULARITY_QUEUED_PER_HOUR") - caller.queued;
  let added = 0;
  let busy = false;
  for (const source of SOURCES) {
    const sum = summary[source];
    if (!usable[source] || !sum.wanted.size) continue;
    const wanted = [...sum.wanted.values()].sort((a, b) => a.priority - b.priority);
    const allowed = Math.max(0, Math.min(room, setting(env, "POPULARITY_QUEUE_MAX") - (states[source]?.queued || 0)));
    if (wanted.length > allowed) {
      busy = true;
      sum.reasons.add("busy");
    }
    const n = await queue(db, source, wanted.slice(0, allowed), now);
    room -= n;
    added += n;
  }
  if (added) await db.prepare("UPDATE popularity_callers SET queued = queued + ? WHERE marker = ?").bind(added, caller.marker).run();

  // Per source: fresh, stale, pending or unavailable, with codes, and when to ask again.
  answer.sources = {};
  let retry = 0;
  for (const source of SOURCES) {
    const sum = summary[source];
    const st = states[source] || {};
    const paused = st.paused_until > now;
    if (!usable[source]) sum.reasons.add("no_key");
    else if (paused && st.reason) sum.reasons.add(st.reason);
    const asked = [...sum.states].filter((s) => s !== "skipped");
    let state;
    if (sum.states.has("pending")) state = usable[source] && !(paused && st.reason !== "rate_limited" && st.reason !== "failing") ? "pending" : "unavailable";
    else if (sum.states.has("stale")) state = "stale";
    else if (asked.length) state = "fresh";
    else state = "unavailable";
    const out = { state, credit: CREDITS[source] };
    if (sum.reasons.size) out.reasons = [...sum.reasons].sort();
    if (sum.oldest !== null) out.retrieved_at = iso(sum.oldest);
    answer.sources[source] = out;
    if (usable[source] && (state === "pending" || state === "stale")) {
      const perMinute = setting(env, source === "lastfm" ? "LASTFM_CALLS_PER_MINUTE" : "LISTENBRAINZ_CALLS_PER_MINUTE")
        * (source === "listenbrainz" ? LISTENBRAINZ_ENTRIES_PER_CALL : 1);
      const ahead = (st.queued || 0) + added;
      retry = Math.max(retry, 60, Math.ceil(ahead / perMinute) * 60, paused ? st.paused_until - now : 0, busy ? nextHour : 0);
    }
  }
  const { kind: shownKind, sources, ...parts } = answer;
  const wait = retry ? Math.min(retry, 86400) : null;
  const ordered = { kind: shownKind, ...(wait ? { retry_after_s: wait } : {}), sources, ...parts };
  return { status: 200, body: ordered, headers: wait ? { "retry-after": String(wait) } : {} };
}

// ---------------------------------------------------------------- collection

async function lease(db, source, now) {
  const result = await db
    .prepare("UPDATE popularity_sources SET running_until = ? WHERE source = ? AND running_until <= ? AND paused_until <= ?")
    .bind(now + 55, source, now, now)
    .run();
  return result.meta.changes === 1;
}

async function pause(db, source, seconds, reason, now, failed = false) {
  await db
    .prepare(`UPDATE popularity_sources SET paused_until = MAX(paused_until, ?), reason = ?, failures = failures + ? WHERE source = ?`)
    .bind(now + Math.max(1, Math.ceil(seconds)), reason, failed ? 1 : 0, source)
    .run();
  log({ source, event: "paused", reason, seconds: Math.ceil(seconds) });
}

/** Stores the result of a read. An old value is replaced only by a successful read. */
async function settle(db, source, row, result, now) {
  const table = TABLES[source];
  if (result.status === "ok" || (result.status === "not_found" && (row.value === null || row.value === undefined))) {
    const value = result.status === "ok" ? JSON.stringify(result.value) : null;
    await db
      .prepare(`UPDATE ${table} SET value = ?, fetched_at = ?, queued_at = NULL, attempts = 0, next_attempt_at = 0 WHERE key = ?`)
      .bind(value, result.fetchedAt ?? now, row.key)
      .run();
    return 1;
  }
  if (result.status === "not_found" || result.status === "skip") {
    // The source no longer knows what it knew: the old value stays, asked again in a week at the earliest.
    await db.prepare(`UPDATE ${table} SET queued_at = NULL, attempts = 0, next_attempt_at = ? WHERE key = ?`).bind(now + 7 * 86400, row.key).run();
    return 1;
  }
  const attempts = (row.attempts || 0) + 1;
  if (attempts >= GIVE_UP_ATTEMPTS) {
    await db.prepare(`UPDATE ${table} SET queued_at = NULL, attempts = 0, next_attempt_at = ? WHERE key = ?`).bind(now + 86400, row.key).run();
    return 1;
  }
  await db.prepare(`UPDATE ${table} SET attempts = ?, next_attempt_at = ? WHERE key = ?`).bind(attempts, now + backoff(attempts), row.key).run();
  return 0;
}

/** Handles a failure of the source itself. True when the run must stop. */
async function failure(db, source, result, now, failures) {
  if (result.status === "refused") {
    await pause(db, source, source === "lastfm" && result.reason !== "refused" ? KEY_PAUSE : REFUSAL_PAUSE, result.reason, now);
    return true;
  }
  if (result.status === "limited") {
    await pause(db, source, Math.max(result.retryAfter || 0, backoff(failures)), "rate_limited", now, true);
    return true;
  }
  if (result.status === "failed") {
    await pause(db, source, backoff(failures), "failing", now, true);
    return true;
  }
  return false;
}

async function dueRows(db, source, now, limit) {
  const { results } = await db
    .prepare(`SELECT key, request, value, fetched_at, attempts FROM ${TABLES[source]}
              WHERE queued_at IS NOT NULL AND next_attempt_at <= ? ORDER BY priority, queued_at LIMIT ?`)
    .bind(now, limit)
    .all();
  return results;
}

function pacer(budget, { sleep, clock, deadline }) {
  const interval = Math.floor(RUN_MS / budget);
  let calls = 0;
  return async (fn) => {
    if (calls >= budget || clock() > deadline) return { status: "budget" };
    if (calls > 0) await sleep(interval);
    calls += 1;
    return fn();
  };
}

async function collectLastfm(env, now, options) {
  const db = env.DB;
  const key = env.LASTFM_API_KEY;
  if (!key || !(await lease(db, "lastfm", now))) return;
  let done = 0;
  try {
    const budget = setting(env, "LASTFM_CALLS_PER_MINUTE");
    const paced = pacer(budget, options);
    const call = (params) => paced(() => callLastfm(params, { key, fetchImpl: options.fetchImpl, userAgent: USER_AGENT }));
    const { failures } = await db.prepare("SELECT failures FROM popularity_sources WHERE source = 'lastfm'").first();
    let succeeded = false;
    const chart = charts();
    for (const row of await dueRows(db, "lastfm", now, budget)) {
      const kind = row.key.split("|")[0];
      const request = JSON.parse(row.request);
      let result = null;
      if (kind === "track.info" && request.top) {
        const top = await db.prepare("SELECT value, fetched_at FROM lastfm_entries WHERE key = ?").bind(request.top).first();
        const index = top && now - top.fetched_at <= REFRESH_AGE ? chart(request.top, top) : null;
        const found = index && fromTopTracks(index, request.title);
        if (found) result = { status: "ok", value: found, fetchedAt: top.fetched_at };
      }
      result ??= await readLastfm(kind, request, call);
      if (result.status === "budget") break;
      if (await failure(db, "lastfm", result, now, failures)) {
        if (result.status === "failed") await settle(db, "lastfm", row, result, now);
        break;
      }
      done += await settle(db, "lastfm", row, result, now);
      succeeded = true;
    }
    if (succeeded && failures) await db.prepare("UPDATE popularity_sources SET failures = 0 WHERE source = 'lastfm'").run();
  } finally {
    await db.prepare("UPDATE popularity_sources SET running_until = 0, queued = MAX(0, queued - ?) WHERE source = 'lastfm'").bind(done).run();
  }
}

async function collectListenbrainz(env, now, options) {
  const db = env.DB;
  if (!(await lease(db, "listenbrainz", now))) return;
  let done = 0;
  try {
    const token = env.LISTENBRAINZ_TOKEN || "";
    const algorithm = /^[A-Za-z0-9_]{1,200}$/.test(env.LISTENBRAINZ_SIMILAR_ALGORITHM || "") ? env.LISTENBRAINZ_SIMILAR_ALGORITHM : DEFAULT_SIMILAR_ALGORITHM;
    const budget = setting(env, "LISTENBRAINZ_CALLS_PER_MINUTE");
    const paced = pacer(budget, options);
    const call = (url, init = {}) => paced(() => callListenbrainz(url, { ...init, token, fetchImpl: options.fetchImpl, userAgent: USER_AGENT }));
    const { failures } = await db.prepare("SELECT failures FROM popularity_sources WHERE source = 'listenbrainz'").first();
    const rows = await dueRows(db, "listenbrainz", now, budget * BATCH);
    const handled = new Set();
    let succeeded = false;
    for (const row of rows) {
      if (handled.has(row.key)) continue;
      const kind = row.key.split("|")[0];
      let group = [row];
      let result;
      let values;
      if (BATCHED[kind] || kind === "artist.tags") {
        const size = BATCHED[kind] ? BATCH : TAG_BATCH;
        group = rows.filter((r) => !handled.has(r.key) && r.key.split("|")[0] === kind).slice(0, size);
        const ids = group.map((r) => r.key.split("|")[1]);
        if (BATCHED[kind]) {
          const [path, field] = BATCHED[kind];
          result = await call(`${API}${path}`, { method: "POST", body: { [field]: ids } });
          if (result.status === "ok") values = parseBatch(kind, result.json);
        } else {
          result = await call(`${API}/1/metadata/artist/?${new URLSearchParams({ artist_mbids: ids.join(","), inc: "tag" })}`);
          if (result.status === "ok") values = parseTags(result.json);
        }
      } else if (NEEDS_TOKEN.has(kind) && !token) {
        result = { status: "skip" };
      } else {
        const id = row.key.split("|")[1];
        const url = singleUrl(kind, id, algorithm);
        result = url ? await call(url) : { status: "skip" };
        if (result.status === "ok") values = new Map([[id, parseSingle(kind, result.json, id)]]);
      }
      if (result.status === "budget") break;
      if (await failure(db, "listenbrainz", result, now, failures)) {
        if (result.status === "failed") for (const r of group) await settle(db, "listenbrainz", r, result, now);
        break;
      }
      for (const r of group) {
        handled.add(r.key);
        const value = values?.get(r.key.split("|")[1]);
        const outcome = result.status === "skip" ? result : value ? { status: "ok", value } : { status: "not_found" };
        done += await settle(db, "listenbrainz", r, outcome, now);
      }
      succeeded = true;
      if (result.rate && result.rate.remaining === 0) {
        await pause(db, "listenbrainz", Math.max(1, result.rate.resetIn), "rate_limited", now);
        break;
      }
    }
    if (succeeded && failures) await db.prepare("UPDATE popularity_sources SET failures = 0 WHERE source = 'listenbrainz'").run();
  } finally {
    await db.prepare("UPDATE popularity_sources SET running_until = 0, queued = MAX(0, queued - ?) WHERE source = 'listenbrainz'").bind(done).run();
  }
}

/**
 * Reads what is queued, both sources side by side, for about 50 seconds at most.
 * Called by the scheduled run of every minute.
 */
export async function collectPopularity(env, now, {
  fetchImpl = fetch,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  clock = () => Date.now(),
} = {}) {
  const db = env.DB;
  await db.batch([
    db.prepare("DELETE FROM popularity_callers WHERE hour < ?").bind(Math.floor(now / 3600)),
    db.prepare("DELETE FROM popularity_secrets WHERE day < ?").bind(iso(now).slice(0, 10)),
  ]);
  const options = { fetchImpl, sleep, clock, deadline: clock() + RUN_MS };
  const run = async (source, collect) => {
    try {
      await collect(env, now, options);
    } catch (error) {
      log({ source, event: "error", name: error?.name || "Error" });
      await db.prepare("UPDATE popularity_sources SET running_until = 0 WHERE source = ?").bind(source).run();
    }
  };
  await Promise.all([run("lastfm", collectLastfm), run("listenbrainz", collectListenbrainz)]);
}

/** Daily: the queue counters, recounted. */
export async function recountPopularityQueue(db) {
  for (const source of SOURCES) {
    await db
      .prepare(`UPDATE popularity_sources SET queued = (SELECT COUNT(*) FROM ${TABLES[source]} WHERE queued_at IS NOT NULL) WHERE source = ?`)
      .bind(source)
      .run();
  }
}
