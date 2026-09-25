import { getRelativeSeekPosition } from "./playback-policy.js";

window.__loadAnyTogetherHls ??= () => import("hls.js");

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
const PARTICIPANT_STATUS_INTERVAL_MS = 500;
const HARD_SYNC_THRESHOLD_SEC = 0.15;
const SOFT_SYNC_THRESHOLD_SEC = 0.04;
const DIAGNOSTIC_STORAGE_KEY = "anytogether:sync-diagnostics";
const MAX_DIAGNOSTIC_ENTRIES = 5_000;
const IS_RELOAD_NAVIGATION = performance.getEntriesByType("navigation")[0]?.type === "reload";
const RELOAD_PLAYBACK_STORAGE_KEY = "anytogether:reload-playback";

function readReloadPlaybackSnapshot() {
  if (!IS_RELOAD_NAVIGATION) {
    return null;
  }
  try {
    const snapshot = JSON.parse(sessionStorage.getItem(RELOAD_PLAYBACK_STORAGE_KEY) || "null");
    return Number.isFinite(snapshot?.positionSec) && snapshot.positionSec >= 0
      ? snapshot
      : null;
  } catch {
    return null;
  }
}

const reloadPlaybackSnapshot = readReloadPlaybackSnapshot();

const state = {
  clientId: getClientId(),
  clockOffsetMs: 0,
  connection: null,
  connectionGeneration: 0,
  connectionLabel: null,
  hls: null,
  lastHlsRecoveryAt: 0,
  lastSyncErrorMs: 0,
  playbackBlocked: false,
  reloadActivationRequired: IS_RELOAD_NAVIGATION,
  reloadPositionSec: reloadPlaybackSnapshot?.positionSec ?? null,
  reloadMediaId: reloadPlaybackSnapshot?.mediaId || null,
  reloadPositionApplied: false,
  reloadPauseSent: false,
  reloadPositionSyncSent: false,
  reconnectTimer: null,
  pendingSeek: null,
  autoplayRequested: false,
  autoplayMediaUrl: null,
  syncSeekPending: false,
  syncSeekTimer: null,
  resetRateTimer: null,
  roundTripMs: null,
  roomId: null,
  roomState: null,
  sourceId: null,
  sourceGeneration: 0,
  pendingSourceRestore: null,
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
  if (state.playbackEvents.length > 5_000) {
    state.playbackEvents.splice(0, state.playbackEvents.length - 5_000);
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
  state.connectionLabel = label;
  if (elements.connectionState) {
    const translationKey = {
      Connected: "connected",
      Connecting: "connecting",
      Reconnecting: "reconnecting",
      Offline: "offline"
    }[label];
    elements.connectionState.textContent = translationKey
      ? window.__translateUi?.(translationKey, label) || label
      : label;
  }
}

window.__refreshConnectionStateLabel = () => setConnectionState(state.connectionLabel);

function setPlaybackState() {
  if (!elements.player || !elements.playbackState) {
    return;
  }
  const paused = state.roomState?.media
    ? state.roomState.playback.paused
    : elements.player.paused;
  elements.playbackState.textContent = paused
    ? window.__translateUi?.("paused", "Paused") || "Paused"
    : window.__translateUi?.("playing", "Playing") || "Playing";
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
  const reloadPosition = state.reloadActivationRequired &&
    state.reloadMediaId === roomState.media?.id &&
    Number.isFinite(state.reloadPositionSec)
    ? state.reloadPositionSec
    : getPositionAt(roomState, estimateServerNow());
  const expectedPosition = clampPosition(reloadPosition, player.duration);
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
    activationNeeded: state.playbackBlocked,
    authoritativePaused: roomState?.playback?.paused ?? true,
    buffering,
    offsetMs: errorMs,
    playbackState: buffering ? "loading" : player?.paused ? "paused" : "playing",
    version: roomState?.version ?? null
  };
}

