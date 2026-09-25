import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  applyTmdbTitleToMedia,
  resolveLocalizedTitle
} from "../public/tmdb-localization.js";

test("English display uses the English TMDB title after a Russian source parse", () => {
  const trace = [];
  const result = resolveLocalizedTitle({
    sourceTitle: "Source title from localized host",
    tmdbTitle: "English localized title",
    tmdbTitleLanguage: "en-US",
    requestedLanguage: "en",
    trace
  });

  assert.equal(result.displayTitle, "English localized title");
  assert.equal(result.source, "tmdb");
  assert.deepEqual(trace.map((entry) => entry.stage), [
    "source-title",
    "requested-language",
    "tmdb-response",
    "display-title"
  ]);
  assert.equal(trace.at(-1).value, "English localized title");
});

test("Russian display uses the Russian TMDB title for a Russian interface", () => {
  const result = resolveLocalizedTitle({
    sourceTitle: "Source title from localized host",
    tmdbTitle: "Russian localized title",
    tmdbTitleLanguage: "ru-RU",
    requestedLanguage: "ru"
  });

  assert.equal(result.displayTitle, "Russian localized title");
  assert.equal(result.source, "tmdb");
});

test("A TMDB response in another language never replaces the source title", () => {
  const result = resolveLocalizedTitle({
    sourceTitle: "Source title from localized host",
    tmdbTitle: "Russian localized title",
    tmdbTitleLanguage: "ru-RU",
    requestedLanguage: "en-US"
  });

  assert.equal(result.displayTitle, "Source title from localized host");
  assert.equal(result.source, "source");
});

test("The localized TMDB result refreshes both visible media views", async () => {
  const source = await readFile(new URL("../public/interface-ui.js", import.meta.url), "utf8");
  const resultIndex = source.indexOf("const localizedTitle = applyTmdbTitleToMedia");
  const catchIndex = source.indexOf("  } catch {", resultIndex);
  const updateBlock = source.slice(resultIndex, catchIndex);

  assert.notEqual(resultIndex, -1);
  assert.match(updateBlock, /renderPlaylist\(\)/);
  assert.match(updateBlock, /renderSeriesPanel\(\)/);
});

test("A loaded parsed series stores the localized TMDB title for the widget", () => {
  const loadedSeries = {
    title: "Source title from localized host",
    seriesContext: {
      title: "Source title from localized host",
      seasons: [
        { seasonId: 1, title: "Season 1", episodes: [{ episodeId: 1 }] }
      ]
    }
  };

  const trace = [];
  const result = applyTmdbTitleToMedia(
    loadedSeries,
    { title: "English localized title" },
    "en-US",
    trace
  );

  assert.equal(result.displayTitle, "English localized title");
  assert.equal(loadedSeries.title, "English localized title");
  assert.equal(loadedSeries.tmdbTitle, "English localized title");
  assert.equal(loadedSeries.tmdbTitleLanguage, "en-US");
  assert.equal(trace.at(-1).stage, "display-title");
  assert.equal(trace.at(-1).value, "English localized title");
});
