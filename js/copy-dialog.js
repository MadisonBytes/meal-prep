import { DAY_NAMES, MEAL_SLOTS } from "./config.js";
import { esc, openSheet, toast } from "./utils.js";
import { addDaysIso, addMonthsYm, currentMondayIso, formatHumanDate, formatMonthLabel, getMondayIso, getMonthDates, getWeekDates, toYearMonth, todayIso } from "./dates.js";
import { emptyDayRecord, getPersonSlotList } from "./models.js";
import { app, getActiveSessionDays, persist } from "./state.js";
import { displayPersonName, renderPlanner } from "./calendar.js";

/* =====================================================================
   SIMPLE 3-TAB COPY SHEET (DAY / WEEK / MONTH — FROM -> TO)
   ===================================================================== */
let copyCtx = {
  mode: "day",
  fromDay: todayIso,
  toDay: addDaysIso(todayIso, 1),
  fromWeek: currentMondayIso,
  toWeek: addDaysIso(currentMondayIso, 7),
  fromMonth: toYearMonth(todayIso),
  toMonth: addMonthsYm(toYearMonth(todayIso), 1)
};

window.openCopyDialog = function() {
  const baseMon = app.activeWeekStart || currentMondayIso;
  const baseDay = app.selectedDayIso || todayIso;
  const baseYm = toYearMonth(baseDay);
  copyCtx = {
    mode: "day",
    fromDay: baseDay,
    toDay: addDaysIso(baseDay, 1),
    fromWeek: baseMon,
    toWeek: addDaysIso(baseMon, 7),
    fromMonth: baseYm,
    toMonth: addMonthsYm(baseYm, 1)
  };
  setCopyMode("day");
  openSheet("copy-backdrop");
};

window.closeCopyDialog = function() { closeSheet("copy-backdrop"); };

window.setCopyMode = function(m) {
  copyCtx.mode = m;
  ["day", "week", "month"].forEach(k => {
    document.getElementById(`copy-mode-${k}`)?.classList.toggle("active", k === m);
  });
  renderCopyDialog();
};

function formatDayMealsList(iso) {
  const rec = getActiveSessionDays()?.[iso] || {};
  const p1n = displayPersonName("p1"), p2n = displayPersonName("p2");
  const lines = [];
  MEAL_SLOTS.forEach(s => {
    const m1 = getPersonSlotList(rec[s], "p1", s).filter(e => e?.recipeId).map(e => app.recipes.find(r => r?.id === e.recipeId)?.name || "Meal");
    const m2 = getPersonSlotList(rec[s], "p2", s).filter(e => e?.recipeId).map(e => app.recipes.find(r => r?.id === e.recipeId)?.name || "Meal");
    if (m1.length || m2.length) {
      const parts = [];
      if (m1.length) parts.push(`${p1n}: ${m1.join(", ")}`);
      if (m2.length) parts.push(`${p2n}: ${m2.join(", ")}`);
      lines.push(`<div><strong>${s}:</strong> ${esc(parts.join(" • "))}</div>`);
    }
  });
  return lines.join("");
}

