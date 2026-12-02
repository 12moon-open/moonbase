import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { afterEach, beforeEach, test } from "node:test";
import { handle } from "../src/index.js";
import {
  MAX_TRACKS, REFRESH_AGE, collectPopularity, recountPopularityQueue, validateAlbumRequest, validateArtistRequest,
} from "../src/popularity.js";
import { makeDb } from "./d1.js";
import { NOW } from "./helpers.js";

const LASTFM_KEY = "lfm-secret-0123456789abcdef0123456789";
const LB_TOKEN = "lb-secret-fedcba9876543210fedcba9876";
const NIN = "b7ffd2af-418f-4be2-bdd1-22f8b48613da";
const RG = "1f9b1eb2-0d74-3b3e-a3b4-2f0d3d0b0b21";
const CLOSER = "13dd61c7-ce73-4e97-9f0c-9f0e53144411";
const HURT = "22ad712e-ce73-4e97-9f0c-9f0e53144411";

let env;
let logs;
const original = { log: console.log, error: console.error, warn: console.warn };
beforeEach(() => {
  env = { DB: makeDb(), READ_ONLY: "false", LASTFM_API_KEY: LASTFM_KEY, LISTENBRAINZ_TOKEN: LB_TOKEN };
  logs = [];
  for (const name of ["log", "error", "warn"]) console[name] = (...args) => logs.push(args.map(String).join(" "));
});
afterEach(() => Object.assign(console, original));

const ask = async (kind, body, { now = NOW, ip = "203.0.113.9" } = {}) => {
  const response = await handle(new Request(`https://api.12moon.app/v1/popularity/${kind}`, {
    method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": ip }, body: JSON.stringify(body),
  }), env, now);
  return { status: response.status, headers: response.headers, body: await response.json(), text: null };
};

const artistBody = { artist: { name: "Nine Inch Nails", mbid: NIN } };
const albumBody = {
  album: { title: "The Downward Spiral", artist: { name: "Nine Inch Nails", mbid: NIN }, release_group_mbid: RG },
  tracks: [{ title: "Closer", recording_mbid: CLOSER }, { title: "Hurt", recording_mbid: HURT }, { title: "Mr. Self Destruct" }],
};

const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

const LASTFM = {
  "artist.getInfo": (p) => json({ artist: {
    name: "Nine Inch Nails", mbid: NIN, url: "https://www.last.fm/music/Nine+Inch+Nails",
    stats: { listeners: "2900000", playcount: "150000000" }, tags: { tag: [{ name: "industrial" }, { name: "rock" }] },
    bio: p.get("lang")
      ? { published: "01 Jan 2010, 00:00", summary: `Bio ${p.get("lang")} <a href="https://www.last.fm/music/Nine+Inch+Nails">Read more on Last.fm</a>`, content: `Bio ${p.get("lang")} in full.\n\nUser-contributed text is available under the Creative Commons By-SA License; additional terms may apply.` }
      : { summary: "A biography that must never be kept", content: "A biography that must never be kept" },
  } }),
  "artist.getTopTracks": () => json({ toptracks: { "@attr": { artist: "Nine Inch Nails" }, track: [
    { name: "Closer", url: "https://www.last.fm/music/Nine+Inch+Nails/_/Closer", listeners: "1200000", playcount: "9000000" },
    { name: "Hurt", url: "https://www.last.fm/music/Nine+Inch+Nails/_/Hurt", listeners: "1100000", playcount: "8000000" },
  ] } }),
  "artist.getTopAlbums": () => json({ topalbums: { "@attr": { artist: "Nine Inch Nails" }, album: [
    { name: "The Downward Spiral", playcount: "30000000", url: "https://www.last.fm/music/Nine+Inch+Nails/The+Downward+Spiral" },
    { name: "(null)", playcount: "5" },
  ] } }),
  "artist.getSimilar": () => json({ similarartists: { "@attr": { artist: "Nine Inch Nails" }, artist: [{ name: "Marilyn Manson", match: "1", mbid: "" }] } }),
  "album.getInfo": (p) => json({ album: {
    name: "The Downward Spiral", artist: "Nine Inch Nails", url: "https://www.last.fm/music/Nine+Inch+Nails/The+Downward+Spiral",
    listeners: "900000", playcount: "30000000", tags: "",
    wiki: p.get("lang") ? { summary: `Wiki ${p.get("lang")}`, content: `Wiki ${p.get("lang")} in full.` } : { content: "A wiki that must never be kept" },
  } }),
  "track.getInfo": (p) => json({ track: { name: p.get("track"), artist: { name: "Nine Inch Nails" }, listeners: "300000", playcount: "1500000" } }),
};

