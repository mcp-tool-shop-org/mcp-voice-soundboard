// @ts-check

/** @type {ReturnType<typeof acquireVsCodeApi>} */
const vscode = acquireVsCodeApi();

/** @type {Array<{id: string, name: string, gender: string, accent: string, style: string, language: string}>} */
let voices = [];

/** @type {Array<{name: string, voice: string, speed: number, description: string}>} */
let presets = [];

let defaultVoice = "bm_george";
let defaultSpeed = 1.0;
let activeFilter = "all";
/** @type {ReturnType<typeof setTimeout> | null} */
let errorTimeout = null;

// Elements
const tabs = /** @type {NodeListOf<HTMLButtonElement>} */ (document.querySelectorAll('[role="tab"]'));
const tabContents = /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('[role="tabpanel"]'));
const statusChip = document.getElementById("statusChip");
const srAnnounce = document.getElementById("srAnnounce");
const speakText = /** @type {HTMLTextAreaElement | null} */ (document.getElementById("speakText"));
const voiceSelect = /** @type {HTMLSelectElement | null} */ (document.getElementById("voiceSelect"));
const speedSlider = /** @type {HTMLInputElement | null} */ (document.getElementById("speedSlider"));
const speedValue = document.getElementById("speedValue");
const speakBtn = /** @type {HTMLButtonElement | null} */ (document.getElementById("speakBtn"));
const stopBtn = /** @type {HTMLButtonElement | null} */ (document.getElementById("stopBtn"));
const presetsContainer = document.getElementById("presets");
const voiceSearch = /** @type {HTMLInputElement | null} */ (document.getElementById("voiceSearch"));
const voiceFilters = document.getElementById("voiceFilters");
const voiceCount = document.getElementById("voiceCount");
const voiceList = document.getElementById("voiceList");
const dialogueScript = /** @type {HTMLTextAreaElement | null} */ (document.getElementById("dialogueScript"));
const castPanel = document.getElementById("castPanel");
const dialoguePlayBtn = /** @type {HTMLButtonElement | null} */ (document.getElementById("dialoguePlayBtn"));
const dialogueExportBtn = /** @type {HTMLButtonElement | null} */ (document.getElementById("dialogueExportBtn"));

/**
 * Politely announce state changes to assistive technologies.
 * @param {string} message
 */
function announce(message) {
  if (!srAnnounce) return;
  srAnnounce.textContent = "";
  requestAnimationFrame(() => {
    if (srAnnounce) srAnnounce.textContent = message;
  });
}

/**
 * Activate a tab by button element, syncing ARIA attributes and roving tabindex.
 * @param {HTMLButtonElement} targetTab
 * @param {boolean} [moveFocus=false]
 */
function activateTab(targetTab, moveFocus = false) {
  tabs.forEach((tab) => {
    const isSelected = tab === targetTab;
    tab.classList.toggle("active", isSelected);
    tab.setAttribute("aria-selected", isSelected ? "true" : "false");
    tab.tabIndex = isSelected ? 0 : -1;
  });

  const targetId = targetTab.getAttribute("aria-controls");
  tabContents.forEach((panel) => {
    const isActive = panel.id === targetId;
    panel.classList.toggle("active", isActive);
    panel.hidden = !isActive;
  });

  if (moveFocus) {
    targetTab.focus();
  }
}

