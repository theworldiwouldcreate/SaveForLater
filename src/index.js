import {
  getTrendingTmdb,
  getTmdbTvSeasons,
  getTmdbSeasonEpisodes,
  searchTmdbMulti,
  getShowboxStreams,
  selectStreamsForCache,
  parseSizeGB,
  getQualityLabel,
  resolveUiToken,
} from "./showbox.js";
import { formatStream } from "./formatter.js";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Vault-Password",
};

const DEFAULT_COOKIES = [
  {
    id: "world",
    name: "world",
    color: "#cfa655",
    formatter: "pawplay",
    uiCookie: "",
    enabled: true,
  },
];

const DEFAULT_SETTINGS = {
  prefer1080pSeries: false,
  allowCompactOrgShort: true,
};

function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}

function isVaultAuthorized(request, env) {
  const expected = String(env.VAULT_PASSWORD || "").trim();
  if (!expected) return true;
  const provided = String(request.headers.get("X-Vault-Password") || "").trim();
  return provided.length > 0 && provided === expected;
}

async function getAppState(kv) {
  const saved = await kv.get("app:state", { type: "json" });
  const cookies =
    Array.isArray(saved?.cookies) && saved.cookies.length > 0
      ? saved.cookies
      : DEFAULT_COOKIES;
  const activeCookieId =
    cookies.find((c) => c.id === saved?.activeCookieId)?.id || cookies[0].id;

  const vaultFavorites =
    saved?.vaultFavorites && typeof saved.vaultFavorites === "object"
      ? { ...saved.vaultFavorites }
      : {};

  // Migrate any legacy flat favorites array into universalFavorites seamlessly
  const universalFavorites = Array.isArray(saved?.universalFavorites)
    ? saved.universalFavorites
    : Array.isArray(saved?.favorites)
    ? saved.favorites
    : [];

  return {
    cookies,
    activeCookieId,
    vaultFavorites,
    universalFavorites,
    settings: { ...DEFAULT_SETTINGS, ...(saved?.settings || {}) },
  };
}

async function saveAppState(kv, state) {
  await kv.put("app:state", JSON.stringify(state));
}

function cacheKeyFor(cookieId, type, id) {
  return `cache:${encodeURIComponent(cookieId)}:${type}:${encodeURIComponent(id)}`;
}

async function listCachedForCookie(kv, cookieId) {
  const prefix = `cache:${encodeURIComponent(cookieId)}:`;
  const listed = await kv.list({ prefix });
  const now = Date.now();
  const items = [];

  for (const key of listed.keys) {
    const entry = await kv.get(key.name, { type: "json" });
    if (!entry) continue;
    if (entry.expiresAt <= now || !Array.isArray(entry.links) || entry.links.length === 0) {
      await kv.delete(key.name);
      continue;
    }
    items.push(entry);
  }

  items.sort((a, b) => b.updatedAt - a.updatedAt);
  return items;
}

async function inspectCookieQuota(rawCookie) {
  const rawClean = String(rawCookie || "").trim().replace(/^ui=/i, "");
  const decryptedUid = resolveUiToken(rawClean);
  const candidates = [...new Set([rawClean, decryptedUid].filter(Boolean))];

  if (candidates.length === 0) {
    return {
      configured: false,
      healthy: false,
      status: "EMPTY",
      isVip: false,
      limitMB: 0,
      usageMB: 0,
      remainingMB: 0,
      limitGB: 0,
      usageGB: 0,
      remainingGB: 0,
      latencyMs: 0,
    };
  }

  const started = Date.now();
  const baseHeaders = {
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
    "X-Requested-With": "XMLHttpRequest",
    Accept: "application/json, text/javascript, */*; q=0.01",
    Referer: "https://www.febbox.com/",
    Origin: "https://www.febbox.com",
  };

  for (const token of candidates) {
    try {
      const resp = await fetch("https://www.febbox.com/console/user_cards", {
        headers: {
          ...baseHeaders,
          Cookie: `ui=${token}`,
        },
      });

      if (!resp.ok) continue;
      const payload = await resp.json().catch(() => null);
      const flow = payload?.data?.flow;

      if (flow && typeof flow === "object") {
        const limitMB = Number(flow.traffic_limit_mb) || 0;
        const usageMB = Number(flow.traffic_usage_mb) || 0;
        const remainingMB = Math.max(0, limitMB - usageMB);
        const isVip = Boolean(flow.is_vip);

        return {
          configured: true,
          healthy: remainingMB > 0 || isVip,
          status: "ACTIVE",
          isVip,
          limitMB,
          usageMB,
          remainingMB,
          limitGB: Number((limitMB / 1024).toFixed(2)),
          usageGB: Number((usageMB / 1024).toFixed(2)),
          remainingGB: Number((remainingMB / 1024).toFixed(2)),
          latencyMs: Date.now() - started,
        };
      }
    } catch {
      // Try next candidate
    }
  }

  return {
    configured: true,
    healthy: false,
    status: "QUOTA_UNAVAILABLE",
    isVip: false,
    limitMB: 0,
    usageMB: 0,
    remainingMB: 0,
    limitGB: 0,
    usageGB: 0,
    remainingGB: 0,
    latencyMs: Date.now() - started,
  };
}