const LISTENBRAINZ = (url, init) => {
  const path = url.pathname;
  const body = init.body ? JSON.parse(init.body) : null;
  if (path === "/1/popularity/recording") return json(body.recording_mbids.map((m) => ({ recording_mbid: m, total_listen_count: m === CLOSER ? 1511044 : null, total_user_count: m === CLOSER ? 141636 : null })), 200, { "x-ratelimit-remaining": "29", "x-ratelimit-reset-in": "9" });
  if (path === "/1/popularity/release-group") return json(body.release_group_mbids.map((m) => ({ release_group_mbid: m, total_listen_count: 4000000, total_user_count: 200000 })));
  if (path === "/1/popularity/artist") return json(body.artist_mbids.map((m) => ({ artist_mbid: m, total_listen_count: 53916929, total_user_count: 289853 })));
  if (path === "/1/metadata/artist/") return json(url.searchParams.get("artist_mbids").split(",").map((m) => ({ artist_mbid: m, tag: { artist: [{ tag: "industrial rock", count: 9 }, { tag: "electro-industrial", count: 6 }] } })));
  if (path.startsWith("/1/popularity/top-recordings-for-artist/")) {
    if (!init.headers.Authorization) return json({ code: 401 }, 401);
    return json([{ recording_mbid: CLOSER, recording_name: "Closer", release_name: "The Downward Spiral", total_listen_count: 1380798, total_user_count: 129454 }]);
  }
  if (path.startsWith("/1/popularity/top-release-groups-for-artist/")) {
    if (!init.headers.Authorization) return json({ code: 401 }, 401);
    return json([{ release_group_mbid: RG, release_group: { name: "The Downward Spiral", type: "Album", date: "1994-03-08" }, total_listen_count: 4000000, total_user_count: 200000 }]);
  }
  if (path === "/similar-artists/json") return json([{ artist_mbid: "a74b1b7f-71a5-4011-9441-d0b5e4122711", name: "Radiohead", score: 6913, reference_mbid: NIN }]);
  return json({}, 404);
};

/** A stand-in for both services. `override(url, init)` may answer first. */
function services(override = () => null) {
  const calls = [];
  const fetchImpl = async (raw, init = {}) => {
    const url = new URL(raw);
    calls.push({ raw, url, init, source: url.host === "ws.audioscrobbler.com" ? "lastfm" : "listenbrainz" });
    const special = await override(url, init);
    if (special) return special;
    if (url.host === "ws.audioscrobbler.com") return LASTFM[url.searchParams.get("method")](url.searchParams);
    return LISTENBRAINZ(url, init);
  };
  return { calls, fetchImpl, count: (source) => calls.filter((c) => c.source === source).length };
}

const collect = (svc, now = NOW) => collectPopularity(env, now, { fetchImpl: svc.fetchImpl, sleep: async () => {}, clock: () => 0 });
const dump = () => ["lastfm_entries", "listenbrainz_entries", "popularity_sources", "popularity_callers", "popularity_secrets"]
  .map((t) => JSON.stringify(env.DB.raw.prepare(`SELECT * FROM ${t}`).all())).join("\n");

const cases = (kind, schema) => {
  const dir = new URL(`../../contract/v1/cases/${kind}/`, import.meta.url);
  return readdirSync(dir).filter((n) => n.endsWith(".json")).map((n) => [n, JSON.parse(readFileSync(new URL(n, dir), "utf8"))])
    .filter(([, c]) => c.schema === schema);
};