function publishPlaybackStatus() {
  const syncInfo = getPlaybackSyncInfo();
  window.dispatchEvent(new CustomEvent("anytogether:playback-status", {
    detail: {
      buffering: syncInfo.buffering,
      offsetMs: syncInfo.offsetMs,
      playbackState: syncInfo.playbackState,
      version: syncInfo.version
    }
  }));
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
    unloadSource();
    return false;
  }

  if (state.roomId === nextRoomId && (isSocketOpen() || state.connection?.readyState === WebSocket.CONNECTING)) {
    return true;
  }

  closeConnection();
  state.roomId = nextRoomId;
  state.roomState = null;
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

  const previousSourceId = state.roomState?.media?.id || null;
  state.roomState = nextState;
  window.__updatePlayButton?.();
  if (state.autoplayRequested && nextState.media?.url === state.autoplayMediaUrl) {
    if (nextState.playback.paused) {
      sendAction({ type: "play" });
    } else {
      state.autoplayRequested = false;
      state.autoplayMediaUrl = null;
    }
  }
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
    elements.currentMediaLabel.textContent = nextState.media?.url ||
      window.__translateUi?.("noMedia", "No media") || "No media";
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
  const pendingSourceRestore = state.pendingSourceRestore;
  if (pendingSourceRestore) {
    const restorePosition = clampPosition(pendingSourceRestore.currentTime, player.duration);
    try {
      if (Math.abs(player.currentTime - restorePosition) > SOFT_SYNC_THRESHOLD_SEC) {
        player.currentTime = restorePosition;
      }
    } catch {}
    if (pendingSourceRestore.paused) {
      player.pause();
    }
    if (reason === "metadata") {
      return;
    }
    state.pendingSourceRestore = null;
  }
  const reloadPosition = state.reloadActivationRequired &&
    state.reloadMediaId === roomState.media?.id &&
    Number.isFinite(state.reloadPositionSec)
    ? state.reloadPositionSec
    : getPositionAt(roomState, estimateServerNow());
  const expectedPosition = clampPosition(reloadPosition, player.duration);
  const error = expectedPosition - player.currentTime;
  const absoluteError = Math.abs(error);
  state.lastSyncErrorMs = Math.round(absoluteError * 1_000);

  if (state.reloadActivationRequired) {
    if (!roomState.playback.paused) {
      if (!state.reloadPauseSent && sendAction({ type: "pause" })) {
        state.reloadPauseSent = true;
      }
    } else if (
      state.reloadMediaId === roomState.media?.id &&
      Number.isFinite(state.reloadPositionSec) &&
      !state.reloadPositionSyncSent
    ) {
      if (sendAction({ type: "seek", positionSec: state.reloadPositionSec })) {
        state.reloadPositionSyncSent = true;
      }
    }
    if (!state.reloadPositionApplied) {
      state.reloadPositionApplied = true;
      if (absoluteError > SOFT_SYNC_THRESHOLD_SEC && applySynchronizedSeek(player, expectedPosition, reason)) {
        return;
      }
    }
    if (!player.paused) {
      player.pause();
    }
    player.playbackRate = 1;
    return;
  }

  if (roomState.playback.paused) {
    if (!player.paused) {
      player.pause();
    }
    if (absoluteError > SOFT_SYNC_THRESHOLD_SEC) {
      applySynchronizedSeek(player, expectedPosition, reason);
    }
    player.playbackRate = 1;
    return;
  }

  if (state.playbackBlocked && player.paused) {
    return;
  }

  if (absoluteError > HARD_SYNC_THRESHOLD_SEC) {
    if (applySynchronizedSeek(player, expectedPosition, reason)) {
      return;
    }
  } else if (absoluteError > SOFT_SYNC_THRESHOLD_SEC) {
    recordPlaybackEvent(`sync-rate:${reason}`, player);
    player.playbackRate = error > 0 ? 1.04 : 0.96;
    resetPlaybackRate(player);
  }

  requestAuthoritativePlayback(player);
}

function applySynchronizedSeek(player, position, reason) {
  if (state.syncSeekPending || player.seeking) {
    return false;
  }
  state.syncSeekPending = true;
  recordPlaybackEvent(`sync-seek:${reason}`, player);
  try {
    player.currentTime = position;
  } catch {
    clearSynchronizedSeek();
    return false;
  }
  state.syncSeekTimer = window.setTimeout(clearSynchronizedSeek, 1_000);
  return true;
}

function clearSynchronizedSeek() {
  state.syncSeekPending = false;
  if (state.syncSeekTimer !== null) {
    window.clearTimeout(state.syncSeekTimer);
    state.syncSeekTimer = null;
  }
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
    state.syncSeekPending ||
    !player.paused ||
    player.ended
  ) {
    return;
  }
  void player.play().catch((error) => {
    recordPlaybackEvent("play-rejected", player);
    const errorName = error?.name || "UnknownError";
    const isAutoplayRejection = errorName === "NotAllowedError";
    logSyncEvent("Playback play() error", {
      name: errorName,
      message: error?.message || null,
      muted: player.muted,
      volume: player.volume,
      paused: player.paused,
      readyState: player.readyState,
      networkState: player.networkState
    });
    if (!isAutoplayRejection || player.error?.code || player.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) {
      return;
    }
    player.muted = true;
    void player.play().then(() => {
      setPlaybackBlocked(true);
      recordPlaybackEvent("playing-muted", player);
      logSyncEvent("Playback continued muted", "A local gesture is required to enable audio.");
    }).catch(() => {
      setPlaybackBlocked(true);
      logSyncEvent("Playback needs local activation", "The browser rejected autoplay with sound and muted playback.");
    });
  });
}

function activateAudioFromGesture(player) {
  if (!player) {
    return false;
  }
  const wasBlocked = state.playbackBlocked;
  setPlaybackBlocked(false);
  if (wasBlocked && player.muted) {
    player.muted = false;
  }
  return true;
}

