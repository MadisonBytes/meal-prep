import { DAY_NAMES, DEFAULT_PERSON_COLORS, PERSON_COLOR_PALETTE } from "./config.js";
import { esc, toast } from "./utils.js";
import { applyPersonColorTheme, getActiveSessionDates, getCurrentDevicePerson, app, normalizePersonHex, persist, setCurrentDevicePerson } from "./state.js";
import { TEMPLATE_SLOTS, normalizeAutofillRules, normalizePersonTemplate, normalizePrepBatchingRules } from "./models.js";
import { getCustomStages } from "./stages.js";
import { balancePortionsForDates, displayPersonName } from "./calendar.js";

/* =====================================================================
   PROFILE, WEEKLY TEMPLATES, MACRO PRIORITY & AUTOFILL BATCHING RULES
   ===================================================================== */
const DAY_SHORT_LABELS = ["M", "T", "W", "T", "F", "S", "S"];
const SLOT_SHORT = { Breakfast: "Brkfst", Lunch: "Lunch", Dinner: "Dinner", Snack: "Snack" };

function summarizePersonTemplate(tpl) {
  const activeIndices = [];
  let totalMeals = 0;
  for (let d = 0; d < 7; d++) {
    const day = tpl.days[d];
    if (day?.enabled) {
      activeIndices.push(d);
      TEMPLATE_SLOTS.forEach(s => { totalMeals += Number(day.slots?.[s]) || 0; });
    }
  }
  if (!activeIndices.length) return "No days active";
  const isConsecutive = activeIndices.every((v, i) => i === 0 || v === activeIndices[i - 1] + 1);
  const daysStr = isConsecutive && activeIndices.length > 1
    ? `${DAY_NAMES[activeIndices[0]].slice(0, 3)}–${DAY_NAMES[activeIndices[activeIndices.length - 1]].slice(0, 3)}`
    : activeIndices.map(i => DAY_NAMES[i].slice(0, 3)).join(", ");
  return `${daysStr} • ${totalMeals} meal${totalMeals === 1 ? "" : "s"}/wk`;
}

function getConsensusSlotCount(tpl, slot) {
  const vals = [];
  for (let d = 0; d < 7; d++) {
    if (tpl.days[d]?.enabled) vals.push(Number(tpl.days[d].slots?.[slot]) || 0);
  }
  if (!vals.length) return 0;
  const first = vals[0];
  return vals.every(v => v === first) ? first : "mixed";
}

function isPresetMatch(tpl, preset) {
  const want = preset === "mon_thu" ? [0, 1, 2, 3]
    : (preset === "mon_fri" ? [0, 1, 2, 3, 4] : [0, 1, 2, 3, 4, 5, 6]);
  for (let d = 0; d < 7; d++) {
    if (Boolean(tpl.days[d]?.enabled) !== want.includes(d)) return false;
  }
  return true;
}

function renderDeviceUserCard() {
  const wrap = document.getElementById("device-user-card");
  if (!wrap) return;
  const cur = getCurrentDevicePerson();
  const p1Name = displayPersonName("p1");
  const p2Name = displayPersonName("p2");

  wrap.innerHTML = `
    <div class="device-user-row">
      <div>
        <h3 style="margin:0; font-size:16px; font-weight:800;">Who's Cooking on This Device?</h3>
        <p style="margin:3px 0 0; font-size:12.5px; color:var(--text-muted);">
          Saved locally on this device so the Prep Timer &amp; Retro track who checked off each sticky note.
        </p>
      </div>
      <div class="ios-segmented device-user-seg" role="group" aria-label="Active cook on this device">
        <button type="button" class="ios-seg-btn ${cur === "p1" ? "active" : ""}" onclick="selectDevicePerson('p1')">
          <span class="p-dot p1"></span><span>${esc(p1Name)}</span>
        </button>
        <button type="button" class="ios-seg-btn ${cur === "p2" ? "active" : ""}" onclick="selectDevicePerson('p2')">
          <span class="p-dot p2"></span><span>${esc(p2Name)}</span>
        </button>
        <button type="button" class="ios-seg-btn ${cur === "" ? "active" : ""}" onclick="selectDevicePerson('')">
          <span>Not Set</span>
        </button>
      </div>
    </div>
  `;
}