test("contract cases for popularity requests", () => {
  for (const [schema, check] of [["popularity-artist-request", validateArtistRequest], ["popularity-album-request", validateAlbumRequest]]) {
    const valid = cases("valid", schema);
    const invalid = cases("invalid", schema);
    assert.ok(valid.length >= 1 && invalid.length >= 3, schema);
    for (const [name, c] of valid) assert.equal(check(c.input), null, name);
    for (const [name, c] of invalid) assert.notEqual(check(c.input), null, name);
  }
});

test("a first artist request answers at once, pending, and the scheduled run fills it from both sources", async () => {
  const first = await ask("artist", artistBody);
  assert.equal(first.status, 200);
  assert.equal(first.body.sources.lastfm.state, "pending");
  assert.equal(first.body.sources.listenbrainz.state, "pending");
  assert.ok(first.body.retry_after_s >= 60);
  assert.equal(first.headers.get("cache-control"), "no-store");

  const svc = services();
  await collect(svc);
  const second = (await ask("artist", artistBody)).body;
  assert.equal(second.sources.lastfm.state, "fresh");
  assert.equal(second.sources.listenbrainz.state, "fresh");
  assert.equal(second.retry_after_s, undefined);
  assert.deepEqual(second.sources.lastfm.credit, { name: "Last.fm", url: "https://www.last.fm" });
  assert.deepEqual(second.sources.listenbrainz.credit, { name: "ListenBrainz", url: "https://listenbrainz.org", license: "CC0-1.0" });
  assert.equal(second.stats.lastfm.listeners, 2900000);
  assert.equal(second.stats.lastfm.plays, 150000000);
  assert.equal(second.stats.listenbrainz.listeners, 289853);
  assert.deepEqual(second.tags.lastfm.tags, ["industrial", "rock"]);
  assert.equal(second.tags.listenbrainz.tags[0].name, "industrial rock");
  assert.equal(second.top_tracks.lastfm.items[0].title, "Closer");
  assert.equal(second.top_tracks.listenbrainz.items[0].recording_mbid, CLOSER);
  assert.deepEqual(second.top_albums.lastfm.items.map((a) => a.title), ["The Downward Spiral"]);
  assert.equal(second.top_albums.listenbrainz.items[0].date, "1994-03-08");
  assert.equal(second.similar.lastfm.items[0].name, "Marilyn Manson");
  assert.equal(second.similar.listenbrainz.items[0].name, "Radiohead");
  assert.equal(second.stats.lastfm.retrieved_at, "2027-01-15T08:00:00Z");
  // Never added up; without a language, never a text.
  assert.ok(!JSON.stringify(second).includes("biography"));
  assert.ok(!dump().includes("biography"));
  // One call per Last.fm method: asked by MusicBrainz id, answered about the same artist.
  assert.equal(svc.count("lastfm"), 4);
  assert.ok(svc.calls.filter((c) => c.source === "lastfm").every((c) => c.url.searchParams.get("mbid") === NIN));
});

test("an album: tracks in the artist's chart need no track.getInfo, the others do", async () => {
  await ask("album", albumBody);
  const svc = services();
  await collect(svc);
  const methods = svc.calls.filter((c) => c.source === "lastfm").map((c) => c.url.searchParams.get("method"));
  assert.deepEqual(methods.sort(), ["album.getInfo", "artist.getTopTracks", "track.getInfo"]);
  const album = (await ask("album", albumBody)).body;
  assert.equal(album.kind, "album");
  assert.equal(album.album.lastfm.listeners, 900000);
  assert.deepEqual(album.album.lastfm.tags, []);
  assert.equal(album.album.listenbrainz.by, "release_group");
  assert.equal(album.tracks.length, 3);
  assert.equal(album.tracks[0].lastfm.listeners, 1200000);
  assert.equal(album.tracks[0].listenbrainz.listeners, 141636);
  assert.deepEqual(album.tracks[1].listenbrainz, { found: false, retrieved_at: "2027-01-15T08:00:00Z" });
  assert.equal(album.tracks[2].lastfm.listeners, 300000);
  assert.equal(album.tracks[2].listenbrainz, undefined);
  assert.deepEqual(album.sources.listenbrainz.reasons, ["no_mbid"]);
  assert.ok(!dump().includes("wiki"));
  // ListenBrainz: one lot for the recordings, one for the release group.
  assert.equal(svc.count("listenbrainz"), 2);
});

