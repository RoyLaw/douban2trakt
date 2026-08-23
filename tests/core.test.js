"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { gzipSync } = require("node:zlib");

const sourcePath = path.join(__dirname, "..", "douban2trakt.user.js");
const source = fs.readFileSync(sourcePath, "utf8");
const core = require(sourcePath);

const movie = (overrides = {}) => ({
  subjectId: "100",
  subjectUrl: "https://movie.douban.com/subject/100/",
  title: "A Movie",
  watchedDate: "2026-01-02",
  doubanRating: 4,
  enriched: true,
  mediaType: "movie",
  imdbId: "tt1000001",
  ...overrides
});

const tv = (overrides = {}) => ({
  subjectId: "200",
  subjectUrl: "https://movie.douban.com/subject/200/",
  title: "A Show",
  watchedDate: "2026-01-03",
  doubanRating: 5,
  enriched: true,
  mediaType: "tv",
  imdbId: "tt2000001",
  season: 1,
  episodes: 2,
  ...overrides
});

const episode = (number, overrides = {}) => ({
  tconst: `tt900000${number}`,
  parentTConst: "tt2000001",
  seasonNumber: 1,
  episodeNumber: number,
  ...overrides
});

function headers(values = {}) {
  return { get(name) {
    const key = String(name).toLowerCase();
    return Object.entries(values).find(([candidate]) => candidate.toLowerCase() === key)?.[1] || null;
  } };
}

function response(status, body = {}, extraHeaders = {}) {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: headers(extraHeaders),
    text: async () => text,
    json: async () => JSON.parse(text)
  };
}

function makeStream(bytes) {
  let done = false;
  return new ReadableStream({
    pull(controller) {
      if (done) {
        controller.close();
        return;
      }
      done = true;
      controller.enqueue(bytes);
    }
  });
}

function makeFile(text, name = "title.episode.tsv") {
  const bytes = typeof text === "string" ? new TextEncoder().encode(text) : text;
  return {
    name,
    stream() { return makeStream(bytes); }
  };
}

function makeNonRepeatableFile(text) {
  const bytes = new TextEncoder().encode(text);
  const stream = makeStream(bytes);
  return { name: "title.episode.tsv", stream() { return stream; } };
}

function makeListDocument() {
  const item = {
    querySelector(selector) {
      if (selector.includes(".title")) return { href: "/subject/123/", textContent: " Demo " };
      if (selector.includes(".date")) return { textContent: "2026-02-03" };
      if (selector.includes("rating")) return { className: "rating4-t" };
      if (selector.includes(".comment")) return { textContent: "hello" };
      return null;
    }
  };
  const next = { getAttribute() { return "?status=collect&start=15"; } };
  return {
    querySelector(selector) {
      if (selector.includes("grid-view") || selector === "#content") return {};
      if (selector.includes("#paginator") || selector.includes(".paginator") || selector.includes("a.next")) return next;
      return null;
    },
    querySelectorAll(selector) { return selector.includes(".item") ? [item] : []; }
  };
}

function makeGmFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return handler(url, init, calls.length);
  };
  return { fetchImpl, calls };
}

function mappingHandler({ episodeImdb = "tt9000001", episodeTvdb = 990001, showImdb = "tt2000001", showTvdb = 990000 } = {}) {
  return (url) => {
    const pathPart = new URL(url).pathname;
    if (pathPart.startsWith("/3/find/")) return response(200, { tv_results: [{ id: 777, imdb_id: showImdb }] });
    if (pathPart === "/3/tv/777/external_ids") return response(200, { imdb_id: showImdb, tvdb_id: showTvdb });
    const match = pathPart.match(/\/tv\/777\/season\/1\/episode\/(\d+)\/external_ids/);
    if (match) return response(200, { imdb_id: match[1] === "1" ? episodeImdb : `tt900000${match[1]}`, tvdb_id: match[1] === "1" ? episodeTvdb : 990000 + Number(match[1]) });
    return response(404, {});
  };
}

function readZip(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const decoder = new TextDecoder();
  const entries = {};
  let offset = 0;
  while (offset + 4 <= bytes.length) {
    const signature = view.getUint32(offset, true);
    if (signature === 0x04034b50) {
      const flags = view.getUint16(offset + 6, true);
      const method = view.getUint16(offset + 8, true);
      const compressedSize = view.getUint32(offset + 18, true);
      const nameLength = view.getUint16(offset + 26, true);
      const extraLength = view.getUint16(offset + 28, true);
      const name = decoder.decode(bytes.slice(offset + 30, offset + 30 + nameLength));
      const dataStart = offset + 30 + nameLength + extraLength;
      entries[name] = { flags, method, data: bytes.slice(dataStart, dataStart + compressedSize) };
      offset = dataStart + compressedSize;
      continue;
    }
    if (signature === 0x02014b50 || signature === 0x06054b50) break;
    throw new Error(`unexpected ZIP signature at ${offset.toString(16)}`);
  }
  return entries;
}