window.selectDevicePerson = function(pk) {
  const next = setCurrentDevicePerson(pk);
  renderDeviceUserCard();
  if (typeof window.refreshPrepTimerBar === "function") window.refreshPrepTimerBar();
  toast(next ? `Cooking as ${displayPersonName(next)} on this device` : "Cleared device cook selection");
};

export function renderProfiles() {
  renderDeviceUserCard();
  const wrap = document.getElementById("profiles-grid");
  if (!wrap) return;

  wrap.innerHTML = ["p1", "p2"].map(k => {
    const p = app.people[k] || {};
    const curColor = normalizePersonHex(p.color, DEFAULT_PERSON_COLORS[k]);
    const isCustomColor = !PERSON_COLOR_PALETTE.some(c => c.hex.toLowerCase() === curColor);
    const cal = Math.max(0, Number(p.calories) || 0);
    const pro = Math.max(0, Number(p.protein) || 0);
    const carb = Math.max(0, Number(p.carbs) || 0);
    const fat = Math.max(0, Number(p.fat) || 0);
    const priority = p.macroPriority === "protein" ? "protein" : "calories";
    const tpl = normalizePersonTemplate(p.template, k);
    p.template = tpl;
    const summaryText = summarizePersonTemplate(tpl);
    const enabledDayIndices = [0, 1, 2, 3, 4, 5, 6].filter(d => tpl.days[d]?.enabled);

    return `
      <div class="person-card ${k}">
        <div class="field">
          <label style="display:inline-flex; align-items:center; gap:6px;"><span class="p-dot ${k}"></span>Name</label>
          <input type="text" class="control" style="font-weight:700;" value="${esc(p.name)}" onchange="setPersonField('${k}','name',this.value)" />
        </div>

        <div class="field">
          <label>Profile Color</label>
          <div class="person-color-row">
            ${PERSON_COLOR_PALETTE.map(c => `
              <button
                type="button"
                class="person-color-swatch ${curColor === c.hex.toLowerCase() ? "active" : ""}"
                style="--swatch:${c.hex};"
                title="${esc(c.name)}"
                aria-label="${esc(c.name)} color"
                onclick="setPersonField('${k}','color','${c.hex}')"
              ></button>
            `).join("")}
            <label class="person-color-custom ${isCustomColor ? "active" : ""}" style="--swatch:${curColor};" title="Custom color">
              <span aria-hidden="true">+</span>
              <input type="color" value="${esc(curColor)}" aria-label="Custom profile color" onchange="setPersonField('${k}','color',this.value)" />
            </label>
          </div>
        </div>

        <div class="macro-grid num">
          <div class="macro-cell"><label>Daily kcal</label><input type="number" min="0" step="10" value="${cal}" onchange="setPersonField('${k}','calories',Math.max(0,Number(this.value)||0))" /></div>
          <div class="macro-cell"><label>Protein (g)</label><input type="number" min="0" step="1" value="${pro}" onchange="setPersonField('${k}','protein',Math.max(0,Number(this.value)||0))" /></div>
          <div class="macro-cell"><label>Carbs (g)</label><input type="number" min="0" step="1" value="${carb}" onchange="setPersonField('${k}','carbs',Math.max(0,Number(this.value)||0))" /></div>
          <div class="macro-cell"><label>Fat (g)</label><input type="number" min="0" step="1" value="${fat}" onchange="setPersonField('${k}','fat',Math.max(0,Number(this.value)||0))" /></div>
        </div>

        <!-- Macro Priority Toggle -->
        <div class="priority-box">
          <div class="priority-head">
            <span class="priority-lbl">Balance &amp; Autofill Priority</span>
            <span class="priority-tag ${priority}">${priority === "protein" ? "Protein First" : "Calories First"}</span>
          </div>
          <div class="ios-segmented">
            <button type="button" class="ios-seg-btn ${priority === "calories" ? "active" : ""}" data-prio="calories" onclick="setPersonField('${k}','macroPriority','calories')">Prioritize Calories</button>
            <button type="button" class="ios-seg-btn ${priority === "protein" ? "active" : ""}" data-prio="protein" onclick="setPersonField('${k}','macroPriority','protein')">Prioritize Protein</button>
          </div>
        </div>

        <!-- Weekly Meal Template -->
        <div class="tpl-section">
          <div class="tpl-head">
            <div class="tpl-title">Weekly Meal Template</div>
            <span class="tpl-summary-pill num">${esc(summaryText)}</span>
          </div>

          <div class="tpl-presets">
            <button type="button" class="tpl-preset-btn ${isPresetMatch(tpl, "mon_thu") ? "active" : ""}" onclick="applyPersonDayPreset('${k}','mon_thu')">Mon–Thu</button>
            <button type="button" class="tpl-preset-btn ${isPresetMatch(tpl, "mon_fri") ? "active" : ""}" onclick="applyPersonDayPreset('${k}','mon_fri')">Mon–Fri</button>
            <button type="button" class="tpl-preset-btn ${isPresetMatch(tpl, "all") ? "active" : ""}" onclick="applyPersonDayPreset('${k}','all')">Every Day</button>
          </div>

          <div class="tpl-dow-row" role="group" aria-label="Prep days for ${esc(displayPersonName(k))}">
            ${DAY_SHORT_LABELS.map((lbl, dIdx) => {
              const on = Boolean(tpl.days[dIdx]?.enabled);
              return `<button type="button" class="tpl-dow-pill ${on ? "active" : ""}" title="${DAY_NAMES[dIdx]}" onclick="togglePersonTemplateDay('${k}', ${dIdx})">${lbl}</button>`;
            }).join("")}
          </div>

          <div class="tpl-slots-bar">
            ${TEMPLATE_SLOTS.map(slot => {
              const val = getConsensusSlotCount(tpl, slot);
              const isOn = val === "mixed" || val > 0;
              if (slot === "Snack") {
                const countLabel = val === "mixed" ? "Mix" : (val === 0 ? "Off" : `${val}×`);
                return `
                  <div class="tpl-slot-stepper ${isOn ? "active" : ""}">
                    <span class="tpl-slot-name">Snack</span>
                    <div class="tpl-slot-step-btns num">
                      <button type="button" onclick="stepPersonTemplateSlotAll('${k}','Snack',-1)" aria-label="Decrease snacks">−</button>
                      <span>${countLabel}</span>
                      <button type="button" onclick="stepPersonTemplateSlotAll('${k}','Snack',1)" aria-label="Increase snacks">+</button>
                    </div>
                  </div>
                `;
              }
              const badge = val === "mixed" ? "Mix" : (val > 0 ? "On" : "Off");
              return `
                <button type="button" class="tpl-slot-toggle ${isOn ? "active" : ""}" onclick="togglePersonTemplateSlotAll('${k}','${slot}')">
                  <span class="tpl-slot-name">${SLOT_SHORT[slot]}</span>
                  <span class="tpl-slot-state">${badge}</span>
                </button>
              `;
            }).join("")}
          </div>

          ${enabledDayIndices.length ? `
            <details class="estimator-details tpl-perday-details">
              <summary class="estimator-summary">Customize by day (${enabledDayIndices.length} active)</summary>
              <div class="tpl-perday-list">
                ${enabledDayIndices.map(dIdx => {
                  const slots = tpl.days[dIdx].slots;
                  return `
                    <div class="tpl-perday-row">
                      <span class="tpl-perday-day">${DAY_NAMES[dIdx].slice(0, 3)}</span>
                      <div class="tpl-perday-chips">
                        ${TEMPLATE_SLOTS.map(slot => {
                          const cnt = Number(slots?.[slot]) || 0;
                          const label = slot === "Snack"
                            ? (cnt > 0 ? `Snack ×${cnt}` : "Snack")
                            : SLOT_SHORT[slot];
                          return `<button type="button" class="tpl-day-chip ${cnt > 0 ? "active" : ""} ${slot}" onclick="cyclePersonTemplateDaySlot('${k}', ${dIdx}, '${slot}')">${label}</button>`;
                        }).join("")}
                      </div>
                    </div>
                  `;
                }).join("")}
              </div>
            </details>
          ` : ""}
        </div>

        <!-- Collapsible Quick Target Estimator -->
        <details class="estimator-details">
          <summary class="estimator-summary">Quick Target Estimator</summary>
          <div class="estimator-body stack" style="gap:10px;">
            <div class="cols-4">
              <div class="field"><label>Sex</label>
                <select class="control" onchange="setPersonField('${k}','sex',this.value)">
                  <option value="female" ${p.sex === "female" ? "selected" : ""}>Female</option>
                  <option value="male" ${p.sex === "male" ? "selected" : ""}>Male</option>
                </select></div>
              <div class="field"><label>Age</label><input type="number" class="control num" value="${esc(p.age ?? 30)}" onchange="setPersonField('${k}','age',Number(this.value))" /></div>
              <div class="field"><label>Weight (lb)</label><input type="number" class="control num" value="${esc(p.weightLbs ?? 150)}" onchange="setPersonField('${k}','weightLbs',Number(this.value))" /></div>
              <div class="field"><label>Height (ft/in)</label>
                <div style="display:flex; gap:4px;">
                  <input type="number" class="control num" style="padding:0 6px;" value="${esc(p.heightFt ?? 5)}" onchange="setPersonField('${k}','heightFt',Number(this.value))" />
                  <input type="number" class="control num" style="padding:0 6px;" value="${esc(p.heightIn ?? 6)}" onchange="setPersonField('${k}','heightIn',Number(this.value))" />
                </div></div>
            </div>
            <div class="cols-2">
              <div class="field"><label>Activity</label>
                <select class="control" onchange="setPersonField('${k}','activity',Number(this.value))">
                  <option value="1.2" ${p.activity === 1.2 ? "selected" : ""}>Sedentary (1.2×)</option>
                  <option value="1.375" ${p.activity === 1.375 ? "selected" : ""}>Light (1.375×)</option>
                  <option value="1.55" ${p.activity === 1.55 ? "selected" : ""}>Moderate (1.55×)</option>
                  <option value="1.725" ${p.activity === 1.725 ? "selected" : ""}>Active (1.725×)</option>
                </select></div>
              <div class="field"><label>Goal</label>
                <select class="control" onchange="setPersonField('${k}','goal',this.value)">
                  <option value="lose" ${p.goal === "lose" ? "selected" : ""}>Cut (-450)</option>
                  <option value="maintain" ${p.goal === "maintain" ? "selected" : ""}>Maintain</option>
                  <option value="gain" ${p.goal === "gain" ? "selected" : ""}>Gain (+300)</option>
                </select></div>
            </div>
            <button type="button" class="btn btn-sm btn-primary" onclick="calcPersonMacros('${k}')">Apply Estimated Targets</button>
          </div>
        </details>
      </div>
    `;
  }).join("");

  renderAutofillRulesCard();
}

