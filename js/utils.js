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

export function sanitizeImageUrl(u) {
  const s = String(u || "").trim();
  if (!s) return "";
  if (/^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=\s]+$/i.test(s)) {
    return s;
  }
  return sanitizeUrl(s);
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

export function renderMiniMacroBarHtml(pro, carb, fat, width = "100%") {
  const p = Math.max(0, Number(pro) || 0);
  const c = Math.max(0, Number(carb) || 0);
  const f = Math.max(0, Number(fat) || 0);
  const pCal = p * 4;
  const cCal = c * 4;
  const fCal = f * 9;
  const total = pCal + cCal + fCal;
  const widthStyle = typeof width === "number" ? `${width}px` : String(width);

  if (total <= 0) {
    return `<span class="macro-seg-bar is-empty" style="width:${widthStyle};" title="No macro data"></span>`;
  }

  const pPct = Math.round((pCal / total) * 100);
  const cPct = Math.round((cCal / total) * 100);
  const fPct = Math.max(0, 100 - pPct - cPct);
  const title = `Protein ${Math.round(p)}g (${pPct}%) • Carbs ${Math.round(c)}g (${cPct}%) • Fat ${Math.round(f)}g (${fPct}%)`;

  return `
    <span class="macro-seg-bar" style="width:${widthStyle};" title="${esc(title)}" aria-label="${esc(title)}">
      ${pPct > 0 ? `<span class="msb-seg msb-pro" style="flex:${pPct};"></span>` : ""}
      ${cPct > 0 ? `<span class="msb-seg msb-carb" style="flex:${cPct};"></span>` : ""}
      ${fPct > 0 ? `<span class="msb-seg msb-fat" style="flex:${fPct};"></span>` : ""}
    </span>
  `;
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
  const svgIcon = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 180 180"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#10b981"/><stop offset="100%" stop-color="#047857"/></linearGradient></defs><rect width="180" height="180" rx="44" fill="url(#g)"/><path d="M40 94h100c0 28-22 48-50 48S40 122 40 94Z" fill="#ffffff" fill-opacity="0.95"/><path d="M90 84c0-22 14-38 34-40-2 20-16 36-34 40Z" fill="#a7f3d0"/><path d="M90 84c-2-18-13-30-28-32 2 16 12 28 28 32Z" fill="#ffffff" fill-opacity="0.85"/></svg>`;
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