test("subject/rating/detail fields are normalized", () => {
  assert.equal(core.subjectIdFromUrl("https://movie.douban.com/subject/123/"), "123");
  assert.equal(core.subjectIdFromUrl("/bad/123"), null);
  assert.equal(core.ratingFromClass("allstar rating4-t"), 4);
  assert.equal(core.ratingFromClass("rating0-t"), null);
  assert.deepEqual(core.extractInfoFields("IMDb: tt1234567\n季数: 2\n集数: 10\n首播: 2024", { "@type": "TVSeries", datePublished: "2024-01-01" }), {
    imdbId: "tt1234567", season: 2, episodes: 10, year: 2024, mediaType: "tv", schemaType: "TVSeries"
  });
});

test("movie and TV type detection handles schema and fallback text", () => {
  assert.equal(core.extractInfoFields("上映日期: 2024\n片长: 120分钟", { "@type": "Movie" }).mediaType, "movie");
  assert.equal(core.extractInfoFields("首播: 2024\n集数: 8", {}).mediaType, "tv");
  assert.equal(core.extractInfoFields("", {}).mediaType, null);
});

test("Shanghai date conversion accepts valid dates and rejects rollovers", () => {
  assert.equal(core.dateToUtcZ("2026-02-03"), "2026-02-03T04:00:00Z");
  assert.equal(core.dateToUtcZ("2026-02-30"), null);
  assert.equal(core.tvTimeDate("2026-02-03"), "2026-02-03 12:00:00");
  assert.equal(core.tvTimeDate("2026/02/03"), null);
});

test("movie watch history and ratings preserve date and convert five-star rating", () => {
  const records = [movie(), movie({ subjectId: "101", imdbId: null }), movie({ subjectId: "102", watchedDate: "bad" }), tv()];
  assert.deepEqual(core.buildMovieHistory(records), [{ imdb_id: "tt1000001", type: "movie", watched_at: "2026-01-02T04:00:00Z" }]);
  assert.deepEqual(core.buildMovieRatings(records), [
    { imdb_id: "tt1000001", type: "movie", rating: 8 },
    { imdb_id: "tt1000001", type: "movie", rating: 8 }
  ]);
  assert.equal(core.buildMovieWatchPilot(records).item.imdb_id, "tt1000001");
});

test("unresolved and safe exports explain incomplete movie records", () => {
  const result = core.buildSafeExports([movie(), movie({ subjectId: "101", imdbId: null }), { subjectId: "102", enriched: false, title: "Pending" }]);
  assert.equal(result.history.length, 1);
  assert.equal(result.ratings.length, 1);
  assert.equal(result.unresolved.length, 2);
  assert.match(result.unresolved.find(item => item.subjectId === "101").reason, /IMDb/);
  assert.match(result.unresolved.find(item => item.subjectId === "102").reason, /补全/);
});

test("episode TSV parser accepts rows, \u005cN and rejects header/malformed values", () => {
  assert.deepEqual(core.parseEpisodeTsvLine("tt9000001\ttt2000001\t1\t1"), { tconst: "tt9000001", parentTConst: "tt2000001", seasonNumber: 1, episodeNumber: 1 });
  assert.deepEqual(core.parseEpisodeTsvLine(["tt9000002", "tt2000001", "\\N", "\\N"].join("\t")), { tconst: "tt9000002", parentTConst: "tt2000001", seasonNumber: null, episodeNumber: null });
  assert.equal(core.parseEpisodeTsvLine("tconst\tparentTconst\tseasonNumber\tepisodeNumber"), null);
  assert.equal(core.parseEpisodeTsvLine("movie\ttt2000001\t1\t1"), null);
  assert.equal(core.parseEpisodeTsvLine("tt1\ttt2\t1.5\t1"), null);
});

test("two-pass episode reader resolves parent anchors and retains only target season rows", async () => {
  const tsv = [
    "tconst\tparentTconst\tseasonNumber\tepisodeNumber",
    ["tt2000001", "tt2000001", "1", "1"].join("\t"),
    ["tt9000001", "tt2000001", "1", "1"].join("\t"),
    ["tt9000002", "tt2000001", "1", "2"].join("\t"),
    ["tt9999999", "tt9999999", "1", "1"].join("\t")
  ].join("\n") + "\n";
  const result = await core.readEpisodeRowsFromFile(makeFile(tsv), [tv()], () => {});
  assert.equal(result.firstPassLines, 5);
  assert.equal(result.secondPassLines, 5);
  assert.equal(result.firstPassMatchedLines, 1);
  assert.equal(result.secondPassMatchedLines, 3);
  assert.deepEqual(result.rows.map(row => row.tconst), ["tt2000001", "tt9000001", "tt9000002"]);
  assert.equal(result.resolutionCount, 1);
});

