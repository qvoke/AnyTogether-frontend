export function normalizeTmdbLanguage(language) {
  const normalized = String(language || "en-US").toLowerCase().replace("_", "-");
  return normalized.length === 2
    ? normalized + "-" + (normalized === "ru" ? "ru" : "us")
    : normalized;
}

export function resolveLocalizedTitle({
  sourceTitle,
  tmdbTitle,
  tmdbTitleLanguage,
  requestedLanguage,
  trace = []
}) {
  const requested = normalizeTmdbLanguage(requestedLanguage);
  const source = String(sourceTitle || "").trim();
  const localized = String(tmdbTitle || "").trim();
  const responseLanguage = normalizeTmdbLanguage(tmdbTitleLanguage);

  trace.push({ stage: "source-title", value: source });
  trace.push({ stage: "requested-language", value: requested });
  trace.push({ stage: "tmdb-response", value: localized, language: responseLanguage });

  const useTmdbTitle = Boolean(localized) && responseLanguage === requested;
  const displayTitle = useTmdbTitle ? localized : source;
  trace.push({
    stage: "display-title",
    value: displayTitle,
    source: useTmdbTitle ? "tmdb" : "source"
  });

  return {
    displayTitle,
    language: requested,
    source: useTmdbTitle ? "tmdb" : "source",
    trace
  };
}

export function applyTmdbTitleToMedia(media, tmdbMatch, requestedLanguage, trace = []) {
  const sourceTitle = String(media?.seriesContext?.title || media?.title || "").trim();
  const result = resolveLocalizedTitle({
    sourceTitle,
    tmdbTitle: tmdbMatch?.title,
    tmdbTitleLanguage: requestedLanguage,
    requestedLanguage,
    trace
  });

  if (result.source === "tmdb" && media) {
    media.title = result.displayTitle;
    media.tmdbTitle = result.displayTitle;
    media.tmdbTitleLanguage = requestedLanguage;
  }

  return result;
}