function activatePlaybackFromGesture(player) {
  if (!activateAudioFromGesture(player)) {
    return false;
  }
  state.reloadActivationRequired = false;
  state.reloadPositionApplied = true;
  requestAuthoritativePlayback(player);
  return true;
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
  clearSynchronizedSeek();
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

  player.style.display = "block";
  state.sourceId = media.id;
  if (state.reloadActivationRequired && state.reloadMediaId === media.id) {
    state.reloadPositionSec = Math.max(0, Number(state.reloadPositionSec) || 0);
  }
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

function loadInterfaceMedia(url, forceReload = false, options = {}) {
  const sourceUrl = String(url || "").trim();
  if (!sourceUrl) {
    return false;
  }

  const media = state.roomState?.media;
  if (!forceReload && media?.url === sourceUrl && state.sourceId) {
    return true;
  }

  if (!state.roomId) {
    return false;
  }

  const preservePlayback = Number.isFinite(Number(options.currentTime));
  sendAction({
    type: "setMedia",
    url: sourceUrl,
    ...(preservePlayback ? {
      paused: options.paused !== false,
      positionSec: Math.max(0, Number(options.currentTime))
    } : {})
  });
  const kind = /\.m3u8(?:\?|$)/i.test(sourceUrl) ? "hls" : "mp4";
  state.pendingSourceRestore = Number.isFinite(Number(options.currentTime))
    ? {
        currentTime: Math.max(0, Number(options.currentTime)),
        paused: options.paused !== false
      }
    : null;
  loadSource({
    id: `interface-${crypto.randomUUID()}`,
    kind,
    url: sourceUrl
  });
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
    publishPlaybackStatus();
  });
  player.addEventListener("canplay", () => {
    synchronizePlayer("canplay");
    publishPlaybackStatus();
  });
  player.addEventListener("waiting", () => {
    recordPlaybackEvent("waiting", player);
    publishPlaybackStatus();
  });
  player.addEventListener("playing", () => {
    setPlaybackBlocked(false);
    recordPlaybackEvent("playing", player);
    publishPlaybackStatus();
  });
  player.addEventListener("seeking", () => {
    recordPlaybackEvent("seeking", player);
  });
  player.addEventListener("seeked", () => {
    recordPlaybackEvent("seeked", player);
    clearSynchronizedSeek();
    synchronizePlayer("seeked");
  });
  player.addEventListener("play", () => {
    setPlaybackState();
    publishPlaybackStatus();
  });
  player.addEventListener("pause", () => {
    setPlaybackState();
    publishPlaybackStatus();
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

function requestAutoplay(sourceUrl = null) {
  state.autoplayRequested = true;
  state.autoplayMediaUrl = String(sourceUrl || state.roomState?.media?.url || "");
  setPlaybackBlocked(false);
  synchronizePlayer("requested-autoplay");
}

function sendMediaRequest(params) {
  window.dispatchEvent(new CustomEvent("anytogether:outbound-media-request", { detail: params || {} }));
}

window.anyTogetherSyncBridge = {
  connectRoom(roomId) {
    return connectRoom(roomId);
  },
  loadMedia(url, forceReload = false, options = {}) {
    return loadInterfaceMedia(url, forceReload, options);
  },
  play() {
    state.reloadActivationRequired = false;
    setPlaybackBlocked(false);
    return sendAction({ type: "play" });
  },
  pause() {
    return sendAction({ type: "pause" });
  },
  toggle() {
    const roomState = state.roomState;
    if (!roomState?.media) {
      return false;
    }

    const localPlaybackNeedsActivation = Boolean(
      elements.player?.paused || (state.playbackBlocked && elements.player?.muted)
    );
    if (localPlaybackNeedsActivation) {
      activatePlaybackFromGesture(elements.player);
      if (!roomState.playback.paused) {
        return { type: "activate" };
      }
    }
    const actionType = roomState.playback.paused ? "play" : "pause";
    return sendAction({ type: actionType }) ? { type: actionType } : false;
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

window.addEventListener("beforeunload", () => {
  const player = elements.player;
  if (!state.roomId || !state.sourceId || !player || !Number.isFinite(player.currentTime)) {
    return;
  }
  try {
    sessionStorage.setItem(RELOAD_PLAYBACK_STORAGE_KEY, JSON.stringify({
      mediaId: state.sourceId,
      positionSec: Math.max(0, player.currentTime)
    }));
  } catch {}
});

window.__anyTogetherRequestAutoplay = requestAutoplay;
window.__anyTogetherActivateAudio = () => activateAudioFromGesture(elements.player);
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
window.__getLocalPlaybackSnapshot = () => ({
  currentTime: Number.isFinite(elements.player?.currentTime) ? elements.player.currentTime : 0,
  paused: elements.player?.paused !== false
});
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
window.setInterval(publishPlaybackStatus, PARTICIPANT_STATUS_INTERVAL_MS);
