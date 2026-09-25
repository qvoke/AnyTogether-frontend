import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { chromium } from "playwright-core";
import { extractSeriesContextInPage } from "../extension/src/extraction-engine.js";
import { applyTmdbTitleToMedia } from "../public/tmdb-localization.js";

const REZKA_URL = "https://rezka.ag/series/thriller/646-vo-vse-tyazhkie-2008-latest.html";
const parserProfiles = JSON.parse(
  await readFile(new URL("../extension/src/parser-configs/index.json", import.meta.url), "utf8")
);
const rezkaProfile = parserProfiles.find((profile) => profile.domains.includes("rezka"));

test("Rezka parse and English TMDB display use the complete localization pipeline", async (testContext) => {
  assert.ok(rezkaProfile, "Rezka parser profile is required");

  const browser = await chromium.launch({
    headless: true,
    executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe"
  });

  try {
    const page = await browser.newPage();
    const response = await page.goto(REZKA_URL, {
      waitUntil: "domcontentloaded",
      timeout: 30_000
    });
    await page.waitForTimeout(1_000);

    assert.ok(response?.ok(), "Source page returned HTTP " + response?.status());
    const source = await page.evaluate(() => ({
      title: document.title,
      html: document.documentElement.outerHTML
    }));
    if (/anubis_challenge|captcha|not a bot|challenge/i.test(source.html)) {
      testContext.skip("Rezka returned an anti-bot page instead of the series document");
      return;
    }

    const parsed = await page.evaluate(({ pageUrl, profile, extractor }) => {
      const parse = eval("(" + extractor + ")");
      return parse(pageUrl, profile, document.documentElement.outerHTML);
    }, {
      pageUrl: REZKA_URL,
      profile: rezkaProfile,
      extractor: extractSeriesContextInPage.toString()
    });

    assert.ok(parsed?.title, "The parser must extract a series title");
    assert.ok(parsed.seasons?.length > 0, "The parser must extract seasons");
    assert.ok(parsed.episodes?.length > 0, "The parser must extract episodes");

    const loadedMedia = {
      title: parsed.title,
      seriesContext: parsed
    };
    const trace = [];
    const localized = applyTmdbTitleToMedia(
      loadedMedia,
      { title: "English localized title" },
      "en-US",
      trace
    );

    assert.equal(localized.displayTitle, "English localized title");
    assert.equal(loadedMedia.title, "English localized title");
    assert.equal(loadedMedia.tmdbTitleLanguage, "en-US");
    assert.equal(trace.at(-1).stage, "display-title");
  } finally {
    await browser.close();
  }
});