test("gzip episode reader supports title.episode.tsv.gz", async () => {
  const tsv = "tconst\tparentTConst\tseasonNumber\tepisodeNumber\ntt2000001\ttt2000001\t1\t1\ntt9000001\ttt2000001\t1\t1\n";
  const result = await core.readEpisodeRowsFromFile(makeFile(gzipSync(Buffer.from(tsv)), "title.episode.tsv.gz"), [tv({ episodes: 1 })]);
  assert.equal(result.rows.length, 2);
  assert.deepEqual(result.rows.map(row => row.tconst), ["tt2000001", "tt9000001"]);
});

test("non-repeatable episode streams are rejected safely", async () => {
  const file = makeNonRepeatableFile("tt2000001\ttt2000001\t1\t1\n");
  await assert.rejects(() => core.readEpisodeRowsFromFile(file, [tv()]), /无法重复读取/);
});

test("episode-to-parent normalization and conflicting anchors are auditable", () => {
  const child = tv({ imdbId: "tt9000001", season: 1 });
  const rows = [episode(1, { tconst: "tt9000001" }), episode(2)];
  const history = core.buildTvEpisodeHistory([child], rows);
  assert.equal(history.length, 2);
  const audit = core.buildTvEpisodeMappingAudit([child], rows, "x.tsv");
  assert.equal(audit.tvRecords[0].resolutionType, "episode-to-parent");
  assert.equal(audit.tvRecords[0].effectiveParentImdbId, "tt2000001");
  const conflict = [episode(1, { tconst: "tt9000001", parentTConst: "tt2000001" }), episode(1, { tconst: "tt9000001", parentTConst: "tt3000001" })];
  const unresolved = core.buildTvEpisodeUnresolved([child], conflict);
  assert.match(unresolved[0].reason, /多个 parent/);
});

test("detail 404/410 are terminal skips while 403/429/list 404 hard-stop", async () => {
  assert.deepEqual(core.classifyDoubanDetailResponse(404, "", "text/html").action, "skip");
  assert.deepEqual(core.classifyDoubanDetailResponse(410, "", "text/html").action, "skip");
  assert.deepEqual(core.classifyDoubanDetailResponse(403, "", "text/html").action, "stop");
  assert.match(core.classifyCollectListResponse(404, "", "text/html"), /404/);
  assert.match(core.classifyCollectListResponse(429, "", "text/html"), /429/);
  const skipped = await core.fetchDoubanHtml("https://movie.douban.com/subject/404/", { kind: "detail", maxRetries: 0, fetchImpl: async () => response(404, "") });
  assert.equal(skipped.skipped, true);
  await assert.rejects(() => core.fetchDoubanHtml("https://movie.douban.com/mine?status=collect", { kind: "list", maxRetries: 0, fetchImpl: async () => response(403, "") }), /403/);
});

test("enrichment pending and skipped records have explicit terminal state", () => {
  const pending = { subjectId: "1", enriched: false };
  assert.equal(core.isEnrichmentPending(pending), true);
  const skipped = core.markEnrichmentSkipped(pending, "HTTP 404", "2026-01-01T00:00:00Z");
  assert.equal(core.isEnrichmentPending(skipped), false);
  assert.equal(skipped.enrichmentSkipped, true);
  assert.equal(skipped.enrichmentError, "HTTP 404");
});

test("TV episode history/pilot require valid season, date and matching rows", () => {
  const records = [tv()];
  assert.equal(core.buildTvEpisodeHistory(records, [episode(1), episode(2)]).length, 2);
  const pilot = core.buildTvEpisodePilot(records, [episode(1)]);
  assert.equal(pilot.item.type, "episode");
  assert.equal(pilot.selected.season, 1);
  const bad = core.buildTvEpisodePilot([tv({ watchedDate: "bad" })], [episode(1)]);
  assert.equal(bad.item, null);
});

test("TV unresolved/manual review records preserve the source reason", () => {
  const missingSeason = tv({ season: null });
  const unresolved = core.buildTvEpisodeUnresolved([missingSeason], [episode(1)]);
  assert.match(unresolved[0].reason, /季数/);
  const review = core.buildTvManualReview([missingSeason]);
  assert.equal(review.length, 1);
  assert.match(review[0].reason, /整季/);
});

test("season task envelope is deterministic and validates date/episode bounds", () => {
  const envelope = core.buildTvSeasonTaskEnvelope([tv()], [episode(1), episode(2)], { generatedAt: "2026-01-04T00:00:00Z" });
  assert.equal(envelope.format, "douban2trakt-season-tasks-v1");
  assert.equal(envelope.tasks[0].status, "pending");
  assert.equal(envelope.tasks[0].watchedAt, "2026-01-03T04:00:00Z");
  assert.equal(core.isValidSeasonTaskEnvelope(envelope), true);
  const invalid = structuredClone(envelope);
  invalid.tasks[0].matchedEpisodeCount = invalid.tasks[0].episodeCount + 1;
  assert.equal(core.validateSeasonTaskEnvelope(invalid).valid, false);
});