function renderAutofillRulesCard() {
  const wrap = document.getElementById("autofill-rules-card");
  if (!wrap) return;
  const rules = normalizeAutofillRules(app.autofillRules);
  app.autofillRules = rules;
  const prep = normalizePrepBatchingRules(rules.prepBatching);
  rules.prepBatching = prep;
  const customStages = getCustomStages();

  const modeValue = (r) => {
    if (r.mode === "same_all_week") return "same_all_week";
    if (r.mode === "no_repeats" || r.maxRepeats <= 1) return "no_repeats";
    return `repeat_${r.maxRepeats}`;
  };

  const renderCapOptions = (curVal, maxNum = 6, includeUnlimited = true) => {
    const opts = [];
    for (let i = 1; i <= maxNum; i++) {
      opts.push(`<option value="${i}" ${curVal === i ? "selected" : ""}>${i}</option>`);
    }
    if (includeUnlimited) {
      opts.push(`<option value="99" ${curVal >= 99 ? "selected" : ""}>Unlimited</option>`);
    }
    return opts.join("");
  };

  wrap.innerHTML = `
    <div style="display:flex; align-items:flex-start; justify-content:space-between; gap:10px; flex-wrap:wrap;">
      <div>
        <h3 style="margin:0; font-size:17px; font-weight:800;">Autofill &amp; Batching Rules</h3>
        <p style="margin:3px 0 0; font-size:13px; color:var(--text-muted);">
          Control how often recipes repeat each week for easier batch cooking, and whether meals are shared between ${esc(displayPersonName("p1"))} &amp; ${esc(displayPersonName("p2"))}.
        </p>
      </div>
    </div>

    <div class="rules-list">
      ${TEMPLATE_SLOTS.map(slot => {
        const r = rules[slot];
        const curVal = modeValue(r);
        return `
          <div class="rule-row">
            <div class="rule-slot-col">
              <span class="slot-tag ${slot}">${SLOT_SHORT[slot]}</span>
              <span class="rule-slot-name">${slot}</span>
            </div>
            <div class="rule-controls">
              <select class="control rule-select" aria-label="${slot} repeat rule" onchange="setAutofillRuleRepeat('${slot}', this.value)">
                <option value="same_all_week" ${curVal === "same_all_week" ? "selected" : ""}>Same all week</option>
                <option value="repeat_2" ${curVal === "repeat_2" ? "selected" : ""}>Repeat 2× max</option>
                <option value="repeat_3" ${curVal === "repeat_3" ? "selected" : ""}>Repeat 3× max</option>
                <option value="repeat_4" ${curVal === "repeat_4" ? "selected" : ""}>Repeat 4× max</option>
                <option value="no_repeats" ${curVal === "no_repeats" ? "selected" : ""}>Different daily (1×)</option>
              </select>
              <button type="button" class="rule-share-btn ${r.shared ? "is-shared" : ""}" onclick="toggleAutofillRuleShared('${slot}')" title="Toggle shared vs individual recipes">
                ${r.shared
                  ? `<span class="p-dot p1"></span><span class="p-dot p2"></span><span>Shared</span>`
                  : `<span>Individual</span>`}
              </button>
            </div>
          </div>
        `;
      }).join("")}
      <div class="rule-row">
        <div class="rule-slot-col">
          <span class="slot-tag Side">Side</span>
          <span class="rule-slot-name">Suggested Sides</span>
        </div>
        <div class="rule-controls">
          <span style="font-size:12px; color:var(--text-muted);">Pair to help hit targets</span>
          <button type="button" class="rule-share-btn ${rules.includeSuggestedSides ? "is-shared" : ""}" onclick="toggleAutofillSuggestedSides()" title="Allow Autofill to add a recipe's suggested sides when helpful to hit calorie or protein targets">
            <span>${rules.includeSuggestedSides ? "On" : "Off"}</span>
          </button>
        </div>
      </div>
      <div class="rule-row">
        <div class="rule-slot-col">
          <span class="slot-tag Meal">Batch</span>
          <span class="rule-slot-name">Minimize Leftovers</span>
        </div>
        <div class="rule-controls">
          <span style="font-size:12px; color:var(--text-muted);">Autofill &amp; Balance (~15% flex)</span>
          <button type="button" class="rule-share-btn ${rules.minimizeLeftovers ? "is-shared" : ""}" onclick="toggleAutofillMinimizeLeftovers()" title="Prefer recipes whose batch sizes fit scheduled slots in Autofill, and gently snap portions to whole batches in Balance">
            <span>${rules.minimizeLeftovers ? "On" : "Off"}</span>
          </button>
        </div>
      </div>
    </div>

    <div class="rules-subsection">
      <div>
        <h4 class="rules-subhead">Prep Guide Batched Sections</h4>
        <p class="rules-subcopy">
          Configure kitchen equipment capacity, cook count, and grouping strategy for auto-sectioning sticky notes on the Prep Guide.
        </p>
      </div>

      <div class="rules-list">
        <div class="rule-row">
          <div class="rule-slot-col">
            <span class="rule-icon-tag" aria-hidden="true">👥</span>
            <span class="rule-slot-name">Cooks in Kitchen</span>
          </div>
          <div class="rule-controls">
            <select class="control rule-select" aria-label="Cooks in kitchen" onchange="setPrepBatchingRule('cooksCount', Number(this.value))">
              <option value="1" ${prep.cooksCount === 1 ? "selected" : ""}>1 Cook</option>
              <option value="2" ${prep.cooksCount === 2 ? "selected" : ""}>2 Cooks (Parallel prep)</option>
            </select>
          </div>
        </div>

        <div class="rule-row">
          <div class="rule-slot-col">
            <span class="rule-icon-tag" aria-hidden="true">⏱️</span>
            <span class="rule-slot-name">Start-First Section</span>
          </div>
          <div class="rule-controls">
            <select class="control rule-select rule-select-wide" aria-label="Start-first section behavior" onchange="setPrepBatchingRule('startFirstMode', this.value)">
              <option value="all" ${prep.startFirstMode === "all" ? "selected" : ""}>Slow cooker + passive + roasts</option>
              <option value="slow_cooker_only" ${prep.startFirstMode === "slow_cooker_only" ? "selected" : ""}>Slow cooker only</option>
              <option value="off" ${prep.startFirstMode === "off" ? "selected" : ""}>Off (prep all first)</option>
            </select>
          </div>
        </div>

        <div class="rule-row">
          <div class="rule-slot-col">
            <span class="rule-icon-tag" aria-hidden="true">🧭</span>
            <span class="rule-slot-name">Section Priority</span>
          </div>
          <div class="rule-controls">
            <select class="control rule-select rule-select-wide" aria-label="Section ordering priority" onchange="setPrepBatchingRule('wavePriority', this.value)">
              <option value="fastest" ${prep.wavePriority === "fastest" ? "selected" : ""}>Fastest total time</option>
              <option value="clear_counters" ${prep.wavePriority === "clear_counters" ? "selected" : ""}>Clear counters fastest</option>
              <option value="minimize_dishes" ${prep.wavePriority === "minimize_dishes" ? "selected" : ""}>Minimize dishwashing</option>
            </select>
          </div>
        </div>

        <div class="rule-row">
          <div class="rule-slot-col">
            <span class="rule-icon-tag" aria-hidden="true">🔥</span>
            <span class="rule-slot-name">Stove Burners</span>
          </div>
          <div class="rule-controls">
            <span class="rule-inline-lbl">Active</span>
            <select class="control rule-select rule-select-compact" aria-label="Active burners per round" onchange="setPrepBatchingRule('activeBurners', Number(this.value))">
              ${[1, 2, 3, 4].map(n => `<option value="${n}" ${prep.activeBurners === n ? "selected" : ""}>${n}</option>`).join("")}
            </select>
            <span class="rule-inline-lbl">Simmer</span>
            <select class="control rule-select rule-select-compact" aria-label="Passive simmer burners per round" onchange="setPrepBatchingRule('passiveBurners', Number(this.value))">
              ${[0, 1, 2, 3].map(n => `<option value="${n}" ${prep.passiveBurners === n ? "selected" : ""}>${n}</option>`).join("")}
            </select>
          </div>
        </div>

        <div class="rule-row">
          <div class="rule-slot-col">
            <span class="rule-icon-tag" aria-hidden="true">♨️</span>
            <span class="rule-slot-name">Oven</span>
          </div>
          <div class="rule-controls">
            <span class="rule-inline-lbl">Trays</span>
            <select class="control rule-select rule-select-compact" aria-label="Oven trays per round" onchange="setPrepBatchingRule('ovenTrays', Number(this.value))">
              ${[1, 2, 3, 4].map(n => `<option value="${n}" ${prep.ovenTrays === n ? "selected" : ""}>${n}</option>`).join("")}
            </select>
            <span class="rule-inline-lbl">Temp</span>
            <select class="control rule-select rule-select-compact" aria-label="Oven temperature grouping band" onchange="setPrepBatchingRule('ovenTempBandF', Number(this.value))">
              <option value="0" ${prep.ovenTempBandF === 0 ? "selected" : ""}>Exact</option>
              <option value="25" ${prep.ovenTempBandF === 25 ? "selected" : ""}>±25°F</option>
              <option value="50" ${prep.ovenTempBandF === 50 ? "selected" : ""}>±50°F</option>
            </select>
          </div>
        </div>

        <div class="rule-row">
          <div class="rule-slot-col">
            <span class="rule-icon-tag" aria-hidden="true">🍲</span>
            <span class="rule-slot-name">Slow Cookers</span>
          </div>
          <div class="rule-controls">
            <span class="rule-inline-lbl">Max at once</span>
            <select class="control rule-select rule-select-compact" aria-label="Slow cooker capacity" onchange="setPrepBatchingRule('slowCookers', Number(this.value))">
              ${renderCapOptions(prep.slowCookers, 6, true)}
            </select>
          </div>
        </div>

        ${customStages.map(st => {
          const curCap = prep.customStageCapacities?.[st.key] ?? prep.customApplianceDefault;
          return `
            <div class="rule-row">
              <div class="rule-slot-col">
                <span class="rule-icon-tag" style="background:${esc(st.bg)}; color:${esc(st.text)};" aria-hidden="true">${esc(st.icon || "✨")}</span>
                <span class="rule-slot-name">${esc(st.label)}</span>
              </div>
              <div class="rule-controls">
                <span class="rule-inline-lbl">Max at once</span>
                <select class="control rule-select rule-select-compact" aria-label="${esc(st.label)} capacity" onchange="setPrepCustomStageCapacity('${esc(st.key)}', Number(this.value))">
                  ${renderCapOptions(curCap, 6, true)}
                </select>
              </div>
            </div>
          `;
        }).join("")}

        ${!customStages.length ? `
          <div class="rule-row">
            <div class="rule-slot-col">
              <span class="rule-icon-tag" aria-hidden="true">✨</span>
              <span class="rule-slot-name">Custom Appliances</span>
            </div>
            <div class="rule-controls">
              <span class="rule-inline-lbl">Max at once</span>
              <select class="control rule-select rule-select-compact" aria-label="Custom appliance default capacity" onchange="setPrepBatchingRule('customApplianceDefault', Number(this.value))">
                ${renderCapOptions(prep.customApplianceDefault, 6, true)}
              </select>
            </div>
          </div>
        ` : ""}
      </div>
    </div>
  `;
}

