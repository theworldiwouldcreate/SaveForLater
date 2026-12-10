import CryptoJS from "crypto-js";

const TMDB_API_KEY = "439c478a771f35c05022f9feabcca01c";
const TMDB_BASE_URL = "https://api.themoviedb.org/3";
const DEFAULT_API_BASE = "https://id-mapping-api-showbox-proxy.hf.space/api/media";

const WORKING_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
  Accept: "application/json, text/plain, */*",
  "Accept-Language": "en-US,en;q=0.9",
};

export function resolveUiToken(rawInput = "") {
  const rawToken = String(rawInput || "").trim().replace(/^ui=/i, "");
  if (!rawToken) return "";

  if (rawToken.startsWith("eyJ")) {
    try {
      const normalized = rawToken.replace(/-/g, "+").replace(/_/g, "/");
      const parsedWords = CryptoJS.enc.Base64.parse(normalized);
      const decodedStr = parsedWords.toString(CryptoJS.enc.Utf8);
      const parsed = JSON.parse(decodedStr);
      if (parsed && parsed.encrypt_data) {
        const key = CryptoJS.enc.Utf8.parse("123d6cedf626dy54233aa1w6");
        const iv = CryptoJS.enc.Utf8.parse("wEiphTn!");
        const decrypted = CryptoJS.TripleDES.decrypt(parsed.encrypt_data, key, {
          iv,
          mode: CryptoJS.mode.CBC,
          padding: CryptoJS.pad.Pkcs7,
        });
        const decryptedText = decrypted.toString(CryptoJS.enc.Utf8);
        const decryptedJson = JSON.parse(decryptedText);
        if (decryptedJson && decryptedJson.uid) {
          return String(decryptedJson.uid);
        }
      }
    } catch {
      // Fall back to raw token
    }
  }

  return rawToken;
}

function mapTmdbItem(item, endpoint) {
  const title =
    endpoint === "tv"
      ? item.name || item.original_name
      : item.title || item.original_title;
  const dateStr = endpoint === "tv" ? item.first_air_date : item.release_date;
  const releaseYear = dateStr ? String(dateStr).slice(0, 4) : "";
  return {
    tmdbId: String(item.id),
    mediaType: endpoint === "tv" ? "series" : "movie",
    title: title || "Untitled",
    year: releaseYear,
    poster: item.poster_path
      ? `https://image.tmdb.org/t/p/w342${item.poster_path}`
      : "",
    backdrop: item.backdrop_path
      ? `https://image.tmdb.org/t/p/w780${item.backdrop_path}`
      : "",
    overview: item.overview || "",
    rating: item.vote_average ? Number(item.vote_average).toFixed(1) : "",
  };
}

export async function getTrendingTmdb(mediaType = "movie", limit = 20) {
  const endpoint = mediaType === "series" || mediaType === "tv" ? "tv" : "movie";
  const maxItems = Math.max(10, Math.min(Number(limit) || 20, 40));

  try {
    const [res1, res2] = await Promise.all([
      fetch(`${TMDB_BASE_URL}/trending/${endpoint}/day?api_key=${TMDB_API_KEY}&page=1`),
      fetch(`${TMDB_BASE_URL}/trending/${endpoint}/day?api_key=${TMDB_API_KEY}&page=2`),
    ]);

    const data1 = res1.ok ? await res1.json().catch(() => ({})) : {};
    const data2 = res2.ok ? await res2.json().catch(() => ({})) : {};
    const combined = [
      ...(Array.isArray(data1?.results) ? data1.results : []),
      ...(Array.isArray(data2?.results) ? data2.results : []),
    ];

    const seen = new Set();
    const out = [];
    for (const raw of combined) {
      if (!raw?.id || seen.has(raw.id)) continue;
      seen.add(raw.id);
      out.push(mapTmdbItem(raw, endpoint));
      if (out.length >= maxItems) break;
    }
    return out;
  } catch {
    return [];
  }
}

