const $ = (id) => document.getElementById(id);
const pageTitles = {
  overview: "Overview",
  library: "Library",
  imports: "Imports",
  playlists: "Playlists",
  users: "Users",
  system: "System",
};
const importDateFormat = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});
const sources = { youtube: "YouTube", tidal: "TIDAL", file: "Upload" };
const importStates = {
  running: "In progress",
  cancelling: "Cancelling",
  cancelled: "Cancelled",
  complete: "Complete",
  failed: "Failed",
};

let currentPage = document.body.dataset.currentPage || "overview";
let currentUser = null;
let signedIn = false;
let sessionVersion = 0;
let page = 1;
let importPage = 1;
let query = "";
let trackSource = "";
let trackSort = "recent";
let libraryRequest = 0;
let importsPending = false;
let importSnapshot = "";
let importPollTimer = null;
let fileRetry = null;
let activeTrack = null;
let previewId = null;
let supportsDisplayTransition;
let searchTimer = null;
const loadedPages = new Set();

function node(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text != null) element.textContent = text;
  return element;
}

function button(label, style, action) {
  const control = node("button", `button ${style}`, label);
  control.type = "button";
  control.addEventListener("click", action);
  return control;
}

function setBusy(control, busy) {
  if (!control) return;
  control.disabled = busy;
  if (busy) control.setAttribute("aria-busy", "true");
  else control.removeAttribute("aria-busy");
}

function feedback(id, text = "", error = false) {
  const element = $(id);
  if (!element) return;
  element.textContent = text;
  element.classList.toggle("error", error);
}

function renderThumb(container, url, fallback = "♪") {
  if (!container) return;
  if (!url) {
    container.replaceChildren(node("span", "thumb-fallback", fallback));
    return;
  }
  const img = document.createElement("img");
  img.alt = "";
  img.loading = "lazy";
  img.decoding = "async";
  img.src = url;
  img.addEventListener(
    "error",
    () => {
      container.replaceChildren(node("span", "thumb-fallback", fallback));
    },
    { once: true },
  );
  container.replaceChildren(img);
}

function clearCoverPreview(previewBox) {
  if (!previewBox) return;
  if (previewBox.dataset.blobUrl) {
    URL.revokeObjectURL(previewBox.dataset.blobUrl);
    delete previewBox.dataset.blobUrl;
  }
  const img = previewBox.querySelector("img");
  if (img) img.removeAttribute("src");
  previewBox.hidden = true;
}

function bindCoverPreview(input, previewBox) {
  if (!input || !previewBox) return;
  input.addEventListener("change", () => {
    clearCoverPreview(previewBox);
    const file = input.files?.[0];
    if (!file) return;
    const url = URL.createObjectURL(file);
    previewBox.dataset.blobUrl = url;
    const img = previewBox.querySelector("img");
    if (img) img.src = url;
    previewBox.hidden = false;
  });
}

function activateTab(tabOrId) {
  const tab = typeof tabOrId === "string" ? $(tabOrId) : tabOrId;
  const tablist = tab?.closest('[role="tablist"]');
  if (!tab || !tablist) return;
  for (const item of tablist.querySelectorAll('[role="tab"]')) {
    const selected = item === tab;
    item.setAttribute("aria-selected", String(selected));
    item.tabIndex = selected ? 0 : -1;
    const panel = $(item.dataset.tabTarget);
    if (panel) panel.hidden = !selected;
  }
  tab.scrollIntoView({ block: "nearest", inline: "nearest" });
}

