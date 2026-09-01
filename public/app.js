import { getRelativeSeekPosition } from "./playback-policy.js";

const elements = {
  activeRoom: document.getElementById("activeRoom"),
  connectionState: document.getElementById("connectionState"),
  currentMediaLabel: document.getElementById("currentMediaLabel"),
  mediaUrl: document.getElementById("mediaUrl"),
  playbackState: document.getElementById("playbackState"),
  player: document.querySelector("[data-current-room-shell] #player") || document.getElementById("video"),
  revisionLabel: document.getElementById("revisionLabel")
};

const CLOCK_PING_INTERVAL_MS = 10_000;
const RECONNECT_DELAY_MS = 1_200;
const PERIODIC_SYNC_INTERVAL_MS = 3_000;
const HARD_SYNC_THRESHOLD_SEC = 0.15;
const SOFT_SYNC_THRESHOLD_SEC = 0.04;
const DIAGNOSTIC_STORAGE_KEY = "anytogether:sync-diagnostics";
const MAX_DIAGNOSTIC_ENTRIES = 300;

const state = {
  clientId: getClientId(),
  clockOffsetMs: 0,
  connection: null,
  connectionGeneration: 0,
  hls: null,
  lastHlsRecoveryAt: 0,
  lastSyncErrorMs: 0,
  playbackBlocked: false,
  reconnectTimer: null,
  pendingSeek: null,
  resetRateTimer: null,
  roundTripMs: null,
  roomId: null,
  roomState: null,
  pendingMediaSource: null,
  sourceId: null,
  sourceGeneration: 0,
  playbackEvents: []
};

function getClientId() {
  const storageKey = "anytogether:sync-client-id";
  try {
    if (typeof window.__anyTogetherClientId === "string" && window.__anyTogetherClientId) {
      return window.__anyTogetherClientId;
    }
    const existing = sessionStorage.getItem(storageKey);
    if (existing) {
      window.__anyTogetherClientId = existing;
      return existing;
    }
    const clientId = crypto.randomUUID();
    sessionStorage.setItem(storageKey, clientId);
    window.__anyTogetherClientId = clientId;
    return clientId;
  } catch {
    const clientId = crypto.randomUUID();
    window.__anyTogetherClientId = clientId;
    return clientId;
  }
}

function logSyncEvent(title, detail = "") {
  window.dispatchEvent(new CustomEvent("anytogether:sync-log", { detail: { title, detail } }));
  console.info(`[Sync] ${title}`, detail);
}

function storeDiagnostic(entry) {
  try {
    const stored = JSON.parse(localStorage.getItem(DIAGNOSTIC_STORAGE_KEY) || "[]");
    const diagnostics = (Array.isArray(stored) ? stored : []).map(redactDiagnostic);
    diagnostics.push(redactDiagnostic({ at: Date.now(), ...entry }));
    localStorage.setItem(DIAGNOSTIC_STORAGE_KEY, JSON.stringify(diagnostics.slice(-MAX_DIAGNOSTIC_ENTRIES)));
  } catch {}
}

