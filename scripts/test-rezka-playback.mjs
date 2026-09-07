import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const frontendUrl = process.env.ANYTOGETHER_FRONTEND_URL || "http://localhost:5173";
const backendUrl = process.env.ANYTOGETHER_BACKEND_URL || "http://127.0.0.1:8787";
const sourcePageUrl = "https://rezka.ag/series/drama/68-gannibal-2013-latest.html";
const timeoutMs = 20_000;
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const extensionPath = path.join(projectRoot, "extension");
const chromePath = process.env.CHROME_PATH || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";

const response = await fetch(`${backendUrl}/api/rooms`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ title: "Rezka playback smoke test" })
});
assert.equal(response.ok, true, `Room creation failed with HTTP ${response.status}`);
const roomData = await response.json();
const roomCode = roomData.room?.code;
assert.match(String(roomCode || ""), /^[A-Z0-9]{6}$/, "Backend returned an invalid room code");

const profileDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "anytogether-rezka-"));
const context = await chromium.launchPersistentContext(profileDirectory, {
  executablePath: chromePath,
  headless: false,
  ignoreDefaultArgs: ["--disable-extensions"],
  viewport: { width: 1440, height: 1000 },
  args: [
    `--disable-extensions-except=${extensionPath}`,
    `--load-extension=${extensionPath}`,
    "--autoplay-policy=no-user-gesture-required"
  ]
});

try {
  const sourcePage = await context.newPage();
  sourcePage.on("console", (message) => console.log(`[source:${message.type()}] ${message.text()}`));
  sourcePage.on("pageerror", (error) => console.error(`[source:error] ${error.message}`));
  await sourcePage.goto(sourcePageUrl, { waitUntil: "domcontentloaded", timeout: timeoutMs });

  const page = await context.newPage();
  console.log("Loaded extension workers:", context.serviceWorkers().map((worker) => worker.url()));
  page.on("console", (message) => console.log(`[browser:${message.type()}] ${message.text()}`));
  page.on("pageerror", (error) => console.error(`[browser:error] ${error.message}`));
  const roomUrl = `${frontendUrl}/?room=${roomCode}&api=${encodeURIComponent(`${backendUrl}/`)}`;
  await page.goto(roomUrl, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => Boolean(window.anyTogetherSyncBridge));

  await page.evaluate(({ pageUrl, roomId }) => {
    window.postMessage({
      type: "WT_RESOLVE_PAGE_URL",
      payload: { pageUrl, roomId }
    }, "*");
  }, { pageUrl: sourcePageUrl, roomId: roomCode });

  try {
    await page.waitForFunction(
      () => {
        const video = document.querySelector("[data-current-room-shell] #player");
        return Boolean(video?.currentSrc || video?.src);
      },
      null,
      { timeout: timeoutMs }
    );
  } catch (error) {
    console.error("Playback source diagnostic:", await page.evaluate(() => ({
      url: location.href,
      search: document.querySelector("[data-topbar-search-input]")?.value || null,
      hint: document.querySelector("#searchHint")?.textContent || null,
      connection: document.querySelector("#connectionState")?.textContent || null,
      video: (() => {
        const item = document.querySelector("[data-current-room-shell] #player");
        return item ? {
          src: item.currentSrc || item.src || null,
          readyState: item.readyState,
          networkState: item.networkState,
          currentTime: item.currentTime,
          duration: item.duration,
          error: item.error?.message || null
        } : null;
      })(),
      debug: document.querySelector("#playbackDebugLog")?.textContent?.slice(-2000) || null
    })));
    throw error;
  }

  await page.locator("[data-current-room-shell] #player").evaluate((video) => video.play().catch(() => {}));
  const playback = await page.waitForFunction(
    () => {
      const video = document.querySelector("[data-current-room-shell] #player");
      if (!video) return null;
      const durationReady = Number.isFinite(video.duration) && video.duration > 0;
      const liveReady = video.duration === Infinity && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA;
      const playing = video.currentTime > 0;
      return playing && (durationReady || liveReady)
        ? {
            currentTime: video.currentTime,
            duration: video.duration,
            readyState: video.readyState,
            currentSrc: video.currentSrc || video.src
          }
        : null;
    },
    null,
    { timeout: timeoutMs }
  );

  assert.ok(playback?.currentSrc, "The player has no media source after 20 seconds");
  assert.ok(playback.currentTime > 0, `The player stayed at 00:00: ${JSON.stringify(playback)}`);
  assert.ok(playback.readyState >= 2, `The player did not reach playable state: ${JSON.stringify(playback)}`);
  console.log(JSON.stringify({ roomCode, sourcePageUrl, playback }, null, 2));
} finally {
  await context.close();
  await fs.rm(profileDirectory, { recursive: true, force: true });
}