function initTabs() {
  for (const tablist of document.querySelectorAll('[role="tablist"]')) {
    const tabs = Array.from(tablist.querySelectorAll('[role="tab"]'));
    tablist.addEventListener("click", (event) => {
      const tab = event.target.closest('[role="tab"]');
      if (tab) activateTab(tab);
    });
    tablist.addEventListener("keydown", (event) => {
      const index = tabs.indexOf(document.activeElement);
      if (index === -1) return;
      let next = -1;
      if (event.key === "ArrowRight") next = (index + 1) % tabs.length;
      else if (event.key === "ArrowLeft")
        next = (index - 1 + tabs.length) % tabs.length;
      else if (event.key === "Home") next = 0;
      else if (event.key === "End") next = tabs.length - 1;
      if (next === -1) return;
      event.preventDefault();
      tabs[next].focus();
      activateTab(tabs[next]);
    });
  }
}

function canTransitionDisplay() {
  if (supportsDisplayTransition !== undefined) return supportsDisplayTransition;
  if (
    !window.CSS?.supports?.("transition-behavior", "allow-discrete") ||
    !document.body
  ) {
    return false;
  }
  const probe = document.createElement("div");
  probe.style.cssText =
    "transition: display 1s allow-discrete !important; display: block;";
  document.body.appendChild(probe);
  getComputedStyle(probe).display;
  probe.style.display = "none";
  supportsDisplayTransition = getComputedStyle(probe).display === "block";
  probe.remove();
  return supportsDisplayTransition;
}

function supportsTopLayerExit() {
  return Boolean(
    window.CSS?.supports?.("overlay", "auto") && canTransitionDisplay(),
  );
}

async function closeTopLayer(dialog, returnValue) {
  if (!dialog?.open) return;
  if (!supportsTopLayerExit()) {
    dialog.setAttribute("data-closing", "");
    const animations = dialog.getAnimations({ subtree: true });
    if (animations.length > 0) {
      await Promise.race([
        Promise.allSettled(animations.map((animation) => animation.finished)),
        new Promise((resolve) => setTimeout(resolve, 2000)),
      ]);
    }
    if (!dialog.hasAttribute("data-closing")) return;
    dialog.removeAttribute("data-closing");
  }
  if (returnValue !== undefined) dialog.close(returnValue);
  else dialog.close();
}

function wireDialog(dialog) {
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    void closeTopLayer(dialog, "");
  });
  if (!("closedBy" in HTMLDialogElement.prototype)) {
    dialog.addEventListener("click", (event) => {
      if (event.target !== dialog) return;
      const rect = dialog.getBoundingClientRect();
      const inside =
        rect.top <= event.clientY &&
        event.clientY <= rect.top + rect.height &&
        rect.left <= event.clientX &&
        event.clientX <= rect.left + rect.width;
      if (!inside) void closeTopLayer(dialog, "");
    });
  }
  for (const closeButton of dialog.querySelectorAll("[data-close]")) {
    closeButton.addEventListener("click", () => void closeTopLayer(dialog, ""));
  }
}

initTabs();
for (const dialog of document.querySelectorAll("dialog:not(#nav-drawer)"))
  wireDialog(dialog);

const navDrawer = $("nav-drawer");
const drawerOpenBtn = $("drawer-open");
const drawerCloseBtn = $("drawer-close");
const drawerScroller = navDrawer?.querySelector(".nav-drawer-scroller");
const drawerSheet = navDrawer?.querySelector(".nav-drawer-sheet");

async function openDrawer() {
  if (!navDrawer || !drawerScroller) return;
  navDrawer.showModal();
  if (!window.CSS?.supports?.("scroll-initial-target", "nearest")) {
    drawerScroller.scrollTo({
      left: drawerScroller.offsetWidth,
      behavior: "instant",
    });
    await new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(resolve)),
    );
  }
  drawerScroller.scrollTo({ left: 0, behavior: "auto" });
}

function closeDrawer() {
  if (!navDrawer?.open || !drawerScroller) return;
  drawerScroller.scrollTo({
    left: drawerScroller.offsetWidth,
    behavior: "auto",
  });
}

