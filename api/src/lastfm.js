// Reads from the Last.fm API for the popularity relay. Only public reading methods, with the
// service's own key (secret LASTFM_API_KEY). Texts (biographies, wikis) are read only when a request
// names a language, kept as Last.fm gives them (user-contributed, CC BY-SA), and never published.
// The key goes in the URL, as Last.fm requires: URLs are never logged nor returned.

export const ENDPOINT = "https://ws.audioscrobbler.com/2.0/";
export const TOP_TRACKS = 500; // One page of an artist's chart, enough to spare most track.getInfo calls.
export const TOP_ALBUMS = 200;
export const SIMILAR = 30;
const TAGS = 10;

// Errors that refuse the key: only the maintainer can lift them, so Last.fm is left alone for long.
export const KEY_ERRORS = { 10: "invalid_key", 26: "key_suspended", 33: "pro_required" };
const NOT_FOUND = 6;
const RATE_LIMITED = 29;

/** Text folded for comparison: no accents, no case, letters and digits only. */
export function fold(text) {
  const folded = String(text ?? "").normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
  const key = folded.replace(/[^\p{L}\p{N}]+/gu, "");
  return key || folded.trim();
}

/** Same artist name, ignoring accents, case, punctuation and a leading "the". */
export function sameName(a, b) {
  const strip = (s) => fold(String(s ?? "").replace(/^\s*the\s+/i, ""));
  return Boolean(a) && Boolean(b) && (fold(a) === fold(b) || strip(a) === strip(b));
}