function redactDiagnostic(value) {
  return JSON.parse(JSON.stringify(value, (_key, item) => {
    if (typeof item !== "string") {
      return item;
    }
    return item.replace(/https?:\/\/[^\s"']+/gi, sanitizeDiagnosticUrl);
  }));
}

function sanitizeDiagnosticUrl(value) {
  try {
    const url = new URL(value);
    return `${url.origin}/[redacted-path]`;
  } catch {
    return "[redacted-url]";
  }
}

function recordPlaybackEvent(type, player) {
  state.playbackEvents.push({
    type,
    at: Date.now(),
    currentTime: player.currentTime,
    readyState: player.readyState,
    paused: player.paused,
    muted: player.muted,
    volume: player.volume
  });
  if (state.playbackEvents.length > 500) {
    state.playbackEvents.splice(0, state.playbackEvents.length - 500);
  }
}

function recordHlsFragmentEvent(type, data) {
  const fragment = data?.frag;
  let host = null;
  try {
    host = fragment?.url ? new URL(fragment.url).host : null;
  } catch {}
  window.dispatchEvent(new CustomEvent("anytogether:hls-fragment", {
    detail: {
      at: Date.now(),
      type,
      host,
      level: fragment?.level ?? null,
      sequenceNumber: fragment?.sn ?? null,
      start: fragment?.start ?? null,
      duration: fragment?.duration ?? null,
      loadedBytes: fragment?.stats?.loaded ?? null,
      totalBytes: fragment?.stats?.total ?? null,
      loadingStartMs: fragment?.stats?.loading?.start ?? null,
      loadingFirstMs: fragment?.stats?.loading?.first ?? null,
      loadingEndMs: fragment?.stats?.loading?.end ?? null
    }
  }));
}

function setConnectionState(label) {
  if (elements.connectionState) {
    elements.connectionState.textContent = label;
  }
}

function setPlaybackState() {
  if (!elements.player || !elements.playbackState) {
    return;
  }
  const paused = state.roomState?.media
    ? state.roomState.playback.paused
    : elements.player.paused;
  elements.playbackState.textContent = paused ? "Paused" : "Playing";
}

function setPlaybackBlocked(blocked) {
  if (state.playbackBlocked === blocked) {
    return;
  }
  state.playbackBlocked = blocked;
  window.dispatchEvent(new CustomEvent("anytogether:playback-activation", {
    detail: { needed: blocked }
  }));
}

function estimateServerNow() {
  return Date.now() + state.clockOffsetMs;
}

function getPositionAt(roomState, serverTimeMs) {
  if (roomState.playback.paused) {
    return roomState.playback.anchorPositionSec;
  }
  return Math.max(
    0,
    roomState.playback.anchorPositionSec + (serverTimeMs - roomState.playback.anchorServerTimeMs) / 1_000
  );
}

function clampPosition(position, duration) {
  if (!Number.isFinite(duration)) {
    return Math.max(0, position);
  }
  return Math.max(0, Math.min(position, Math.max(0, duration - 0.04)));
}

function getCurrentSyncErrorSec() {
  const player = elements.player;
  const roomState = state.roomState;
  if (!player || !roomState?.media || player.readyState < HTMLMediaElement.HAVE_METADATA) {
    return 0;
  }
  const expectedPosition = clampPosition(getPositionAt(roomState, estimateServerNow()), player.duration);
  return expectedPosition - player.currentTime;
}

function getPlaybackSyncInfo() {
  const player = elements.player;
  const roomState = state.roomState;
  const errorMs = Math.round(Math.abs(getCurrentSyncErrorSec()) * 1_000);
  state.lastSyncErrorMs = errorMs;
  const buffering = Boolean(
    player &&
    roomState?.media &&
    (player.seeking || (
      !roomState.playback.paused && player.readyState < HTMLMediaElement.HAVE_FUTURE_DATA
    ))
  );
  return {
    active: Boolean(roomState?.media),
    authoritativePaused: roomState?.playback?.paused ?? true,
    buffering,
    offsetMs: errorMs,
    playbackState: buffering ? "loading" : player?.paused ? "paused" : "playing",
    version: roomState?.version ?? null
  };
}

function isSocketOpen() {
  return state.connection?.readyState === WebSocket.OPEN;
}

function createSocketUrl(roomId) {
  const configuredBackendUrl =
    new URLSearchParams(window.location.search).get("api") ||
    window.WATCH_TOGETHER_API_BASE_URL ||
    window.localStorage.getItem("watchTogether.backendBaseUrl") ||
    window.location.origin;
  const backendUrl = new URL(configuredBackendUrl, window.location.href);
  backendUrl.protocol = backendUrl.protocol === "https:" ? "wss:" : "ws:";
  backendUrl.pathname = `/api/rooms/${encodeURIComponent(roomId)}/ws`;
  backendUrl.search = "";
  return backendUrl.toString();
}

function closeConnection() {
  if (state.reconnectTimer !== null) {
    window.clearTimeout(state.reconnectTimer);
    state.reconnectTimer = null;
  }
  if (state.connection) {
    state.connection.close(1_000, "Changing room");
    state.connection = null;
  }
}

function connectRoom(roomId) {
  const nextRoomId = String(roomId || "").trim();
  if (!nextRoomId) {
    closeConnection();
    state.roomId = null;
    state.roomState = null;
    state.pendingMediaSource = null;
    unloadSource();
    return false;
  }

  if (state.roomId === nextRoomId && (isSocketOpen() || state.connection?.readyState === WebSocket.CONNECTING)) {
    return true;
  }

  closeConnection();
  state.roomId = nextRoomId;
  state.roomState = null;
  state.pendingMediaSource = null;
  state.sourceId = null;
  const generation = ++state.connectionGeneration;
  openConnection(generation);
  return true;
}

function openConnection(generation) {
  if (!state.roomId || generation !== state.connectionGeneration) {
    return;
  }

  const socket = new WebSocket(createSocketUrl(state.roomId));
  state.connection = socket;
  setConnectionState(state.roomState ? "Reconnecting" : "Connecting");

  socket.addEventListener("open", () => {
    if (generation !== state.connectionGeneration || state.connection !== socket) {
      return;
    }
    setConnectionState("Connected");
    socket.send(JSON.stringify({ type: "hello" }));
    socket.send(JSON.stringify({ clientSendMs: Date.now(), type: "clockPing" }));
    logSyncEvent("Synchronized room connected", { roomId: state.roomId });
  });

  socket.addEventListener("message", (event) => {
    if (generation !== state.connectionGeneration || state.connection !== socket) {
      return;
    }
    try {
      processServerMessage(JSON.parse(String(event.data)));
    } catch {
      logSyncEvent("Unreadable synchronized room message", "", true);
    }
  });

  socket.addEventListener("error", () => {
    if (generation === state.connectionGeneration) {
      setConnectionState("Offline");
    }
  });

  socket.addEventListener("close", () => {
    if (generation !== state.connectionGeneration || state.connection !== socket) {
      return;
    }
    state.connection = null;
    setConnectionState("Reconnecting");
    state.reconnectTimer = window.setTimeout(() => openConnection(generation), RECONNECT_DELAY_MS);
  });
}

function processServerMessage(message) {
  if (!message || typeof message !== "object") {
    return;
  }

  if (message.type === "snapshot") {
    applySnapshot(message.state, message.serverTimeMs);
    return;
  }

  if (message.type === "clockPong") {
    const receivedAt = Date.now();
    const roundTripMs = Math.max(0, receivedAt - message.clientSendMs);
    const estimatedOffset = message.serverTimeMs - (message.clientSendMs + receivedAt) / 2;
    if (!Number.isFinite(state.roundTripMs) || roundTripMs <= state.roundTripMs) {
      state.clockOffsetMs = estimatedOffset;
      state.roundTripMs = roundTripMs;
    }
    return;
  }

  if (message.type === "error") {
    logSyncEvent("Synchronized room error", message.message || message.code || "Unknown error");
    return;
  }

  if (message.type === "presence") {
    window.postMessage({
      type: "anytogether:sync-presence",
      roomId: state.roomId,
      count: message.count
    }, "*");
  }
}

function applySnapshot(nextState, serverTimeMs) {
  if (!isRoomState(nextState)) {
    logSyncEvent("Invalid synchronized room snapshot");
    return;
  }
  if (state.roomState && nextState.version < state.roomState.version) {
    return;
  }
  if (state.pendingMediaSource) {
    if (Date.now() > state.pendingMediaSource.expiresAt) {
      state.pendingMediaSource = null;
    } else if (nextState.media?.url !== state.pendingMediaSource.url) {
      logSyncEvent("Ignoring stale media snapshot", {
        expectedUrl: state.pendingMediaSource.url,
        receivedUrl: nextState.media?.url || null
      });
      return;
    } else {
      state.pendingMediaSource = null;
    }
  }

  const previousSourceId = state.roomState?.media?.id || null;
  state.roomState = nextState;
  if (state.pendingSeek && nextState.version > state.pendingSeek.baseVersion) {
    const confirmedPosition = getPositionAt(nextState, serverTimeMs);
    if (Math.abs(confirmedPosition - state.pendingSeek.positionSec) < 0.5) {
      state.pendingSeek = null;
    }
  }
  if (elements.revisionLabel) {
    elements.revisionLabel.textContent = String(nextState.version);
  }
  if (elements.currentMediaLabel) {
    elements.currentMediaLabel.textContent = nextState.media?.url || "No media";
  }

  if (nextState.media?.id !== previousSourceId) {
    loadSource(nextState.media);
  }

  window.setTimeout(() => synchronizePlayer("room-update"), 0);
}

function isRoomState(value) {
  return Boolean(
    value &&
    typeof value.version === "number" &&
    value.playback &&
    typeof value.playback.anchorPositionSec === "number" &&
    typeof value.playback.anchorServerTimeMs === "number" &&
    typeof value.playback.paused === "boolean" &&
    (value.media === null || (typeof value.media?.id === "string" && typeof value.media?.url === "string"))
  );
}

function sendAction(pendingAction) {
  const roomState = state.roomState;
  if (!isSocketOpen() || !roomState) {
    logSyncEvent("Synchronized room is reconnecting", "The command was not sent.");
    return false;
  }

  const action = {
    ...pendingAction,
    actionId: crypto.randomUUID(),
    knownVersion: roomState.version,
    mediaId: roomState.media?.id ?? null
  };
  state.connection.send(JSON.stringify({ action, type: "action" }));
  window.dispatchEvent(new CustomEvent("anytogether:action-sent", {
    detail: { actionType: action.type, knownVersion: action.knownVersion }
  }));
  return true;
}

function synchronizePlayer(reason) {
  const player = elements.player;
  const roomState = state.roomState;
  if (!player || !roomState?.media || player.readyState < HTMLMediaElement.HAVE_METADATA) {
    return;
  }
  const expectedPosition = clampPosition(getPositionAt(roomState, estimateServerNow()), player.duration);
  const error = expectedPosition - player.currentTime;
  const absoluteError = Math.abs(error);
  state.lastSyncErrorMs = Math.round(absoluteError * 1_000);
  if (roomState.playback.paused) {
    if (!player.paused) {
      player.pause();
    }
    if (absoluteError > SOFT_SYNC_THRESHOLD_SEC) {
      recordPlaybackEvent(`sync-seek:${reason}`, player);
      player.currentTime = expectedPosition;
    }
    player.playbackRate = 1;
    return;
  }

  if (absoluteError > HARD_SYNC_THRESHOLD_SEC || player.paused) {
    recordPlaybackEvent(`sync-seek:${reason}`, player);
    player.currentTime = expectedPosition;
  } else if (absoluteError > SOFT_SYNC_THRESHOLD_SEC) {
    recordPlaybackEvent(`sync-rate:${reason}`, player);
    player.playbackRate = error > 0 ? 1.04 : 0.96;
    resetPlaybackRate(player);
  }

  requestAuthoritativePlayback(player);
}

function resetPlaybackRate(player) {
  if (state.resetRateTimer !== null) {
    window.clearTimeout(state.resetRateTimer);
  }
  state.resetRateTimer = window.setTimeout(() => {
    player.playbackRate = 1;
    state.resetRateTimer = null;
  }, 1_600);
}

function requestAuthoritativePlayback(player) {
  if (
    state.playbackBlocked ||
    !player.paused ||
    player.ended
  ) {
    return;
  }
  void player.play().catch(() => {
    setPlaybackBlocked(true);
    logSyncEvent("Playback needs local activation", "Click the player once to allow audio playback.");
  });
}

function unloadSource() {
  const player = elements.player;
  state.sourceGeneration += 1;
  if (state.resetRateTimer !== null) {
    window.clearTimeout(state.resetRateTimer);
    state.resetRateTimer = null;
  }
  if (player) {
    player.playbackRate = 1;
  }
  state.hls?.destroy();
  state.hls = null;
  state.lastHlsRecoveryAt = 0;
  state.pendingSeek = null;
  state.sourceId = null;
  if (!player) {
    return;
  }
  player.pause();
  player.removeAttribute("src");
  player.load();
}

function loadSource(media) {
  const player = elements.player;
  if (!player) {
    return;
  }

  unloadSource();
  if (!media) {
    return;
  }

  state.sourceId = media.id;
  const sourceGeneration = state.sourceGeneration;
  setPlaybackBlocked(false);
  if (elements.mediaUrl) {
    elements.mediaUrl.value = media.url;
  }
  document.querySelector(".player-idle-state")?.classList.add("hidden");

  if (media.kind === "mp4") {
    player.src = media.url;
    player.load();
    return;
  }

  void window.__loadAnyTogetherHls().then(({ default: Hls }) => {
    if (sourceGeneration !== state.sourceGeneration || state.sourceId !== media.id) {
      return;
    }
    if (!Hls.isSupported()) {
      if (player.canPlayType("application/vnd.apple.mpegurl")) {
        player.src = media.url;
        player.load();
        return;
      }
      logSyncEvent("Unsupported HLS source", "This browser cannot play HLS video.");
      return;
    }

    const hls = new Hls({
      backBufferLength: 30,
      lowLatencyMode: false
    });
    state.hls = hls;
    hls.on(Hls.Events.FRAG_LOADING, (_event, data) => recordHlsFragmentEvent("loading", data));
    hls.on(Hls.Events.FRAG_LOADED, (_event, data) => recordHlsFragmentEvent("loaded", data));
    hls.on(Hls.Events.LEVEL_LOADED, (_event, data) => {
      if (data.details.live) {
        hls.destroy();
        if (state.hls === hls) {
          state.hls = null;
        }
        logSyncEvent("Unsupported HLS source", "Live HLS is not supported in synchronized rooms.");
      }
    });
    hls.on(Hls.Events.ERROR, (_event, data) => handleHlsError(Hls, hls, data));
    hls.loadSource(media.url);
    hls.attachMedia(player);
  });
}

function getHlsFragmentDiagnostic(fragment) {
  return fragment
    ? {
        duration: fragment.duration,
        level: fragment.level,
        sequenceNumber: fragment.sn,
        start: fragment.start,
        url: fragment.url
      }
    : null;
}

function recoverHlsMedia(hls) {
  const now = Date.now();
  if (now - state.lastHlsRecoveryAt < 5_000) {
    return false;
  }
  state.lastHlsRecoveryAt = now;
  hls.recoverMediaError();
  logSyncEvent("Recovering HLS decoder at the shared position.");
  return true;
}

function handleHlsError(Hls, hls, data) {
  const fragment = data.frag;
  storeDiagnostic({
    type: "hls-error",
    details: data.details,
    fatal: data.fatal,
    errorType: data.type,
    fragment: getHlsFragmentDiagnostic(fragment),
    hlsState: {
      autoLevelEnabled: hls.autoLevelEnabled,
      bandwidthEstimate: hls.bandwidthEstimate,
      currentLevel: hls.currentLevel,
      loadLevel: hls.loadLevel,
      nextLoadLevel: hls.nextLoadLevel
    },
    recovery: data.errorAction
      ? {
          action: data.errorAction.action,
          flags: data.errorAction.flags,
          nextAutoLevel: data.errorAction.nextAutoLevel,
          resolved: data.errorAction.resolved,
          retryCount: data.errorAction.retryCount
        }
      : null,
    response: data.response
      ? { code: data.response.code, text: data.response.text, url: data.response.url }
      : null,
    stats: data.stats
      ? {
          aborted: data.stats.aborted,
          bandwidthEstimate: data.stats.bwEstimate,
          loaded: data.stats.loaded,
          retry: data.stats.retry,
          total: data.stats.total
        }
      : null,
    url: data.url || null
  });
  if (data.details === "bufferSeekOverHole" || data.details === "bufferNudgeOnStall") {
    hls.startLoad();
    logSyncEvent("HLS is correcting a buffer gap after the seek.");
    return;
  }
  if (!data.fatal) {
    return;
  }
  if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
    if (!recoverHlsMedia(hls)) {
      const player = elements.player;
      const targetPosition = player?.currentTime;
      hls.stopLoad();
      hls.detachMedia();
      hls.attachMedia(player);
      hls.startLoad(Number.isFinite(targetPosition) ? targetPosition : -1);
      logSyncEvent("Restarting HLS decoder at the current position.");
    }
    return;
  }
  if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
    logSyncEvent("HLS segment loading failed after retries. The source may have expired.");
    return;
  }
  logSyncEvent("HLS playback error", data.details || "Unknown HLS error");
}

