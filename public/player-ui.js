/**
 * Custom overlay UI for the hls.js player.
 * Provides playback, timeline, volume, quality, PiP, and fullscreen controls.
 */

// ========== Elements ==========
const video = document.querySelector('[data-current-room-shell] #player') || document.getElementById('player');
const shell = video?.closest('.player-shell') || video?.parentElement;
const AUDIO_PREFERENCE_STORAGE_KEY = "anytogether:audio-preference";
const PLAYBACK_SPEED_OPTIONS = [0.5, 0.75, 1, 1.25, 1.5, 2];

function uiText(key, fallback, params = {}) {
  return window.__translateUi?.(key, fallback, params) || fallback;
}

const UI = {
  controls: null,
  playBtn: null,
  progressBar: null,
  progressFill: null,
  progressHandle: null,
  bufferFill: null,
  currentTime: null,
  duration: null,
  audioTrackBtn: null,
  audioTrackMenu: null,
  volumeBtn: null,
  volumeBar: null,
  volumeFill: null,
  skipBackBtn: null,
  skipForwardBtn: null,
  settingsBtn: null,
  fullscreenBtn: null,
  centerSpinner: null,
  centerOverlay: null,
  settingsPanel: document.getElementById('playerSettingsPanel'),
  qualityIndicator: document.getElementById('qualityIndicator'),
  qiRequested: document.getElementById('qiRequested'),
  qiActive: document.getElementById('qiActive')
};

let _isDragging = false;
let _isVolumeDragging = false;
let _menuOpen = false;
let _pendingSeekPosition = null;
let _settingsView = 'root';
let _selectedPlaybackRate = 1;

// Temporary playback status icons
let _actionIconTimer = null;

// ========== Control creation ==========
function createControls() {
  if (UI.controls || !shell || !video) return;

  const div = document.createElement('div');
  div.className = 'custom-player-controls';
  div.innerHTML = `
    <div class="controls-left">
      <button class="ctrl-btn play-btn" title="${uiText('play', 'Play')}">
        <svg viewBox="0 0 24 24" width="20" height="20"><polygon points="6,4 20,12 6,20" fill="currentColor"/></svg>
      </button>
      <button class="ctrl-btn skip-btn skip-back-btn" title="Back 10 seconds"><span><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 8a8 8 0 1 1-1 7M5 4v4h4"/></svg></span></button>
      <button class="ctrl-btn skip-btn skip-forward-btn" title="Forward 10 seconds"><span><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19 8a8 8 0 1 0 1 7M19 4v4h-4"/></svg></span></button>
      <div class="volume-container">
        <button class="ctrl-btn volume-btn" title="${uiText('mute', 'Mute')}">
          <svg viewBox="0 0 24 24" width="20" height="20">
            <path d="M11 5L6 9H2v6h4l5 4V5z" fill="currentColor"/>
            <path d="M19.07 4.93a10 10 0 0 1 0 14.14M15.54 8.46a5 5 0 0 1 0 7.07" stroke="currentColor" stroke-width="2" fill="none"/>
          </svg>
        </button>
        <div class="volume-bar"><div class="volume-fill"></div></div>
      </div>
      <div class="time-display">
        <span class="current-time">00:00</span>
        <span class="time-sep">/</span>
        <span class="duration">00:00</span>
      </div>
      <div class="audio-track-control">
        <button class="ctrl-btn audio-track-btn" title="${uiText('audioTrack', 'Audio track')}">${uiText('audioTrack', 'Audio track')}</button>
        <div class="audio-track-menu"></div>
      </div>
    </div>
    <div class="controls-center">
      <div class="progress-container">
        <div class="progress-bar">
          <div class="buffer-fill"></div>
          <div class="progress-fill"></div>
          <div class="progress-handle"></div>
        </div>
      </div>
    </div>
    <div class="controls-right">
      <button class="ctrl-btn cc-btn" title="Closed captions"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="2.5" y="4" width="19" height="16" rx="2"/><text x="12" y="15.2" text-anchor="middle">CC</text></svg></button>
      <button class="ctrl-btn settings-btn" title="${uiText('settings', 'Settings')}">
        <svg viewBox="0 0 24 24" width="20" height="20">
          <path d="M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z" fill="none" stroke="currentColor" stroke-width="2"/>
          <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" fill="none" stroke="currentColor" stroke-width="2"/>
        </svg>
      </button>
      <button class="ctrl-btn fullscreen-btn" title="${uiText('fullscreen', 'Fullscreen')}">
        <svg viewBox="0 0 24 24" width="20" height="20">
          <path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3" fill="none" stroke="currentColor" stroke-width="2"/>
        </svg>
      </button>
    </div>
  `;
  shell.appendChild(div);
  UI.controls = div;

  UI.playBtn = div.querySelector('.play-btn');
  UI.progressBar = div.querySelector('.progress-bar');
  UI.progressFill = div.querySelector('.progress-fill');
  UI.progressHandle = div.querySelector('.progress-handle');
  UI.bufferFill = div.querySelector('.buffer-fill');
  UI.currentTime = div.querySelector('.current-time');
  UI.duration = div.querySelector('.duration');
  UI.audioTrackBtn = div.querySelector('.audio-track-btn');
  UI.audioTrackMenu = div.querySelector('.audio-track-menu');
  UI.volumeBtn = div.querySelector('.volume-btn');
  UI.volumeBar = div.querySelector('.volume-bar');
  UI.volumeFill = div.querySelector('.volume-fill');
  UI.skipBackBtn = div.querySelector('.skip-back-btn');
  UI.skipForwardBtn = div.querySelector('.skip-forward-btn');
  UI.settingsBtn = div.querySelector('.settings-btn');
  UI.fullscreenBtn = div.querySelector('.fullscreen-btn');

  // Center loading spinner
  const spinner = document.createElement('div');
  spinner.className = 'player-center-spinner';
  spinner.innerHTML = `<svg viewBox="0 0 50 50" width="40" height="40"><circle cx="25" cy="25" r="20" fill="none" stroke="rgba(255,255,255,0.5)" stroke-width="4" stroke-dasharray="100" stroke-linecap="round"><animateTransform attributeName="transform" type="rotate" from="0 25 25" to="360 25 25" dur="1s" repeatCount="indefinite"/></circle></svg>`;
  shell.appendChild(spinner);
  UI.centerSpinner = spinner;

  // Center overlay for temporary playback status icons
  const overlay = document.createElement('div');
  overlay.className = 'player-center-overlay';
  overlay.innerHTML = `<div class="center-icon"></div>`;
  shell.appendChild(overlay);
  UI.centerOverlay = overlay;

  bindEvents();
  updateAudioTrackButton();
  updatePlayBtn();
}