test("the same album from two addresses costs one call per source", async () => {
  const small = { album: albumBody.album, tracks: [{ title: "Closer", recording_mbid: CLOSER }] };
  await ask("album", small, { ip: "203.0.113.9" });
  await ask("album", small, { ip: "198.51.100.7" });
  const svc = services();
  await collect(svc);
  await collect(svc, NOW + 60);
  assert.equal(svc.calls.filter((c) => c.url.searchParams.get("method") === "album.getInfo").length, 1);
  assert.equal(svc.calls.filter((c) => c.url.pathname === "/1/popularity/release-group").length, 1);
  assert.equal(svc.calls.filter((c) => c.url.pathname === "/1/popularity/recording").length, 1);
  const again = (await ask("album", small, { ip: "192.0.2.1" })).body;
  assert.equal(again.sources.lastfm.state, "fresh");
});

test("a value older than 30 days is asked again, and the old one served until a new read succeeds", async () => {
  await ask("artist", artistBody);
  await collect(services());
  const later = NOW + REFRESH_AGE + 3600;
  const stale = (await ask("artist", artistBody, { now: later })).body;
  assert.equal(stale.sources.lastfm.state, "stale");
  assert.equal(stale.stats.lastfm.listeners, 2900000);
  assert.equal(stale.stats.lastfm.retrieved_at, "2027-01-15T08:00:00Z");
  assert.ok(stale.retry_after_s >= 60);

  // Last.fm fails: nothing is replaced, nothing erased.
  const down = services((url) => (url.host === "ws.audioscrobbler.com" ? new Response("oops", { status: 503 }) : null));
  await collect(down, later);
  const still = (await ask("artist", artistBody, { now: later + 60 })).body;
  assert.equal(still.stats.lastfm.listeners, 2900000);
  assert.equal(still.sources.lastfm.state, "stale");

  // Once the pause is over, a successful read replaces it.
  const up = services((url) => (url.searchParams.get("method") === "artist.getInfo"
    ? json({ artist: { name: "Nine Inch Nails", mbid: NIN, stats: { listeners: "3000000", playcount: "160000000" } } }) : null));
  for (let t = later + 120; t < later + 3 * 3600; t += 600) await collect(up, t);
  const fresh = (await ask("artist", artistBody, { now: later + 3 * 3600 })).body;
  assert.equal(fresh.stats.lastfm.listeners, 3000000);
  assert.equal(fresh.sources.lastfm.state, "fresh");
});

test("Last.fm down: the album leaves with ListenBrainz", async () => {
  await ask("album", albumBody);
  const svc = services((url) => (url.host === "ws.audioscrobbler.com" ? new Response("bad gateway", { status: 502 }) : null));
  await collect(svc);
  assert.equal(svc.count("lastfm"), 1); // The first failure stops Last.fm for this run.
  const answer = (await ask("album", albumBody, { now: NOW + 30 })).body;
  assert.equal(answer.sources.listenbrainz.state, "fresh");
  assert.equal(answer.album.listenbrainz.listeners, 200000);
  assert.equal(answer.sources.lastfm.state, "pending");
  assert.deepEqual(answer.sources.lastfm.reasons, ["failing"]);
  assert.equal(answer.album.lastfm, undefined);
  const source = env.DB.raw.prepare("SELECT * FROM popularity_sources WHERE source = 'lastfm'").get();
  assert.equal(source.failures, 1);
  assert.ok(source.paused_until > NOW);
});