// Tab switching (click + WCAG 2.2 AA ArrowLeft / ArrowRight / Home / End)
const tabArray = Array.from(tabs);
tabArray.forEach((tab, index) => {
  tab.addEventListener("click", () => {
    activateTab(tab, false);
  });

  tab.addEventListener("keydown", (event) => {
    let nextIndex = -1;
    switch (event.key) {
      case "ArrowRight":
        nextIndex = (index + 1) % tabArray.length;
        break;
      case "ArrowLeft":
        nextIndex = (index - 1 + tabArray.length) % tabArray.length;
        break;
      case "Home":
        nextIndex = 0;
        break;
      case "End":
        nextIndex = tabArray.length - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    const nextTab = tabArray[nextIndex];
    if (nextTab) {
      activateTab(nextTab, true);
    }
  });
});

// Speed slider
speedSlider?.addEventListener("input", () => {
  const val = parseFloat(speedSlider.value);
  const formatted = `${val.toFixed(1)}x`;
  if (speedValue) speedValue.textContent = formatted;
  speedSlider.setAttribute("aria-valuenow", val.toFixed(2));
  speedSlider.setAttribute("aria-valuetext", `${formatted} speed`);
});

// Voice dropdown change clears active preset badge
voiceSelect?.addEventListener("change", () => {
  document.querySelectorAll(".preset-btn").forEach((b) => {
    b.classList.remove("active");
    b.setAttribute("aria-pressed", "false");
  });
  vscode.postMessage({ type: "selectPreset", presetName: undefined });
});

// Speak button
speakBtn?.addEventListener("click", () => {
  const text = speakText?.value?.trim();
  if (!text) return;
  vscode.postMessage({
    type: "speak",
    text,
    voice: voiceSelect?.value || defaultVoice,
    speed: parseFloat(speedSlider?.value || "1.0"),
  });
});

// Stop button
stopBtn?.addEventListener("click", () => {
  vscode.postMessage({ type: "stop" });
});

// Voice search
voiceSearch?.addEventListener("input", () => {
  renderVoiceList();
});

// Dialogue play
dialoguePlayBtn?.addEventListener("click", () => {
  const script = dialogueScript?.value?.trim();
  if (!script) return;

  const cast = getCastAssignments();
  vscode.postMessage({
    type: "dialogue",
    script,
    cast: Object.keys(cast).length > 0 ? cast : undefined,
    speed: parseFloat(speedSlider?.value || "1.0"),
  });
});

// Dialogue export as WebVTT
dialogueExportBtn?.addEventListener("click", () => {
  const script = dialogueScript?.value?.trim();
  if (!script) return;

  const cast = getCastAssignments();
  vscode.postMessage({
    type: "exportDialogue",
    script,
    cast: Object.keys(cast).length > 0 ? cast : undefined,
    speed: parseFloat(speedSlider?.value || "1.0"),
  });
});

// Detect speakers in dialogue for cast assignment
dialogueScript?.addEventListener("input", () => {
  updateCastPanel();
});

// Request initial status
vscode.postMessage({ type: "requestStatus" });

// Handle messages from extension
window.addEventListener("message", (event) => {
  const msg = event.data;
  switch (msg.type) {
    case "status":
      handleStatus(msg);
      break;
    case "speaking":
      handleSpeaking(Boolean(msg.speaking));
      break;
    case "speakResult":
      announce("Speech playback finished.");
      break;
    case "dialogueResult":
      announce("Dialogue playback finished.");
      break;
    case "exportResult":
      announce(`Exported ${msg.lineCount} dialogue lines to WebVTT.`);
      break;
    case "defaultVoiceUpdated":
      defaultVoice = msg.voiceId || defaultVoice;
      renderVoiceSelect();
      renderVoiceList();
      announce(`Default voice set to ${msg.voiceName || msg.voiceId}.`);
      break;
    case "error":
      handleError(msg.message);
      break;
    case "setupRequired":
      handleSetup(msg.message, msg.backend);
      break;
    case "untrustedWorkspace":
      handleUntrusted(msg.message);
      break;
  }
});

/**
 * Remove any prior setup or untrusted-workspace guidance banner.
 */
function clearSpeakBanner() {
  const speakTab = document.getElementById("tab-speak");
  speakTab?.querySelector(".setup-banner")?.remove();
}

/**
 * @param {any} msg
 */
function handleStatus(msg) {
  if (msg.connected) {
    clearSpeakBanner();
    if (statusChip) {
      statusChip.textContent = "Ready";
      statusChip.className = "status-chip ready";
    }
    if (speakBtn) speakBtn.disabled = false;
    if (dialoguePlayBtn) dialoguePlayBtn.disabled = false;
    if (dialogueExportBtn) dialogueExportBtn.disabled = false;

    voices = msg.voices || [];
    presets = msg.presets || [];
    defaultVoice = msg.defaultVoice || "bm_george";
    defaultSpeed = msg.defaultSpeed || 1.0;

    if (speedSlider) {
      speedSlider.value = String(defaultSpeed);
      speedSlider.setAttribute("aria-valuenow", defaultSpeed.toFixed(2));
      speedSlider.setAttribute("aria-valuetext", `${defaultSpeed.toFixed(1)}x speed`);
    }
    if (speedValue) speedValue.textContent = `${defaultSpeed.toFixed(1)}x`;

    renderVoiceSelect();
    renderPresets();
    renderVoiceFilters();
    renderVoiceList();
  } else {
    if (statusChip) {
      statusChip.textContent = "Disconnected";
      statusChip.className = "status-chip offline";
    }
    if (speakBtn) speakBtn.disabled = true;
    if (dialoguePlayBtn) dialoguePlayBtn.disabled = true;
    if (dialogueExportBtn) dialogueExportBtn.disabled = true;
  }
}

/** @param {boolean} speaking */
function handleSpeaking(speaking) {
  if (speaking) {
    speakBtn?.classList.add("hidden");
    stopBtn?.classList.remove("hidden");
    announce("Speaking started.");
  } else {
    speakBtn?.classList.remove("hidden");
    stopBtn?.classList.add("hidden");
  }
}

/** @param {string} message */
function handleError(message) {
  if (statusChip) {
    statusChip.textContent = `Error: ${message}`;
    statusChip.className = "status-chip offline";
  }
  announce(`Error: ${message}`);
  if (errorTimeout) clearTimeout(errorTimeout);
  errorTimeout = setTimeout(() => {
    errorTimeout = null;
    if (statusChip) {
      statusChip.textContent = "Ready";
      statusChip.className = "status-chip ready";
    }
  }, 4000);
}

function renderVoiceSelect() {
  if (!voiceSelect) return;
  voiceSelect.innerHTML = "";

  const groups = groupVoicesByLanguage();
  for (const [lang, langVoices] of Object.entries(groups)) {
    const optgroup = document.createElement("optgroup");
    optgroup.label = lang;
    for (const v of langVoices) {
      const opt = document.createElement("option");
      opt.value = v.id;
      opt.textContent = `${v.name} (${v.gender})`;
      if (v.id === defaultVoice) opt.selected = true;
      optgroup.appendChild(opt);
    }
    voiceSelect.appendChild(optgroup);
  }
}

function renderPresets() {
  if (!presetsContainer) return;
  presetsContainer.innerHTML = "";
  for (const p of presets) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "preset-btn";
    const label = p.name.charAt(0).toUpperCase() + p.name.slice(1);
    btn.textContent = label;
    btn.title = `${p.description} (${p.voice}, ${p.speed}x)`;
    btn.setAttribute("aria-pressed", "false");
    btn.addEventListener("click", () => {
      if (voiceSelect) voiceSelect.value = p.voice;
      if (speedSlider) {
        speedSlider.value = String(p.speed);
        speedSlider.setAttribute("aria-valuenow", p.speed.toFixed(2));
        speedSlider.setAttribute("aria-valuetext", `${p.speed.toFixed(1)}x speed`);
      }
      if (speedValue) speedValue.textContent = `${p.speed.toFixed(1)}x`;
      document.querySelectorAll(".preset-btn").forEach((b) => {
        b.classList.remove("active");
        b.setAttribute("aria-pressed", "false");
      });
      btn.classList.add("active");
      btn.setAttribute("aria-pressed", "true");
      vscode.postMessage({ type: "selectPreset", presetName: p.name });
      announce(`Preset ${label} applied (${p.speed.toFixed(1)}x speed).`);
    });
    presetsContainer.appendChild(btn);
  }
}