// ========== Events ==========
function bindEvents() {
  if (!video) return;

  // Play/Pause
  UI.playBtn.addEventListener('click', () => {
    const action = window.anyTogetherSyncBridge?.toggle();
    showCenterIcon(action?.type === 'activate' || action?.type === 'pause' ? 'pause' : 'play');
  });

  // Toggle playback from the central video area.
  video.addEventListener('click', () => {
    const action = window.anyTogetherSyncBridge?.toggle();
    showCenterIcon(action?.type === 'activate' || action?.type === 'pause' ? 'pause' : 'play');
  });

  // Progress bar drag
  UI.progressBar.addEventListener('mousedown', (e) => {
    _isDragging = true;
    previewSeekFromMouse(e);
    document.addEventListener('mousemove', onDrag);
    document.addEventListener('mouseup', onEnd);
  });
  function onDrag(e) { if (_isDragging) { previewSeekFromMouse(e); UI.progressBar.classList.add('seeking'); } }
  function onEnd() {
    _isDragging = false;
    UI.progressBar.classList.remove('seeking');
    document.removeEventListener('mousemove', onDrag);
    document.removeEventListener('mouseup', onEnd);
    const position = _pendingSeekPosition;
    _pendingSeekPosition = null;
    if (Number.isFinite(position)) window.anyTogetherSyncBridge?.seek(position);
  }
  function previewSeekFromMouse(e) {
    const rect = UI.progressBar.getBoundingClientRect();
    const pct = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    setProgressVisual(pct);
    _pendingSeekPosition = video.duration ? pct * video.duration : null;
  }

  // Volume
  UI.volumeBar.addEventListener('mousedown', (e) => {
    _isVolumeDragging = true;
    volFromMouse(e);
    document.addEventListener('mousemove', onVolDrag);
    document.addEventListener('mouseup', onVolEnd);
  });
  function onVolDrag(e) { if (_isVolumeDragging) volFromMouse(e); }
  function onVolEnd() { _isVolumeDragging = false; document.removeEventListener('mousemove', onVolDrag); document.removeEventListener('mouseup', onVolEnd); }
  function volFromMouse(e) {
    const rect = UI.volumeBar.getBoundingClientRect();
    const pct = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    video.volume = pct;
    video.muted = pct === 0;
    saveAudioPreference();
  }
  UI.volumeBtn.addEventListener('click', () => {
    video.muted = !video.muted;
    if (!video.muted) {
      window.__anyTogetherActivateAudio?.();
    }
    saveAudioPreference();
    updateVolumeIcon();
  });

  UI.skipBackBtn.addEventListener('click', () => {
    window.anyTogetherSyncBridge?.seekBy(-5);
  });
  UI.skipForwardBtn.addEventListener('click', () => {
    window.anyTogetherSyncBridge?.seekBy(5);
  });

  document.addEventListener('keydown', (event) => {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || isEditableTarget(event.target)) {
      return;
    }
    if (event.code === 'Space') {
      event.preventDefault();
      window.anyTogetherSyncBridge?.toggle();
    } else if (event.code === 'ArrowLeft') {
      event.preventDefault();
      window.anyTogetherSyncBridge?.seekBy(-5);
    } else if (event.code === 'ArrowRight') {
      event.preventDefault();
      window.anyTogetherSyncBridge?.seekBy(5);
    }
  });

  window.addEventListener('anytogether:playback-activation', (event) => {
    const activationNeeded = event.detail?.needed === true;
    UI.playBtn.classList.toggle('activation-needed', activationNeeded);
    UI.playBtn.title = activationNeeded ? 'Enable playback with sound' : 'Play/Pause';
    UI.playBtn.setAttribute('aria-label', UI.playBtn.title);
    updatePlayBtn();
  });

  // Settings
  UI.settingsBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    UI.audioTrackMenu?.classList.remove('is-open');
    if (window.toggleSettingsPanel) {
      window.toggleSettingsPanel();
    }
  });

  UI.audioTrackBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    UI.settingsPanel?.classList.remove('is-open');
    renderAudioTrackMenu();
    UI.audioTrackMenu.classList.toggle('is-open');
  });

  // Fullscreen
  UI.fullscreenBtn.addEventListener('click', () => {
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
    } else {
      shell.requestFullscreen().catch(() => {
        video.requestFullscreen().catch(() => {});
      });
    }
  });

  // Video events
  video.addEventListener('timeupdate', updateTime);
  video.addEventListener('loadedmetadata', () => {
    updateTime();
    // Reset timeline state when a media source is cleared.
    setProgressVisual(0);
    if (UI.currentTime) UI.currentTime.textContent = '00:00';
  });
  video.addEventListener('durationchange', () => {
    updateTime();
    // Reset timeline state when a source reports a different duration.
    setProgressVisual(0);
  });
  video.addEventListener('timeupdate', updateProgress);
  video.addEventListener('progress', updateBuffer);
  video.addEventListener('volumechange', () => { updateVolume(); updateVolumeIcon(); });
  video.addEventListener('play', updatePlayBtn);
  video.addEventListener('pause', updatePlayBtn);

  // Spinner: show when waiting, hide when playing
  video.addEventListener('waiting', () => {
    if (UI.centerSpinner) UI.centerSpinner.classList.add('visible');
  });
  video.addEventListener('canplay', () => {
    const syncInfo = window.__getPlaybackSyncInfo?.();
    if (UI.centerSpinner && syncInfo?.buffering !== true) UI.centerSpinner.classList.remove('visible');
  });
  video.addEventListener('playing', () => {
    if (UI.centerSpinner) UI.centerSpinner.classList.remove('visible');
  });

  // Fullscreen change
  document.addEventListener('fullscreenchange', onFullscreenChange);

  // Close settings when focus moves outside the panel.
  document.addEventListener('click', (e) => {
    if (_menuOpen && !e.target.closest('.quality-menu-overlay') && !e.target.closest('.settings-btn')) {
      closeMenu();
    }
    const panel = document.getElementById('playerSettingsPanel');
    if (panel && panel.classList.contains('is-open') &&
        !e.target.closest('.player-settings-panel') && !e.target.closest('.settings-btn')) {
      panel.classList.remove('is-open');
    }
    if (UI.audioTrackMenu && !e.target.closest('.audio-track-control')) {
      UI.audioTrackMenu.classList.remove('is-open');
    }
  });
}