test("without a Last.fm key, Last.fm is unavailable and ListenBrainz answers", async () => {
  delete env.LASTFM_API_KEY;
  await ask("artist", artistBody);
  const svc = services();
  await collect(svc);
  assert.equal(svc.count("lastfm"), 0);
  const answer = (await ask("artist", artistBody)).body;
  assert.equal(answer.sources.lastfm.state, "unavailable");
  assert.deepEqual(answer.sources.lastfm.reasons, ["no_key"]);
  assert.equal(answer.sources.listenbrainz.state, "fresh");
  assert.equal(env.DB.raw.prepare("SELECT COUNT(*) AS n FROM lastfm_entries").get().n, 0);
});

test("without a ListenBrainz token, the reads that need one are left out", async () => {
  delete env.LISTENBRAINZ_TOKEN;
  await ask("artist", artistBody);
  const svc = services();
  await collect(svc);
  assert.ok(!svc.calls.some((c) => c.url.pathname.includes("top-recordings")));
  const answer = (await ask("artist", artistBody)).body;
  assert.equal(answer.sources.listenbrainz.state, "fresh");
  assert.deepEqual(answer.sources.listenbrainz.reasons, ["no_token"]);
  assert.equal(answer.top_tracks.listenbrainz, undefined);
  assert.equal(answer.stats.listenbrainz.listeners, 289853);
});

test("without a MusicBrainz id, ListenBrainz is not asked", async () => {
  const answer = (await ask("artist", { artist: { name: "Some Local Band" } })).body;
  assert.equal(answer.sources.listenbrainz.state, "unavailable");
  assert.deepEqual(answer.sources.listenbrainz.reasons, ["no_mbid"]);
  assert.equal(env.DB.raw.prepare("SELECT COUNT(*) AS n FROM listenbrainz_entries").get().n, 0);
});

test("Last.fm error 29 and a ListenBrainz 429 make each source back off", async () => {
  await ask("artist", artistBody);
  const svc = services((url) => {
    if (url.host === "ws.audioscrobbler.com") return json({ error: 29, message: "Rate limit exceeded" });
    return new Response("{}", { status: 429, headers: { "retry-after": "120" } });
  });
  await collect(svc);
  assert.equal(svc.count("lastfm"), 1);
  assert.equal(svc.count("listenbrainz"), 1);
  const rows = Object.fromEntries(env.DB.raw.prepare("SELECT * FROM popularity_sources").all().map((r) => [r.source, r]));
  assert.equal(rows.lastfm.reason, "rate_limited");
  assert.ok(rows.lastfm.paused_until >= NOW + 60);
  assert.equal(rows.listenbrainz.reason, "rate_limited");
  assert.equal(rows.listenbrainz.paused_until, NOW + 120);
  // While paused, nothing is called.
  await collect(svc, NOW + 30);
  assert.equal(svc.calls.length, 2);
  // The pause grows with repeated failures.
  await collect(svc, NOW + 4000);
  const again = env.DB.raw.prepare("SELECT * FROM popularity_sources WHERE source = 'lastfm'").get();
  assert.ok(again.paused_until - (NOW + 4000) > rows.lastfm.paused_until - NOW);
});

test("ListenBrainz rate headers are obeyed: no remaining call stops the run until the window resets", async () => {
  await ask("artist", artistBody);
  const svc = services((url) => (url.host === "api.listenbrainz.org" && url.pathname === "/1/popularity/artist"
    ? json([{ artist_mbid: NIN, total_listen_count: 1, total_user_count: 1 }], 200, { "x-ratelimit-remaining": "0", "x-ratelimit-reset-in": "7" }) : null));
  await collect(svc);
  assert.equal(svc.count("listenbrainz"), 1);
  const row = env.DB.raw.prepare("SELECT * FROM popularity_sources WHERE source = 'listenbrainz'").get();
  assert.equal(row.paused_until, NOW + 7);
});