window.setPersonField = function(k, field, val) {
  if (field === "color") {
    app.people[k].color = normalizePersonHex(val, DEFAULT_PERSON_COLORS[k]);
    applyPersonColorTheme(app.people);
  } else {
    app.people[k][field] = val;
    if (app.autoFit) balancePortionsForDates(getActiveSessionDates());
  }
  persist();
  renderProfiles();
};

window.applyPersonDayPreset = function(k, preset) {
  const tpl = normalizePersonTemplate(app.people[k]?.template, k);
  const want = preset === "mon_thu" ? [0, 1, 2, 3]
    : (preset === "mon_fri" ? [0, 1, 2, 3, 4] : [0, 1, 2, 3, 4, 5, 6]);
  for (let d = 0; d < 7; d++) {
    tpl.days[d].enabled = want.includes(d);
  }
  app.people[k].template = tpl;
  persist();
  renderProfiles();
};

window.togglePersonTemplateDay = function(k, dIdx) {
  const tpl = normalizePersonTemplate(app.people[k]?.template, k);
  if (!tpl.days[dIdx]) return;
  tpl.days[dIdx].enabled = !tpl.days[dIdx].enabled;
  app.people[k].template = tpl;
  persist();
  renderProfiles();
};

window.togglePersonTemplateSlotAll = function(k, slot) {
  const tpl = normalizePersonTemplate(app.people[k]?.template, k);
  const cur = getConsensusSlotCount(tpl, slot);
  const nextVal = (cur === "mixed" || cur > 0) ? 0 : 1;
  for (let d = 0; d < 7; d++) {
    if (tpl.days[d]?.enabled) tpl.days[d].slots[slot] = nextVal;
  }
  app.people[k].template = tpl;
  persist();
  renderProfiles();
};