function getCurrentSpeedLabel() {
  return _selectedPlaybackRate === 1 ? uiText('normal', 'Normal') : `${_selectedPlaybackRate}x`;
}

function getCurrentQualityLabel() {
  return window.__settingsGetActiveQualityLabel?.() ||
    window.__settingsGetAvailableQualities?.()[0]?.label ||
    'Auto';
}

function getCurrentPipLabel() {
  return document.pictureInPictureElement === video ? 'On' : 'Off';
}

function createSettingsNavRow(label, value, icon, onClick) {
  const row = document.createElement('div');
  row.className = 'settings-nav-row';
  row.innerHTML = `<span class="settings-nav-icon">${icon}</span><span class="settings-nav-label"></span><span class="settings-nav-value"></span>`;
  row.querySelector('.settings-nav-label').textContent = label;
  row.querySelector('.settings-nav-value').textContent = value || '';
  row.addEventListener('click', (event) => {
    event.stopPropagation();
    onClick();
  });
  return row;
}

function createSettingsOption(label, active, onClick) {
  const row = document.createElement('div');
  row.className = `settings-nav-row settings-sub-option${active ? ' is-active' : ''}`;
  const labelNode = document.createElement('span');
  labelNode.className = 'settings-nav-label';
  labelNode.textContent = label;
  row.appendChild(labelNode);
  row.addEventListener('click', (event) => {
    event.stopPropagation();
    onClick();
  });
  return row;
}