if (
  navDrawer &&
  drawerOpenBtn &&
  drawerCloseBtn &&
  drawerScroller &&
  drawerSheet
) {
  const visibleThreshold = Math.min(0.05, 1 / Math.max(window.innerWidth, 320));
  const drawerObserver = new IntersectionObserver(
    (entries) => {
      const entry = entries.at(-1);
      if (!entry) return;
      if (entry.intersectionRatio < visibleThreshold) {
        if (navDrawer.open) navDrawer.close();
        drawerOpenBtn.setAttribute("aria-expanded", "false");
      } else if (entry.intersectionRatio >= 0.99) {
        drawerOpenBtn.setAttribute("aria-expanded", "true");
      }
    },
    { root: navDrawer, threshold: [visibleThreshold, 0.99] },
  );
  drawerObserver.observe(drawerSheet);

  if (!window.CSS?.supports?.("animation-timeline: scroll()")) {
    drawerScroller.addEventListener(
      "scroll",
      () => {
        const width = drawerSheet.offsetWidth || 1;
        const ratio = Math.max(
          0,
          Math.min(1, 1 - drawerScroller.scrollLeft / width),
        );
        navDrawer.style.setProperty("--drawer-backdrop", String(ratio));
      },
      { passive: true },
    );
  }

  drawerOpenBtn.addEventListener("click", () => void openDrawer());
  drawerCloseBtn.addEventListener("click", closeDrawer);
  navDrawer.addEventListener("click", (event) => {
    if (!drawerSheet.contains(event.target)) closeDrawer();
  });
  navDrawer.addEventListener("cancel", (event) => {
    if (event.cancelable) {
      event.preventDefault();
      closeDrawer();
    }
  });
}

async function api(path, { method = "GET", body, auth = true } = {}) {
  const headers = { "X-AudioStream-Admin": "1" };
  if (body && !(body instanceof FormData)) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(body);
  }
  const version = sessionVersion;
  const response = await fetch(`/admin/api${path}`, { method, body, headers });
  const data = await response.json().catch(() => null);
  if (response.status === 401 && auth && version === sessionVersion)
    showSignIn();
  if (!response.ok) {
    throw new Error(
      response.status === 413
        ? "This file is too large to upload."
        : data?.error || "The server could not complete this request.",
    );
  }
  return data;
}

function syncPlayingRow() {
  const list = $("track-list");
  if (!list) return;
  for (const row of list.children) {
    row.classList.toggle(
      "is-playing",
      Boolean(previewId && row.dataset.trackId === previewId),
    );
  }
}

function closePreview() {
  const player = $("player");
  if (!player) return;
  player.pause();
  player.removeAttribute("src");
  player.load();
  $("preview").hidden = true;
  document.body.classList.remove("has-preview");
  previewId = null;
  syncPlayingRow();
}

function stopImportPolling() {
  if (importPollTimer !== null) {
    clearInterval(importPollTimer);
    importPollTimer = null;
  }
}

function startImportPolling() {
  stopImportPolling();
  if (!signedIn || currentPage !== "imports") return;
  importPollTimer = setInterval(() => {
    if (signedIn && currentPage === "imports" && !document.hidden)
      void loadImports();
  }, 3000);
}

function pathToPage(pathname) {
  const clean = pathname.replace(/\/+$/, "");
  if (clean === "/admin") return "overview";
  const match = /^\/admin\/([a-z]+)$/.exec(clean);
  if (match && Object.hasOwn(pageTitles, match[1])) return match[1];
  return null;
}

function pageToPath(targetPage) {
  return targetPage === "overview" ? "/admin" : `/admin/${targetPage}`;
}

