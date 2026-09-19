import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const configPath = path.join(projectRoot, "scripts", "playback-reload.config.json");
const config = JSON.parse(await fs.readFile(configPath, "utf8"));
const frontendUrl = process.env.ANYTOGETHER_FRONTEND_URL || config.frontendUrl;
const backendUrl = process.env.ANYTOGETHER_BACKEND_URL || config.backendUrl;
const sourcePageUrl = process.env.ANYTOGETHER_TEST_SOURCE_URL || config.sourcePageUrl;
const directMediaUrl = process.env.ANYTOGETHER_TEST_MEDIA_URL || config.mediaUrl || null;
const extensionPath = path.join(projectRoot, "extension");
const timeoutMs = Number(process.env.ANYTOGETHER_TEST_TIMEOUT_MS || 30_000);
const observationMs = Number(process.env.ANYTOGETHER_TEST_OBSERVATION_MS || 8_000);

function assertFiniteNumber(value, message) {
  assert.equal(Number.isFinite(value), true, `${message}: ${value}`);
}

async function createRoom() {
  const response = await fetch(`${backendUrl}/api/rooms`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "Playback reload regression test" })
  });
  assert.equal(response.ok, true, `Room creation failed with HTTP ${response.status}`);
  const data = await response.json();
  const roomCode = data.room?.code;
  assert.match(String(roomCode || ""), /^[A-Z0-9]{6}$/, "Backend returned an invalid room code");
  return roomCode;
}

async function waitForSource(page) {
  await page.waitForFunction(
    () => {
      const video = document.querySelector("[data-current-room-shell] #player");
      return Boolean(video?.currentSrc || video?.src);
    },
    null,
    { timeout: timeoutMs }
  );
}

async function waitForPlaying(page) {
  try {
    await page.waitForFunction(
      () => {
        const video = document.querySelector("[data-current-room-shell] #player");
        return Boolean(video && !video.paused && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA);
      },
      null,
      { timeout: timeoutMs }
    );
  } catch (error) {
    const diagnostic = await page.evaluate(() => {
      const video = document.querySelector("[data-current-room-shell] #player");
      return {
        source: video?.currentSrc || video?.src || null,
        currentTime: video?.currentTime ?? null,
        paused: video?.paused ?? null,
        readyState: video?.readyState ?? null,
        networkState: video?.networkState ?? null,
        error: video?.error ? { code: video.error.code, message: video.error.message } : null,
        debug: document.querySelector("#playbackDebugLog")?.textContent?.slice(-2500) || null
      };
    });
    throw new Error(`Initial playback did not start: ${JSON.stringify(diagnostic)}`, { cause: error });
  }
}