const number = (v) => {
  const n = typeof v === "number" ? v : /^[0-9]+$/.test(String(v ?? "").trim()) ? Number(String(v).trim()) : NaN;
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
};
const text = (v) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 500) : null);
const mbid = (v) => (typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v.toLowerCase()) ? v.toLowerCase() : null);
// A list may come as an array, a single object, or an empty string.
const list = (v) => (Array.isArray(v) ? v : v && typeof v === "object" ? [v] : []);
// A text as Last.fm gives it, HTML and licence notice included; bounded, never rewritten.
export const MAX_TEXT = 40000;
const longText = (v) => (typeof v === "string" && v.trim() ? v.trim().slice(0, MAX_TEXT) : null);
export const TEXT_LICENSE = "CC-BY-SA";
const lastfmUrl = (v) => (typeof v === "string" && /^https:\/\/www\.last\.fm\//.test(v) ? v.slice(0, 500) : null);

function clean(object) {
  return Object.fromEntries(Object.entries(object).filter(([, v]) => v !== null && v !== undefined));
}

/** The text part of an artist.getInfo (bio) or album.getInfo (wiki) answer, in the language asked. */
function textValue(node, url, lang) {
  return clean({
    lang, url: lastfmUrl(url), summary: longText(node?.summary), content: longText(node?.content),
    published: text(node?.published), license: TEXT_LICENSE,
  });
}

const tags = (node) => list(node?.tag).map((t) => text(t?.name)).filter(Boolean).slice(0, TAGS);

/**
 * One call. Returns { status: "ok", json }, { status: "not_found" }, { status: "refused", reason },
 * { status: "limited", retryAfter } or { status: "failed" }.
 */
export async function callLastfm(params, { key, fetchImpl, userAgent }) {
  const url = `${ENDPOINT}?${new URLSearchParams({ ...params, api_key: key, format: "json" })}`;
  let response;
  let json;
  try {
    response = await fetchImpl(url, { headers: { "User-Agent": userAgent, Accept: "application/json" }, signal: AbortSignal.timeout(10000) });
    json = await response.json().catch(() => null);
  } catch {
    return { status: "failed" };
  }
  const code = json && typeof json === "object" ? Number(json.error) || 0 : 0;
  if (KEY_ERRORS[code]) return { status: "refused", reason: KEY_ERRORS[code] };
  if (code === RATE_LIMITED || response.status === 429) {
    return { status: "limited", retryAfter: Number(response.headers.get("retry-after")) || 0 };
  }
  if (code === NOT_FOUND) return { status: "not_found" };
  if (response.status === 401 || response.status === 403) return { status: "refused", reason: "refused" };
  if (code || !response.ok || !json || typeof json !== "object") return { status: "failed" };
  return { status: "ok", json };
}

const PARSERS = {
  "artist.info": (json) => {
    const a = json.artist;
    if (!a || typeof a !== "object") return null;
    return {
      identity: { name: a.name, mbid: a.mbid },
      value: clean({
        name: text(a.name), mbid: mbid(a.mbid), url: lastfmUrl(a.url),
        listeners: number(a.stats?.listeners), plays: number(a.stats?.playcount), tags: tags(a.tags),
      }),
    };
  },
  "artist.text": (json, request) => {
    const a = json.artist;
    if (!a || typeof a !== "object") return null;
    return { identity: { name: a.name, mbid: a.mbid }, value: textValue(a.bio, a.url, request.lang) };
  },
  "artist.top_tracks": (json) => {
    const top = json.toptracks;
    if (!top || typeof top !== "object") return null;
    const items = list(top.track).filter((t) => text(t?.name)).slice(0, TOP_TRACKS).map((t) => clean({
      title: text(t.name), mbid: mbid(t.mbid), url: lastfmUrl(t.url), listeners: number(t.listeners), plays: number(t.playcount),
    }));
    return { identity: { name: top["@attr"]?.artist }, value: { items } };
  },
  "artist.top_albums": (json) => {
    const top = json.topalbums;
    if (!top || typeof top !== "object") return null;
    // "(null)" gathers the tracks that have no album on Last.fm: not an album.
    const items = list(top.album).filter((a) => text(a?.name) && text(a.name) !== "(null)").slice(0, TOP_ALBUMS).map((a) => clean({
      title: text(a.name), mbid: mbid(a.mbid), url: lastfmUrl(a.url), plays: number(a.playcount),
    }));
    return { identity: { name: top["@attr"]?.artist }, value: { items } };
  },
  "artist.similar": (json) => {
    const similar = json.similarartists;
    if (!similar || typeof similar !== "object") return null;
    const items = list(similar.artist).filter((a) => text(a?.name)).slice(0, SIMILAR).map((a) => {
      const match = Number(a.match);
      return clean({
        name: text(a.name), mbid: mbid(a.mbid), url: lastfmUrl(a.url),
        match: Number.isFinite(match) && match >= 0 && match <= 1 ? Math.round(match * 1000) / 1000 : null,
      });
    });
    return { identity: { name: similar["@attr"]?.artist }, value: { items } };
  },
  "album.info": (json) => {
    const a = json.album;
    if (!a || typeof a !== "object") return null;
    return {
      identity: { name: a.artist },
      value: clean({
        title: text(a.name), artist: text(a.artist), mbid: mbid(a.mbid), url: lastfmUrl(a.url),
        listeners: number(a.listeners), plays: number(a.playcount), tags: tags(a.tags),
      }),
    };
  },
  "album.text": (json, request) => {
    const a = json.album;
    if (!a || typeof a !== "object") return null;
    return { identity: { name: a.artist }, value: textValue(a.wiki, a.url, request.lang) };
  },
  "track.info": (json) => {
    const t = json.track;
    if (!t || typeof t !== "object" || number(t.listeners) === null) return null;
    return {
      identity: { name: t.artist?.name },
      value: clean({ title: text(t.name), artist: text(t.artist?.name), url: lastfmUrl(t.url), listeners: number(t.listeners), plays: number(t.playcount) }),
    };
  },
};

const ARTIST_METHODS = {
  "artist.info": ["artist.getInfo", {}],
  "artist.text": ["artist.getInfo", {}],
  "artist.top_tracks": ["artist.getTopTracks", { limit: String(TOP_TRACKS) }],
  "artist.top_albums": ["artist.getTopAlbums", { limit: String(TOP_ALBUMS) }],
  "artist.similar": ["artist.getSimilar", { limit: String(SIMILAR) }],
};

/** Whether an answer speaks of the expected artist: its id decides when both are known, else the name. */
function isArtist(identity, request) {
  const found = mbid(identity?.mbid);
  if (found && request.mbid) return found === request.mbid;
  return sameName(identity?.name, request.name);
}

/**
 * One read for an entry: { status: "ok", value }, { status: "not_found" } or a failure from callLastfm.
 * An artist is asked by MusicBrainz id, then by its exact name without autocorrection. The artist in the
 * answer must be the one asked for: a lookup by name may land on a namesake.
 */
export async function readLastfm(kind, request, call) {
  const parser = PARSERS[kind];
  if (!parser) return { status: "not_found" };
  const parse = (json) => parser(json, request);
  // Texts are read in the language asked; Last.fm may answer in English when it has none in it.
  const lang = request.lang ? { lang: request.lang } : {};
  if (ARTIST_METHODS[kind]) {
    const [method, base] = ARTIST_METHODS[kind];
    const extra = { ...base, ...lang };
    if (request.mbid) {
      const byId = await call({ method, mbid: request.mbid, ...extra });
      if (byId.status === "ok") {
        const parsed = parse(byId.json);
        if (parsed && isArtist(parsed.identity, request)) return { status: "ok", value: parsed.value };
      } else if (byId.status !== "not_found") {
        return byId;
      }
    }
    const byName = await call({ method, artist: request.name, autocorrect: "0", ...extra });
    if (byName.status !== "ok") return byName;
    const parsed = parse(byName.json);
    return parsed && isArtist(parsed.identity, request) ? { status: "ok", value: parsed.value } : { status: "not_found" };
  }
  if (kind === "album.info" || kind === "album.text") {
    if (request.release_mbid) {
      const byId = await call({ method: "album.getInfo", mbid: request.release_mbid, ...lang });
      if (byId.status === "ok") {
        const parsed = parse(byId.json);
        if (parsed && sameName(parsed.identity.name, request.artist)) return { status: "ok", value: parsed.value };
      } else if (byId.status !== "not_found") {
        return byId;
      }
    }
    // Autocorrection may fix the spelling of the title; the artist must still match.
    const answer = await call({ method: "album.getInfo", artist: request.artist, album: request.title, autocorrect: "1", ...lang });
    if (answer.status !== "ok") return answer;
    const parsed = parse(answer.json);
    return parsed && sameName(parsed.identity.name, request.artist) ? { status: "ok", value: parsed.value } : { status: "not_found" };
  }
  const answer = await call({ method: "track.getInfo", artist: request.artist, track: request.title, autocorrect: "1" });
  if (answer.status !== "ok") return answer;
  const parsed = parse(answer.json);
  return parsed && sameName(parsed.identity.name, request.artist) ? { status: "ok", value: parsed.value } : { status: "not_found" };
}

/** An artist's chart by folded title, the best-known version of each. Built once per answer. */
export function topIndex(top) {
  const index = new Map();
  for (const t of top?.items || []) {
    if (typeof t.listeners !== "number") continue;
    const key = fold(t.title);
    if (!index.has(key) || t.listeners > index.get(key).listeners) {
      index.set(key, clean({ title: t.title, url: t.url, listeners: t.listeners, plays: t.plays ?? null }));
    }
  }
  return index;
}

/** The audience of a title in an artist's chart, or null. Only the exact title counts. */
export function fromTopTracks(index, title) {
  return index.get(fold(title)) || null;
}
