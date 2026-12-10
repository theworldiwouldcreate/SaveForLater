export function extractTags(raw, fallbackTitle = "Stream", label = "") {
  const filename = raw?.title || fallbackTitle || "Stream";
  const quality = raw?.quality && raw.quality !== "Unknown" ? raw.quality : "HD";
  const size = raw?.size && raw.size !== "Unknown" ? raw.size : null;
  const upper = filename.toUpperCase();

  let rip = "";
  if (upper.includes("REMUX")) rip = "REMUX";
  else if (upper.includes("WEB-DL") || upper.includes("WEBDL")) rip = "WEB-DL";
  else if (upper.includes("WEBRIP")) rip = "WEBRip";
  else if (upper.includes("BLURAY") || upper.includes("BDRIP")) rip = "BluRay";
  else if (upper.includes("HDRIP")) rip = "HDRip";

  let codec = "";
  if (upper.includes("H265") || upper.includes("X265") || upper.includes("HEVC")) codec = "HEVC";
  else if (upper.includes("H264") || upper.includes("X264") || upper.includes("AVC")) codec = "H.264";
  else if (upper.includes("AV1")) codec = "AV1";

  const hdr = [];
  if (upper.includes(".DV.") || upper.includes("DOVI") || upper.includes("DOLBY.VISION")) hdr.push("DV");
  if (upper.includes("HDR10+")) hdr.push("HDR10+");
  else if (upper.includes("HDR10") || upper.includes(".HDR.")) hdr.push("HDR10");

  const audio = [];
  if (upper.includes("ATMOS")) audio.push("ATMOS");
  if (upper.includes("TRUEHD")) audio.push("TRUEHD");
  else if (upper.includes("DTS-HD") || upper.includes("DTSHD")) audio.push("DTS-HD");
  else if (upper.includes("DTS")) audio.push("DTS");
  else if (upper.includes("EAC3") || upper.includes("DDP")) audio.push("EAC3");
  else if (upper.includes("DD5.1") || upper.includes("AC3")) audio.push("DD5.1");
  else if (upper.includes("AAC")) audio.push("AAC");
  if (upper.includes("7.1")) audio.push("7.1");
  else if (upper.includes("5.1")) audio.push("5.1");

  const extMatch = filename.match(/\.(mkv|mp4|avi|m3u8)$/i);
  const ext = extMatch ? extMatch[1].toUpperCase() : "";

  const langs = [];
  if (upper.includes("HINDI")) langs.push("Hindi");
  if (upper.includes("TELUGU")) langs.push("Telugu");
  if (upper.includes("TAMIL")) langs.push("Tamil");
  if (upper.includes("ENGLISH") || upper.includes(".ENG.")) langs.push("English");
  if (upper.includes("DUAL")) langs.push("Dual Audio");
  if (upper.includes("MULTI")) langs.push("Multi Audio");

  const groupMatch = filename.match(/-([A-Za-z0-9]+)(?:\.[a-z0-9]{2,4})?$/);
  const group = groupMatch ? groupMatch[1].toUpperCase() : "";

  const sourceTag = label ? `ShowBox (${label})` : "ShowBox";

  return { filename, quality, size, rip, codec, hdr, audio, ext, langs, group, sourceTag };
}

export function formatStream(raw, fallbackTitle = "Stream", label = "", style = "pawplay") {
  const m = extractTags(raw, fallbackTitle, label);

  if (style === "nexus") {
    const specLine = [m.rip, m.codec, ...m.hdr].filter(Boolean).join(" • ");
    const audioLine = [...m.audio, ...m.langs].filter(Boolean).join(" ");
    const lines = [
      `🚀 INSTANT ✅ FEBBOX${m.group ? ` 🏷️ ${m.group}` : ""}`,
      specLine ? `🎬 🍿 ${specLine}` : `🎬 🍿 ${m.ext || "STREAM"}`,
      audioLine ? `🎛️ 🎶 ${audioLine}` : null,
      `📁 ${m.filename}`,
      `${m.size ? `💾 ${m.size} ` : ""}🔍 ${m.sourceTag}`,
    ].filter(Boolean);

    return {
      name: `🖥️ ${m.quality.toUpperCase()} ⚡ ${label ? label.toUpperCase() : "SHOWBOX"}`,
      title: lines.join("\n"),
    };
  }

  if (style === "rb3") {
    const videoLine = [...m.hdr, m.codec, m.ext].filter(Boolean).join(" • ");
    const audioLine = [...m.audio, ...m.langs].filter(Boolean).join(" ");
    const lines = [
      `📁 ${m.filename}`,
      videoLine ? `🎬 ${videoLine}` : null,
      audioLine ? `🔮 ${audioLine}` : null,
      `${m.size ? `💾 ${m.size}` : "💾 Direct"}${m.group ? ` 🏷️ ${m.group}` : ""}`,
      `🔍 ${m.sourceTag}`,
    ].filter(Boolean);

    return {
      name: `SB ⚡ ${m.quality}${m.rip ? ` ${m.rip}` : ""}`,
      title: lines.join("\n"),
    };
  }

  if (style === "cinema") {
    const visualLine = [m.quality, m.rip, m.codec, ...m.hdr].filter(Boolean).join(" · ");
    const soundLine = [...m.audio, ...m.langs].filter(Boolean).join(" · ");
    const footParts = [
      m.size ? `📦 ${m.size}` : null,
      m.ext ? `💿 ${m.ext}` : null,
      m.group ? `🏷️ ${m.group}` : null,
    ].filter(Boolean);

    const lines = [
      `🎞️ ${visualLine}`,
      soundLine ? `🔊 ${soundLine}` : null,
      footParts.length ? footParts.join("  ") : null,
      `📄 ${m.filename}`,
    ].filter(Boolean);

    return {
      name: `🎬 ${m.sourceTag}`,
      title: lines.join("\n"),
    };
  }

  const tags = [m.quality, m.rip, m.codec, m.ext].filter(Boolean);
  const lines = [
    `🍿 ${m.filename}`,
    `🎞️ ${tags.join(" • ")}`,
    `🚀 Source: ${m.sourceTag}`,
  ];
  if (m.size) lines.push(`💾 ${m.size}`);
  if (m.langs.length > 0) lines.push(`🎧 Audio: ${m.langs.join(", ")}`);

  return {
    name: `🎬 ShowBox • ${m.quality}`,
    title: lines.join("\n"),
  };
}
