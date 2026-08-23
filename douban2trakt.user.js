// ==UserScript==
// @name         Douban to Trakt（TV Time ZIP）
// @namespace    https://github.com/RoyLaw/douban2trakt
// @version      1.1.1
// @description  从豆瓣“已看”全部分页生成可导入 Trakt TV Time 导入器的统一 ZIP；严格限速、可暂停、仅本地保存。
// @match        https://movie.douban.com/mine*
// @match        https://movie.douban.com/people/*/collect*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @connect      api.themoviedb.org
// @run-at       document-idle
// ==/UserScript==

(function (root, factory) {
  const core = factory();
  if (typeof module === 'object' && module.exports) module.exports = core;
  root.Douban2TraktCore = core;
  if (typeof window !== 'undefined' && typeof document !== 'undefined') core.startApp();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const DB_NAME = 'douban2trakt-safe-sample';
  const STORE = 'records';
  const META_STORE = 'meta';
  const PROGRESS_KEY = 'collect-progress';
  const DB_VERSION = 2;
  const SETTINGS_KEY = 'settings';
  const TMDB_TOKEN_STORAGE_KEY = 'douban2trakt.tmdb.read-access-token.v1';
  const MAX_INTERVAL_SECONDS = 600;
  const DEFAULT_INTERVAL_SETTINGS = Object.freeze({
    listMinSeconds: 8,
    listMaxSeconds: 15,
    detailMinSeconds: 4,
    detailMaxSeconds: 8
  });
  const MAX_DOUBAN_RETRIES = 2;
  const TVTIME_FILE_NAMES = [
    'shows.json',
    'movies.json',
    'favorites.json',
    'favorites.csv',
    'lists.json',
    'activity_history.csv'
  ];
  const TVTIME_ACTIVITY_HEADER = 'imdb_id,tvdb_id,type,title,season,episode,is_special,is_watched,watched_at,status,is_watchlisted,rating';
  const TVTIME_EXPORT_FORMAT = 'douban2trakt-tvtime-liberator-v1';
  const TVTIME_AUDIT_FORMAT = 'douban2trakt-tvtime-liberator-audit-v1';
  const TMDB_API_BASE = 'https://api.themoviedb.org/3';
  const TMDB_ATTRIBUTION = 'This product uses the TMDB API but is not endorsed or certified by TMDB.';
  const TMDB_WEBSITE = 'https://www.themoviedb.org';
  const TMDB_TOKEN_HELP = 'https://www.themoviedb.org/settings/api';
  const TMDB_DOCS = 'https://developer.themoviedb.org/docs/authentication-application';
  const TMDB_DEFAULT_DELAY_MS = 500;
  const TMDB_DEFAULT_RETRIES = 2;
  const TMDB_REQUEST_TIMEOUT_MS = 30000;

  function plainRequestHeaders(value) {
    const result = {};
    if (!value) return result;
    if (typeof value.forEach === 'function' && !Array.isArray(value)) {
      value.forEach((item, key) => { result[String(key)] = String(item); });
      return result;
    }
    Object.entries(value).forEach(([key, item]) => { result[String(key)] = String(item); });
    return result;
  }

  function gmResponseHeaders(value) {
    const map = new Map();
    String(value || '').split(/\r?\n/).forEach(line => {
      const separator = line.indexOf(':');
      if (separator <= 0) return;
      const key = line.slice(0, separator).trim().toLowerCase();
      const item = line.slice(separator + 1).trim();
      if (!key) return;
      map.set(key, map.has(key) ? `${map.get(key)}, ${item}` : item);
    });
    return {
      get(name) {
        return map.get(String(name || '').toLowerCase()) || null;
      }
    };
  }

  function gmResponse(details) {
    const responseText = details?.responseText != null ? String(details.responseText) :
      (typeof details?.response === 'string' ? details.response : '');
    const status = Number(details?.status) || 0;
    return {
      status,
      ok: status >= 200 && status < 300,
      headers: gmResponseHeaders(details?.responseHeaders),
      text: async () => responseText,
      json: async () => JSON.parse(responseText)
    };
  }

  function gmXmlHttpRequestFunction() {
    if (typeof GM_xmlhttpRequest === 'function') return GM_xmlhttpRequest;
    if (typeof globalThis !== 'undefined' && typeof globalThis.GM_xmlhttpRequest === 'function') {
      return globalThis.GM_xmlhttpRequest;
    }
    return null;
  }

  /**
   * Adapt Tampermonkey's callback-style cross-origin request API to the
   * Response-like contract used by the TMDB mapper.  The adapter intentionally
   * does not fall back to window.fetch: the userscript must use the narrowly
   * allow-listed @connect host.
   */
  function createGmXmlHttpRequestFetch(gmRequest) {
    const request = gmRequest || gmXmlHttpRequestFunction();
    if (typeof request !== 'function') {
      throw tmdbSafeError('Tampermonkey GM_xmlhttpRequest 不可用；请确认脚本已授权 api.themoviedb.org', 'TMDB_GM_UNAVAILABLE');
    }
    return function gmFetch(url, init) {
      const options = init || {};
      const signal = options.signal;
      if (signal?.aborted) return Promise.reject(tmdbAbortError());
      return new Promise((resolve, reject) => {
        let settled = false;
        let requestHandle = null;
        const cleanup = () => signal?.removeEventListener('abort', onAbort);
        const settle = (callback, value) => {
          if (settled) return;
          settled = true;
          cleanup();
          callback(value);
        };
        const onAbort = () => {
          if (settled) return;
          try { requestHandle?.abort?.(); } catch (_) {}
          settle(reject, tmdbAbortError());
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        const requestOptions = {
          method: String(options.method || 'GET').toUpperCase(),
          url: String(url),
          headers: plainRequestHeaders(options.headers),
          timeout: TMDB_REQUEST_TIMEOUT_MS,
          responseType: 'text',
          onload: details => settle(resolve, gmResponse(details)),
          onerror: () => settle(reject, tmdbSafeError('TMDB 网络请求失败', 'TMDB_NETWORK')),
          ontimeout: () => settle(reject, tmdbSafeError('TMDB 请求超时', 'TMDB_TIMEOUT')),
          onabort: () => settle(reject, tmdbAbortError())
        };
        try {
          requestHandle = request(requestOptions);
          if (signal?.aborted) onAbort();
        } catch (_) {
          settle(reject, tmdbSafeError('TMDB 网络请求失败', 'TMDB_NETWORK'));
        }
      });
    };
  }
  const TV_MANUAL_REASON = 'Trakt JSON 单集路径已验证失效；请使用整季任务并在 Trakt 页面人工确认日期';
  const TV_EPISODE_REASON = '仅依据本地 IMDb episode 数据集映射；同季各集沿用豆瓣该季看过日期';
  const TV_SEASON_TASK_FORMAT = 'douban2trakt-season-tasks-v1';
  const TV_SEASON_TASK_AUDIT_FORMAT = 'douban2trakt-tv-season-task-audit-v1';

  function subjectIdFromUrl(url) {
    return String(url || '').match(/\/subject\/(\d+)/)?.[1] || null;
  }

  function ratingFromClass(className) {
    const n = Number(String(className || '').match(/(?:^|\s)rating([1-5])-t(?:\s|$)/)?.[1]);
    return n || null;
  }

  function extractInfoFields(infoText, jsonLd) {
    const text = String(infoText || '');
    const schemaType = jsonLd && jsonLd['@type'];
    const imdbId = text.match(/IMDb:\s*(tt\d+)/i)?.[1] || null;
    const season = Number(text.match(/季数:\s*(\d+)/)?.[1]) || null;
    const episodes = Number(text.match(/集数:\s*(\d+)/)?.[1]) || null;
    const year = Number(jsonLd?.datePublished?.match(/^\d{4}/)?.[0]) || null;
    let mediaType = null;
    if (schemaType === 'Movie') mediaType = 'movie';
    else if (schemaType === 'TVSeries') mediaType = 'tv';
    else if (/上映日期:|片长:/.test(text) && !/首播:|集数:|季数:/.test(text)) mediaType = 'movie';
    else if (/首播:|集数:|季数:|单集片长:/.test(text)) mediaType = 'tv';
    return { imdbId, season, episodes, year, mediaType, schemaType: schemaType || null };
  }

  function parseJsonLd(doc) {
    for (const script of doc.querySelectorAll('script[type="application/ld+json"]')) {
      try {
        const value = JSON.parse(script.textContent || 'null');
        if (value && typeof value === 'object') return value;
      } catch (_) {}
    }
    return null;
  }

  function collectPathKey(url) {
    try {
      const value = new URL(String(url || ''));
      if (value.origin !== 'https://movie.douban.com') return null;
      if (value.pathname === '/mine') {
        if (value.searchParams.get('status') !== 'collect') return null;
        return '/mine?' + [...value.searchParams.entries()]
          .filter(([key]) => key !== 'start')
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, item]) => `${encodeURIComponent(key)}=${encodeURIComponent(item)}`).join('&');
      }
      const peoplePath = value.pathname.match(/^\/people\/[^/]+\/collect\/?$/i);
      if (!peoplePath) return null;
      return value.pathname.replace(/\/$/, '') + '?' + [...value.searchParams.entries()]
        .filter(([key]) => key !== 'start')
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, item]) => `${encodeURIComponent(key)}=${encodeURIComponent(item)}`).join('&');
    } catch (_) {
      return null;
    }
  }

  function collectPathIdentity(url) {
    try {
      const value = new URL(String(url || ''));
      if (value.origin !== 'https://movie.douban.com') return null;
      if (value.pathname === '/mine') {
        return value.searchParams.get('status') === 'collect' ? '/mine' : null;
      }
      if (/^\/people\/[^/]+\/collect\/?$/i.test(value.pathname)) {
        return value.pathname.replace(/\/$/, '');
      }
      return null;
    } catch (_) {
      return null;
    }
  }

  function sameCollectPath(left, right) {
    const leftIdentity = collectPathIdentity(left);
    const rightIdentity = collectPathIdentity(right);
    return Boolean(leftIdentity && leftIdentity === rightIdentity);
  }

  function normalizeCollectPageUrl(input, fallback) {
    const fallbackUrl = fallback || 'https://movie.douban.com/mine?status=collect';
    let value;
    try { value = new URL(String(input || fallbackUrl), fallbackUrl); } catch (_) { return null; }
    if (!collectPathKey(value.href)) return null;
    value.searchParams.delete('start');
    value.pathname = value.pathname.replace(/\/$/, '') || '/';
    value.searchParams.sort();
    return value.href;
  }

  function normalizeCollectCursorUrl(input, fallback) {
    const fallbackUrl = fallback || 'https://movie.douban.com/mine?status=collect';
    let value;
    try { value = new URL(String(input || fallbackUrl), fallbackUrl); } catch (_) { return null; }
    if (!collectPathKey(value.href)) return null;
    value.pathname = value.pathname.replace(/\/$/, '') || '/';
    return value.href;
  }

  function collectPageStart(input) {
    try {
      const value = new URL(String(input || ''));
      const start = value.searchParams.get('start');
      if (start == null || start === '') return 0;
      if (!/^\d+$/.test(start)) return null;
      return Number(start);
    } catch (_) { return null; }
  }

  function validateCollectNextUrl(nextUrl, currentUrl) {
    if (!nextUrl) return null;
    let next;
    try { next = new URL(String(nextUrl), String(currentUrl || '')); } catch (_) { return null; }
    if (!sameCollectPath(currentUrl, next.href)) return null;
    const currentStart = collectPageStart(currentUrl);
    const nextStart = collectPageStart(next.href);
    if (currentStart == null || nextStart == null || nextStart <= currentStart) return null;
    return next.href;
  }

  function extractCollectNextUrl(doc, baseUrl) {
    const link = doc?.querySelector?.('#paginator .next[href], #paginator .next a[href], .paginator .next[href], .paginator .next a[href], a.next[href]');
    const href = link?.getAttribute?.('href') || link?.href || null;
    return href ? new URL(href, baseUrl).href : null;
  }

  function parseCollectList(doc, baseUrl) {
    if (!doc || !doc.querySelector) throw new Error('豆瓣列表响应结构异常，缺少可识别的列表容器');
    const container = doc.querySelector('.grid-view, #content');
    if (!container) throw new Error('豆瓣列表响应结构异常，缺少已看列表容器');
    const rows = [];
    const items = doc.querySelectorAll('.grid-view .item, .item.comment-item');
    const seen = new Set();
    for (const item of items) {
      const link = item.querySelector('.title a[href*="/subject/"], a.nbg[href*="/subject/"]');
      const subjectUrl = link?.href || link?.getAttribute?.('href') || '';
      const subjectId = subjectIdFromUrl(subjectUrl);
      if (!subjectId || seen.has(subjectId)) continue;
      seen.add(subjectId);
      const ratingEl = item.querySelector('[class*="rating"][class*="-t"]');
      const title = item.querySelector('.title em')?.textContent?.trim() || link?.textContent?.trim() || '';
      rows.push({
        subjectId,
        subjectUrl: new URL(subjectUrl, baseUrl).href,
        title,
        watchedDate: item.querySelector('.date')?.textContent?.trim() || null,
        doubanRating: ratingFromClass(ratingEl?.className),
        comment: item.querySelector('.comment')?.textContent?.trim() || null,
        enriched: false,
        discoveredAt: new Date().toISOString()
      });
    }
    const rawNextUrl = extractCollectNextUrl(doc, baseUrl);
    const nextUrl = rawNextUrl ? validateCollectNextUrl(rawNextUrl, baseUrl) : null;
    if (rawNextUrl && !nextUrl) throw new Error('豆瓣列表的下一页链接不在同一已看路径或页码未递增，已硬停');
    return { rows, nextUrl, rawNextUrl };
  }

  function parseCurrentList(doc, baseUrl) {
    return parseCollectList(doc, baseUrl || (typeof location !== 'undefined' ? location.href : 'https://movie.douban.com/mine?status=collect')).rows;
  }

  function classifyCollectListResponse(status, text, contentType) {
    const body = String(text || '').slice(0, 200000);
    if (status === 403 || status === 429) return `豆瓣返回 HTTP ${status}`;
    if (status < 200 || status >= 300) return `豆瓣返回 HTTP ${status}`;
    if (contentType && !/html/i.test(contentType)) return '返回内容不是 HTML';
    const danger = /异常请求|异常访问|检测到有异常请求|访问过于频繁|请求过于频繁|captcha|验证码|sec\.douban|accounts\.douban\.com\/(?:passport\/)?login|登录豆瓣|请登录/i;
    if (danger.test(body)) return '检测到登录、验证码或异常访问页面';
    if (!/grid-view|paginator/i.test(body)) return '豆瓣列表响应结构异常';
    return null;
  }

  function collectDocumentHtmlForSafety(doc) {
    const root = doc?.documentElement;
    if (!root) return '';
    const clone = typeof root.cloneNode === 'function' ? root.cloneNode(true) : null;
    if (!clone) return String(root.outerHTML || '');
    clone.querySelector?.('#d2t-safe-panel')?.remove?.();
    return String(clone.outerHTML || '');
  }

  function parseCurrentListLegacy(doc) {
    const rows = [];
    const items = doc.querySelectorAll('.grid-view .item, .item.comment-item');
    const seen = new Set();
    for (const item of items) {
      const link = item.querySelector('.title a[href*="/subject/"], a.nbg[href*="/subject/"]');
      const subjectUrl = link?.href || '';
      const subjectId = subjectIdFromUrl(subjectUrl);
      if (!subjectId || seen.has(subjectId)) continue;
      seen.add(subjectId);
      const ratingEl = item.querySelector('[class*="rating"][class*="-t"]');
      const title = item.querySelector('.title em')?.textContent?.trim() || link?.textContent?.trim() || '';
      rows.push({
        subjectId,
        subjectUrl: new URL(subjectUrl, location.href).href,
        title,
        watchedDate: item.querySelector('.date')?.textContent?.trim() || null,
        doubanRating: ratingFromClass(ratingEl?.className),
        comment: item.querySelector('.comment')?.textContent?.trim() || null,
        enriched: false,
        discoveredAt: new Date().toISOString()
      });
    }
    return rows;
  }

  function parseDetailHtml(html, expectedSubjectId) {
    const doc = new DOMParser().parseFromString(String(html || ''), 'text/html');
    const actualId = subjectIdFromUrl(doc.querySelector('link[rel="canonical"]')?.href) ||
      subjectIdFromUrl(doc.querySelector('a[href*="/subject/"]')?.href);
    const info = doc.querySelector('#info');
    if (!info) throw new Error('详情页缺少 #info，可能是登录页、验证页或页面结构已变化');
    if (expectedSubjectId && actualId && actualId !== String(expectedSubjectId)) {
      throw new Error('详情页 subject ID 与请求不一致');
    }
    const fields = extractInfoFields(info.textContent || '', parseJsonLd(doc));
    return { ...fields, enriched: true, enrichedAt: new Date().toISOString() };
  }

  function classifyResponse(status, text, contentType) {
    const body = String(text || '').slice(0, 200000);
    if (status === 403 || status === 429) return `豆瓣返回 HTTP ${status}`;
    if (status < 200 || status >= 300) return `豆瓣返回 HTTP ${status}`;
    if (contentType && !/html/i.test(contentType)) return '返回内容不是 HTML';
    const danger = /异常请求|检测到有异常请求|访问过于频繁|请求过于频繁|captcha|验证码|sec\.douban|accounts\.douban\.com\/passport\/login/i;
    if (danger.test(body)) return '检测到登录、验证码或异常访问页面';
    if (!/id=["']info["']/.test(body)) return '返回内容不是预期的豆瓣详情页';
    return null;
  }

  function classifyDoubanDetailResponse(status, text, contentType) {
    const code = Number(status);
    if (code === 404 || code === 410) {
      return {
        action: 'skip',
        reason: `豆瓣详情页 HTTP ${code}，不可用，已跳过`
      };
    }
    const reason = classifyResponse(code, text, contentType);
    return reason ? { action: 'stop', reason } : { action: 'ok', reason: null };
  }

  function isEnrichmentPending(record) {
    return Boolean(record && record.enriched !== true && record.enrichmentSkipped !== true);
  }

  function markEnrichmentSkipped(record, reason, skippedAt) {
    return {
      ...(record || {}),
      enriched: false,
      enrichmentSkipped: true,
      enrichmentError: String(reason || '豆瓣详情页不可用，已跳过'),
      enrichmentSkippedAt: skippedAt || new Date().toISOString()
    };
  }

  // 豆瓣日期按上海时区正午解释。上海为 UTC+08:00，因此当天正午对应
  // UTC 04:00；显式校验日历日期，避免 JS Date 自动滚动无效日期。
  function shanghaiNoonToUtc(date) {
    const value = String(date || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
    const utc = new Date(value + 'T04:00:00Z');
    if (Number.isNaN(utc.getTime()) || utc.toISOString().slice(0, 10) !== value) return null;
    return value + 'T04:00:00Z';
  }

  function positiveInteger(value) {
    const number = Number(value);
    return Number.isInteger(number) && number > 0 ? number : null;
  }

  function normalizeIntervalSeconds(value, fallback, minimum) {
    const number = Number(value);
    if (!Number.isFinite(number)) return fallback;
    return Math.min(MAX_INTERVAL_SECONDS, Math.max(minimum, Math.floor(number)));
  }

  function normalizeIntervalSettings(value) {
    const source = value && typeof value === 'object' ? value : {};
    const listMinSeconds = normalizeIntervalSeconds(
      source.listMinSeconds, DEFAULT_INTERVAL_SETTINGS.listMinSeconds, 0);
    const detailMinSeconds = normalizeIntervalSeconds(
      source.detailMinSeconds, DEFAULT_INTERVAL_SETTINGS.detailMinSeconds, 0);
    const listMaxCandidate = normalizeIntervalSeconds(
      source.listMaxSeconds, DEFAULT_INTERVAL_SETTINGS.listMaxSeconds, 0);
    const detailMaxCandidate = normalizeIntervalSeconds(
      source.detailMaxSeconds, DEFAULT_INTERVAL_SETTINGS.detailMaxSeconds, 0);
    return {
      listMinSeconds,
      listMaxSeconds: Math.max(listMinSeconds, listMaxCandidate),
      detailMinSeconds,
      detailMaxSeconds: Math.max(detailMinSeconds, detailMaxCandidate)
    };
  }

  function randomDelayMsForSettings(settings, kind, random) {
    const normalized = normalizeIntervalSettings(settings);
    const prefix = kind === 'detail' ? 'detail' : 'list';
    return randomDelayMs(
      normalized[`${prefix}MinSeconds`] * 1000,
      normalized[`${prefix}MaxSeconds`] * 1000,
      random
    );
  }

  function shouldRetainTmdbToken(rememberChecked, tokenWasPersisted) {
    return Boolean(rememberChecked && tokenWasPersisted);
  }

  function gmFunction(name) {
    try {
      if (typeof globalThis !== 'undefined' && typeof globalThis[name] === 'function') {
        return globalThis[name];
      }
    } catch (_) {}
    try {
      if (name === 'GM_getValue' && typeof GM_getValue === 'function') return GM_getValue;
      if (name === 'GM_setValue' && typeof GM_setValue === 'function') return GM_setValue;
      if (name === 'GM_deleteValue' && typeof GM_deleteValue === 'function') return GM_deleteValue;
    } catch (_) {}
    return null;
  }

  function createGmTokenStorage(api) {
    const source = api || {};
    const get = source.get || gmFunction('GM_getValue');
    const set = source.set || gmFunction('GM_setValue');
    const remove = source.remove || gmFunction('GM_deleteValue');
    const unavailable = () => { throw new Error('Token 存储功能不可用'); };
    const storage = {
      async get() {
        if (typeof get !== 'function') return null;
        const value = await Promise.resolve(get(TMDB_TOKEN_STORAGE_KEY, ''));
        return String(value || '').trim() || null;
      },
      async set(value) {
        if (typeof set !== 'function') return unavailable();
        const token = String(value || '').trim();
        if (!token) return storage.remove();
        await Promise.resolve(set(TMDB_TOKEN_STORAGE_KEY, token));
      },
      async remove() {
        if (typeof remove !== 'function') return unavailable();
        await Promise.resolve(remove(TMDB_TOKEN_STORAGE_KEY));
      }
    };
    return storage;
  }

  function parseEpisodeTsvLine(line) {
    const fields = String(line == null ? '' : line).replace(/\r$/, '').split('\t');
    if (!fields[0] || fields[0].toLowerCase() === 'tconst') return null;
    if (!/^tt\d+$/i.test(fields[0]) || !/^tt\d+$/i.test(fields[1] || '')) return null;
    const parseNumber = value => value === '\\N' || value == null || value === '' ? null : Number(value);
    const seasonNumber = parseNumber(fields[2]);
    const episodeNumber = parseNumber(fields[3]);
    if ((seasonNumber != null && !Number.isInteger(seasonNumber)) ||
        (episodeNumber != null && !Number.isInteger(episodeNumber))) return null;
    return {
      tconst: fields[0],
      parentTConst: fields[1],
      seasonNumber,
      episodeNumber
    };
  }

  function episodeRowKey(parentTConst, seasonNumber) {
    return String(parentTConst || '').toLowerCase() + '\t' + String(seasonNumber);
  }

  function addAnchorRow(states, row, targetIds) {
    const key = String(row.tconst || '').toLowerCase();
    if (!targetIds.has(key)) return;
    if (!states[key]) {
      states[key] = {
        count: 0,
        parents: new Set(),
        seasons: new Set(),
        hasMissingSeason: false,
        firstParent: row.parentTConst || null
      };
    }
    const state = states[key];
    state.count += 1;
    if (row.parentTConst) state.parents.add(String(row.parentTConst).toLowerCase());
    const anchorSeason = positiveInteger(row.seasonNumber);
    if (anchorSeason) state.seasons.add(anchorSeason);
    else state.hasMissingSeason = true;
  }

  function buildAnchorStates(records, episodeRows) {
    const targetIds = new Set((records || [])
      .filter(record => record && record.mediaType === 'tv' && record.imdbId)
      .map(record => String(record.imdbId).toLowerCase()));
    const states = {};
    (episodeRows || []).forEach(row => {
      if (row) addAnchorRow(states, row, targetIds);
    });
    return states;
  }

  function buildEpisodeResolutions(records, anchorStates) {
    const resolutions = {};
    (records || []).forEach(record => {
      if (!record || record.mediaType !== 'tv' || !record.imdbId) return;
      const original = String(record.imdbId);
      const key = original.toLowerCase();
      if (resolutions[key]) return;
      const state = anchorStates && anchorStates[key];
      if (!state || !state.count) {
        resolutions[key] = {
          originalImdbId: original,
          effectiveParentImdbId: original,
          anchorSeasonNumber: null,
          resolutionType: 'parent',
          anchorRowCount: 0,
          conflict: false,
          reason: null
        };
        return;
      }
      const parents = Array.from(state.parents);
      const seasons = Array.from(state.seasons);
      const parent = state.firstParent || (parents[0] || original);
      const resolutionType = String(parent).toLowerCase() === key ? 'parent' : 'episode-to-parent';
      let reason = null;
      if (parents.length !== 1) reason = 'IMDb anchor 同时指向多个 parentTConst，无法安全归一化';
      else if (state.hasMissingSeason || seasons.length !== 1) reason = 'IMDb anchor 缺少或冲突的 seasonNumber，无法安全归一化';
      resolutions[key] = {
        originalImdbId: original,
        effectiveParentImdbId: parent,
        anchorSeasonNumber: seasons.length === 1 ? seasons[0] : null,
        resolutionType,
        anchorRowCount: state.count,
        conflict: Boolean(reason),
        reason
      };
    });
    return resolutions;
  }

  function getEpisodeResolutions(records, episodeRows, options) {
    const supplied = options && (options.resolutions || options.resolution);
    return supplied || buildEpisodeResolutions(records, buildAnchorStates(records, episodeRows));
  }

  function resolutionForRecord(record, resolutions) {
    const key = String(record && record.imdbId || '').toLowerCase();
    return resolutions && resolutions[key] ? resolutions[key] : {
      originalImdbId: record && record.imdbId || null,
      effectiveParentImdbId: record && record.imdbId || null,
      anchorSeasonNumber: null,
      resolutionType: 'parent',
      anchorRowCount: 0,
      conflict: false,
      reason: null
    };
  }

  function eligibleTvRecord(record) {
    return record && record.enriched === true &&
      record.mediaType === 'tv' &&
      Boolean(record.imdbId) &&
      Boolean(positiveInteger(record.season)) &&
      Boolean(shanghaiNoonToUtc(record.watchedDate));
  }

  function validImdbId(value) {
    return /^tt\d+$/i.test(String(value || '').trim());
  }

  function rowsForTvRecord(record, episodeRows, resolutions, options) {
    if (!eligibleTvRecord(record)) return [];
    const season = positiveInteger(record.season);
    const resolution = resolutionForRecord(record, resolutions);
    if (resolution.conflict ||
        (resolution.anchorSeasonNumber != null && resolution.anchorSeasonNumber !== season)) return [];
    const effectiveParent = resolution.effectiveParentImdbId || record.imdbId;
    const maxEpisodes = positiveInteger(record.episodes);
    const rows = (episodeRows || []).filter(row =>
      row && String(row.parentTConst || '').toLowerCase() === String(effectiveParent).toLowerCase() &&
      positiveInteger(row.seasonNumber) === season &&
      Boolean(positiveInteger(row.episodeNumber)) &&
      (options && options.allEpisodes ? true : (!maxEpisodes || row.episodeNumber <= maxEpisodes)));
    const seen = new Set();
    return rows.filter(row => {
      const key = String(row.tconst || '').toLowerCase();
      if (!/^tt\d+$/.test(key) || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  function seasonTaskId(showImdbId, season) {
    return `tv-season:${String(showImdbId || '').toLowerCase()}:s${season}`;
  }

  function seasonTaskKey(showImdbId, season) {
    return `${String(showImdbId || '').toLowerCase()}\t${season}`;
  }

  function tvSeasonRecordBase(record, resolution, matchedRows, reason) {
    const season = positiveInteger(record && record.season);
    const watchedAt = shanghaiNoonToUtc(record && record.watchedDate);
    const showImdbId = resolution?.effectiveParentImdbId || record?.imdbId || null;
    return {
      subjectId: record?.subjectId || '',
      title: record?.title || '',
      subjectUrl: record?.subjectUrl || '',
      originalImdbId: record?.imdbId || null,
      effectiveParentImdbId: showImdbId,
      showImdbId,
      season,
      watchedDate: record?.watchedDate || null,
      watchedAt,
      episodeCount: positiveInteger(record?.episodes) || (matchedRows || []).length || 0,
      matchedEpisodeCount: (matchedRows || []).length,
      resolutionType: resolution?.resolutionType || 'parent',
      anchorSeasonNumber: resolution?.anchorSeasonNumber ?? null,
      anchorRowCount: resolution?.anchorRowCount || 0,
      reason: reason || null
    };
  }

  function resolveTvSeasonRecord(record, episodeRows, resolutions) {
    const resolution = resolutionForRecord(record, resolutions);
    const matchedRows = rowsForTvRecord(record, episodeRows, resolutions);
    let reason = null;
    if (!record || record.mediaType !== 'tv') {
      reason = '不是电视剧记录';
    } else if (record.enriched !== true) {
      reason = '详情未补全，不能可靠确认 IMDb/季数；不会按标题推断电视剧';
    } else if (!validImdbId(record.imdbId)) {
      reason = '缺少有效的电视剧 IMDb ID';
    } else if (!positiveInteger(record.season)) {
      reason = '缺少正整数季数';
    } else if (!shanghaiNoonToUtc(record.watchedDate)) {
      reason = '缺少有效的看过日期';
    } else if (!validImdbId(resolution.effectiveParentImdbId)) {
      reason = 'IMDb anchor 没有有效的 parentTConst';
    } else if (resolution.conflict) {
      reason = resolution.reason || 'IMDb anchor 信息冲突，无法安全归一化';
    } else if (resolution.anchorSeasonNumber != null &&
        resolution.anchorSeasonNumber !== positiveInteger(record.season)) {
      reason = '豆瓣季号与 IMDb anchor 季号冲突，未覆盖豆瓣季号';
    } else if (!matchedRows.length) {
      reason = 'IMDb episode 数据集中没有匹配的 parentTConst/season/episode';
    }
    return {
      record,
      resolution,
      matchedRows,
      reason,
      base: tvSeasonRecordBase(record, resolution, matchedRows, reason)
    };
  }

  function compareSeasonCandidates(a, b) {
    const dateCompare = String(b.record?.watchedDate || '').localeCompare(String(a.record?.watchedDate || ''));
    if (dateCompare) return dateCompare;
    const subjectCompare = String(a.record?.subjectId || '').localeCompare(String(b.record?.subjectId || ''), 'en', { numeric: true });
    if (subjectCompare) return subjectCompare;
    const originalCompare = String(a.record?.imdbId || '').localeCompare(String(b.record?.imdbId || ''));
    if (originalCompare) return originalCompare;
    return String(a.record?.title || '').localeCompare(String(b.record?.title || ''));
  }

  function buildTvSeasonTasks(records, episodeRows, options) {
    const resolutions = getEpisodeResolutions(records, episodeRows, options);
    const tvRecords = sortRecords(records).filter(record => record && record.mediaType === 'tv');
    const resolved = tvRecords.map(record => resolveTvSeasonRecord(record, episodeRows, resolutions));
    const unresolved = resolved.filter(item => item.reason).map(item => ({
      ...item.base,
      imdbId: item.record?.imdbId || null,
      episodes: item.record?.episodes == null ? null : item.record.episodes,
      doubanRating: item.record?.doubanRating == null ? null : item.record.doubanRating,
      enriched: item.record?.enriched === true,
      reason: item.reason
    }));
    const groups = new Map();
    resolved.filter(item => !item.reason).forEach(item => {
      const showImdbId = item.base.showImdbId;
      const season = item.base.season;
      const key = seasonTaskKey(showImdbId, season);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(item);
    });
    const tasks = [];
    const duplicates = [];
    for (const [key, candidates] of groups.entries()) {
      const ordered = [...candidates].sort(compareSeasonCandidates);
      const selected = ordered[0];
      const base = selected.base;
      const task = {
        taskId: seasonTaskId(base.showImdbId, base.season),
        title: selected.record.title || '',
        subjectId: selected.record.subjectId || '',
        subjectUrl: selected.record.subjectUrl || '',
        showImdbId: base.showImdbId,
        originalImdbId: selected.record.imdbId || null,
        season: base.season,
        watchedDate: selected.record.watchedDate,
        watchedAt: base.watchedAt,
        episodeCount: Math.max(base.episodeCount, base.matchedEpisodeCount),
        matchedEpisodeCount: base.matchedEpisodeCount,
        status: 'pending'
      };
      tasks.push(task);
      if (ordered.length > 1) {
        duplicates.push({
          taskId: task.taskId,
          key,
          effectiveParentImdbId: base.showImdbId,
          season: base.season,
          selectedSubjectId: task.subjectId,
          selectedWatchedDate: task.watchedDate,
          duplicateCount: ordered.length,
          sourceSubjectIds: ordered.map(item => item.record.subjectId || ''),
          discardedSubjectIds: ordered.slice(1).map(item => item.record.subjectId || '')
        });
      }
    }
    tasks.sort((a, b) => a.taskId.localeCompare(b.taskId));
    duplicates.sort((a, b) => a.taskId.localeCompare(b.taskId));
    return { tasks, unresolved, duplicates, resolutions };
  }

  function buildTvSeasonTaskEnvelope(records, episodeRows, options) {
    const built = buildTvSeasonTasks(records, episodeRows, options);
    const pilot = Boolean(options && options.pilot);
    return {
      format: TV_SEASON_TASK_FORMAT,
      generatedAt: options?.generatedAt || new Date().toISOString(),
      datePolicy: 'other-date',
      tasks: pilot ? built.tasks.slice(0, 1) : built.tasks,
      unresolved: built.unresolved,
      duplicates: built.duplicates
    };
  }

  function buildTvSeasonTaskPilot(records, episodeRows, options) {
    const built = buildTvSeasonTasks(records, episodeRows, options);
    if (!built.tasks.length) {
      return { envelope: null, selected: null, tasks: [], unresolved: built.unresolved, duplicates: built.duplicates,
        error: '没有符合条件的电视剧整季任务（需要已补全、有效 IMDb、正整数季数、有效日期及匹配的 IMDb episode 数据）' };
    }
    const envelope = buildTvSeasonTaskEnvelope(records, episodeRows, { ...(options || {}), pilot: true });
    return { envelope, selected: envelope.tasks[0], tasks: envelope.tasks, unresolved: envelope.unresolved,
      duplicates: envelope.duplicates, error: null };
  }

  function buildTvSeasonTaskAudit(records, episodeRows, sourceFile, options) {
    const built = buildTvSeasonTasks(records, episodeRows, options);
    return {
      format: TV_SEASON_TASK_AUDIT_FORMAT,
      sourceFile: sourceFile || '',
      datasetRowsKept: (episodeRows || []).length,
      generatedAt: options?.generatedAt || new Date().toISOString(),
      datePolicy: 'other-date',
      tasks: built.tasks,
      unresolved: built.unresolved,
      duplicates: built.duplicates,
      resolutions: built.resolutions
    };
  }

  function validateSeasonTaskEnvelope(value) {
    const errors = [];
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return { valid: false, error: '文件根对象必须是 JSON object' };
    }
    if (value.format !== TV_SEASON_TASK_FORMAT) errors.push(`format 必须为 ${TV_SEASON_TASK_FORMAT}`);
    if (typeof value.generatedAt !== 'string' || Number.isNaN(Date.parse(value.generatedAt))) errors.push('generatedAt 不是有效日期');
    if (value.datePolicy !== 'other-date') errors.push('datePolicy 必须为 other-date');
    if (!Array.isArray(value.tasks)) errors.push('tasks 必须是数组');
    if (!Array.isArray(value.unresolved)) errors.push('unresolved 必须是数组');
    if (!Array.isArray(value.duplicates)) errors.push('duplicates 必须是数组');
    const tasks = Array.isArray(value.tasks) ? value.tasks : [];
    const ids = new Set();
    tasks.forEach((task, index) => {
      const prefix = `tasks[${index}]`;
      if (!task || typeof task !== 'object' || Array.isArray(task)) {
        errors.push(`${prefix} 必须是 object`);
        return;
      }
      for (const field of ['taskId', 'title', 'subjectId', 'subjectUrl', 'showImdbId', 'originalImdbId', 'watchedDate', 'watchedAt', 'status']) {
        if (typeof task[field] !== 'string' || !task[field]) errors.push(`${prefix}.${field} 必须是非空字符串`);
      }
      if (!validImdbId(task.showImdbId)) errors.push(`${prefix}.showImdbId 不是有效 IMDb ID`);
      if (!validImdbId(task.originalImdbId)) errors.push(`${prefix}.originalImdbId 不是有效 IMDb ID`);
      if (!positiveInteger(task.season)) errors.push(`${prefix}.season 必须是正整数`);
      if (!positiveInteger(task.episodeCount)) errors.push(`${prefix}.episodeCount 必须是正整数`);
      if (!positiveInteger(task.matchedEpisodeCount)) errors.push(`${prefix}.matchedEpisodeCount 必须是正整数`);
      if (positiveInteger(task.matchedEpisodeCount) && positiveInteger(task.episodeCount) &&
          task.matchedEpisodeCount > task.episodeCount) errors.push(`${prefix}.matchedEpisodeCount 不能大于 episodeCount`);
      const expectedWatchedAt = shanghaiNoonToUtc(task.watchedDate);
      if (!expectedWatchedAt || task.watchedAt !== expectedWatchedAt) errors.push(`${prefix}.watchedAt 必须与 watchedDate 的上海正午 UTC 值一致`);
      if (task.status !== 'pending') errors.push(`${prefix}.status 必须为 pending`);
      if (ids.has(task.taskId)) errors.push(`${prefix}.taskId 重复`);
      ids.add(task.taskId);
    });
    return { valid: !errors.length, error: errors.join('；') || null, envelope: !errors.length ? value : null };
  }

  function isValidSeasonTaskEnvelope(value) {
    return validateSeasonTaskEnvelope(value).valid;
  }

  function collectTvEpisodeMatches(records, episodeRows, options) {
    const resolutions = getEpisodeResolutions(records, episodeRows, options);
    const matches = [];
    sortRecords(records).forEach(record => {
      const watchedAt = shanghaiNoonToUtc(record && record.watchedDate);
      rowsForTvRecord(record, episodeRows, resolutions).forEach(row => {
        matches.push({ record, row, watchedAt });
      });
    });
    matches.sort((a, b) => {
      const subjectCompare = String(a.record.subjectId).localeCompare(String(b.record.subjectId), 'en', { numeric: true });
      if (subjectCompare) return subjectCompare;
      if (a.row.episodeNumber !== b.row.episodeNumber) return a.row.episodeNumber - b.row.episodeNumber;
      return String(a.row.tconst).localeCompare(String(b.row.tconst));
    });
    const seen = new Set();
    return matches.filter(match => {
      const key = String(match.row.tconst).toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  function buildTvEpisodeHistory(records, episodeRows, options) {
    return collectTvEpisodeMatches(records, episodeRows, options).map(match => ({
      imdb_id: match.row.tconst,
      type: 'episode',
      watched_at: match.watchedAt
    }));
  }

  function buildTvEpisodePilot(records, episodeRows, options) {
    const matches = collectTvEpisodeMatches(records, episodeRows, options);
    if (!matches.length) {
      return { item: null, selected: null, error: '没有符合条件的电视剧单集映射（需要已补全、IMDb、正整数季数、有效日期及匹配的 IMDb episode 数据）' };
    }
    const match = matches[0];
    return {
      item: {
        imdb_id: match.row.tconst,
        type: 'episode',
        watched_at: match.watchedAt
      },
      selected: {
        title: match.record.title || '',
        subjectId: match.record.subjectId,
        season: positiveInteger(match.record.season),
        episodeNumber: match.row.episodeNumber,
        episodeImdbId: match.row.tconst,
        watchedAt: match.watchedAt
      },
      error: null
    };
  }

  function buildTvEpisodeUnresolved(records, episodeRows, options) {
    const resolutions = getEpisodeResolutions(records, episodeRows, options);
    return sortRecords(records)
      .filter(record => record && record.mediaType === 'tv')
      .map(record => {
        const resolution = resolutionForRecord(record, resolutions);
        const matchedRows = rowsForTvRecord(record, episodeRows, resolutions);
        let reason = '';
        if (record.enrichmentSkipped === true) {
          reason = record.enrichmentError || '豆瓣详情页 HTTP 404/410，不可用，已跳过';
        } else if (record.enriched !== true) {
          reason = '详情未补全，不能可靠确认 IMDb/季数；不会按标题推断电视剧';
        } else if (!record.imdbId) {
          reason = '缺少电视剧 IMDb ID';
        } else if (!positiveInteger(record.season)) {
          reason = '缺少正整数季数';
        } else if (!shanghaiNoonToUtc(record.watchedDate)) {
          reason = '缺少有效的看过日期';
        } else if (resolution.conflict) {
          reason = resolution.reason || 'IMDb anchor 信息冲突，无法安全归一化';
        } else if (resolution.anchorSeasonNumber != null &&
            resolution.anchorSeasonNumber !== positiveInteger(record.season)) {
          reason = '豆瓣季号与 IMDb anchor 季号冲突，未覆盖豆瓣季号';
        } else if (!matchedRows.length) {
          reason = 'IMDb episode 数据集中没有匹配的 parentTConst/season/episode';
        } else if (positiveInteger(record.episodes) && matchedRows.length < positiveInteger(record.episodes)) {
          reason = 'IMDb episode 数据集匹配集数少于豆瓣记录的集数';
        }
        if (!reason) return null;
        return {
          subjectId: record.subjectId || '',
          title: record.title || '',
          subjectUrl: record.subjectUrl || '',
          imdbId: record.imdbId || null,
          season: record.season == null ? null : record.season,
          episodes: record.episodes == null ? null : record.episodes,
          watchedDate: record.watchedDate || null,
          doubanRating: record.doubanRating == null ? null : record.doubanRating,
          enriched: record.enriched === true,
          originalImdbId: resolution.originalImdbId || record.imdbId || null,
          effectiveParentImdbId: resolution.effectiveParentImdbId || null,
          anchorSeasonNumber: resolution.anchorSeasonNumber,
          resolutionType: resolution.resolutionType,
          anchorRowCount: resolution.anchorRowCount || 0,
          matchedEpisodeCount: matchedRows.length,
          reason
        };
      })
      .filter(Boolean);
  }

  function buildMovieWatchPilot(records) {
    const candidates = [...(records || [])]
      .filter(record => record && record.enriched === true &&
        record.mediaType === 'movie' &&
        Boolean(record.imdbId) &&
        Boolean(shanghaiNoonToUtc(record.watchedDate)))
      .sort((a, b) => String(a.subjectId).localeCompare(String(b.subjectId), 'en', { numeric: true }));
    if (!candidates.length) {
      return { item: null, selected: null, error: '没有符合条件的已补全电影记录（需要 IMDb、电影类型和有效看过日期）' };
    }
    const record = candidates[0];
    const watchedAt = shanghaiNoonToUtc(record.watchedDate);
    return {
      item: {
        imdb_id: record.imdbId,
        type: 'movie',
        watched_at: watchedAt
      },
      selected: {
        subjectId: record.subjectId,
        title: record.title || '',
        imdbId: record.imdbId,
        watchedDate: record.watchedDate,
        watchedAt
      },
      error: null
    };
  }

  function sortRecords(records) {
    return [...(records || [])].sort((a, b) =>
      String(a.subjectId).localeCompare(String(b.subjectId), 'en', { numeric: true }));
  }

  function buildMovieHistory(records) {
    return sortRecords(records)
      .filter(record => record && record.enriched === true &&
        record.mediaType === 'movie' &&
        Boolean(record.imdbId) &&
        Boolean(shanghaiNoonToUtc(record.watchedDate)))
      .map(record => ({
        imdb_id: record.imdbId,
        type: 'movie',
        watched_at: shanghaiNoonToUtc(record.watchedDate)
      }));
  }

  function buildMovieRatings(records) {
    return sortRecords(records)
      .filter(record => record && record.enriched === true &&
        record.mediaType === 'movie' &&
        Boolean(record.imdbId) &&
        Number.isInteger(record.doubanRating) &&
        record.doubanRating >= 1 &&
        record.doubanRating <= 5)
      .map(record => ({
        imdb_id: record.imdbId,
        type: 'movie',
        rating: record.doubanRating * 2
      }));
  }

  function buildTvManualReview(records) {
    return sortRecords(records)
      .filter(record => record && record.mediaType === 'tv')
      .map(record => ({
        subjectId: record.subjectId || '',
        title: record.title || '',
        subjectUrl: record.subjectUrl || '',
        imdbId: record.imdbId || null,
        season: record.season == null ? null : record.season,
        episodes: record.episodes == null ? null : record.episodes,
        watchedDate: record.watchedDate || null,
        doubanRating: record.doubanRating == null ? null : record.doubanRating,
        enriched: record.enriched === true,
        reason: TV_MANUAL_REASON
      }));
  }

  function unresolvedReason(record) {
    if (record?.enrichmentSkipped === true) {
      return record.enrichmentError || '豆瓣详情页 HTTP 404/410，不可用，已跳过';
    }
    if (!record || record.enriched !== true) {
      return '详情未补全，不能可靠判断电影/电视剧类型；标题不用于自动归类';
    }
    if (record.mediaType === 'movie') {
      if (!record.imdbId) return '电影缺少 IMDb ID';
      if (!shanghaiNoonToUtc(record.watchedDate)) return '电影缺少有效的看过日期';
      return '电影记录不满足当前安全导出条件';
    }
    return '无法可靠确定电影/电视剧类型；标题不用于自动归类';
  }

  function buildUnresolved(records) {
    return sortRecords(records)
      .filter(record => record && (record.enriched !== true ||
        (record.mediaType !== 'tv' &&
          (record.mediaType !== 'movie' ||
            !record.imdbId || !shanghaiNoonToUtc(record.watchedDate)))))
      .map(record => ({
        subjectId: record.subjectId || '',
        title: record.title || '',
        subjectUrl: record.subjectUrl || '',
        watchedDate: record.watchedDate || null,
        doubanRating: record.doubanRating == null ? null : record.doubanRating,
        enriched: record.enriched === true,
        reason: unresolvedReason(record)
      }));
  }

  function buildSafeExports(records) {
    const ordered = sortRecords(records);
    const history = buildMovieHistory(ordered);
    const ratings = buildMovieRatings(ordered);
    const tvManualReview = buildTvManualReview(ordered);
    return {
      history,
      ratings,
      tvManualReview,
      audit: ordered,
      unresolved: buildUnresolved(ordered)
    };
  }

  // TV Time Liberator stores local wall-clock timestamps rather than ISO UTC
  // timestamps.  Keep the same explicit Shanghai-noon date policy used by the
  // legacy JSON helpers, but serialize it in the Liberator form.
  function tvTimeDate(date) {
    const value = String(date || '').trim();
    return shanghaiNoonToUtc(value) ? `${value} 12:00:00` : null;
  }

  function tvTimeRating(value) {
    const rating = Number(value);
    return Number.isInteger(rating) && rating >= 1 && rating <= 5 ? rating * 2 : null;
  }

  // A small dependency-free UUID generator.  It is intentionally a stable
  // name-based UUID (version 5 marker + RFC 4122 variant), not a random ID, so
  // rerunning the export does not create duplicate TV Time objects.
  function deterministicUuid(key) {
    const value = `douban2trakt-tvtime:${String(key || '')}`;
    const hashes = [2166136261, 2246822519, 3266489917, 668265263];
    for (let index = 0; index < value.length; index++) {
      const code = value.charCodeAt(index);
      hashes[0] = Math.imul(hashes[0] ^ code, 16777619) >>> 0;
      hashes[1] = Math.imul(hashes[1] ^ (code + index), 3266489917) >>> 0;
      hashes[2] = Math.imul(hashes[2] ^ (code + (index * 31)), 2246822519) >>> 0;
      hashes[3] = Math.imul(hashes[3] ^ (code + (index * 131)), 668265263) >>> 0;
    }
    const bytes = new Uint8Array(16);
    const view = new DataView(bytes.buffer);
    hashes.forEach((hash, index) => view.setUint32(index * 4, hash >>> 0, false));
    bytes[6] = (bytes[6] & 0x0f) | 0x50;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }

  function compareMovieCandidates(a, b) {
    const dateCompare = String(b.watchedDate || '').localeCompare(String(a.watchedDate || ''));
    if (dateCompare) return dateCompare;
    const subjectCompare = String(a.subjectId || '').localeCompare(String(b.subjectId || ''), 'en', { numeric: true });
    if (subjectCompare) return subjectCompare;
    const imdbCompare = String(a.imdbId || '').localeCompare(String(b.imdbId || ''));
    if (imdbCompare) return imdbCompare;
    return String(a.title || '').localeCompare(String(b.title || ''));
  }

  function eligibleTvTimeMovie(record) {
    return record && record.enriched === true && record.mediaType === 'movie' &&
      validImdbId(record.imdbId) && Boolean(tvTimeDate(record.watchedDate));
  }

  function eligibleTvTimeTv(record) {
    return record && record.enriched === true && record.mediaType === 'tv' &&
      validImdbId(record.imdbId) && Boolean(positiveInteger(record.season)) &&
      Boolean(tvTimeDate(record.watchedDate));
  }

  function deduplicateMovieRecords(records) {
    const groups = new Map();
    sortRecords(records).filter(eligibleTvTimeMovie).forEach(record => {
      const key = String(record.imdbId).toLowerCase();
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(record);
    });
    return [...groups.values()].map(group => [...group].sort(compareMovieCandidates)[0])
      .sort((a, b) => {
        const imdbCompare = String(a.imdbId).toLowerCase().localeCompare(String(b.imdbId).toLowerCase());
        return imdbCompare || compareMovieCandidates(a, b);
      });
  }

  function tvTimeMovieEntry(record) {
    const watchedAt = tvTimeDate(record.watchedDate);
    return {
      id: { tvdb: null, imdb: String(record.imdbId).trim() },
      uuid: deterministicUuid(`movie:${String(record.imdbId).trim().toLowerCase()}`),
      title: record.title || '',
      created_at: watchedAt,
      watched_at: watchedAt,
      is_watched: true,
      rating: tvTimeRating(record.doubanRating)
    };
  }

  function tvTimeEpisodeRows(record, episodeRows, resolutions) {
    if (!eligibleTvTimeTv(record)) return [];
    const resolution = resolutionForRecord(record, resolutions);
    const season = positiveInteger(record.season);
    if (resolution.conflict ||
        (resolution.anchorSeasonNumber != null && resolution.anchorSeasonNumber !== season) ||
        !validImdbId(resolution.effectiveParentImdbId || record.imdbId)) return [];
    const parent = String(resolution.effectiveParentImdbId || record.imdbId).toLowerCase();
    const rows = (episodeRows || []).filter(row => row && validImdbId(row.tconst) &&
      validImdbId(row.parentTConst) && String(row.parentTConst).toLowerCase() === parent &&
      positiveInteger(row.seasonNumber) === season && positiveInteger(row.episodeNumber));
    // The new semantics are season-level: every positive integer episode in
    // the local IMDb dataset is watched.  Deduplicate by season/episode first;
    // if malformed duplicate rows disagree, the lexically smallest IMDb ID is
    // the deterministic choice.
    const byEpisode = new Map();
    rows.sort((a, b) => a.episodeNumber - b.episodeNumber ||
      String(a.tconst).localeCompare(String(b.tconst))).forEach(row => {
      const key = String(row.episodeNumber);
      if (!byEpisode.has(key)) byEpisode.set(key, row);
    });
    return [...byEpisode.values()].sort((a, b) => a.episodeNumber - b.episodeNumber ||
      String(a.tconst).localeCompare(String(b.tconst)));
  }

  function buildTvTimeUnresolved(records, episodeRows, resolutions) {
    return sortRecords(records).filter(record => record && record.mediaType === 'tv').map(record => {
      const resolution = resolutionForRecord(record, resolutions);
      const matchedRows = tvTimeEpisodeRows(record, episodeRows, resolutions);
      let reason = '';
      if (record.enrichmentSkipped === true) reason = record.enrichmentError || '豆瓣详情页 HTTP 404/410，不可用，已跳过';
      else if (record.enriched !== true) reason = '详情未补全，不能可靠确认 IMDb/季数；不会按标题推断电视剧';
      else if (!validImdbId(record.imdbId)) reason = '缺少有效的电视剧 IMDb ID';
      else if (!positiveInteger(record.season)) reason = '缺少正整数季数';
      else if (!tvTimeDate(record.watchedDate)) reason = '缺少有效的看过日期';
      else if (resolution.conflict) reason = resolution.reason || 'IMDb anchor 信息冲突，无法安全归一化';
      else if (resolution.anchorSeasonNumber != null &&
          resolution.anchorSeasonNumber !== positiveInteger(record.season)) {
        reason = '豆瓣季号与 IMDb anchor 季号冲突，未覆盖豆瓣季号';
      } else if (!matchedRows.length) reason = 'IMDb episode 数据集中没有匹配的 parentTConst/season/episode';
      if (!reason) return null;
      return {
        subjectId: record.subjectId || '',
        title: record.title || '',
        subjectUrl: record.subjectUrl || '',
        imdbId: record.imdbId || null,
        originalImdbId: resolution.originalImdbId || record.imdbId || null,
        effectiveParentImdbId: resolution.effectiveParentImdbId || null,
        season: record.season == null ? null : record.season,
        episodes: record.episodes == null ? null : record.episodes,
        watchedDate: record.watchedDate || null,
        doubanRating: record.doubanRating == null ? null : record.doubanRating,
        enriched: record.enriched === true,
        matchedEpisodeCount: matchedRows.length,
        reason
      };
    }).filter(Boolean);
  }

  function tvTimeEpisodeEntry(show, record, row, tvdbId) {
    const watchedAt = tvTimeDate(record.watchedDate);
    return {
      id: { tvdb: positiveInteger(tvdbId), imdb: String(row.tconst).trim() },
      number: positiveInteger(row.episodeNumber),
      special: false,
      is_watched: true,
      watched_at: watchedAt,
      rating: tvTimeRating(record.doubanRating)
    };
  }

  function buildTvTimeShows(records, episodeRows, options) {
    const resolutions = getEpisodeResolutions(records, episodeRows, options);
    const tvRecords = sortRecords(records).filter(record => record && record.mediaType === 'tv');
    const resolved = tvRecords.map(record => {
      const rows = tvTimeEpisodeRows(record, episodeRows, resolutions);
      const reason = buildTvTimeUnresolved([record], episodeRows, resolutions)[0]?.reason || null;
      return { record, rows, reason, resolution: resolutionForRecord(record, resolutions) };
    });
    const unresolved = resolved.filter(item => item.reason).map(item => ({
      ...item.record,
      imdbId: item.record.imdbId || null,
      reason: item.reason,
      matchedEpisodeCount: item.rows.length
    }));
    const groups = new Map();
    resolved.filter(item => !item.reason).forEach(item => {
      const parent = String(item.resolution.effectiveParentImdbId || item.record.imdbId).toLowerCase();
      const season = positiveInteger(item.record.season);
      const key = `${parent}\t${season}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(item);
    });
    const duplicates = [];
    const seasonEntries = [];
    for (const [key, candidates] of groups.entries()) {
      const ordered = [...candidates].sort((a, b) => compareSeasonCandidates(a, b));
      const selected = ordered[0];
      const parent = String(selected.resolution.effectiveParentImdbId || selected.record.imdbId).trim();
      const episodesByNumber = new Map();
      ordered.forEach(item => item.rows.forEach(row => {
        const episodeKey = String(row.episodeNumber);
        const previous = episodesByNumber.get(episodeKey);
        if (!previous || String(row.tconst).localeCompare(String(previous.tconst)) < 0) {
          episodesByNumber.set(episodeKey, { row, record: selected.record });
        }
      }));
      const episodes = [...episodesByNumber.values()]
        .sort((a, b) => a.row.episodeNumber - b.row.episodeNumber || String(a.row.tconst).localeCompare(String(b.row.tconst)))
        .map(item => tvTimeEpisodeEntry(null, selected.record, item.row));
      const seasonEntry = {
        parentImdbId: parent,
        season: positiveInteger(selected.record.season),
        title: selected.record.title || '',
        watchedDate: selected.record.watchedDate,
        watchedAt: tvTimeDate(selected.record.watchedDate),
        episodes,
        selectedSubjectId: selected.record.subjectId || '',
        sourceSubjectIds: ordered.map(item => item.record.subjectId || '')
      };
      seasonEntries.push(seasonEntry);
      if (ordered.length > 1) {
        duplicates.push({
          key,
          effectiveParentImdbId: parent,
          season: seasonEntry.season,
          selectedSubjectId: seasonEntry.selectedSubjectId,
          selectedWatchedDate: seasonEntry.watchedDate,
          duplicateCount: ordered.length,
          sourceSubjectIds: seasonEntry.sourceSubjectIds,
          discardedSubjectIds: ordered.slice(1).map(item => item.record.subjectId || '')
        });
      }
    }
    const showGroups = new Map();
    seasonEntries.forEach(entry => {
      const key = entry.parentImdbId.toLowerCase();
      if (!showGroups.has(key)) showGroups.set(key, []);
      showGroups.get(key).push(entry);
    });
    const shows = [...showGroups.entries()].map(([key, seasons]) => {
      const orderedSeasons = [...seasons].sort((a, b) => a.season - b.season || a.watchedDate.localeCompare(b.watchedDate));
      const titleSource = [...seasons].sort((a, b) =>
        String(b.watchedDate).localeCompare(String(a.watchedDate)) ||
        String(a.selectedSubjectId).localeCompare(String(b.selectedSubjectId), 'en', { numeric: true }) ||
        String(a.title).localeCompare(String(b.title)))[0];
      const createdAt = [...seasons].sort((a, b) => String(a.watchedDate).localeCompare(String(b.watchedDate)))[0].watchedAt;
      return {
        uuid: deterministicUuid(`show:${key}`),
        id: { tvdb: null, imdb: key },
        created_at: createdAt,
        title: titleSource.title || key,
        status: 'continuing',
        seasons: orderedSeasons.map(season => ({ number: season.season, episodes: season.episodes }))
      };
    }).sort((a, b) => String(a.id.imdb).localeCompare(String(b.id.imdb)));
    return { shows, unresolved, duplicates, resolutions, seasonEntries };
  }

  function tmdbAbortError() {
    const error = new Error('TMDB 映射已暂停');
    error.name = 'AbortError';
    return error;
  }

  function tmdbSafeError(message, code) {
    const error = new Error(message);
    if (code) error.code = code;
    return error;
  }

  function tmdbHeaderValue(headers, name) {
    try {
      return headers && typeof headers.get === 'function' ? headers.get(name) : null;
    } catch (_) {
      return null;
    }
  }

  function tmdbRetryAfterMs(headers) {
    const value = tmdbHeaderValue(headers, 'Retry-After');
    if (!value) return null;
    const seconds = Number(String(value).trim());
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(600000, Math.round(seconds * 1000));
    const timestamp = Date.parse(String(value));
    if (!Number.isNaN(timestamp)) return Math.min(600000, Math.max(0, timestamp - Date.now()));
    return null;
  }

  function tmdbCandidateEpisodeId(episode) {
    return episode?.id?.imdb || episode?.episodeImdbId || episode?.imdbId || episode?.tconst || null;
  }

  function normalizeTmdbCandidates(candidates) {
    const rawSource = Array.isArray(candidates) ? candidates :
      (Array.isArray(candidates?.seasonEntries) ? candidates.seasonEntries :
        (Array.isArray(candidates?.candidates) ? candidates.candidates :
          (Array.isArray(candidates?.shows) ? candidates.shows : [])));
    const source = [];
    rawSource.forEach(entry => {
      if (Array.isArray(entry?.seasons) && entry.season == null && entry.number == null) {
        entry.seasons.forEach(season => source.push({
          ...season,
          parentImdbId: season.parentImdbId || season.showImdbId || entry.parentImdbId || entry.showImdbId || entry.imdbId || entry.id?.imdb,
          title: season.title || entry.title || ''
        }));
      } else {
        source.push(entry);
      }
    });
    const shows = new Map();
    source.forEach(entry => {
      const parentImdbId = String(entry?.parentImdbId || entry?.showImdbId || entry?.imdbId || '').trim();
      const season = positiveInteger(entry?.season || entry?.number);
      if (!validImdbId(parentImdbId) || !season) return;
      const showKey = parentImdbId.toLowerCase();
      if (!shows.has(showKey)) {
        shows.set(showKey, {
          parentImdbId,
          title: entry?.title || '',
          seasons: new Map()
        });
      }
      const show = shows.get(showKey);
      if (!show.title && entry?.title) show.title = entry.title;
      if (!show.seasons.has(season)) show.seasons.set(season, { season, title: entry?.title || show.title, episodes: new Map() });
      const targetSeason = show.seasons.get(season);
      const episodes = Array.isArray(entry?.episodes) ? entry.episodes : [];
      episodes.forEach(episode => {
        const number = positiveInteger(episode?.number || episode?.episode || episode?.episodeNumber);
        const episodeImdbId = String(tmdbCandidateEpisodeId(episode) || '').trim();
        if (!number || !validImdbId(episodeImdbId)) return;
        const key = String(number);
        if (!targetSeason.episodes.has(key) || episodeImdbId.localeCompare(targetSeason.episodes.get(key).episodeImdbId) < 0) {
          targetSeason.episodes.set(key, { number, episodeImdbId });
        }
      });
    });
    return [...shows.values()]
      .map(show => ({
        ...show,
        seasons: [...show.seasons.values()]
          .map(season => ({ ...season, episodes: [...season.episodes.values()].sort((a, b) => a.number - b.number) }))
          .sort((a, b) => a.season - b.season)
      }))
      .sort((a, b) => a.parentImdbId.localeCompare(b.parentImdbId));
  }

  async function tmdbRequestJson(path, token, state) {
    const signal = state.signal;
    if (signal?.aborted) throw tmdbAbortError();
    if (state.requestCount > 0) await state.delayImpl(state.delayMs, signal);
    if (signal?.aborted) throw tmdbAbortError();
    let attempt = 0;
    while (true) {
      if (signal?.aborted) throw tmdbAbortError();
      state.requestCount += 1;
      state.onProgress?.({ phase: 'request', requests: state.requestCount, path });
      let response;
      try {
        response = await state.fetchImpl(`${TMDB_API_BASE}${path}`, {
          method: 'GET',
          headers: { Accept: 'application/json', Authorization: `Bearer ${state.token}` },
          signal
        });
      } catch (error) {
        if (error?.name === 'AbortError' || signal?.aborted) throw tmdbAbortError();
        if (attempt < state.maxRetries) {
          const wait = Math.min(600000, 1000 * (2 ** attempt));
          attempt += 1;
          await state.delayImpl(wait, signal);
          continue;
        }
        throw tmdbSafeError('TMDB 网络请求失败，重试次数已用尽', 'TMDB_NETWORK');
      }
      const status = Number(response?.status) || 0;
      if (status === 401 || status === 403) {
        throw tmdbSafeError(`TMDB 凭据无效或无权限（HTTP ${status}）`, 'TMDB_AUTH');
      }
      const isRateLimited = status === 429;
      const isServerError = status >= 500 && status <= 599;
      if (isRateLimited || isServerError) {
        if (attempt < state.maxRetries) {
          const retryAfter = isRateLimited ? tmdbRetryAfterMs(response?.headers) : null;
          const wait = retryAfter == null ? Math.min(600000, 1000 * (2 ** attempt)) : retryAfter;
          attempt += 1;
          await state.delayImpl(wait, signal);
          continue;
        }
        throw tmdbSafeError(isRateLimited ? 'TMDB 请求受限（HTTP 429），重试次数已用尽' :
          `TMDB 服务暂时不可用（HTTP ${status}），重试次数已用尽`, isRateLimited ? 'TMDB_RATE_LIMIT' : 'TMDB_SERVER');
      }
      if (status < 200 || status >= 300 || response?.ok === false) {
        throw tmdbSafeError(`TMDB 返回 HTTP ${status || '未知状态'}`, 'TMDB_HTTP');
      }
      try {
        return await response.json();
      } catch (_) {
        throw tmdbSafeError('TMDB 返回内容不是有效 JSON', 'TMDB_JSON');
      }
    }
  }

  function tmdbFindTvResult(data, parentImdbId) {
    const results = Array.isArray(data?.tv_results) ? data.tv_results : [];
    const key = String(parentImdbId).toLowerCase();
    const exact = results.filter(result => String(result?.imdb_id || '').toLowerCase() === key);
    if (exact.length === 1) return exact[0];
    if (results.length === 1 && !results[0]?.imdb_id) return results[0];
    return null;
  }

  function tmdbMappingUnresolved(show, season, episode, reason) {
    const item = {
      parentImdbId: show.parentImdbId,
      title: show.title || '',
      scope: episode ? 'episode' : (season ? 'season' : 'show'),
      reason: String(reason || '未能取得有效 TVDB ID')
    };
    if (season) item.season = season;
    if (episode) {
      item.episode = episode.number;
      item.episodeImdbId = episode.episodeImdbId;
    }
    return item;
  }

  /**
   * Resolve the TVDB identifiers needed by the TV Time importer through TMDB.
   * The function is deliberately independent of the DOM and accepts injected
   * fetch/delay functions so tests never need a real token or network access.
   */
  async function resolveTmdbTvdbMappings(candidates, token, options) {
    const rawToken = String(token || '').trim();
    const normalizedToken = rawToken.replace(/^Bearer\s+/i, '').trim();
    if (!normalizedToken) {
      throw tmdbSafeError(`需要 TMDB API Read Access Token；请在 ${TMDB_TOKEN_HELP} 申请后粘贴到面板`, 'TMDB_TOKEN_REQUIRED');
    }
    const opts = options || {};
    const fetchImpl = opts.fetchImpl || opts.fetch || null;
    if (typeof fetchImpl !== 'function') throw tmdbSafeError('未提供 TMDB 请求适配器；浏览器导出必须使用 Tampermonkey GM_xmlhttpRequest', 'TMDB_FETCH_UNAVAILABLE');
    const delayImpl = typeof opts.delay === 'function' ? opts.delay : abortableDelay;
    const state = {
      token: normalizedToken,
      fetchImpl,
      delayImpl,
      delayMs: Number.isFinite(Number(opts.delayMs)) && Number(opts.delayMs) >= 0 ? Number(opts.delayMs) : TMDB_DEFAULT_DELAY_MS,
      maxRetries: Number.isInteger(opts.maxRetries) && opts.maxRetries >= 0 ? opts.maxRetries : TMDB_DEFAULT_RETRIES,
      signal: opts.signal,
      requestCount: 0,
      onProgress: typeof opts.onProgress === 'function' ? opts.onProgress : null
    };
    const shows = normalizeTmdbCandidates(candidates);
    const mappings = {};
    const unresolved = [];
    const counts = {
      showsRequested: shows.length,
      showsMapped: 0,
      seasonsRequested: shows.reduce((sum, show) => sum + show.seasons.length, 0),
      seasonsMapped: 0,
      episodesRequested: shows.reduce((sum, show) => sum + show.seasons.reduce((n, season) => n + season.episodes.length, 0), 0),
      episodesMapped: 0,
      excludedSeasons: 0,
      requests: 0
    };
    const report = info => {
      if (!state.onProgress) return;
      state.onProgress({ ...info, requests: state.requestCount, shows: shows.length });
    };
    for (const show of shows) {
      report({ phase: 'find', parentImdbId: show.parentImdbId, title: show.title });
      let findResult;
      try {
        const findData = await tmdbRequestJson(`/find/${encodeURIComponent(show.parentImdbId)}?external_source=imdb_id`, normalizedToken, state);
        findResult = tmdbFindTvResult(findData, show.parentImdbId);
        if (!findResult || !positiveInteger(findResult.id)) {
          throw tmdbSafeError('TMDB find 未得到唯一匹配的 tv_results', 'TMDB_FIND_UNRESOLVED');
        }
      } catch (error) {
        if (error?.code === 'TMDB_AUTH' || error?.name === 'AbortError') throw error;
        show.seasons.forEach(season => { counts.excludedSeasons += 1; });
        unresolved.push(tmdbMappingUnresolved(show, null, null, error?.message || 'TMDB find 映射失败'));
        continue;
      }
      const mapping = {
        parentImdbId: show.parentImdbId,
        tmdbShowId: positiveInteger(findResult.id),
        tvdbId: null,
        seasons: {}
      };
      report({ phase: 'show-external-ids', parentImdbId: show.parentImdbId, tmdbShowId: mapping.tmdbShowId, title: show.title });
      try {
        const external = await tmdbRequestJson(`/tv/${mapping.tmdbShowId}/external_ids`, normalizedToken, state);
        if (external?.imdb_id && String(external.imdb_id).toLowerCase() !== show.parentImdbId.toLowerCase()) {
          throw tmdbSafeError('TMDB show IMDb 与本地 parent IMDb 冲突', 'TMDB_CONFLICT');
        }
        mapping.tvdbId = positiveInteger(external?.tvdb_id);
        if (!mapping.tvdbId) throw tmdbSafeError('TMDB show 缺少有效 TVDB ID', 'TMDB_SHOW_TVDB_MISSING');
        counts.showsMapped += 1;
      } catch (error) {
        if (error?.code === 'TMDB_AUTH' || error?.name === 'AbortError') throw error;
        show.seasons.forEach(season => { counts.excludedSeasons += 1; });
        unresolved.push(tmdbMappingUnresolved(show, null, null, error?.message || 'TMDB show TVDB 映射失败'));
        continue;
      }
      for (const season of show.seasons) {
        const seasonKey = String(season.season);
        const seasonMapping = { season: season.season, episodes: {} };
        let seasonComplete = true;
        report({ phase: 'episodes', parentImdbId: show.parentImdbId, season: season.season, title: show.title });
        for (const episode of season.episodes) {
          try {
            const external = await tmdbRequestJson(`/tv/${mapping.tmdbShowId}/season/${season.season}/episode/${episode.number}/external_ids`, normalizedToken, state);
            if (external?.imdb_id && String(external.imdb_id).toLowerCase() !== episode.episodeImdbId.toLowerCase()) {
              throw tmdbSafeError('TMDB episode IMDb 与本地 episode IMDb 冲突', 'TMDB_CONFLICT');
            }
            const tvdbId = positiveInteger(external?.tvdb_id);
            if (!tvdbId) throw tmdbSafeError('TMDB episode 缺少有效 TVDB ID', 'TMDB_EPISODE_TVDB_MISSING');
            seasonMapping.episodes[String(episode.number)] = {
              season: season.season,
              episode: episode.number,
              episodeImdbId: episode.episodeImdbId,
              tvdbId
            };
            counts.episodesMapped += 1;
          } catch (error) {
            if (error?.code === 'TMDB_AUTH' || error?.name === 'AbortError') throw error;
            seasonComplete = false;
            unresolved.push(tmdbMappingUnresolved(show, season, episode, error?.message || 'TMDB episode TVDB 映射失败'));
          }
        }
        if (seasonComplete && season.episodes.length > 0) counts.seasonsMapped += 1;
        if (!seasonComplete || !season.episodes.length) counts.excludedSeasons += 1;
        mapping.seasons[seasonKey] = seasonMapping;
      }
      mappings[show.parentImdbId.toLowerCase()] = mapping;
    }
    counts.requests = state.requestCount;
    report({ phase: 'complete', title: '', counts });
    return { mappings, unresolved, counts, candidates: shows };
  }

  const resolveTvdbMappings = resolveTmdbTvdbMappings;

  function missingSeasonInferenceCandidate(record) {
    return record && record.enriched === true && record.mediaType === 'tv' &&
      validImdbId(record.imdbId) && !positiveInteger(record.season);
  }

  function seasonInferenceItem(record, reason, extra) {
    return {
      subjectId: record?.subjectId || '',
      title: record?.title || '',
      subjectUrl: record?.subjectUrl || '',
      imdbId: record?.imdbId || null,
      originalSeason: record?.season == null ? null : record.season,
      reason: String(reason || 'TMDB 未能保守推断为唯一第一季'),
      ...(extra || {})
    };
  }

  /**
   * Conservatively infer season 1 only when TMDB proves that a show has one
   * and only one standard season.  Returned records are clones for export;
   * callers must not write them back to the IndexedDB cache.
   */
  async function inferMissingTvSeasons(records, token, options) {
    const sourceRecords = [...(records || [])];
    const candidateRecords = sourceRecords.filter(missingSeasonInferenceCandidate);
    const emptyCounts = {
      recordsConsidered: 0,
      showsRequested: 0,
      showsInferred: 0,
      recordsInferred: 0,
      unresolved: 0,
      requests: 0
    };
    if (!candidateRecords.length) {
      return { records: sourceRecords, details: [], unresolved: [], counts: emptyCounts };
    }
    const rawToken = String(token || '').trim();
    const normalizedToken = rawToken.replace(/^Bearer\s+/i, '').trim();
    if (!normalizedToken) {
      throw tmdbSafeError(`需要 TMDB API Read Access Token；请在 ${TMDB_TOKEN_HELP} 申请后粘贴到面板`, 'TMDB_TOKEN_REQUIRED');
    }
    const opts = options || {};
    const fetchImpl = opts.fetchImpl || opts.fetch || null;
    if (typeof fetchImpl !== 'function') {
      throw tmdbSafeError('未提供 TMDB 请求适配器；浏览器导出必须使用 Tampermonkey GM_xmlhttpRequest', 'TMDB_FETCH_UNAVAILABLE');
    }
    const delayImpl = typeof opts.delay === 'function' ? opts.delay : abortableDelay;
    const state = {
      token: normalizedToken,
      fetchImpl,
      delayImpl,
      delayMs: Number.isFinite(Number(opts.delayMs)) && Number(opts.delayMs) >= 0 ? Number(opts.delayMs) : TMDB_DEFAULT_DELAY_MS,
      maxRetries: Number.isInteger(opts.maxRetries) && opts.maxRetries >= 0 ? opts.maxRetries : TMDB_DEFAULT_RETRIES,
      signal: opts.signal,
      requestCount: 0,
      onProgress: typeof opts.onProgress === 'function' ? opts.onProgress : null
    };
    const groups = new Map();
    candidateRecords.forEach(record => {
      const key = String(record.imdbId).toLowerCase();
      if (!groups.has(key)) groups.set(key, { imdbId: String(record.imdbId), records: [] });
      groups.get(key).records.push(record);
    });
    const counts = {
      recordsConsidered: candidateRecords.length,
      showsRequested: groups.size,
      showsInferred: 0,
      recordsInferred: 0,
      unresolved: 0,
      requests: 0
    };
    const details = [];
    const unresolved = [];
    const inferredByImdb = new Map();
    const report = info => {
      if (!state.onProgress) return;
      state.onProgress({ ...info, requests: state.requestCount, counts: { ...counts } });
    };
    for (const group of [...groups.values()].sort((a, b) => a.imdbId.localeCompare(b.imdbId))) {
      const sample = group.records[0];
      let inference = null;
      let failure = null;
      report({ phase: 'season-inference-find', parentImdbId: group.imdbId, title: sample.title || '' });
      try {
        const findData = await tmdbRequestJson(`/find/${encodeURIComponent(group.imdbId)}?external_source=imdb_id`, normalizedToken, state);
        const findResult = tmdbFindTvResult(findData, group.imdbId);
        if (!findResult || !positiveInteger(findResult.id)) {
          throw tmdbSafeError('TMDB find 未得到唯一匹配的 tv_results', 'TMDB_FIND_UNRESOLVED');
        }
        const tmdbShowId = positiveInteger(findResult.id);
        report({ phase: 'season-inference-details', parentImdbId: group.imdbId, tmdbShowId, title: sample.title || '' });
        const showDetails = await tmdbRequestJson(`/tv/${tmdbShowId}`, normalizedToken, state);
        const standardSeasons = Array.isArray(showDetails?.seasons) ? showDetails.seasons
          .filter(season => positiveInteger(season?.season_number)) : [];
        const standardNumbers = [...new Set(standardSeasons.map(season => positiveInteger(season.season_number)))].sort((a, b) => a - b);
        if (standardNumbers.length !== 1 || standardNumbers[0] !== 1) {
          throw tmdbSafeError('TMDB 标准季不是唯一第一季，未作季号推断', 'TMDB_SEASON_INFERENCE_UNRESOLVED');
        }
        if (showDetails?.number_of_seasons != null) {
          const declaredSeasons = Number(showDetails.number_of_seasons);
          if (!Number.isInteger(declaredSeasons) || declaredSeasons !== 1) {
            throw tmdbSafeError('TMDB number_of_seasons 与唯一标准第一季冲突', 'TMDB_SEASON_INFERENCE_CONFLICT');
          }
        }
        const seasonOne = standardSeasons.find(season => positiveInteger(season.season_number) === 1);
        const episodeCount = positiveInteger(seasonOne?.episode_count);
        inference = {
          season: 1,
          episodes: episodeCount || null,
          seasonSource: 'tmdb-single-standard-season',
          tmdbShowId,
          seasonInferenceReason: 'TMDB 详情仅含唯一标准第一季，且 number_of_seasons 无冲突'
        };
      } catch (error) {
        if (error?.code === 'TMDB_AUTH' || error?.name === 'AbortError') throw error;
        failure = error?.message || 'TMDB 单季推断失败';
      }
      if (!inference) {
        counts.unresolved += group.records.length;
        group.records.forEach(record => unresolved.push(seasonInferenceItem(record, failure)));
        continue;
      }
      counts.showsInferred += 1;
      counts.recordsInferred += group.records.length;
      inferredByImdb.set(group.imdbId.toLowerCase(), inference);
      group.records.forEach(record => details.push(seasonInferenceItem(record, null, {
        season: inference.season,
        episodes: inference.episodes,
        seasonSource: inference.seasonSource,
        tmdbShowId: inference.tmdbShowId,
        reason: inference.seasonInferenceReason
      })));
    }
    counts.requests = state.requestCount;
    const inferredRecords = sourceRecords.map(record => {
      const inference = inferredByImdb.get(String(record?.imdbId || '').toLowerCase());
      if (!inference || !missingSeasonInferenceCandidate(record)) return record;
      return { ...record, ...inference };
    });
    report({ phase: 'season-inference-complete', title: '' });
    return { records: inferredRecords, details, unresolved, counts };
  }

  function mappingEpisodeValue(showMapping, season, episode) {
    const seasons = showMapping?.seasons || showMapping?.seasonMappings || {};
    const seasonMap = Array.isArray(seasons) ? seasons.find(item => positiveInteger(item?.season) === season) :
      (seasons[String(season)] || seasons[season]);
    const episodes = seasonMap?.episodes || showMapping?.episodes || {};
    let value = Array.isArray(episodes) ? episodes.find(item =>
      positiveInteger(item?.season || season) === season && positiveInteger(item?.episode || item?.number || item?.episodeNumber) === episode) :
      (episodes[`${season}\t${episode}`] || episodes[`${season}/${episode}`] || episodes[`${season}:${episode}`] || episodes[String(episode)]);
    if (value == null && seasonMap && seasonMap[String(episode)] != null) value = seasonMap[String(episode)];
    if (value == null) return null;
    if (typeof value === 'number' || typeof value === 'string') return { tvdbId: positiveInteger(value) };
    return {
      tvdbId: positiveInteger(value.tvdbId || value.episodeTvdbId || value.tvdb || value.id?.tvdb),
      episodeImdbId: value.episodeImdbId || value.imdbId || value.id?.imdb || null
    };
  }

  function normalizeTvdbMappings(value) {
    const source = value?.mappings || value?.shows || value || {};
    const entries = Array.isArray(source) ? source : Object.entries(source).map(([key, mapping]) => ({ key, mapping }));
    const result = {};
    entries.forEach(entry => {
      const mapping = entry?.mapping || entry;
      const imdbId = String(mapping?.parentImdbId || mapping?.showImdbId || mapping?.imdbId || mapping?.id?.imdb || entry?.key || '').trim();
      if (!validImdbId(imdbId)) return;
      result[imdbId.toLowerCase()] = {
        parentImdbId: imdbId,
        tmdbShowId: positiveInteger(mapping.tmdbShowId || mapping.tmdbId || mapping.id?.tmdb),
        tvdbId: positiveInteger(mapping.tvdbId || mapping.showTvdbId || mapping.id?.tvdb),
        seasons: mapping.seasons || mapping.seasonMappings || {},
        episodes: mapping.episodes || {}
      };
    });
    return result;
  }

  function applyTvdbMappings(builtShows, tvdbMappings) {
    const normalized = normalizeTvdbMappings(tvdbMappings);
    const unresolved = [...(builtShows?.unresolved || [])];
    const mappedSeasonEntries = [];
    let excludedSeasons = 0;
    let mappedEpisodes = 0;
    (builtShows?.seasonEntries || []).forEach(entry => {
      const parentKey = String(entry.parentImdbId || '').toLowerCase();
      const showMapping = normalized[parentKey];
      const showTvdbId = positiveInteger(showMapping?.tvdbId);
      const episodeEntries = [];
      let reason = null;
      if (!showMapping || !showTvdbId) {
        reason = '缺少有效的节目 TVDB ID；该季未导出';
      } else {
        for (const episode of entry.episodes || []) {
          const number = positiveInteger(episode.number);
          const localImdb = String(episode.id?.imdb || '').trim();
          const mapped = mappingEpisodeValue(showMapping, positiveInteger(entry.season), number);
          if (!mapped?.tvdbId) {
            reason = `缺少第 ${number} 集的 TVDB ID；该季未导出`;
            break;
          }
          if (mapped.episodeImdbId && String(mapped.episodeImdbId).toLowerCase() !== localImdb.toLowerCase()) {
            reason = `第 ${number} 集的 IMDb 与预计算 TVDB 映射冲突；该季未导出`;
            break;
          }
          episodeEntries.push({ ...episode, id: { tvdb: mapped.tvdbId, imdb: localImdb } });
        }
      }
      if (reason || !episodeEntries.length) {
        excludedSeasons += 1;
        unresolved.push({
          parentImdbId: entry.parentImdbId,
          title: entry.title || '',
          scope: 'season',
          season: entry.season,
          subjectId: entry.selectedSubjectId || '',
          sourceSubjectIds: entry.sourceSubjectIds || [],
          reason: reason || '该季没有可导出的单集'
        });
        return;
      }
      mappedEpisodes += episodeEntries.length;
      mappedSeasonEntries.push({ ...entry, episodes: episodeEntries, showTvdbId });
    });
    const showGroups = new Map();
    mappedSeasonEntries.forEach(entry => {
      const key = String(entry.parentImdbId).toLowerCase();
      if (!showGroups.has(key)) showGroups.set(key, []);
      showGroups.get(key).push(entry);
    });
    const shows = [...showGroups.entries()].map(([key, seasons]) => {
      const showMapping = normalized[key];
      const orderedSeasons = [...seasons].sort((a, b) => a.season - b.season || String(a.watchedDate).localeCompare(String(b.watchedDate)));
      const titleSource = [...seasons].sort((a, b) =>
        String(b.watchedDate).localeCompare(String(a.watchedDate)) ||
        String(a.selectedSubjectId).localeCompare(String(b.selectedSubjectId), 'en', { numeric: true }) ||
        String(a.title).localeCompare(String(b.title)))[0];
      const createdAt = [...seasons].sort((a, b) => String(a.watchedDate).localeCompare(String(b.watchedDate)))[0].watchedAt;
      return {
        uuid: deterministicUuid(`show:${key}`),
        id: { tvdb: positiveInteger(showMapping?.tvdbId), imdb: key },
        created_at: createdAt,
        title: titleSource.title || key,
        status: 'continuing',
        seasons: orderedSeasons.map(season => ({ number: season.season, episodes: season.episodes }))
      };
    }).sort((a, b) => String(a.id.imdb).localeCompare(String(b.id.imdb)));
    return {
      ...builtShows,
      shows,
      unresolved,
      seasonEntries: mappedSeasonEntries,
      mappingCounts: {
        mappedShows: shows.length,
        mappedSeasons: mappedSeasonEntries.length,
        mappedEpisodes,
        excludedSeasons
      }
    };
  }

  function csvEscape(value) {
    if (value == null) return '';
    const text = String(value);
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  }

  function activityCsvRow(values) {
    return values.map(csvEscape).join(',');
  }

  function buildTvTimeActivityCsv(movies, shows) {
    const rows = [];
    movies.forEach(movie => rows.push(activityCsvRow([
      movie.id.imdb, '', 'movie', movie.title, '', '', false, movie.is_watched,
      movie.watched_at, '', false, movie.rating
    ])));
    shows.forEach(show => show.seasons.forEach(season => season.episodes.forEach(episode => rows.push(activityCsvRow([
      episode.id.imdb, episode.id.tvdb, 'episode', show.title, season.number, episode.number, episode.special,
      episode.is_watched, episode.watched_at, show.status, false, episode.rating
    ])))));
    shows.forEach(show => rows.push(activityCsvRow([
      show.id.imdb, show.id.tvdb, 'show', show.title, '', '', '', '', '', show.status, false, ''
    ])));
    return [TVTIME_ACTIVITY_HEADER, ...rows].join('\n') + '\n';
  }

  function buildTvTimeLiberatorExport(records, episodeRows, options) {
    const sourceRecords = sortRecords(records);
    const seasonInferenceResult = options?.seasonInferenceResult || null;
    const seasonInferenceCounts = seasonInferenceResult?.counts || {
      recordsConsidered: 0, showsRequested: 0, showsInferred: 0,
      recordsInferred: 0, unresolved: 0, requests: 0
    };
    const movies = deduplicateMovieRecords(sourceRecords).map(tvTimeMovieEntry);
    const candidateShows = buildTvTimeShows(sourceRecords, episodeRows || [], options || {});
    const suppliedMappings = options?.tvdbMappings ?? options?.tvdbMappingResult?.mappings ?? {};
    const builtShows = applyTvdbMappings(candidateShows, suppliedMappings);
    const shows = builtShows.shows;
    const unresolved = [
      ...sourceRecords.filter(record => record && record.mediaType !== 'movie' && record.mediaType !== 'tv')
        .map(record => ({
          subjectId: record.subjectId || '', title: record.title || '', subjectUrl: record.subjectUrl || '',
          watchedDate: record.watchedDate || null, enriched: record.enriched === true,
          reason: unresolvedReason(record)
        })),
      ...sourceRecords.filter(record => record && record.mediaType === 'movie' && !eligibleTvTimeMovie(record))
        .map(record => ({
          subjectId: record.subjectId || '', title: record.title || '', subjectUrl: record.subjectUrl || '',
          watchedDate: record.watchedDate || null, doubanRating: record.doubanRating == null ? null : record.doubanRating,
          enriched: record.enriched === true, reason: unresolvedReason(record)
        })),
      ...builtShows.unresolved
    ].sort((a, b) => String(a.subjectId).localeCompare(String(b.subjectId), 'en', { numeric: true }));
    const favorites = {
      name: 'Favorites',
      description: 'Your favorite movies and shows.',
      is_public: true,
      movies: [],
      shows: []
    };
    const files = {
      'shows.json': JSON.stringify(shows, null, 2) + '\n',
      'movies.json': JSON.stringify(movies, null, 2) + '\n',
      'favorites.json': JSON.stringify(favorites, null, 2) + '\n',
      'favorites.csv': 'imdb_id,tvdb_id,type,title,season,episode,is_special,is_watched,watched_at,status,is_watchlisted,rating\n',
      'lists.json': '[]\n',
      'activity_history.csv': buildTvTimeActivityCsv(movies, shows)
    };
    const episodes = shows.reduce((total, show) => total + show.seasons.reduce((sum, season) => sum + season.episodes.length, 0), 0);
    const seasons = shows.reduce((total, show) => total + show.seasons.length, 0);
    const audit = {
      format: TVTIME_AUDIT_FORMAT,
      sourceFile: options?.sourceFile || '',
      generatedAt: options?.generatedAt || new Date().toISOString(),
      datasetRowsKept: (episodeRows || []).length,
      recordCount: sourceRecords.length,
      formatVersion: TVTIME_EXPORT_FORMAT,
      datePolicy: 'Shanghai noon serialized as YYYY-MM-DD 12:00:00',
      counts: {
        movies: movies.length, shows: shows.length, seasons, episodes, unresolved: unresolved.length,
        mappedShows: builtShows.mappingCounts?.mappedShows || 0,
        mappedSeasons: builtShows.mappingCounts?.mappedSeasons || 0,
        mappedEpisodes: builtShows.mappingCounts?.mappedEpisodes || 0,
        excludedSeasons: builtShows.mappingCounts?.excludedSeasons || 0,
        seasonInferenceCandidates: seasonInferenceCounts.recordsConsidered || 0,
        seasonInferred: seasonInferenceCounts.recordsInferred || 0,
        seasonInferenceUnresolved: seasonInferenceCounts.unresolved || 0,
        tvdbRequests: (options?.tvdbMappingResult?.counts?.requests || options?.tvdbMappingMeta?.requests || 0) +
          (seasonInferenceCounts.requests || 0)
      },
      movies: movies.map(movie => ({
        imdbId: movie.id.imdb, subjectId: sourceRecords.find(record => String(record.imdbId).toLowerCase() === String(movie.id.imdb).toLowerCase())?.subjectId || '',
        title: movie.title, watchedAt: movie.watched_at, rating: movie.rating
      })),
      shows: builtShows.seasonEntries,
      tvdbMapping: {
        counts: options?.tvdbMappingResult?.counts || options?.tvdbMappingMeta || null,
        unresolved: options?.tvdbMappingResult?.unresolved || []
      },
      seasonInference: {
        counts: seasonInferenceCounts,
        details: seasonInferenceResult?.details || [],
        unresolved: seasonInferenceResult?.unresolved || []
      },
      unresolved,
      duplicates: builtShows.duplicates,
      resolutions: builtShows.resolutions
    };
    return {
      format: TVTIME_EXPORT_FORMAT,
      files,
      shows,
      movies,
      counts: audit.counts,
      audit,
      unresolved,
      duplicates: builtShows.duplicates,
      resolutions: builtShows.resolutions
    };
  }

  const crcTable = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      table[n] = c >>> 0;
    }
    return table;
  })();

  function crc32(bytes) {
    let crc = 0xffffffff;
    for (const byte of bytes) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
    return (crc ^ 0xffffffff) >>> 0;
  }

  function makeZipFiles(files) {
    const enc = new TextEncoder();
    const entries = (Array.isArray(files) ? files : Object.entries(files || {})).map(item => {
      const filename = String(item[0] || '');
      if (!filename || filename.includes('/') || filename.includes('\\') || filename === '.' || filename === '..') {
        throw new Error('ZIP 文件名必须是非空的根目录文件名');
      }
      const name = enc.encode(filename);
      const data = item[1] instanceof Uint8Array ? item[1] : enc.encode(String(item[1] == null ? '' : item[1]));
      return { filename, name, data, crc: crc32(data) };
    });
    if (!entries.length) throw new Error('ZIP 至少需要一个文件');
    if (entries.length > 0xffff) throw new Error('ZIP 文件数量超出格式限制');
    let localOffset = 0;
    entries.forEach(entry => {
      entry.localOffset = localOffset;
      localOffset += 30 + entry.name.length + entry.data.length;
    });
    const centralOffset = localOffset;
    const centralSize = entries.reduce((total, entry) => total + 46 + entry.name.length, 0);
    const totalSize = centralOffset + centralSize + 22;
    if (totalSize > 0xffffffff || centralOffset > 0xffffffff || centralSize > 0xffffffff) {
      throw new Error('ZIP 内容超出无 ZIP64 生成器限制');
    }
    const out = new Uint8Array(totalSize);
    const view = new DataView(out.buffer);
    let p = 0;
    const u16 = value => { view.setUint16(p, value, true); p += 2; };
    const u32 = value => { view.setUint32(p, value >>> 0, true); p += 4; };
    entries.forEach(entry => {
      u32(0x04034b50); u16(20); u16(0x0800); u16(0); u16(0); u16(0);
      u32(entry.crc); u32(entry.data.length); u32(entry.data.length); u16(entry.name.length); u16(0);
      out.set(entry.name, p); p += entry.name.length;
      out.set(entry.data, p); p += entry.data.length;
    });
    entries.forEach(entry => {
      u32(0x02014b50); u16(20); u16(20); u16(0x0800); u16(0); u16(0); u16(0);
      u32(entry.crc); u32(entry.data.length); u32(entry.data.length); u16(entry.name.length); u16(0);
      u16(0); u16(0); u16(0); u32(0); u32(entry.localOffset);
      out.set(entry.name, p); p += entry.name.length;
    });
    u32(0x06054b50); u16(0); u16(0); u16(entries.length); u16(entries.length);
    u32(centralSize); u32(centralOffset); u16(0);
    return out;
  }

  function makeZip(filename, content) {
    return makeZipFiles([[filename, content]]);
  }

  function mergeDoubanRecord(incoming, existing) {
    const fresh = { ...(incoming || {}) };
    if (!existing || typeof existing !== 'object') return fresh;
    // List metadata may change when a user edits a rating/comment.  Detail
    // fields from an already enriched cache entry must nevertheless win over
    // the list's `enriched: false` placeholder and must never be discarded.
    if (existing.enriched === true) return { ...existing, ...fresh, enriched: true };
    return { ...existing, ...fresh };
  }

  function mergeDoubanRecords(incoming, existingRecords) {
    const existing = new Map((existingRecords || []).filter(Boolean)
      .map(record => [String(record.subjectId || ''), record]));
    return (incoming || []).filter(Boolean).map(record =>
      mergeDoubanRecord(record, existing.get(String(record.subjectId || ''))));
  }

  function normalizeCollectProgress(value, fallbackUrl) {
    const candidate = value && typeof value === 'object' ? value : {};
    const expectedFirstUrl = fallbackUrl ? normalizeCollectPageUrl(fallbackUrl) : null;
    const storedFirstCandidate = candidate.firstUrl == null ? expectedFirstUrl : normalizeCollectPageUrl(candidate.firstUrl);
    const invalidStoredFirst = candidate.firstUrl != null && !storedFirstCandidate;
    const storedFirstUrl = storedFirstCandidate || expectedFirstUrl;
    const firstUrl = expectedFirstUrl && storedFirstUrl && !sameCollectPath(expectedFirstUrl, storedFirstUrl)
      ? expectedFirstUrl : (storedFirstUrl || expectedFirstUrl);
    const storedNextCandidate = candidate.nextUrl == null ? firstUrl : normalizeCollectCursorUrl(candidate.nextUrl, firstUrl);
    const invalidStoredNext = candidate.nextUrl != null && !storedNextCandidate;
    const storedNextUrl = storedNextCandidate;
    const pathMismatch = Boolean(
      invalidStoredFirst || invalidStoredNext ||
      (expectedFirstUrl && storedFirstUrl && !sameCollectPath(expectedFirstUrl, storedFirstUrl)) ||
      (storedNextUrl && firstUrl && !sameCollectPath(storedNextUrl, firstUrl))
    );
    const nextUrl = pathMismatch ? firstUrl : storedNextUrl;
    return {
      key: PROGRESS_KEY,
      firstUrl: firstUrl || null,
      nextUrl: nextUrl || null,
      scannedPages: pathMismatch ? 0 : (Number.isInteger(candidate.scannedPages) && candidate.scannedPages >= 0 ? candidate.scannedPages : 0),
      completed: pathMismatch ? false : candidate.completed === true,
      lastUrl: pathMismatch ? null : (typeof candidate.lastUrl === 'string' ? candidate.lastUrl : null),
      lastUpdated: pathMismatch ? null : (typeof candidate.lastUpdated === 'string' ? candidate.lastUpdated : null)
    };
  }

  function nextCollectProgress(previous, currentUrl, nextUrl, scannedPages) {
    const old = normalizeCollectProgress(previous, currentUrl);
    return {
      ...old,
      nextUrl: nextUrl || null,
      lastUrl: currentUrl || old.lastUrl || null,
      scannedPages: Number.isInteger(scannedPages) && scannedPages >= 0 ? scannedPages : old.scannedPages,
      completed: !nextUrl,
      lastUpdated: new Date().toISOString()
    };
  }

  function openDb() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'subjectId' });
        if (!db.objectStoreNames.contains(META_STORE)) db.createObjectStore(META_STORE, { keyPath: 'key' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function withStore(mode, action) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const store = tx.objectStore(STORE);
      let result;
      try { result = action(store); } catch (error) { reject(error); return; }
      tx.oncomplete = () => { db.close(); resolve(result); };
      tx.onerror = () => { db.close(); reject(tx.error); };
    });
  }

  async function withMetaStore(mode, action) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(META_STORE, mode);
      const store = tx.objectStore(META_STORE);
      let result;
      try { result = action(store); } catch (error) { db.close(); reject(error); return; }
      tx.oncomplete = () => { db.close(); resolve(result); };
      tx.onerror = () => { db.close(); reject(tx.error); };
    });
  }

  async function withRecordAndMetaStores(mode, action) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction([STORE, META_STORE], mode);
      let result;
      try { result = action(tx.objectStore(STORE), tx.objectStore(META_STORE)); }
      catch (error) { db.close(); reject(error); return; }
      tx.oncomplete = () => { db.close(); resolve(result); };
      tx.onerror = () => { db.close(); reject(tx.error); };
    });
  }

  const dbApi = {
    async all() {
      const db = await openDb();
      return new Promise((resolve, reject) => {
        const req = db.transaction(STORE, 'readonly').objectStore(STORE).getAll();
        req.onsuccess = () => { db.close(); resolve(req.result || []); };
        req.onerror = () => { db.close(); reject(req.error); };
      });
    },
    putMany(records) { return withStore('readwrite', store => records.forEach(record => store.put(record))); },
    async getProgress() {
      const db = await openDb();
      return new Promise((resolve, reject) => {
        const req = db.transaction(META_STORE, 'readonly').objectStore(META_STORE).get(PROGRESS_KEY);
        req.onsuccess = () => { db.close(); resolve(req.result || null); };
        req.onerror = () => { db.close(); reject(req.error); };
      });
    },
    putProgress(progress) { return withMetaStore('readwrite', store => store.put({ ...progress, key: PROGRESS_KEY })); },
    async getSettings() {
      const db = await openDb();
      return new Promise((resolve, reject) => {
        const req = db.transaction(META_STORE, 'readonly').objectStore(META_STORE).get(SETTINGS_KEY);
        req.onsuccess = () => { db.close(); resolve(normalizeIntervalSettings(req.result || {})); };
        req.onerror = () => { db.close(); reject(req.error); };
      });
    },
    putSettings(settings) {
      const normalized = normalizeIntervalSettings(settings);
      return withMetaStore('readwrite', store => store.put({ ...normalized, key: SETTINGS_KEY }));
    },
    clear() {
      return withRecordAndMetaStores('readwrite', (records, meta) => {
        records.clear();
        meta.delete(PROGRESS_KEY);
      });
    }
  };

  function abortableDelay(ms, signal) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, ms);
      signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new DOMException('已暂停', 'AbortError')); }, { once: true });
    });
  }

  function randomDelayMs(min, max, random) {
    const low = Number(min);
    const high = Number(max);
    if (!Number.isFinite(low) || !Number.isFinite(high) || high < low) return 0;
    const source = typeof random === 'function' ? random() : Math.random();
    return low + Math.floor(Math.max(0, Math.min(0.999999, source)) * (high - low + 1));
  }

  async function fetchDoubanHtml(url, options) {
    const opts = options || {};
    const fetchImpl = opts.fetchImpl || (typeof fetch === 'function' ? fetch : null);
    if (typeof fetchImpl !== 'function') throw new Error('当前环境没有可用的 fetch');
    const maxRetries = Number.isInteger(opts.maxRetries) && opts.maxRetries >= 0 ? opts.maxRetries : MAX_DOUBAN_RETRIES;
    const signal = opts.signal;
    const kind = opts.kind === 'list' ? 'list' : 'detail';
    const classify = kind === 'list' ? classifyCollectListResponse : classifyResponse;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const response = await fetchImpl(url, { credentials: 'include', signal, cache: 'no-store' });
        const text = await response.text();
        const contentType = response.headers?.get?.('content-type');
        if (kind === 'detail') {
          const detailResult = classifyDoubanDetailResponse(response.status, text, contentType);
          if (detailResult.action === 'skip') {
            return { response, text, skipped: true, skipReason: detailResult.reason };
          }
          if (detailResult.action === 'stop') {
            throw Object.assign(new Error(detailResult.reason), { hardStop: true });
          }
        } else {
          const hardStop = classify(response.status, text, contentType);
          if (hardStop) throw Object.assign(new Error(hardStop), { hardStop: true });
        }
        return { response, text };
      } catch (error) {
        if (error?.name === 'AbortError' || error?.hardStop) throw error;
        if (attempt >= maxRetries) throw new Error(`网络错误重试失败：${error?.message || error}`);
        const backoff = attempt === 0 ? 30000 : 120000;
        opts.onRetry?.(backoff, attempt + 2, error);
        await (opts.delay || abortableDelay)(backoff, signal);
      }
    }
    throw new Error('网络请求未完成');
  }

  function download(name, bytes, type) {
    const blob = new Blob([bytes], { type });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = name; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }

  async function readEpisodeFilePass(file, isGzip, onLine, sourceStream, onProgress) {
    let source = sourceStream;
    if (!source) {
      try {
        source = file.stream();
      } catch (_) {
        throw new Error('本地文件流无法重复读取；请重新选择可重复读取的文件或先解压为 TSV。');
      }
    }
    if (!source || typeof source.pipeThrough !== 'function') {
      throw new Error('本地文件流无法重复读取；请重新选择可重复读取的文件或先解压为 TSV。');
    }
    let stream = source;
    try {
      if (isGzip) stream = stream.pipeThrough(new DecompressionStream('gzip'));
      stream = stream.pipeThrough(new TextDecoderStream());
    } catch (error) {
      throw new Error('本地文件流无法处理：' + (error.message || error));
    }
    const reader = stream.getReader();
    let buffer = '';
    let lines = 0;
    let matchedLines = 0;
    const consumeLine = line => {
      lines += 1;
      const matched = onLine(line);
      if (matched) matchedLines += 1;
      if (onProgress && lines % 10000 === 0) onProgress(lines, matchedLines);
    };
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += chunk.value;
        const split = buffer.split('\n');
        buffer = split.pop() || '';
        split.forEach(consumeLine);
      }
      if (buffer) consumeLine(buffer);
    } catch (error) {
      throw new Error('本地文件流读取失败：' + (error.message || error));
    } finally {
      reader.releaseLock?.();
    }
    return { source, lines, matchedLines };
  }

  async function readEpisodeRowsFromFile(file, records, onProgress) {
    if (!file || typeof file.stream !== 'function') {
      throw new Error('当前浏览器不支持本地文件流读取，请使用支持 File.stream 的浏览器。');
    }
    if (typeof TextDecoderStream !== 'function') {
      throw new Error('当前浏览器不支持流式文本解码，请使用支持 TextDecoderStream 的浏览器。');
    }
    const tvRecords = (records || []).filter(record => record && record.mediaType === 'tv');
    const targetIds = new Set(tvRecords.filter(record => record.imdbId)
      .map(record => String(record.imdbId).toLowerCase()));
    const isGzip = /\.gz$/i.test(String(file.name || ''));
    if (isGzip && typeof DecompressionStream !== 'function') {
      throw new Error('当前浏览器不支持 gzip 流解压；请先将 title.episode.tsv.gz 解压为 TSV 后重新选择。');
    }
    if (!targetIds.size) {
      return {
        rows: [], lines: 0, matchedLines: 0,
        firstPassLines: 0, secondPassLines: 0,
        firstPassMatchedLines: 0, secondPassMatchedLines: 0,
        resolutions: {}, resolution: {}, resolutionCount: 0
      };
    }

    const anchorStates = Object.create(null);
    const progress = (pass, lines, matched) => {
      if (onProgress) onProgress(pass, lines, matched);
    };
    progress(1, 0, 0);
    const first = await readEpisodeFilePass(file, isGzip, line => {
      const row = parseEpisodeTsvLine(line);
      if (!row || !targetIds.has(String(row.tconst).toLowerCase())) return false;
      addAnchorRow(anchorStates, row, targetIds);
      return true;
    }, undefined, (lines, matched) => progress(1, lines, matched));
    progress(1, first.lines, first.matchedLines);
    let secondSource;
    try {
      secondSource = file.stream();
    } catch (_) {
      throw new Error('本地文件流无法重复读取；请重新选择可重复读取的文件或先解压为 TSV。');
    }
    if (!secondSource || secondSource === first.source) {
      throw new Error('本地文件流无法重复读取；请重新选择可重复读取的文件或先解压为 TSV。');
    }
    const resolutions = buildEpisodeResolutions(tvRecords, anchorStates);
    const targetKeys = new Set(tvRecords.filter(eligibleTvRecord).flatMap(record => {
      const resolution = resolutionForRecord(record, resolutions);
      const season = positiveInteger(record.season);
      if (resolution.conflict || (resolution.anchorSeasonNumber != null &&
          resolution.anchorSeasonNumber !== season)) return [];
      return [episodeRowKey(resolution.effectiveParentImdbId || record.imdbId, season)];
    }));
    const rows = [];
    progress(2, 0, 0);
    const second = await readEpisodeFilePass(file, isGzip, line => {
      const row = parseEpisodeTsvLine(line);
      if (!row || !targetKeys.has(episodeRowKey(row.parentTConst, row.seasonNumber))) return false;
      rows.push(row);
      return true;
    }, secondSource, (lines, matched) => progress(2, lines, matched));
    progress(2, second.lines, second.matchedLines);
    return {
      rows,
      lines: first.lines + second.lines,
      matchedLines: second.matchedLines,
      firstPassLines: first.lines,
      secondPassLines: second.lines,
      firstPassMatchedLines: first.matchedLines,
      secondPassMatchedLines: second.matchedLines,
      resolutions,
      resolution: resolutions,
      resolutionCount: Object.keys(resolutions).length
    };
  }

  function buildTvEpisodeMappingAudit(records, episodeRows, sourceFile, options) {
    const resolutions = getEpisodeResolutions(records, episodeRows, options);
    const buildOptions = { resolutions };
    const history = buildTvEpisodeHistory(records, episodeRows, buildOptions);
    const unresolved = buildTvEpisodeUnresolved(records, episodeRows, buildOptions);
    const unresolvedBySubject = new Map(unresolved.map(item => [String(item.subjectId), item.reason]));
    return {
      format: 'douban2trakt-tv-episode-mapping-audit-v1',
      sourceFile: sourceFile || '',
      mappingNote: TV_EPISODE_REASON,
      datasetRowsKept: (episodeRows || []).length,
      tvRecords: sortRecords(records).filter(record => record && record.mediaType === 'tv').map(record => ({
        subjectId: record.subjectId || '',
        title: record.title || '',
        subjectUrl: record.subjectUrl || '',
        originalImdbId: record.imdbId || null,
        imdbId: record.imdbId || null,
        effectiveParentImdbId: resolutionForRecord(record, resolutions).effectiveParentImdbId || null,
        season: record.season == null ? null : record.season,
        anchorSeasonNumber: resolutionForRecord(record, resolutions).anchorSeasonNumber,
        resolutionType: resolutionForRecord(record, resolutions).resolutionType,
        anchorRowCount: resolutionForRecord(record, resolutions).anchorRowCount || 0,
        episodes: record.episodes == null ? null : record.episodes,
        watchedDate: record.watchedDate || null,
        matchedEpisodeCount: rowsForTvRecord(record, episodeRows, resolutions).length,
        mappedEpisodeCount: rowsForTvRecord(record, episodeRows, resolutions)
          .filter(row => history.some(item => String(item.imdb_id).toLowerCase() === String(row.tconst).toLowerCase())).length,
        unresolvedReason: unresolvedBySubject.get(String(record.subjectId || '')) || null,
        reason: unresolvedBySubject.get(String(record.subjectId || '')) || null
      })),
      historyCount: history.length,
      unresolvedCount: unresolved.length,
      unresolved
    };
  }

  function isVisibleElement(element) {
    if (!element || !element.isConnected) return false;
    const view = document.defaultView;
    const style = view?.getComputedStyle ? view.getComputedStyle(element) : null;
    if (style && (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0')) return false;
    const rect = element.getBoundingClientRect?.();
    return !rect || (rect.width > 0 && rect.height > 0);
  }

  function elementLabel(element) {
    return String(element?.innerText || element?.textContent || element?.getAttribute?.('aria-label') ||
      element?.getAttribute?.('title') || '').replace(/\s+/g, ' ').trim();
  }

  function findTraktControl(pattern) {
    const controls = [...document.querySelectorAll('button, [role="button"], [role="menuitem"]')];
    return controls.find(control => isVisibleElement(control) && pattern.test(elementLabel(control)));
  }

  function findTraktSeasonControl(season) {
    const value = String(season);
    const pattern = new RegExp(`(?:第\\s*${value}\\s*季|season\\s*${value}|s${value}(?:\\b|\\s))`, 'i');
    const controls = [...document.querySelectorAll('button, [role="button"], [role="menuitem"]')];
    const matches = controls.filter(control => {
      const label = elementLabel(control);
      return isVisibleElement(control) && label.length < 100 && pattern.test(label);
    });
    const menuHint = /弹出菜单|popup\s+menu|more\s+menu/i;
    const explicitMenus = matches.filter(control => {
      const ariaLabel = String(control.getAttribute('aria-label') || '');
      const title = String(control.getAttribute('title') || '');
      const text = String(control.innerText || control.textContent || '');
      const sources = [ariaLabel, title, text];
      const hasSeasonMenuLabel = sources.some(source => pattern.test(source) && menuHint.test(source));
      const hasMenuPopup = String(control.getAttribute('aria-haspopup') || '').toLowerCase() === 'menu';
      return hasSeasonMenuLabel || (hasMenuPopup && sources.some(source => pattern.test(source)));
    });
    if (explicitMenus.length) return explicitMenus[0];
    const ordinarySwitcher = new RegExp(`^(?:第\\s*${value}\\s*季|season\\s*${value}|s${value})$`, 'i');
    return matches.find(control => !ordinarySwitcher.test(elementLabel(control)) &&
      !/选择季|选择季度|select\\s+season|season\\s+selector/i.test(elementLabel(control))) || null;
  }

  function traktPageTitle() {
    const candidates = [
      document.querySelector('h1'),
      document.querySelector('[data-testid="show-title"]'),
      document.querySelector('meta[property="og:title"]')
    ];
    for (const element of candidates) {
      const value = element?.content || elementLabel(element);
      if (value) return value.replace(/\s*[|｜-].*$/, '').trim();
    }
    return document.title || '';
  }

  function assertTraktShowPage() {
    if (!/^\/shows\/[^/]+/i.test(location.pathname)) {
      throw new Error('请先打开正确的 Trakt 节目页面；当前页面不是 /shows/...。脚本不会自动导航。');
    }
    if (!traktPageTitle()) throw new Error('无法确认当前 Trakt 节目页面标题，请手动打开节目详情页后重试。');
  }

  function waitForTraktControl(pattern, timeoutMs) {
    const timeout = Number(timeoutMs) || 2000;
    return new Promise(resolve => {
      const started = Date.now();
      const check = () => {
        const control = findTraktControl(pattern);
        if (control) return resolve(control);
        if (Date.now() - started >= timeout) return resolve(null);
        setTimeout(check, 100);
      };
      check();
    });
  }

  async function openTraktSeasonTaskDialog(task) {
    assertTraktShowPage();
    if (!task || task.status !== 'pending') throw new Error('当前任务不是 pending 状态，不能打开确认流程。');
    const seasonControl = findTraktSeasonControl(task.season);
    if (!seasonControl) throw new Error(`当前页面找不到第 ${task.season} 季菜单；请确认已打开正确节目及页面语言。`);
    seasonControl.click();
    const markControl = await waitForTraktControl(/标记为已观看|mark(?:ed)?\s+as\s+watched/i, 2500);
    if (!markControl) throw new Error('已打开季菜单，但找不到“标记为已观看…”按钮；没有写入任何数据。');
    markControl.click();
    const otherDateControl = await waitForTraktControl(/其他日期|other\s+date|custom\s+date/i, 2500);
    if (!otherDateControl) throw new Error('已打开标记对话框，但找不到“其他日期”选项；没有提交任何数据。');
    otherDateControl.click();
    return { title: traktPageTitle(), season: task.season, stoppedBeforeSubmit: true };
  }

  function startTraktSeasonApp() {
    if (document.getElementById('d2t-trakt-season-panel')) return;
    let envelope = null;
    let selectedIndex = 0;
    const panel = document.createElement('section');
    panel.id = 'd2t-trakt-season-panel';
    panel.innerHTML = `
      <style>
        #d2t-trakt-season-panel{position:fixed;right:18px;bottom:18px;z-index:99999;width:360px;padding:14px;background:#fff;color:#333;border:1px solid #bbb;border-radius:8px;box-shadow:0 4px 18px #0003;font:13px/1.45 sans-serif}
        #d2t-trakt-season-panel h3{margin:0 0 8px;font-size:16px}#d2t-trakt-season-panel p{margin:6px 0}.d2t-warn{color:#a33}
        #d2t-trakt-season-panel button,#d2t-trakt-season-panel input,#d2t-trakt-season-panel select{padding:5px 8px;cursor:pointer;max-width:100%}
        #d2t-trakt-season-panel button:disabled{cursor:not-allowed;opacity:.5}.d2t-season-status{white-space:pre-wrap;background:#f5f5f5;padding:7px;border-radius:4px;margin-top:8px}
        .d2t-season-task{background:#fafafa;border:1px solid #ddd;border-radius:4px;padding:7px;margin:7px 0}
      </style>
      <h3>Trakt 整季人工确认</h3>
      <p class="d2t-warn">只读取任务 JSON；不会自动导航、填写日期或提交“已观看”。请先人工确认当前节目页面。</p>
      <input data-role="season-file" type="file" accept=".json,application/json">
      <div class="d2t-season-task" data-role="season-task">尚未选择任务文件。</div>
      <select data-role="season-select" hidden></select>
      <p><button data-action="open-season" disabled>打开整季标记对话框</button></p>
      <div class="d2t-season-status" data-role="season-status">请选择 tv-season-task-pilot.json 或 tv-season-tasks.json。</div>`;
    document.body.appendChild(panel);
    const fileInput = panel.querySelector('[data-role="season-file"]');
    const taskBox = panel.querySelector('[data-role="season-task"]');
    const select = panel.querySelector('[data-role="season-select"]');
    const status = panel.querySelector('[data-role="season-status"]');
    const openButton = panel.querySelector('[data-action="open-season"]');
    const showTask = task => {
      if (!task) {
        taskBox.textContent = '没有可执行任务。';
        openButton.disabled = true;
        return;
      }
      taskBox.textContent = `节目：${task.title}\n第 ${task.season} 季；豆瓣日期：${task.watchedDate}\nshow IMDb：${task.showImdbId}\n匹配集数：${task.matchedEpisodeCount}/${task.episodeCount}\n状态：${task.status}\n请核对当前 Trakt 节目后再操作。`;
      openButton.disabled = false;
    };
    select.addEventListener('change', () => {
      selectedIndex = Number(select.value) || 0;
      showTask(envelope?.tasks?.[selectedIndex]);
    });
    fileInput.addEventListener('change', async () => {
      envelope = null; selectedIndex = 0; select.hidden = true; openButton.disabled = true;
      const file = fileInput.files?.[0];
      if (!file) return;
      try {
        const parsed = JSON.parse(await file.text());
        const validation = validateSeasonTaskEnvelope(parsed);
        if (!validation.valid) throw new Error(validation.error);
        envelope = validation.envelope;
        select.replaceChildren(...envelope.tasks.map((task, index) => {
          const option = document.createElement('option');
          option.value = String(index);
          option.textContent = `${task.title || task.showImdbId} · 第 ${task.season} 季 · ${task.watchedDate}`;
          return option;
        }));
        select.hidden = envelope.tasks.length <= 1;
        showTask(envelope.tasks[0]);
        status.textContent = `已加载 ${envelope.tasks.length} 个 pending 整季任务。不会自动执行或提交。`;
      } catch (error) {
        status.textContent = `任务文件无效：${error.message || error}`;
        taskBox.textContent = '没有加载任务。';
      } finally { fileInput.value = ''; }
    });
    openButton.addEventListener('click', async () => {
      const task = envelope?.tasks?.[selectedIndex];
      if (!task) return;
      openButton.disabled = true;
      try {
        const result = await openTraktSeasonTaskDialog(task);
        status.textContent = `已打开第 ${result.season} 季“标记为已观看”→“其他日期”。\n当前节目：${result.title}\n脚本已停在日期/确认前，请人工填写 ${task.watchedDate} 并自行确认。`;
      } catch (error) {
        status.textContent = `未完成：${error.message || error}`;
      } finally { openButton.disabled = false; }
    });
  }

  function startApp() {
    if (location.hostname !== 'movie.douban.com') return;
    if (location.pathname === '/mine' && new URL(location.href).searchParams.get('status') !== 'collect') return;
    if (!normalizeCollectPageUrl(location.href)) return;
    if (document.getElementById('d2t-safe-panel')) return;
    let controller = null;
    let running = false;
    let lastError = '';
    let clearArmedUntil = 0;
    let pendingTvTimeExport = false;
    let tvTimeFileProcessing = false;
    let mappingController = null;
    let settings = normalizeIntervalSettings();
    let persistedToken = '';
    let tokenWasPersisted = false;
    const tokenStorage = createGmTokenStorage();
    const panel = document.createElement('section');
    panel.id = 'd2t-safe-panel';
    panel.innerHTML = `
      <style>
        #d2t-safe-panel{position:fixed;right:18px;bottom:18px;z-index:99999;width:min(380px,calc(100vw - 24px));max-height:min(88vh,760px);overflow:auto;padding:18px;background:#17151f;color:#f7f3ff;border:1px solid #3b354d;border-radius:18px;box-shadow:0 18px 48px #08070d99;font:13px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;letter-spacing:.01em}
        #d2t-safe-panel *{box-sizing:border-box}#d2t-safe-panel h3{margin:0;color:#fff;font-size:18px;letter-spacing:.02em}#d2t-safe-panel p{margin:7px 0;color:#bdb6cc}
        #d2t-safe-panel a{color:#e5a7ff;text-decoration:none}#d2t-safe-panel a:hover{text-decoration:underline}
        #d2t-safe-panel button{border:1px solid #554c67;border-radius:10px;padding:8px 10px;background:#272331;color:#f8f3ff;cursor:pointer;font:inherit;transition:.15s ease}
        #d2t-safe-panel button:hover:not(:disabled){border-color:#d58cff;background:#332844}#d2t-safe-panel button:focus-visible,#d2t-safe-panel input:focus-visible{outline:2px solid #f1a5ff;outline-offset:2px}
        #d2t-safe-panel button:disabled{cursor:not-allowed;opacity:.45}#d2t-safe-panel .d2t-brand{display:flex;align-items:center;gap:10px;margin-bottom:12px}
        #d2t-safe-panel .d2t-mark{display:grid;place-items:center;width:34px;height:34px;border-radius:11px;background:linear-gradient(135deg,#f27bff,#8f5cff);color:#fff;font-size:19px;font-weight:800;box-shadow:0 5px 18px #d45dff55}
        #d2t-safe-panel .d2t-kicker{margin:0 0 2px;color:#d9a7ef;font-size:11px;text-transform:uppercase;letter-spacing:.12em}#d2t-safe-panel .d2t-card{margin-top:12px;padding:12px;border:1px solid #302b3d;border-radius:13px;background:#1d1a28}
        #d2t-safe-panel .d2t-card-title{margin:0 0 8px;color:#fff;font-weight:700}#d2t-safe-panel .d2t-grid{display:grid;grid-template-columns:1fr 1fr;gap:9px}
        #d2t-safe-panel label{display:grid;gap:4px;color:#cbc4d7;font-size:12px}#d2t-safe-panel input[type="number"],#d2t-safe-panel input[type="password"]{width:100%;padding:8px;border:1px solid #4b435c;border-radius:9px;background:#110f17;color:#fff;font:inherit}
        #d2t-safe-panel .d2t-token-row{display:flex;gap:7px;align-items:center;margin-top:9px;color:#cbc4d7}#d2t-safe-panel .d2t-token-row input{accent-color:#d47cff}
        #d2t-safe-panel .d2t-hint{font-size:11px;color:#968da5}#d2t-safe-panel .d2t-actions{display:grid;grid-template-columns:1fr 1fr;gap:7px;margin-top:12px}
        #d2t-safe-panel .d2t-actions .d2t-primary{border-color:#d47cff;background:linear-gradient(135deg,#b34dcd,#7047d8);font-weight:700}#d2t-safe-panel .d2t-actions .d2t-primary:hover:not(:disabled){background:linear-gradient(135deg,#c965df,#8059ed)}
        #d2t-safe-panel .d2t-actions .d2t-wide{grid-column:1/-1}#d2t-safe-panel #d2t-status{white-space:pre-wrap;margin-top:12px;padding:10px;border:1px solid #393248;border-radius:11px;background:#110f17;color:#ded7e9}
        #d2t-safe-panel .d2t-danger{color:#ffb6bf}#d2t-safe-panel .d2t-subactions{display:flex;flex-wrap:wrap;gap:7px;margin-top:9px}
        @media(max-width:520px){#d2t-safe-panel{right:12px;bottom:12px;width:calc(100vw - 24px);max-height:84vh;padding:14px}}
      </style>
      <div class="d2t-brand"><div class="d2t-mark">✓</div><div><div class="d2t-kicker">Douban · TV Time</div><h3>影视记录迁移</h3></div></div>
      <p>安全收集豆瓣已看记录，生成可上传 Trakt 的 TV Time ZIP。</p>
      <div class="d2t-card"><div class="d2t-card-title">请求节奏（秒）</div><div class="d2t-grid">
        <label>分页最短<input data-role="list-min" type="number" min="0" max="600" step="1"></label>
        <label>分页最长<input data-role="list-max" type="number" min="0" max="600" step="1"></label>
        <label>详情最短<input data-role="detail-min" type="number" min="0" max="600" step="1"></label>
        <label>详情最长<input data-role="detail-max" type="number" min="0" max="600" step="1"></label>
      </div><div class="d2t-hint">推荐：分页 8–15 秒、详情 4–8 秒；允许 0–600 秒。0 秒更容易触发豆瓣异常访问限制。</div></div>
      <div class="d2t-card"><div class="d2t-card-title">TMDB Token</div>
        <label for="d2t-tmdb-token">API Read Access Token<input id="d2t-tmdb-token" data-role="tmdb-token" type="password" autocomplete="off" spellcheck="false"></label>
        <label class="d2t-token-row"><input data-role="remember-token" type="checkbox">记住 Token</label>
        <div class="d2t-hint">记住 Token 会保存在浏览器脚本存储；共享电脑慎用。</div>
        <div class="d2t-subactions"><button data-action="save-settings">保存设置</button><button data-action="delete-token">删除已保存 Token</button></div>
        <p><a href="${TMDB_TOKEN_HELP}" target="_blank" rel="noreferrer">申请/复制 Token</a> · <a href="${TMDB_DOCS}" target="_blank" rel="noreferrer">官方文档</a></p>
      </div>
      <p class="d2t-hint">${TMDB_ATTRIBUTION}</p>
      <div id="d2t-status">正在读取缓存…</div>
      <div class="d2t-actions">
        <button class="d2t-primary" data-action="collect">收集全部</button><button class="d2t-primary" data-action="enrich">补全全部</button><button data-action="pause">暂停</button>
        <button class="d2t-primary d2t-wide" data-action="tvtime-export">导出 TV Time ZIP</button><button class="d2t-wide" data-action="clear">清空缓存</button>
      </div>
      <input data-role="tvtime-file" type="file" accept=".tsv,.gz,text/tab-separated-values,application/gzip" hidden>`;
    document.body.appendChild(panel);
    const status = panel.querySelector('#d2t-status');
    const buttons = [...panel.querySelectorAll('button')];
    const collectButton = panel.querySelector('[data-action="collect"]');
    const enrichButton = panel.querySelector('[data-action="enrich"]');
    const tvTimeFileInput = panel.querySelector('[data-role="tvtime-file"]');
    const tmdbTokenInput = panel.querySelector('[data-role="tmdb-token"]');
    const rememberTokenInput = panel.querySelector('[data-role="remember-token"]');
    const settingInputs = {
      listMinSeconds: panel.querySelector('[data-role="list-min"]'),
      listMaxSeconds: panel.querySelector('[data-role="list-max"]'),
      detailMinSeconds: panel.querySelector('[data-role="detail-min"]'),
      detailMaxSeconds: panel.querySelector('[data-role="detail-max"]')
    };
    const setSettingInputs = value => {
      const normalized = normalizeIntervalSettings(value);
      Object.entries(settingInputs).forEach(([key, input]) => { input.value = String(normalized[key]); });
    };
    const readSettingInputs = () => normalizeIntervalSettings(Object.fromEntries(
      Object.entries(settingInputs).map(([key, input]) => [key, input.value])
    ));
    const clearEphemeralToken = () => {
      if (!shouldRetainTmdbToken(rememberTokenInput.checked, tokenWasPersisted)) tmdbTokenInput.value = '';
      else tmdbTokenInput.value = persistedToken;
    };
    const setBusy = value => buttons.forEach(b => { if (b.dataset.action !== 'pause') b.disabled = value; });
    async function loadPreferences() {
      settings = await dbApi.getSettings();
      setSettingInputs(settings);
      try {
        const savedToken = await tokenStorage.get();
        persistedToken = savedToken || '';
        tokenWasPersisted = Boolean(savedToken);
        tmdbTokenInput.value = persistedToken;
        rememberTokenInput.checked = tokenWasPersisted;
      } catch (_) {
        persistedToken = '';
        tokenWasPersisted = false;
        rememberTokenInput.checked = false;
        tmdbTokenInput.value = '';
        lastError = 'Token 存储功能不可用；可继续临时使用 Token';
      }
    }
    async function saveSettings() {
      const normalized = readSettingInputs();
      settings = normalized;
      setSettingInputs(settings);
      await dbApi.putSettings(settings);
      let storageMessage = '';
      try {
        const token = tmdbTokenInput.value.trim();
        if (rememberTokenInput.checked && token) {
          await tokenStorage.set(token);
          persistedToken = token;
          tokenWasPersisted = true;
        } else {
          await tokenStorage.remove();
          persistedToken = '';
          tokenWasPersisted = false;
        }
      } catch (_) {
        storageMessage = '；Token 未保存（存储功能不可用）';
        persistedToken = '';
        tokenWasPersisted = false;
      }
      await refresh('设置已保存' + storageMessage);
    }
    async function deleteSavedToken() {
      try { await tokenStorage.remove(); } catch (_) { /* still clear the visible token */ }
      persistedToken = '';
      tokenWasPersisted = false;
      tmdbTokenInput.value = '';
      rememberTokenInput.checked = false;
      await refresh('已删除保存的 Token');
    }
    async function refresh(message) {
      const all = await dbApi.all();
      const firstUrl = normalizeCollectPageUrl(location.href);
      const progress = normalizeCollectProgress(await dbApi.getProgress(), firstUrl);
      const pending = all.filter(isEnrichmentPending).length;
      const movies = all.filter(record => record && record.enriched === true && record.mediaType === 'movie').length;
      const shows = all.filter(record => record && record.enriched === true && record.mediaType === 'tv').length;
      collectButton.textContent = progress.completed ? '重新收集全部' : (progress.scannedPages ? '继续收集' : '收集全部');
      enrichButton.textContent = pending ? '继续补全全部' : '补全全部';
      status.textContent = `${message || (running ? '运行中' : '已就绪')}\n记录：${all.length}；已扫描分页：${progress.scannedPages}；分页状态：${progress.completed ? '已完成' : '待继续'}\n待补全：${pending}；电影：${movies}；节目：${shows}\n间隔：分页 ${settings.listMinSeconds}-${settings.listMaxSeconds}s · 详情 ${settings.detailMinSeconds}-${settings.detailMaxSeconds}s${lastError ? `\n最近错误：${lastError}` : ''}`;
    }
    async function collectAll() {
      if (running) return;
      running = true; lastError = ''; controller = new AbortController(); setBusy(true);
      try {
        const firstUrl = normalizeCollectPageUrl(location.href);
        let progress = normalizeCollectProgress(await dbApi.getProgress(), firstUrl);
        if (progress.completed || !progress.nextUrl) {
          progress = normalizeCollectProgress({ firstUrl, nextUrl: firstUrl, scannedPages: 0, completed: false }, firstUrl);
        }
        let pageUrl = progress.nextUrl || progress.firstUrl || firstUrl;
        let scannedPages = progress.scannedPages;
        if (!pageUrl) throw new Error('无法确定豆瓣已看列表第一页 URL');
        let useCurrent = normalizeCollectPageUrl(location.href) === normalizeCollectPageUrl(pageUrl) &&
          collectPageStart(location.href) === collectPageStart(pageUrl);
        while (pageUrl) {
          let doc;
          if (useCurrent) {
            const currentHardStop = classifyCollectListResponse(200, collectDocumentHtmlForSafety(document), document.contentType || 'text/html');
            if (currentHardStop) throw Object.assign(new Error(currentHardStop), { hardStop: true });
            doc = document;
          } else {
            const delay = randomDelayMsForSettings(settings, 'list');
            await refresh(`安全等待 ${Math.ceil(delay / 1000)} 秒后读取下一页…`);
            await abortableDelay(delay, controller.signal);
            const result = await fetchDoubanHtml(pageUrl, {
              kind: 'list', signal: controller.signal,
              onRetry: (backoff, attempt) => refresh(`列表网络错误，将在 ${backoff / 1000} 秒后第 ${attempt} 次尝试…`)
            });
            doc = new DOMParser().parseFromString(result.text, 'text/html');
          }
          const parsed = parseCollectList(doc, pageUrl);
          const existing = await dbApi.all();
          await dbApi.putMany(mergeDoubanRecords(parsed.rows, existing));
          scannedPages += 1;
          progress = nextCollectProgress(progress, pageUrl, parsed.nextUrl, scannedPages);
          await dbApi.putProgress(progress);
          await refresh(`已收集第 ${scannedPages} 页：${parsed.rows.length} 条；${parsed.nextUrl ? '准备继续' : '全部分页完成'}`);
          if (!parsed.nextUrl) break;
          pageUrl = parsed.nextUrl;
          useCurrent = normalizeCollectPageUrl(location.href) === normalizeCollectPageUrl(pageUrl) &&
            collectPageStart(location.href) === collectPageStart(pageUrl);
        }
        await refresh(`全部分页收集完成：共 ${scannedPages} 页`);
      } catch (error) {
        lastError = error?.name === 'AbortError' ? '用户已暂停' : (error?.message || '收集失败');
        await refresh(error?.name === 'AbortError' ? '分页收集已暂停，可继续收集' : '分页收集已硬停；请勿立即重试');
      } finally { running = false; controller = null; setBusy(false); }
    }
    async function enrichAll() {
      if (running) return;
      running = true; lastError = ''; controller = new AbortController(); setBusy(true);
      try {
        const pending = (await dbApi.all()).filter(isEnrichmentPending);
        if (!pending.length) { await refresh('没有待补全记录'); return; }
        for (let i = 0; i < pending.length; i++) {
          if (i > 0) {
            const delay = randomDelayMsForSettings(settings, 'detail');
            await refresh(`安全等待 ${Math.ceil(delay / 1000)} 秒…（${i}/${pending.length}）`);
            await abortableDelay(delay, controller.signal);
          }
          const record = pending[i];
          await refresh(`补全：${record.title || record.subjectId}（${i + 1}/${pending.length}）`);
          const result = await fetchDoubanHtml(record.subjectUrl, {
            kind: 'detail', signal: controller.signal,
            onRetry: (backoff, attempt) => refresh(`详情网络错误，将在 ${backoff / 1000} 秒后第 ${attempt} 次尝试…`)
          });
          if (result.skipped) {
            await dbApi.putMany([markEnrichmentSkipped(record, result.skipReason)]);
            await refresh(`已跳过不可用详情：${record.title || record.subjectId}（${result.skipReason}）`);
            continue;
          }
          const detail = parseDetailHtml(result.text, record.subjectId);
          await dbApi.putMany([{ ...record, ...detail }]);
          await refresh(`已补全 ${i + 1}/${pending.length}：${record.title || record.subjectId}`);
        }
        await refresh(`全部待补全记录已完成：${pending.length} 条`);
      } catch (error) {
        lastError = error?.name === 'AbortError' ? '用户已暂停' : (error?.message || '补全失败');
        await refresh(error?.name === 'AbortError' ? '详情补全已暂停，可继续补全' : '详情补全已硬停；请勿立即重试');
      } finally { running = false; controller = null; setBusy(false); }
    }
    async function handleTvTimeFile(file, token) {
      if (!file || tvTimeFileProcessing) return;
      tvTimeFileProcessing = true;
      tvTimeFileInput.disabled = true;
      setBusy(true);
      mappingController = new AbortController();
      try {
        const records = await dbApi.all();
        const tmdbFetch = createGmXmlHttpRequestFetch();
        status.textContent = '正在通过 TMDB 保守检查缺少季号的电视剧…';
        const seasonInferenceResult = await inferMissingTvSeasons(records, token, {
          signal: mappingController.signal,
          fetchImpl: tmdbFetch,
          onProgress: info => {
            if (info.phase === 'season-inference-complete') {
              status.textContent = `TMDB 季号预处理完成：推断 ${info.counts.recordsInferred} 条；未推断 ${info.counts.unresolved} 条；请求 ${info.counts.requests}`;
            } else {
              status.textContent = `TMDB 季号预处理：${info.title || info.parentImdbId || ''} ${info.phase}；请求 ${info.requests || 0}`;
            }
          }
        });
        const exportRecords = seasonInferenceResult.records;
        status.textContent = '正在本地流式读取 IMDb episode 数据集：' + file.name + '（第1遍建立 episode→parent anchor）';
        const result = await readEpisodeRowsFromFile(file, exportRecords, (pass, lines, matched) => {
          const phase = pass === 1 ? '建立 episode→parent anchor' : '按有效 parent/季号收集整季';
          status.textContent = '正在本地流式读取 IMDb episode 数据集：第' + pass +
            '遍（' + phase + '），已处理 ' + lines + ' 行，命中 ' + matched + ' 行。';
        });
        const candidates = buildTvTimeShows(exportRecords, result.rows, result);
        status.textContent = '正在通过 TMDB 映射节目和单集 TVDB ID…';
        const tvdbMappingResult = await resolveTmdbTvdbMappings(candidates, token, {
          signal: mappingController.signal,
          fetchImpl: tmdbFetch,
          onProgress: info => {
            if (info.phase === 'complete') {
              status.textContent = `TMDB/TVDB 映射完成：节目 ${info.counts.showsMapped}/${info.counts.showsRequested}；季 ${info.counts.seasonsMapped}/${info.counts.seasonsRequested}；单集 ${info.counts.episodesMapped}/${info.counts.episodesRequested}；请求 ${info.counts.requests}`;
            } else {
              const scope = info.phase === 'episodes' ? `第 ${info.season} 季` : info.phase;
              status.textContent = `TMDB/TVDB 映射：${info.title || info.parentImdbId || ''} ${scope}；请求 ${info.requests || 0}`;
            }
          }
        });
        const exp = buildTvTimeLiberatorExport(exportRecords, result.rows, {
          ...result,
          sourceFile: file.name,
          seasonInferenceResult,
          tvdbMappings: tvdbMappingResult.mappings,
          tvdbMappingResult,
          tvdbMappingMeta: tvdbMappingResult.counts
        });
        exp.audit.linesRead = result.lines;
        exp.audit.matchedLines = result.matchedLines;
        exp.audit.firstPassLines = result.firstPassLines;
        exp.audit.secondPassLines = result.secondPassLines;
        exp.audit.firstPassMatchedLines = result.firstPassMatchedLines;
        exp.audit.secondPassMatchedLines = result.secondPassMatchedLines;
        exp.audit.resolutionCount = result.resolutionCount;
        download('douban-tvtime-liberator.zip', makeZipFiles(exp.files), 'application/zip');
        download('douban-tvtime-liberator-audit.json', JSON.stringify(exp.audit, null, 2) + '\n', 'application/json;charset=utf-8');
        await refresh('TV Time ZIP 已导出：电影 ' + exp.counts.movies + '；节目 ' + exp.counts.shows +
          '；季 ' + exp.counts.seasons + '；单集 ' + exp.counts.episodes + '；未解决 ' + exp.counts.unresolved +
          '；季号推断 ' + exp.counts.seasonInferred + '；TMDB 请求 ' + exp.counts.tvdbRequests +
          '。请将 ZIP 上传 Trakt 的 TV Time 导入器。');
      } catch (error) {
        lastError = error?.name === 'AbortError' ? '用户已暂停 TMDB 映射' : (error?.message || '导出失败');
        await refresh(error?.name === 'AbortError' ? 'TV Time ZIP 导出已暂停' : 'TV Time ZIP 处理失败：' + lastError);
      } finally {
        tvTimeFileProcessing = false;
        tvTimeFileInput.disabled = false;
        tvTimeFileInput.value = '';
        pendingTvTimeExport = false;
        mappingController = null;
        clearEphemeralToken();
        setBusy(false);
      }
    }
    async function requestTvTimeFile() {
      if (tvTimeFileProcessing) return;
      const token = tmdbTokenInput.value.trim();
      if (!token) {
        lastError = `需要 TMDB API Read Access Token；请先在 ${TMDB_TOKEN_HELP} 申请并粘贴到面板`;
        await refresh('导出已阻止：' + lastError);
        return;
      }
      pendingTvTimeExport = true;
      tvTimeFileInput.value = '';
      tvTimeFileInput.click();
    }
    tvTimeFileInput.addEventListener('change', () => {
      const file = tvTimeFileInput.files && tvTimeFileInput.files[0];
      if (!file || !pendingTvTimeExport) {
        tvTimeFileInput.value = '';
        pendingTvTimeExport = false;
        clearEphemeralToken();
        return;
      }
      const token = tmdbTokenInput.value;
      handleTvTimeFile(file, token);
    });
    panel.addEventListener('click', async event => {
      const action = event.target?.dataset?.action;
      if (!action) return;
      try {
        if (action === 'save-settings') await saveSettings();
        else if (action === 'delete-token') await deleteSavedToken();
        else if (action === 'collect') await collectAll();
        else if (action === 'enrich') await enrichAll();
        else if (action === 'pause') { controller?.abort(); mappingController?.abort(); }
        else if (action === 'tvtime-export') await requestTvTimeFile();
        else if (action === 'clear') {
          if (Date.now() > clearArmedUntil) {
            clearArmedUntil = Date.now() + 10000;
            await refresh('清空保护：请在 10 秒内再次点击“清空缓存”');
          } else if (confirm('最后确认：永久清空本脚本的全部缓存？')) {
            clearArmedUntil = 0;
            await dbApi.clear();
            await refresh('缓存已清空');
          }
        }
      } catch (error) { lastError = error.message; await refresh('操作失败'); }
    });
    loadPreferences().then(() => refresh()).catch(() => {
      lastError = '读取设置失败；已使用安全默认值';
      settings = normalizeIntervalSettings();
      setSettingInputs(settings);
      refresh('已使用安全默认设置');
    });
  }

  return {
    subjectIdFromUrl,
    ratingFromClass,
    extractInfoFields,
    collectPathKey,
    collectPathIdentity,
    sameCollectPath,
    normalizeCollectPageUrl,
    normalizeCollectCursorUrl,
    collectPageStart,
    validateCollectNextUrl,
    extractCollectNextUrl,
    parseCollectList,
    classifyCollectListResponse,
    collectDocumentHtmlForSafety,
    mergeDoubanRecord,
    mergeDoubanRecords,
    normalizeCollectProgress,
    nextCollectProgress,
    randomDelayMs,
    normalizeIntervalSeconds,
    normalizeIntervalSettings,
    randomDelayMsForSettings,
    shouldRetainTmdbToken,
    createGmTokenStorage,
    fetchDoubanHtml,
    classifyResponse,
    classifyDoubanDetailResponse,
    isEnrichmentPending,
    markEnrichmentSkipped,
    shanghaiNoonToUtc,
    dateToUtcZ: shanghaiNoonToUtc,
    parseEpisodeTsvLine,
    buildMovieWatchPilot,
    buildMovieHistory,
    buildMovieRatings,
    buildTvManualReview,
    buildUnresolved,
    buildSafeExports,
    buildTvEpisodeHistory,
    buildTvEpisodePilot,
    buildTvEpisodeUnresolved,
    buildTvEpisodeMappingAudit,
    validImdbId,
    seasonTaskId,
    seasonTaskKey,
    buildTvSeasonTasks,
    buildTvSeasonTaskEnvelope,
    buildTvSeasonTaskPilot,
    buildTvSeasonTaskAudit,
    validateSeasonTaskEnvelope,
    isValidSeasonTaskEnvelope,
    openTraktSeasonTaskDialog,
    readEpisodeRowsFromFile,
    tvTimeDate,
    tvTimeRating,
    deterministicUuid,
    normalizeTmdbCandidates,
    createGmXmlHttpRequestFetch,
    resolveTmdbTvdbMappings,
    resolveTvdbMappings,
    inferMissingTvSeasons,
    normalizeTvdbMappings,
    applyTvdbMappings,
    buildTvTimeLiberatorExport,
    buildTvTimeActivityCsv,
    crc32,
    makeZipFiles,
    makeZip,
    startApp
  };
});