test("season task duplicate selection and pilot/audit envelope work", () => {
  const records = [tv({ subjectId: "201", watchedDate: "2026-01-01" }), tv({ subjectId: "202", watchedDate: "2026-01-02" })];
  const built = core.buildTvSeasonTasks(records, [episode(1), episode(2)]);
  assert.equal(built.tasks.length, 1);
  assert.equal(built.tasks[0].subjectId, "202");
  assert.equal(built.duplicates.length, 1);
  const pilot = core.buildTvSeasonTaskPilot(records, [episode(1), episode(2)]);
  assert.equal(pilot.envelope.tasks.length, 1);
  const audit = core.buildTvSeasonTaskAudit(records, [episode(1)], "title.tsv");
  assert.equal(audit.sourceFile, "title.tsv");
  assert.equal(audit.tasks.length, 1);
});

test("TV Time unified export emits six files and maps movie/show/season/episode", () => {
  const records = [movie(), tv()];
  const mappings = {
    tt2000001: {
      parentImdbId: "tt2000001", tvdbId: 880000,
      seasons: { "1": { episodes: { "1": { tvdbId: 880001, episodeImdbId: "tt9000001" }, "2": 880002 } } }
    }
  };
  const exp = core.buildTvTimeLiberatorExport(records, [episode(1), episode(2)], { tvdbMappings: mappings, sourceFile: "x.gz" });
  assert.deepEqual(Object.keys(exp.files).sort(), ["activity_history.csv", "favorites.csv", "favorites.json", "lists.json", "movies.json", "shows.json"]);
  assert.equal(exp.movies.length, 1);
  assert.equal(exp.shows.length, 1);
  assert.equal(exp.shows[0].id.tvdb, 880000);
  assert.equal(exp.shows[0].seasons[0].episodes.length, 2);
  assert.equal(exp.counts.movies, 1);
  assert.equal(exp.counts.episodes, 2);
  assert.equal(exp.audit.datasetRowsKept, 2);
});

test("TV Time movie deduplication and rating/date serialization are stable", () => {
  const exp = core.buildTvTimeLiberatorExport([movie({ subjectId: "2", watchedDate: "2026-01-01" }), movie({ subjectId: "1", watchedDate: "2026-01-02" })], [], {});
  assert.equal(exp.movies.length, 1);
  assert.equal(exp.movies[0].watched_at, "2026-01-02 12:00:00");
  assert.equal(exp.movies[0].rating, 8);
  assert.match(exp.files["movies.json"], /tt1000001/);
  assert.equal(exp.audit.unresolved.length, 0);
});

test("activity CSV has quoted fields, movie rows, episode rows and show rows", () => {
  const exp = core.buildTvTimeLiberatorExport([movie({ title: "A, Movie" }), tv({ title: "A Show" })], [episode(1)], {
    tvdbMappings: { tt2000001: { parentImdbId: "tt2000001", tvdbId: 1, seasons: { "1": { episodes: { "1": 2 } } } } }
  });
  const csv = exp.files["activity_history.csv"];
  assert.match(csv, /^imdb_id,tvdb_id,type,title,/);
  assert.match(csv, /"A, Movie"/);
  assert.match(csv, /,episode,A Show,1,1,/);
  assert.match(csv, /,show,A Show,,,,/);
});

test("ZIP uses stored entries, central directory and UTF-8 flags", () => {
  const bytes = core.makeZipFiles([["中文.txt", "你好"], ["plain.json", "{}"]]);
  const entries = readZip(bytes);
  assert.deepEqual(Object.keys(entries), ["中文.txt", "plain.json"]);
  assert.equal(entries["中文.txt"].method, 0);
  assert.equal(entries["中文.txt"].flags & 0x0800, 0x0800);
  assert.equal(new TextDecoder().decode(entries["中文.txt"].data), "你好");
  assert.equal(new DataView(bytes.buffer).getUint32(bytes.length - 22, true), 0x06054b50);
});

test("missing season inference succeeds only for a single standard season", async () => {
  const record = tv({ season: null, episodes: null, imdbId: "tt3000001" });
  const { fetchImpl } = makeGmFetch((url) => new URL(url).pathname.endsWith("/find/tt3000001")
    ? response(200, { tv_results: [{ id: 333, imdb_id: "tt3000001" }] })
    : response(200, { number_of_seasons: 1, seasons: [{ season_number: 0, episode_count: 1 }, { season_number: 1, episode_count: 8 }] }));
  const result = await core.inferMissingTvSeasons([record], "secret", { fetchImpl, delay: async () => {}, maxRetries: 0 });
  assert.equal(result.records[0].season, 1);
  assert.equal(result.records[0].episodes, 8);
  assert.equal(result.counts.recordsInferred, 1);
  assert.notEqual(result.records[0], record);
  assert.equal(JSON.stringify(result).includes("secret"), false);
});