function loadInterfaceMedia(url, forceReload = false) {
  const sourceUrl = String(url || "").trim();
  if (!sourceUrl) {
    return false;
  }

  const media = state.roomState?.media;
  if (!forceReload && media?.url === sourceUrl) {
    return true;
  }

  if (!state.roomId) {
    return false;
  }

  const nextMedia = {
    id: `local-${crypto.randomUUID()}`,
    kind: /\.m3u8(?:\?|$)/i.test(sourceUrl) ? "hls" : "mp4",
    url: sourceUrl
  };
  state.roomState = {
    ...(state.roomState || {
      version: 0,
      playback: {
        anchorPositionSec: 0,
        anchorServerTimeMs: Date.now(),
        paused: true
      },
      updatedAtMs: Date.now()
    }),
    media: nextMedia
  };
  state.pendingMediaSource = {
    url: sourceUrl,
    expiresAt: Date.now() + 15_000
  };
  loadSource(nextMedia);
  return true;
}

function bindPlayerEvents() {
  const player = elements.player;
  if (!player) {
    return;
  }

  player.addEventListener("loadedmetadata", () => {
    if (state.roomState?.media?.kind === "hls" && !Number.isFinite(player.duration)) {
      player.pause();
      logSyncEvent("Unsupported HLS source", "Live HLS is not supported in synchronized rooms.");
      return;
    }
    synchronizePlayer("metadata");
  });
  player.addEventListener("canplay", () => {
    synchronizePlayer("canplay");
  });
  player.addEventListener("waiting", () => {
    recordPlaybackEvent("waiting", player);
  });
  player.addEventListener("playing", () => {
    recordPlaybackEvent("playing", player);
  });
  player.addEventListener("seeking", () => {
    recordPlaybackEvent("seeking", player);
  });
  player.addEventListener("seeked", () => {
    recordPlaybackEvent("seeked", player);
    synchronizePlayer("seeked");
  });
  player.addEventListener("play", () => {
    setPlaybackState();
  });
  player.addEventListener("pause", () => {
    setPlaybackState();
  });
  player.addEventListener("error", () => {
    const details = {
      code: player.error?.code ?? null,
      message: player.error?.message || null,
      currentTime: player.currentTime,
      readyState: player.readyState,
      networkState: player.networkState
    };
    console.warn("[Sync] Media playback error", details);
    if (state.roomState?.media?.kind === "hls") {
      if (state.hls && player.error?.code === 3 && recoverHlsMedia(state.hls)) {
        return;
      }
      logSyncEvent("HLS playback failed", "The source may have expired or the decoder rejected a segment.");
      return;
    }
    logSyncEvent("Media playback error", details);
  });
}