window.stepPersonTemplateSlotAll = function(k, slot, delta) {
  const tpl = normalizePersonTemplate(app.people[k]?.template, k);
  const cur = getConsensusSlotCount(tpl, slot);
  const base = cur === "mixed" ? 1 : cur;
  const maxVal = slot === "Snack" ? 3 : 1;
  const nextVal = Math.max(0, Math.min(maxVal, base + delta));
  for (let d = 0; d < 7; d++) {
    if (tpl.days[d]?.enabled) tpl.days[d].slots[slot] = nextVal;
  }
  app.people[k].template = tpl;
  persist();
  renderProfiles();
};

window.cyclePersonTemplateDaySlot = function(k, dIdx, slot) {
  const tpl = normalizePersonTemplate(app.people[k]?.template, k);
  const day = tpl.days[dIdx];
  if (!day) return;
  const cur = Number(day.slots?.[slot]) || 0;
  const maxVal = slot === "Snack" ? 3 : 1;
  day.slots[slot] = cur >= maxVal ? 0 : cur + 1;
  app.people[k].template = tpl;
  persist();
  renderProfiles();
};

window.setAutofillRuleRepeat = function(slot, val) {
  const rules = normalizeAutofillRules(app.autofillRules);
  if (!rules[slot]) return;
  if (val === "same_all_week") {
    rules[slot].mode = "same_all_week";
    rules[slot].maxRepeats = 7;
  } else if (val === "no_repeats") {
    rules[slot].mode = "no_repeats";
    rules[slot].maxRepeats = 1;
  } else if (val.startsWith("repeat_")) {
    const n = Math.max(1, Math.min(7, Number(val.replace("repeat_", "")) || 2));
    rules[slot].mode = "repeat_n";
    rules[slot].maxRepeats = n;
  }
  app.autofillRules = rules;
  persist();
  renderAutofillRulesCard();
};