function showSettingsMainMenu() {
  const panel = document.getElementById('playerSettingsPanel');
  if (!panel || !video) return;

  panel.textContent = '';
  const items = [
    { label: uiText('speed', 'Speed'), value: getCurrentSpeedLabel(), icon: '⏱', type: 'speed' },
    { label: uiText('quality', 'Quality'), value: getCurrentQualityLabel(), icon: '🎬', type: 'quality' },
    { label: uiText('pip', 'Picture-in-Picture'), value: getCurrentPipLabel(), icon: '🗖', type: 'pip' }
  ];
  items.forEach((item) => {
    panel.appendChild(createSettingsNavRow(item.label, item.value, item.icon, async () => {
      if (item.type === 'pip') {
        try {
          if (document.pictureInPictureElement === video) await document.exitPictureInPicture();
          else if (document.pictureInPictureEnabled) await video.requestPictureInPicture();
        } catch {}
        showSettingsMainMenu();
        return;
      }
      showSettingsSubMenu(item.type);
    }));
  });
}

function showSettingsSubMenu(type) {
  const panel = document.getElementById('playerSettingsPanel');
  if (!panel || !video) return;
  panel.textContent = '';

  const back = document.createElement('div');
  back.className = 'settings-nav-row';
  back.innerHTML = `<span class="settings-nav-back-icon">❮</span><span class="settings-nav-label">${uiText('back', 'Back')}</span>`;
  back.addEventListener('click', (event) => {
    event.stopPropagation();
    showSettingsMainMenu();
  });
  panel.appendChild(back);

  const header = document.createElement('div');
  header.className = 'settings-sub-header';
  header.textContent = type === 'speed' ? uiText('speed', 'Speed') : uiText('quality', 'Quality');
  panel.appendChild(header);

  if (type === 'speed') {
    PLAYBACK_SPEED_OPTIONS.forEach((speed) => {
      panel.appendChild(createSettingsOption(speed === 1 ? uiText('normal', 'Normal') : `${speed}x`,
        Math.abs(speed - _selectedPlaybackRate) < 0.01,
        () => {
          _selectedPlaybackRate = speed;
          video.playbackRate = speed;
          toggleSettingsPanel();
        }));
    });
    return;
  }

  const qualities = window.__settingsGetAvailableQualities?.() || [];
  const activeQuality = window.__settingsGetActiveQualityLabel?.() || null;
  if (!qualities.length) {
    const empty = document.createElement('div');
    empty.className = 'settings-sub-empty';
    empty.textContent = uiText('noQualities', 'No qualities available');
    panel.appendChild(empty);
    return;
  }
  qualities.forEach((quality) => {
    panel.appendChild(createSettingsOption(quality.label, quality.label === activeQuality, () => {
      window.__settingsSetQualityLabel?.(quality.label);
      toggleSettingsPanel();
    }));
  });
}

