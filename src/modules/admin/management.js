const routeId = encodeURIComponent;
const localDate = (date) => (date ? new Date(date).toLocaleString() : "Never");
let administrator;
let coverVersion = Date.now();

function definitions(id, entries) {
  $(id).replaceChildren(
    ...entries.flatMap(([label, value]) => [
      node("dt", "", label),
      node("dd", "", value),
    ]),
  );
}

function record(
  title,
  subtitle,
  controls = [],
  { selected = false, onClick, badge, prefix, thumb } = {},
) {
  const item = node("li", "record");
  if (selected) item.classList.add("is-selected");
  if (onClick) {
    item.classList.add("is-clickable");
    item.addEventListener("click", (event) => {
      if (event.target.closest("button, a, input, select")) return;
      onClick();
    });
  }
  const label = node("div", "record-label");
  if (prefix) label.append(prefix);
  label.append(node("strong", "", title));
  if (badge) label.append(" ", badge);
  if (subtitle) label.append(node("p", "muted", subtitle));
  const actions = node("div", "toolbar");
  actions.append(...controls);
  if (thumb) {
    const media = node("div", "record-media");
    media.append(thumb, label);
    item.append(media, actions);
  } else {
    item.append(label, actions);
  }
  return item;
}

function showRecords(id, records, empty) {
  $(id).replaceChildren(
    ...(records.length ? records : [node("li", "empty muted", empty)]),
  );
}

function confirmAction(title, description) {
  const dialog = $("confirm-dialog");
  $("confirm-title").textContent = title;
  $("confirm-copy").textContent = description;
  dialog.returnValue = "";
  dialog.removeAttribute("data-closing");
  return new Promise((resolve) => {
    dialog.addEventListener(
      "close",
      () => resolve(dialog.returnValue === "confirm"),
      { once: true },
    );
    dialog.showModal();
  });
}

const confirmForm = $("confirm-dialog")?.querySelector("form[method='dialog']");
confirmForm?.addEventListener("submit", (event) => {
  event.preventDefault();
  void closeTopLayer($("confirm-dialog"), event.submitter?.value || "cancel");
});

const trackToolsCloseForm = $("track-tools")?.querySelector(
  "form[method='dialog']",
);
trackToolsCloseForm?.addEventListener("submit", (event) => {
  event.preventDefault();
  void closeTopLayer($("track-tools"), "");
});

async function action(control, feedbackId, operation, success) {
  setBusy(control, true);
  feedback(feedbackId);
  try {
    const result = await operation();
    if (success) feedback(feedbackId, success);
    return result;
  } catch (error) {
    feedback(feedbackId, error.message, true);
    return undefined;
  } finally {
    setBusy(control, false);
  }
}

function onForm(id, callback) {
  $(id)?.addEventListener("submit", (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    for (const [key, value] of data.entries()) {
      if (value instanceof File && !value.name) data.delete(key);
    }
    void callback(form, event.submitter, data);
  });
}

let overviewPollTimer = null;