test("Last.fm error 33 pauses Last.fm for long; a ListenBrainz 401 pauses ListenBrainz", async () => {
  await ask("artist", artistBody);
  const svc = services((url) => {
    if (url.host === "ws.audioscrobbler.com") return json({ error: 33, message: "Pro Required" }, 403);
    if (url.pathname.includes("top-recordings")) return json({ code: 401 }, 401);
    return null;
  });
  await collect(svc);
  const rows = Object.fromEntries(env.DB.raw.prepare("SELECT * FROM popularity_sources").all().map((r) => [r.source, r]));
  assert.equal(rows.lastfm.reason, "pro_required");
  assert.equal(rows.lastfm.paused_until, NOW + 6 * 3600);
  assert.equal(rows.listenbrainz.reason, "refused");
  assert.equal(rows.listenbrainz.paused_until, NOW + 24 * 3600);
  const answer = (await ask("artist", artistBody, { now: NOW + 60 })).body;
  assert.equal(answer.sources.lastfm.state, "unavailable");
  assert.deepEqual(answer.sources.lastfm.reasons, ["pro_required"]);
  assert.equal(answer.sources.listenbrainz.state, "unavailable");
  assert.equal(answer.stats.listenbrainz.listeners, 289853); // Read before the refusal, still served.
  const before = svc.calls.length;
  await collect(svc, NOW + 3600);
  assert.equal(svc.calls.length, before);
});

test("an answer about another artist is refused", async () => {
  await ask("artist", { artist: { name: "Low" } });
  const svc = services((url) => (url.searchParams.get("method") === "artist.getInfo"
    ? json({ artist: { name: "Lowell", stats: { listeners: "1", playcount: "1" } } }) : null));
  await collect(svc);
  const answer = (await ask("artist", { artist: { name: "Low" } })).body;
  assert.equal(answer.stats.lastfm.found, false);
  const byName = svc.calls.find((c) => c.url.searchParams.get("method") === "artist.getInfo");
  assert.equal(byName.url.searchParams.get("autocorrect"), "0");
});

test("no secret in an answer, a log, the database or a URL other than Last.fm's own", async () => {
  await ask("album", albumBody);
  await ask("artist", artistBody);
  const svc = services((url) => (url.searchParams.get("method") === "album.getInfo" ? json({ error: 10, message: "Invalid API key" }) : null));
  await collect(svc);
  await collect(services(() => new Response("down", { status: 500 })), NOW + 7 * 3600);
  const answers = [await ask("album", albumBody, { now: NOW + 8 * 3600 }), await ask("artist", artistBody, { now: NOW + 8 * 3600 }), await ask("album", { album: 1 })];
  const everything = [JSON.stringify(answers.map((a) => a.body)), logs.join("\n"), dump()].join("\n");
  for (const secret of [LASTFM_KEY, LB_TOKEN]) assert.ok(!everything.includes(secret), "secret leaked");
  assert.ok(logs.length > 0);
  for (const c of svc.calls) {
    if (c.source === "listenbrainz") {
      assert.ok(!c.raw.includes(LB_TOKEN) && !c.raw.includes(LASTFM_KEY));
      assert.equal(c.init.headers.Authorization === `Token ${LB_TOKEN}`, c.url.host === "api.listenbrainz.org");
    } else {
      assert.ok(!c.raw.includes(LB_TOKEN));
    }
    assert.match(c.init.headers["User-Agent"], /^12moon-api\/[0-9.]+ \(\+https:\/\/12moon\.app\)$/);
  }
});

test("requests are limited per address, without keeping the address", async () => {
  env.POPULARITY_REQUESTS_PER_HOUR = "2";
  assert.equal((await ask("artist", artistBody)).status, 200);
  assert.equal((await ask("artist", artistBody)).status, 200);
  const third = await ask("artist", artistBody);
  assert.equal(third.status, 429);
  assert.equal(third.body.error, "rate_limited");
  assert.ok(Number(third.headers.get("retry-after")) > 0);
  assert.equal((await ask("artist", artistBody, { ip: "198.51.100.7" })).status, 200);
  assert.equal((await ask("artist", artistBody, { now: NOW + 3600 })).status, 200);
  assert.ok(!dump().includes("203.0.113.9") && !dump().includes("198.51.100.7"));
  // Old markers and day secrets go with the scheduled run.
  await collect(services(), NOW + 2 * 86400);
  assert.equal(env.DB.raw.prepare("SELECT COUNT(*) AS n FROM popularity_callers").get().n, 0);
  assert.equal(env.DB.raw.prepare("SELECT COUNT(*) AS n FROM popularity_secrets").get().n, 0);
});