function renderAudioTrackMenu() {
  if (!UI.audioTrackMenu) return;
  const translators = window.__settingsGetAvailableTranslators?.() || [];
  const activeTranslator = Number(window.__settingsGetActiveTranslatorId?.());
  UI.audioTrackMenu.textContent = '';
  translators.forEach((translator) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'audio-track-option';
    button.textContent = translator.title || `Track ${translator.translatorId}`;
    button.classList.toggle('is-active', Number(translator.translatorId) === activeTranslator);
    button.addEventListener('click', () => {
      window.__settingsSelectTranslator?.(translator.translatorId);
      UI.audioTrackMenu.classList.remove('is-open');
      updateAudioTrackButton();
    });
    UI.audioTrackMenu.appendChild(button);
  });
  if (!translators.length) {
    const empty = document.createElement('span');
    empty.className = 'audio-track-empty';
    empty.textContent = uiText('noAudioTracks', 'No audio tracks');
    UI.audioTrackMenu.appendChild(empty);
  }
}

function updateAudioTrackButton() {
  if (!UI.audioTrackBtn) return;
  const activeTranslator = window.__settingsGetAvailableTranslators?.()
    ?.find((translator) => Number(translator.translatorId) === Number(window.__settingsGetActiveTranslatorId?.()));
  const label = window.__settingsGetAudioTrackLabel?.() || 'Audio track';
  const selectedTitle = window.__settingsGetActiveTranslatorTitle?.() ||
    activeTranslator?.title ||
    (activeTranslator ? `Track ${activeTranslator.translatorId}` : 'Select track');
  UI.audioTrackBtn.textContent = `${label}: ${selectedTitle}`;
  UI.audioTrackBtn.title = UI.audioTrackBtn.textContent;
}

window.__updateAudioTrackButton = updateAudioTrackButton;

function toggleSettingsPanel() {
  const panel = document.getElementById('playerSettingsPanel');
  if (!panel) return;
  const willOpen = !panel.classList.contains('is-open');
  if (willOpen) {
    showSettingsMainMenu();
  }
  panel.classList.toggle('is-open', willOpen);
}

window.toggleSettingsPanel = toggleSettingsPanel;

function isEditableTarget(target) {
  return target instanceof HTMLElement && (
    target.isContentEditable ||
    target.tagName === 'INPUT' ||
    target.tagName === 'TEXTAREA' ||
    target.tagName === 'SELECT'
  );
}

// ========== Temporary center icon ==========
function showCenterIcon(type) {
  if (!UI.centerOverlay) return;
  const iconEl = UI.centerOverlay.querySelector('.center-icon');
  if (!iconEl) return;

  if (type === 'play') {
    iconEl.innerHTML = '<svg viewBox="0 0 24 24" width="48" height="48"><polygon points="6,3 22,12 6,21" fill="rgba(255,255,255,0.85)"/></svg>';
  } else {
    iconEl.innerHTML = '<svg viewBox="0 0 24 24" width="48" height="48"><rect x="6" y="4" width="4" height="16" fill="rgba(255,255,255,0.85)"/><rect x="14" y="4" width="4" height="16" fill="rgba(255,255,255,0.85)"/></svg>';
  }

  UI.centerOverlay.classList.add('visible');

  if (_actionIconTimer) clearTimeout(_actionIconTimer);
  _actionIconTimer = setTimeout(() => {
    UI.centerOverlay.classList.remove('visible');
    _actionIconTimer = null;
  }, 500);
}

// ========== Manual timeline rendering ==========
function setProgressVisual(pct) {
  if (!UI.progressFill || !UI.progressHandle) return;
  const wpct = Math.min(100, pct * 100);
  UI.progressFill.style.width = `${wpct}%`;
  UI.progressHandle.style.left = `${wpct}%`;
}