window.toggleAutofillRuleShared = function(slot) {
  const rules = normalizeAutofillRules(app.autofillRules);
  if (!rules[slot]) return;
  rules[slot].shared = !rules[slot].shared;
  app.autofillRules = rules;
  persist();
  renderAutofillRulesCard();
};

window.toggleAutofillSuggestedSides = function() {
  const rules = normalizeAutofillRules(app.autofillRules);
  rules.includeSuggestedSides = !rules.includeSuggestedSides;
  app.autofillRules = rules;
  persist();
  renderAutofillRulesCard();
};

window.toggleAutofillMinimizeLeftovers = function() {
  const rules = normalizeAutofillRules(app.autofillRules);
  rules.minimizeLeftovers = !rules.minimizeLeftovers;
  app.autofillRules = rules;
  if (app.autoFit) balancePortionsForDates(getActiveSessionDates());
  persist();
  renderAutofillRulesCard();
};

window.setPrepBatchingRule = function(field, val) {
  const rules = normalizeAutofillRules(app.autofillRules);
  const prep = normalizePrepBatchingRules(rules.prepBatching);
  prep[field] = val;
  rules.prepBatching = normalizePrepBatchingRules(prep);
  app.autofillRules = rules;
  persist();
  renderAutofillRulesCard();
};