window.renderCopyDialog = function() {
  const body = document.getElementById("copy-dialog-body");
  if (!body) return;

  if (copyCtx.mode === "day") {
    const listHtml = formatDayMealsList(copyCtx.fromDay) || `<div style="color:var(--text-muted);">No meals scheduled on ${formatHumanDate(copyCtx.fromDay, true)}.</div>`;
    body.innerHTML = `
      <div class="cols-2">
        <div class="field"><label>From Day</label>
          <input type="date" class="control" value="${copyCtx.fromDay}" onchange="copyCtx.fromDay=this.value; renderCopyDialog();" />
        </div>
        <div class="field"><label>To Day</label>
          <input type="date" class="control" value="${copyCtx.toDay}" onchange="copyCtx.toDay=this.value;" />
        </div>
      </div>
      <div class="copy-preview">
        <div style="font-weight:700; color:var(--text-secondary);">Meals in ${formatHumanDate(copyCtx.fromDay, true)}:</div>
        ${listHtml}
      </div>
    `;
    return;
  }

  if (copyCtx.mode === "week") {
    const srcMon = getMondayIso(copyCtx.fromWeek);
    const dstMon = getMondayIso(copyCtx.toWeek);
    const wDates = getWeekDates(srcMon);
    const rows = wDates.map((iso, i) => {
      const inner = formatDayMealsList(iso);
      return `<div style="padding:3px 0; border-bottom:0.5px solid var(--separator);">
        <strong>${DAY_NAMES[i].slice(0, 3)} ${formatHumanDate(iso)}:</strong>
        ${inner ? `<div style="padding-left:8px;">${inner}</div>` : `<span style="color:var(--text-muted);"> Empty</span>`}
      </div>`;
    }).join("");

    body.innerHTML = `
      <div class="cols-2">
        <div class="field"><label>From Week (any day in week)</label>
          <input type="date" class="control" value="${srcMon}" onchange="copyCtx.fromWeek=getMondayIso(this.value); renderCopyDialog();" />
        </div>
        <div class="field"><label>To Week (any day in week)</label>
          <input type="date" class="control" value="${dstMon}" onchange="copyCtx.toWeek=getMondayIso(this.value); renderCopyDialog();" />
        </div>
      </div>
      <div class="copy-preview">
        <div style="font-weight:700; color:var(--text-secondary);">
          From ${formatHumanDate(srcMon)} – ${formatHumanDate(addDaysIso(srcMon, 6))} → To ${formatHumanDate(dstMon)} – ${formatHumanDate(addDaysIso(dstMon, 6), true)}
        </div>
        ${rows}
      </div>
    `;
    return;
  }

  const mDates = getMonthDates(copyCtx.fromMonth);
  const scheduledDays = mDates.filter(iso => formatDayMealsList(iso) !== "");
  const previewItems = scheduledDays.slice(0, 14).map(iso =>
    `<div style="padding:2px 0;"><strong>${formatHumanDate(iso)}:</strong> ${formatDayMealsList(iso)}</div>`
  ).join("");

  body.innerHTML = `
    <div class="cols-2">
      <div class="field"><label>From Month</label>
        <input type="month" class="control" value="${copyCtx.fromMonth}" onchange="copyCtx.fromMonth=this.value; renderCopyDialog();" />
      </div>
      <div class="field"><label>To Month</label>
        <input type="month" class="control" value="${copyCtx.toMonth}" onchange="copyCtx.toMonth=this.value;" />
      </div>
    </div>
    <div class="copy-preview">
      <div style="font-weight:700; color:var(--text-secondary);">
        ${formatMonthLabel(copyCtx.fromMonth)} → ${formatMonthLabel(copyCtx.toMonth)} (${scheduledDays.length} scheduled day${scheduledDays.length === 1 ? "" : "s"})
      </div>
      ${previewItems || `<div style="color:var(--text-muted);">No meals scheduled in ${formatMonthLabel(copyCtx.fromMonth)}.</div>`}
      ${scheduledDays.length > 14 ? `<div style="color:var(--text-muted);">…and ${scheduledDays.length - 14} more day(s)</div>` : ""}
    </div>
  `;
};

window.executeCopyDialog = function() {
  const days = getActiveSessionDays();
  if (copyCtx.mode === "day") {
    if (!copyCtx.fromDay || !copyCtx.toDay) return toast("Pick both From and To days", true);
    if (!days[copyCtx.fromDay]) days[copyCtx.fromDay] = emptyDayRecord();
    if (!days[copyCtx.toDay]) days[copyCtx.toDay] = emptyDayRecord();
    MEAL_SLOTS.forEach(s => {
      days[copyCtx.toDay][s] = JSON.parse(JSON.stringify(days[copyCtx.fromDay][s]));
    });
    app.activeWeekStart = getMondayIso(copyCtx.toDay);
    app.selectedDayIso = copyCtx.toDay;
    closeCopyDialog();
    persist();
    renderPlanner();
    toast(`Copied ${formatHumanDate(copyCtx.fromDay)} to ${formatHumanDate(copyCtx.toDay)}`);
    return;
  }

  if (copyCtx.mode === "week") {
    const srcDates = getWeekDates(getMondayIso(copyCtx.fromWeek));
    const dstDates = getWeekDates(getMondayIso(copyCtx.toWeek));
    srcDates.forEach((sIso, idx) => {
      const dIso = dstDates[idx];
      if (!days[sIso]) days[sIso] = emptyDayRecord();
      if (!days[dIso]) days[dIso] = emptyDayRecord();
      MEAL_SLOTS.forEach(s => {
        days[dIso][s] = JSON.parse(JSON.stringify(days[sIso][s]));
      });
    });
    app.activeWeekStart = dstDates[0];
    app.selectedDayIso = dstDates[0];
    closeCopyDialog();
    persist();
    renderPlanner();
    toast(`Copied week to ${formatHumanDate(dstDates[0])}`);
    return;
  }

  const srcDates = getMonthDates(copyCtx.fromMonth);
  const dstDates = getMonthDates(copyCtx.toMonth);
  const count = Math.min(srcDates.length, dstDates.length);
  for (let i = 0; i < count; i++) {
    const sIso = srcDates[i];
    const dIso = dstDates[i];
    if (!days[sIso]) continue;
    if (!days[dIso]) days[dIso] = emptyDayRecord();
    MEAL_SLOTS.forEach(s => {
      days[dIso][s] = JSON.parse(JSON.stringify(days[sIso][s]));
    });
  }
  app.activeWeekStart = getMondayIso(dstDates[0]);
  app.selectedDayIso = dstDates[0];
  closeCopyDialog();
  persist();
  renderPlanner();
  toast(`Copied ${formatMonthLabel(copyCtx.fromMonth)} to ${formatMonthLabel(copyCtx.toMonth)}`);
};