async function collectSamples(page, durationMs) {
  return page.evaluate(async (sampleDurationMs) => {
    const video = document.querySelector("[data-current-room-shell] #player");
    if (!video) {
      throw new Error("The active room video element is missing.");
    }
    const samples = [];
    const startedAt = performance.now();
    while (performance.now() - startedAt < sampleDurationMs) {
      samples.push({
        atMs: Math.round(performance.now() - startedAt),
        currentTime: video.currentTime,
        paused: video.paused,
        readyState: video.readyState,
        seeking: video.seeking,
        waiting: video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA
      });
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return samples;
  }, durationMs);
}

function summarizeSamples(samples) {
  const first = samples[0];
  const last = samples.at(-1);
  const advanceSec = last.currentTime - first.currentTime;
  const elapsedSec = (last.atMs - first.atMs) / 1_000;
  const pausedSamples = samples.filter((sample) => sample.paused).length;
  const waitingSamples = samples.filter((sample) => sample.waiting).length;
  let flatSampleCount = 0;
  let longestFlatRun = 0;
  let currentFlatRun = 0;
  for (let index = 1; index < samples.length; index += 1) {
    if (samples[index].currentTime - samples[index - 1].currentTime < 0.05) {
      flatSampleCount += 1;
      currentFlatRun += 1;
      longestFlatRun = Math.max(longestFlatRun, currentFlatRun);
    } else {
      currentFlatRun = 0;
    }
  }
  const longestFlatSec = longestFlatRun * 0.25;
  const flatSampleRatio = flatSampleCount / Math.max(1, samples.length - 1);
  const oneFramePerSecond = advanceSec < Math.max(2, elapsedSec * 0.45) ||
    (longestFlatSec >= 0.75 && flatSampleRatio >= 0.2);
  return {
    sampleCount: samples.length,
    elapsedSec,
    startTimeSec: first.currentTime,
    endTimeSec: last.currentTime,
    advanceSec,
    pausedRatio: pausedSamples / samples.length,
    waitingRatio: waitingSamples / samples.length,
    longestFlatSec,
    flatSampleRatio,
    oneFramePerSecond
  };
}

const roomCode = await createRoom();
const profileDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "anytogether-reload-"));
const context = await chromium.launchPersistentContext(profileDirectory, {
  headless: process.env.HEADED === "0",
  ignoreDefaultArgs: ["--disable-extensions"],
  viewport: { width: 1440, height: 1000 },
  args: [
    `--disable-extensions-except=${extensionPath}`,
    `--load-extension=${extensionPath}`
  ]
});

