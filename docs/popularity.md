# Music popularity

Contract 1.9. How well known an artist, an album or a track is, from [Last.fm](https://www.last.fm) and [ListenBrainz](https://listenbrainz.org), side by side. Clients ask `api.12moon.app`, which asks both services with one key and one token kept as secrets of the Worker, and keeps the answers for everyone.

Schemas: [`popularity-artist-request`](../contract/v1/schemas/popularity-artist-request.schema.json), [`popularity-album-request`](../contract/v1/schemas/popularity-album-request.schema.json), [`popularity`](../contract/v1/schemas/popularity.schema.json). Code: [`api/src/popularity.js`](../api/src/popularity.js), [`lastfm.js`](../api/src/lastfm.js), [`listenbrainz.js`](../api/src/listenbrainz.js).

## Asking

```
POST /v1/popularity/artist   {"artist": {"name": "Nine Inch Nails", "mbid": "b7ffd2af-418f-4be2-bdd1-22f8b48613da"}}
POST /v1/popularity/album    {"album": {"title": "…", "artist": {"name": "…", "mbid": "…"}, "release_group_mbid": "…"},
                              "tracks": [{"title": "…", "recording_mbid": "…"}, {"title": "…", "artist": {"name": "…"}}]}
```

- By artist or by album with its tracks (200 at most), never track by track. `POST`, because an album does not fit in a URL. Body: 64 KiB at most.
- Names and lowercase MusicBrainz ids only. No account, no listen, no play count, no installation id. Unknown fields are refused.
- ListenBrainz is asked by MusicBrainz id only. Last.fm is asked by id first, then by the exact name; an answer about another artist is dropped.

| | Last.fm | ListenBrainz |
|---|---|---|
| Artist `stats`, `tags` | `artist.getInfo` | `POST /1/popularity/artist`, `GET /1/metadata/artist/?inc=tag` |
| Artist `top_tracks` | `artist.getTopTracks` (500) | `GET /1/popularity/top-recordings-for-artist/{mbid}` (token) |
| Artist `top_albums` | `artist.getTopAlbums` (200) | `GET /1/popularity/top-release-groups-for-artist/{mbid}` (token) |
| Artist `similar` | `artist.getSimilar` (30) | `GET labs.api.listenbrainz.org/similar-artists/json` |
| `album` | `album.getInfo` | `POST /1/popularity/release-group`, or `/release` |
| `tracks` | the artist's chart, else `track.getInfo` | `POST /1/popularity/recording` |
| `text`, with `lang` | `artist.getInfo` or `album.getInfo` with `lang` | none |

A request may add `"lang": "fr"` (ISO 639-1). The answer then has a `text` section: Last.fm's artist biography or album wiki in that language, read with `artist.getInfo` or `album.getInfo` and `lang`, kept as Last.fm gives it (`summary`, `content`, `published`, `url`), with `license: "CC-BY-SA"`. These texts are written by Last.fm users under CC BY-SA: show them with Last.fm's name, a link to `url` and the licence. Without `lang`, no text is read nor served. Each language is one more read per artist or album.

## The answer

It leaves at once with what is kept. For each source, `sources.<name>` gives:

- `state`: `fresh` (read within 30 days), `stale` (older, being read again, still served), `pending` (never read, queued), `unavailable` (cannot be read now). Open list: an unknown value counts as `unavailable`.
- `reasons`: codes, such as `no_key`, `no_token`, `no_mbid`, `busy`, `pro_required`, `invalid_key`, `key_suspended`, `refused`, `rate_limited`, `failing`. Open list.
- `retrieved_at`: the oldest read shown; `credit`: a name and a link, to show next to the numbers.

Each section (`stats`, `album`, each entry of `tracks`…) has one part per source, with its own `retrieved_at`. A missing part has not been read yet, or cannot be. `found: false` means the source answered that it does not know it. `plays` are scrobbles on Last.fm and listens on ListenBrainz. **Never add the two sources up**: their scales differ by a factor of 4 to over 100. `retry_after_s` (and the `Retry-After` header) says when to ask again, when something is pending or being refreshed.

Examples: [`cases/valid/popularity-*.json`](../contract/v1/cases/valid).

## Keeping and refreshing

- One store for every installation: two installations asking for the same album cause one read per source.
- A value is refreshed past 30 days, at the next request for it. The old value is served until a new read succeeds; nothing is erased for being old. A source that no longer knows something keeps its old value.
- What is missing is queued in D1 and read by the scheduled run of every minute, which runs for 50 seconds at most, artist charts first: a track found in its artist's Last.fm chart needs no `track.getInfo`.

## Limits

- **Pace**: `LASTFM_CALLS_PER_MINUTE` (default 20) and `LISTENBRAINZ_CALLS_PER_MINUTE` (default 10), calls spread over the run. ListenBrainz popularity is read by lots of 100 ids, tags by 20 artists.
- **Back-off**: Last.fm error 29, an HTTP 429 or a failure pause the source, 1 minute doubling up to an hour, or `Retry-After` when longer. `X-RateLimit-Remaining: 0` pauses ListenBrainz until `X-RateLimit-Reset-In`. Last.fm errors 10, 26 and 33 pause Last.fm for 6 hours; any 401 or 403 pauses the source for 24 hours. A refusal is never worked around. A read failing six times waits a day.
- **Per address**: `POPULARITY_REQUESTS_PER_HOUR` (default 1000) requests, and `POPULARITY_QUEUED_PER_HOUR` (default 3000) new reads queued. The address is never stored: it is counted under an HMAC with a secret of the day, deleted the next day, as for stream measures.
- **Queue**: `POPULARITY_QUEUE_MAX` (default 200,000) reads per source. Beyond, or beyond the address's share, the answer says `busy`.
- User-Agent `12moon-api/1.0 (+https://12moon.app)`.

Throughput at the defaults: about 28,800 Last.fm calls and 14,400 ListenBrainz calls a day. A library of 7,000 albums and 79,000 tracks, with its 2,500 artists, needs about 40,000 to 80,000 Last.fm calls (fewer when the artists' charts hold the tracks), so one to three days the first time, and about 8,500 ListenBrainz calls (half a day). Later requests from other installations are served from the store.

## Private, never published

The store lives in the D1 tables `lastfm_entries` and `listenbrainz_entries`, read only by this route. Nothing in `pipeline/`, `deploy/` or the export routes reads them, and a test checks it. Last.fm data is relayed under Last.fm's terms and stays out of the CC0 dataset. ListenBrainz data is CC0 and could be published one day, by a decision of the maintainer.

## Putting it in service

To do once, by the maintainer, with `wrangler` from `api/`:

1. Apply the migration: `npx wrangler d1 migrations apply 12moon --remote` (adds `0006_popularity.sql`).
2. Set the secrets, typed at the prompt and never written in a file:
   - `npx wrangler secret put LASTFM_API_KEY`: the key of a Last.fm API account with a Pro subscription (since December 2026, Last.fm answers error 33 to every reading method otherwise);
   - `npx wrangler secret put LISTENBRAINZ_TOKEN`: the user token of the service's own ListenBrainz account (needed for the artist charts; the rest works without it).
3. Check the variables in `wrangler.toml`. The scheduled run of every minute also verifies proposals against MusicBrainz (up to 20 calls): on the Workers Free plan, keep the sum of calls per run under 50 subrequests; on Workers Paid, the rates can be raised.
4. Deploy: `npx wrangler deploy`.
5. Try: `curl -s -X POST https://api.12moon.app/v1/popularity/artist -H 'content-type: application/json' -d '{"artist":{"name":"Nine Inch Nails","mbid":"b7ffd2af-418f-4be2-bdd1-22f8b48613da"}}'`, then again after `retry_after_s`.

Without a secret, its source is `unavailable` (`no_key`, or `no_token` for the artist charts of ListenBrainz) and the other answers. To stop asking Last.fm, delete its secret (`npx wrangler secret delete LASTFM_API_KEY`); `READ_ONLY = "true"` stops the route and the scheduled runs altogether.
