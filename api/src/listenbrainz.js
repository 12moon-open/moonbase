// Reads from ListenBrainz for the popularity relay. Data under CC0. Asked by MusicBrainz id only.
// The service's token (secret LISTENBRAINZ_TOKEN) goes in a header, never in a URL, a log or an answer.

export const API = "https://api.listenbrainz.org";
export const LABS = "https://labs.api.listenbrainz.org";
export const DEFAULT_SIMILAR_ALGORITHM = "session_based_days_7500_session_300_contribution_5_threshold_10_limit_100_filter_True_skip_30";
export const BATCH = 100; // MusicBrainz ids per popularity POST.
export const TAG_BATCH = 20; // Artists per metadata GET, to keep the URL short.
const TOP = 200;
const SIMILAR = 100;
const TAGS = 20;

// Kinds read by lot, with their endpoint and the field of the ids.
export const BATCHED = {
  recording: ["/1/popularity/recording", "recording_mbids", "recording_mbid"],
  release_group: ["/1/popularity/release-group", "release_group_mbids", "release_group_mbid"],
  release: ["/1/popularity/release", "release_mbids", "release_mbid"],
  "artist.popularity": ["/1/popularity/artist", "artist_mbids", "artist_mbid"],
};
// Kinds ListenBrainz serves only with a token (401 without).
export const NEEDS_TOKEN = new Set(["artist.top_recordings", "artist.top_release_groups"]);

const MBID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const count = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : null);
const text = (v) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 500) : null);
const id = (v) => (typeof v === "string" && MBID.test(v) ? v : null);
const clean = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null && v !== undefined));

/**
 * One call. Returns { status: "ok", json, rate }, { status: "not_found" }, { status: "refused", reason },
 * { status: "limited", retryAfter } or { status: "failed" }. `rate` carries the X-RateLimit-* headers.
 */
export async function callListenbrainz(url, { method = "GET", body, token, fetchImpl, userAgent }) {
  const headers = { "User-Agent": userAgent, Accept: "application/json" };
  if (body) headers["Content-Type"] = "application/json";
  if (token && url.startsWith(API)) headers.Authorization = `Token ${token}`;
  let response;
  try {
    response = await fetchImpl(url, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(10000) });
  } catch {
    return { status: "failed" };
  }
  const remaining = response.headers.get("x-ratelimit-remaining");
  const rate = {
    remaining: remaining === null ? null : Number(remaining),
    resetIn: Number(response.headers.get("x-ratelimit-reset-in")) || 0,
  };
  if (response.status === 429) {
    return { status: "limited", retryAfter: Number(response.headers.get("retry-after")) || rate.resetIn || 0 };
  }
  if (response.status === 401 || response.status === 403) return { status: "refused", reason: "refused" };
  if (response.status === 400 || response.status === 404) return { status: "not_found", rate };
  if (!response.ok) return { status: "failed" };
  const json = await response.json().catch(() => undefined);
  return json === undefined ? { status: "failed" } : { status: "ok", json, rate };
}

/** Popularity of many entities at once: Map(mbid -> value or null when unknown). */
export function parseBatch(kind, json) {
  const [, , field] = BATCHED[kind];
  const out = new Map();
  for (const row of Array.isArray(json) ? json : []) {
    const key = id(row?.[field]);
    if (!key) continue;
    const listeners = count(row.total_user_count);
    const plays = count(row.total_listen_count);
    out.set(key, listeners === null && plays === null ? null : clean({ listeners, plays }));
  }
  return out;
}

/** Tags of many artists: Map(mbid -> { tags }) for the artists ListenBrainz knows. */
export function parseTags(json) {
  const out = new Map();
  for (const row of Array.isArray(json) ? json : []) {
    const key = id(row?.artist_mbid);
    if (!key) continue;
    const tags = (Array.isArray(row.tag?.artist) ? row.tag.artist : [])
      .filter((t) => text(t?.tag))
      .map((t) => clean({ name: text(t.tag), count: count(t.count) }))
      .sort((a, b) => (b.count ?? 0) - (a.count ?? 0))
      .slice(0, TAGS);
    out.set(key, { tags });
  }
  return out;
}

export function parseTopRecordings(json) {
  const items = (Array.isArray(json) ? json : []).filter((r) => text(r?.recording_name)).slice(0, TOP).map((r) => clean({
    title: text(r.recording_name), recording_mbid: id(r.recording_mbid), release_title: text(r.release_name),
    release_mbid: id(r.release_mbid), listeners: count(r.total_user_count), plays: count(r.total_listen_count),
  }));
  return { items };
}

export function parseTopReleaseGroups(json) {
  const items = (Array.isArray(json) ? json : []).filter((r) => text(r?.release_group?.name)).slice(0, TOP).map((r) => clean({
    title: text(r.release_group.name), release_group_mbid: id(r.release_group_mbid), type: text(r.release_group.type),
    date: typeof r.release_group.date === "string" && /^[0-9]{4}(-[0-9]{2}){0,2}$/.test(r.release_group.date) ? r.release_group.date : null,
    listeners: count(r.total_user_count), plays: count(r.total_listen_count),
  }));
  return { items };
}

export function parseSimilar(json, reference) {
  const rows = Array.isArray(json) ? json : [];
  const items = rows.filter((r) => id(r?.artist_mbid) && text(r.name) && (!r.reference_mbid || r.reference_mbid === reference))
    .slice(0, SIMILAR)
    .map((r) => clean({ name: text(r.name), mbid: r.artist_mbid, score: count(r.score) }));
  return { items };
}

/** URL of a single read. */
export function singleUrl(kind, mbid, algorithm) {
  if (kind === "artist.top_recordings") return `${API}/1/popularity/top-recordings-for-artist/${mbid}`;
  if (kind === "artist.top_release_groups") return `${API}/1/popularity/top-release-groups-for-artist/${mbid}`;
  if (kind === "artist.similar") {
    return `${LABS}/similar-artists/json?${new URLSearchParams({ artist_mbids: mbid, algorithm })}`;
  }
  return null;
}

export function parseSingle(kind, json, mbid) {
  if (kind === "artist.top_recordings") return parseTopRecordings(json);
  if (kind === "artist.top_release_groups") return parseTopReleaseGroups(json);
  return parseSimilar(json, mbid);
}