function stopOverviewPolling() {
  if (overviewPollTimer !== null) {
    clearTimeout(overviewPollTimer);
    overviewPollTimer = null;
  }
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 MB";
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatUptime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return "—";
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

async function loadOverview({ silent = false } = {}) {
  stopOverviewPolling();
  const refreshBtn = $("refresh-overview");
  if (!silent) setBusy(refreshBtn, true);
  try {
    const [result, pipeline] = await Promise.all([
      api("/overview"),
      api("/pipeline").catch(() => null),
    ]);
    if (currentPage !== "overview" || !signedIn) return;

    const importTotal = (state) =>
      result.imports.find((entry) => entry.state === state)?.total ?? 0;
    const activeImports = importTotal("running") + importTotal("cancelling");
    const failedImports = importTotal("failed");
    const completedImports = importTotal("complete");

    const kpis = [
      {
        label: "Tracks",
        value: String(result.tracks ?? 0),
        denom: formatBytes(result.totalBytes),
        sub: `${result.variants ?? 0} transcoded ${result.variants === 1 ? "variant" : "variants"}`,
        href: "/admin/library",
        tone: "is-accent",
      },
      {
        label: "Lyrics",
        value: String(result.lyricsCount ?? 0),
        denom: `/ ${result.tracks ?? 0} tracks`,
        sub: "Tracks with lyrics",
        href: "/admin/pipeline",
        tone: "",
      },
      {
        label: "Playlists",
        value: String(result.playlists ?? 0),
        denom: `${result.users ?? 0} ${result.users === 1 ? "user" : "users"}`,
        sub: "Collections & accounts",
        href: "/admin/playlists",
        tone: "",
      },
      {
        label: "Imports",
        value: activeImports > 0 ? String(activeImports) : String(completedImports),
        denom: activeImports > 0 ? "active" : "completed",
        sub:
          failedImports > 0
            ? `${failedImports} failed`
            : activeImports > 0
              ? "Importing now"
              : "No active imports",
        href: "/admin/imports",
        tone: "is-stone",
      },
    ];

    $("overview-totals").replaceChildren(
      ...kpis.map((item) => {
        const card = node("a", `kpi-card ${item.tone}`.trim());
        card.href = item.href;
        const head = node("div", "kpi-head");
        head.append(
          node("span", "kpi-label", item.label),
          node("span", "kpi-arrow", "↗"),
        );
        const metricRow = node("div", "kpi-metric-row");
        metricRow.append(
          node("span", "kpi-value", item.value),
          node("span", "kpi-denom", item.denom),
        );
        card.append(head, metricRow, node("span", "kpi-sub", item.sub));
        return card;
      }),
    );

    const strip = $("overview-runtime-strip");
    if (strip) {
      strip.textContent = `Uptime ${formatUptime(result.uptimeSeconds)} · ${result.memoryMb ?? 0} MB RAM`;
    }

    const pipeList = $("overview-pipeline-list");
    if (pipeList && pipeline?.stages) {
      pipeList.replaceChildren(
        ...pipeline.stages.map((stage) => {
          const pct = stageProgressPct(
            stage,
            pipeline.totalTracks ?? 0,
            pipeline.radio,
          );
          const state = stageStateInfo(stage);
          const row = node("div", "overview-row");
          const top = node("div", "overview-row-top");
          top.append(
            node("span", "", stage.label || stage.name),
            node(
              "span",
              "overview-row-meta",
              `${state.label} · ${stageCardSummary(stage, pipeline.radio)}`,
            ),
          );
          const bar = node("div", "pipeline-card-bar");
          const fill = node("div", "pipeline-card-fill");
          fill.style.width = `${pct}%`;
          bar.append(fill);
          row.append(top, bar);
          return row;
        }),
      );
    }

    const recentList = $("overview-recent-imports");
    const emptyEl = $("overview-imports-empty");
    const recent = result.recentImports ?? [];
    if (recentList && emptyEl) {
      emptyEl.hidden = recent.length > 0;
      recentList.replaceChildren(
        ...recent.map((entry) => {
          const li = node("li", "record-item");
          const info = node("div", "record-info");
          info.append(
            node("strong", "", entry.label),
            node(
              "span",
              "muted",
              `${entry.source} · ${entry.message || entry.state}`,
            ),
          );
          const badge = node(
            "span",
            `badge ${entry.state === "running" ? "is-accent" : ""}`.trim(),
            importStates[entry.state] || entry.state,
          );
          li.append(info, badge);
          return li;
        }),
      );
    }

    const pipelineActive = (pipeline?.stages ?? []).some(
      (s) => (s.jobs?.running ?? 0) > 0 || (s.jobs?.pending ?? 0) > 0,
    );
    const delay = activeImports > 0 || pipelineActive ? 3000 : 10000;
    overviewPollTimer = setTimeout(() => {
      if (currentPage === "overview" && signedIn && !document.hidden) {
        void loadOverview({ silent: true });
        void loadHealth();
      }
    }, delay);
  } catch (error) {
    if (!silent) {
      $("overview-totals").replaceChildren(
        node("p", "feedback error", error.message),
      );
    }
  } finally {
    if (!silent) setBusy(refreshBtn, false);
  }
}

$("refresh-overview")?.addEventListener("click", () => {
  void loadOverview();
  void loadHealth();
});

let lastPipelineData = null;
let openPipelineStageName = null;
let pipelinePollTimer = null;

function stopPipelinePolling() {
  if (pipelinePollTimer !== null) {
    clearTimeout(pipelinePollTimer);
    pipelinePollTimer = null;
  }
}

function schedulePipelinePoll() {
  stopPipelinePolling();
  if (currentPage !== "pipeline" || !signedIn) return;
  const stages = lastPipelineData?.stages ?? [];
  const active = stages.some(
    (s) => (s.jobs?.running ?? 0) > 0 || (s.jobs?.pending ?? 0) > 0,
  );
  pipelinePollTimer = setTimeout(() => {
    void loadPipelineStatus({ silent: true });
  }, active ? 2500 : 10000);
}

async function loadPipelinePage() {
  stopPipelinePolling();
  await Promise.all([loadPipelineStatus(), loadServerSettings()]);
  schedulePipelinePoll();
}

async function loadSystem() {
  await Promise.all([loadRuntimeDetails(), loadServerSettings()]);
}

async function loadRuntimeDetails() {
  const result = await action(null, "system-feedback", () => api("/system"));
  if (!result) return;
  const hours = Math.floor(result.uptime / 3600);
  const minutes = Math.floor(result.uptime / 60) % 60;
  definitions("system-details", [
    ["Runtime", result.runtime],
    ["Environment", result.environment],
    ["API worker uptime", `${hours}h ${minutes}m`],
    ["Worker mode", result.multiworker ? "Multiple workers" : "Single worker"],
    ["Audio upload limit", `${result.uploadLimitMb} MB`],
    ["Cover upload limit", `${result.imageLimitMb} MB`],
  ]);
}

const STAGE_CONFIG_IDS = {
  transcode: "pipeline-transcode-config",
  loudness_normalize: "pipeline-loudness-config",
  lyrics_fetch: "pipeline-lyrics-config",
  radio_index: "radio-stage-config",
};

const STAGE_META = {
  transcode: {
    tabId: "tab-pipeline-transcode",
    reprocessLabel: "Retranscode all",
    reprocessPath: "/pipeline/transcode/retranscode",
    reprocessTitle: "Retranscode all tracks?",
    reprocessCopy:
      "This removes existing transcoded variants and re-runs the transcode pipeline for every track.",
    reprocessMsg: "Retranscode queued.",
    retryPath: "/pipeline/transcode/retry-failed",
  },
  loudness_normalize: {
    tabId: "tab-pipeline-loudness",
    reprocessLabel: "Renormalize all",
    reprocessPath: "/pipeline/loudness_normalize/reprocess",
    reprocessTitle: "Renormalize all tracks?",
    reprocessCopy:
      "This clears saved loudness data and re-runs loudness normalization for every track.",
    reprocessMsg: "Loudness renormalization queued.",
    retryPath: "/pipeline/loudness_normalize/retry-failed",
  },
  lyrics_fetch: {
    tabId: "tab-pipeline-lyrics",
    reprocessLabel: "Re-fetch all",
    reprocessPath: "/pipeline/lyrics_fetch/reprocess",
    reprocessTitle: "Re-fetch lyrics for all tracks?",
    reprocessCopy:
      "This clears cached lyrics and re-runs lyrics search and embedding for every track.",
    reprocessMsg: "Lyrics re-fetch queued.",
    retryPath: "/pipeline/lyrics_fetch/retry-failed",
  },
  radio_index: {
    tabId: "tab-pipeline-radio",
    reprocessLabel: "Reindex all",
    reprocessPath: "/radio/reindex",
    reprocessTitle: "Reindex all Song Radio tracks?",
    reprocessCopy:
      "This clears existing embeddings for the active model and re-analyzes every track in the background.",
    reprocessMsg: "Full Song Radio reindex queued.",
    retryPath: "/radio/retry-failed",
  },
};

function syncStageConfigVisibility(stageName, enabled) {
  const config = $(STAGE_CONFIG_IDS[stageName]);
  if (!config) return;
  config.hidden = !enabled;
  config.disabled = !enabled;
  if (stageName === "transcode" || stageName === "lyrics_fetch") {
    syncConditionalPipelineFields(config);
  }
}

for (const toggle of document.querySelectorAll("[data-stage-toggle]")) {
  toggle.addEventListener("change", async (event) => {
    const input = event.currentTarget;
    const stageName = input.dataset.stageToggle;
    const enabled = input.checked;
    const feedbackId = `pipeline-toggle-${stageName}-feedback`;
    syncStageConfigVisibility(stageName, enabled);
    const result = await action(input, feedbackId, () =>
      api(`/pipeline/${stageName}/toggle`, {
        method: "POST",
        body: { enabled },
      }),
    );
    if (!result) {
      input.checked = !enabled;
      syncStageConfigVisibility(stageName, !enabled);
      return;
    }
    feedback(feedbackId, enabled ? "Enabled." : "Disabled.");
    await Promise.all([loadPipelineStatus(), loadHealth()]);
  });
}

$("pipeline-transcode-form")?.addEventListener("change", () => {
  syncConditionalPipelineFields($("pipeline-transcode-form"));
});
$("pipeline-lyrics-form")?.addEventListener("change", () => {
  syncConditionalPipelineFields($("pipeline-lyrics-form"));
});

function stageCardSummary(stage, radio) {
  const c = stage.jobs ?? { pending: 0, running: 0, completed: 0, failed: 0 };
  if (c.running > 0) {
    return `${c.running} running · ${c.pending} pending`;
  }
  if (c.pending > 0) {
    return `${c.pending} pending · ${c.completed} done`;
  }
  if (c.failed > 0) {
    return `${c.failed} failed · ${c.completed} done`;
  }
  if (stage.name === "radio_index" && radio) {
    return `${radio.indexedCount} / ${radio.totalCount} indexed`;
  }
  if (!stage.enabled) return "Turned off";
  return c.completed > 0 ? `${c.completed} completed` : "Ready";
}

function stageProgressPct(stage, totalTracks, radio) {
  if (stage.name === "radio_index" && radio) {
    return radio.totalCount > 0
      ? Math.round((radio.indexedCount / radio.totalCount) * 100)
      : 100;
  }
  const c = stage.jobs ?? { pending: 0, running: 0, completed: 0, failed: 0 };
  const total = Math.max(
    totalTracks || 0,
    c.completed + c.pending + c.running + c.failed,
  );
  if (total === 0) return stage.enabled ? 100 : 0;
  return Math.min(100, Math.round((c.completed / total) * 100));
}

function stageStateInfo(stage) {
  const c = stage.jobs ?? { pending: 0, running: 0, completed: 0, failed: 0 };
  if (c.running > 0) return { label: "Running", cls: "is-running" };
  if (c.pending > 0) return { label: "Queued", cls: "is-running" };
  if (c.failed > 0) return { label: `${c.failed} failed`, cls: "is-problem" };
  if (!stage.enabled) return { label: "Off", cls: "is-off" };
  return { label: "Idle", cls: "" };
}

function renderPipelineOverview(data) {
  const grid = $("pipeline-overview-grid");
  if (!grid || !data?.stages) return;
  const totalTracks = data.totalTracks ?? 0;
  const radio = data.radio;

  grid.replaceChildren(
    ...data.stages.map((stage) => {
      const state = stageStateInfo(stage);
      const pct = stageProgressPct(stage, totalTracks, radio);
      const card = document.createElement("button");
      card.type = "button";
      card.className = `pipeline-card${state.cls ? ` ${state.cls}` : ""}`;
      card.addEventListener("click", () => openPipelineStageDialog(stage.name));

      const top = node("div", "pipeline-card-top");
      top.append(
        node("span", "pipeline-card-name", stage.label || stage.name),
        node("span", `pipeline-card-state ${state.cls}`, state.label),
      );

      const bar = node("div", "pipeline-card-bar");
      const fill = node("div", "pipeline-card-fill");
      fill.style.width = `${pct}%`;
      bar.append(fill);

      const summary = node(
        "div",
        "pipeline-card-summary",
        stageCardSummary(stage, radio),
      );

      const foot = node("div", "pipeline-card-foot");
      foot.append(node("span", "", `${pct}%`), node("span", "", "Details →"));

      card.append(top, bar, summary, foot);
      return card;
    }),
  );
}

function renderPipelineStageDialog(stageName) {
  const data = lastPipelineData;
  const stage = data?.stages?.find((s) => s.name === stageName);
  if (!stage) return;

  const meta = STAGE_META[stageName];
  const c = stage.jobs ?? { pending: 0, running: 0, completed: 0, failed: 0 };
  const pct = stageProgressPct(stage, data.totalTracks ?? 0, data.radio);

  $("pipeline-dialog-title").textContent = stage.label || stage.name;
  $("pipeline-dialog-progress").value = pct;
  $("pipeline-dialog-pct").textContent = `${pct}%`;

  const rows = [
    ["Status", stage.enabled ? "Enabled" : "Disabled"],
    ["Running", String(c.running)],
    ["Pending", String(c.pending)],
    ["Completed", String(c.completed)],
    ["Failed", String(c.failed)],
  ];
  if (stageName === "radio_index" && data.radio) {
    rows.push(
      ["Model", `${data.radio.model} (${data.radio.dim}d)`],
      ["Indexed", `${data.radio.indexedCount} / ${data.radio.totalCount}`],
      ["Slice length", `${data.radio.sliceSeconds}s`],
      ["Analysis version", `v${data.radio.analysisVersion}`],
    );
  }
  definitions("pipeline-dialog-details", rows);

  const retryBtn = $("pipeline-dialog-retry");
  if (retryBtn) retryBtn.hidden = !(c.failed > 0);

  const reprocessBtn = $("pipeline-dialog-reprocess");
  if (reprocessBtn && meta) {
    reprocessBtn.textContent = meta.reprocessLabel;
    reprocessBtn.hidden = false;
  }

  const jobs = stage.recentJobs ?? [];
  const jobsWrap = $("pipeline-dialog-jobs-wrap");
  const jobsList = $("pipeline-dialog-jobs");
  if (jobsWrap && jobsList) {
    jobsWrap.hidden = jobs.length === 0;
    jobsList.replaceChildren(
      ...jobs.map((job) => {
        const li = node("li", "record-item");
        const info = node("div", "record-info");
        info.append(
          node(
            "strong",
            "",
            job.title || job.filename || job.audioFileId,
          ),
          node(
            "span",
            "muted",
            `${job.status} · attempt ${job.attempts}/${job.maxAttempts}`,
          ),
        );
        if (job.lastError) {
          info.append(node("span", "pipeline-job-error", job.lastError));
        }
        li.append(info);
        return li;
      }),
    );
  }
}

function openPipelineStageDialog(stageName) {
  openPipelineStageName = stageName;
  feedback("pipeline-dialog-feedback");
  renderPipelineStageDialog(stageName);
  const dialog = $("pipeline-stage-dialog");
  dialog.removeAttribute("data-closing");
  dialog.showModal();
}

$("pipeline-stage-dialog")?.addEventListener("close", () => {
  openPipelineStageName = null;
});

$("pipeline-dialog-refresh")?.addEventListener("click", (event) => {
  void action(event.currentTarget, "pipeline-dialog-feedback", () =>
    loadPipelineStatus(),
  );
});

$("pipeline-dialog-retry")?.addEventListener("click", async (event) => {
  const stageName = openPipelineStageName;
  const meta = stageName && STAGE_META[stageName];
  if (!meta) return;
  const res = await action(
    event.currentTarget,
    "pipeline-dialog-feedback",
    () => api(meta.retryPath, { method: "POST" }),
  );
  if (res) {
    feedback(
      "pipeline-dialog-feedback",
      `Re-queued ${res.retried} failed ${res.retried === 1 ? "job" : "jobs"}.`,
    );
    await loadPipelineStatus();
  }
});

$("pipeline-dialog-reprocess")?.addEventListener("click", async (event) => {
  const stageName = openPipelineStageName;
  const meta = stageName && STAGE_META[stageName];
  if (!meta) return;
  const control = event.currentTarget;
  if (!(await confirmAction(meta.reprocessTitle, meta.reprocessCopy))) {
    return;
  }
  const res = await action(
    control,
    "pipeline-dialog-feedback",
    () => api(meta.reprocessPath, { method: "POST" }),
    meta.reprocessMsg,
  );
  if (res) {
    await Promise.all([loadPipelineStatus(), loadHealth()]);
  }
});

$("pipeline-dialog-configure")?.addEventListener("click", () => {
  const stageName = openPipelineStageName;
  const meta = stageName && STAGE_META[stageName];
  if (meta?.tabId) activateTab(meta.tabId);
  void closeTopLayer($("pipeline-stage-dialog"));
});

async function loadPipelineStatus({ silent = false } = {}) {
  let result;
  if (silent) {
    try {
      result = await api("/pipeline");
    } catch {
      schedulePipelinePoll();
      return;
    }
  } else {
    result = await action(null, "pipeline-dialog-feedback", () =>
      api("/pipeline"),
    );
  }
  if (!result?.stages) return;
  lastPipelineData = result;
  renderPipelineOverview(result);
  if (openPipelineStageName && $("pipeline-stage-dialog")?.open) {
    renderPipelineStageDialog(openPipelineStageName);
  }
  schedulePipelinePoll();
}

async function loadServerSettings() {
  const result = await action(null, "server-settings-feedback", () =>
    api("/settings"),
  );
  if (!result?.settings) return;
  const s = result.settings;
  for (const formId of [
    "pipeline-transcode-form",
    "pipeline-loudness-form",
    "pipeline-lyrics-form",
    "radio-settings-form",
    "server-settings-form",
  ]) {
    const form = $(formId);
    if (!form) continue;
    for (const [key, value] of Object.entries(s)) {
      const field = form.elements[key];
      if (!field) continue;
      if (field.type === "checkbox") field.checked = Boolean(value);
      else field.value = value ?? "";
    }
  }
  const enabledStages = new Set(s.pipelineEnabledStages ?? []);
  for (const toggle of document.querySelectorAll("[data-stage-toggle]")) {
    const stageName = toggle.dataset.stageToggle;
    const enabled = enabledStages.has(stageName);
    toggle.checked = enabled;
    syncStageConfigVisibility(stageName, enabled);
  }
  setTranscodeTargets($("pipeline-transcode-form"), s.transcodeTargets);
  setLyricsProviders($("pipeline-lyrics-form"), s.lyricsProviders);
  syncConditionalPipelineFields($("pipeline-transcode-form"));
  syncConditionalPipelineFields($("pipeline-lyrics-form"));
}

onForm("pipeline-transcode-form", async (form, control) => {
  const el = form.elements;
  const payload = {
    transcodeMode: el.transcodeMode.value,
    transcodeTargets: readTranscodeTargets(form),
    transcodeRule: el.transcodeRule.value,
    transcodeSourceFormats: el.transcodeSourceFormats.value.trim(),
  };
  if (el.transcodeMinBitrateKbps.value) {
    payload.transcodeMinBitrateKbps = Number(el.transcodeMinBitrateKbps.value);
  }
  const result = await action(
    control,
    "pipeline-transcode-feedback",
    () => api("/settings", { method: "PUT", body: payload }),
    "Transcode settings saved.",
  );
  if (result) await loadPipelineStatus();
});

onForm("pipeline-loudness-form", async (form, control) => {
  const el = form.elements;
  const payload = {
    loudnessMode: el.loudnessMode.value,
    loudnessTargetLufs: Number(el.loudnessTargetLufs.value),
    loudnessTruePeak: Number(el.loudnessTruePeak.value),
    loudnessLra: Number(el.loudnessLra.value),
  };
  const result = await action(
    control,
    "pipeline-loudness-feedback",
    () => api("/settings", { method: "PUT", body: payload }),
    "Loudness settings saved.",
  );
  if (result) await loadPipelineStatus();
});

onForm("pipeline-lyrics-form", async (form, control) => {
  const el = form.elements;
  const payload = {
    lyricsProviders: readLyricsProviders(form),
    lyricsEmbedInFile: el.lyricsEmbedInFile.checked,
  };
  const result = await action(
    control,
    "pipeline-lyrics-feedback",
    () => api("/settings", { method: "PUT", body: payload }),
    "Lyrics settings saved.",
  );
  if (result) await loadPipelineStatus();
});

onForm("radio-settings-form", async (form, control) => {
  const el = form.elements;
  const payload = {
    radioModel: el.radioModel.value,
    radioSliceSeconds: Number(el.radioSliceSeconds.value),
    radioMmrLambda: Number(el.radioMmrLambda.value),
    radioTemperature: Number(el.radioTemperature.value),
    radioTopK: Number(el.radioTopK.value),
    radioArtistCooldown: Number(el.radioArtistCooldown.value),
    radioAlbumCooldown: Number(el.radioAlbumCooldown.value),
    radioSweepIntervalMs: Number(el.radioSweepIntervalMs.value),
    radioMaxCandidates: Number(el.radioMaxCandidates.value),
  };

  const result = await action(
    control,
    "radio-settings-feedback",
    () => api("/settings", { method: "PUT", body: payload }),
    "Song Radio settings saved.",
  );
  if (result) {
    await Promise.all([loadPipelineStatus(), loadHealth()]);
  }
});

onForm("server-settings-form", async (form, control) => {
  const el = form.elements;
  const payload = {
    corsOrigin: el.corsOrigin.value.trim(),
    ytdlpServiceUrl: el.ytdlpServiceUrl.value.trim(),
    maxFileSizeMb: Number(el.maxFileSizeMb.value),
    maxImageSizeMb: Number(el.maxImageSizeMb.value),
    tidalProxyListUrl: el.tidalProxyListUrl.value.trim(),
    youtubeApiKey: el.youtubeApiKey.value.trim(),
    betterLyricsApiKey: el.betterLyricsApiKey.value.trim(),
    lrcRedContactEmail: el.lrcRedContactEmail.value.trim(),
    capRegistration: Boolean(el.capRegistration?.checked),
    capPasswordChange: Boolean(el.capPasswordChange?.checked),
    capRadio: Boolean(el.capRadio?.checked),
    capLyrics: Boolean(el.capLyrics?.checked),
    capPlaylists: Boolean(el.capPlaylists?.checked),
    capFileUploads: Boolean(el.capFileUploads?.checked),
    capFileUploadsRequireAdmin: Boolean(el.capFileUploadsRequireAdmin?.checked),
    capTrackDelete: Boolean(el.capTrackDelete?.checked),
    capSettingsSync: Boolean(el.capSettingsSync?.checked),
    capYoutubeProvider: Boolean(el.capYoutubeProvider?.checked),
    capTidalProvider: Boolean(el.capTidalProvider?.checked),
  };

  const result = await action(
    control,
    "server-settings-feedback",
    () => api("/settings", { method: "PUT", body: payload }),
    "Server settings saved.",
  );
  if (result) {
    await Promise.all([loadRuntimeDetails(), loadHealth()]);
  }
});

let toolTrack;
let loadedLyricsTrackId = null;

function formatLyricsSourceLabel(source) {
  switch (source) {
    case "embedded":
      return "Embedded in file";
    case "lrc-red":
      return "LRC.Red";
    case "betterlyrics":
      return "Better Lyrics";
    case "lrclib":
      return "LRCLIB";
    default:
      return "—";
  }
}

function formatLyricsTimestamp(ms) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const m = String(Math.floor(totalSec / 60)).padStart(2, "0");
  const s = String(totalSec % 60).padStart(2, "0");
  return `[${m}:${s}]`;
}