/**
 * Derive filter chips dynamically from the live voice roster so all 9 languages
 * and accents are filterable alongside gender.
 * @returns {Array<{id: string, label: string, kind: 'all'|'gender'|'language'|'accent'}>}
 */
function buildFilterDefinitions() {
  /** @type {Array<{id: string, label: string, kind: 'all'|'gender'|'language'|'accent'}>} */
  const defs = [
    { id: "all", label: "All", kind: "all" },
    { id: "gender:female", label: "Female", kind: "gender" },
    { id: "gender:male", label: "Male", kind: "gender" },
  ];

  const seen = new Set(["all", "female", "male"]);
  const languages = [...new Set(voices.map((v) => (v.language || "").trim()).filter(Boolean))].sort();
  const accents = [...new Set(voices.map((v) => (v.accent || "").trim()).filter(Boolean))].sort();

  for (const lang of languages) {
    const key = lang.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      defs.push({ id: `lang:${key}`, label: lang, kind: "language" });
    }
  }
  for (const accent of accents) {
    const key = accent.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      defs.push({ id: `accent:${key}`, label: accent, kind: "accent" });
    }
  }

  return defs;
}

function renderVoiceFilters() {
  if (!voiceFilters) return;
  const defs = buildFilterDefinitions();
  if (!defs.some((d) => d.id === activeFilter)) {
    activeFilter = "all";
  }

  voiceFilters.innerHTML = "";
  for (const def of defs) {
    const isActive = def.id === activeFilter;
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = `filter-chip${isActive ? " active" : ""}`;
    chip.textContent = def.label;
    chip.setAttribute("aria-pressed", isActive ? "true" : "false");
    chip.addEventListener("click", () => {
      activeFilter = def.id;
      voiceFilters.querySelectorAll(".filter-chip").forEach((c) => {
        c.classList.remove("active");
        c.setAttribute("aria-pressed", "false");
      });
      chip.classList.add("active");
      chip.setAttribute("aria-pressed", "true");
      renderVoiceList();
    });
    voiceFilters.appendChild(chip);
  }
}

