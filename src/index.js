const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type"
};

const TMDB_API_KEY = "439c478a771f35c05022f9feabcca01c";

const DEFAULT_SETTINGS = {
  defaultTtlMinutes: 60,
  tvMaxSizeMb: 0,
  capSeriesAt720p: false,
  fallbackLowRes: true,
  autoPickDefault: true,
  checkLiveness: false,
  blockedQualityTags: ["CAM", "HDCAM", "TELESYNC", "SCR", "R5", "WORKPRINT"],
  blockedProviders: [],
  trustedProviders: []
};

function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...CORS_HEADERS,
      ...extraHeaders
    }
  });
}

function normalizeManifestUrl(rawUrl) {
  let u = (rawUrl || "").trim().replace(/^stremio:\/\//i, "https://");
  if (!u.startsWith("http://") && !u.startsWith("https://")) {
    u = "https://" + u;
  }
  return u.replace(/\/+$/, "");
}

function baseUrlFromManifest(manifestUrl) {
  return manifestUrl.replace(/\/manifest\.json$/i, "");
}

async function getAppState(kv) {
  const saved = await kv.get("app:state", { type: "json" });
  return {
    addons: Array.isArray(saved?.addons) ? saved.addons : [],
    settings: { ...DEFAULT_SETTINGS, ...(saved?.settings || {}) }
  };
}

async function saveAppState(kv, state) {
  await kv.put("app:state", JSON.stringify(state));
}

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractProviderName(stream, addonName) {
  const full = `${stream?.name || ""}\n${stream?.title || ""}\n${stream?.description || ""}`;

  const hostMatch = full.match(/Host:\s*([^\n·|]+)/i);
  if (hostMatch) return hostMatch[1].trim();

  const colonSource = full.match(/(?:alpha|beta|source|provider|server|hakunaymatata)\s*:\s*([^\n·|]+)/i);
  if (colonSource) return colonSource[1].trim();

  const pipeParts = (stream?.name || "").split("|").map((p) => p.trim()).filter(Boolean);
  if (pipeParts.length >= 2) {
    const candidate = pipeParts[pipeParts.length - 1];
    if (!/^(1080p|720p|480p|2160p|4k|directo)$/i.test(candidate)) {
      return candidate;
    }
  }

  const lines = full.split("\n").map((l) => l.replace(/^[^\w]+/, "").trim()).filter(Boolean);
  for (const line of lines) {
    if (/^(1080p|720p|480p|2160p|4k|specs|audio|subs|size|support|december|click)/i.test(line)) continue;
    if (addonName && line.toLowerCase() === addonName.toLowerCase()) continue;
    if (line.length >= 2 && line.length <= 36) return line;
  }

  return addonName || "Direct";
}

function parseStreamMeta(stream, addonName) {
  const hay = [
    stream?.name || "",
    stream?.title || "",
    stream?.description || "",
    stream?.behaviorHints?.filename || ""
  ].join(" ");

  let resolution = "unknown";
  if (/\b(2160p|4k|uhd)\b/i.test(hay)) resolution = "2160p";
  else if (/\b1080p\b/i.test(hay)) resolution = "1080p";
  else if (/\b720p\b/i.test(hay)) resolution = "720p";
  else if (/\b540p\b/i.test(hay)) resolution = "540p";
  else if (/\b480p\b/i.test(hay)) resolution = "480p";
  else if (/\b(360p|sd)\b/i.test(hay)) resolution = "360p";

  let sizeMb = null;
  if (typeof stream?.behaviorHints?.videoSize === "number" && stream.behaviorHints.videoSize > 0) {
    sizeMb = Math.round(stream.behaviorHints.videoSize / (1024 * 1024));
  } else {
    const gbMatch = hay.match(/~?\s*(\d+(?:\.\d+)?)\s*GB\b/i);
    const mbMatch = hay.match(/~?\s*(\d+(?:\.\d+)?)\s*MB\b/i);
    if (gbMatch) sizeMb = Math.round(parseFloat(gbMatch[1]) * 1024);
    else if (mbMatch) sizeMb = Math.round(parseFloat(mbMatch[1]));
  }

  const provider = extractProviderName(stream, addonName);
  return { resolution, sizeMb, provider, hay };
}

function isDirectPlayableStream(stream) {
  if (!stream || typeof stream !== "object") return false;
  if (typeof stream.url !== "string" || !/^https?:\/\//i.test(stream.url)) return false;
  if (stream.externalUrl) return false;
  const combined = `${stream.name || ""} ${stream.title || ""}`.toLowerCase();
  if (combined.includes("support the project") && !stream.url.match(/\.(mp4|m3u8|mkv|webm)|stream|play|video|cdn|proxy|token/i)) {
    return false;
  }
  return true;
}

async function checkUrlAlive(url, timeoutMs = 2500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: "GET",
      headers: { Range: "bytes=0-511" },
      signal: controller.signal,
      redirect: "follow"
    });
    return res.ok || res.status === 206;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function scoreStreamForBalance(item, type) {
  // Prefer 720p and 1080p streams first, and prefer smaller/reasonable sizes over 15-20 GB remuxes
  let resScore = 50;
  if (item.resolution === "720p") resScore = 100;
  else if (item.resolution === "1080p") resScore = 90;
  else if (item.resolution === "480p" || item.resolution === "540p") resScore = 75;
  else if (item.resolution === "360p") resScore = 65;
  else if (item.resolution === "unknown") resScore = 60;
  else if (item.resolution === "2160p") resScore = type === "movie" ? 55 : 20;

  let sizePenalty = 0;
  if (typeof item.sizeMb === "number" && item.sizeMb > 0) {
    if (type === "series") {
      sizePenalty = Math.min(60, Math.floor(item.sizeMb / 35));
    } else {
      // Gently rank 1-4 GB / 1080p ahead of massive 15+ GB files while keeping big files available
      sizePenalty = item.sizeMb > 6000 ? Math.min(45, Math.floor((item.sizeMb - 4000) / 500)) : 0;
    }
  }

  return resScore - sizePenalty;
}

function filterAndSelectStreams(rawItems, settings, addonConfig, type, autoPick) {
  const blockedTags = (settings.blockedQualityTags || DEFAULT_SETTINGS.blockedQualityTags)
    .map((s) => s.trim())
    .filter(Boolean);

  const blockedProviders = new Set(
    (settings.blockedProviders || []).map((s) => s.toLowerCase().trim()).filter(Boolean)
  );
  const trustedProviders = new Set(
    (settings.trustedProviders || []).map((s) => s.toLowerCase().trim()).filter(Boolean)
  );

  const seenUrls = new Set();
  const candidates = [];

  for (const item of rawItems) {
    const stream = item.stream;
    if (!isDirectPlayableStream(stream)) continue;

    const cleanUrl = stream.url.trim();
    if (seenUrls.has(cleanUrl)) continue;
    seenUrls.add(cleanUrl);

    const meta = parseStreamMeta(stream, addonConfig.name);

    const hasBlockedTag = blockedTags.some((tag) => {
      const rx = new RegExp(`\\b${escapeRegex(tag)}\\b`, "i");
      return rx.test(meta.hay);
    });
    if (hasBlockedTag) continue;

    if (blockedProviders.has(meta.provider.toLowerCase())) continue;

    if (type === "series" && Number(settings.tvMaxSizeMb) > 0 && meta.sizeMb && meta.sizeMb > Number(settings.tvMaxSizeMb)) {
      continue;
    }

    const isTrusted = trustedProviders.has(meta.provider.toLowerCase());

    candidates.push({
      id: crypto.randomUUID(),
      addonId: addonConfig.id,
      addonName: addonConfig.name,
      addonLogo: addonConfig.logo || "",
      priority: addonConfig.priority ?? 99,
      provider: meta.provider,
      resolution: meta.resolution,
      sizeMb: meta.sizeMb,
      trusted: isTrusted,
      stream: {
        name: stream.name || `${addonConfig.name} · ${meta.resolution}`,
        title: stream.title || stream.description || "",
        url: cleanUrl,
        behaviorHints: stream.behaviorHints ? { ...stream.behaviorHints } : undefined
      }
    });
  }

  let pool = [...candidates];

  if (type === "series" && settings.capSeriesAt720p) {
    const upTo720 = pool.filter((c) => c.resolution === "720p" || c.resolution === "540p" || c.resolution === "480p" || c.resolution === "360p");
    if (upTo720.length > 0) {
      const exact720 = upTo720.filter((c) => c.resolution === "720p");
      pool = exact720.length > 0 ? exact720 : (settings.fallbackLowRes ? upTo720 : []);
    } else if (!settings.fallbackLowRes) {
      pool = [];
    }
  }

  pool.sort((a, b) => {
    if (a.trusted !== b.trusted) return a.trusted ? -1 : 1;
    return scoreStreamForBalance(b, type) - scoreStreamForBalance(a, type);
  });

  const cap = Number(addonConfig.maxLinksPerItem) > 0 ? Number(addonConfig.maxLinksPerItem) : 5;
  const picked = autoPick ? pool.slice(0, cap) : [];

  return { candidates: pool.slice(0, 30), picked };
}

function cacheKeyFor(type, id) {
  return `cache:${type}:${encodeURIComponent(id)}`;
}

async function listCachedItems(kv) {
  const listed = await kv.list({ prefix: "cache:" });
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

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const kv = env.SFL_CACHE;

    if (path === "/manifest.json") {
      return jsonResponse({
        id: "org.saveforlater.cached.addon",
        version: "1.0.0",
        name: "SaveForLater?",
        description: "Serves only pre-cached stream links from your SaveForLater? dashboard.",
        resources: ["stream"],
        types: ["movie", "series"],
        idPrefixes: ["tt", "tmdb"],
        catalogs: []
      });
    }

    const streamMatch = path.match(/^\/stream\/(movie|series)\/(.+)\.json$/);
    if (streamMatch) {
      const [, type, rawId] = streamMatch;
      const decodedId = decodeURIComponent(rawId);
      const state = await getAppState(kv);
      const enabledAddonIds = new Set(state.addons.filter((a) => a.enabled).map((a) => a.id));
      const entry = await kv.get(cacheKeyFor(type, decodedId), { type: "json" });
      const now = Date.now();

      if (!entry || entry.expiresAt <= now || !Array.isArray(entry.links)) {
        return jsonResponse({ streams: [] });
      }

      const activeLinks = entry.links.filter(
        (l) => (l.expiresAt || entry.expiresAt) > now && (!l.addonId || enabledAddonIds.has(l.addonId))
      );
      activeLinks.sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99));

      const streams = activeLinks.map((l) => {
        const minsLeft = Math.max(1, Math.round(((l.expiresAt || entry.expiresAt) - now) / 60000));
        return {
          ...l.stream,
          name: `${l.stream.name || l.addonName} [${minsLeft}m]`,
          title: [l.stream.title, `Cached via SaveForLater? (${minsLeft}m left)`].filter(Boolean).join("\n")
        };
      });

      return jsonResponse({ streams });
    }

    if (path === "/api/state" && request.method === "GET") {
      const state = await getAppState(kv);
      const cached = await listCachedItems(kv);
      return jsonResponse({ ...state, cached });
    }

    if (path === "/api/addons" && request.method === "PUT") {
      const body = await request.json();
      const state = await getAppState(kv);
      state.addons = Array.isArray(body.addons) ? body.addons : state.addons;
      await saveAppState(kv, state);
      return jsonResponse({ ok: true, addons: state.addons });
    }

    if (path === "/api/addons/inspect" && request.method === "POST") {
      const body = await request.json();
      const manifestUrl = normalizeManifestUrl(body.manifestUrl);
      const res = await fetch(manifestUrl, { signal: AbortSignal.timeout(6500) });
      if (!res.ok) return jsonResponse({ error: `Manifest HTTP ${res.status}` }, 400);
      const manifest = await res.json();
      return jsonResponse({
        id: manifest.id || crypto.randomUUID(),
        name: manifest.name || "Unnamed Addon",
        logo: manifest.logo || "",
        version: manifest.version || "1.0.0",
        description: manifest.description || "",
        types: manifest.types || ["movie", "series"],
        resources: Array.isArray(manifest.resources)
          ? manifest.resources.map((r) => (typeof r === "string" ? r : r.name)).filter(Boolean)
          : ["stream"],
        manifestUrl,
        baseUrl: baseUrlFromManifest(manifestUrl)
      });
    }

    if (path === "/api/addons/discover-providers" && request.method === "POST") {
      const state = await getAppState(kv);
      const enabledAddons = state.addons.filter((a) => a.enabled);
      const probes = [
        { type: "movie", id: "tt0137523" },
        { type: "series", id: "tt0460649:1:7" }
      ];

      const updatedAddons = state.addons.map((addon) => ({
        ...addon,
        providers: Array.isArray(addon.providers) ? [...addon.providers] : []
      }));

      for (const addon of updatedAddons) {
        if (!addon.enabled) continue;
        const foundSet = new Set(addon.providers);
        const base = baseUrlFromManifest(addon.manifestUrl);
        for (const p of probes) {
          try {
            const res = await fetch(`${base}/stream/${p.type}/${encodeURIComponent(p.id)}.json`, {
              signal: AbortSignal.timeout(5500)
            });
            if (!res.ok) continue;
            const data = await res.json();
            for (const s of data.streams || []) {
              if (!isDirectPlayableStream(s)) continue;
              const prov = extractProviderName(s, addon.name);
              if (prov) foundSet.add(prov);
            }
          } catch {}
        }
        addon.providers = [...foundSet];
      }

      state.addons = updatedAddons;
      await saveAppState(kv, state);
      return jsonResponse({ addons: state.addons });
    }

    if (path === "/api/settings" && request.method === "PUT") {
      const body = await request.json();
      const state = await getAppState(kv);
      state.settings = { ...state.settings, ...(body.settings || {}) };
      await saveAppState(kv, state);
      return jsonResponse({ ok: true, settings: state.settings });
    }

    if (path === "/api/tmdb/trending" && request.method === "GET") {
      const [mRes, tRes] = await Promise.all([
        fetch(`https://api.themoviedb.org/3/trending/movie/week?api_key=${encodeURIComponent(TMDB_API_KEY)}`),
        fetch(`https://api.themoviedb.org/3/trending/tv/week?api_key=${encodeURIComponent(TMDB_API_KEY)}`)
      ]);
      const [mData, tData] = await Promise.all([mRes.json(), tRes.json()]);

      const mapItem = (r, mediaType) => ({
        tmdbId: r.id,
        mediaType,
        title: r.title || r.name,
        year: (r.release_date || r.first_air_date || "").slice(0, 4),
        rating: r.vote_average ? Number(r.vote_average).toFixed(1) : null,
        posterPath: r.poster_path ? `https://image.tmdb.org/t/p/w342${r.poster_path}` : "",
        overview: r.overview || ""
      });

      return jsonResponse({
        movies: (mData.results || []).slice(0, 20).map((r) => mapItem(r, "movie")),
        shows: (tData.results || []).slice(0, 20).map((r) => mapItem(r, "series"))
      });
    }

    if (path === "/api/tmdb/search" && request.method === "GET") {
      const q = (url.searchParams.get("q") || "").trim();
      if (!q) return jsonResponse({ results: [] });

      const tmdbUrl = `https://api.themoviedb.org/3/search/multi?api_key=${encodeURIComponent(TMDB_API_KEY)}&query=${encodeURIComponent(q)}&include_adult=false`;
      const res = await fetch(tmdbUrl);
      const data = await res.json();
      const results = (data.results || [])
        .filter((r) => r.media_type === "movie" || r.media_type === "tv")
        .slice(0, 16)
        .map((r) => ({
          tmdbId: r.id,
          mediaType: r.media_type === "tv" ? "series" : "movie",
          title: r.title || r.name,
          year: (r.release_date || r.first_air_date || "").slice(0, 4),
          rating: r.vote_average ? Number(r.vote_average).toFixed(1) : null,
          posterPath: r.poster_path ? `https://image.tmdb.org/t/p/w342${r.poster_path}` : "",
          overview: r.overview || ""
        }));
      return jsonResponse({ results });
    }

    const tvDetailsMatch = path.match(/^\/api\/tmdb\/tv\/(\d+)$/);
    if (tvDetailsMatch && request.method === "GET") {
      const [, tmdbId] = tvDetailsMatch;
      const res = await fetch(`https://api.themoviedb.org/3/tv/${tmdbId}?api_key=${encodeURIComponent(TMDB_API_KEY)}`);
      const data = await res.json();
      const seasons = (data.seasons || [])
        .filter((s) => s.season_number > 0)
        .map((s) => ({
          seasonNumber: s.season_number,
          name: s.name || `Season ${s.season_number}`,
          posterPath: s.poster_path ? `https://image.tmdb.org/t/p/w300${s.poster_path}` : "",
          episodeCount: s.episode_count || 0
        }));
      return jsonResponse({
        seasons: seasons.length ? seasons : [{ seasonNumber: 1, name: "Season 1", posterPath: "", episodeCount: 10 }]
      });
    }

    if (path === "/api/tmdb/external" && request.method === "GET") {
      const type = url.searchParams.get("type");
      const tmdbId = url.searchParams.get("tmdbId");
      if (!tmdbId) return jsonResponse({ imdbId: null });

      const tmdbType = type === "series" ? "tv" : "movie";
      const res = await fetch(`https://api.themoviedb.org/3/${tmdbType}/${tmdbId}/external_ids?api_key=${encodeURIComponent(TMDB_API_KEY)}`);
      const data = await res.json();
      return jsonResponse({ imdbId: data.imdb_id || `tmdb:${tmdbId}` });
    }

    const seasonMatch = path.match(/^\/api\/tmdb\/tv\/(\d+)\/season\/(\d+)$/);
    if (seasonMatch && request.method === "GET") {
      const [, tmdbId, seasonNum] = seasonMatch;
      const res = await fetch(`https://api.themoviedb.org/3/tv/${tmdbId}/season/${seasonNum}?api_key=${encodeURIComponent(TMDB_API_KEY)}`);
      const data = await res.json();
      const episodes = (data.episodes || []).map((ep) => ({
        episodeNumber: ep.episode_number,
        name: ep.name || `Episode ${ep.episode_number}`,
        stillPath: ep.still_path ? `https://image.tmdb.org/t/p/w300${ep.still_path}` : "",
        airDate: ep.air_date || ""
      }));
      return jsonResponse({ episodes });
    }

    if (path === "/api/cache/fetch" && request.method === "POST") {
      const body = await request.json();
      const { type, streamId, label, tmdbId, season, episode, autoPick = true } = body;
      if (!type || !streamId) return jsonResponse({ error: "type and streamId required" }, 400);

      const state = await getAppState(kv);
      const enabledAddons = [...state.addons]
        .filter((a) => a.enabled === true)
        .sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99));

      const collected = [];
      const addonProvidersMap = new Map(
        state.addons.map((a) => [a.id, new Set(Array.isArray(a.providers) ? a.providers : [])])
      );

      for (const addon of enabledAddons) {
        const base = baseUrlFromManifest(addon.manifestUrl);
        const endpoint = `${base}/stream/${type}/${encodeURIComponent(streamId)}.json`;
        const timeout = Number(addon.timeoutMs) > 0 ? Number(addon.timeoutMs) : 7000;
        try {
          const res = await fetch(endpoint, { signal: AbortSignal.timeout(timeout) });
          if (!res.ok) continue;
          const payload = await res.json();
          const pSet = addonProvidersMap.get(addon.id) || new Set();
          for (const s of payload.streams || []) {
            collected.push({ addon, stream: s });
            if (isDirectPlayableStream(s)) {
              const pName = extractProviderName(s, addon.name);
              if (pName) pSet.add(pName);
            }
          }
          addonProvidersMap.set(addon.id, pSet);
        } catch {}
      }

      let providersChanged = false;
      state.addons = state.addons.map((a) => {
        const nextList = [...(addonProvidersMap.get(a.id) || [])];
        if (JSON.stringify(nextList) !== JSON.stringify(a.providers || [])) {
          providersChanged = true;
          return { ...a, providers: nextList };
        }
        return a;
      });
      if (providersChanged) {
        await saveAppState(kv, state);
      }

      let allCandidates = [];
      let allPicked = [];

      for (const addon of enabledAddons) {
        const forAddon = collected.filter((c) => c.addon.id === addon.id);
        const { candidates, picked } = filterAndSelectStreams(forAddon, state.settings, addon, type, autoPick);
        allCandidates.push(...candidates);
        allPicked.push(...picked);
      }

      if (state.settings.checkLiveness) {
        const checked = [];
        for (const item of allCandidates) {
          const alive = await checkUrlAlive(item.stream.url, 2400);
          if (alive) {
            item.alive = true;
            checked.push(item);
          }
        }
        allCandidates = checked;
        const aliveIds = new Set(checked.map((c) => c.id));
        allPicked = allPicked.filter((p) => aliveIds.has(p.id));
      }

      const ttlMinutes = Number(body.ttlMinutes) || Number(state.settings.defaultTtlMinutes) || 60;
      const now = Date.now();
      const expiresAt = now + ttlMinutes * 60000;

      if (autoPick) {
        if (allPicked.length === 0) {
          return jsonResponse({ saved: false, count: 0, candidates: allCandidates });
        }
        const linksToStore = allPicked.map((p) => ({
          ...p,
          cachedAt: now,
          expiresAt
        }));
        const record = {
          key: cacheKeyFor(type, streamId),
          type,
          streamId,
          label: label || streamId,
          tmdbId: tmdbId || null,
          season: season ?? null,
          episode: episode ?? null,
          cachedAt: now,
          updatedAt: now,
          expiresAt,
          links: linksToStore
        };
        await kv.put(record.key, JSON.stringify(record));
        return jsonResponse({ saved: true, count: linksToStore.length, record, candidates: allCandidates });
      }

      return jsonResponse({ saved: false, candidates: allCandidates, expiresAt });
    }

    if (path === "/api/cache/save" && request.method === "POST") {
      const body = await request.json();
      const { type, streamId, label, tmdbId, season, episode, selectedLinks = [], ttlMinutes } = body;
      if (!Array.isArray(selectedLinks) || selectedLinks.length === 0) {
        return jsonResponse({ error: "Select at least one link to cache." }, 400);
      }
      const state = await getAppState(kv);
      const mins = Number(ttlMinutes) || Number(state.settings.defaultTtlMinutes) || 60;
      const now = Date.now();
      const expiresAt = now + mins * 60000;

      const record = {
        key: cacheKeyFor(type, streamId),
        type,
        streamId,
        label: label || streamId,
        tmdbId: tmdbId || null,
        season: season ?? null,
        episode: episode ?? null,
        cachedAt: now,
        updatedAt: now,
        expiresAt,
        links: selectedLinks.map((l) => ({ ...l, cachedAt: now, expiresAt }))
      };

      await kv.put(record.key, JSON.stringify(record));
      return jsonResponse({ ok: true, record });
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
        expiresAt: Math.max(now, l.expiresAt || entry.expiresAt) + deltaMs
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
  }
};