async function openTrackTools(track, initialTab = "overview") {
  toolTrack = track;
  loadedLyricsTrackId = null;
  feedback("track-tools-feedback");
  $("track-tools-title").textContent = track.displayTitle;
  renderThumb(
    $("track-tools-cover"),
    track.hasCover
      ? `/admin/api/tracks/${routeId(track.id)}/cover?v=${coverVersion}`
      : null,
  );
  $("track-download").href = `/admin/api/tracks/${routeId(track.id)}/download`;
  $("track-lyrics-text").hidden = true;
  $("track-lyrics-meta").hidden = true;
  $("track-formats-section").hidden = true;
  $("track-formats-list").replaceChildren();
  activateTab(initialTab === "lyrics" ? "tab-track-lyrics" : "tab-track-overview");
  definitions("track-details", [["Status", "Loading details…"]]);
  $("track-access-list").replaceChildren();
  $("track-access-form").hidden = true;
  const dialog = $("track-tools");
  dialog.removeAttribute("data-closing");
  dialog.showModal();
  const tasks = [
    refreshTrackDetails(track.id),
    refreshTrackAccess(track.id),
  ];
  if (initialTab === "lyrics") {
    tasks.push(loadTrackLyrics(false));
  }
  await Promise.all(tasks);
}

async function refreshTrackAccess(id) {
  const path = `/tracks/${routeId(id)}/access`;
  const result = await action(null, "track-tools-feedback", () =>
    Promise.all([api(path), api("/users")]),
  );
  if (!result || id !== toolTrack.id) return;
  const [access, accounts] = result;
  showRecords(
    "track-access-list",
    access.map((user) =>
      record(user.username, null, [
        button("Remove", "danger-quiet", async (event) => {
          const control = event.currentTarget;
          if (
            !(await confirmAction(
              "Remove library access?",
              "This also removes the track from this user's playlists.",
            ))
          )
            return;
          const result = await action(control, "track-tools-feedback", () =>
            api(`${path}/${routeId(user.id)}`, { method: "DELETE" }),
          );
          if (result) await refreshTrackAccess(id);
        }),
      ]),
    ),
    "This track is absent from all user libraries.",
  );
  const included = new Set(access.map((user) => user.id));
  const choices = accounts.filter((user) => !included.has(user.id));
  $("track-access-form").hidden = choices.length === 0;
  $("track-access-form").elements.userId.replaceChildren(
    ...choices.map((user) => new Option(user.username, user.id)),
  );
}