try {
  const page = await context.newPage();
  page.on("console", (message) => console.log(`[browser:${message.type()}] ${message.text()}`));
  page.on("pageerror", (error) => console.error(`[browser:error] ${error.message}`));

  const roomUrl = `${frontendUrl}/?room=${roomCode}&api=${encodeURIComponent(`${backendUrl}/`)}`;
  await page.goto(roomUrl, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => Boolean(window.anyTogetherSyncBridge), null, { timeout: timeoutMs });

  if (directMediaUrl) {
    await page.evaluate((mediaUrl) => window.anyTogetherSyncBridge.loadMedia(mediaUrl), directMediaUrl);
  } else {
    await page.evaluate(({ pageUrl, roomId }) => {
      window.postMessage({
        type: "WT_RESOLVE_PAGE_URL",
        payload: { pageUrl, roomId }
      }, "*");
    }, { pageUrl: sourcePageUrl, roomId: roomCode });
  }

  await waitForSource(page);
  await page.locator("[data-current-room-shell] #player").click({ position: { x: 300, y: 200 } });
  await waitForPlaying(page);
  const beforeReload = summarizeSamples(await collectSamples(page, observationMs));

  const beforeReloadTimeOrigin = await page.evaluate(() => performance.timeOrigin);
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForFunction(
    (previousTimeOrigin) => performance.timeOrigin !== previousTimeOrigin,
    beforeReloadTimeOrigin,
    { timeout: timeoutMs }
  );
  await page.waitForFunction(() => Boolean(window.anyTogetherSyncBridge), null, { timeout: timeoutMs });
  await waitForSource(page);
  await page.waitForFunction(
    () => document.querySelector("[data-current-room-shell] #player")?.paused === true,
    null,
    { timeout: timeoutMs }
  );
  const afterReloadSamples = await collectSamples(page, Math.min(observationMs, 3_000));

  await page.waitForTimeout(1_000);
  const audioBeforeActivation = await page.evaluate(() => {
    const video = document.querySelector("[data-current-room-shell] #player");
    return {
      muted: video?.muted ?? null,
      volume: video?.volume ?? null,
      paused: video?.paused ?? null
    };
  });
  const autoplayAudioEvents = await page.evaluate(() => {
    const events = window.__getPlaybackEvents?.() || [];
    return events.filter((event) => ["play-rejected", "playing-muted"].includes(event[1]));
  });
  const autoplayAudioHealthy = audioBeforeActivation.muted === false &&
    audioBeforeActivation.volume > 0 && autoplayAudioEvents.length === 0;
  const volumeButton = page.locator(".volume-btn");
  await volumeButton.click({ force: true });
  await page.waitForFunction(
    (expectedMuted) => document.querySelector("[data-current-room-shell] #player")?.muted === expectedMuted,
    !audioBeforeActivation.muted,
    { timeout: 2_000 }
  );
  const volumeToggleWorked = await page.evaluate((initialMuted) => {
    const video = document.querySelector("[data-current-room-shell] #player");
    return video?.muted === !initialMuted;
  }, audioBeforeActivation.muted);
  if (audioBeforeActivation.muted === false) {
    await volumeButton.click({ force: true });
    await page.waitForFunction(
      () => document.querySelector("[data-current-room-shell] #player")?.muted === false,
      null,
      { timeout: 2_000 }
    );
  }
  const audioAfterActivation = await page.evaluate(() => {
    const video = document.querySelector("[data-current-room-shell] #player");
    return {
      muted: video?.muted ?? null,
      volume: video?.volume ?? null,
      paused: video?.paused ?? null
    };
  });

  await page.locator("[data-current-room-shell] #player").click({ position: { x: 300, y: 200 } });
  await waitForPlaying(page);

  const pauseBefore = await page.evaluate(() => {
    const video = document.querySelector("[data-current-room-shell] #player");
    return { currentTime: video?.currentTime ?? null, paused: video?.paused ?? null };
  });
  await page.locator("[data-current-room-shell] #player").click({ position: { x: 300, y: 200 } });
  await page.waitForFunction(
    () => document.querySelector("[data-current-room-shell] #player")?.paused === true,
    null,
    { timeout: 3_000 }
  );
  const pauseAfter = await page.evaluate(() => {
    const video = document.querySelector("[data-current-room-shell] #player");
    return { currentTime: video?.currentTime ?? null, paused: video?.paused ?? null };
  });
  const pauseWorked = pauseBefore.paused === false && pauseAfter.paused === true &&
    Math.abs(pauseAfter.currentTime - pauseBefore.currentTime) < 0.5;

  const afterReload = summarizeSamples(afterReloadSamples);
  assertFiniteNumber(afterReload.advanceSec, "Playback advance after reload is not finite");
  assert.ok(afterReload.pausedRatio > 0.8, `Playback was not paused after reload: ${JSON.stringify(afterReload)}`);
  assert.ok(afterReload.longestFlatSec >= 1.5, `Playback did not remain paused after reload: ${JSON.stringify(afterReload)}`);

  console.log(JSON.stringify({
    roomCode,
    source: directMediaUrl || sourcePageUrl,
    reload: {
      action: "browser reload (F5 equivalent)",
      confirmed: true,
      beforeTimeOrigin: beforeReloadTimeOrigin,
      afterTimeOrigin: await page.evaluate(() => performance.timeOrigin)
    },
    beforeReloadHealthy: !beforeReload.oneFramePerSecond,
    beforeReload,
    audioAfterReload: {
      beforeActivation: audioBeforeActivation,
      afterActivation: audioAfterActivation,
      volumeToggleWorked,
      autoplayAudioEvents,
      autoplayAudioHealthy
    },
    firstPause: {
      before: pauseBefore,
      after: pauseAfter,
      worked: pauseWorked
    },
    afterReload
  }, null, 2));

  assert.equal(audioAfterActivation.muted, false, "The volume button did not enable audio.");
  assert.equal(volumeToggleWorked, true, "The volume button did not toggle the media mute state.");
  assert.equal(audioBeforeActivation.paused, true, "Playback did not pause after reload.");
  assert.equal(autoplayAudioHealthy, true, `Autoplay audio was not active after reload: ${JSON.stringify({ audioBeforeActivation, autoplayAudioEvents })}`);
  assert.equal(pauseWorked, true, `The first pause did not stop playback: ${JSON.stringify({ pauseBefore, pauseAfter })}`);
} finally {
  await context.close();
  await fs.rm(profileDirectory, { recursive: true, force: true });
}