test("the queue is bounded per address and in all", async () => {
  env.POPULARITY_QUEUED_PER_HOUR = "3";
  const many = { album: { title: "Box", artist: { name: "Someone" } }, tracks: Array.from({ length: 10 }, (_, i) => ({ title: `Track ${i}` })) };
  const answer = (await ask("album", many)).body;
  assert.equal(answer.sources.lastfm.state, "pending");
  assert.ok(answer.sources.lastfm.reasons.includes("busy"));
  assert.equal(env.DB.raw.prepare("SELECT COUNT(*) AS n FROM lastfm_entries WHERE queued_at IS NOT NULL").get().n, 3);
  // Artist-level reads go first: the chart that may spare the others.
  assert.ok(env.DB.raw.prepare("SELECT key FROM lastfm_entries").all().some((r) => r.key.startsWith("artist.top_tracks|")));

  delete env.POPULARITY_QUEUED_PER_HOUR;
  env.POPULARITY_QUEUE_MAX = "5";
  await ask("album", many, { ip: "198.51.100.7" });
  assert.equal(env.DB.raw.prepare("SELECT COUNT(*) AS n FROM lastfm_entries WHERE queued_at IS NOT NULL").get().n, 5);
  env.DB.raw.prepare("UPDATE popularity_sources SET queued = 999").run();
  await recountPopularityQueue(env.DB);
  assert.equal(env.DB.raw.prepare("SELECT queued FROM popularity_sources WHERE source = 'lastfm'").get().queued, 5);
});

test("parameters are bounded", async () => {
  const tooMany = { album: { title: "X", artist: { name: "Y" } }, tracks: Array.from({ length: MAX_TRACKS + 1 }, () => ({ title: "t" })) };
  assert.equal((await ask("album", tooMany)).body.error, "too_many_tracks");
  assert.equal((await ask("artist", { artist: { name: "x".repeat(301) } })).status, 422);
  assert.equal((await ask("artist", { artist: { name: "X", mbid: "B7FFD2AF-418F-4BE2-BDD1-22F8B48613DA" } })).status, 422);
  assert.deepEqual((await ask("artist", { artist: { name: "X" }, user: "me" })).body, { error: "unexpected_field", field: "user" });
  assert.equal((await ask("album", { album: { title: "X", artist: { name: "Y" } }, tracks: [{ title: "t", playcount: 3 }] })).status, 422);
  const huge = await handle(new Request("https://api.12moon.app/v1/popularity/album", { method: "POST", body: "x".repeat(70 * 1024) }), env, NOW);
  assert.equal(huge.status, 413);
  const get = await handle(new Request("https://api.12moon.app/v1/popularity/artist"), env, NOW);
  assert.equal(get.status, 405);
});

test("two scheduled runs never call a source at once", async () => {
  await ask("artist", artistBody);
  let release;
  const gate = new Promise((r) => { release = r; });
  const slow = services(async () => { await gate; return null; });
  const first = collect(slow);
  await new Promise((r) => setTimeout(r, 5));
  const other = services();
  await collect(other);
  assert.equal(other.calls.length, 0);
  release();
  await first;
});

test("the private tables are read by the popularity module only, and no export route serves them", async () => {
  const dir = new URL("../src/", import.meta.url);
  for (const name of readdirSync(dir).filter((n) => n.endsWith(".js") && n !== "popularity.js")) {
    const source = readFileSync(new URL(name, dir), "utf8");
    assert.ok(!/lastfm_entries|listenbrainz_entries|popularity_/.test(source), name);
  }
  await ask("artist", artistBody);
  await collect(services());
  for (const path of ["/v1/links/release-matches", "/v1/contributions/stations", "/v1/edits", "/v1/measures/streams"]) {
    const text = await (await handle(new Request(`https://api.12moon.app${path}`), env, NOW)).text();
    assert.ok(!/last\.fm|listeners|Nine Inch Nails/i.test(text), path);
  }
});