function filterByTimerAndSize(rawStreams, type, ttlMinutes, settings) {
  const isShortWindow = ttlMinutes <= 120;
  const allowShortOrg = isShortWindow && Boolean(settings.allowCompactOrgShort);

  const clean = rawStreams.filter((s) => {
    if (!s || !s.url) return false;
    const hay = `${s.name || ""} ${s.title || ""}`.toUpperCase();
    return !/\b(CAM|HDCAM|TS|TELESYNC|TC|SCR|SCREENER|SAMPLE)\b/.test(hay);
  });

  const pool = isShortWindow
    ? clean
    : clean.filter((s) => getQualityLabel(s) !== "ORG");

  const working = pool.length > 0 ? pool : clean;

  if (type === "series") {
    if (allowShortOrg) {
      const compactOrgs = working
        .filter((s) => {
          if (getQualityLabel(s) !== "ORG") return false;
          const gb = parseSizeGB(s);
          return gb !== null && gb > 0 && gb <= 0.5;
        })
        .sort((a, b) => (parseSizeGB(a) ?? 999) - (parseSizeGB(b) ?? 999));

      if (compactOrgs.length > 0) {
        const bestOrg = compactOrgs[0];
        const orgGB = parseSizeGB(bestOrg);
        const hlsSizes = working
          .filter((s) => ["720P", "1080P"].includes(getQualityLabel(s)))
          .map((s) => parseSizeGB(s))
          .filter((v) => v !== null);
        const smallestHlsGB = hlsSizes.length > 0 ? Math.min(...hlsSizes) : null;

        if (smallestHlsGB === null || orgGB <= smallestHlsGB) {
          return [bestOrg];
        }
      }
    }

    const nonOrg = working.filter((s) => getQualityLabel(s) !== "ORG");
    const picked = selectStreamsForCache(nonOrg.length > 0 ? nonOrg : working, "series", {
      episodeOrgMaxGB: 0,
      maxCacheGB: 3,
    });

    if (settings.prefer1080pSeries && picked.length > 1) {
      return [...picked].sort((a, b) => {
        const score = (x) => (getQualityLabel(x) === "1080P" ? 2 : getQualityLabel(x) === "720P" ? 1 : 0);
        return score(b) - score(a);
      });
    }
    return picked;
  }

  return selectStreamsForCache(working, "movie", {
    maxCacheGB: isShortWindow ? 5 : 6,
  }).filter((s) => isShortWindow || getQualityLabel(s) !== "ORG");
}