export async function getTmdbTvSeasons(tmdbId) {
  const cleanId = String(tmdbId || "").replace(/^tmdb:/i, "").trim();
  if (!cleanId) return null;

  try {
    const res = await fetch(
      `${TMDB_BASE_URL}/tv/${encodeURIComponent(cleanId)}?api_key=${TMDB_API_KEY}`
    );
    if (!res.ok) return null;
    const data = await res.json();
    const rawSeasons = Array.isArray(data?.seasons) ? data.seasons : [];
    const regularSeasons = rawSeasons.filter((s) => Number(s.season_number) > 0);
    const chosen = regularSeasons.length > 0 ? regularSeasons : rawSeasons;

    return {
      tmdbId: String(data.id || cleanId),
      title: data.name || data.original_name || "Series",
      year: data.first_air_date ? String(data.first_air_date).slice(0, 4) : "",
      seasons: chosen.map((s) => ({
        seasonNumber: Number(s.season_number),
        name: s.name || `Season ${s.season_number}`,
        poster: s.poster_path ? `https://image.tmdb.org/t/p/w300${s.poster_path}` : "",
        episodeCount: Number(s.episode_count) || 0,
      })),
    };
  } catch {
    return null;
  }
}

export async function getTmdbSeasonEpisodes(tmdbId, seasonNumber = 1) {
  const cleanId = String(tmdbId || "").replace(/^tmdb:/i, "").trim();
  const sNum = Number(seasonNumber) || 1;
  if (!cleanId) return [];

  try {
    const res = await fetch(
      `${TMDB_BASE_URL}/tv/${encodeURIComponent(cleanId)}/season/${sNum}?api_key=${TMDB_API_KEY}`
    );
    if (!res.ok) return [];
    const data = await res.json();
    const episodes = Array.isArray(data?.episodes) ? data.episodes : [];

    return episodes.map((ep) => ({
      seasonNumber: Number(ep.season_number ?? sNum),
      episodeNumber: Number(ep.episode_number),
      name: ep.name || `Episode ${ep.episode_number}`,
      airDate: ep.air_date || "",
      still: ep.still_path ? `https://image.tmdb.org/t/p/w300${ep.still_path}` : "",
    }));
  } catch {
    return [];
  }
}

export async function searchTmdbMulti(query) {
  const cleanQuery = String(query || "").trim();
  if (!cleanQuery) return [];

  try {
    const params = new URLSearchParams({
      api_key: TMDB_API_KEY,
      query: cleanQuery,
      include_adult: "false",
    });
    const resp = await fetch(`${TMDB_BASE_URL}/search/multi?${params.toString()}`);
    if (!resp.ok) return [];
    const data = await resp.json();
    const results = Array.isArray(data?.results) ? data.results : [];
    return results
      .filter((r) => r.media_type === "movie" || r.media_type === "tv")
      .slice(0, 14)
      .map((item) => mapTmdbItem(item, item.media_type));
  } catch {
    return [];
  }
}

function getQualityFromName(qualityStr) {
  if (!qualityStr) return "Unknown";
  const quality = String(qualityStr).toUpperCase();
  if (quality === "ORG" || quality === "ORIGINAL") return "Original";
  if (quality === "4K" || quality === "2160P") return "4K";
  if (quality === "1440P" || quality === "2K") return "1440p";
  if (quality === "1080P" || quality === "FHD") return "1080p";
  if (quality === "720P" || quality === "HD") return "720p";
  if (quality === "480P" || quality === "SD") return "480p";
  if (quality === "360P") return "360p";
  if (quality === "240P") return "240p";

  const match = String(qualityStr).match(/(\d{3,4})[pP]?/);
  if (match) {
    const resolution = parseInt(match[1], 10);
    if (resolution >= 2160) return "4K";
    if (resolution >= 1440) return "1440p";
    if (resolution >= 1080) return "1080p";
    if (resolution >= 720) return "720p";
    if (resolution >= 480) return "480p";
    if (resolution >= 360) return "360p";
    return "240p";
  }
  return "Unknown";
}

function formatFileSize(sizeStr) {
  if (!sizeStr) return "Unknown";
  if (
    typeof sizeStr === "string" &&
    (sizeStr.includes("GB") || sizeStr.includes("MB") || sizeStr.includes("KB"))
  ) {
    return sizeStr;
  }
  if (typeof sizeStr === "number") {
    const gb = sizeStr / (1024 * 1024 * 1024);
    if (gb >= 1) return `${gb.toFixed(2)} GB`;
    const mb = sizeStr / (1024 * 1024);
    return `${mb.toFixed(2)} MB`;
  }
  return String(sizeStr);
}