function navigateTo(targetPage, { push = true } = {}) {
  if (!Object.hasOwn(pageTitles, targetPage)) return;
  currentPage = targetPage;
  document.body.dataset.currentPage = targetPage;
  document.title = `${pageTitles[targetPage]} · AudioStream`;
  $("page-title").textContent = pageTitles[targetPage];

  for (const section of document.querySelectorAll("section[data-page]")) {
    section.hidden = !section.dataset.page.split(" ").includes(targetPage);
  }

  for (const link of document.querySelectorAll("nav [data-nav]")) {
    const active = link.dataset.nav === targetPage;
    if (active) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }

  closeDrawer();

  const nextPath = pageToPath(targetPage);
  if (push && location.pathname !== nextPath) {
    history.pushState({ page: targetPage }, "", nextPath);
  }

  if (targetPage === "imports") startImportPolling();
  else stopImportPolling();

  if (!signedIn) return;

  const firstVisit = !loadedPages.has(targetPage);
  loadedPages.add(targetPage);

  if (targetPage === "library") {
    if (firstVisit) {
      $("search-form").reset();
      $("track-list").replaceChildren();
      $("track-table").hidden = true;
      $("pagination").hidden = true;
      $("library-empty").hidden = false;
      $("library-empty").textContent = "Loading tracks…";
      feedback("library-feedback");
      page = 1;
      query = "";
      trackSource = "";
      trackSort = "recent";
      updateClearFilters();
    }
    void loadTracks();
  }
  if (targetPage === "imports") {
    if (firstVisit) {
      $("link-form").reset();
      $("import-list").replaceChildren();
      $("import-empty").hidden = false;
      $("import-empty").textContent = "Loading imports…";
      feedback("import-feedback");
      importSnapshot = "";
      importPage = 1;
    }
    void loadImports();
  }
  if (targetPage === "overview" || targetPage === "system") {
    if (firstVisit && !$("health-grid").querySelector(".health-cell")) {
      $("health-grid").replaceChildren(
        node("p", "muted", "Checking services…"),
      );
      $("status-checked").hidden = true;
    }
    void loadHealth();
  }

  document.dispatchEvent(
    new CustomEvent("admin-page", {
      detail: { page: targetPage, user: currentUser, firstVisit },
    }),
  );
}

function showSignIn() {
  sessionVersion++;
  signedIn = false;
  currentUser = null;
  loadedPages.clear();
  stopImportPolling();
  $("topbar").hidden = true;
  $("dashboard").hidden = true;
  $("sign-in").hidden = false;
  if (navDrawer?.open) navDrawer.close();
  for (const dialog of document.querySelectorAll(
    "dialog[open]:not(#nav-drawer)",
  )) {
    dialog.removeAttribute("data-closing");
    dialog.close();
  }
  closePreview();
}

function updateClearFilters() {
  const buttonEl = $("clear-filters");
  if (buttonEl)
    buttonEl.hidden = !(query || trackSource || trackSort !== "recent");
}

function showDashboard(user) {
  sessionVersion++;
  signedIn = true;
  currentUser = user;
  loadedPages.clear();
  $("topbar").hidden = false;
  $("sign-in").hidden = true;
  $("dashboard").hidden = false;
  feedback("account-feedback");
  document.dispatchEvent(new CustomEvent("admin-ready", { detail: user }));
  navigateTo(pathToPage(location.pathname) || currentPage || "overview", {
    push: false,
  });
}

function healthCell(title, value, detail, style) {
  const cell = node("div", "health-cell");
  cell.append(
    node("h3", "", title),
    node("p", `health-value ${style || ""}`, value),
  );
  if (detail) cell.append(node("p", "health-detail", detail));
  return cell;
}