onForm("track-access-form", async (_form, control, data) => {
  const id = toolTrack.id;
  const result = await action(control, "track-tools-feedback", () =>
    api(`/tracks/${routeId(id)}/access/${routeId(data.get("userId"))}`, {
      method: "PUT",
    }),
  );
  if (result) await refreshTrackAccess(id);
});

onForm("provider-search", async (_form, control, data) => {
  const source = data.get("source");
  const result = await action(control, "import-feedback", () =>
    api(
      `/imports/search?${new URLSearchParams({ source, q: data.get("q").trim() })}`,
    ),
  );
  if (!result) return;
  showRecords(
    "provider-results",
    result.map((track) =>
      record(track.title, track.artist, [
        button("Import", "secondary", (event) => {
          void startImport(
            "/imports/link",
            { source, url: track.url },
            event.currentTarget,
          );
        }),
      ]),
    ),
    "No matching tracks.",
  );
});

async function refreshTrackDetails(id) {
  const result = await action(null, "track-tools-feedback", () =>
    api(`/tracks/${routeId(id)}`),
  );
  if (!result || id !== toolTrack.id) return;
  const meta = result.metadata || {};
  $("track-tools-title").textContent = meta.title || result.filename;
  const source = result.tidalId ? "TIDAL" : result.youtubeId ? "YouTube" : "Upload";
  const trackNum = meta.trackNumber
    ? meta.totalTracks
      ? `${meta.trackNumber}/${meta.totalTracks}`
      : String(meta.trackNumber)
    : "—";
  const discNum = meta.discNumber
    ? meta.totalDiscs
      ? `${meta.discNumber}/${meta.totalDiscs}`
      : String(meta.discNumber)
    : null;
  const qualityParts = [
    meta.bitDepth ? `${meta.bitDepth}-bit` : null,
    meta.sampleRate ? `${meta.sampleRate} Hz` : null,
    meta.bitrate ? `${Math.round(meta.bitrate / 1000)} kbps` : null,
    meta.channels ? `${meta.channels} ch` : null,
  ].filter(Boolean);

  definitions("track-details", [
    ["Artist", meta.artist || "—"],
    ["Album", meta.album || "—"],
    ["Album artist", meta.albumArtist || "—"],
    ["Year", meta.year ? String(meta.year) : "—"],
    ["Track / Disc", discNum ? `${trackNum} (Disc ${discNum})` : trackNum],
    ["Genres", meta.genre?.length ? meta.genre.join(", ") : "—"],
    [
      "Predicted genres",
      meta.predictedGenres?.length ? meta.predictedGenres.join(", ") : "—",
    ],
    ["ISRC", result.isrc || meta.isrc || "—"],
    ["Source", source],
    ["Duration", formatDuration(meta.duration)],
    [
      "Format / Codec",
      [meta.format, meta.codec, meta.lossless ? "Lossless" : null]
        .filter(Boolean)
        .join(" · ") || "—",
    ],
    ["Quality", qualityParts.length ? qualityParts.join(" · ") : "—"],
    ["File size", `${(result.size / 1048576).toFixed(2)} MB`],
    ["Uploaded", localDate(result.uploadedAt)],
  ]);

  const variants = Array.isArray(result.variants) ? result.variants : [];
  const formatsList = $("track-formats-list");
  const formatsSection = $("track-formats-section");
  if (formatsList && formatsSection) {
    const items = [
      {
        label: (meta.format || result.filename.split(".").pop() || "Original").toUpperCase(),
        badge: "Original",
        formatParam: "",
        detail: [
          meta.codec,
          meta.bitrate ? `${Math.round(meta.bitrate / 1000)} kbps` : null,
          meta.sampleRate ? `${meta.sampleRate} Hz` : null,
          `${(result.size / 1048576).toFixed(2)} MB`,
        ]
          .filter(Boolean)
          .join(" · "),
      },
      ...variants.map((v) => ({
        label: (v.profile || v.format).toUpperCase(),
        badge: "Variant",
        formatParam: v.profile || v.format,
        detail: [
          v.codec,
          v.bitrate ? `${Math.round(v.bitrate / 1000)} kbps` : null,
          v.sampleRate ? `${v.sampleRate} Hz` : null,
          `${(v.size / 1048576).toFixed(2)} MB`,
        ]
          .filter(Boolean)
          .join(" · "),
      })),
    ];

    const previewTrackData = {
      ...toolTrack,
      displayTitle: meta.title || result.filename,
      artist: meta.artist || toolTrack.artist,
      format: meta.format || toolTrack.format,
      variants,
    };

    formatsList.replaceChildren(
      ...items.map((item) => {
        const li = node("li", "record-item");
        const info = node("div", "record-info");
        info.append(
          node("strong", "", `${item.label} (${item.badge})`),
          node("span", "muted", item.detail),
        );
        const actions = node("div", "toolbar");
        const playBtn = button("Preview", "secondary", () =>
          preview(previewTrackData, item.formatParam),
        );
        const dl = document.createElement("a");
        dl.className = "button quiet";
        dl.textContent = "Download";
        dl.setAttribute("download", "");
        dl.href = item.formatParam
          ? `/admin/api/tracks/${routeId(id)}/download?format=${encodeURIComponent(item.formatParam)}`
          : `/admin/api/tracks/${routeId(id)}/download`;
        actions.append(playBtn, dl);
        li.append(info, actions);
        return li;
      }),
    );
    formatsSection.hidden = false;
  }

  const editForm = $("track-edit-form");
  if (editForm) {
    const f = editForm.elements;
    f.title.value = meta.title ?? "";
    f.artist.value = meta.artist ?? "";
    f.album.value = meta.album ?? "";
    f.albumArtist.value = meta.albumArtist ?? "";
    f.genre.value = meta.genre?.join(", ") ?? "";
    f.year.value = meta.year ?? "";
  }
}