function requestAutoplay() {
  setPlaybackBlocked(false);
  synchronizePlayer("requested-autoplay");
}

function sendMediaRequest(params) {
  const requestToken = params?.requestToken || crypto.randomUUID();
  const detail = {
    ...(params || {}),
    requestToken,
    requestedSourceRefresh: true,
    sourceRefreshReason: params?.sourceRefreshReason || "player-settings"
  };
  if (typeof window.__sendMediaRequestDirect === "function") {
    return window.__sendMediaRequestDirect(detail);
  }
  window.dispatchEvent(new CustomEvent("anytogether:outbound-media-request", {
    detail
  }));
}

const settingsSpeeds = [0.5, 0.75, 1, 1.25, 1.5, 2];
let settingsOpen = false;

function getSettingsPanel() {
  return document.querySelector("[data-current-room-shell] #playerSettingsPanel");
}

function clearSettingsMenu() {
  getSettingsPanel()?.querySelectorAll(".settings-dynamic-menu").forEach((menu) => menu.remove());
}

function closeSettingsPanel() {
  settingsOpen = false;
  getSettingsPanel()?.classList.remove("is-open");
  clearSettingsMenu();
}

function createSettingsRow(label, value, action, icon = "") {
  const row = document.createElement("button");
  row.type = "button";
  row.className = "settings-nav-row";
  row.innerHTML = `<span class="settings-nav-icon">${icon}</span><span class="settings-nav-label">${label}</span><span class="settings-nav-value">${value || ""}</span>`;
  row.addEventListener("click", (event) => {
    event.stopPropagation();
    action();
  });
  return row;
}

