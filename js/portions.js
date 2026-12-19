import { PREP_STAGE_MAP } from "./config.js";
import { esc } from "./utils.js";
import { renderScopeBar } from "./navigation.js";
import { displayPersonName, macrosForPortions } from "./calendar.js";
import { batchDemandForScope, readoutFor, toNorm } from "./grocery.js";

/* =====================================================================
   PREP DAY & PORTION GUIDE (COLLAPSED BY DEFAULT, STAGED DIRECTIONS)
   ===================================================================== */
const expandedPrepIds = new Set();

window.togglePrepCard = function(recipeId) {
  if (expandedPrepIds.has(recipeId)) expandedPrepIds.delete(recipeId);
  else expandedPrepIds.add(recipeId);
  renderPortions();
};

window.toggleAllPrepCards = function() {
  const batches = batchDemandForScope();
  const allExpanded = batches.length > 0 && batches.every(b => expandedPrepIds.has(b.recipe.id));
  expandedPrepIds.clear();
  if (!allExpanded) {
    batches.forEach(b => expandedPrepIds.add(b.recipe.id));
  }
  renderPortions();
};

export function renderStagesListHtml(stages, ingredients = [], mult = 1) {
  if (!Array.isArray(stages) || !stages.length) return "";
  const ingMap = new Map((Array.isArray(ingredients) ? ingredients : []).filter(Boolean).map(i => [i.id, i]));
  const scale = (Number(mult) > 0) ? Number(mult) : 1;

  return `
    <div class="stage-timeline-list">
      ${stages.map((st, idx) => {
        const meta = PREP_STAGE_MAP[st.station] || PREP_STAGE_MAP.mix;
        const stageIngs = (Array.isArray(st.ingredientIds) ? st.ingredientIds : [])
          .map(id => ingMap.get(id))
          .filter(Boolean);
        const ingChipsHtml = stageIngs.length ? `
          <div class="stage-ing-chips">
            ${stageIngs.map(ing => {
              const norm = toNorm((Number(ing.qty) || 0) * scale, ing.unit);
              const amt = (Number(ing.qty) > 0) ? readoutFor(norm.family, norm.amount, ing.name) : "";
              return `<span class="stage-ing-chip"><strong>${esc(ing.name)}</strong>${amt ? ` <span class="num stage-ing-amt">${esc(amt)}</span>` : ""}</span>`;
            }).join("")}
          </div>
        ` : "";
        return `
          <div class="stage-timeline-row">
            <span class="stage-step-num num">${idx + 1}</span>
            <div class="stage-step-body">
              <div class="stage-step-head">
                <span class="stage-station-badge" style="background:${meta.bg}; color:${meta.text}; border-color:${meta.color}33;">
                  <span>${meta.icon}</span><span>${esc(meta.label)}</span>
                </span>
              </div>
              ${st.instruction ? `<div class="stage-step-text">${esc(st.instruction)}</div>` : ""}
              ${ingChipsHtml}
            </div>
          </div>
        `;
      }).join("")}
    </div>
  `;
}