async function loadHealth() {
  const refresh = $("refresh-status");
  setBusy(refresh, true);
  const version = sessionVersion;
  try {
    const { database, downloader, storage, radio } = await api("/health");
    if (version !== sessionVersion) return;
    const cells = [
      healthCell("API", "Online"),
      healthCell(
        "PostgreSQL",
        database ? "Connected" : "Unavailable",
        "",
        database ? "" : "problem",
      ),
      healthCell(
        "yt-dlp bridge",
        downloader ? "Online" : "Unavailable",
        "",
        downloader ? "" : "problem",
      ),
      healthCell(
        "Storage",
        storage.ok ? "Available" : "Unavailable",
        storage.fallback
          ? "Using local fallback"
          : storage.mode === "s3"
            ? "S3 bucket"
            : "Local files",
        !storage.ok ? "problem" : storage.fallback ? "neutral" : "",
      ),
    ];
    if (radio) {
      const indexed = radio.indexedCount >= radio.totalCount;
      const label = indexed
        ? "Up to date"
        : radio.autoIndex
          ? "Indexing"
          : "Paused";
      cells.push(
        healthCell(
          "Song Radio",
          label,
          `${radio.indexedCount} of ${radio.totalCount} indexed`,
          indexed ? "" : "neutral",
        ),
      );
    }
    $("health-grid").replaceChildren(...cells);
    const now = new Date();
    const checked = $("status-checked");
    checked.dateTime = now.toISOString();
    checked.textContent = `Checked ${now.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`;
    checked.hidden = false;
  } catch (error) {
    if (version === sessionVersion)
      $("health-grid").replaceChildren(
        node("p", "feedback error", error.message),
      );
  } finally {
    setBusy(refresh, false);
  }
}

function importRow(entry) {
  const item = node("li", "import-row");
  const info = node("div", "import-info");
  info.append(node("strong", "", entry.label));
  info.append(
    node(
      "p",
      "",
      `${sources[entry.source]} · ${importDateFormat.format(new Date(entry.createdAt))}`,
    ),
  );
  info.append(node("p", "", entry.message));
  if (entry.state === "running" && entry.progress != null) {
    const progressRow = node("div", "progress-row");
    const progress = node("progress");
    progress.max = 100;
    progress.value = entry.progress;
    progress.setAttribute("aria-label", `Import progress for ${entry.label}`);
    const pct = node(
      "span",
      "muted progress-pct",
      `${Math.round(entry.progress)}%`,
    );
    progressRow.append(progress, pct);
    info.append(progressRow);
  }
  const actions = node("div", "import-actions");
  actions.append(
    node("span", `state ${entry.state}`, importStates[entry.state]),
  );
  if (entry.source !== "file" && entry.state === "running") {
    const cancel = button("Cancel import", "secondary", async () => {
      setBusy(cancel, true);
      try {
        await api(`/imports/${entry.id}/cancel`, { method: "POST" });
        void loadImports();
      } catch (error) {
        feedback("import-feedback", error.message, true);
      } finally {
        setBusy(cancel, false);
      }
    });
    actions.append(cancel);
  }
  if (entry.state === "failed" || entry.state === "cancelled") {
    const retry = button(
      entry.source === "file" ? "Choose file to retry" : "Retry",
      "secondary",
      () => {
        if (entry.source === "file") chooseFile(entry.id);
        else void startImport(`/imports/${entry.id}/retry`, undefined, retry);
      },
    );
    retry.dataset.retry = entry.id;
    actions.append(retry);
  }
  item.append(info, actions);
  return item;
}

async function loadImports() {
  if (importsPending) return;
  importsPending = true;
  const version = sessionVersion;
  try {
    const requestedPage = importPage;
    const rows = await api(`/imports?page=${requestedPage}`);
    const imports = rows.slice(0, 20);
    if (version !== sessionVersion) return;
    const snapshot = JSON.stringify(
      imports.map(({ updatedAt, ...entry }) => entry),
    );
    if (snapshot !== importSnapshot) {
      importSnapshot = snapshot;
      const focused = document.activeElement?.dataset.retry;
      $("import-list").replaceChildren(...imports.map(importRow));
      if (focused)
        $("import-list")
          .querySelector(`[data-retry="${CSS.escape(focused)}"]`)
          ?.focus();
    }
    $("import-empty").hidden = imports.length > 0;
    $("import-empty").textContent = "No imports yet.";
    $("import-pages").hidden = importPage === 1 && rows.length <= 20;
    $("import-page-number").textContent = `Page ${importPage}`;
    $("import-prev").disabled = importPage === 1;
    $("import-next").disabled = rows.length <= 20;
  } catch (error) {
    if (version === sessionVersion) {
      $("import-empty").hidden = false;
      $("import-empty").textContent = error.message;
    }
  } finally {
    importsPending = false;
  }
}