window.setPrepCustomStageCapacity = function(stageKey, val) {
  const rules = normalizeAutofillRules(app.autofillRules);
  const prep = normalizePrepBatchingRules(rules.prepBatching);
  prep.customStageCapacities = { ...(prep.customStageCapacities || {}), [stageKey]: val };
  rules.prepBatching = normalizePrepBatchingRules(prep);
  app.autofillRules = rules;
  persist();
  renderAutofillRulesCard();
};

window.calcPersonMacros = function(k) {
  const p = app.people[k];
  const kg = (Number(p.weightLbs) || 150) * 0.453592;
  const cm = (((Number(p.heightFt) || 5) * 12) + (Number(p.heightIn) || 6)) * 2.54;
  const age = Number(p.age) || 30;
  let tdee = ((10 * kg) + (6.25 * cm) - (5 * age) + (p.sex === "male" ? 5 : -161)) * (Number(p.activity) || 1.375);
  if (p.goal === "lose") tdee -= 450;
  if (p.goal === "gain") tdee += 300;
  const cal = Math.max(1200, Math.round(tdee / 10) * 10);
  p.calories = cal;
  p.protein = Math.round((cal * 0.35) / 4);
  p.carbs = Math.round((cal * 0.40) / 4);
  p.fat = Math.round((cal * 0.25) / 9);
  if (app.autoFit) balancePortionsForDates(getActiveSessionDates());
  persist();
  renderProfiles();
  toast(`Updated ${displayPersonName(k)} targets`);
};
