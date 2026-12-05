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

async function loadOverview() {
  try {
    const result = await api("/overview");
    const importTotal = (state) =>
      result.imports.find((entry) => entry.state === state)?.total ?? 0;
    const activeImports = importTotal("running");
    const failedImports = importTotal("failed");
    const cells = [
      ["Tracks", result.tracks, "/admin/library", ""],
      ["Playlists", result.playlists, "/admin/playlists", ""],
      ["Users", result.users, "/admin/users", ""],
      [
        "Active imports",
        activeImports,
        "/admin/imports",
        activeImports > 0 ? "is-warning" : "",
      ],
      [
        "Failed imports",
        failedImports,
        "/admin/imports",
        failedImports > 0 ? "is-error" : "",
      ],
    ];
    $("overview-totals").replaceChildren(
      ...cells.map(([label, total, href, tone]) => {
        const link = node("a", "health-cell metric-link");
        link.href = href;
        link.append(
          node("h3", "", label),
          node("p", `metric ${tone}`.trim(), total),
        );
        return link;
      }),
    );
  } catch (error) {
    $("overview-totals").replaceChildren(
      node("p", "feedback error", error.message),
    );
  }
}

async function loadSystem() {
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

let toolTrack;

async function openTrackTools(track) {
  toolTrack = track;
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
  definitions("track-details", [["Status", "Loading details…"]]);
  $("track-access-list").replaceChildren();
  $("track-access-form").hidden = true;
  const dialog = $("track-tools");
  dialog.removeAttribute("data-closing");
  dialog.showModal();
  await Promise.all([
    refreshTrackDetails(track.id),
    refreshTrackAccess(track.id),
  ]);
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
  definitions("track-details", [
    ["Artist", meta.artist || "—"],
    ["Album", meta.album || "—"],
    ["Duration", formatDuration(meta.duration)],
    ["Format", meta.format || "—"],
    ["Sample rate", meta.sampleRate ? `${meta.sampleRate} Hz` : "—"],
    ["File size", `${(result.size / 1048576).toFixed(2)} MB`],
  ]);
}

$("track-lyrics")?.addEventListener("click", async (event) => {
  const result = await action(event.currentTarget, "track-tools-feedback", () =>
    api(`/tracks/${routeId(toolTrack.id)}/lyrics`),
  );
  if (!result) return;
  const content =
    result.plainText || result.lines?.map((line) => line.text).join("\n");
  $("track-lyrics-text").textContent =
    content ||
    (result.status === "instrumental" ? "Instrumental" : "No lyrics found.");
  $("track-lyrics-text").hidden = false;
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

$("track-index")?.addEventListener("click", (event) => {
  void action(
    event.currentTarget,
    "track-tools-feedback",
    () => api(`/tracks/${routeId(toolTrack.id)}/index`, { method: "POST" }),
    "Track is indexed for Song Radio.",
  );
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

document.addEventListener("admin-page", ({ detail: { page } }) => {
  if (page === "overview") void loadOverview();
  if (page === "playlists") void loadPlaylists();
  if (page === "users") void loadUsers();
  if (page === "system") void loadSystem();
});