function renderSettingsMenu(view = "main") {
  const panel = getSettingsPanel();
  if (!panel) return;

  clearSettingsMenu();
  panel.querySelectorAll(".settings-section, .settings-divider").forEach((element) => {
    element.style.display = "none";
  });

  const menu = document.createElement("div");
  menu.className = "settings-dynamic-menu";
  if (view === "main") {
    const speed = elements.player?.playbackRate || 1;
    const activeTranslatorId = Number(window.__settingsGetActiveTranslatorId?.());
    const activeTranslator = (window.__settingsGetAvailableTranslators?.() || [])
      .find((translator) => Number(translator.translatorId) === activeTranslatorId);
    menu.append(
      createSettingsRow("Speed", speed === 1 ? "Normal" : `${speed}x`, () => renderSettingsMenu("speed"), "⏱"),
      createSettingsRow("Quality", window.__settingsGetActiveQualityLabel?.() || "", () => renderSettingsMenu("quality"), "🎬"),
      createSettingsRow("Audio track", activeTranslator?.title || "Auto", () => renderSettingsMenu("audio"), "♫"),
      createSettingsRow("Picture-in-Picture", document.pictureInPictureElement ? "On" : "Off", async () => {
        try {
          if (document.pictureInPictureElement) {
            await document.exitPictureInPicture();
          } else {
            await elements.player?.requestPictureInPicture?.();
          }
        } catch {}
        renderSettingsMenu();
      }, "🗖")
    );
  } else {
    const back = createSettingsRow("Back", "", () => renderSettingsMenu(), "❮");
    menu.appendChild(back);

    const currentSpeed = elements.player?.playbackRate || 1;
    const activeQuality = window.__settingsGetActiveQualityLabel?.();
    const activeTranslatorId = Number(window.__settingsGetActiveTranslatorId?.());
    const options = view === "speed"
      ? settingsSpeeds.map((speed) => ({ label: speed === 1 ? "Normal" : `${speed}x`, value: speed, active: Math.abs(speed - currentSpeed) < 0.01 }))
      : view === "quality"
        ? (window.__settingsGetAvailableQualities?.() || []).map((quality) => ({ label: quality.label, value: quality.label, active: quality.label === activeQuality }))
        : (window.__settingsGetAvailableTranslators?.() || []).map((translator) => ({
          label: translator.title,
          value: Number(translator.translatorId),
          active: Number(translator.translatorId) === activeTranslatorId
        }));

    if (options.length === 0) {
      const empty = document.createElement("div");
      empty.className = "settings-sub-empty";
      empty.textContent = view === "audio" ? "No audio tracks available" : "No options available";
      menu.appendChild(empty);
    }

    options.forEach((option) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = `settings-nav-row settings-sub-option${option.active ? " is-active" : ""}`;
      button.innerHTML = `<span class="settings-nav-label">${option.label}</span>`;
      button.addEventListener("click", (event) => {
        event.stopPropagation();
        if (view === "speed" && elements.player) elements.player.playbackRate = Number(option.value);
        if (view === "quality") window.__settingsSetQualityLabel?.(String(option.value));
        if (view === "audio") window.__settingsSelectTranslator?.(Number(option.value));
        closeSettingsPanel();
      });
      menu.appendChild(button);
    });
  }
  panel.appendChild(menu);
}