test("missing season inference rejects multi-season and special-only data", async () => {
  const make = (details) => makeGmFetch((url) => new URL(url).pathname.includes("/find/")
    ? response(200, { tv_results: [{ id: 333, imdb_id: "tt3000001" }] }) : response(200, details)).fetchImpl;
  const multi = await core.inferMissingTvSeasons([tv({ season: null, imdbId: "tt3000001" })], "token", { fetchImpl: make({ number_of_seasons: 2, seasons: [{ season_number: 1 }, { season_number: 2 }] }), delay: async () => {}, maxRetries: 0 });
  assert.equal(multi.records[0].season, null);
  assert.equal(multi.counts.unresolved, 1);
  const special = await core.inferMissingTvSeasons([tv({ season: null, imdbId: "tt3000001" })], "token", { fetchImpl: make({ number_of_seasons: 0, seasons: [{ season_number: 0, episode_count: 3 }] }), delay: async () => {}, maxRetries: 0 });
  assert.equal(special.records[0].season, null);
  assert.match(special.unresolved[0].reason, /唯一第一季/);
});

test("missing season inference reports declared-season conflict and network failure", async () => {
  const conflictFetch = makeGmFetch((url) => new URL(url).pathname.includes("/find/")
    ? response(200, { tv_results: [{ id: 333, imdb_id: "tt3000001" }] })
    : response(200, { number_of_seasons: 2, seasons: [{ season_number: 1 }] })).fetchImpl;
  const conflict = await core.inferMissingTvSeasons([tv({ season: null, imdbId: "tt3000001" })], "token", { fetchImpl: conflictFetch, delay: async () => {}, maxRetries: 0 });
  assert.match(conflict.unresolved[0].reason, /number_of_seasons/);
  const network = await core.inferMissingTvSeasons([tv({ season: null, imdbId: "tt3000001" })], "token", { fetchImpl: async () => { throw new Error("offline"); }, delay: async () => {}, maxRetries: 0 });
  assert.match(network.unresolved[0].reason, /TMDB 网络请求失败/);
});

test("missing season inference stops on 401 instead of silently ignoring auth failure", async () => {
  await assert.rejects(() => core.inferMissingTvSeasons([tv({ season: null, imdbId: "tt3000001" })], "token", {
    fetchImpl: async () => response(401, {}), delay: async () => {}, maxRetries: 0
  }), error => error.code === "TMDB_AUTH");
});

test("TMDB mapping resolves show and episode TVDB IDs with bearer normalization", async () => {
  const { fetchImpl, calls } = makeGmFetch(mappingHandler());
  const candidates = [{ parentImdbId: "tt2000001", title: "A Show", seasons: [{ season: 1, episodes: [{ number: 1, episodeImdbId: "tt9000001" }] }] }];
  const result = await core.resolveTmdbTvdbMappings(candidates, "Bearer token", { fetchImpl, delay: async () => {}, maxRetries: 0 });
  assert.equal(result.counts.showsMapped, 1);
  assert.equal(result.counts.episodesMapped, 1);
  assert.equal(result.mappings.tt2000001.tvdbId, 990000);
  assert.equal(result.mappings.tt2000001.seasons["1"].episodes["1"].tvdbId, 990001);
  assert.equal(calls[0].init.headers.Authorization, "Bearer token");
});

test("TMDB episode IMDb conflict excludes the season and records unresolved detail", async () => {
  const { fetchImpl } = makeGmFetch(mappingHandler({ episodeImdb: "tt9999999" }));
  const result = await core.resolveTmdbTvdbMappings([{ parentImdbId: "tt2000001", title: "A Show", seasons: [{ season: 1, episodes: [{ number: 1, episodeImdbId: "tt9000001" }] }] }], "token", { fetchImpl, delay: async () => {}, maxRetries: 0 });
  assert.equal(result.counts.episodesMapped, 0);
  assert.equal(result.counts.seasonsMapped, 0);
  assert.equal(result.unresolved[0].scope, "episode");
  assert.match(result.unresolved[0].reason, /冲突/);
});

test("TMDB mapping propagates 401 and retries 429 once", async () => {
  await assert.rejects(() => core.resolveTmdbTvdbMappings([{ parentImdbId: "tt2000001", seasons: [{ season: 1, episodes: [] }] }], "token", {
    fetchImpl: async () => response(401, {}), delay: async () => {}, maxRetries: 0
  }), error => error.code === "TMDB_AUTH");
  let calls = 0;
  const waits = [];
  const result = await core.resolveTmdbTvdbMappings([{ parentImdbId: "tt2000001", seasons: [{ season: 1, episodes: [] }] }], "token", {
    fetchImpl: async (url) => { calls += 1; return calls === 1 ? response(429, {}, { "Retry-After": "0" }) : response(200, { tv_results: [{ id: 777, imdb_id: "tt2000001" }] }); },
    delay: async (ms) => waits.push(ms), maxRetries: 1
  });
  assert.equal(result.counts.requests, 3);
  assert.ok(waits.length >= 2);
});