async function getTMDBDetails(tmdbId, mediaType) {
  const endpoint = mediaType === "tv" ? "tv" : "movie";
  const url = `${TMDB_BASE_URL}/${endpoint}/${tmdbId}?api_key=${TMDB_API_KEY}`;
  try {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    const title = mediaType === "tv" ? data.name : data.title;
    const releaseDate =
      mediaType === "tv" ? data.first_air_date : data.release_date;
    const year = releaseDate ? parseInt(releaseDate.split("-")[0], 10) : null;
    return { title, year };
  } catch {
    return { title: `TMDB ID ${tmdbId}`, year: null };
  }
}

function parseQualityBlocksFromHtml(html = "") {
  const results = [];
  const parts = String(html).split(
    /<div[^>]*class=["'][^"']*file_quality[^"']*["']/i
  );
  for (let i = 1; i < parts.length; i++) {
    const chunk = parts[i];
    const tagEnd = chunk.indexOf(">");
    if (tagEnd === -1) continue;
    const attrs = chunk.slice(0, tagEnd);
    const body = chunk.slice(tagEnd + 1);

    const urlMatch = attrs.match(/data-url=["']([^"']+)["']/i);
    const qualityMatch = attrs.match(/data-quality=["']([^"']+)["']/i);
    const sizeMatch = body.match(/class=["'][^"']*size[^"']*["'][^>]*>([^<]+)</i);

    const streamUrl = urlMatch ? urlMatch[1].trim() : "";
    const qualityLabel = qualityMatch ? qualityMatch[1].trim() : "";
    const sizeText = sizeMatch ? sizeMatch[1].trim() : "";

    if (streamUrl && streamUrl.startsWith("http")) {
      results.push({ streamUrl, qualityLabel, sizeText });
    }
  }
  return results;
}

async function extractFebBoxShare(
  showboxId,
  mediaType,
  seasonNum,
  episodeNum,
  uiToken
) {
  const streams = [];
  try {
    const boxType = mediaType === "tv" ? 2 : 1;
    const sharePageUrl = `https://www.febbox.com/mbp/to_share_page?box_type=${boxType}&mid=${showboxId}&json=1`;
    const shareRes = await fetch(sharePageUrl, {
      headers: WORKING_HEADERS,
    }).then((res) => res.json());
    if (!shareRes || shareRes.code !== 1 || !shareRes.data) return [];

    const shareLink = shareRes.data.share_link || shareRes.data.shareLink;
    if (!shareLink) return [];

    const shareKey = shareLink.split("/").pop();
    const listUrl = `https://www.febbox.com/file/file_share_list?share_key=${shareKey}`;
    const listRes = await fetch(listUrl, {
      headers: { ...WORKING_HEADERS, "Accept-Language": "en" },
    }).then((res) => res.json());

    if (!listRes || listRes.code !== 1 || !listRes.data?.file_list) return [];

    let fids = [];
    if (mediaType === "movie") {
      fids = listRes.data.file_list;
    } else {
      const seasonName = `season ${seasonNum}`;
      const seasonFolder = listRes.data.file_list.find(
        (f) => f.file_name && f.file_name.toLowerCase().trim() === seasonName
      );
      if (!seasonFolder) return [];

      const seasonListUrl = `https://www.febbox.com/file/file_share_list?share_key=${shareKey}&parent_id=${seasonFolder.fid}&page=1`;
      const seasonRes = await fetch(seasonListUrl, {
        headers: { ...WORKING_HEADERS, "Accept-Language": "en" },
      }).then((res) => res.json());

      if (!seasonRes || seasonRes.code !== 1 || !seasonRes.data?.file_list)
        return [];

      const seasonSlug = String(seasonNum).padStart(2, "0");
      const episodeSlug = String(episodeNum).padStart(2, "0");
      fids = seasonRes.data.file_list.filter(
        (f) =>
          f.file_name &&
          (f.file_name.toLowerCase().includes(`s${seasonSlug}e${episodeSlug}`) ||
            f.file_name.toLowerCase().includes(`s${seasonNum}e${episodeNum}`))
      );
    }

    const videoHeaders = {
      Referer: "https://www.febbox.com/",
      "User-Agent": WORKING_HEADERS["User-Agent"],
    };

    const formattedCookie = uiToken.startsWith("ui=") ? uiToken : `ui=${uiToken}`;

    for (const file of fids) {
      const qualityUrl = `https://www.febbox.com/console/video_quality_list?fid=${file.fid}&share_key=${shareKey}`;
      const qualityRes = await fetch(qualityUrl, {
        headers: {
          ...WORKING_HEADERS,
          Cookie: formattedCookie,
        },
      })
        .then((res) => res.json())
        .catch(() => null);

      if (!qualityRes || !qualityRes.html) continue;

      const parsedBlocks = parseQualityBlocksFromHtml(qualityRes.html);
      for (const block of parsedBlocks) {
        const normalizedQuality = getQualityFromName(block.qualityLabel);
        streams.push({
          name: `ShowBox FebBox [${normalizedQuality}]`,
          title: file.file_name,
          url: block.streamUrl,
          quality: normalizedQuality,
          size: block.sizeText || formatFileSize(file.file_size) || "Unknown",
          headers: videoHeaders,
          provider: "showbox",
        });
      }
    }
  } catch {
    // Ignore extraction error
  }
  return streams;
}

function processShowBoxResponse(
  data,
  mediaInfo,
  mediaType,
  seasonNum,
  episodeNum
) {
  const streams = [];
  try {
    if (!data || !data.success) return streams;
    if (!Array.isArray(data.versions) || data.versions.length === 0)
      return streams;

    let streamTitle = mediaInfo.title || "Unknown Title";
    if (mediaInfo.year) streamTitle += ` (${mediaInfo.year})`;
    if (mediaType === "tv" && seasonNum && episodeNum) {
      streamTitle = `${mediaInfo.title || "Unknown"} S${String(seasonNum).padStart(
        2,
        "0"
      )}E${String(episodeNum).padStart(2, "0")}`;
      if (mediaInfo.year) streamTitle += ` (${mediaInfo.year})`;
    }

    data.versions.forEach((version, versionIndex) => {
      const versionSize = version.size || "Unknown";
      if (Array.isArray(version.links)) {
        version.links.forEach((link) => {
          if (!link.url) return;
          const normalizedQuality = getQualityFromName(link.quality || "Unknown");
          const linkSize = link.size || versionSize;
          let streamName = "ShowBox";
          if (data.versions.length > 1) streamName += ` V${versionIndex + 1}`;
          streamName += ` ${normalizedQuality}`;
          streams.push({
            name: streamName,
            title: streamTitle,
            url: link.url,
            quality: normalizedQuality,
            size: formatFileSize(linkSize),
            provider: "showbox",
            speed: link.speed || null,
          });
        });
      }
    });
  } catch {
    // Ignore
  }
  return streams;
}

export async function getShowboxStreams(
  tmdbId,
  mediaType = "movie",
  seasonNum = null,
  episodeNum = null,
  rawUiCookie = "",
  ossGroup = null,
  knownMediaInfo = null
) {
  const uiToken = resolveUiToken(rawUiCookie);
  if (!uiToken || !tmdbId) return { streams: [], mediaInfo: knownMediaInfo };

  try {
    const mediaInfo =
      knownMediaInfo || (await getTMDBDetails(tmdbId, mediaType));
    let proxyUrl;
    if (mediaType === "tv" && seasonNum && episodeNum) {
      proxyUrl = ossGroup
        ? `${DEFAULT_API_BASE}/tv/${tmdbId}/oss=${ossGroup}/${seasonNum}/${episodeNum}?cookie=${encodeURIComponent(
            uiToken
          )}`
        : `${DEFAULT_API_BASE}/tv/${tmdbId}/${seasonNum}/${episodeNum}?cookie=${encodeURIComponent(
            uiToken
          )}`;
    } else {
      proxyUrl = `${DEFAULT_API_BASE}/movie/${tmdbId}?cookie=${encodeURIComponent(
        uiToken
      )}`;
    }

    let showboxId = null;
    let streams = [];

    try {
      const response = await fetch(proxyUrl, { headers: WORKING_HEADERS });
      if (response.ok) {
        const data = await response.json();
        streams = processShowBoxResponse(
          data,
          mediaInfo,
          mediaType,
          seasonNum,
          episodeNum
        );
        showboxId =
          data.id || data.mid || data.data?.id || data.data?.mid || null;
      }
    } catch {
      // Ignore proxy lookup error
    }

    if (showboxId) {
      const directStreams = await extractFebBoxShare(
        showboxId,
        mediaType,
        seasonNum,
        episodeNum,
        uiToken
      );
      if (directStreams.length > 0) {
        streams = streams.concat(directStreams);
      }
    }

    if (streams.length === 0) return { streams: [], mediaInfo };

    const qualityOrder = {
      Original: 6,
      "4K": 5,
      "1440p": 4,
      "1080p": 3,
      "720p": 2,
      "480p": 1,
      "360p": 0,
      "240p": -1,
      Unknown: -2,
    };
    streams.sort(
      (a, b) => (qualityOrder[b.quality] || -2) - (qualityOrder[a.quality] || -2)
    );

    return { streams, mediaInfo };
  } catch {
    return { streams: [], mediaInfo: knownMediaInfo };
  }
}

export function parseSizeGB(stream) {
  const hay = [
    stream?.size,
    stream?.title,
    stream?.name,
    stream?.behaviorHints?.bingeGroup,
  ]
    .filter(Boolean)
    .join(" ");

  const gbMatch = hay.match(/(\d+(?:\.\d+)?)\s*GB/i);
  if (gbMatch) return parseFloat(gbMatch[1]);

  const mbMatch = hay.match(/(\d+(?:\.\d+)?)\s*MB/i);
  if (mbMatch) return parseFloat(mbMatch[1]) / 1024;

  const kbMatch = hay.match(/(\d+(?:\.\d+)?)\s*KB/i);
  if (kbMatch) return parseFloat(kbMatch[1]) / (1024 * 1024);

  return null;
}

function matchResolutionTag(text) {
  const upper = String(text || "").toUpperCase();
  if (!upper) return null;
  if (/(?<![A-Z0-9])(ORG|ORIGINAL)(?![A-Z0-9])/.test(upper)) return "ORG";
  if (/(?<![A-Z0-9])(4K|2160P?|UHD)(?![A-Z0-9])/.test(upper)) return "4K";
  if (/(?<![A-Z0-9])(1440P?|2K|QHD)(?![A-Z0-9])/.test(upper)) return "1440P";
  if (/(?<![0-9])1080P?(?![0-9])|(?<![A-Z0-9])FHD(?![A-Z0-9])/.test(upper)) {
    return "1080P";
  }
  if (/(?<![0-9])720P?(?![0-9])|(?<![A-Z0-9])HD(?![A-Z0-9])/.test(upper)) {
    return "720P";
  }
  if (/(?<![0-9])480P?(?![0-9])|(?<![A-Z0-9])SD(?![A-Z0-9])/.test(upper)) {
    return "480P";
  }
  if (/(?<![0-9])360P?(?![0-9])/.test(upper)) return "360P";
  return null;
}

export function getQualityLabel(stream) {
  const primary = matchResolutionTag(`${stream?.quality || ""} ${stream?.name || ""}`);
  if (primary) return primary;

  const secondary = matchResolutionTag(`${stream?.title || ""} ${stream?.url || ""}`);
  return secondary || "OTHER";
}

function isHlsStream(stream) {
  const hay = [stream?.url, stream?.title, stream?.name]
    .filter(Boolean)
    .join(" ")
    .toUpperCase();
  return hay.includes(".M3U8") || hay.includes("HLS");
}

function isCamOrJunk(stream) {
  const hay = [stream?.title, stream?.name].filter(Boolean).join(" ").toUpperCase();
  return /\b(CAM|HDCAM|TS|TELESYNC|TC|SCR|SCREENER|SAMPLE)\b/.test(hay);
}

/**
 * Timer-aware stream selection:
 * - Short TTL (<= 120 mins / 2h): allows compact ORG (<= 0.5 GB for series, <= 1.0 GB for movie)
 *   alongside 720p/1080p HLS to burn daily quota when desired.
 * - Longer TTL (> 120 mins): drops ORG links (since ORG expires quickly) and keeps 720p/1080p HLS,
 *   with low-res fallback for episodes if 720p/1080p is unavailable.
 */
export function selectStreamsForCache(allStreams, mediaType = "movie", opts = {}) {
  if (!Array.isArray(allStreams) || allStreams.length === 0) return [];

  const ttlMinutes = Number(opts.ttlMinutes) || 60;
  const isShortWindow = ttlMinutes <= 120;
  const allowCompactOrg = opts.allowCompactOrg !== undefined ? Boolean(opts.allowCompactOrg) : isShortWindow;
  const prefer1080pSeries = Boolean(opts.prefer1080pSeries);
  const maxCapGB = Number(opts.maxCacheGB) > 0 ? Number(opts.maxCacheGB) : 8;

  const valid = allStreams.filter((s) => s && s.url && !isCamOrJunk(s));
  if (valid.length === 0) return [];

  const bySizeAsc = (a, b) => (parseSizeGB(a) ?? 999) - (parseSizeGB(b) ?? 999);
  const picks = [];
  const addUnique = (s) => {
    if (s && !picks.some((x) => x.url === s.url)) picks.push(s);
  };

  if (mediaType === "series") {
    const compactOrgMaxGB = 0.5;
    if (isShortWindow && allowCompactOrg) {
      const compactOrg = valid
        .filter((s) => {
          if (getQualityLabel(s) !== "ORG") return false;
          const gb = parseSizeGB(s);
          return gb !== null && gb > 0 && gb <= compactOrgMaxGB;
        })
        .sort(bySizeAsc)[0];
      addUnique(compactOrg);
    }

    const hls720 = valid.find((s) => getQualityLabel(s) === "720P" && isHlsStream(s));
    const any720 = valid.filter((s) => getQualityLabel(s) === "720P").sort(bySizeAsc)[0];
    const hls1080 = valid.find((s) => getQualityLabel(s) === "1080P" && isHlsStream(s));
    const any1080 = valid.filter((s) => getQualityLabel(s) === "1080P").sort(bySizeAsc)[0];

    if (prefer1080pSeries) {
      addUnique(hls1080 || any1080);
      addUnique(hls720 || any720);
    } else {
      addUnique(hls720 || any720);
      addUnique(hls1080 || any1080);
    }

    if (picks.length === 0) {
      const lowRes = valid
        .filter((s) => {
          const gb = parseSizeGB(s);
          return gb === null || gb <= maxCapGB;
        })
        .sort(bySizeAsc)[0];
      addUnique(lowRes || valid[0]);
    }

    return picks.slice(0, 3);
  }

  // Movie selection
  const compactMovieOrgMaxGB = 1.0;
  if (isShortWindow && allowCompactOrg) {
    const compactOrg = valid
      .filter((s) => {
        if (getQualityLabel(s) !== "ORG") return false;
        const gb = parseSizeGB(s);
        return gb !== null && gb > 0 && gb <= compactMovieOrgMaxGB;
      })
      .sort(bySizeAsc)[0];
    addUnique(compactOrg);
  }

  const hls1080 = valid.find((s) => getQualityLabel(s) === "1080P" && isHlsStream(s));
  const clean1080 = valid
    .filter((s) => getQualityLabel(s) === "1080P" && (parseSizeGB(s) ?? 4) <= maxCapGB)
    .sort(bySizeAsc)[0];
  const hls720 = valid.find((s) => getQualityLabel(s) === "720P" && isHlsStream(s));
  const clean720 = valid
    .filter((s) => getQualityLabel(s) === "720P" && (parseSizeGB(s) ?? 3) <= maxCapGB)
    .sort(bySizeAsc)[0];

  addUnique(hls1080 || clean1080);
  addUnique(hls720 || clean720);

  if (picks.length === 0) {
    const fallback = valid
      .filter((s) => isHlsStream(s) || getQualityLabel(s) !== "ORG" || isShortWindow)
      .sort(bySizeAsc)[0];
    addUnique(fallback || valid[0]);
  }

  return picks.slice(0, 4);
}