function renderVoiceList() {
  if (!voiceList) return;
  const query = (voiceSearch?.value || "").trim().toLowerCase();

  const filtered = voices.filter((v) => {
    if (query) {
      const haystack = `${v.name} ${v.id} ${v.accent} ${v.language} ${v.style} ${v.gender}`.toLowerCase();
      if (!haystack.includes(query)) return false;
    }
    if (activeFilter === "gender:male" && v.gender !== "male") return false;
    if (activeFilter === "gender:female" && v.gender !== "female") return false;
    if (activeFilter.startsWith("lang:")) {
      const target = activeFilter.slice(5);
      if ((v.language || "").toLowerCase() !== target) return false;
    }
    if (activeFilter.startsWith("accent:")) {
      const target = activeFilter.slice(7);
      if ((v.accent || "").toLowerCase() !== target) return false;
    }
    return true;
  });

  if (voiceCount) {
    voiceCount.textContent =
      voices.length > 0 ? `Showing ${filtered.length} of ${voices.length} voices` : "";
  }

  voiceList.innerHTML = "";
  if (filtered.length === 0 && voices.length > 0) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.textContent = "No voices match your search or filter.";
    voiceList.appendChild(empty);
    return;
  }

  for (const v of filtered) {
    const isDefault = v.id === defaultVoice;
    const card = document.createElement("div");
    card.className = `voice-card${isDefault ? " is-default" : ""}`;
    card.setAttribute("role", "listitem");

    const info = document.createElement("div");
    info.className = "info";
    const nameEl = document.createElement("div");
    nameEl.className = "name";
    nameEl.textContent = isDefault ? `${v.name} (Default)` : v.name;
    const detailEl = document.createElement("div");
    detailEl.className = "detail";
    detailEl.textContent = `${v.accent} ${v.gender} \u2014 ${v.style}`;
    info.appendChild(nameEl);
    info.appendChild(detailEl);

    const actions = document.createElement("div");
    actions.className = "voice-actions";

    const useBtn = document.createElement("button");
    useBtn.type = "button";
    useBtn.className = "set-default-btn";
    useBtn.textContent = isDefault ? "Active" : "Use";
    useBtn.disabled = isDefault;
    useBtn.setAttribute("aria-label", `Set ${v.name} as default voice`);
    useBtn.addEventListener("click", () => {
      vscode.postMessage({ type: "selectDefaultVoice", voiceId: v.id, voiceName: v.name });
    });

    const previewBtn = document.createElement("button");
    previewBtn.type = "button";
    previewBtn.className = "preview-btn";
    previewBtn.textContent = "Preview";
    previewBtn.setAttribute("aria-label", `Preview voice ${v.name}`);
    previewBtn.addEventListener("click", () => {
      vscode.postMessage({ type: "preview", voiceId: v.id, voiceName: v.name });
      announce(`Previewing ${v.name}.`);
    });

    actions.appendChild(useBtn);
    actions.appendChild(previewBtn);

    card.appendChild(info);
    card.appendChild(actions);
    voiceList.appendChild(card);
  }
}