async function startImport(path, body, control) {
  setBusy(control, true);
  feedback("import-feedback");
  try {
    await api(path, { method: "POST", body });
    importPage = 1;
    feedback("import-feedback", "Import started. Follow its progress below.");
    void loadImports();
    return true;
  } catch (error) {
    feedback("import-feedback", error.message, true);
    return false;
  } finally {
    setBusy(control, false);
  }
}

async function uploadAudioFiles(files, retryId = null) {
  const list = Array.from(files || []);
  if (!list.length) return;
  const path = retryId ? `/imports/${retryId}/retry-file` : "/imports/file";
  const targets = retryId ? list.slice(0, 1) : list;
  for (const file of targets) {
    const body = new FormData();
    body.append("file", file);
    if (!(await startImport(path, body, $("upload-button")))) break;
  }
}

function chooseFile(retryId = null) {
  fileRetry = retryId;
  $("audio-file").multiple = !retryId;
  $("audio-file").value = "";
  $("audio-file").click();
}

function formatDuration(duration) {
  if (!Number.isFinite(duration) || duration < 0) return "—";
  const seconds = Math.round(duration);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function preview(track) {
  $("preview-title").textContent = track.displayTitle;
  const artist = $("preview-artist");
  artist.textContent = track.artist || "";
  artist.hidden = !track.artist;
  renderThumb(
    $("preview-cover"),
    track.hasCover
      ? `/admin/api/tracks/${encodeURIComponent(track.id)}/cover`
      : null,
  );
  $("preview").hidden = false;
  document.body.classList.add("has-preview");
  previewId = track.id;
  syncPlayingRow();
  const player = $("player");
  player.src = `/admin/api/tracks/${encodeURIComponent(track.id)}/preview`;
  player.play().catch(() => {});
}

function openTrackDialog(track, action) {
  activeTrack = track;
  feedback(`${action}-feedback`);
  if (action === "edit") {
    const fields = $("edit-form").elements;
    for (const name of ["title", "artist", "album", "albumArtist", "year"])
      fields[name].value = track[name] ?? "";
    fields.genre.value = track.genre?.join(", ") ?? "";
  } else {
    $("remove-description").textContent =
      `“${track.displayTitle}” will be removed from the library and from all playlists.`;
  }
  const dialog = $(`${action}-dialog`);
  dialog.removeAttribute("data-closing");
  dialog.showModal();
}

function trackRow(track) {
  const row = node("tr");
  row.dataset.trackId = track.id;
  if (track.id === previewId) row.classList.add("is-playing");
  const names = node("td");
  const cell = node("div", "track-cell");
  const thumb = node("div", "thumb");
  thumb.setAttribute("aria-hidden", "true");
  renderThumb(
    thumb,
    track.hasCover
      ? `/admin/api/tracks/${encodeURIComponent(track.id)}/cover`
      : null,
  );
  const text = node("div", "track-cell-text");
  text.append(node("span", "track-title", track.displayTitle));
  if (track.artist) text.append(node("span", "track-artist", track.artist));
  const duration = formatDuration(track.duration);
  text.append(
    node(
      "span",
      "track-detail-compact",
      [track.source, track.format, duration].filter(Boolean).join(" · "),
    ),
  );
  cell.append(thumb, text);
  names.append(cell);

  const sourceCell = node("td", "track-detail");
  sourceCell.append(node("span", "badge", track.source));

  const formatCell = node("td", "track-detail");
  formatCell.append(node("span", "tag", track.format || "—"));

  const actions = node("td", "actions-col");
  const controls = node("div", "track-actions");
  controls.append(
    button("Preview", "quiet", () => preview(track)),
    button("Edit", "quiet", () => openTrackDialog(track, "edit")),
    button("Details", "quiet", () => openTrackTools(track)),
    button("Remove", "danger-quiet", () => openTrackDialog(track, "remove")),
  );
  for (const control of controls.children) {
    control.setAttribute(
      "aria-label",
      `${control.textContent} ${track.displayTitle}`,
    );
  }
  actions.append(controls);
  row.append(
    names,
    sourceCell,
    formatCell,
    node("td", "track-detail num", duration),
    actions,
  );
  return row;
}

async function loadTracks() {
  const request = ++libraryRequest;
  const version = sessionVersion;
  const current = () =>
    request === libraryRequest && version === sessionVersion;
  updateClearFilters();
  try {
    const filters = new URLSearchParams({
      q: query,
      page: String(page),
      sort: trackSort,
    });
    if (trackSource) filters.set("source", trackSource);
    const { tracks, hasNext } = await api(`/tracks?${filters}`);
    if (!current()) return;
    if (!tracks.length && page > 1) {
      page--;
      void loadTracks();
      return;
    }
    $("track-list").replaceChildren(...tracks.map(trackRow));
    $("track-table").hidden = tracks.length === 0;
    $("library-empty").hidden = tracks.length > 0;
    $("library-empty").textContent =
      query || trackSource
        ? "No tracks match these filters."
        : "No tracks yet.";
    $("pagination").hidden = page === 1 && !hasNext;
    $("page-number").textContent = `Page ${page}`;
    $("prev-page").disabled = page <= 1;
    $("next-page").disabled = !hasNext;
  } catch (error) {
    if (current()) feedback("library-feedback", error.message, true);
  }
}

document.addEventListener("click", (event) => {
  if (!signedIn || event.defaultPrevented || event.button !== 0) return;
  if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  const link = event.target.closest("a[href]");
  if (!link || link.target || link.hasAttribute("download")) return;
  const url = new URL(link.href, location.origin);
  if (url.origin !== location.origin || url.pathname.startsWith("/admin/api"))
    return;
  const targetPage = pathToPage(url.pathname);
  if (!targetPage) return;
  event.preventDefault();
  navigateTo(targetPage);
});

window.addEventListener("popstate", () => {
  const targetPage = pathToPage(location.pathname);
  if (targetPage) navigateTo(targetPage, { push: false });
});

$("login-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  setBusy(event.submitter, true);
  feedback("login-feedback");
  try {
    const body = Object.fromEntries(new FormData(event.currentTarget));
    const user = await api("/login", { method: "POST", body, auth: false });
    $("login-form").reset();
    showDashboard(user);
  } catch (error) {
    feedback("login-feedback", error.message, true);
  } finally {
    setBusy(event.submitter, false);
  }
});