function toggleSettingsPanel() {
  settingsOpen = !settingsOpen;
  if (!settingsOpen) {
    closeSettingsPanel();
    return;
  }
  getSettingsPanel()?.classList.add("is-open");
  renderSettingsMenu();
}

window.toggleSettingsPanel = toggleSettingsPanel;

document.addEventListener("click", (event) => {
  if (settingsOpen && !event.target.closest(".player-settings-panel") && !event.target.closest(".settings-btn")) {
    closeSettingsPanel();
  }
});

window.anyTogetherSyncBridge = {
  connectRoom(roomId) {
    return connectRoom(roomId);
  },
  loadMedia(url, forceReload = false) {
    return loadInterfaceMedia(url, forceReload);
  },
  play() {
    setPlaybackBlocked(false);
    return sendAction({ type: "play" });
  },
  pause() {
    return sendAction({ type: "pause" });
  },
  toggle() {
    if (!state.roomState?.media) {
      return false;
    }
    return sendAction({ type: state.roomState.playback.paused ? "play" : "pause" });
  },
  seekBy(deltaSec) {
    if (!state.roomState?.media) {
      return false;
    }
    const delta = Number(deltaSec);
    if (!Number.isFinite(delta)) {
      return false;
    }
    const position = getRelativeSeekPosition(
      state.roomState,
      estimateServerNow(),
      delta,
      elements.player?.duration
    );
    state.pendingSeek = {
      baseVersion: state.roomState.version,
      positionSec: position
    };
    return sendAction({ positionSec: position, type: "seek" });
  },
  seek(positionSec) {
    const position = Number(positionSec);
    if (!Number.isFinite(position) || position < 0) {
      return false;
    }
    if (!state.roomState) {
      return false;
    }
    if (state.pendingSeek?.positionSec === position) {
      return false;
    }
    state.pendingSeek = {
      baseVersion: state.roomState.version,
      positionSec: position
    };
    return sendAction({ positionSec: position, type: "seek" });
  }
};

