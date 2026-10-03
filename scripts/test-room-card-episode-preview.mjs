import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const config = JSON.parse(await fs.readFile(path.join(projectRoot, "scripts", "playback-reload.config.json"), "utf8"));
const frontendUrl = process.env.ANYTOGETHER_FRONTEND_URL || config.frontendUrl;
const backendUrl = process.env.ANYTOGETHER_BACKEND_URL || config.backendUrl;
const artifactsDirectory = path.join(projectRoot, ".notes", "build-codex");
const timeoutMs = Number(process.env.ANYTOGETHER_TEST_TIMEOUT_MS || 45_000);
const observationMs = Number(process.env.ANYTOGETHER_TEST_OBSERVATION_MS || 8_000);

async function createTestAccount() {
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const response = await fetch(`${backendUrl}/api/auth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      displayName: `Episode preview test ${suffix}`,
      email: `episode-preview-${suffix}@example.test`,
      password: "EpisodePreviewTest123!"
    })
  });
  assert.equal(response.ok, true, `Test account creation failed with HTTP ${response.status}`);
  const data = await response.json();
  assert.ok(data.token, "Test account token is missing");
  return data.token;
}

async function createRoom(token) {
  const response = await fetch(`${backendUrl}/api/rooms`, {
    method: "POST",
    headers: { "content-type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ title: "Episode preview card test" })
  });
  assert.equal(response.ok, true, `Room creation failed with HTTP ${response.status}`);
  const data = await response.json();
  assert.match(String(data.room?.code || ""), /^[A-Z0-9]{6}$/, "Backend returned an invalid room code");
  return data.room.code;
}

async function readRoomSummary(roomCode) {
  const response = await fetch(`${backendUrl}/api/rooms`);
  assert.equal(response.ok, true, `Public room list failed with HTTP ${response.status}`);
  const data = await response.json();
  return data.rooms?.find((room) => room.code === roomCode) || null;
}

async function waitForRoomSummary(roomCode, predicate) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const room = await readRoomSummary(roomCode);
    if (room && predicate(room)) return room;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return readRoomSummary(roomCode);
}

async function collectCardSamples(page, roomCode, durationMs) {
  return page.evaluate(async ({ code, duration }) => {
    const samples = [];
    const startedAt = performance.now();
    while (performance.now() - startedAt < duration) {
      const card = [...document.querySelectorAll(".room-card[data-room-code]")]
        .find((candidate) => candidate.dataset.roomCode === code);
      const banner = card?.querySelector(".room-card-banner");
      samples.push({
        atMs: Math.round(performance.now() - startedAt),
        background: banner?.style.backgroundImage || "",
        hasImage: banner?.classList.contains("has-media-image") || false,
        title: card?.querySelector(".room-card-media-title")?.textContent || "",
        selection: card?.querySelector(".room-card-media-selection")?.textContent || ""
      });
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return samples;
  }, { code: roomCode, duration: durationMs });
}

function summarizeSamples(samples, expectedThumbnail) {
  const normalizedThumbnail = String(expectedThumbnail || "").replaceAll('"', "%22");
  const matching = samples.filter((sample) => sample.background.includes(normalizedThumbnail));
  const empty = samples.filter((sample) => !sample.background || !sample.hasImage);
  const distinctBackgrounds = [...new Set(samples.map((sample) => sample.background))];
  return {
    sampleCount: samples.length,
    matchingThumbnailSamples: matching.length,
    emptySamples: empty.length,
    distinctBackgrounds,
    firstSample: samples[0] || null,
    lastSample: samples.at(-1) || null
  };
}

const token = await createTestAccount();
const roomCode = await createRoom(token);
const profileDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "anytogether-room-card-preview-"));
const context = await chromium.launchPersistentContext(profileDirectory, {
  headless: process.env.HEADED === "0",
  ignoreDefaultArgs: ["--disable-extensions"],
  viewport: { width: 1440, height: 1000 },
  args: []
});

try {
  const page = await context.newPage();
  page.on("console", (message) => console.log(`[browser:${message.type()}] ${message.text()}`));
  page.on("pageerror", (error) => console.error(`[browser:error] ${error.message}`));

  await context.addInitScript((authToken) => localStorage.setItem("watchTogether.authToken", authToken), token);
  await page.goto(`${frontendUrl}/?room=${roomCode}&api=${encodeURIComponent(`${backendUrl}/`)}`, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => Boolean(window.anyTogetherSyncBridge), null, { timeout: timeoutMs });
  await new Promise((resolve) => setTimeout(resolve, 1_500));

  const firstEpisode = {
    seasonId: 1,
    episodeId: 101,
    episodeNumber: 1,
    title: "Episode 1",
    thumbnail: "https://cdn.example.test/episode-1.jpg"
  };
  const secondEpisode = {
    seasonId: 1,
    episodeId: 102,
    episodeNumber: 2,
    title: "Episode 2",
    thumbnail: "https://cdn.example.test/episode-2.jpg"
  };
  const sendMediaFixture = async (episode, mediaNumber) => page.evaluate(({ roomId, selectedEpisode, mediaNumber }) => {
    window.postMessage({
      type: "WT_MEDIA_FOUND",
      payload: {
        roomId,
        mediaUrl: `https://cdn.example.test/media-${mediaNumber}.mp4`,
        pageUrl: `https://example.test/series/episode-${selectedEpisode.episodeNumber}`,
        sourcePageUrl: "https://example.test/series/test-title",
        title: "Episode preview fixture",
        episodeThumbnail: selectedEpisode.thumbnail,
        episodeSeasonNumber: selectedEpisode.seasonId,
        episodeNumber: selectedEpisode.episodeNumber,
        seriesContext: {
          title: "Episode preview fixture",
          currentSeasonId: selectedEpisode.seasonId,
          currentEpisodeId: selectedEpisode.episodeId,
          seasons: [{ seasonId: 1, title: "Season 1", episodes: [selectedEpisode] }],
          episodes: [selectedEpisode],
          resolver: { itemId: "fixture-series" }
        }
      }
    }, "*");
  }, { roomId: roomCode, selectedEpisode: episode, mediaNumber });

  await sendMediaFixture(firstEpisode, 1);

  await waitForRoomSummary(roomCode, (room) => Boolean(room.currentMediaEpisodeThumbnail));

  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => Boolean(window.anyTogetherSyncBridge), null, { timeout: timeoutMs });
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  await page.evaluate(() => {
    window.postMessage({
      type: "WT_MEDIA_FOUND",
      payload: {
        mediaUrl: "https://cdn.example.test/media-2.mp4",
        pageUrl: "https://example.test/series/episode-2",
        sourcePageUrl: "https://example.test/series/test-title",
        title: "Episode preview fixture",
        episodeThumbnail: "https://cdn.example.test/episode-2.jpg",
        episodeSeasonNumber: 1,
        episodeNumber: 2,
        seriesContext: {
          title: "Episode preview fixture",
          currentSeasonId: 1,
          currentEpisodeId: 102,
          seasons: [{ seasonId: 1, title: "Season 1", episodes: [{ seasonId: 1, episodeId: 102, episodeNumber: 2, title: "Episode 2", thumbnail: "https://cdn.example.test/episode-2.jpg" }] }],
          episodes: [{ seasonId: 1, episodeId: 102, episodeNumber: 2, title: "Episode 2", thumbnail: "https://cdn.example.test/episode-2.jpg" }],
          resolver: { itemId: "fixture-series" }
        }
      }
    }, "*");
  });

  await page.goto(`${frontendUrl}/?page=rooms&api=${encodeURIComponent(`${backendUrl}/`)}`, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(
    (code) => Boolean([...document.querySelectorAll(".room-card[data-room-code]")].find((card) => card.dataset.roomCode === code)),
    roomCode,
    { timeout: timeoutMs }
  );

  const samplesPromise = collectCardSamples(page, roomCode, observationMs);
  const switchedRoom = await waitForRoomSummary(roomCode, (room) =>
    Boolean(room.currentMediaEpisodeThumbnail) && Number(room.currentMediaEpisodeNumber) === secondEpisode.episodeNumber
  );
  assert.ok(switchedRoom?.currentMediaEpisodeThumbnail, "Episode thumbnail was not persisted after switching");
  const samples = await samplesPromise;
  const summary = summarizeSamples(samples, switchedRoom.currentMediaEpisodeThumbnail);
  await fs.mkdir(artifactsDirectory, { recursive: true });
  await page.screenshot({ path: path.join(artifactsDirectory, "room-card-episode-preview-timeline.png"), fullPage: false });
  await fs.writeFile(path.join(artifactsDirectory, "room-card-episode-preview-timeline.json"), JSON.stringify({ roomCode, summary, samples }, null, 2));
  console.log(JSON.stringify({ roomCode, summary }, null, 2));

  const stableTail = samples.slice(Math.floor(samples.length / 2));
  assert.ok(stableTail.length > 0 && stableTail.every((sample) =>
    sample.background.includes(String(switchedRoom.currentMediaEpisodeThumbnail).replaceAll('"', "%22"))
  ), `Room card did not keep the switched episode thumbnail: ${JSON.stringify(summary)}`);
  assert.equal(summary.emptySamples, 0, `Room card lost its image during observation: ${JSON.stringify(summary)}`);
} finally {
  await context.close();
  await fs.rm(profileDirectory, { recursive: true, force: true });
}