$("refresh-status")?.addEventListener("click", loadHealth);
$("link-form")?.addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const body = Object.fromEntries(new FormData(form));
  if (await startImport("/imports/link", body, event.submitter))
    form.elements.url.value = "";
});

$("link-form")?.elements.url?.addEventListener("input", (event) => {
  const value = event.currentTarget.value.trim();
  const sourceField = $("link-form").elements.source;
  if (/tidal\.com/i.test(value)) sourceField.value = "tidal";
  else if (/youtube\.com|youtu\.be/i.test(value)) sourceField.value = "youtube";
});

$("upload-button")?.addEventListener("click", () => chooseFile());
$("audio-file")?.addEventListener("change", async (event) => {
  const retry = fileRetry;
  fileRetry = null;
  await uploadAudioFiles(event.currentTarget.files, retry);
});

const dropzone = $("import-dropzone");
if (dropzone) {
  let dragDepth = 0;
  dropzone.addEventListener("dragenter", (event) => {
    if (!event.dataTransfer?.types?.includes("Files")) return;
    event.preventDefault();
    dragDepth++;
    dropzone.classList.add("is-dragover");
  });
  dropzone.addEventListener("dragover", (event) => {
    if (!event.dataTransfer?.types?.includes("Files")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  });
  dropzone.addEventListener("dragleave", () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) dropzone.classList.remove("is-dragover");
  });
  dropzone.addEventListener("drop", (event) => {
    event.preventDefault();
    dragDepth = 0;
    dropzone.classList.remove("is-dragover");
    if (event.dataTransfer?.files?.length)
      void uploadAudioFiles(event.dataTransfer.files);
  });
}