onForm("track-edit-form", async (_form, control, data) => {
  const id = toolTrack.id;
  const body = Object.fromEntries(data);
  body.year = body.year ? Number(body.year) : null;
  const result = await action(
    control,
    "track-tools-feedback",
    () => api(`/tracks/${routeId(id)}`, { method: "PATCH", body }),
    "Track updated.",
  );
  if (result) {
    await refreshTrackDetails(id);
    void loadTracks();
  }
});

async function loadTrackLyrics(refetch = false, control = null) {
  if (!toolTrack) return;
  const targetId = toolTrack.id;
  const query = refetch ? "?refetch=true" : "";
  const result = await action(control, "track-tools-feedback", () =>
    api(`/tracks/${routeId(targetId)}/lyrics${query}`),
  );
  if (!result || !toolTrack || toolTrack.id !== targetId) return;
  loadedLyricsTrackId = targetId;

  const statusLabels = {
    synced: "Synced",
    plain: "Plain text",
    instrumental: "Instrumental",
    unavailable: "Unavailable",
  };
  const sourceLabel = formatLyricsSourceLabel(result.source);
  const metaRows = [
    ["Status", statusLabels[result.status] || result.status],
    [
      "Source",
      result.attribution?.name && result.attribution.name !== sourceLabel
        ? `${sourceLabel} (${result.attribution.name})`
        : sourceLabel,
    ],
  ];
  definitions("track-lyrics-meta", metaRows);
  $("track-lyrics-meta").hidden = false;

  let content = "";
  if (result.lines?.length) {
    content = result.lines
      .map((line) => `${formatLyricsTimestamp(line.startMs)} ${line.text}`)
      .join("\n");
  } else if (result.plainText) {
    content = result.plainText;
  }
  $("track-lyrics-text").textContent =
    content ||
    (result.status === "instrumental" ? "Instrumental" : "No lyrics found.");
  $("track-lyrics-text").hidden = false;
}

$("tab-track-lyrics")?.addEventListener("click", () => {
  if (toolTrack && loadedLyricsTrackId !== toolTrack.id) {
    void loadTrackLyrics(false);
  }
});

$("track-lyrics")?.addEventListener("click", (event) => {
  void loadTrackLyrics(false, event.currentTarget);
});

$("track-lyrics-refetch")?.addEventListener("click", (event) => {
  void loadTrackLyrics(true, event.currentTarget);
});

$("track-extract")?.addEventListener("click", async (event) => {
  const control = event.currentTarget;
  const track = toolTrack;
  if (
    !(await confirmAction(
      "Read metadata from the file?",
      "Embedded tags can replace existing track metadata.",
    ))
  )
    return;
  const result = await action(
    control,
    "track-tools-feedback",
    () => api(`/tracks/${routeId(track.id)}/metadata`, { method: "POST" }),
    "Metadata refreshed.",
  );
  if (result) {
    coverVersion = Date.now();
    renderThumb(
      $("track-tools-cover"),
      `/admin/api/tracks/${routeId(track.id)}/cover?v=${coverVersion}`,
    );
    await refreshTrackDetails(track.id);
    feedback("track-tools-feedback", "Metadata refreshed.");
    void loadTracks();
  }
});

