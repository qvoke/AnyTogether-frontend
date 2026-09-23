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
const sourcePageUrl = process.env.ANYTOGETHER_TEST_SOURCE_URL || config.sourcePageUrl;
const directMediaUrl = process.env.ANYTOGETHER_TEST_MEDIA_URL || config.mediaUrl || null;
const extensionPath = path.join(projectRoot, "extension");
const artifactsDirectory = path.join(projectRoot, ".notes", "build-codex");
const timeoutMs = Number(process.env.ANYTOGETHER_TEST_TIMEOUT_MS || 30_000);

async function createRoom() {
  const response = await fetch(`${backendUrl}/api/rooms`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "Quality switch position test" })
  });
  assert.equal(response.ok, true, `Room creation failed with HTTP ${response.status}`);
  const data = await response.json();
  return data.room?.code;
}

async function waitForSource(page) {
  await page.waitForFunction(
    () => Boolean(document.querySelector("[data-current-room-shell] #player")?.currentSrc),
    null,
    { timeout: timeoutMs }
  );
}

async function readPlayback(page) {
  return page.evaluate(() => {
    const video = document.querySelector("[data-current-room-shell] #player");
    return {
      currentTime: video?.currentTime ?? null,
      duration: video?.duration ?? null,
      paused: video?.paused ?? null,
      source: video?.currentSrc || video?.src || null,
      quality: window.__settingsGetActiveQualityLabel?.() || null
    };
  });
}

const roomCode = await createRoom();
assert.match(String(roomCode || ""), /^[A-Z0-9]{6}$/, "Backend returned an invalid room code");
const profileDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "anytogether-quality-"));
const context = await chromium.launchPersistentContext(profileDirectory, {
  headless: process.env.HEADED === "0",
  ignoreDefaultArgs: ["--disable-extensions"],
  viewport: { width: 1440, height: 1000 },
  args: [`--disable-extensions-except=${extensionPath}`, `--load-extension=${extensionPath}`]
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
      window.postMessage({ type: "WT_RESOLVE_PAGE_URL", payload: { pageUrl, roomId } }, "*");
    }, { pageUrl: sourcePageUrl, roomId: roomCode });
  }

  await waitForSource(page);
  await page.waitForFunction(
    () => Boolean(window.__settingsGetAvailableQualities?.().length >= 2),
    null,
    { timeout: timeoutMs }
  );
  await page.locator("[data-current-room-shell] #player").click({ position: { x: 300, y: 200 } });
  await page.waitForFunction(
    () => {
      const video = document.querySelector("[data-current-room-shell] #player");
      return Boolean(video && !video.paused && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA);
    },
    null,
    { timeout: timeoutMs }
  );

  const duration = await page.locator("[data-current-room-shell] #player").evaluate((video) => video.duration);
  const targetTime = Math.max(8, Math.min(30, duration / 3));
  await page.evaluate((position) => window.anyTogetherSyncBridge.seek(position), targetTime);
  await page.waitForFunction(
    (position) => Math.abs(document.querySelector("[data-current-room-shell] #player")?.currentTime - position) < 1,
    targetTime,
    { timeout: 5_000 }
  );

  const beforeSwitch = await readPlayback(page);
  const qualities = await page.evaluate(() => window.__settingsGetAvailableQualities());
  const nextQuality = qualities.find((quality) => quality.label !== window.__settingsGetActiveQualityLabel());
  assert.ok(nextQuality, `Only one quality is available: ${JSON.stringify(qualities)}`);

  await page.locator(".settings-btn").click();
  await page.locator(".settings-nav-row").filter({ hasText: "Quality" }).click();
  await page.locator(".settings-sub-option").filter({ hasText: nextQuality.label }).click();

  await page.waitForFunction(
    (quality) => window.__settingsGetActiveQualityLabel?.() === quality,
    nextQuality.label,
    { timeout: timeoutMs }
  );
  await page.waitForFunction(
    (position) => {
      const currentTime = document.querySelector("[data-current-room-shell] #player")?.currentTime;
      return Number.isFinite(currentTime) && Math.abs(currentTime - position) < 3;
    },
    beforeSwitch.currentTime,
    { timeout: timeoutMs }
  );
  await page.waitForFunction(
    async (position) => {
      const video = document.querySelector("[data-current-room-shell] #player");
      const deadline = performance.now() + 1_500;
      while (performance.now() < deadline) {
        if (!video || !Number.isFinite(video.currentTime) || Math.abs(video.currentTime - position) >= 3) {
          return false;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return true;
    },
    beforeSwitch.currentTime,
    { timeout: timeoutMs }
  );
  await fs.mkdir(artifactsDirectory, { recursive: true });
  await page.screenshot({
    path: path.join(artifactsDirectory, "quality-switch-timeline.png"),
    fullPage: false
  });

  const afterSwitch = await readPlayback(page);
  console.log(JSON.stringify({ roomCode, beforeSwitch, afterSwitch, selectedQuality: nextQuality.label }, null, 2));
  assert.ok(Math.abs(afterSwitch.currentTime - beforeSwitch.currentTime) < 3,
    `Timeline was not restored after quality switch: ${JSON.stringify({ beforeSwitch, afterSwitch })}`);
} finally {
  await context.close();
  await fs.rm(profileDirectory, { recursive: true, force: true });
}