window.__anyTogetherRequestAutoplay = requestAutoplay;
window.__sendMediaRequest = sendMediaRequest;
window.__sendQualityRequest = (qualityLabel) => sendMediaRequest({ requestedQualityLabel: qualityLabel });
window.__sendTranslationRequest = (translatorId) => sendMediaRequest({ requestedTranslatorId: Number(translatorId) });
window.__getPlaybackSyncInfo = (participantClientId = state.clientId) => {
  if (participantClientId !== state.clientId) {
    return null;
  }
  return getPlaybackSyncInfo();
};
window.__getPlaybackPipelineState = () => ({
  activationNeeded: state.playbackBlocked,
  connected: isSocketOpen(),
  hlsActive: Boolean(state.hls),
  hlsBandwidthEstimate: state.hls?.bandwidthEstimate ?? null,
  hlsBuffering: Boolean(
    state.roomState?.media?.kind === "hls" &&
    elements.player &&
    (elements.player.seeking || (
      !state.roomState.playback.paused && elements.player.readyState < HTMLMediaElement.HAVE_FUTURE_DATA
    ))
  ),
  hlsCurrentLevel: state.hls?.currentLevel ?? null,
  hlsLoadLevel: state.hls?.loadLevel ?? null,
  hlsNextLoadLevel: state.hls?.nextLoadLevel ?? null,
  localPositionSec: elements.player?.currentTime ?? null,
  localPaused: elements.player?.paused ?? true,
  localPlaybackRate: elements.player?.playbackRate ?? 1,
  mediaUrl: state.roomState?.media?.url || "",
  networkState: elements.player?.networkState ?? null,
  paused: state.roomState?.playback?.paused ?? true,
  positionSec: state.roomState ? getPositionAt(state.roomState, estimateServerNow()) : null,
  ready: Boolean(elements.player && elements.player.readyState >= HTMLMediaElement.HAVE_METADATA),
  readyState: elements.player?.readyState ?? null,
  roomId: state.roomId,
  roundTripMs: state.roundTripMs,
  seeking: elements.player?.seeking ?? false,
  syncErrorMs: Math.round(Math.abs(getCurrentSyncErrorSec()) * 1_000),
  clockOffsetMs: state.clockOffsetMs,
  version: state.roomState?.version ?? null
});
window.__getPlaybackEvents = () => state.playbackEvents.slice();
window.__disconnectPlaybackSocket = () => {
  if (!state.connection) {
    return false;
  }
  state.connection.close(4_000, "E2E reconnect check");
  return true;
};
window.__getSyncDiagnostics = () => {
  try {
    const entries = JSON.parse(localStorage.getItem(DIAGNOSTIC_STORAGE_KEY) || "[]");
    return Array.isArray(entries) ? entries : [];
  } catch {
    return [];
  }
};

bindPlayerEvents();
window.setInterval(() => {
  if (isSocketOpen()) {
    state.connection.send(JSON.stringify({ clientSendMs: Date.now(), type: "clockPing" }));
  }
}, CLOCK_PING_INTERVAL_MS);
window.setInterval(() => synchronizePlayer("periodic"), PERIODIC_SYNC_INTERVAL_MS);