export function renderPortions() {
  renderScopeBar("portions-scope-bar");
  const batches = batchDemandForScope();
  const toggleBtn = document.getElementById("portions-toggle-all-btn");

  if (!batches.length) {
    document.getElementById("portions-empty").classList.remove("hidden");
    document.getElementById("portions-content").classList.add("hidden");
    if (toggleBtn) toggleBtn.classList.add("hidden");
    return;
  }

  document.getElementById("portions-empty").classList.add("hidden");
  document.getElementById("portions-content").classList.remove("hidden");
  if (toggleBtn) {
    toggleBtn.classList.remove("hidden");
    const allExpanded = batches.every(b => expandedPrepIds.has(b.recipe.id));
    toggleBtn.textContent = allExpanded ? "Collapse All" : "Expand All";
  }

  const p1n = displayPersonName("p1"), p2n = displayPersonName("p2");

  document.getElementById("portions-content").innerHTML = batches.map(b => {
    const r = b.recipe;
    const isExpanded = expandedPrepIds.has(r.id);
    const srv = r.servings > 0 ? r.servings : 1;
    const mult = b.batchMult || Math.max(1, Math.ceil((b.totalSrv / srv) - 1e-6));
    const batchTotalSrv = mult * srv;

    const batchIngHtml = (r.ingredients || []).map(ing => {
      const norm = toNorm((Number(ing.qty) || 0) * mult, ing.unit);
      return `<li><strong>${esc(ing.name)}:</strong> <span class="num">${esc(readoutFor(norm.family, norm.amount, ing.name))}</span></li>`;
    }).join("");

    const renderPersonSplit = (pk, label, personSrv, containerCount) => {
      const m = macrosForPortions(r.id, personSrv);
      const perContainerWeight = (r.totalWeightGrams > 0 && containerCount > 0)
        ? Math.round(((r.totalWeightGrams * (personSrv / srv)) / containerCount))
        : 0;

      return `
        <div class="portion-person-card ${pk}">
          <div style="display:flex; justify-content:space-between; align-items:baseline;">
            <strong style="font-size:15px;">${esc(label)}</strong>
            <span class="cat-pill num">${containerCount} container${containerCount === 1 ? "" : "s"}</span>
          </div>
          <div class="num" style="font-size:13px; font-weight:700; color:var(--text-secondary);">
            ${Number(personSrv.toFixed(2))} total srv • ${Math.round(m.calories)} kcal • ${Math.round(m.protein)}g P
          </div>
          ${perContainerWeight > 0 ? `
            <div class="num" style="font-size:12px; color:var(--text-muted);">
              Approx. weight per container: ~${perContainerWeight} g (${Number((perContainerWeight / 28.3495).toFixed(1))} oz)
            </div>
          ` : ""}
        </div>
      `;
    };

    const hasStages = Array.isArray(r.stages) && r.stages.length > 0;

    return `
      <div class="prep-guide-card ${isExpanded ? "is-expanded" : "is-collapsed"}">
        <div class="prep-card-header" onclick="togglePrepCard('${esc(r.id)}')" role="button" tabindex="0" aria-expanded="${isExpanded}" onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();togglePrepCard('${esc(r.id)}');}">
          <div style="min-width:0; flex:1;">
            <div style="display:flex; flex-wrap:wrap; align-items:center; gap:6px; margin-bottom:4px;">
              <span class="cat-pill">${esc(r.category)}</span>
              <span class="cat-pill num">${mult}× recipe batch (${Number(batchTotalSrv.toFixed(2))} batch srv${Math.abs(batchTotalSrv - b.totalSrv) > 0.02 ? ` • ${Number(b.totalSrv.toFixed(2))} scheduled` : ""})</span>
            </div>
            <h3 style="margin:0; font-size:19px; font-weight:800;">${esc(r.name)}</h3>
          </div>
          <div class="prep-card-header-actions no-print">
            <button type="button" class="btn btn-sm btn-tint-blue" onclick="event.stopPropagation(); openRecipeDetail('${esc(r.id)}')">Full Recipe</button>
            <span class="prep-chevron ${isExpanded ? "open" : ""}" aria-hidden="true">▾</span>
          </div>
        </div>

        <div class="portion-person-grid">
          ${renderPersonSplit("p1", p1n, b.p1Srv, b.p1Count)}
          ${renderPersonSplit("p2", p2n, b.p2Srv, b.p2Count)}
        </div>

        ${isExpanded ? `
          <div class="prep-expanded-details">
            <div class="prep-sub-block">
              <div class="prep-sub-title">Total Batch Ingredients to Cook</div>
              <ul class="batch-ing-list">${batchIngHtml || "<li>No ingredients listed.</li>"}</ul>
            </div>

            <div class="prep-sub-block">
              <div class="prep-sub-title">${hasStages ? "Prep Stages & Cooking Directions" : "Cooking Directions"}</div>
              ${hasStages ? renderStagesListHtml(r.stages, r.ingredients, mult) : ""}
              ${r.steps ? `<div style="font-size:13.5px; white-space:pre-line; line-height:1.5; ${hasStages ? "margin-top:10px; padding-top:10px; border-top:0.5px solid var(--separator); color:var(--text-secondary);" : ""}">${esc(r.steps)}</div>` : (!hasStages ? `<div style="font-size:13.5px; color:var(--text-muted);">Cook batch according to recipe and divide into containers.</div>` : "")}
            </div>
          </div>
        ` : ""}
      </div>
    `;
  }).join("");
}