function updateCastPanel() {
  if (!castPanel) return;
  const script = dialogueScript?.value || "";
  const speakers = [
    ...new Set(
      script
        .split("\n")
        .map((line) => line.match(/^([^:]+):/)?.[1]?.trim())
        .filter(Boolean),
    ),
  ];

  castPanel.innerHTML = "";
  if (speakers.length === 0) {
    return;
  }

  const heading = document.createElement("div");
  heading.className = "cast-panel-heading";
  heading.textContent = "Cast Assignment";
  castPanel.appendChild(heading);

  for (const speaker of speakers) {
    const row = document.createElement("div");
    row.className = "cast-row";

    const selectId = `cast-${speaker.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
    const label = document.createElement("label");
    label.className = "speaker-name";
    label.htmlFor = selectId;
    label.textContent = speaker;

    const select = document.createElement("select");
    select.id = selectId;
    select.dataset.speaker = speaker;
    select.setAttribute("aria-label", `Voice for speaker ${speaker}`);

    const defaultOpt = document.createElement("option");
    defaultOpt.value = "";
    defaultOpt.textContent = "(auto)";
    select.appendChild(defaultOpt);

    for (const v of voices) {
      const opt = document.createElement("option");
      opt.value = v.id;
      opt.textContent = `${v.name} (${v.accent} ${v.gender})`;
      select.appendChild(opt);
    }

    row.appendChild(label);
    row.appendChild(select);
    castPanel.appendChild(row);
  }
}

/** @returns {Record<string, string>} */
function getCastAssignments() {
  /** @type {Record<string, string>} */
  const cast = {};
  castPanel?.querySelectorAll("select")?.forEach((sel) => {
    const speaker = sel.dataset.speaker;
    if (speaker && sel.value) {
      cast[speaker] = sel.value;
    }
  });
  return cast;
}

/**
 * Render an accessible banner in the Speak tab (setup or Workspace Trust).
 * @param {string} iconGlyph
 * @param {string} message
 * @param {string} buttonLabel
 * @param {string} messageType
 */
function renderSpeakBanner(iconGlyph, message, buttonLabel, messageType) {
  const speakTab = document.getElementById("tab-speak");
  if (!speakTab) return;
  clearSpeakBanner();

  const banner = document.createElement("div");
  banner.className = "setup-banner";
  banner.setAttribute("role", "alert");

  const icon = document.createElement("div");
  icon.className = "setup-icon";
  icon.setAttribute("aria-hidden", "true");
  icon.textContent = iconGlyph;

  const text = document.createElement("div");
  text.className = "setup-text";
  text.textContent = message;

  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "setup-action";
  btn.textContent = buttonLabel;
  btn.addEventListener("click", () => {
    vscode.postMessage({ type: messageType });
  });

  banner.appendChild(icon);
  banner.appendChild(text);
  banner.appendChild(btn);
  speakTab.insertBefore(banner, speakTab.firstChild);
}

/**
 * @param {string} message
 * @param {string} backend
 */
function handleSetup(message, backend) {
  if (statusChip) {
    statusChip.textContent = "Setup Required";
    statusChip.className = "status-chip setup";
  }
  if (speakBtn) speakBtn.disabled = true;
  if (dialoguePlayBtn) dialoguePlayBtn.disabled = true;
  if (dialogueExportBtn) dialogueExportBtn.disabled = true;

  const actionLabel = backend === "http" ? "Set API Key (SecretStorage)" : "Open Settings";
  const actionType = backend === "http" ? "setApiKey" : "openSettings";
  renderSpeakBanner("\u2699", message || "TTS backend setup required", actionLabel, actionType);
}

/**
 * @param {string} message
 */
function handleUntrusted(message) {
  if (statusChip) {
    statusChip.textContent = "Restricted (Untrusted Workspace)";
    statusChip.className = "status-chip setup";
  }
  if (speakBtn) speakBtn.disabled = true;
  if (dialoguePlayBtn) dialoguePlayBtn.disabled = true;
  if (dialogueExportBtn) dialogueExportBtn.disabled = true;

  renderSpeakBanner(
    "\uD83D\uDD12",
    message || "Grant Workspace Trust to enable local TTS synthesis.",
    "Manage Workspace Trust",
    "manageTrust",
  );
}

/** @returns {Record<string, typeof voices>} */
function groupVoicesByLanguage() {
  /** @type {Record<string, typeof voices>} */
  const groups = {};
  for (const v of voices) {
    const lang = v.language || v.accent || "Other";
    if (!groups[lang]) groups[lang] = [];
    groups[lang].push(v);
  }
  return groups;
}