test("an artist asked with a language gets Last.fm's biography in it, as given, kept privately", async () => {
  const body = { ...artistBody, lang: "fr" };
  const first = await ask("artist", body);
  assert.equal(first.status, 200);
  // Pending, as every other section: present, empty.
  assert.deepEqual(first.body.text, {});
  const svc = services();
  await collect(svc);
  const infos = svc.calls.filter((c) => c.url.searchParams.get("method") === "artist.getInfo");
  // One read for the counts, without a language, and one for the text, in French.
  assert.deepEqual(infos.map((c) => c.url.searchParams.get("lang")).sort(), ["fr", null]);
  const answer = (await ask("artist", body)).body;
  const text = answer.text.lastfm;
  assert.equal(text.found, true);
  assert.equal(text.lang, "fr");
  assert.equal(text.license, "CC-BY-SA");
  assert.equal(text.url, "https://www.last.fm/music/Nine+Inch+Nails");
  assert.equal(text.published, "01 Jan 2010, 00:00");
  assert.match(text.summary, /^Bio fr <a href=/);
  assert.match(text.content, /^Bio fr in full\.\n\nUser-contributed text is available under the Creative Commons By-SA License/);
  assert.equal(answer.stats.lastfm.listeners, 2900000);
  assert.equal(answer.sources.lastfm.state, "fresh");
  // Another language is another read; an answer without a language has no text.
  assert.equal((await ask("artist", { ...artistBody, lang: "de" })).body.text.lastfm, undefined);
  assert.equal((await ask("artist", artistBody)).body.text, undefined);
  // Kept in the private store only: no export route serves it.
  assert.ok(dump().includes("Bio fr in full"));
  for (const path of ["/v1/links/release-matches", "/v1/contributions/stations", "/v1/edits", "/v1/measures/streams"]) {
    const served = await (await handle(new Request(`https://api.12moon.app${path}`), env, NOW)).text();
    assert.ok(!/Bio fr|Creative Commons/i.test(served), path);
  }
});

test("an album asked with a language gets its Last.fm wiki; an old text stays served while Last.fm fails", async () => {
  const body = { ...albumBody, lang: "fr" };
  await ask("album", body);
  await collect(services());
  const text = (await ask("album", body)).body.text.lastfm;
  assert.equal(text.content, "Wiki fr in full.");
  assert.equal(text.summary, "Wiki fr");
  assert.equal(text.url, "https://www.last.fm/music/Nine+Inch+Nails/The+Downward+Spiral");
  const later = NOW + REFRESH_AGE + 60;
  const stale = (await ask("album", body, { now: later })).body;
  assert.equal(stale.sources.lastfm.state, "stale");
  assert.equal(stale.text.lastfm.content, "Wiki fr in full.");
  await collect(services(() => json({}, 500)), later);
  assert.equal((await ask("album", body, { now: later })).body.text.lastfm.content, "Wiki fr in full.");
});

test("an artist without a biography in the language asked: found, with no text", async () => {
  const body = { ...artistBody, lang: "fr" };
  await ask("artist", body);
  await collect(services((url) => (url.searchParams.get("lang") ? json({ artist: { name: "Nine Inch Nails", mbid: NIN, url: "https://www.last.fm/music/Nine+Inch+Nails", bio: { summary: "", content: "" } } }) : null)));
  const text = (await ask("artist", body)).body.text.lastfm;
  assert.equal(text.found, true);
  assert.equal(text.content, undefined);
  assert.equal(text.summary, undefined);
});

test("a language is two lowercase letters", () => {
  assert.equal(validateArtistRequest({ ...artistBody, lang: "fr" }), null);
  assert.equal(validateAlbumRequest({ ...albumBody, lang: "en" }), null);
  for (const lang of ["FR", "fra", "f", "fr-FR", 3, null, ""]) {
    assert.deepEqual(validateArtistRequest({ ...artistBody, lang }), { error: "invalid_field", field: "lang" }, String(lang));
    assert.deepEqual(validateAlbumRequest({ ...albumBody, lang }), { error: "invalid_field", field: "lang" }, String(lang));
  }
});