$("track-index")?.addEventListener("click", async (event) => {
  const id = toolTrack.id;
  const result = await action(
    event.currentTarget,
    "track-tools-feedback",
    () => api(`/tracks/${routeId(id)}/index`, { method: "POST" }),
    "Track indexed for Song Radio.",
  );
  if (result) await refreshTrackDetails(id);
});

let users = [];
let playlists = [];
let selectedPlaylist;
let selectedUser;

function playlistPath(id = selectedPlaylist) {
  return `/playlists/${routeId(id)}`;
}

function setPlaylistDetailVisible(visible) {
  $("playlist-detail").hidden = !visible;
  $("playlist-placeholder").hidden = visible;
  $("playlists-workspace")?.classList.toggle("has-selection", visible);
}

function renderPlaylists() {
  const term = $("playlist-filter").value.trim().toLowerCase();
  const items = playlists.flatMap((playlist) => {
    const owner =
      users.find((user) => user.id === playlist.userId)?.username ||
      "Unknown account";
    if (!`${playlist.name} ${owner}`.toLowerCase().includes(term)) return [];
    const selected = playlist.id === selectedPlaylist;
    const manage = button(selected ? "Selected" : "Manage", "secondary", () =>
      selectPlaylist(playlist.id, true),
    );
    if (selected) manage.setAttribute("aria-current", "true");
    const thumb = node("div", "thumb");
    thumb.setAttribute("aria-hidden", "true");
    renderThumb(
      thumb,
      playlist.coverImage
        ? `/admin/api/playlists/${routeId(playlist.id)}/cover?v=${coverVersion}`
        : null,
    );
    return record(playlist.name, owner, [manage], {
      selected,
      thumb,
      onClick: () => selectPlaylist(playlist.id, true),
    });
  });
  showRecords("playlist-list", items, "No matching playlists.");
}

async function loadPlaylists() {
  const result = await action(null, "playlists-feedback", () =>
    Promise.all([api("/playlists"), api("/users")]),
  );
  if (!result) return;
  [playlists, users] = result;
  const owners = $("playlist-create").elements.owner;
  owners.replaceChildren(
    new Option("My account", ""),
    ...users
      .filter((user) => user.id !== administrator.id)
      .map((user) => new Option(user.username, user.id)),
  );
  renderPlaylists();
}

async function selectPlaylist(id, clearSearch = false) {
  selectedPlaylist = id;
  renderPlaylists();
  if (clearSearch) {
    setPlaylistDetailVisible(false);
    $("playlist-search").reset();
    $("playlist-results").replaceChildren();
    activateTab("tab-playlist-tracks");
  }
  const result = await action(null, "playlists-feedback", () =>
    api(playlistPath(id)),
  );
  if (!result || selectedPlaylist !== id) return;
  const playlist = result.playlist;
  const count = playlist.items.length;
  $("playlist-detail-title").textContent = playlist.name;
  $("playlist-track-count").textContent =
    `${count} ${count === 1 ? "track" : "tracks"}`;
  renderThumb(
    $("playlist-detail-cover"),
    playlist.coverImage
      ? `/admin/api/playlists/${routeId(playlist.id)}/cover?v=${coverVersion}`
      : null,
  );
  clearCoverPreview($("playlist-edit-preview"));
  setPlaylistDetailVisible(true);
  $("playlist-edit").reset();
  $("playlist-edit").elements.name.value = playlist.name;
  showRecords(
    "playlist-tracks",
    playlist.items.map((item, index) => {
      const path = `${playlistPath(id)}/items/${routeId(item.id)}`;
      const move = (position, event) =>
        changePlaylist(event.currentTarget, id, `${path}/position`, "PATCH", {
          position,
        });
      const up = button("Up", "quiet", (event) =>
        move(playlist.items[index - 1].position, event),
      );
      const down = button("Down", "quiet", (event) =>
        move(playlist.items[index + 1].position, event),
      );
      up.disabled = index === 0;
      down.disabled = index === playlist.items.length - 1;
      return record(
        item.audio.metadata?.title || item.audio.filename,
        item.audio.metadata?.artist,
        [
          up,
          down,
          button("Remove", "danger-quiet", (event) =>
            changePlaylist(event.currentTarget, id, path, "DELETE"),
          ),
        ],
        {
          prefix: node("span", "track-index muted", `${index + 1}.`),
        },
      );
    }),
    "This playlist has no tracks.",
  );
}

async function changePlaylist(control, id, path, method, body) {
  const result = await action(control, "playlists-feedback", () =>
    api(path, { method, body }),
  );
  if (result && selectedPlaylist === id) await selectPlaylist(id);
}

$("open-playlist-create")?.addEventListener("click", () => {
  $("playlist-create").reset();
  clearCoverPreview($("playlist-create-preview"));
  feedback("playlist-create-feedback");
  const dialog = $("playlist-create-dialog");
  dialog.removeAttribute("data-closing");
  dialog.showModal();
});

$("playlist-back")?.addEventListener("click", () => {
  selectedPlaylist = undefined;
  renderPlaylists();
  setPlaylistDetailVisible(false);
});

bindCoverPreview(
  $("playlist-create")?.elements.coverImage,
  $("playlist-create-preview"),
);
bindCoverPreview(
  $("playlist-edit")?.elements.coverImage,
  $("playlist-edit-preview"),
);

$("playlist-filter")?.addEventListener("input", renderPlaylists);
onForm("playlist-create", async (form, control, body) => {
  const result = await action(control, "playlist-create-feedback", () =>
    api("/playlists", { method: "POST", body }),
  );
  if (!result) return;
  form.reset();
  clearCoverPreview($("playlist-create-preview"));
  void closeTopLayer($("playlist-create-dialog"));
  await loadPlaylists();
  await selectPlaylist(result.playlist.id, true);
  feedback("playlists-feedback", "Playlist created.");
});
onForm("playlist-edit", async (_form, control, body) => {
  const id = selectedPlaylist;
  const result = await action(control, "playlists-feedback", () =>
    api(playlistPath(id), { method: "PATCH", body }),
  );
  if (!result) return;
  coverVersion = Date.now();
  await loadPlaylists();
  if (selectedPlaylist === id) await selectPlaylist(id);
  feedback("playlists-feedback", "Playlist saved.");
});
onForm("playlist-search", async (_form, control, body) => {
  const id = selectedPlaylist;
  const result = await action(control, "playlists-feedback", () =>
    api(
      `${playlistPath(id)}/tracks?${new URLSearchParams({ q: body.get("q").trim() })}`,
    ),
  );
  if (!result || selectedPlaylist !== id) return;
  showRecords(
    "playlist-results",
    result.files.map((track) =>
      record(track.metadata?.title || track.filename, track.metadata?.artist, [
        button("Add", "secondary", (event) =>
          changePlaylist(
            event.currentTarget,
            id,
            `${playlistPath(id)}/items`,
            "POST",
            { audioId: track.id },
          ),
        ),
      ]),
    ),
    "No matching tracks in this owner's library.",
  );
});
$("playlist-remove")?.addEventListener("click", async (event) => {
  const id = selectedPlaylist;
  const control = event.currentTarget;
  if (
    !(await confirmAction(
      "Remove this playlist?",
      "Tracks will remain in the library.",
    ))
  )
    return;
  const result = await action(control, "playlists-feedback", () =>
    api(playlistPath(id), { method: "DELETE" }),
  );
  if (!result) return;
  if (selectedPlaylist === id) {
    selectedPlaylist = undefined;
    setPlaylistDetailVisible(false);
  }
  await loadPlaylists();
  feedback("playlists-feedback", "Playlist removed.");
});

function userPath(id) {
  return `/users/${routeId(id)}`;
}

function setUserDetailVisible(visible) {
  $("user-detail").hidden = !visible;
  $("user-placeholder").hidden = visible;
  $("users-workspace")?.classList.toggle("has-selection", visible);
}

