(() => {
  const timers = new WeakMap();
  let lastMessage = "";

  function legacyCopy(text) {
    const previousFocus = document.activeElement;
    const field = Object.assign(document.createElement("textarea"), {
      value: text,
    });
    field.setAttribute("readonly", "");
    field.style.cssText = "position:fixed;inset-block-start:0;opacity:0";
    document.body.append(field);
    field.select();
    try {
      return document.execCommand("copy");
    } finally {
      field.remove();
      if (previousFocus && typeof previousFocus.focus === "function") {
        previousFocus.focus({ preventScroll: true });
      }
    }
  }

  function reportCopy(button, ok) {
    const tip = button.nextElementSibling;
    clearTimeout(timers.get(button));
    button.removeAttribute("data-copied");
    button.removeAttribute("data-failed");

    let message = ok ? "Copied" : "Copy failed";
    if (message === lastMessage) message += "\u00A0";
    lastMessage = message;

    if (tip) tip.textContent = "";
    void button.offsetWidth;
    button.setAttribute(ok ? "data-copied" : "data-failed", "");
    requestAnimationFrame(() => {
      if (tip) tip.textContent = message;
    });

    timers.set(
      button,
      setTimeout(() => {
        button.removeAttribute("data-copied");
        button.removeAttribute("data-failed");
        if (tip) tip.textContent = "";
      }, 2000),
    );
  }

  async function copyFromTarget(button, targetId) {
    const target = document.getElementById(targetId);
    if (!target) return;
    const text = target.matches("input, textarea")
      ? target.value
      : target.innerText.trim();
    if (!text) return;

    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        reportCopy(button, true);
      } else {
        reportCopy(button, legacyCopy(text));
      }
    } catch {
      reportCopy(button, legacyCopy(text));
    }
  }

  document.addEventListener("click", (event) => {
    const copyBtn = event.target.closest("[data-copy-target]");
    if (copyBtn) {
      copyFromTarget(copyBtn, copyBtn.getAttribute("data-copy-target"));
    }
  });

  const menuToggle = document.getElementById("mobile-menu-toggle");
  const mobileNav = document.getElementById("mobile-nav");
  if (menuToggle && mobileNav) {
    menuToggle.addEventListener("click", () => {
      const expanded = menuToggle.getAttribute("aria-expanded") === "true";
      menuToggle.setAttribute("aria-expanded", String(!expanded));
      mobileNav.hidden = expanded;
    });
    mobileNav.addEventListener("click", (event) => {
      if (event.target.closest("a")) {
        menuToggle.setAttribute("aria-expanded", "false");
        mobileNav.hidden = true;
      }
    });
  }

  function initTabGroup(groupEl) {
    const tabs = Array.from(groupEl.querySelectorAll('[role="tab"]'));
    if (!tabs.length) return;

    function activate(nextTab) {
      tabs.forEach((tab) => {
        const selected = tab === nextTab;
        tab.setAttribute("aria-selected", String(selected));
        tab.tabIndex = selected ? 0 : -1;
        const panelId = tab.getAttribute("data-tab-target");
        const panel = panelId ? document.getElementById(panelId) : null;
        if (panel) panel.hidden = !selected;
      });
    }

    tabs.forEach((tab) => {
      tab.addEventListener("click", () => activate(tab));
      tab.addEventListener("keydown", (event) => {
        const idx = tabs.indexOf(tab);
        let nextIdx = idx;
        if (event.key === "ArrowRight") nextIdx = (idx + 1) % tabs.length;
        else if (event.key === "ArrowLeft")
          nextIdx = (idx - 1 + tabs.length) % tabs.length;
        else if (event.key === "Home") nextIdx = 0;
        else if (event.key === "End") nextIdx = tabs.length - 1;
        else return;
        event.preventDefault();
        tabs[nextIdx].focus();
        activate(tabs[nextIdx]);
      });
    });
  }

  document.querySelectorAll("[data-tabs]").forEach(initTabGroup);

  const deployCmdEl = document.getElementById("cmd-deploy-linux");
  const flagButtons = Array.from(document.querySelectorAll("[data-install-flag]"));

  function updateInstallCommand() {
    if (!deployCmdEl) return;
    const activeFlags = [];

    flagButtons.forEach((btn) => {
      if (btn.getAttribute("aria-pressed") === "true") {
        const flag = btn.getAttribute("data-install-flag");
        activeFlags.push(flag === "--dir" ? "--dir /opt/audiostream" : flag);
      }
    });

    const base =
      "curl -fsSL https://raw.githubusercontent.com/PXR05/audiostream/main/install.sh | sh";
    deployCmdEl.textContent = activeFlags.length
      ? `${base} -s -- ${activeFlags.join(" ")}`
      : base;
  }

  flagButtons.forEach((btn) => {
    btn.addEventListener("click", () => {
      const pressed = btn.getAttribute("aria-pressed") === "true";
      btn.setAttribute("aria-pressed", String(!pressed));
      updateInstallCommand();
    });
  });
  updateInstallCommand();

  const pulses = Array.from(document.querySelectorAll(".bus-pulse"));
  pulses.forEach((path, i) => {
    let len = 240;
    try {
      const measured = path.getTotalLength();
      if (measured && Number.isFinite(measured)) len = measured;
    } catch { }
    const dash = 40;
    path.setAttribute("stroke-dasharray", `${dash} ${Math.ceil(len + dash)}`);
    path.style.setProperty("--from", String(dash));
    path.style.setProperty("--to", String(-Math.ceil(len)));
    path.style.setProperty("--dur", `${Math.max(2.0, len / 120).toFixed(2)}s`);
    path.style.setProperty("--delay", `${-(i * 0.6).toFixed(2)}s`);
  });
})();