test("GM adapter converts callbacks to Response-like JSON and handles errors/abort", async () => {
  let options;
  const fetchImpl = core.createGmXmlHttpRequestFetch(requestOptions => {
    options = requestOptions;
    queueMicrotask(() => requestOptions.onload({ status: 200, responseText: '{"ok":true}', responseHeaders: "Content-Type: application/json" }));
    return { abort() {} };
  });
  const result = await fetchImpl("https://api.themoviedb.org/3/test", { headers: { Authorization: "Bearer secret" } });
  assert.deepEqual(await result.json(), { ok: true });
  assert.equal(options.headers.Authorization, "Bearer secret");
  await assert.rejects(() => core.createGmXmlHttpRequestFetch(requestOptions => { queueMicrotask(requestOptions.onerror); return {}; })("x"), error => error.code === "TMDB_NETWORK");
  const controller = new AbortController();
  let aborted = false;
  const pending = core.createGmXmlHttpRequestFetch(() => ({ abort() { aborted = true; } })) ("x", { signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, error => error.name === "AbortError");
  assert.equal(aborted, true);
});

test("pagination URL normalization and next-page validation stay on the same watched path", () => {
  const first = core.normalizeCollectPageUrl("https://movie.douban.com/mine?start=0&status=collect");
  assert.equal(first, "https://movie.douban.com/mine?status=collect");
  assert.equal(core.normalizeCollectCursorUrl("https://movie.douban.com/mine?status=collect&start=15", first).endsWith("start=15"), true);
  assert.equal(core.collectPageStart(first), 0);
  assert.equal(core.validateCollectNextUrl("?status=collect&start=15", first), "https://movie.douban.com/mine?status=collect&start=15");
  assert.equal(core.validateCollectNextUrl("https://movie.douban.com/people/other/collect?start=15", first), null);
  assert.equal(core.validateCollectNextUrl("?status=collect&start=0", first), null);
  assert.equal(core.normalizeCollectPageUrl("https://example.com/mine?status=collect"), null);
});

test("collect list parser extracts records and rejects unsafe next links", () => {
  const parsed = core.parseCollectList(makeListDocument(), "https://movie.douban.com/mine?status=collect");
  assert.equal(parsed.rows.length, 1);
  assert.equal(parsed.rows[0].subjectId, "123");
  assert.equal(parsed.rows[0].doubanRating, 4);
  assert.equal(parsed.nextUrl.endsWith("start=15"), true);
  const badDoc = makeListDocument();
  badDoc.querySelector = selector => selector.includes("grid-view") || selector === "#content" ? {} : selector.includes("paginator") ? { getAttribute: () => "https://evil.example/collect?start=15" } : null;
  assert.throws(() => core.parseCollectList(badDoc, "https://movie.douban.com/mine?status=collect"), /下一页链接/);
});

test("panel exclusion prevents the tool's own warning text from triggering list hard-stop", () => {
  const root = { outerHTML: "<html><body><div id=\"d2t-safe-panel\">检测到登录、验证码或异常访问页面</div><div class=\"grid-view\">ok</div></body></html>" };
  root.cloneNode = () => {
    const clone = { outerHTML: root.outerHTML };
    clone.querySelector = selector => selector === "#d2t-safe-panel" ? { remove: () => { clone.outerHTML = clone.outerHTML.replace(/<div id=\"d2t-safe-panel\">.*?<\/div>/, ""); } } : null;
    return clone;
  };
  const doc = { documentElement: root };
  const safeHtml = core.collectDocumentHtmlForSafety(doc);
  assert.doesNotMatch(safeHtml, /验证码/);
  assert.equal(core.classifyCollectListResponse(200, safeHtml, "text/html"), null);
});

test("record merge keeps enriched fields and progress normalizes path mismatches", () => {
  const existing = movie({ title: "Old", imdbId: "tt1000001", enrichedAt: "x" });
  const merged = core.mergeDoubanRecord({ subjectId: "100", title: "New", enriched: false }, existing);
  assert.equal(merged.enriched, true);
  assert.equal(merged.imdbId, "tt1000001");
  assert.equal(merged.title, "New");
  const records = core.mergeDoubanRecords([{ subjectId: "100", title: "New" }, { subjectId: "101" }], [existing]);
  assert.equal(records[0].imdbId, "tt1000001");
  assert.equal(records.length, 2);
  const progress = core.normalizeCollectProgress({ firstUrl: "https://movie.douban.com/mine?status=wish", nextUrl: "https://movie.douban.com/mine?status=wish&start=15", scannedPages: 9 }, "https://movie.douban.com/mine?status=collect");
  assert.equal(progress.scannedPages, 0);
  const next = core.nextCollectProgress(progress, "https://movie.douban.com/mine?status=collect", null, 1);
  assert.equal(next.completed, true);
  assert.equal(next.scannedPages, 1);
});

test("interval settings apply defaults, allow zero, clamp negatives/max 600 and max>=min", () => {
  assert.deepEqual(core.normalizeIntervalSettings({}), { listMinSeconds: 8, listMaxSeconds: 15, detailMinSeconds: 4, detailMaxSeconds: 8 });
  assert.deepEqual(core.normalizeIntervalSettings({ listMinSeconds: 0, listMaxSeconds: 0, detailMinSeconds: 0, detailMaxSeconds: 0 }), { listMinSeconds: 0, listMaxSeconds: 0, detailMinSeconds: 0, detailMaxSeconds: 0 });
  assert.deepEqual(core.normalizeIntervalSettings({ listMinSeconds: -2, listMaxSeconds: -1, detailMinSeconds: -1, detailMaxSeconds: 9999 }), { listMinSeconds: 0, listMaxSeconds: 0, detailMinSeconds: 0, detailMaxSeconds: 600 });
  assert.deepEqual(core.normalizeIntervalSettings({ listMinSeconds: 9999, listMaxSeconds: 10, detailMinSeconds: 9, detailMaxSeconds: 4 }), { listMinSeconds: 600, listMaxSeconds: 600, detailMinSeconds: 9, detailMaxSeconds: 9 });
  assert.equal(core.normalizeIntervalSeconds("bad", 12, 8), 12);
  assert.equal(core.normalizeIntervalSeconds(0, 12, 0), 0);
  assert.equal(core.normalizeIntervalSeconds(-1, 12, 0), 0);
});

test("randomDelayMsForSettings uses configured list/detail ranges", () => {
  assert.equal(core.randomDelayMsForSettings({ listMinSeconds: 11, listMaxSeconds: 12, detailMinSeconds: 21, detailMaxSeconds: 22 }, "list", () => 0), 11000);
  assert.equal(core.randomDelayMsForSettings({ listMinSeconds: 11, listMaxSeconds: 12, detailMinSeconds: 21, detailMaxSeconds: 22 }, "detail", () => 0.999999), 22000);
});

test("GM token storage uses an isolated key and supports load/save/delete", async () => {
  const calls = [];
  const values = new Map([["settings", { listMinSeconds: 8 }]]);
  const storage = core.createGmTokenStorage({
    get: (key, fallback) => { calls.push(["get", key, fallback]); return values.get(key) ?? fallback; },
    set: (key, value) => { calls.push(["set", key, value]); values.set(key, value); },
    remove: key => { calls.push(["remove", key]); values.delete(key); }
  });
  assert.equal(await storage.get(), null);
  await storage.set("  secret-token  ");
  assert.equal(await storage.get(), "secret-token");
  await storage.remove();
  assert.equal(await storage.get(), null);
  const tokenKey = calls.find(call => call[0] === "set")[1];
  assert.match(tokenKey, /tmdb.*token/i);
  assert.notEqual(tokenKey, "settings");
});

test("token retention policy and export/audit do not persist token values", () => {
  assert.equal(core.shouldRetainTmdbToken(true, true), true);
  assert.equal(core.shouldRetainTmdbToken(true, false), false);
  assert.equal(core.shouldRetainTmdbToken(false, true), false);
  const exp = core.buildTvTimeLiberatorExport([movie()], [], { tvdbMappings: {}, tvdbMappingMeta: { requests: 0 } });
  const serialized = JSON.stringify(exp);
  assert.doesNotMatch(serialized, /TMDB_TOKEN_STORAGE_KEY|Bearer\s+secret|secret-token/);
  assert.doesNotMatch(source.match(/function buildTvTimeLiberatorExport[\s\S]*?\n  function crc32/)?.[0] || "", /TMDB_TOKEN_STORAGE_KEY/);
});

test("static userscript metadata, grants, connect allowlist and UI style/entry invariants remain present", () => {
  assert.match(source, /@version\s+1\.1\.1/);
  assert.match(source, /@grant\s+GM_xmlhttpRequest/);
  assert.match(source, /@grant\s+GM_getValue/);
  assert.match(source, /@grant\s+GM_setValue/);
  assert.match(source, /@grant\s+GM_deleteValue/);
  assert.match(source, /@connect\s+api\.themoviedb\.org/);
  assert.doesNotMatch(source, /@connect\s+\*/);
  assert.match(source, /data-action=\\?"collect"/);
  assert.match(source, /data-action=\\?"enrich"/);
  assert.match(source, /data-action=\\?"tvtime-export"/);
  assert.equal((source.match(/type="number" min="0" max="600"/g) || []).length, 4);
  assert.match(source, /0 秒更容易触发豆瓣异常访问限制/);
  assert.match(source, /linear-gradient\(135deg,#f27bff,#8f5cff\)/);
  const start = source.slice(source.indexOf("function startApp()"));
  assert.doesNotMatch(start, /parseCurrentListLegacy|parseCurrentList\(/);
  assert.match(start, /randomDelayMsForSettings\(settings, 'list'\)/);
  assert.match(start, /randomDelayMsForSettings\(settings, 'detail'\)/);
});

test("README documents purpose, safe usage, TMDB token, IMDb dataset and six-file output", () => {
  const readme = fs.readFileSync(path.join(__dirname, "..", "README.md"), "utf8");
  assert.equal(require(path.join(__dirname, "..", "package.json")).version, "1.1.1");
  assert.match(readme, /^1\.1\.1 是一个/m);
  assert.match(readme, /豆瓣.*Trakt/);
  assert.match(readme, /TMDB.*Token/);
  assert.match(readme, /title\.episode\.tsv\.gz/);
  assert.match(readme, /activity_history\.csv/);
  assert.match(readme, /0–600/);
  assert.match(readme, /8–15.*4–8/);
});

test("response classifiers reject non-HTML/login pages and detail network errors retry once", async () => {
  assert.match(core.classifyResponse(200, "{}", "application/json"), /HTML/);
  assert.match(core.classifyCollectListResponse(200, "<html>登录豆瓣</html>", "text/html"), /登录/);
  assert.match(core.classifyResponse(200, "<html>not a detail</html>", "text/html"), /详情页/);
  let calls = 0;
  const waits = [];
  const result = await core.fetchDoubanHtml("https://movie.douban.com/subject/1/", {
    kind: "detail", maxRetries: 1, delay: async ms => waits.push(ms),
    fetchImpl: async () => { calls += 1; if (calls === 1) throw new Error("temporary"); return response(200, '<div id="info">IMDb: tt1</div>', { "content-type": "text/html" }); }
  });
  assert.equal(calls, 2);
  assert.equal(result.skipped, undefined);
  assert.equal(waits.length, 1);
});

test("404 skip state is carried into TV episode mapping audit", () => {
  const skipped = core.markEnrichmentSkipped(tv({ watchedDate: "2026-01-03" }), "豆瓣详情页 HTTP 404，不可用，已跳过", "2026-01-04T00:00:00Z");
  const audit = core.buildTvEpisodeMappingAudit([skipped], [episode(1)], "title.episode.tsv.gz");
  assert.equal(audit.unresolvedCount, 1);
  assert.match(audit.unresolved[0].reason, /404/);
  assert.equal(audit.tvRecords[0].mappedEpisodeCount, 0);
});

test("incomplete TVDB mapping excludes the whole season from the unified ZIP", () => {
  const exp = core.buildTvTimeLiberatorExport([tv()], [episode(1), episode(2)], {
    tvdbMappings: { tt2000001: { parentImdbId: "tt2000001", tvdbId: 880000, seasons: { "1": { episodes: { "1": 880001 } } } } }
  });
  assert.equal(exp.shows.length, 0);
  assert.equal(exp.counts.excludedSeasons, 1);
  assert.match(exp.unresolved[0].reason, /第 2 集/);
});

test("deterministic TV Time UUIDs are stable RFC-4122-shaped identifiers", () => {
  const first = core.deterministicUuid("show:tt2000001");
  assert.equal(first, core.deterministicUuid("show:tt2000001"));
  assert.match(first, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.notEqual(first, core.deterministicUuid("show:tt2000002"));
});

test("season task pilot explains why an invalid TV record produces no task", () => {
  const pilot = core.buildTvSeasonTaskPilot([tv({ imdbId: null })], [episode(1)]);
  assert.equal(pilot.envelope, null);
  assert.equal(pilot.tasks.length, 0);
  assert.match(pilot.error, /没有符合条件/);
  assert.match(pilot.unresolved[0].reason, /IMDb/);
});

test("season inference does not require a token when no missing-season candidate exists", async () => {
  let requests = 0;
  const result = await core.inferMissingTvSeasons([tv({ season: 1 })], "", {
    fetchImpl: async () => { requests += 1; return response(500, {}); }, maxRetries: 0
  });
  assert.equal(requests, 0);
  assert.equal(result.counts.recordsConsidered, 0);
  assert.equal(result.records[0].season, 1);
});

test("GM adapter rejects an already-aborted signal without opening a request", async () => {
  const controller = new AbortController();
  controller.abort();
  let called = false;
  const fetchImpl = core.createGmXmlHttpRequestFetch(() => { called = true; return {}; });
  await assert.rejects(() => fetchImpl("https://api.themoviedb.org/3/test", { signal: controller.signal }), error => error.name === "AbortError");
  assert.equal(called, false);
});

test("ZIP generator rejects unsafe names and makeZip creates a valid one-file archive", () => {
  assert.throws(() => core.makeZipFiles([["nested/file.txt", "x"]]), /根目录/);
  assert.throws(() => core.makeZipFiles([]), /至少/);
  const bytes = core.makeZip("audit.json", "{}\n");
  const entries = readZip(bytes);
  assert.equal(new TextDecoder().decode(entries["audit.json"].data), "{}\n");
});