function renderUsers() {
  const term = $("user-filter").value.trim().toLowerCase();
  const matches = users.filter((user) =>
    user.username.toLowerCase().includes(term),
  );
  showRecords(
    "user-list",
    matches.map((user) => {
      const selected = user.id === selectedUser;
      const isAdmin = user.role === "admin";
      const own = user.id === administrator.id;
      const manage = button(selected ? "Selected" : "Manage", "secondary", () =>
        selectUser(user.id),
      );
      if (selected) manage.setAttribute("aria-current", "true");
      return record(user.username, own ? "Your account" : null, [manage], {
        selected,
        badge: node(
          "span",
          `badge ${isAdmin ? "is-accent" : ""}`.trim(),
          isAdmin ? "Administrator" : "User",
        ),
        onClick: () => selectUser(user.id),
      });
    }),
    "No matching accounts.",
  );
}

async function loadUsers() {
  const result = await action(null, "users-feedback", () => api("/users"));
  if (!result) return;
  users = result;
  renderUsers();
}

async function loadSessions(id, list, feedbackId) {
  const sessions = await action(null, feedbackId, () =>
    api(`${userPath(id)}/sessions`),
  );
  if (!sessions || (list === "user-sessions" && id !== selectedUser)) return;
  showRecords(
    list,
    sessions.map((session) =>
      record(
        session.current ? "This session" : "Session",
        `Last active ${localDate(session.lastActivityAt)} · ${session.userAgent || "Unknown client"}`,
        [
          button("Revoke", "danger-quiet", async (event) => {
            const control = event.currentTarget;
            if (
              !(await confirmAction(
                "Revoke this session?",
                "The client will have to sign in again.",
              ))
            )
              return;
            const result = await action(control, feedbackId, () =>
              api(`${userPath(id)}/sessions/${routeId(session.handle)}`, {
                method: "DELETE",
              }),
            );
            if (result && session.current) showSignIn();
            else if (result) await loadSessions(id, list, feedbackId);
          }),
        ],
        {
          badge: session.current
            ? node("span", "badge is-accent", "Current")
            : undefined,
        },
      ),
    ),
    "No active sessions.",
  );
}

function selectUser(id) {
  const user = users.find((entry) => entry.id === id);
  if (!user) return;
  selectedUser = id;
  renderUsers();
  const own = id === administrator.id;
  const isAdmin = user.role === "admin";
  $("user-name").textContent = user.username;
  const roleBadge = $("user-role-badge");
  roleBadge.textContent = isAdmin ? "Administrator" : "User";
  roleBadge.classList.toggle("is-accent", isAdmin);
  $("user-info").textContent =
    `Created ${localDate(user.createdAt)} · Last login ${localDate(user.lastLoginAt)}`;
  $("user-role").hidden = own;
  $("user-role").elements.role.value = user.role;
  $("user-password").hidden = own;
  $("user-password").reset();
  $("account-password").hidden = !own;
  if (own) $("account-password").reset();
  $("user-danger-zone").hidden = own;
  $("tab-user-settings").hidden = !own;
  if (!own) $("panel-user-settings").hidden = true;
  activateTab("tab-user-sessions");
  setUserDetailVisible(true);
  $("user-sessions").replaceChildren();
  void loadSessions(id, "user-sessions", "users-feedback");
  if (own) void loadSettings();
}

$("open-user-create")?.addEventListener("click", () => {
  $("user-create").reset();
  feedback("user-create-feedback");
  const dialog = $("user-create-dialog");
  dialog.removeAttribute("data-closing");
  dialog.showModal();
});

$("user-back")?.addEventListener("click", () => {
  selectedUser = undefined;
  renderUsers();
  setUserDetailVisible(false);
});

$("user-filter")?.addEventListener("input", renderUsers);
onForm("user-create", async (form, control, data) => {
  const result = await action(control, "user-create-feedback", () =>
    api("/users", { method: "POST", body: Object.fromEntries(data) }),
  );
  if (!result) return;
  form.reset();
  void closeTopLayer($("user-create-dialog"));
  await loadUsers();
  selectUser(result.id);
  feedback("users-feedback", "Account created.");
});
onForm("user-role", async (_form, control, data) => {
  const id = selectedUser;
  if (
    !(await confirmAction(
      "Change this account’s role?",
      "This changes which administrative actions the account can perform.",
    ))
  )
    return;
  const result = await action(control, "users-feedback", () =>
    api(userPath(id), { method: "PATCH", body: Object.fromEntries(data) }),
  );
  if (!result) return;
  await loadUsers();
  if (selectedUser === id) selectUser(id);
});
onForm("user-password", async (form, control, data) => {
  const id = selectedUser;
  if (
    !(await confirmAction(
      "Reset this password?",
      "All sessions for this account will be revoked.",
    ))
  )
    return;
  const result = await action(
    control,
    "users-feedback",
    () =>
      api(`${userPath(id)}/password`, {
        method: "POST",
        body: Object.fromEntries(data),
      }),
    "Password reset.",
  );
  if (result && selectedUser === id) {
    form.reset();
    await loadSessions(id, "user-sessions", "users-feedback");
  }
});
$("user-remove")?.addEventListener("click", async (event) => {
  const control = event.currentTarget;
  const id = selectedUser;
  if (
    !(await confirmAction(
      "Remove this account permanently?",
      "Its sessions, settings, library associations, and playlists will be removed.",
    ))
  )
    return;
  const result = await action(control, "users-feedback", () =>
    api(userPath(id), { method: "DELETE" }),
  );
  if (!result) return;
  if (selectedUser === id) {
    selectedUser = undefined;
    setUserDetailVisible(false);
  }
  await loadUsers();
  feedback("users-feedback", "Account removed.");
});

async function revokeAll(control, id, list, feedbackId) {
  if (
    !(await confirmAction(
      "Revoke all sessions?",
      "Every client for this account will have to sign in again.",
    ))
  )
    return;
  const result = await action(control, feedbackId, () =>
    api(`${userPath(id)}/sessions`, { method: "DELETE" }),
  );
  if (result && id === administrator.id) showSignIn();
  else if (result) await loadSessions(id, list, feedbackId);
}

$("user-revoke")?.addEventListener("click", (event) => {
  void revokeAll(
    event.currentTarget,
    selectedUser,
    "user-sessions",
    "users-feedback",
  );
});

onForm("account-password", async (form, control, data) => {
  const result = await action(
    control,
    "users-feedback",
    () =>
      api("/account/password", {
        method: "POST",
        body: Object.fromEntries(data),
      }),
    "Password changed.",
  );
  if (result) form.reset();
});

async function loadSettings() {
  const entries = await action(null, "users-feedback", () =>
    api("/account/settings"),
  );
  if (!entries) return;
  showRecords(
    "setting-list",
    entries.map((entry) =>
      record(entry.key, `Updated ${localDate(entry.updatedAt)}`, [
        button("Edit", "secondary", () => {
          $("setting-form").elements.key.value = entry.key;
          $("setting-form").elements.value.value = entry.value;
          $("setting-form").elements.value.focus();
        }),
        button("Remove", "danger-quiet", async (event) => {
          const control = event.currentTarget;
          if (!(await confirmAction("Remove this setting?", entry.key))) return;
          const result = await action(control, "users-feedback", () =>
            api(`/account/settings/${routeId(entry.key)}`, {
              method: "DELETE",
            }),
          );
          if (result) await loadSettings();
        }),
      ]),
    ),
    "No saved settings.",
  );
}

onForm("setting-form", async (form, control, data) => {
  const key = data.get("key").trim();
  if (!key) {
    feedback("users-feedback", "Enter a setting key.", true);
    return;
  }
  const result = await action(control, "users-feedback", () =>
    api(`/account/settings/${routeId(key)}`, {
      method: "PUT",
      body: { value: data.get("value") },
    }),
  );
  if (!result) return;
  form.reset();
  await loadSettings();
  feedback("users-feedback", "Setting saved.");
});