// ========== UI updates ==========
function updateTime() {
  if (!video) return;
  const cur = fmt(video.currentTime || 0);
  const dur = fmt(video.duration || 0);
  if (UI.currentTime) UI.currentTime.textContent = cur;
  if (UI.duration) UI.duration.textContent = dur;
}

function updateProgress() {
  if (!video || !video.duration || !UI.progressFill || !UI.progressHandle) return;
  const pct = Math.min(100, (video.currentTime / video.duration) * 100);
  UI.progressFill.style.width = `${pct}%`;
  UI.progressHandle.style.left = `${pct}%`;

  // Preserve the drag position while media data is unavailable.
}

function updateBuffer() {
  if (!video || !video.duration || !UI.bufferFill) return;
  // Render buffered progress from the beginning through the latest range.
  try {
    const b = video.buffered;
    if (b.length > 0) {
      const end = b.end(b.length - 1);
      const pct = Math.min(100, (end / video.duration) * 100);
      UI.bufferFill.style.width = `${pct}%`;
    }
  } catch(e) {}
}

function updateVolume() {
  if (!UI.volumeFill) return;
  UI.volumeFill.style.width = `${video.muted ? 0 : video.volume * 100}%`;
}

function restoreAudioPreference() {
  try {
    const preference = JSON.parse(localStorage.getItem(AUDIO_PREFERENCE_STORAGE_KEY) || "null");
    if (preference && Number.isFinite(preference.volume)) {
      video.volume = Math.max(0, Math.min(1, preference.volume));
    }
    if (preference && typeof preference.muted === "boolean") {
      video.muted = preference.muted;
    }
  } catch {}
}

function saveAudioPreference() {
  try {
    localStorage.setItem(AUDIO_PREFERENCE_STORAGE_KEY, JSON.stringify({
      muted: video.muted,
      volume: video.volume
    }));
  } catch {}
}

function updateVolumeIcon() {
  if (!UI.volumeBtn) return;
  const isMuted = video.muted || video.volume === 0;
  UI.volumeBtn.innerHTML = isMuted
    ? '<svg viewBox="0 0 24 24" width="20" height="20"><path d="M11 5L6 9H2v6h4l5 4V5z" fill="currentColor"/><line x1="23" y1="9" x2="17" y2="15" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><line x1="17" y1="9" x2="23" y2="15" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>'
    : '<svg viewBox="0 0 24 24" width="20" height="20"><path d="M11 5L6 9H2v6h4l5 4V5z" fill="currentColor"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14M15.54 8.46a5 5 0 0 1 0 7.07" stroke="currentColor" stroke-width="2" fill="none"/></svg>';
}

function updatePlayBtn() {
  if (!UI.playBtn) return;
  const syncInfo = window.__getPlaybackSyncInfo?.();
  const paused = syncInfo?.active ? syncInfo.authoritativePaused : video.paused;
  UI.playBtn.innerHTML = paused
    ? '<svg viewBox="0 0 24 24" width="20" height="20"><polygon points="6,4 20,12 6,20" fill="currentColor"/></svg>'
    : '<svg viewBox="0 0 24 24" width="20" height="20"><rect x="6" y="4" width="4" height="16" fill="currentColor"/><rect x="14" y="4" width="4" height="16" fill="currentColor"/></svg>';
}

// Expose source-reset rendering to the playback controller.
window.__updatePlayButton = updatePlayBtn;

// Quality changes restore playback position through the playback controller.

function onFullscreenChange() {
  if (!shell) return;
  shell.classList.toggle('is-fullscreen', !!document.fullscreenElement);
  updateTime();
}

function fmt(s) {
  if (!Number.isFinite(s) || s < 0) return '00:00';
  const sec = Math.floor(s);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const ss = String(sec % 60).padStart(2, '0');
  if (h > 0) return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${ss}`;
  return `${String(m).padStart(2, '0')}:${ss}`;
}

// Settings navigation is managed by the playback controller.

// ========== Initialization ==========
let _initDone = false;
function initOnce() {
  if (_initDone) return;
  _initDone = true;
  setTimeout(() => {
    createControls();
    restoreAudioPreference();
    updateVolume();
    updateVolumeIcon();
  }, 100);
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initOnce);
} else {
  initOnce();
}