$("import-prev")?.addEventListener("click", () => {
  if (importsPending) return;
  importPage--;
  void loadImports();
});
$("import-next")?.addEventListener("click", () => {
  if (importsPending) return;
  importPage++;
  void loadImports();
});

function applyLibraryFilters() {
  query = $("track-query").value.trim();
  trackSource = $("track-source").value;
  trackSort = $("track-sort").value;
  page = 1;
  feedback("library-feedback");
  void loadTracks();
}

$("search-form")?.addEventListener("submit", (event) => {
  event.preventDefault();
  clearTimeout(searchTimer);
  applyLibraryFilters();
});
$("track-query")?.addEventListener("input", () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(applyLibraryFilters, 250);
});
$("track-source")?.addEventListener("change", applyLibraryFilters);
$("track-sort")?.addEventListener("change", applyLibraryFilters);
$("clear-filters")?.addEventListener("click", () => {
  clearTimeout(searchTimer);
  $("search-form").reset();
  applyLibraryFilters();
});

$("prev-page")?.addEventListener("click", () => {
  page--;
  void loadTracks();
});
$("next-page")?.addEventListener("click", () => {
  page++;
  void loadTracks();
});
$("close-preview")?.addEventListener("click", closePreview);
$("player")?.addEventListener("error", () => {
  if (previewId)
    feedback(
      "library-feedback",
      "This track could not be played in the browser.",
      true,
    );
});

for (const action of ["edit", "remove"]) {
  const dialog = $(`${action}-dialog`);
  if (!dialog) continue;
  $(`${action}-form`).addEventListener("submit", async (event) => {
    event.preventDefault();
    const track = activeTrack;
    setBusy(event.submitter, true);
    const body =
      action === "edit"
        ? Object.fromEntries(new FormData(event.currentTarget))
        : undefined;
    if (body) body.year = body.year ? Number(body.year) : null;
    feedback(`${action}-feedback`);
    try {
      await api(`/tracks/${encodeURIComponent(track.id)}`, {
        method: action === "edit" ? "PATCH" : "DELETE",
        body,
      });
      if (action === "remove" && previewId === track.id) closePreview();
      void closeTopLayer(dialog);
      feedback(
        "library-feedback",
        action === "edit" ? "Track updated." : "Track removed.",
      );
      void loadTracks();
    } catch (error) {
      feedback(`${action}-feedback`, error.message, true);
    } finally {
      setBusy(event.submitter, false);
    }
  });
}

document.addEventListener("keydown", (event) => {
  if (
    event.key === "Escape" &&
    !document.querySelector("dialog[open]") &&
    previewId
  ) {
    closePreview();
    return;
  }
  if (event.key !== "/" || event.ctrlKey || event.metaKey || event.altKey)
    return;
  if (document.querySelector("dialog[open]")) return;
  const active = document.activeElement;
  if (
    active &&
    (["INPUT", "TEXTAREA", "SELECT"].includes(active.tagName) ||
      active.isContentEditable)
  )
    return;

  const candidates = [
    $("track-query"),
    $("playlist-filter"),
    $("user-filter"),
    $("link-form")?.elements.url,
  ];
  const target = candidates.find((el) => el && el.offsetParent !== null);
  if (!target) return;
  event.preventDefault();
  target.focus();
  if (typeof target.select === "function") target.select();
});

document.addEventListener("visibilitychange", () => {
  if (signedIn && currentPage === "imports" && !document.hidden)
    void loadImports();
});

window.addEventListener("DOMContentLoaded", () => {
  api("/session", { auth: false })
    .then(showDashboard)
    .catch(() => showSignIn());
});