document.addEventListener("admin-ready", ({ detail }) => {
  administrator = detail;
});

const ALLOWED_FOLDER_EXTS = new Set([
  ".mp3",
  ".opus",
  ".wav",
  ".flac",
  ".m4a",
  ".aac",
  ".ogg",
]);
let stagedFolders = [];

function filterAndSortAudioFiles(files) {
  return Array.from(files || [])
    .filter((f) => {
      const dot = f.name.lastIndexOf(".");
      return dot >= 0 && ALLOWED_FOLDER_EXTS.has(f.name.slice(dot).toLowerCase());
    })
    .sort((a, b) =>
      (a.webkitRelativePath || a.name).localeCompare(
        b.webkitRelativePath || b.name,
        undefined,
        { numeric: true },
      ),
    );
}

function renderStagedFolders() {
  const list = $("folder-list");
  const summary = $("folder-selection-summary");
  const clearBtn = $("folder-clear-button");
  const totalTracks = stagedFolders.reduce((sum, f) => sum + f.files.length, 0);

  if (summary) {
    summary.textContent = stagedFolders.length
      ? `${stagedFolders.length} ${stagedFolders.length === 1 ? "folder" : "folders"} (${totalTracks} ${totalTracks === 1 ? "track" : "tracks"})`
      : "No folders added";
  }
  if (clearBtn) clearBtn.hidden = stagedFolders.length === 0;
  if (!list) return;

  list.hidden = stagedFolders.length === 0;
  list.replaceChildren(
    ...stagedFolders.map((folder) => {
      const nameInput = document.createElement("input");
      nameInput.type = "text";
      nameInput.maxLength = 120;
      nameInput.required = true;
      nameInput.value = folder.name;
      nameInput.setAttribute("aria-label", `Playlist name for ${folder.name}`);
      nameInput.addEventListener("input", () => {
        folder.name = nameInput.value;
      });

      const item = node("li", "record");
      const label = node("div", "record-label");
      label.append(
        nameInput,
        node(
          "p",
          "muted",
          `${folder.files.length} ${folder.files.length === 1 ? "track" : "tracks"}`,
        ),
      );
      const actions = node("div", "toolbar");
      actions.append(
        button("Remove", "danger-quiet", () => {
          stagedFolders = stagedFolders.filter((entry) => entry.id !== folder.id);
          renderStagedFolders();
        }),
      );
      item.append(label, actions);
      return item;
    }),
  );
}

window.addImportFolders = (entries) => {
  let addedFolders = 0;
  let addedTracks = 0;
  for (const entry of entries) {
    const files = filterAndSortAudioFiles(entry.files);
    if (!files.length) continue;
    stagedFolders.push({
      id: crypto.randomUUID(),
      name: (entry.name || "Imported Playlist").slice(0, 120),
      files,
    });
    addedFolders++;
    addedTracks += files.length;
  }
  renderStagedFolders();
  if (addedFolders > 0) {
    feedback(
      "import-feedback",
      `Added ${addedFolders} ${addedFolders === 1 ? "folder" : "folders"} (${addedTracks} ${addedTracks === 1 ? "track" : "tracks"}). Select an owner and click Import folders into playlists.`,
    );
  } else {
    feedback("import-feedback", "No supported audio files found in dropped folders.", true);
  }
};

async function loadImportOwners() {
  const select = $("folder-playlist-owner");
  if (!select) return;
  try {
    const accountList = await api("/users");
    const previous = select.value;
    select.replaceChildren(
      new Option("My account", ""),
      ...accountList
        .filter((u) => u.id !== administrator?.id)
        .map((u) => new Option(u.username, u.id)),
    );
    if (previous) select.value = previous;
  } catch {}
}

$("folder-choose-button")?.addEventListener("click", () => {
  const input = $("audio-folder");
  if (!input) return;
  input.value = "";
  input.click();
});

$("folder-clear-button")?.addEventListener("click", () => {
  stagedFolders = [];
  renderStagedFolders();
  feedback("import-feedback");
});

$("audio-folder")?.addEventListener("change", (event) => {
  const files = filterAndSortAudioFiles(event.currentTarget.files);
  if (!files.length) {
    feedback("import-feedback", "No supported audio files found in folder.", true);
    return;
  }
  const folderName =
    files[0]?.webkitRelativePath?.split("/")[0] || "Imported Playlist";
  stagedFolders.push({
    id: crypto.randomUUID(),
    name: folderName.slice(0, 120),
    files,
  });
  renderStagedFolders();
  feedback(
    "import-feedback",
    `Added “${folderName}” (${files.length} ${files.length === 1 ? "track" : "tracks"}).`,
  );
});

onForm("folder-import-form", async (_form, control, data) => {
  if (!stagedFolders.length) {
    feedback("import-feedback", "Add at least one folder with audio files first.", true);
    return;
  }
  for (const folder of stagedFolders) {
    if (!folder.name.trim()) {
      feedback("import-feedback", "Every folder needs a playlist name.", true);
      return;
    }
  }

  const owner = (data.get("owner") || "").trim();
  const foldersToImport = stagedFolders.map((f) => ({
    name: f.name.trim(),
    files: f.files,
  }));
  const totalTracks = foldersToImport.reduce((sum, f) => sum + f.files.length, 0);

  const ok = await action(control, "import-feedback", async () => {
    let queued = 0;
    for (let fIdx = 0; fIdx < foldersToImport.length; fIdx++) {
      const folder = foldersToImport[fIdx];
      const playlistBody = new FormData();
      playlistBody.append("name", folder.name);
      if (owner) playlistBody.append("owner", owner);
      const playlistRes = await api("/playlists", {
        method: "POST",
        body: playlistBody,
      });
      const playlistId = playlistRes.playlist.id;

      for (let i = 0; i < folder.files.length; i++) {
        queued++;
        feedback(
          "import-feedback",
          `Queueing ${queued}/${totalTracks} (${folder.name}): ${folder.files[i].name}`,
        );
        const body = new FormData();
        body.append("file", folder.files[i]);
        if (owner) body.append("ownerId", owner);
        body.append("playlistId", playlistId);
        body.append("playlistIndex", String(i + 1));
        await api("/imports/file", { method: "POST", body });
      }
    }
    return true;
  });

  if (ok) {
    stagedFolders = [];
    renderStagedFolders();
    importPage = 1;
    feedback(
      "import-feedback",
      `Queued ${totalTracks} ${totalTracks === 1 ? "track" : "tracks"} across ${foldersToImport.length} ${foldersToImport.length === 1 ? "playlist" : "playlists"}.`,
    );
    void loadImports();
  }
});

document.addEventListener("admin-tab", ({ detail: { id } }) => {
  if (!signedIn) return;
  if (id === "tab-library-imports") {
    void loadImportOwners();
    void loadImports();
  } else if (id === "tab-library-playlists") {
    void loadPlaylists();
  } else if (id === "tab-system-users") {
    void loadUsers();
  } else if (id === "tab-system-runtime") {
    void loadHealth();
    void loadRuntimeDetails();
  }
});

document.addEventListener("admin-page", ({ detail: { page } }) => {
  if (page !== "overview") stopOverviewPolling();
  if (page !== "pipeline") stopPipelinePolling();
  if (page === "overview") void loadOverview();
  if (page === "library") {
    if ($("tab-library-imports")?.getAttribute("aria-selected") === "true") {
      void loadImportOwners();
      void loadImports();
    }
    if ($("tab-library-playlists")?.getAttribute("aria-selected") === "true") {
      void loadPlaylists();
    }
  }
  if (page === "pipeline") void loadPipelinePage();
  if (page === "system") {
    void loadSystem();
    if ($("tab-system-users")?.getAttribute("aria-selected") === "true") {
      void loadUsers();
    }
  }
});
