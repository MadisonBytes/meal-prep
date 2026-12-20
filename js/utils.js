let lockedScrollY = 0;

/* =====================================================================
   VISUAL VIEWPORT TRACKING (KEEPS SHEETS ABOVE MOBILE KEYBOARD)
   ===================================================================== */
export function syncVisualViewport() {
  const root = document.documentElement;
  const vv = window.visualViewport;
  if (vv) {
    const h = Math.max(200, Math.round(vv.height));
    const top = Math.max(0, Math.round(vv.offsetTop));
    root.style.setProperty("--vv-height", `${h}px`);
    root.style.setProperty("--vv-offset-top", `${top}px`);
    const kbOpen = (window.innerHeight - vv.height) > 110;
    root.classList.toggle("keyboard-open", kbOpen);
  } else {
    root.style.setProperty("--vv-height", `${window.innerHeight}px`);
    root.style.setProperty("--vv-offset-top", "0px");
    root.classList.remove("keyboard-open");
  }
}

if (typeof window !== "undefined") {
  syncVisualViewport();
  if (window.visualViewport) {
    window.visualViewport.addEventListener("resize", syncVisualViewport);
    window.visualViewport.addEventListener("scroll", syncVisualViewport);
  }
  window.addEventListener("resize", syncVisualViewport);
  window.addEventListener("focusin", (e) => {
    if (e.target && e.target.closest && e.target.closest(".sheet, .subpage")) {
      syncVisualViewport();
      setTimeout(syncVisualViewport, 120);
      setTimeout(syncVisualViewport, 320);
    }
  });
  window.addEventListener("focusout", () => {
    setTimeout(syncVisualViewport, 120);
  });
}

/* =====================================================================
   ACTION SHEET SCROLL LOCKING & DISMISSAL
   ===================================================================== */
const ALL_SHEET_IDS = [
  "confirm-backdrop",
  "custom-stage-backdrop",
  "meal-edit-backdrop",
  "session-manager-backdrop",
  "picker-backdrop",
  "grocery-group-backdrop",
  "copy-backdrop",
  "agent-backdrop",
  "recipe-detail-backdrop",
  "recipe-modal-backdrop"
];

function anySheetOpen() {
  return ALL_SHEET_IDS.some(id => !document.getElementById(id)?.classList.contains("hidden"));
}

export function openSheet(id) {
  const el = document.getElementById(id);
  if (!el) return;
  if (!document.body.classList.contains("sheet-open")) {
    lockedScrollY = window.scrollY || 0;
    document.body.style.top = `-${lockedScrollY}px`;
    document.body.classList.add("sheet-open");
  }
  el.classList.remove("hidden");
  const body = el.querySelector(".subpage-body, .sheet-body");
  if (body && id !== "agent-backdrop") body.scrollTop = 0;
  syncVisualViewport();
}

export function closeSheet(id) {
  const el = document.getElementById(id);
  if (el) el.classList.add("hidden");
  if (!anySheetOpen() && document.body.classList.contains("sheet-open")) {
    document.body.classList.remove("sheet-open");
    document.body.style.top = "";
    window.scrollTo(0, lockedScrollY);
  }
}
window.closeSheet = closeSheet;

window.handleBackdropClick = function(e, id) {
  if (e.target && e.target.id === id) closeSheet(id);
};

window.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    ALL_SHEET_IDS.forEach(id => {
      if (!document.getElementById(id)?.classList.contains("hidden")) closeSheet(id);
    });
  }
});

export function sanitizeUrl(u) {
  const s = String(u || "").trim();
  if (!s) return "";
  try {
    const p = new URL(s);
    return (p.protocol === "https:" || p.protocol === "http:") ? p.toString() : "";
  } catch (_) { return ""; }
}

let personNameResolver = (pk) => (pk === "p1" ? "Person 1" : "Person 2");

export function setPersonNameResolver(fn) {
  if (typeof fn === "function") personNameResolver = fn;
}

export function renderPersonDotsBadge(eatenBy) {
  const eb = ["both", "p1", "p2"].includes(eatenBy) ? eatenBy : "both";
  if (eb === "p1") return `<span class="person-dots-badge" title="${esc(personNameResolver("p1"))}"><span class="p-dot p1"></span></span>`;
  if (eb === "p2") return `<span class="person-dots-badge" title="${esc(personNameResolver("p2"))}"><span class="p-dot p2"></span></span>`;
  return `<span class="person-dots-badge" title="Both"><span class="p-dot p1"></span><span class="p-dot p2"></span></span>`;
}

export function esc(s) {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

export function toast(msg, isErr = false) {
  const box = document.getElementById("toast-box");
  const el = document.createElement("div");
  el.className = "toast" + (isErr ? " error" : "");
  el.textContent = msg;
  box.appendChild(el);
  setTimeout(() => el.remove(), 2600);
}

export function confirmAction(title, body, onConfirm) {
  document.getElementById("conf-title").textContent = title;
  document.getElementById("conf-body").textContent = body;
  openSheet("confirm-backdrop");
  const close = () => closeSheet("confirm-backdrop");
  document.getElementById("conf-cancel").onclick = close;
  document.getElementById("conf-ok").onclick = () => { close(); onConfirm(); };
}

export function injectDynamicAppIcons() {
  const svgIcon = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 180 180"><rect width="180" height="180" rx="40" fill="#1c1c1e"/><rect x="28" y="42" width="124" height="100" rx="22" fill="none" stroke="#ffffff" stroke-width="8"/><path d="M28 72H152M90 72V142" stroke="#ffffff" stroke-width="8"/><circle cx="59" cy="107" r="14" fill="#10b981"/><circle cx="121" cy="107" r="14" fill="#6366f1"/></svg>`;
  const fav = document.getElementById("dynamic-favicon");
  if (fav) fav.href = `data:image/svg+xml,${encodeURIComponent(svgIcon)}`;

  const canvas = document.createElement("canvas");
  canvas.width = 180;
  canvas.height = 180;
  const ctx = canvas.getContext("2d");
  if (ctx) {
    const img = new Image();
    img.onload = () => {
      ctx.drawImage(img, 0, 0, 180, 180);
      const appleLink = document.getElementById("dynamic-apple-icon");
      if (appleLink) appleLink.href = canvas.toDataURL("image/png");
    };
    img.src = `data:image/svg+xml,${encodeURIComponent(svgIcon)}`;
  }
}