async function performCacheFetch(kv, state, payload) {
  const {
    cookieId,
    type,
    streamId,
    label,
    tmdbId,
    season,
    episode,
    ttlMinutes,
    autoPick = true,
    selectedUrls = null,
  } = payload;

  const targetCookie =
    state.cookies.find((c) => c.id === cookieId) ||
    state.cookies.find((c) => c.id === state.activeCookieId) ||
    state.cookies[0];

  if (!targetCookie || !targetCookie.uiCookie) {
    return { error: "Selected cookie has no UI token set." };
  }

  const mins = Math.max(20, Math.min(Number(ttlMinutes) || 60, 10080));
  const mediaType = type === "series" ? "tv" : "movie";

  let cleanTmdbId = tmdbId;
  if (!cleanTmdbId && String(streamId).startsWith("tmdb:")) {
    cleanTmdbId = String(streamId).split(":")[1];
  }
  if (!cleanTmdbId && String(streamId).startsWith("tt")) {
    const imdbBase = String(streamId).split(":")[0];
    const res = await fetch(
      `https://api.themoviedb.org/3/find/${encodeURIComponent(imdbBase)}?api_key=439c478a771f35c05022f9feabcca01c&external_source=imdb_id`
    );
    if (res.ok) {
      const data = await res.json();
      const hit = mediaType === "tv" ? data.tv_results?.[0] : data.movie_results?.[0];
      if (hit?.id) cleanTmdbId = String(hit.id);
    }
  }

  if (!cleanTmdbId) {
    return { error: "Could not resolve TMDB ID for this title." };
  }

  const { streams: rawStreams, mediaInfo } = await getShowboxStreams(
    cleanTmdbId,
    mediaType,
    season ? Number(season) : null,
    episode ? Number(episode) : null,
    targetCookie.uiCookie
  );

  const chosen = Array.isArray(selectedUrls)
    ? rawStreams.filter((s) => selectedUrls.includes(s.url))
    : filterByTimerAndSize(rawStreams, type, mins, state.settings);

  const now = Date.now();
  const expiresAt = now + mins * 60000;
  const fallbackTitle =
    label ||
    (mediaType === "tv" && season && episode
      ? `${mediaInfo?.title || "Series"} S${String(season).padStart(2, "0")}E${String(episode).padStart(2, "0")}`
      : mediaInfo?.title || streamId);

  const formattedLinks = chosen.map((raw) => {
    const fmt = formatStream(raw, fallbackTitle, targetCookie.name, targetCookie.formatter || "pawplay");
    return {
      quality: raw.quality || "Unknown",
      size: raw.size || "Unknown",
      url: raw.url,
      headers: raw.headers || null,
      behaviorHints: raw.behaviorHints || undefined,
      stream: {
        name: fmt.name,
        title: fmt.title,
        url: raw.url,
        ...(raw.headers ? { headers: raw.headers } : {}),
        ...(raw.behaviorHints ? { behaviorHints: raw.behaviorHints } : {}),
      },
      cachedAt: now,
      expiresAt,
    };
  });

  if (!autoPick) {
    return {
      saved: false,
      ttlMinutes: mins,
      candidates: rawStreams.map((r) => ({
        quality: r.quality || "Unknown",
        size: r.size || "Unknown",
        title: r.title || fallbackTitle,
        url: r.url,
      })),
    };
  }

  if (formattedLinks.length === 0) {
    return { saved: false, count: 0, candidates: [] };
  }

  const record = {
    key: cacheKeyFor(targetCookie.id, type, streamId),
    cookieId: targetCookie.id,
    cookieName: targetCookie.name,
    type,
    streamId,
    label: fallbackTitle,
    tmdbId: String(cleanTmdbId),
    season: season ? Number(season) : null,
    episode: episode ? Number(episode) : null,
    ttlMinutes: mins,
    cachedAt: now,
    updatedAt: now,
    expiresAt,
    links: formattedLinks,
  };

  await kv.put(record.key, JSON.stringify(record));
  return { saved: true, count: formattedLinks.length, record };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    if ((path === "/apk" || path === "/apk/") && env.ASSETS) {
      return env.ASSETS.fetch(new Request(new URL("/apk.html", request.url), request));
    }

    const kv = env.SFL_CACHE;

    const pinnedManifestMatch = path.match(/^\/c\/([^/]+)\/manifest\.json$/);
    if (path === "/manifest.json" || pinnedManifestMatch) {
      const state = await getAppState(kv);
      const pinnedId = pinnedManifestMatch ? decodeURIComponent(pinnedManifestMatch[1]) : null;
      const cookie =
        (pinnedId && state.cookies.find((c) => c.id === pinnedId || c.name.toLowerCase() === pinnedId.toLowerCase())) ||
        state.cookies.find((c) => c.id === state.activeCookieId) ||
        state.cookies[0];

      return jsonResponse({
        id: pinnedId ? `org.saveforlater.cookie.${cookie?.id || pinnedId}` : "org.saveforlater.cookiebox.addon",
        version: "1.0.0",
        name: "SaveForLater?",
        description: `Active vault: ${cookie?.name || "world"} (${cookie?.formatter || "pawplay"})`,
        resources: ["stream"],
        types: ["movie", "series"],
        idPrefixes: ["tt", "tmdb"],
        catalogs: [],
      });
    }

    const pinnedStreamMatch = path.match(/^\/c\/([^/]+)\/stream\/(movie|series)\/(.+)\.json$/);
    const streamMatch = path.match(/^\/stream\/(movie|series)\/(.+)\.json$/);

    if (pinnedStreamMatch || streamMatch) {
      const state = await getAppState(kv);
      const targetCookieId = pinnedStreamMatch
        ? decodeURIComponent(pinnedStreamMatch[1])
        : state.activeCookieId;
      const type = pinnedStreamMatch ? pinnedStreamMatch[2] : streamMatch[1];
      const rawId = pinnedStreamMatch ? pinnedStreamMatch[3] : streamMatch[2];
      const decodedId = decodeURIComponent(rawId);
      const now = Date.now();

      const cookieObj =
        state.cookies.find((c) => c.id === targetCookieId || c.name.toLowerCase() === targetCookieId.toLowerCase()) ||
        state.cookies.find((c) => c.id === state.activeCookieId) ||
        state.cookies[0];
      const resolvedCookieId = cookieObj?.id || targetCookieId;

      let entry = await kv.get(cacheKeyFor(resolvedCookieId, type, decodedId), {
        type: "json",
      });

      if (!entry && type === "movie") {
        try {
          if (decodedId.startsWith("tt")) {
            const r = await fetch(
              `https://api.themoviedb.org/3/find/${encodeURIComponent(decodedId)}?api_key=439c478a771f35c05022f9feabcca01c&external_source=imdb_id`
            );
            const d = r.ok ? await r.json() : null;
            const tmdbNum = d?.movie_results?.[0]?.id;
            if (tmdbNum) {
              entry = await kv.get(cacheKeyFor(resolvedCookieId, type, `tmdb:${tmdbNum}`), {
                type: "json",
              });
            }
          } else if (decodedId.startsWith("tmdb:")) {
            const tmdbNum = decodedId.split(":")[1];
            const r = await fetch(
              `https://api.themoviedb.org/3/movie/${encodeURIComponent(tmdbNum)}/external_ids?api_key=439c478a771f35c05022f9feabcca01c`
            );
            const d = r.ok ? await r.json() : null;
            if (d?.imdb_id) {
              entry = await kv.get(cacheKeyFor(resolvedCookieId, type, d.imdb_id), {
                type: "json",
              });
            }
          }
        } catch {
          // Ignore fallback lookup errors
        }
      }

      const streams = [];
      if (entry && entry.expiresAt > now && Array.isArray(entry.links)) {
        for (const l of entry.links) {
          const effectiveExpiry = Math.max(l.expiresAt || 0, entry.expiresAt || 0);
          if (effectiveExpiry > now && l.stream?.url) {
            const minsLeft = Math.max(1, Math.round((effectiveExpiry - now) / 60000));
            streams.push({
              ...l.stream,
              title: `${l.stream.title}\n⏳ ${minsLeft}m left · Vault: ${cookieObj?.name || resolvedCookieId}`,
            });
          }
        }
      }

      if (type === "series" && decodedId.includes(":")) {
        const parts = decodedId.split(":");
        const baseId = parts[0];
        const sNum = Number(parts[1]);
        const eNum = Number(parts[2]);
        if (sNum && eNum) {
          const nextEp = eNum + 1;
          const nextId = `${baseId}:${sNum}:${nextEp}`;
          const nextEntry = await kv.get(cacheKeyFor(resolvedCookieId, "series", nextId), {
            type: "json",
          });
          const nextTag = `S${String(sNum).padStart(2, "0")}E${String(nextEp).padStart(2, "0")}`;

          if (nextEntry && nextEntry.expiresAt > now && Array.isArray(nextEntry.links) && nextEntry.links.length > 0) {
            streams.push({
              name: `✅ ${nextTag} Cached`,
              title: `Next episode (${nextTag}) is already cached in ${cookieObj?.name || resolvedCookieId} — no need to cache again.`,
              url: `${url.origin}/api/trigger-next?status=cached`,
            });
          } else {
            const triggerUrl = `${url.origin}/api/trigger-next?cookieId=${encodeURIComponent(
              resolvedCookieId
            )}&streamId=${encodeURIComponent(nextId)}&season=${sNum}&episode=${nextEp}&tmdbId=${encodeURIComponent(
              entry?.tmdbId || ""
            )}&ttl=${entry?.ttlMinutes || 60}`;

            streams.push({
              name: `⚡ Cache ${nextTag}`,
              title: `Tap to cache next episode (${nextTag}) into ${cookieObj?.name || resolvedCookieId} vault.`,
              url: triggerUrl,
            });
          }
        }
      }

      return jsonResponse({ streams }, 200, {
        "Cache-Control": "no-store, no-cache, must-revalidate",
      });
    }

    if (path === "/api/trigger-next") {
      const statusMode = url.searchParams.get("status");
      if (statusMode === "cached") {
        return new Response("Next episode is already cached.", {
          status: 200,
          headers: { "Content-Type": "text/plain; charset=utf-8", ...CORS_HEADERS },
        });
      }

      const state = await getAppState(kv);
      const cookieId = url.searchParams.get("cookieId") || state.activeCookieId;
      const cookieObj = state.cookies.find((c) => c.id === cookieId) || state.cookies[0];
      const streamId = url.searchParams.get("streamId");
      const season = Number(url.searchParams.get("season")) || null;
      const episode = Number(url.searchParams.get("episode")) || null;
      const tmdbId = url.searchParams.get("tmdbId") || "";
      const ttlMinutes = Number(url.searchParams.get("ttl")) || 60;

      if (streamId) {
        const tag =
          season && episode
            ? `S${String(season).padStart(2, "0")}E${String(episode).padStart(2, "0")}`
            : streamId;
        const jobId = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

        await kv.put(
          "remote:status",
          JSON.stringify({
            jobId,
            active: true,
            cookieId,
            cookieName: cookieObj?.name || cookieId,
            tag,
            streamId,
            startedAt: Date.now(),
          }),
          { expirationTtl: 180 }
        );

        try {
          const result = await performCacheFetch(kv, state, {
            cookieId,
            type: "series",
            streamId,
            tmdbId,
            season,
            episode,
            ttlMinutes,
            autoPick: true,
          });

          await kv.put(
            "remote:status",
            JSON.stringify({
              jobId,
              active: false,
              done: true,
              saved: Boolean(result?.saved),
              count: result?.count || 0,
              cookieId,
              cookieName: cookieObj?.name || cookieId,
              tag: result?.record?.label || tag,
              finishedAt: Date.now(),
            }),
            { expirationTtl: 120 }
          );
        } catch {
          await kv.put(
            "remote:status",
            JSON.stringify({
              jobId,
              active: false,
              done: true,
              saved: false,
              cookieId,
              cookieName: cookieObj?.name || cookieId,
              tag,
              finishedAt: Date.now(),
            }),
            { expirationTtl: 120 }
          );
        }
      }

      return new Response("Next episode queued to cache.", {
        status: 200,
        headers: { "Content-Type": "text/plain; charset=utf-8", ...CORS_HEADERS },
      });
    }

    // --- Vault Locker Password Gate ---
    if (path === "/api/unlock" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const expected = String(env.VAULT_PASSWORD || "").trim();
      const attempt = String(body.password || "").trim();
      if (!expected || attempt === expected) {
        return jsonResponse({ ok: true, locked: false });
      }
      return jsonResponse({ ok: false, error: "Incorrect vault password." }, 401);
    }

    if (path.startsWith("/api/")) {
      if (!isVaultAuthorized(request, env)) {
        return jsonResponse({ error: "Vault locked", locked: true }, 401);
      }
    }

    if (path === "/api/remote-status" && request.method === "GET") {
      const status = await kv.get("remote:status", { type: "json" });
      return jsonResponse({ status: status || null });
    }

    if (path === "/api/state" && request.method === "GET") {
      const state = await getAppState(kv);
      const cached = await listCachedForCookie(kv, state.activeCookieId);
      return jsonResponse({ ...state, cached });
    }

    if (path === "/api/cookies" && request.method === "PUT") {
      const body = await request.json();
      const state = await getAppState(kv);
      if (Array.isArray(body.cookies) && body.cookies.length > 0) {
        state.cookies = body.cookies;
        const validIds = new Set(state.cookies.map((c) => c.id));
        for (const keyId of Object.keys(state.vaultFavorites)) {
          if (!validIds.has(keyId)) delete state.vaultFavorites[keyId];
        }
        if (!validIds.has(state.activeCookieId)) {
          state.activeCookieId = state.cookies[0].id;
        }
        await saveAppState(kv, state);
      }
      const cached = await listCachedForCookie(kv, state.activeCookieId);
      return jsonResponse({ ok: true, ...state, cached });
    }

    if (path === "/api/cookies/meta" && request.method === "PATCH") {
      const body = await request.json();
      const { cookieId, name, color } = body;
      const state = await getAppState(kv);
      const target = state.cookies.find((c) => c.id === cookieId);
      if (!target) {
        return jsonResponse({ error: "Cookie vault not found." }, 404);
      }
      const cleanName = String(name || "").trim();
      if (cleanName) target.name = cleanName;
      if (color && /^#[0-9a-fA-F]{6}$/.test(String(color).trim())) {
        target.color = String(color).trim();
      }
      await saveAppState(kv, state);
      return jsonResponse({ ok: true, cookies: state.cookies, activeCookieId: state.activeCookieId });
    }

    if (path === "/api/cookies/active" && request.method === "POST") {
      const body = await request.json();
      const state = await getAppState(kv);
      if (body.activeCookieId && state.cookies.some((c) => c.id === body.activeCookieId)) {
        state.activeCookieId = body.activeCookieId;
        await saveAppState(kv, state);
      }
      const cached = await listCachedForCookie(kv, state.activeCookieId);
      return jsonResponse({ ok: true, activeCookieId: state.activeCookieId, cached });
    }

    if (path === "/api/cookies/quota" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const state = await getAppState(kv);
      const targetId = body.cookieId || null;

      const targets = targetId
        ? state.cookies.filter((c) => c.id === targetId)
        : state.cookies;

      const results = {};
      await Promise.all(
        targets.map(async (c) => {
          results[c.id] = await inspectCookieQuota(c.uiCookie);
        })
      );

      return jsonResponse({ ok: true, quotas: results });
    }

    if (path === "/api/settings" && request.method === "PUT") {
      const body = await request.json();
      const state = await getAppState(kv);
      state.settings = { ...state.settings, ...(body.settings || {}) };
      await saveAppState(kv, state);
      return jsonResponse({ ok: true, settings: state.settings });
    }

    // --- Toggle Per-Vault Star Favorite OR Universal Heart Favorite ---
    if (path === "/api/favorites/toggle" && request.method === "POST") {
      const body = await request.json();
      const item = body?.item;
      const scope = body?.scope === "universal" ? "universal" : "vault";
      const state = await getAppState(kv);
      const cookieId = body?.cookieId || state.activeCookieId;

      if (!item || !item.tmdbId) {
        return jsonResponse({ error: "Invalid favorite item" }, 400);
      }

      const mediaType = item.mediaType === "series" ? "series" : "movie";
      const tmdbId = String(item.tmdbId);
      const cleanRecord = {
        tmdbId,
        mediaType,
        title: String(item.title || "Untitled"),
        year: String(item.year || ""),
        poster: String(item.poster || ""),
        rating: String(item.rating || ""),
        addedAt: Date.now(),
      };

      let added = false;
      if (scope === "universal") {
        const idx = state.universalFavorites.findIndex(
          (f) => String(f.tmdbId) === tmdbId && f.mediaType === mediaType
        );
        if (idx >= 0) {
          state.universalFavorites.splice(idx, 1);
        } else {
          state.universalFavorites.unshift(cleanRecord);
          added = true;
        }
      } else {
        if (!Array.isArray(state.vaultFavorites[cookieId])) {
          state.vaultFavorites[cookieId] = [];
        }
        const list = state.vaultFavorites[cookieId];
        const idx = list.findIndex(
          (f) => String(f.tmdbId) === tmdbId && f.mediaType === mediaType
        );
        if (idx >= 0) {
          list.splice(idx, 1);
        } else {
          list.unshift(cleanRecord);
          added = true;
        }
      }

      await saveAppState(kv, state);
      return jsonResponse({
        ok: true,
        added,
        scope,
        cookieId,
        vaultFavorites: state.vaultFavorites,
        universalFavorites: state.universalFavorites,
      });
    }

    if (path === "/api/tmdb/trending" && request.method === "GET") {
      const [movies, shows] = await Promise.all([
        getTrendingTmdb("movie", 20),
        getTrendingTmdb("series", 20),
      ]);
      return jsonResponse({ movies, shows });
    }

    if (path === "/api/tmdb/search" && request.method === "GET") {
      const q = (url.searchParams.get("q") || "").trim();
      const results = await searchTmdbMulti(q);
      return jsonResponse({ results });
    }

    const tvSeasonsMatch = path.match(/^\/api\/tmdb\/tv\/(\d+)$/);
    if (tvSeasonsMatch && request.method === "GET") {
      const details = await getTmdbTvSeasons(tvSeasonsMatch[1]);
      return jsonResponse(details || { seasons: [] });
    }

    const tvEpisodesMatch = path.match(/^\/api\/tmdb\/tv\/(\d+)\/season\/(\d+)$/);
    if (tvEpisodesMatch && request.method === "GET") {
      const episodes = await getTmdbSeasonEpisodes(tvEpisodesMatch[1], tvEpisodesMatch[2]);
      return jsonResponse({ episodes });
    }

    if (path === "/api/tmdb/external" && request.method === "GET") {
      const type = url.searchParams.get("type");
      const tmdbId = url.searchParams.get("tmdbId");
      if (!tmdbId) return jsonResponse({ imdbId: null });
      const tmdbType = type === "series" ? "tv" : "movie";
      const res = await fetch(
        `https://api.themoviedb.org/3/${tmdbType}/${tmdbId}/external_ids?api_key=439c478a771f35c05022f9feabcca01c`
      );
      const data = await res.json();
      return jsonResponse({ imdbId: data.imdb_id || `tmdb:${tmdbId}` });
    }

    if (path === "/api/cache/fetch" && request.method === "POST") {
      const body = await request.json();
      const state = await getAppState(kv);
      const result = await performCacheFetch(kv, state, body);
      if (result.error) return jsonResponse({ error: result.error }, 400);
      return jsonResponse(result);
    }

    if (path === "/api/cache/save" && request.method === "POST") {
      const body = await request.json();
      const state = await getAppState(kv);
      const result = await performCacheFetch(kv, state, { ...body, autoPick: true });
      if (result.error) return jsonResponse({ error: result.error }, 400);
      return jsonResponse({ ok: true, ...result });
    }

    if (path === "/api/cache/extend" && request.method === "POST") {
      const body = await request.json();
      const { key, addMinutes } = body;
      const deltaMs = (Number(addMinutes) || 20) * 60000;
      const entry = await kv.get(key, { type: "json" });
      if (!entry) return jsonResponse({ error: "Not found" }, 404);

      const now = Date.now();
      const baseTime = Math.max(now, entry.expiresAt || now);
      entry.expiresAt = baseTime + deltaMs;
      entry.updatedAt = now;
      entry.links = (entry.links || []).map((l) => ({
        ...l,
        expiresAt: Math.max(now, l.expiresAt || entry.expiresAt) + deltaMs,
      }));

      await kv.put(key, JSON.stringify(entry));
      return jsonResponse({ ok: true, record: entry });
    }

    if (path === "/api/cache/item" && request.method === "DELETE") {
      const key = url.searchParams.get("key");
      if (!key) return jsonResponse({ error: "key required" }, 400);
      await kv.delete(key);
      return jsonResponse({ ok: true });
    }

    return env.ASSETS.fetch(request);
  },
};
