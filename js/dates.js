import { MONTH_SHORT } from "./config.js";

/* =====================================================================
   DATE & MULTI-WEEK BATCH WINDOW HELPERS
   ===================================================================== */
function toIsoDate(dt) {
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
}

export function parseIsoDate(iso) {
  const [y, m, d] = String(iso || "").split("-").map(Number);
  return (!y || !m || !d) ? new Date() : new Date(y, m - 1, d, 12, 0, 0);
}

export function formatHumanDate(iso, includeYear = false) {
  const dt = parseIsoDate(iso);
  const base = `${MONTH_SHORT[dt.getMonth()]} ${dt.getDate()}`;
  return includeYear ? `${base}, ${dt.getFullYear()}` : base;
}

export function addDaysIso(iso, delta) {
  const dt = parseIsoDate(iso);
  dt.setDate(dt.getDate() + delta);
  return toIsoDate(dt);
}

export function getMondayIso(iso) {
  const dt = parseIsoDate(iso);
  const day = dt.getDay();
  dt.setDate(dt.getDate() + (day === 0 ? -6 : 1 - day));
  return toIsoDate(dt);
}

export function getWeekDates(mondayIso) {
  return Array.from({ length: 7 }, (_, i) => addDaysIso(mondayIso, i));
}

export function getSessionDates(startIso, endIsoOrWeeks = 1) {
  if (typeof endIsoOrWeeks === "string" && /^\d{4}-\d{2}-\d{2}$/.test(endIsoOrWeeks)) {
    const s = startIso;
    const e = endIsoOrWeeks >= s ? endIsoOrWeeks : s;
    return getDatesInRange(s, e);
  }
  const count = Math.max(1, Math.min(8, Math.round(Number(endIsoOrWeeks) || 1)));
  const mon = getMondayIso(startIso);
  return Array.from({ length: count * 7 }, (_, i) => addDaysIso(mon, i));
}

export function formatSessionRange(startIso, endIsoOrWeeks = 1, includeYear = false) {
  if (typeof endIsoOrWeeks === "string" && /^\d{4}-\d{2}-\d{2}$/.test(endIsoOrWeeks)) {
    const s = startIso;
    const e = endIsoOrWeeks >= s ? endIsoOrWeeks : s;
    if (s === e) return formatHumanDate(s, includeYear);
    return `${formatHumanDate(s)} – ${formatHumanDate(e, includeYear)}`;
  }
  const count = Math.max(1, Math.min(8, Math.round(Number(endIsoOrWeeks) || 1)));
  const mon = getMondayIso(startIso);
  const end = addDaysIso(mon, count * 7 - 1);
  return `${formatHumanDate(mon)} – ${formatHumanDate(end, includeYear)}`;
}

export function getSessionDayCount(startIso, endIso) {
  return getSessionDates(startIso, endIso).length;
}

export function formatSessionDurationBadge(startIso, endIso) {
  const days = getSessionDayCount(startIso, endIso);
  if (days % 7 === 0) {
    const wks = days / 7;
    return `${wks} Wk${wks > 1 ? "s" : ""}`;
  }
  return `${days} Day${days > 1 ? "s" : ""}`;
}

export function getDowIndex(iso) {
  return (parseIsoDate(iso).getDay() + 6) % 7; // 0 = Monday .. 6 = Sunday
}

export function toYearMonth(iso) {
  const s = String(iso || "");
  return /^\d{4}-\d{2}/.test(s) ? s.slice(0, 7) : todayIso.slice(0, 7);
}

export function addMonthsYm(ym, delta) {
  const [y, m] = String(ym || todayIso.slice(0, 7)).split("-").map(Number);
  const dt = new Date((y || 2026), ((m || 1) - 1) + delta, 1, 12, 0, 0);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}`;
}

export function formatMonthLabel(ym) {
  const [y, m] = String(ym || "").split("-").map(Number);
  if (!y || !m) return ym;
  return `${MONTH_SHORT[m - 1]} ${y}`;
}

export function getMonthDates(ym) {
  const [y, m] = String(ym || "").split("-").map(Number);
  const daysInMonth = new Date(y, m, 0).getDate();
  return Array.from({ length: daysInMonth }, (_, i) =>
    `${y}-${String(m).padStart(2, "0")}-${String(i + 1).padStart(2, "0")}`
  );
}

export function getDatesInRange(startIso, endIso) {
  const out = [];
  let cur = startIso;
  let guard = 0;
  while (cur <= endIso && guard < 180) {
    out.push(cur);
    cur = addDaysIso(cur, 1);
    guard++;
  }
  return out;
}

export const todayIso = toIsoDate(new Date());
export const currentMondayIso = getMondayIso(todayIso);
