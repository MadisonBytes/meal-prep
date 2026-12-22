import { AISLES, APPROX_GRAMS_PER_UNIT, CUSTOM_STAGE_ICONS, CUSTOM_STAGE_PALETTE, MEASURE_UNITS, RECIPE_CATEGORIES } from "./config.js";
import { confirmAction, esc, openSheet, renderPersonDotsBadge, sanitizeImageUrl, sanitizeUrl, toast } from "./utils.js";
import { hydrateRecipe } from "./models.js";
import { app, getGeminiKey, persist } from "./state.js";
import { updateRecipeBadge } from "./navigation.js";
import { displayPersonName } from "./calendar.js";
import { extractJsonPayload } from "./agent.js";
import { computeStageSchedule, formatDurationMin, formatRecipeIngredientAmount, getAllPrepStages, getCustomStages, getPrepStageMeta, renderStagesViewHtml, shortStageLabel, wouldCreateCycle } from "./stages.js";
import { formatLeftoversPillHtml, getPrepContextForRecipe } from "./portions.js";

let preAutofillSnapshot = null;
let recipeCatFilter = "ALL";
let ingRowSeq = 0;
let stageRowSeq = 0;
let activeDetailState = null;

/* =====================================================================
   FULL RECIPE DETAIL VIEW + MANUAL RECIPE EDITOR & SMART AUTOFILL
   ===================================================================== */
let formEatenByVal = "both";
let formSuggestedSides = [];

window.setFormEatenBy = function(val) {
  formEatenByVal = ["both", "p1", "p2"].includes(val) ? val : "both";
  document.querySelectorAll("#f-eaten-by-seg .ios-seg-btn").forEach(btn => {
    btn.classList.toggle("active", btn.dataset.val === formEatenByVal);
  });
};

window.addFormSuggestedSideFromSelect = function(sel) {
  const sideId = sel?.value || "";
  if (!sideId) return;
  if (!formSuggestedSides.includes(sideId)) {
    formSuggestedSides.push(sideId);
  }
  sel.value = "";
  renderFormSuggestedSides(document.getElementById("form-recipe-id")?.value || "");
};

window.removeFormSuggestedSide = function(sideId) {
  formSuggestedSides = formSuggestedSides.filter(id => id !== sideId);
  renderFormSuggestedSides(document.getElementById("form-recipe-id")?.value || "");
};

function renderFormSuggestedSides(currentRecipeId) {
  const wrap = document.getElementById("f-suggested-sides-wrap");
  if (!wrap) return;
  const candidates = app.recipes.map(hydrateRecipe).filter(r => r.id !== currentRecipeId);
  const selected = formSuggestedSides
    .map(sid => candidates.find(r => r.id === sid))
    .filter(Boolean);
  const available = candidates.filter(r => !formSuggestedSides.includes(r.id));
  const availSides = available.filter(r => r.category === "Side");
  const availOthers = available.filter(r => r.category !== "Side");

  const chipsHtml = selected.length ? `
    <div class="compact-sides-chips">
      ${selected.map(r => `
        <span class="selected-side-chip">
          <span>${esc(r.name)}</span>
          <button type="button" class="side-chip-x" onclick="removeFormSuggestedSide('${esc(r.id)}')" aria-label="Remove ${esc(r.name)}">✕</button>
        </span>
      `).join("")}
    </div>
  ` : "";

  const selectHtml = available.length ? `
    <select class="control compact-side-select blank-select" onchange="addFormSuggestedSideFromSelect(this)" aria-label="Add suggested side">
      <option value="" selected>+ Link a side dish…</option>
      ${availSides.length ? `<optgroup label="Sides">${availSides.map(r => `<option value="${esc(r.id)}">${esc(r.name)}</option>`).join("")}</optgroup>` : ""}
      ${availOthers.length ? `<optgroup label="Other Recipes">${availOthers.map(r => `<option value="${esc(r.id)}">${esc(r.name)} (${esc(r.category)})</option>`).join("")}</optgroup>` : ""}
    </select>
  ` : (!selected.length ? `<span class="compact-sides-empty">Add more recipes (like Side dishes) to link them here.</span>` : "");

  wrap.innerHTML = `${chipsHtml}${selectHtml}`;
}

function refreshExistingIngredientsDatalist() {
  const dl = document.getElementById("existing-ingredients-datalist");
  if (!dl) return;
  const names = new Set();
  app.recipes.forEach(r => {
    (r.ingredients || []).forEach(i => {
      const n = String(i.name || "").trim();
      if (n) names.add(n);
    });
  });
  dl.innerHTML = Array.from(names).sort((a, b) => a.localeCompare(b)).map(n => `<option value="${esc(n)}"></option>`).join("");
}

/* =====================================================================
   AUTOMATIC FOOD IMAGE LOOKUP (AI-Refined Queries + Multi-Source Picker)
   ===================================================================== */
const PHOTO_STOP_WORDS = new Set([
  "and", "with", "the", "for", "from", "style", "homemade", "easy", "quick", "simple",
  "healthy", "high", "protein", "low", "carb", "fat", "calorie", "keto", "macro", "friendly",
  "skinny", "light", "meal", "prep", "recipe", "bowl", "bowls", "skillet", "sheet", "pan",
  "one", "pot", "slow", "cooker", "instant", "air", "fryer", "baked", "roasted", "grilled",
  "spicy", "sweet", "savory", "creamy", "crispy", "best", "ultimate", "classic", "loaded"
]);

const BAD_IMAGE_NAME_RE = /\b(logo|icon|map|flag|diagram|chart|coat[_\s-]?of[_\s-]?arms|portrait|nutrition|label|barcode|package|packaging|bottle|cartoon|drawing|sketch|watermark|commons-logo|wiki|ambox|question_book|symbol)\b/i;

function buildLocalPhotoSearchPlan(query, ingredients = []) {
  const clean = String(query || "").replace(/[^a-zA-Z0-9\s-]/g, " ").replace(/\s+/g, " ").trim();
  const rawWords = clean.toLowerCase().split(/\s+/).filter(Boolean);
  const coreWords = rawWords.filter(w => w.length > 2 && !PHOTO_STOP_WORDS.has(w));
  const ingWords = (Array.isArray(ingredients) ? ingredients : [])
    .map(i => (typeof i === "string" ? i : i?.name || ""))
    .map(s => s.toLowerCase().replace(/[^a-z\s]/g, " ").trim())
    .filter(Boolean)
    .slice(0, 4);

  const queries = [];
  if (coreWords.length >= 2) queries.push(coreWords.slice(0, 4).join(" "));
  if (clean && !queries.includes(clean.toLowerCase())) queries.push(clean);
  if (coreWords.length >= 2) {
    const pair = coreWords.slice(0, 2).join(" ");
    if (!queries.includes(pair)) queries.push(pair);
  }
  if (coreWords.length === 1 && ingWords.length) {
    const combo = `${coreWords[0]} ${ingWords[0].split(/\s+/).pop()}`.trim();
    if (!queries.includes(combo)) queries.push(combo);
  }
  if (!queries.length && clean) queries.push(clean);

  const keywords = [...new Set([
    ...coreWords,
    ...ingWords.flatMap(s => s.split(/\s+/).filter(w => w.length > 2 && !PHOTO_STOP_WORDS.has(w)))
  ])].slice(0, 8);

  return { queries: queries.slice(0, 4), keywords, aiUsed: false };
}

async function buildAiPhotoSearchPlan(query, ingredients = [], category = "") {
  const local = buildLocalPhotoSearchPlan(query, ingredients);
  const apiKey = getGeminiKey();
  if (!apiKey || !String(query || "").trim()) return local;

  const ingNames = (Array.isArray(ingredients) ? ingredients : [])
    .map(i => (typeof i === "string" ? i : i?.name || "").trim())
    .filter(Boolean)
    .slice(0, 8);

  try {
    const prompt = [
      `Recipe name: "${String(query).trim()}"`,
      category ? `Category: ${category}` : "",
      ingNames.length ? `Main ingredients: ${ingNames.join(", ")}` : "",
      `Return JSON only: { "queries": string[], "keywords": string[] }.`,
      `"queries": 3 to 4 short, natural dish names (2-4 words each) for searching real plated food photos, ordered from most specific to broadest. Strip meal-prep/diet buzzwords (like "high protein", "meal prep", "macro friendly").`,
      `"keywords": 3 to 6 core food nouns (lowercase) that a matching photo should depict.`
    ].filter(Boolean).join("\n");

    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: prompt }] }],
          generationConfig: {
            temperature: 0.2,
            responseMimeType: "application/json"
          }
        })
      }
    );

    if (!res.ok) return local;
    const data = await res.json();
    const text = data?.candidates?.[0]?.content?.parts?.[0]?.text || "{}";
    const parsed = extractJsonPayload(text);
    const aiQueries = Array.isArray(parsed?.queries)
      ? parsed.queries.map(q => String(q || "").trim()).filter(Boolean).slice(0, 4)
      : [];
    const aiKeywords = Array.isArray(parsed?.keywords)
      ? parsed.keywords.map(k => String(k || "").toLowerCase().trim()).filter(Boolean).slice(0, 8)
      : [];

    if (!aiQueries.length) return local;
    return {
      queries: [...new Set([...aiQueries, ...local.queries])].slice(0, 4),
      keywords: [...new Set([...aiKeywords, ...local.keywords])].slice(0, 8),
      aiUsed: true
    };
  } catch (_) {
    return local;
  }
}

function scorePhotoCandidate(title, keywords, sourceBonus = 0) {
  const hay = String(title || "").toLowerCase();
  if (!hay || BAD_IMAGE_NAME_RE.test(hay)) return -100;
  let hits = 0;
  keywords.forEach(kw => {
    if (kw.length > 2 && hay.includes(kw)) hits += 1;
  });
  return hits * 10 + sourceBonus;
}

async function fetchMealDbCandidates(queries, keywords) {
  const out = [];
  const toTry = queries.slice(0, 3);
  await Promise.all(toTry.map(async (term, qIdx) => {
    try {
      const res = await fetch(`https://www.themealdb.com/api/json/v1/1/search.php?s=${encodeURIComponent(term)}`);
      if (!res.ok) return;
      const data = await res.json();
      const meals = Array.isArray(data?.meals) ? data.meals.slice(0, 4) : [];
      meals.forEach(m => {
        const url = sanitizeUrl(m?.strMealThumb || "");
        if (!url) return;
        const title = String(m?.strMeal || term);
        const score = scorePhotoCandidate(title, keywords, 14 - qIdx * 2);
        // Only keep TheMealDB results that actually share at least one keyword or matched the primary query
        if (score >= 18 || qIdx === 0) {
          out.push({ url, title, source: "TheMealDB", score });
        }
      });
    } catch (_) {}
  }));
  return out;
}

async function fetchWikipediaCandidates(queries, keywords) {
  const out = [];
  const toTry = queries.slice(0, 2);
  await Promise.all(toTry.map(async (term, qIdx) => {
    try {
      const wikiUrl = `https://en.wikipedia.org/w/api.php?action=query&generator=search&gsrsearch=${encodeURIComponent(term + " dish food")}&gsrlimit=6&prop=pageimages&pithumbsize=900&format=json&origin=*`;
      const res = await fetch(wikiUrl);
      if (!res.ok) return;
      const data = await res.json();
      const pages = Object.values(data?.query?.pages || {});
      pages.forEach(p => {
        const src = p?.thumbnail?.source || "";
        const w = Number(p?.thumbnail?.width) || 0;
        const h = Number(p?.thumbnail?.height) || 0;
        const url = sanitizeUrl(src);
        if (!url || BAD_IMAGE_NAME_RE.test(url)) return;
        if ((w && w < 280) || (h && h < 200)) return;
        const title = String(p?.title || term);
        const score = scorePhotoCandidate(title, keywords, 11 - qIdx * 2);
        if (score >= 10) {
          out.push({ url, title, source: "Wikipedia", score });
        }
      });
    } catch (_) {}
  }));
  return out;
}

async function fetchCommonsCandidates(queries, keywords) {
  const out = [];
  const toTry = queries.slice(0, 2);
  await Promise.all(toTry.map(async (term, qIdx) => {
    try {
      const urlApi = `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrsearch=${encodeURIComponent(term + " dish food")}&gsrnamespace=6&gsrlimit=8&prop=imageinfo&iiprop=url|mime|size&iiurlwidth=900&format=json&origin=*`;
      const res = await fetch(urlApi);
      if (!res.ok) return;
      const data = await res.json();
      const pages = Object.values(data?.query?.pages || {});
      pages.forEach(p => {
        const info = p?.imageinfo?.[0];
        if (!info || !/^image\/(jpeg|jpg|png|webp)$/i.test(info.mime || "")) return;
        const w = Number(info.width) || 0;
        const h = Number(info.height) || 0;
        if (w < 400 || h < 300) return;
        const ratio = w / h;
        if (ratio < 0.55 || ratio > 2.2) return;
        const title = String(p?.title || "").replace(/^File:/i, "");
        const url = sanitizeUrl(info.thumburl || info.url || "");
        if (!url || BAD_IMAGE_NAME_RE.test(title) || BAD_IMAGE_NAME_RE.test(url)) return;
        const score = scorePhotoCandidate(title, keywords, 6 - qIdx * 2);
        if (score >= 4) {
          out.push({ url, title, source: "Commons", score });
        }
      });
    } catch (_) {}
  }));
  return out;
}

export async function searchFoodPhotoCandidates(query, ingredients = [], category = "", skipAi = false) {
  const plan = skipAi
    ? buildLocalPhotoSearchPlan(query, ingredients)
    : await buildAiPhotoSearchPlan(query, ingredients, category);
  if (!plan.queries.length) return { candidates: [], plan };

  const [mealDb, wiki, commons] = await Promise.all([
    fetchMealDbCandidates(plan.queries, plan.keywords),
    fetchWikipediaCandidates(plan.queries, plan.keywords),
    fetchCommonsCandidates(plan.queries, plan.keywords)
  ]);

  const seen = new Set();
  const merged = [...mealDb, ...wiki, ...commons]
    .sort((a, b) => b.score - a.score)
    .filter(item => {
      const key = item.url.split("?")[0].toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, 8);

  return { candidates: merged, plan };
}

const GEMINI_IMAGE_MODELS = [
  "gemini-2.5-flash-image",
  "gemini-3.1-flash-image-preview"
];

function compressImageToDataUrl(rawDataUrl, maxWidth = 640, quality = 0.78) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const scale = img.width > maxWidth ? (maxWidth / img.width) : 1;
        const w = Math.max(1, Math.round(img.width * scale));
        const h = Math.max(1, Math.round(img.height * scale));
        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d");
        if (!ctx) return resolve(rawDataUrl);
        ctx.drawImage(img, 0, 0, w, h);
        resolve(canvas.toDataURL("image/jpeg", quality));
      } catch (_) {
        resolve(rawDataUrl);
      }
    };
    img.onerror = () => resolve(rawDataUrl);
    img.src = rawDataUrl;
  });
}

export async function generateGeminiFoodPhoto(name, ingredients = [], category = "") {
  const apiKey = getGeminiKey();
  if (!apiKey || !String(name || "").trim()) return { url: "", error: "no_key" };

  const ingNames = (Array.isArray(ingredients) ? ingredients : [])
    .map(i => (typeof i === "string" ? i : i?.name || "").trim())
    .filter(Boolean)
    .slice(0, 8);

  const prompt = [
    `Editorial food photography of ${String(name).trim()}${category ? ` (${category})` : ""}.`,
    ingNames.length ? `Visible ingredients: ${ingNames.join(", ")}.` : "",
    `Served neatly in a modern ceramic bowl or plate on a bright, clean kitchen counter.`,
    `Soft natural daylight, appetizing colors, shallow depth of field, high-end food blog photo.`,
    `No text, no labels, no watermarks, no hands.`
  ].filter(Boolean).join(" ");

  let lastErr = "";
  for (const model of GEMINI_IMAGE_MODELS) {
    try {
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{ role: "user", parts: [{ text: prompt }] }],
            generationConfig: {
              responseModalities: ["IMAGE"]
            }
          })
        }
      );

      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        lastErr = errJson?.error?.message || `HTTP ${res.status}`;
        continue;
      }

      const data = await res.json();
      const parts = data?.candidates?.[0]?.content?.parts || [];
      const imgPart = parts.find(p => p?.inlineData?.data);
      if (imgPart?.inlineData?.data) {
        const mime = imgPart.inlineData.mimeType || "image/png";
        const rawDataUrl = `data:${mime};base64,${imgPart.inlineData.data}`;
        const compressed = await compressImageToDataUrl(rawDataUrl, 640, 0.78);
        return { url: sanitizeImageUrl(compressed), error: "" };
      }
      lastErr = "No image returned";
    } catch (e) {
      lastErr = e?.message || "Network error";
    }
  }
  return { url: "", error: lastErr || "Generation failed" };
}

export async function lookupFoodImage(query, ingredients = [], category = "") {
  if (getGeminiKey()) {
    const gen = await generateGeminiFoodPhoto(query, ingredients, category);
    if (gen.url) return gen.url;
  }
  const { candidates } = await searchFoodPhotoCandidates(query, ingredients, category);
  return candidates[0]?.url || "";
}

let activePhotoCandidates = [];

function renderPhotoPicker(candidates, searchQuery, aiUsed = false) {
  const box = document.getElementById("f-photo-picker");
  if (!box) return;
  activePhotoCandidates = Array.isArray(candidates) ? candidates : [];
  const currentUrl = sanitizeImageUrl(document.getElementById("f-image-url")?.value || "");

  box.classList.remove("hidden");
  box.innerHTML = `
    <div class="photo-picker-head">
      <span class="photo-picker-meta">${aiUsed ? "✦ Generated photos" : `Search: “${esc(searchQuery)}”`}</span>
      <div style="display:flex; gap:6px; align-items:center;">
        ${aiUsed ? `<button type="button" class="btn btn-xs btn-tint-indigo" onclick="findRecipePhoto()">+ Another</button>` : ""}
        <button type="button" class="btn btn-xs btn-ghost-pill" onclick="closePhotoPicker()">Hide</button>
      </div>
    </div>
    ${!aiUsed ? `
      <div class="photo-picker-search">
        <input type="search" id="f-photo-custom-q" class="control" value="${esc(searchQuery)}" placeholder="Try a simpler dish name…" onkeydown="if(event.key==='Enter'){event.preventDefault(); findRecipePhoto(this.value);}" />
        <button type="button" class="btn btn-xs btn-tint-blue" onclick="findRecipePhoto(document.getElementById('f-photo-custom-q')?.value || '')">Search</button>
      </div>
    ` : ""}
    ${activePhotoCandidates.length ? `
      <div class="photo-picker-grid">
        ${activePhotoCandidates.map((c, idx) => {
          const isSel = currentUrl && currentUrl === c.url;
          return `
            <button type="button" class="photo-picker-item ${isSel ? "is-selected" : ""}" onclick="selectPhotoCandidate(${idx})" title="${esc(c.title)} (${esc(c.source)})">
              <img src="${esc(c.url)}" alt="${esc(c.title)}" loading="lazy" onerror="this.closest('.photo-picker-item').remove()" />
              <span class="photo-picker-check" aria-hidden="true">✓</span>
            </button>
          `;
        }).join("")}
      </div>
    ` : `<div style="font-size:12px; color:var(--text-muted); padding:4px 2px;">No matching food photos found. Try Google ↗ to grab any image URL.</div>`}
  `;
}

window.closePhotoPicker = function() {
  const box = document.getElementById("f-photo-picker");
  if (box) {
    box.classList.add("hidden");
    box.innerHTML = "";
  }
  activePhotoCandidates = [];
};

window.selectPhotoCandidate = function(idx) {
  const item = activePhotoCandidates[idx];
  if (!item?.url) return;
  const imgEl = document.getElementById("f-image-url");
  if (imgEl) imgEl.value = item.url;
  updateFormImagePreview();
  document.querySelectorAll("#f-photo-picker .photo-picker-item").forEach((el, i) => {
    el.classList.toggle("is-selected", i === idx);
  });
};

window.openGoogleImagesForRecipe = function() {
  const name = (document.getElementById("f-name")?.value || "").trim();
  const firstIng = (document.querySelector("#f-ingredients .i-name")?.value || "").trim();
  const q = name || firstIng;
  if (!q) return toast("Enter a recipe name first", true);
  window.open(`https://www.google.com/search?tbm=isch&q=${encodeURIComponent(q)}`, "_blank", "noopener,noreferrer");
};

window.updateFormImagePreview = function() {
  const url = sanitizeImageUrl(document.getElementById("f-image-url")?.value || "");
  const box = document.getElementById("f-image-preview");
  if (!box) return;
  if (url) {
    box.innerHTML = `<img src="${esc(url)}" alt="Meal preview" onerror="this.remove()" />`;
    box.classList.add("has-img");
  } else {
    box.innerHTML = `<span class="photo-thumb-empty">No photo</span>`;
    box.classList.remove("has-img");
  }
};

window.findRecipePhoto = async function(customQuery = "") {
  const isCustom = typeof customQuery === "string" && customQuery.trim().length > 0;
  const name = isCustom ? customQuery.trim() : (document.getElementById("f-name")?.value || "").trim();
  const category = document.getElementById("f-cat")?.value || "";
  const formIngs = Array.from(document.querySelectorAll("#f-ingredients .i-name"))
    .map(el => (el.value || "").trim())
    .filter(Boolean);
  const q = name || formIngs[0] || "";
  if (!q) return toast("Enter a recipe name first", true);

  const btn = document.getElementById("find-photo-btn");
  if (btn) { btn.disabled = true; btn.textContent = "Generating…"; }
  try {
    // Prefer Gemini AI food photography using the user's existing Gemini API key
    if (!isCustom && getGeminiKey()) {
      const gen = await generateGeminiFoodPhoto(q, formIngs, category);
      if (gen.url) {
        const imgEl = document.getElementById("f-image-url");
        if (imgEl) imgEl.value = gen.url;
        updateFormImagePreview();
        const nextList = [
          { url: gen.url, title: q, source: "Gemini AI" },
          ...activePhotoCandidates.filter(c => c.source === "Gemini AI" && c.url !== gen.url)
        ].slice(0, 4);
        renderPhotoPicker(nextList, q, true);
        toast("Generated meal photo with Gemini");
        return;
      }
      toast(`AI photo failed (${gen.error}) — showing web results`, true);
    }

    // Fallback when no Gemini key is set or AI image generation is unavailable
    const { candidates, plan } = await searchFoodPhotoCandidates(q, isCustom ? [] : formIngs, isCustom ? "" : category, isCustom);
    const displayQuery = plan.queries[0] || q;
    const imgEl = document.getElementById("f-image-url");
    if (candidates.length && imgEl && !sanitizeImageUrl(imgEl.value)) {
      imgEl.value = candidates[0].url;
      updateFormImagePreview();
    }
    renderPhotoPicker(candidates, displayQuery, false);
    if (!candidates.length) {
      toast("No photo found — try Google ↗ to grab an image URL", true);
    }
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = "✦ AI Photo"; }
  }
};

function renderMacroDonutHtml(kcal, pro, carb, fat, batchMeta = "") {
  const proCal = Math.max(0, pro * 4);
  const carbCal = Math.max(0, carb * 4);
  const fatCal = Math.max(0, fat * 9);
  const totalMacroCal = Math.max(1, proCal + carbCal + fatCal);
  const proPct = Math.round((proCal / totalMacroCal) * 100);
  const carbPct = Math.round((carbCal / totalMacroCal) * 100);
  const fatPct = Math.max(0, 100 - proPct - carbPct);

  const r = 42;
  const C = 2 * Math.PI * r;
  const pLen = (proPct / 100) * C;
  const cLen = (carbPct / 100) * C;
  const fLen = (fatPct / 100) * C;

  return `
    <div class="tracker-macro-card num">
      <div class="tracker-macro-main">
        <div class="tracker-ring-wrap">
          <svg class="tracker-ring-svg" viewBox="0 0 104 104" aria-hidden="true">
            <circle class="tracker-ring-bg" cx="52" cy="52" r="${r}" />
            <circle class="tracker-ring-seg seg-pro" cx="52" cy="52" r="${r}" stroke-dasharray="${pLen.toFixed(1)} ${(C - pLen).toFixed(1)}" stroke-dashoffset="0" />
            <circle class="tracker-ring-seg seg-carb" cx="52" cy="52" r="${r}" stroke-dasharray="${cLen.toFixed(1)} ${(C - cLen).toFixed(1)}" stroke-dashoffset="${(-pLen).toFixed(1)}" />
            <circle class="tracker-ring-seg seg-fat" cx="52" cy="52" r="${r}" stroke-dasharray="${fLen.toFixed(1)} ${(C - fLen).toFixed(1)}" stroke-dashoffset="${(-(pLen + cLen)).toFixed(1)}" />
          </svg>
          <div class="tracker-ring-center">
            <strong>${kcal}</strong>
            <span>kcal / srv</span>
          </div>
        </div>

        <div class="tracker-bars-col">
          <div class="tracker-bar-row">
            <div class="tracker-bar-head">
              <span class="tracker-dot pro"></span>
              <span class="tracker-bar-lbl">Protein</span>
              <strong class="tracker-bar-val">${pro}g <small>${proPct}%</small></strong>
            </div>
            <div class="tracker-bar-track"><div class="tracker-bar-fill pro" style="width:${proPct}%;"></div></div>
          </div>
          <div class="tracker-bar-row">
            <div class="tracker-bar-head">
              <span class="tracker-dot carb"></span>
              <span class="tracker-bar-lbl">Carbs</span>
              <strong class="tracker-bar-val">${carb}g <small>${carbPct}%</small></strong>
            </div>
            <div class="tracker-bar-track"><div class="tracker-bar-fill carb" style="width:${carbPct}%;"></div></div>
          </div>
          <div class="tracker-bar-row">
            <div class="tracker-bar-head">
              <span class="tracker-dot fat"></span>
              <span class="tracker-bar-lbl">Fat</span>
              <strong class="tracker-bar-val">${fat}g <small>${fatPct}%</small></strong>
            </div>
            <div class="tracker-bar-track"><div class="tracker-bar-fill fat" style="width:${fatPct}%;"></div></div>
          </div>
        </div>
      </div>
      ${batchMeta ? `<div class="tracker-batch-foot">${esc(batchMeta)}</div>` : ""}
    </div>
  `;
}

window.toggleRecipeFavorite = function(e, id) {
  if (e) e.stopPropagation();
  const raw = app.recipes.find(x => x && x.id === id);
  if (!raw) return;
  raw.favorite = !raw.favorite;
  persist();
  renderRecipes();
  refreshOpenRecipeDetail();
};

function renderRecipeDetailContent(id, opts = {}) {
  const raw = app.recipes.find(x => x && x.id === id);
  if (!raw) return false;
  const r = hydrateRecipe(raw);
  const s = r.servings > 0 ? r.servings : 1;
  const fromPrepGuide = Boolean(opts?.fromPrepGuide);
  const prepCtx = fromPrepGuide ? getPrepContextForRecipe(r.id) : null;
  const mult = prepCtx ? prepCtx.mult : 1;
  const stagesToRender = prepCtx ? prepCtx.stages : (r.stages || []);
  const scopeKey = prepCtx ? prepCtx.scopeKey : "";
  const recipeIdForCheck = prepCtx ? r.id : "";

  const headerTitleEl = document.getElementById("detail-header-title");
  if (headerTitleEl) headerTitleEl.textContent = r.name;

  const editBtn = document.getElementById("detail-edit-btn");
  if (editBtn) {
    editBtn.onclick = () => {
      closeSheet("recipe-detail-backdrop");
      openRecipeForm(r.id);
    };
  }

  const linkedSides = (r.suggestedSideIds || [])
    .map(sid => app.recipes.find(x => x && x.id === sid))
    .filter(Boolean)
    .map(hydrateRecipe);

  const ingHtml = (r.ingredients || []).map(i => {
    const amt = formatRecipeIngredientAmount(i, mult);
    return `
      <div class="detail-ing-row">
        <div class="detail-ing-left">
          <strong>${esc(i.name)}</strong>
          <span class="detail-ing-aisle">${esc(i.aisle)}</span>
        </div>
        <div class="detail-ing-right num">
          <div class="detail-ing-qty">${esc(amt)}</div>
          <div class="detail-ing-cal">${Math.round((Number(i.calories) || 0) * mult)} kcal • ${Math.round((Number(i.protein) || 0) * mult)}g P</div>
        </div>
      </div>
    `;
  }).join("");

  const sched = stagesToRender.length ? computeStageSchedule(stagesToRender) : null;
  const batchPill = prepCtx
    ? `<span class="cat-pill num">${mult}× batch (${Number(prepCtx.batchTotalSrv.toFixed(2))} srv${Math.abs(prepCtx.batchTotalSrv - prepCtx.scheduledSrv) > 0.02 ? ` • ${Number(prepCtx.scheduledSrv.toFixed(2))} scheduled` : ""})</span>`
    : `<span class="cat-pill num">${s} batch srv</span>`;
  const leftoverPill = prepCtx
    ? formatLeftoversPillHtml(prepCtx.batchTotalSrv, prepCtx.scheduledSrv)
    : "";
  const donePill = prepCtx
    ? `<span class="cat-pill num ${prepCtx.doneCount === prepCtx.totalSteps && prepCtx.totalSteps > 0 ? "prep-done-pill" : ""}">${prepCtx.doneCount}/${prepCtx.totalSteps} done</span>`
    : "";

  const kcalPerSrv = Math.round(r.totalCalories / s);
  const proPerSrv = Math.round(r.totalProtein / s);
  const carbPerSrv = Math.round(r.totalCarbs / s);
  const fatPerSrv = Math.round(r.totalFat / s);
  const initials = r.name.split(/\s+/).filter(Boolean).slice(0, 2).map(w => w[0]).join("").toUpperCase() || "MP";
  const batchMeta = `${mult > 1 ? `${mult}× batch` : `${s} srv batch`} • ${Math.round(r.totalCalories * mult).toLocaleString()} kcal • ${Math.round(r.totalProtein * mult)}g P • ${Math.round(r.totalCarbs * mult)}g C • ${Math.round(r.totalFat * mult)}g F`;

  document.getElementById("recipe-detail-body").innerHTML = `
    <div class="detail-photo-hero ${r.imageUrl ? "has-photo" : ""}">
      ${r.imageUrl ? `<img class="detail-photo-img" src="${esc(r.imageUrl)}" alt="${esc(r.name)}" onerror="this.closest('.detail-photo-hero').classList.remove('has-photo'); this.remove();" />` : ""}
      <div class="detail-photo-fallback" aria-hidden="true">${esc(initials)}</div>
      <div class="detail-photo-scrim"></div>
      <div class="detail-hero-banner-top">
        <span class="detail-hero-pill">${esc(r.category)}</span>
      </div>
      <div class="detail-photo-caption">
        <h2 class="detail-title">${esc(r.name)}</h2>
        <div class="detail-hero-top" style="margin-bottom:0;">
          ${batchPill}
          ${leftoverPill}
          ${sched?.totalMin ? `<span class="cat-pill num">⏱ ${formatDurationMin(sched.totalMin)}</span>` : ""}
          ${donePill}
          ${renderPersonDotsBadge(r.eatenBy)}
        </div>
      </div>
    </div>

    ${renderMacroDonutHtml(kcalPerSrv, proPerSrv, carbPerSrv, fatPerSrv, batchMeta)}

    ${stagesToRender.length ? `
      <div class="ios-card detail-section">
        <div class="prep-sub-title">Cooking Steps (${stagesToRender.length})</div>
        ${renderStagesViewHtml({ stages: stagesToRender, ingredients: r.ingredients, mult, scopeKey, recipeId: recipeIdForCheck })}
      </div>
    ` : ""}

    ${(r.steps || !stagesToRender.length) ? `
      <div class="ios-card detail-section">
        <div class="prep-sub-title">${stagesToRender.length ? "Additional Notes" : "Directions"}</div>
        <div style="font-size:14.5px; color:var(--text-primary); white-space:pre-line; line-height:1.55;">${esc(r.steps || "No directions added yet.")}</div>
      </div>
    ` : ""}

    <div class="ios-card detail-section">
      <div class="prep-sub-title">Ingredients (${(r.ingredients || []).length})${mult > 1 ? ` • ${mult}× Batch` : ""}</div>
      ${ingHtml || `<div style="font-size:13px; color:var(--text-muted);">No ingredients listed.</div>`}
    </div>

    <div class="detail-bottom-actions">
      ${r.sourceUrl ? `<a class="btn btn-sm btn-pill" href="${esc(r.sourceUrl)}" target="_blank" rel="noopener noreferrer">Original Recipe ↗</a>` : ""}
      <button type="button" class="btn btn-sm btn-danger-tint btn-pill" style="margin-left:auto;" onclick="closeSheet('recipe-detail-backdrop'); deleteRecipe(event, '${esc(r.id)}')">Delete Recipe</button>
    </div>
  `;

  return true;
}

export function refreshOpenRecipeDetail() {
  const backdrop = document.getElementById("recipe-detail-backdrop");
  if (!backdrop || backdrop.classList.contains("hidden") || !activeDetailState) return;
  const body = document.getElementById("recipe-detail-body");
  const prevScroll = body ? body.scrollTop : 0;
  renderRecipeDetailContent(activeDetailState.id, { fromPrepGuide: activeDetailState.fromPrepGuide });
  if (body) body.scrollTop = prevScroll;
}

window.openRecipeDetail = function(id, opts = {}) {
  activeDetailState = { id, fromPrepGuide: Boolean(opts?.fromPrepGuide) };
  if (!renderRecipeDetailContent(id, opts)) return;
  openSheet("recipe-detail-backdrop");
};

function getFormIngredientsList() {
  const list = [];
  document.querySelectorAll("#f-ingredients .ing-macro-card").forEach(c => {
    const id = c.dataset.ingId || "";
    const name = (c.querySelector(".i-name")?.value || "").trim();
    const qty = c.querySelector(".i-qty")?.value ?? "";
    const unit = c.querySelector(".i-unit")?.value || "";
    if (id && name) {
      list.push({ id, name, qty, unit });
    }
  });
  return list;
}

function renderStageIngredientPicker(card) {
  const wrap = card?.querySelector(".stage-ing-picker");
  if (!wrap) return;
  const ings = getFormIngredientsList();
  const selected = card._ingredientIds instanceof Set ? card._ingredientIds : new Set();
  const validIds = new Set(ings.map(i => i.id));
  for (const id of Array.from(selected)) {
    if (!validIds.has(id)) selected.delete(id);
  }
  card._ingredientIds = selected;

  if (!ings.length) {
    wrap.innerHTML = `<span class="stage-ing-empty">Add ingredients above to select them for this stage.</span>`;
    return;
  }

  wrap.innerHTML = ings.map(ing => {
    const isOn = selected.has(ing.id);
    const amtText = (Number(ing.qty) > 0 && ing.unit) ? ` (${ing.qty} ${ing.unit})` : "";
    return `<button type="button" class="stage-ing-toggle ${isOn ? "active" : ""}" data-ing-id="${esc(ing.id)}" onclick="toggleStageIngredient(this)">${isOn ? "✓ " : ""}${esc(ing.name)}<span class="num">${esc(amtText)}</span></button>`;
  }).join("");
}

window.refreshAllStageIngredientPickers = function() {
  document.querySelectorAll("#f-stages .stage-editor-card").forEach(card => {
    renderStageIngredientPicker(card);
  });
};

window.toggleStageIngredient = function(btn) {
  const card = btn?.closest?.(".stage-editor-card");
  const ingId = btn?.dataset?.ingId;
  if (!card || !ingId) return;
  if (!(card._ingredientIds instanceof Set)) card._ingredientIds = new Set();
  if (card._ingredientIds.has(ingId)) card._ingredientIds.delete(ingId);
  else card._ingredientIds.add(ingId);
  renderStageIngredientPicker(card);
};

function readFormSnapshot() {
  const ingredients = [];
  document.querySelectorAll("#f-ingredients .ing-macro-card").forEach(c => {
    ingredients.push({
      id: c.dataset.ingId || "",
      name: c.querySelector(".i-name")?.value || "",
      qty: c.querySelector(".i-qty")?.value ?? "",
      unit: c.querySelector(".i-unit")?.value || "",
      aisle: c.querySelector(".i-aisle")?.value || "",
      calories: c.querySelector(".i-cal")?.value ?? 0,
      protein: c.querySelector(".i-pro")?.value ?? 0,
      carbs: c.querySelector(".i-carb")?.value ?? 0,
      fat: c.querySelector(".i-fat")?.value ?? 0
    });
  });
  const stages = [];
  document.querySelectorAll("#f-stages .stage-editor-card").forEach((c, idx) => {
    const id = c.dataset.stageId || `stg_${idx}`;
    const station = c.querySelector(".s-station")?.value || "mix";
    const instruction = c.querySelector(".s-instruction")?.value || "";
    const durationMin = readStageDurationMin(c);
    const ingredientIds = c._ingredientIds instanceof Set ? Array.from(c._ingredientIds) : [];
    const dependsOn = c._dependsOn instanceof Set ? Array.from(c._dependsOn) : [];
    stages.push({ id, station, instruction, durationMin, delayMin: 0, dependsOn, ingredientIds });
  });
  return {
    name: document.getElementById("f-name")?.value || "",
    category: document.getElementById("f-cat")?.value || "",
    eatenBy: formEatenByVal,
    suggestedSideIds: [...formSuggestedSides],
    servings: document.getElementById("f-servings")?.value || "",
    imageUrl: document.getElementById("f-image-url")?.value || "",
    sourceUrl: document.getElementById("f-source-url")?.value || "",
    stages,
    steps: document.getElementById("f-steps")?.value || "",
    ingredients
  };
}

export function applyFormSnapshot(snap) {
  document.getElementById("f-name").value = snap.name || "";
  const catEl = document.getElementById("f-cat");
  catEl.value = RECIPE_CATEGORIES.includes(snap.category) ? snap.category : "";
  catEl.classList.toggle("blank-select", !catEl.value);

  setFormEatenBy(snap.eatenBy || "both");
  formSuggestedSides = Array.isArray(snap.suggestedSideIds) ? [...snap.suggestedSideIds] : [];
  renderFormSuggestedSides(document.getElementById("form-recipe-id")?.value || "");

  document.getElementById("f-servings").value = snap.servings || "";
  const imgEl = document.getElementById("f-image-url");
  if (imgEl) imgEl.value = sanitizeImageUrl(snap.imageUrl || "");
  updateFormImagePreview();
  document.getElementById("f-source-url").value = sanitizeUrl(snap.sourceUrl || "");
  document.getElementById("f-steps").value = snap.steps || "";

  const wrap = document.getElementById("f-ingredients");
  wrap.innerHTML = "";
  const hydratedSnap = hydrateRecipe({
    ...snap,
    servings: Number(snap.servings) || 1
  });
  const ingsToRender = (snap.ingredients?.length ? snap.ingredients : [{}]).map((rawIng, idx) => ({
    ...rawIng,
    id: rawIng.id || hydratedSnap.ingredients[idx]?.id || `ing_${Date.now()}_${++ingRowSeq}`
  }));
  ingsToRender.forEach(i => addIngredientField(i, false));

  const stagesWrap = document.getElementById("f-stages");
  if (stagesWrap) {
    stagesWrap.innerHTML = "";
    const hydratedStages = (Array.isArray(snap.stages) ? snap.stages : []).map((st, idx) => {
      const hs = hydratedSnap.stages[idx];
      return {
        ...st,
        id: st.id || hs?.id || `stg_${Date.now()}_${++stageRowSeq}`,
        durationMin: Number(st.durationMin) > 0 ? Number(st.durationMin) : (hs?.durationMin || 10),
        delayMin: Number(st.delayMin) > 0 ? Number(st.delayMin) : (hs?.delayMin || 0),
        dependsOn: Array.isArray(st.dependsOn) ? st.dependsOn : (hs?.dependsOn || []),
        ingredientIds: (Array.isArray(st.ingredientIds) && st.ingredientIds.length)
          ? st.ingredientIds
          : (hs?.ingredientIds || [])
      };
    });
    hydratedStages.forEach(st => addStageField(st, false));
    renderStageQuickAddButtons();
    refreshAllStageDependentsAndPreview();
  }
  refreshAllStageIngredientPickers();
  recalcFormMacros();
}

window.openRecipeForm = function(id = null) {
  preAutofillSnapshot = null;
  closePhotoPicker();
  document.getElementById("undo-autofill-btn")?.classList.add("hidden");
  document.getElementById("f-eb-p1").textContent = displayPersonName("p1");
  document.getElementById("f-eb-p2").textContent = displayPersonName("p2");
  refreshExistingIngredientsDatalist();
  openSheet("recipe-modal-backdrop");

  const found = id ? app.recipes.find(x => x && x.id === id) : null;
  if (found) {
    const h = hydrateRecipe(found);
    document.getElementById("recipe-form-title").textContent = "Edit Recipe";
    document.getElementById("form-recipe-id").value = h.id;
    applyFormSnapshot(h);
    return;
  }

  document.getElementById("recipe-form-title").textContent = "New Recipe";
  document.getElementById("form-recipe-id").value = "";
  document.getElementById("f-name").value = "";
  const catEl = document.getElementById("f-cat");
  catEl.value = "";
  catEl.classList.add("blank-select");
  setFormEatenBy("both");
  formSuggestedSides = [];
  renderFormSuggestedSides("");
  document.getElementById("f-servings").value = "";
  const imgEl = document.getElementById("f-image-url");
  if (imgEl) imgEl.value = "";
  updateFormImagePreview();
  document.getElementById("f-source-url").value = "";
  document.getElementById("f-steps").value = "";

  const wrap = document.getElementById("f-ingredients");
  wrap.innerHTML = "";
  addIngredientField({ name: "", qty: "", unit: "", aisle: "", calories: "", protein: "", carbs: "", fat: "" }, false);
  const stagesWrap = document.getElementById("f-stages");
  if (stagesWrap) stagesWrap.innerHTML = "";
  renderStageQuickAddButtons();
  refreshAllStageDependentsAndPreview();
  recalcFormMacros();
};

window.closeRecipeForm = function() { closeSheet("recipe-modal-backdrop"); };

const WEIGHT_TO_GRAMS = { g: 1, kg: 1000, oz: 28.3495, lb: 453.592 };
const VOLUME_TO_ML = { ml: 1, l: 1000, tsp: 4.92892, tbsp: 14.7868, "fl oz": 29.5735, cup: 236.588, pint: 473.176, quart: 946.353, gal: 3785.41 };
const COUNT_UNITS = new Set(["pcs", "servings"]);

function unitConversionRatio(newQty, newUnit, baseQty, baseUnit) {
  if (!(baseQty > 0) || !(newQty >= 0)) return null;
  if (newQty === 0) return 0;
  if (!newUnit || !baseUnit || newUnit === baseUnit) return newQty / baseQty;
  if (WEIGHT_TO_GRAMS[newUnit] && WEIGHT_TO_GRAMS[baseUnit]) {
    return (newQty * WEIGHT_TO_GRAMS[newUnit]) / (baseQty * WEIGHT_TO_GRAMS[baseUnit]);
  }
  if (VOLUME_TO_ML[newUnit] && VOLUME_TO_ML[baseUnit]) {
    return (newQty * VOLUME_TO_ML[newUnit]) / (baseQty * VOLUME_TO_ML[baseUnit]);
  }
  if (!COUNT_UNITS.has(newUnit) && !COUNT_UNITS.has(baseUnit) && APPROX_GRAMS_PER_UNIT[newUnit] && APPROX_GRAMS_PER_UNIT[baseUnit]) {
    return (newQty * APPROX_GRAMS_PER_UNIT[newUnit]) / (baseQty * APPROX_GRAMS_PER_UNIT[baseUnit]);
  }
  return null;
}

function findKnownIngredientNutrition(rawName) {
  const target = String(rawName || "").trim().toLowerCase();
  if (!target) return null;
  for (const r of app.recipes) {
    for (const ing of (r?.ingredients || [])) {
      if (!ing) continue;
      if (String(ing.name || "").trim().toLowerCase() !== target) continue;
      const qty = Number(ing.qty) || 0;
      const cal = Number(ing.calories) || 0;
      const pro = Number(ing.protein) || 0;
      const carb = Number(ing.carbs) || 0;
      const fat = Number(ing.fat) || 0;
      if (qty > 0 && (cal > 0 || pro > 0 || carb > 0 || fat > 0)) {
        return {
          qty,
          unit: MEASURE_UNITS.includes(ing.unit) ? ing.unit : "oz",
          aisle: AISLES.includes(ing.aisle) ? ing.aisle : "",
          cal,
          pro,
          carb,
          fat
        };
      }
    }
  }
  return null;
}

function captureIngredientBaseline(row) {
  if (!row) return;
  const qty = Number(row.querySelector(".i-qty")?.value) || 0;
  const unit = row.querySelector(".i-unit")?.value || "";
  const cal = Number(row.querySelector(".i-cal")?.value) || 0;
  const pro = Number(row.querySelector(".i-pro")?.value) || 0;
  const carb = Number(row.querySelector(".i-carb")?.value) || 0;
  const fat = Number(row.querySelector(".i-fat")?.value) || 0;
  if (qty > 0 && (cal > 0 || pro > 0 || carb > 0 || fat > 0)) {
    row._nutrBase = { qty, unit, cal, pro, carb, fat };
  }
}

window.onIngredientMacroInput = function(el) {
  const row = el?.closest?.(".ing-macro-card");
  captureIngredientBaseline(row);
  recalcFormMacros();
};

window.onIngredientPortionChange = function(el) {
  const row = el?.closest?.(".ing-macro-card");
  if (!row) {
    recalcFormMacros();
    return;
  }

  const qtyRaw = row.querySelector(".i-qty")?.value;
  const newQty = Math.max(0, Number(qtyRaw) || 0);
  const newUnit = row.querySelector(".i-unit")?.value || "";

  if (!row._nutrBase) {
    const known = findKnownIngredientNutrition(row.querySelector(".i-name")?.value);
    if (known) {
      row._nutrBase = { qty: known.qty, unit: known.unit, cal: known.cal, pro: known.pro, carb: known.carb, fat: known.fat };
      const aisleEl = row.querySelector(".i-aisle");
      if (aisleEl && !aisleEl.value && known.aisle) {
        aisleEl.value = known.aisle;
        aisleEl.classList.remove("blank-select");
      }
    }
  }

  if (row._nutrBase) {
    const ratio = unitConversionRatio(newQty, newUnit, row._nutrBase.qty, row._nutrBase.unit);
    if (ratio !== null) {
      const roundMacro = (v) => Math.round(v * 10) / 10;
      row.querySelector(".i-cal").value = Math.round(row._nutrBase.cal * ratio);
      row.querySelector(".i-pro").value = roundMacro(row._nutrBase.pro * ratio);
      row.querySelector(".i-carb").value = roundMacro(row._nutrBase.carb * ratio);
      row.querySelector(".i-fat").value = roundMacro(row._nutrBase.fat * ratio);
    } else if (newQty > 0) {
      captureIngredientBaseline(row);
    }
  }

  recalcFormMacros();
  refreshAllStageIngredientPickers();
};

window.onIngredientNameChange = function(el) {
  const row = el?.closest?.(".ing-macro-card");
  if (row) {
    const hasMacros =
      (Number(row.querySelector(".i-cal")?.value) || 0) > 0 ||
      (Number(row.querySelector(".i-pro")?.value) || 0) > 0 ||
      (Number(row.querySelector(".i-carb")?.value) || 0) > 0 ||
      (Number(row.querySelector(".i-fat")?.value) || 0) > 0;

    if (!hasMacros) {
      const known = findKnownIngredientNutrition(el.value);
      if (known) {
        row._nutrBase = { qty: known.qty, unit: known.unit, cal: known.cal, pro: known.pro, carb: known.carb, fat: known.fat };
        const aisleEl = row.querySelector(".i-aisle");
        if (aisleEl && !aisleEl.value && known.aisle) {
          aisleEl.value = known.aisle;
          aisleEl.classList.remove("blank-select");
        }
        const unitEl = row.querySelector(".i-unit");
        if (unitEl && !unitEl.value && known.unit) {
          unitEl.value = known.unit;
          unitEl.classList.remove("blank-select");
        }
        if ((Number(row.querySelector(".i-qty")?.value) || 0) > 0) {
          onIngredientPortionChange(el);
          return;
        }
      }
    }
  }
  recalcFormMacros();
  refreshAllStageIngredientPickers();
};

window.removeIngredientField = function(btn) {
  btn?.closest?.(".ing-macro-card")?.remove();
  recalcFormMacros();
  refreshAllStageIngredientPickers();
};

window.addIngredientField = function(ing = {}, refreshStages = true) {
  const wrap = document.getElementById("f-ingredients");
  const row = document.createElement("div");
  const ingId = String(ing.id || "").trim() || `ing_${Date.now()}_${++ingRowSeq}`;
  const unitVal = MEASURE_UNITS.includes(ing.unit) ? ing.unit : "";
  const aisleVal = AISLES.includes(ing.aisle) ? ing.aisle : "";
  row.className = "ing-macro-card";
  row.dataset.ingId = ingId;
  row.innerHTML = `
    <div class="ing-top-grid">
      <div class="ing-name-row">
        <input type="text" list="existing-ingredients-datalist" class="control i-name" placeholder="Ingredient name" value="${esc(ing.name || "")}" oninput="onIngredientNameChange(this)" />
        <button type="button" class="btn btn-sm btn-danger-tint ing-del-btn" onclick="removeIngredientField(this)" aria-label="Remove ingredient">✕</button>
      </div>
      <div class="ing-measure-row">
        <input type="number" class="control i-qty num" step="any" min="0" placeholder="Qty" value="${ing.qty ?? ""}" oninput="onIngredientPortionChange(this)" />
        <select class="control i-unit ${unitVal ? "" : "blank-select"}" onchange="this.classList.toggle('blank-select', !this.value); onIngredientPortionChange(this);">
          <option value="" disabled ${unitVal ? "" : "selected"}>Unit…</option>
          ${MEASURE_UNITS.map(u => `<option value="${u}" ${unitVal === u ? "selected" : ""}>${u}</option>`).join("")}
        </select>
        <select class="control i-aisle ${aisleVal ? "" : "blank-select"}" onchange="this.classList.toggle('blank-select', !this.value);">
          <option value="" disabled ${aisleVal ? "" : "selected"}>Aisle…</option>
          ${AISLES.map(a => `<option value="${a}" ${aisleVal === a ? "selected" : ""}>${a}</option>`).join("")}
        </select>
      </div>
    </div>
    <div class="ing-bottom-grid num">
      <div class="mini-field"><span>kcal</span><input type="number" class="control i-cal num" min="0" step="1" value="${ing.calories ?? ""}" placeholder="0" oninput="onIngredientMacroInput(this)" /></div>
      <div class="mini-field"><span>Protein</span><input type="number" class="control i-pro num" min="0" step="any" value="${ing.protein ?? ""}" placeholder="0" oninput="onIngredientMacroInput(this)" /></div>
      <div class="mini-field"><span>Carbs</span><input type="number" class="control i-carb num" min="0" step="any" value="${ing.carbs ?? ""}" placeholder="0" oninput="onIngredientMacroInput(this)" /></div>
      <div class="mini-field"><span>Fat</span><input type="number" class="control i-fat num" min="0" step="any" value="${ing.fat ?? ""}" placeholder="0" oninput="onIngredientMacroInput(this)" /></div>
    </div>
  `;
  captureIngredientBaseline(row);
  wrap.appendChild(row);
  if (refreshStages) refreshAllStageIngredientPickers();
};

function inferStationFromText(line) {
  const s = String(line || "").toLowerCase();
  if (/\b(slow cook|slow-cook|crockpot|crock pot|crock-pot|on low for|on high for)\b/.test(s)) return "slow_cooker";
  if (/\b(blend|blender|puree|food processor|smoothie|emulsify|pulse)\b/.test(s)) return "blend";
  if (/\b(bake|roast|broil|oven|sheet pan|air fry|400°|425°|375°|350°|preheat)\b/.test(s)) return "oven";
  if (/\b(boil|simmer|skillet|pan|saut[eé]|sear|brown|fry|stove|stovetop|steam|reduce|wok)\b/.test(s)) return "stove";
  if (/\b(chop|dice|slice|mince|cut|trim|peel|core|julienne|shred|grate|cube)\b/.test(s)) return "cut";
  return "mix";
}

function inferDurationFromText(line, station) {
  const s = String(line || "").toLowerCase();
  const hrMatch = s.match(/(\d+(?:\.\d+)?)\s*(?:hr|hrs|hour|hours)\b/);
  if (hrMatch) return Math.max(1, Math.round(Number(hrMatch[1]) * 60));
  const minMatch = s.match(/(\d+)\s*(?:–|-|to)?\s*(\d+)?\s*(?:min|mins|minute|minutes)\b/);
  if (minMatch) return Math.max(1, Math.round(Number(minMatch[2] || minMatch[1])));
  if (station === "slow_cooker") return 240;
  if (station === "oven") return 25;
  if (station === "stove") return 15;
  return 8;
}

function matchIngredientsInLine(line, ings) {
  const lower = String(line || "").toLowerCase();
  const matched = [];
  ings.forEach(ing => {
    const clean = ing.name.toLowerCase().replace(/\([^)]*\)/g, "").trim();
    if (!clean) return;
    if (lower.includes(clean)) {
      matched.push(ing.id);
      return;
    }
    const words = clean.split(/\s+/).filter(w => w.length >= 4);
    if (words.some(w => lower.includes(w))) {
      matched.push(ing.id);
    }
  });
  return matched;
}

/* =====================================================================
   CUSTOM PREP STAGE CREATOR & MANAGER
   ===================================================================== */
let customStageDraft = { editKey: "", label: "", icon: "🥘", paletteIdx: 0 };

function renderStageQuickAddButtons() {
  const wrap = document.getElementById("f-stage-quick-add");
  if (!wrap) return;
  const all = getAllPrepStages();
  wrap.innerHTML = [
    ...all.map(ps => `
      <button type="button" class="btn btn-xs stage-quick-btn ${ps.custom ? "is-custom" : ""}" style="${ps.custom ? `background:${ps.bg}; color:${ps.text}; border-color:${ps.color}44;` : ""}" onclick="addStageField({ station: '${esc(ps.key)}' })">+ ${ps.icon} ${esc(ps.label)}</button>
    `),
    `<button type="button" class="btn btn-xs stage-quick-btn stage-quick-add-custom" onclick="openCustomStageSheet()">+ Custom Stage</button>`
  ].join("");
}

function refreshAllStageStationSelects() {
  const all = getAllPrepStages();
  document.querySelectorAll("#f-stages .stage-editor-card").forEach(card => {
    const sel = card.querySelector(".s-station");
    if (!sel) return;
    const curVal = sel.value;
    const exists = all.some(s => s.key === curVal);
    sel.innerHTML = all.map(ps => `<option value="${esc(ps.key)}" ${ps.key === curVal ? "selected" : ""}>${ps.icon} ${esc(ps.label)}</option>`).join("");
    if (!exists && curVal) {
      const fb = getPrepStageMeta(curVal);
      const opt = document.createElement("option");
      opt.value = curVal;
      opt.textContent = `${fb.icon} ${fb.label}`;
      opt.selected = true;
      sel.appendChild(opt);
    }
    const meta = getPrepStageMeta(sel.value);
    card.style.borderLeftColor = meta.color;
  });
}

function renderCustomStageSheetBody() {
  const body = document.getElementById("cs-modal-body");
  if (!body) return;
  const pal = CUSTOM_STAGE_PALETTE[customStageDraft.paletteIdx] || CUSTOM_STAGE_PALETTE[0];
  const saved = getCustomStages();
  const isEditing = Boolean(customStageDraft.editKey);

  body.innerHTML = `
    <div class="cs-form-card">
      <div class="cs-form-head">
        <strong>${isEditing ? "Edit Custom Stage" : "New Custom Stage"}</strong>
        <span class="stage-station-badge" style="background:${pal.bg}; color:${pal.text}; border-color:${pal.color}44;">
          <span>${esc(customStageDraft.icon || "✨")}</span>
          <span>${esc(customStageDraft.label.trim() || "Preview")}</span>
        </span>
      </div>

      <div class="cs-input-row">
        <div class="field" style="flex:0 0 76px;">
          <label for="cs-icon-input">Icon</label>
          <input type="text" id="cs-icon-input" class="control cs-icon-input" maxlength="4" value="${esc(customStageDraft.icon)}" oninput="onCustomStageDraftInput()" placeholder="✨" />
        </div>
        <div class="field" style="flex:1; min-width:0;">
          <label for="cs-label-input">Stage Name</label>
          <input type="text" id="cs-label-input" class="control" maxlength="28" value="${esc(customStageDraft.label)}" oninput="onCustomStageDraftInput()" placeholder="e.g., Air Fryer, Marinate, Rice Cooker…" />
        </div>
      </div>

      <div class="field">
        <label>Quick Icons</label>
        <div class="cs-emoji-grid">
          ${CUSTOM_STAGE_ICONS.map(ic => `
            <button type="button" class="cs-emoji-btn ${customStageDraft.icon === ic ? "active" : ""}" onclick="selectCustomStageIcon('${esc(ic)}')">${ic}</button>
          `).join("")}
        </div>
      </div>

      <div class="field">
        <label>Color</label>
        <div class="cs-palette-row">
          ${CUSTOM_STAGE_PALETTE.map((p, idx) => `
            <button type="button" class="cs-swatch ${customStageDraft.paletteIdx === idx ? "active" : ""}" style="background:${p.color};" title="${esc(p.name)}" aria-label="${esc(p.name)}" onclick="selectCustomStageColor(${idx})"></button>
          `).join("")}
        </div>
      </div>

      <div style="display:flex; gap:8px; flex-wrap:wrap; margin-top:4px;">
        ${isEditing ? `<button type="button" class="btn btn-sm" onclick="resetCustomStageForm()">Cancel Edit</button>` : ""}
        <button type="button" class="btn btn-sm btn-blue" style="flex:1;" onclick="saveCustomStage(false)">${isEditing ? "Save Changes" : "Save Stage"}</button>
        ${!isEditing ? `<button type="button" class="btn btn-sm btn-tint-green" style="flex:1;" onclick="saveCustomStage(true)">Save &amp; Add to Recipe</button>` : ""}
      </div>
    </div>

    <div class="cs-saved-section">
      <div class="prep-sub-title">Saved Custom Stages (${saved.length})</div>
      ${saved.length ? `
        <div class="cs-saved-list">
          ${saved.map(st => `
            <div class="cs-saved-row">
              <span class="stage-station-badge" style="background:${st.bg}; color:${st.text}; border-color:${st.color}44;">
                <span>${st.icon}</span><span>${esc(st.label)}</span>
              </span>
              <div style="display:flex; gap:6px;">
                <button type="button" class="btn btn-xs btn-tint-blue" onclick="useCustomStageInRecipe('${esc(st.key)}')">+ Use</button>
                <button type="button" class="btn btn-xs" onclick="startEditCustomStage('${esc(st.key)}')">Edit</button>
                <button type="button" class="btn btn-xs btn-danger-tint" onclick="deleteCustomStage('${esc(st.key)}')" aria-label="Delete ${esc(st.label)}">✕</button>
              </div>
            </div>
          `).join("")}
        </div>
      ` : `<div style="font-size:13px; color:var(--text-muted);">No custom stages saved yet. Create one above to reuse across all recipes!</div>`}
    </div>
  `;
}

window.openCustomStageSheet = function(editKey = "") {
  if (editKey) {
    window.startEditCustomStage(editKey, false);
  } else {
    customStageDraft = { editKey: "", label: "", icon: "🥘", paletteIdx: 0 };
  }
  renderCustomStageSheetBody();
  openSheet("custom-stage-backdrop");
};

window.onCustomStageDraftInput = function() {
  customStageDraft.label = document.getElementById("cs-label-input")?.value || "";
  customStageDraft.icon = (document.getElementById("cs-icon-input")?.value || "").trim() || "✨";
  const pal = CUSTOM_STAGE_PALETTE[customStageDraft.paletteIdx] || CUSTOM_STAGE_PALETTE[0];
  const preview = document.querySelector("#cs-modal-body .cs-form-head .stage-station-badge");
  if (preview) {
    preview.innerHTML = `<span>${esc(customStageDraft.icon)}</span><span>${esc(customStageDraft.label.trim() || "Preview")}</span>`;
    preview.style.background = pal.bg;
    preview.style.color = pal.text;
    preview.style.borderColor = `${pal.color}44`;
  }
};

window.selectCustomStageIcon = function(icon) {
  customStageDraft.icon = icon;
  renderCustomStageSheetBody();
};

window.selectCustomStageColor = function(idx) {
  customStageDraft.paletteIdx = idx;
  renderCustomStageSheetBody();
};

window.startEditCustomStage = function(key, rerender = true) {
  const found = getCustomStages().find(s => s.key === key);
  if (!found) return;
  const pIdx = Math.max(0, CUSTOM_STAGE_PALETTE.findIndex(p => p.color === found.color));
  customStageDraft = {
    editKey: found.key,
    label: found.label,
    icon: found.icon,
    paletteIdx: pIdx
  };
  if (rerender) renderCustomStageSheetBody();
};

window.resetCustomStageForm = function() {
  customStageDraft = { editKey: "", label: "", icon: "🥘", paletteIdx: 0 };
  renderCustomStageSheetBody();
};

window.saveCustomStage = function(addToCurrentRecipe = false) {
  const label = (document.getElementById("cs-label-input")?.value || customStageDraft.label || "").trim();
  const icon = (document.getElementById("cs-icon-input")?.value || customStageDraft.icon || "✨").trim() || "✨";
  if (!label) return toast("Enter a stage name first", true);

  const pal = CUSTOM_STAGE_PALETTE[customStageDraft.paletteIdx] || CUSTOM_STAGE_PALETTE[0];
  if (!Array.isArray(app.customStages)) app.customStages = [];

  let savedKey = customStageDraft.editKey;
  if (savedKey) {
    const idx = app.customStages.findIndex(s => s.key === savedKey);
    if (idx > -1) {
      app.customStages[idx] = { ...app.customStages[idx], label, icon, color: pal.color, bg: pal.bg, text: pal.text, custom: true };
    }
    toast(`Updated "${label}"`);
  } else {
    const slug = label.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "") || "stage";
    savedKey = `custom_${slug}_${Date.now().toString(36).slice(-4)}`;
    app.customStages.push({ key: savedKey, label, icon, color: pal.color, bg: pal.bg, text: pal.text, custom: true });
    toast(`Saved stage "${label}"`);
  }

  persist();
  renderStageQuickAddButtons();
  refreshAllStageStationSelects();
  refreshAllStageDependentsAndPreview();
  renderRecipes();

  if (addToCurrentRecipe) {
    addStageField({ station: savedKey });
    closeSheet("custom-stage-backdrop");
    return;
  }

  customStageDraft = { editKey: "", label: "", icon: "🥘", paletteIdx: (customStageDraft.paletteIdx + 1) % CUSTOM_STAGE_PALETTE.length };
  renderCustomStageSheetBody();
};

window.useCustomStageInRecipe = function(key) {
  addStageField({ station: key });
  closeSheet("custom-stage-backdrop");
};

window.deleteCustomStage = function(key) {
  const found = getCustomStages().find(s => s.key === key);
  if (!found) return;
  confirmAction("Delete Custom Stage?", `Remove "${found.label}" from your saved stages? Existing recipes using it will keep their steps.`, () => {
    app.customStages = getCustomStages().filter(s => s.key !== key);
    if (customStageDraft.editKey === key) customStageDraft = { editKey: "", label: "", icon: "🥘", paletteIdx: 0 };
    persist();
    renderStageQuickAddButtons();
    refreshAllStageStationSelects();
    refreshAllStageDependentsAndPreview();
    renderRecipes();
    renderCustomStageSheetBody();
    toast(`Removed "${found.label}"`);
  });
};

/* =====================================================================
   STAGE EDITOR CARDS + DEPENDENCIES + LIVE GANTT PREVIEW
   ===================================================================== */
function readStageDurationMin(card) {
  const raw = Number(card?.querySelector(".s-duration")?.value) || 0;
  const unit = card?.dataset?.durationUnit === "hr" ? "hr" : "min";
  if (raw <= 0) return 10;
  return Math.max(1, Math.round(unit === "hr" ? raw * 60 : raw));
}

function setStageDurationInputs(card, durationMin, preferUnit = null) {
  const durEl = card?.querySelector(".s-duration");
  if (!card || !durEl) return;
  const mins = Math.max(1, Math.round(Number(durationMin) || 10));
  const unit = preferUnit || ((mins >= 60 && mins % 15 === 0) ? "hr" : "min");
  card.dataset.durationUnit = unit;
  if (unit === "hr") {
    durEl.min = "0.1";
    durEl.step = "any";
    durEl.value = Number((mins / 60).toFixed(2));
  } else {
    durEl.min = "1";
    durEl.step = "1";
    durEl.value = mins;
  }
  card.querySelectorAll(".s-dur-unit-btn").forEach(b => {
    b.classList.toggle("active", b.dataset.unit === unit);
  });
}

window.setStageDurationUnit = function(btn, nextUnit) {
  const card = btn?.closest?.(".stage-editor-card");
  if (!card) return;
  const unit = nextUnit === "hr" ? "hr" : "min";
  const curUnit = card.dataset.durationUnit === "hr" ? "hr" : "min";
  if (curUnit === unit) return;
  const curMins = readStageDurationMin(card);
  setStageDurationInputs(card, curMins, unit);
  refreshAllStageDependentsAndPreview();
};

function getFormStagesList() {
  const list = [];
  document.querySelectorAll("#f-stages .stage-editor-card").forEach((card, idx) => {
    const id = card.dataset.stageId || `stg_${idx}`;
    const station = card.querySelector(".s-station")?.value || "mix";
    const instruction = (card.querySelector(".s-instruction")?.value || "").trim();
    const durationMin = readStageDurationMin(card);
    const dependsOn = card._dependsOn instanceof Set ? Array.from(card._dependsOn) : [];
    const ingredientIds = card._ingredientIds instanceof Set ? Array.from(card._ingredientIds) : [];
    list.push({ id, station, instruction, durationMin, delayMin: 0, dependsOn, ingredientIds });
  });
  return list;
}

window.refreshAllStageDependentsAndPreview = function() {
  const stages = getFormStagesList();
  const sched = computeStageSchedule(stages);
  const itemById = new Map(sched.items.map(it => [it.id, it]));
  const validStageIds = new Set(stages.map(s => s.id));

  // Update summary line
  const sumEl = document.getElementById("f-stages-summary");
  if (sumEl) {
    if (!stages.length) {
      sumEl.textContent = "No stages yet";
    } else {
      const savedTxt = sched.timeSavedMin > 0 ? ` • ⚡ saves ${formatDurationMin(sched.timeSavedMin)} parallel` : "";
      sumEl.textContent = `${stages.length} stage${stages.length === 1 ? "" : "s"} • ⏱ ${formatDurationMin(sched.totalMin)} total${savedTxt}`;
    }
  }

  // Update each stage card's step badge, timing readout, and dependency picker
  document.querySelectorAll("#f-stages .stage-editor-card").forEach((card, idx) => {
    const sid = card.dataset.stageId;
    if (!(card._dependsOn instanceof Set)) card._dependsOn = new Set();
    for (const d of Array.from(card._dependsOn)) {
      if (!validStageIds.has(d) || d === sid) card._dependsOn.delete(d);
    }

    const numEl = card.querySelector(".stage-card-num");
    if (numEl) numEl.textContent = `#${idx + 1}`;

    const schedItem = itemById.get(sid);
    const timeEl = card.querySelector(".stage-card-window");
    if (timeEl && schedItem) {
      const isParallel = schedItem.dependsOn.length === 0;
      timeEl.innerHTML = isParallel
        ? `<span class="stage-window-par">⚡ ${formatDurationMin(schedItem.startMin)}–${formatDurationMin(schedItem.endMin)}</span>`
        : `<span>⏱ ${formatDurationMin(schedItem.startMin)}–${formatDurationMin(schedItem.endMin)}</span>`;
    }

    const depWrap = card.querySelector(".stage-dep-picker");
    if (!depWrap) return;
    const others = stages.filter(s => s.id !== sid);
    if (!others.length) {
      depWrap.innerHTML = `<span class="stage-ing-empty">Add another stage to set inputs.</span>`;
      return;
    }

    const selectedDeps = card._dependsOn;
    const noneChip = `
      <button type="button" class="stage-dep-toggle is-none ${selectedDeps.size === 0 ? "active" : ""}" onclick="clearStageDependencies(this)" title="No prior stage inputs">None</button>
    `;
    const otherChips = others.map(other => {
      const otherItem = itemById.get(other.id);
      const isOn = selectedDeps.has(other.id);
      const cyclic = !isOn && wouldCreateCycle(stages, sid, other.id);
      const meta = getPrepStageMeta(other.station);
      const lbl = shortStageLabel(other, meta);
      return `
        <button type="button" class="stage-dep-toggle ${isOn ? "active" : ""}" ${cyclic ? "disabled title='Would create a circular dependency'" : ""} data-dep-id="${esc(other.id)}" onclick="toggleStageDependency(this)">
          ${isOn ? "✓ " : ""}#${otherItem?.stepNum || "?"} ${meta.icon} ${esc(lbl)}
        </button>
      `;
    }).join("");

    depWrap.innerHTML = `${noneChip}${otherChips}`;
  });
};

window.updateFormStagesSummary = window.refreshAllStageDependentsAndPreview;

window.toggleStageDependency = function(btn) {
  const card = btn?.closest?.(".stage-editor-card");
  const depId = btn?.dataset?.depId;
  if (!card || !depId) return;
  if (!(card._dependsOn instanceof Set)) card._dependsOn = new Set();
  if (card._dependsOn.has(depId)) {
    card._dependsOn.delete(depId);
  } else {
    const stages = getFormStagesList();
    if (wouldCreateCycle(stages, card.dataset.stageId, depId)) {
      return toast("Can't add circular dependency", true);
    }
    card._dependsOn.add(depId);
  }
  refreshAllStageDependentsAndPreview();
};

window.clearStageDependencies = function(btn) {
  const card = btn?.closest?.(".stage-editor-card");
  if (!card) return;
  card._dependsOn = new Set();
  refreshAllStageDependentsAndPreview();
};

window.onStageStationChange = function(sel) {
  const card = sel?.closest?.(".stage-editor-card");
  const meta = getPrepStageMeta(sel?.value);
  if (card) {
    card.style.borderLeftColor = meta.color;
    // Gently bump default duration if user switches to slow cooker from a short default
    if (sel?.value === "slow_cooker" && readStageDurationMin(card) <= 15) {
      setStageDurationInputs(card, 240, "hr");
    }
  }
  refreshAllStageDependentsAndPreview();
};

window.moveStageField = function(btn, dir) {
  const card = btn?.closest?.(".stage-editor-card");
  const wrap = document.getElementById("f-stages");
  if (!card || !wrap) return;
  if (dir < 0 && card.previousElementSibling) {
    wrap.insertBefore(card, card.previousElementSibling);
  } else if (dir > 0 && card.nextElementSibling) {
    wrap.insertBefore(card.nextElementSibling, card);
  }
  refreshAllStageDependentsAndPreview();
};

window.removeStageField = function(btn) {
  btn?.closest?.(".stage-editor-card")?.remove();
  refreshAllStageDependentsAndPreview();
};

window.addStageField = function(st = {}, refresh = true) {
  const wrap = document.getElementById("f-stages");
  if (!wrap) return;
  const allStations = getAllPrepStages();
  const station = String(st.station || "").trim() || "cut";
  const meta = getPrepStageMeta(station);
  const stageId = String(st.id || "").trim() || `stg_${Date.now()}_${++stageRowSeq}`;
  const defaultDur = station === "slow_cooker" ? 240 : (station === "oven" ? 25 : (station === "stove" ? 15 : 10));
  const durationMin = Math.max(1, Math.round(Number(st.durationMin) || defaultDur));
  const initUnit = (durationMin >= 60 && durationMin % 15 === 0) ? "hr" : "min";
  const initVal = initUnit === "hr" ? Number((durationMin / 60).toFixed(2)) : durationMin;

  const card = document.createElement("div");
  card.className = "stage-editor-card";
  card.dataset.stageId = stageId;
  card.dataset.durationUnit = initUnit;
  card.style.borderLeftColor = meta.color;
  card._ingredientIds = new Set(Array.isArray(st.ingredientIds) ? st.ingredientIds.map(String) : []);
  card._dependsOn = new Set(Array.isArray(st.dependsOn) ? st.dependsOn.map(String) : []);

  const hasStationInAll = allStations.some(ps => ps.key === station);
  const stationOptionsHtml = [
    ...allStations.map(ps => `<option value="${esc(ps.key)}" ${ps.key === station ? "selected" : ""}>${ps.icon} ${esc(ps.label)}</option>`),
    !hasStationInAll ? `<option value="${esc(station)}" selected>${meta.icon} ${esc(meta.label)}</option>` : ""
  ].join("");

  card.innerHTML = `
    <div class="stage-editor-top">
      <div class="stage-editor-left">
        <span class="stage-card-num num">#1</span>
        <select class="control s-station" onchange="onStageStationChange(this)">
          ${stationOptionsHtml}
        </select>
        <span class="stage-card-window num"></span>
      </div>
      <div class="stage-order-actions">
        <button type="button" class="btn btn-xs" onclick="moveStageField(this, -1)" title="Move up" aria-label="Move stage up">↑</button>
        <button type="button" class="btn btn-xs" onclick="moveStageField(this, 1)" title="Move down" aria-label="Move stage down">↓</button>
        <button type="button" class="btn btn-xs btn-danger-tint" onclick="removeStageField(this)" aria-label="Remove stage">✕</button>
      </div>
    </div>

    <div class="stage-timing-row">
      <div class="stage-mini-input">
        <span>Duration</span>
        <div class="stage-duration-control">
          <input type="number" class="control s-duration num" min="${initUnit === "hr" ? "0.1" : "1"}" step="${initUnit === "hr" ? "any" : "1"}" value="${initVal}" oninput="refreshAllStageDependentsAndPreview()" />
          <div class="ios-segmented stage-unit-seg" role="group" aria-label="Duration unit">
            <button type="button" class="ios-seg-btn s-dur-unit-btn ${initUnit === "min" ? "active" : ""}" data-unit="min" onclick="setStageDurationUnit(this, 'min')">min</button>
            <button type="button" class="ios-seg-btn s-dur-unit-btn ${initUnit === "hr" ? "active" : ""}" data-unit="hr" onclick="setStageDurationUnit(this, 'hr')">hrs</button>
          </div>
        </div>
      </div>
    </div>

    <input type="text" class="control s-instruction" placeholder="What happens at this stage? (e.g., Season chicken, Simmer rice)" value="${esc(st.instruction || "")}" oninput="refreshAllStageDependentsAndPreview()" />

    <div class="stage-ing-section">
      <span class="stage-ing-label">Inputs</span>
      <div class="stage-dep-picker"></div>
    </div>

    <div class="stage-ing-section">
      <span class="stage-ing-label">Ingredients used in this stage</span>
      <div class="stage-ing-picker"></div>
    </div>
  `;
  wrap.appendChild(card);
  renderStageIngredientPicker(card);
  if (refresh) refreshAllStageDependentsAndPreview();
};

window.autoSplitStagesFromSteps = function() {
  const rawSteps = (document.getElementById("f-steps")?.value || "").trim();
  if (!rawSteps) return toast("Add some directions text first", true);
  const lines = rawSteps
    .split(/\n+/)
    .map(l => l.replace(/^\s*(?:\d+[.)]\s*|[-•*]\s*)/, "").trim())
    .filter(Boolean);
  if (!lines.length) return toast("No steps found to split", true);

  const ings = getFormIngredientsList();
  const wrap = document.getElementById("f-stages");
  wrap.innerHTML = "";
  let prevId = null;
  lines.forEach((line, idx) => {
    const station = inferStationFromText(line);
    const durationMin = inferDurationFromText(line, station);
    const ingredientIds = matchIngredientsInLine(line, ings);
    const id = `stg_split_${Date.now()}_${idx}`;
    addStageField({
      id,
      station,
      instruction: line,
      durationMin,
      dependsOn: prevId ? [prevId] : [],
      ingredientIds
    }, false);
    prevId = id;
  });
  refreshAllStageDependentsAndPreview();
  toast(`Created ${lines.length} prep stage${lines.length === 1 ? "" : "s"}`);
};

window.recalcFormMacros = function() {
  let cal = 0, pro = 0, carb = 0, fat = 0;
  document.querySelectorAll("#f-ingredients .ing-macro-card").forEach(c => {
    cal += Number(c.querySelector(".i-cal")?.value) || 0;
    pro += Number(c.querySelector(".i-pro")?.value) || 0;
    carb += Number(c.querySelector(".i-carb")?.value) || 0;
    fat += Number(c.querySelector(".i-fat")?.value) || 0;
  });
  const tc = Math.round(cal), tp = Number(pro.toFixed(1)), tc2 = Number(carb.toFixed(1)), tf = Number(fat.toFixed(1));
  const s = Math.max(0.1, Number(document.getElementById("f-servings").value) || 1);
  const calEl = document.getElementById("f-total-cal-top");
  const macroEl = document.getElementById("f-macro-totals-top");
  const srvEl = document.getElementById("f-per-serving-top");
  if (calEl) calEl.textContent = `${tc.toLocaleString()} kcal`;
  if (macroEl) macroEl.textContent = `${tp}g P • ${tc2}g C • ${tf}g F`;
  if (srvEl) srvEl.textContent = `1 srv = ${Math.round(tc / s)} kcal`;
};

export function localEstimate(draft) {
  const title = (draft.name || "Balanced Meal").trim();
  const lower = title.toLowerCase();
  const servings = Math.max(1, Math.min(16, Math.round(Number(draft.servings) || 6)));

  const inferredCategory =
    RECIPE_CATEGORIES.includes(draft.category) ? draft.category :
    /oat|yogurt|egg|pancake|waffle|chia|breakfast|bagel/.test(lower) ? "Breakfast" :
    /snack|bar|apple|nuts|trail|protein ball|yogurt cup/.test(lower) ? "Snack" :
    /side|broccoli|asparagus|salad|fries|slaw|roasted veg/.test(lower) ? "Side" :
    /steak|salmon|roast|skillet|casserole|curry|lasagna|dinner/.test(lower) ? "Dinner" :
    "Lunch";

  const existing = (draft.ingredients || []).filter(i => (i.name || "").trim() || Number(i.qty) > 0);
  const starter = existing.length ? existing : [
    { id: "ing_0", name: "Boneless Skinless Chicken Breast", qty: servings * 5, unit: "oz", aisle: "Meat & Poultry", calories: servings * 165, protein: servings * 31, carbs: 0, fat: servings * 3.5 },
    { id: "ing_1", name: "Jasmine Rice (uncooked)", qty: servings * 65, unit: "g", aisle: "Pantry & Grains", calories: servings * 235, protein: servings * 4.5, carbs: servings * 52, fat: servings * 0.5 },
    { id: "ing_2", name: "Broccoli Florets", qty: servings * 85, unit: "g", aisle: "Produce", calories: servings * 30, protein: servings * 2.5, carbs: servings * 6, fat: servings * 0.3 },
    { id: "ing_3", name: "Olive Oil", qty: Math.max(1, Math.round(servings * 0.5)), unit: "tbsp", aisle: "Sauces & Spices", calories: Math.max(1, Math.round(servings * 0.5)) * 120, protein: 0, carbs: 0, fat: Math.max(1, Math.round(servings * 0.5)) * 14 }
  ];

  const mappedIngredients = starter.map((ing, idx) => {
    const unit = MEASURE_UNITS.includes(ing.unit) ? ing.unit : (ing.name && /rice|oats|pasta|quinoa|broccoli|spinach|flour/i.test(ing.name) ? "g" : "oz");
    const defaultQty =
      unit === "kg" ? Number((servings * 0.15).toFixed(2)) :
      unit === "lb" ? Number((servings * 0.35).toFixed(2)) :
      unit === "g" ? servings * 80 :
      unit === "ml" ? servings * 60 :
      unit === "l" ? Number((servings * 0.1).toFixed(2)) :
      unit === "cup" ? Math.max(0.5, Number((servings * 0.5).toFixed(2))) :
      unit === "tbsp" ? Math.max(1, servings) :
      unit === "tsp" ? Math.max(1, servings * 2) :
      unit === "pcs" ? servings :
      unit === "servings" ? servings :
      servings * 5;

    const qty = Number(ing.qty) > 0 ? Number(ing.qty) : defaultQty;
    const estCal = Number(ing.calories) > 0 ? Number(ing.calories) : Math.round(qty * (unit === "g" || unit === "ml" ? 1.5 : unit === "oz" ? 32 : 90));
    return {
      id: ing.id || `ing_${idx}`,
      name: (ing.name || "Ingredient").trim(),
      qty,
      unit,
      aisle: AISLES.includes(ing.aisle) ? ing.aisle : "Pantry & Grains",
      calories: estCal,
      protein: Number(ing.protein) > 0 ? Number(ing.protein) : Math.round((estCal * 0.3) / 4),
      carbs: Number(ing.carbs) > 0 ? Number(ing.carbs) : Math.round((estCal * 0.45) / 4),
      fat: Number(ing.fat) > 0 ? Number(ing.fat) : Math.round((estCal * 0.25) / 9)
    };
  });

  const allIds = mappedIngredients.map(i => i.id);
  return {
    name: title,
    category: inferredCategory,
    eatenBy: draft.eatenBy || "both",
    suggestedSideIds: draft.suggestedSideIds || [],
    servings,
    sourceUrl: sanitizeUrl(draft.sourceUrl || ""),
    stages: (Array.isArray(draft.stages) && draft.stages.length) ? draft.stages : [
      { id: "stg_0", station: "cut", instruction: `Trim and chop ingredients for ${title}.`, durationMin: 8, dependsOn: [], ingredientIds: allIds.slice(0, 2) },
      { id: "stg_1", station: "mix", instruction: "Season protein and vegetables evenly before cooking.", durationMin: 5, dependsOn: ["stg_0"], ingredientIds: allIds },
      { id: "stg_2", station: "stove", instruction: `Cook ${title} thoroughly for ${servings} batch servings.`, durationMin: 20, dependsOn: ["stg_1"], ingredientIds: allIds },
      { id: "stg_3", station: "mix", instruction: "Weigh cooked components and divide evenly into meal-prep containers.", durationMin: 5, dependsOn: ["stg_2"], ingredientIds: allIds }
    ],
    steps: (draft.steps || "").trim() || `1. Prep ingredients and season evenly.\n2. Cook ${title} thoroughly for ${servings} batch servings.\n3. Weigh cooked components and divide evenly into individual meal-prep containers.`,
    ingredients: mappedIngredients
  };
}

window.runSmartRecipeAutofill = async function() {
  const snap = readFormSnapshot();
  if (!snap.name.trim() && !snap.ingredients.some(i => i.name.trim())) {
    return toast("Enter a recipe name or ingredient first", true);
  }
  preAutofillSnapshot = JSON.parse(JSON.stringify(snap));
  const btn = document.getElementById("smart-autofill-btn");
  if (btn) { btn.disabled = true; btn.textContent = "Filling…"; }

  try {
    const apiKey = getGeminiKey();
    let remote = null;

    if (apiKey) {
      const prompt =
        "You are a meal-prep chef and nutritionist. Complete or improve the recipe below with realistic batch meal-prep proportions.\n" +
        "Rules:\n" +
        "1. Pick the best category from: Breakfast, Lunch, Dinner, Snack, Side.\n" +
        "2. Set realistic batch servings (e.g., 4 to 8).\n" +
        "3. Include all needed ingredients with realistic units (g, kg, oz, lb, fl oz, ml, l, tsp, tbsp, cup, pint, quart, gal, pcs, servings) and quantities.\n" +
        "4. Set aisle to one of: Produce, Dairy & Eggs, Pantry & Grains, Sauces & Spices, Meat & Poultry, Frozen.\n" +
        "5. Provide realistic total calories, protein, carbs, and fat (in grams) for each ingredient's batch quantity.\n" +
        "6. Break the cooking workflow into prep stages in 'stages', where each stage has: id (e.g. 'stg_0', 'stg_1'), station (one of: " + getAllPrepStages().map(s => s.key).join(", ") + "), instruction (concise action), durationMin (realistic minutes), dependsOn (array of stage ids that must finish before this stage starts; leave empty [] if it can run in parallel from the start), and ingredients (array of exact ingredient names from this recipe used in that stage).\n" +
        "7. Also write concise summary directions in 'steps'.\n" +
        "8. Set sourceUrl to \"\" unless the user already supplied a URL.\n" +
        "9. Return ONLY valid JSON matching: { name, category, servings, sourceUrl, steps, stages: [{ id, station, instruction, durationMin, dependsOn: [string], ingredients: [string] }], ingredients: [{ name, qty, unit, aisle, calories, protein, carbs, fat }] }.\n\n" +
        JSON.stringify(snap);

      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{ role: "user", parts: [{ text: prompt }] }],
            generationConfig: { responseMimeType: "application/json" }
          })
        }
      );

      if (res.ok) {
        const data = await res.json();
        const text = data?.candidates?.[0]?.content?.parts?.[0]?.text || "{}";
        remote = extractJsonPayload(text);
      }
    }

    const fallback = localEstimate(snap);
    const sourceObj = (remote && typeof remote === "object") ? remote : fallback;
    const resolvedName = snap.name.trim() || sourceObj.name || fallback.name;
    const resolvedCategory = RECIPE_CATEGORIES.includes(snap.category) ? snap.category : (RECIPE_CATEGORIES.includes(sourceObj.category) ? sourceObj.category : fallback.category);
    const resolvedIngredients = (Array.isArray(sourceObj.ingredients) && sourceObj.ingredients.length) ? sourceObj.ingredients : fallback.ingredients;
    let resolvedImage = sanitizeImageUrl(snap.imageUrl) || sanitizeImageUrl(sourceObj.imageUrl || "");
    if (!resolvedImage && resolvedName) {
      resolvedImage = await lookupFoodImage(resolvedName, resolvedIngredients, resolvedCategory);
    }
    const merged = {
      name: resolvedName,
      category: resolvedCategory,
      eatenBy: snap.eatenBy,
      suggestedSideIds: snap.suggestedSideIds,
      servings: Number(snap.servings) > 0 ? Number(snap.servings) : (Number(sourceObj.servings) > 0 ? Number(sourceObj.servings) : fallback.servings),
      imageUrl: resolvedImage,
      sourceUrl: sanitizeUrl(snap.sourceUrl) || sanitizeUrl(sourceObj.sourceUrl || ""),
      stages: (Array.isArray(snap.stages) && snap.stages.some(s => s.instruction.trim())) ? snap.stages : ((Array.isArray(sourceObj.stages) && sourceObj.stages.length) ? sourceObj.stages : fallback.stages),
      steps: snap.steps.trim() || sourceObj.steps || fallback.steps,
      ingredients: resolvedIngredients
    };

    applyFormSnapshot(merged);
    document.getElementById("undo-autofill-btn")?.classList.remove("hidden");
    toast(apiKey && remote ? "Filled with Gemini" : "Filled smart estimates");
  } catch (_) {
    const est = localEstimate(snap);
    if (!sanitizeImageUrl(snap.imageUrl) && est.name) {
      est.imageUrl = await lookupFoodImage(est.name, est.ingredients, est.category);
    }
    applyFormSnapshot(est);
    document.getElementById("undo-autofill-btn")?.classList.remove("hidden");
    toast("Filled local estimates");
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = "✦ Autofill"; }
  }
};

window.undoSmartAutofill = function() {
  if (!preAutofillSnapshot) return;
  applyFormSnapshot(preAutofillSnapshot);
  preAutofillSnapshot = null;
  document.getElementById("undo-autofill-btn")?.classList.add("hidden");
  toast("Undid autofill");
};

window.saveRecipeForm = function() {
  const name = document.getElementById("f-name").value.trim() || "Untitled Meal";
  const servings = Math.max(0.25, Number(document.getElementById("f-servings").value) || 1);
  const imageUrl = sanitizeImageUrl(document.getElementById("f-image-url")?.value || "");
  const sourceUrl = sanitizeUrl(document.getElementById("f-source-url").value);
  const steps = document.getElementById("f-steps").value.trim();
  const ingredients = [];
  document.querySelectorAll("#f-ingredients .ing-macro-card").forEach((c, idx) => {
    const iName = c.querySelector(".i-name").value.trim();
    const iQty = Number(c.querySelector(".i-qty").value) || 0;
    const iCal = Number(c.querySelector(".i-cal").value) || 0;
    const iPro = Number(c.querySelector(".i-pro").value) || 0;
    const iCarb = Number(c.querySelector(".i-carb").value) || 0;
    const iFat = Number(c.querySelector(".i-fat").value) || 0;
    if (iName || iQty > 0 || iCal > 0) {
      ingredients.push({
        id: c.dataset.ingId || `ing_${idx}`,
        name: iName || "Ingredient",
        qty: iQty,
        unit: c.querySelector(".i-unit").value || "oz",
        aisle: c.querySelector(".i-aisle").value || "Pantry & Grains",
        calories: iCal, protein: iPro, carbs: iCarb, fat: iFat
      });
    }
  });

  const stages = [];
  document.querySelectorAll("#f-stages .stage-editor-card").forEach((c, idx) => {
    const id = c.dataset.stageId || `stg_${idx}`;
    const station = c.querySelector(".s-station")?.value || "mix";
    const instruction = (c.querySelector(".s-instruction")?.value || "").trim();
    const durationMin = readStageDurationMin(c);
    const ingredientIds = c._ingredientIds instanceof Set ? Array.from(c._ingredientIds) : [];
    const dependsOn = c._dependsOn instanceof Set ? Array.from(c._dependsOn) : [];
    if (instruction || ingredientIds.length > 0) {
      stages.push({ id, station, instruction, durationMin, delayMin: 0, dependsOn, ingredientIds });
    }
  });

  const editId = document.getElementById("form-recipe-id").value;
  const existingFav = editId ? Boolean(app.recipes.find(r => r && r.id === editId)?.favorite) : false;
  const item = hydrateRecipe({
    id: editId || `r_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    name,
    category: document.getElementById("f-cat").value || "Lunch",
    favorite: existingFav,
    eatenBy: formEatenByVal,
    suggestedSideIds: [...formSuggestedSides],
    servings,
    imageUrl,
    sourceUrl,
    ingredients,
    stages,
    steps
  });

  if (editId) {
    const idx = app.recipes.findIndex(r => r && r.id === editId);
    if (idx > -1) app.recipes[idx] = item;
  } else {
    app.recipes.push(item);
  }

  closeRecipeForm();
  persist();
  renderRecipes();
  toast(`Saved "${name}"`);
};

window.deleteRecipe = function(e, id) {
  if (e) e.stopPropagation();
  const r = app.recipes.find(x => x && x.id === id);
  if (!r) return;
  confirmAction("Delete Recipe?", `Remove "${r.name}"?`, () => {
    app.recipes = app.recipes.filter(x => x && x.id !== id);
    persist();
    renderRecipes();
    toast("Deleted recipe");
  });
};

window.setRecipeCatFilter = function(cat) {
  recipeCatFilter = cat || "ALL";
  const sel = document.getElementById("r-filter");
  if (sel) sel.value = recipeCatFilter;
  renderRecipes();
};

function renderRecipeCategoryPills() {
  const wrap = document.getElementById("r-cat-pills");
  if (!wrap) return;
  const cats = ["ALL", ...RECIPE_CATEGORIES];
  wrap.innerHTML = cats.map(c => {
    const label = c === "ALL" ? "All" : c;
    const active = recipeCatFilter === c;
    return `<button type="button" class="choice-chip ${active ? "active" : ""}" onclick="setRecipeCatFilter('${c}')">${label}</button>`;
  }).join("");
}

window.renderRecipes = function() {
  const wrap = document.getElementById("recipes-list");
  try {
    updateRecipeBadge();
    renderRecipeCategoryPills();
    const q = (document.getElementById("r-search")?.value || "").toLowerCase().trim();
    const cat = recipeCatFilter || "ALL";
    const list = (Array.isArray(app.recipes) ? app.recipes : [])
      .filter(r => r && typeof r === "object")
      .map(hydrateRecipe)
      .filter(r => {
        const catOk = cat === "ALL" || r.category === cat;
        const ingOk = (r.ingredients || []).some(i => (i.name || "").toLowerCase().includes(q));
        return catOk && (!q || r.name.toLowerCase().includes(q) || ingOk);
      });
    if (!wrap) return;
    if (!list.length) {
      wrap.innerHTML = `
        <div class="ios-card" style="grid-column:1/-1; text-align:center; padding:36px 20px;">
          <div style="font-size:28px; margin-bottom:8px;">🍽️</div>
          <div style="font-size:16px; font-weight:800; color:var(--text-primary); margin-bottom:6px;">No recipes found</div>
          <div style="font-size:13.5px; color:var(--text-muted); margin-bottom:16px;">Try another filter or add a new meal to your library.</div>
          <button type="button" class="btn btn-sm btn-blue btn-pill" onclick="openRecipeForm()">+ New Recipe</button>
        </div>
      `;
      return;
    }
    wrap.innerHTML = list.map(r => {
      const s = r.servings > 0 ? r.servings : 1;
      const sched = r.stages?.length ? computeStageSchedule(r.stages) : null;
      const kcalPerSrv = Math.round(r.totalCalories / s);
      const proPerSrv = Math.round(r.totalProtein / s);
      const initials = r.name.split(/\s+/).filter(Boolean).slice(0, 2).map(w => w[0]).join("").toUpperCase() || "MP";
      return `
        <div class="recipe-card" onclick="openRecipeDetail('${esc(r.id)}')">
          <div class="recipe-card-photo ${r.imageUrl ? "has-photo" : ""}">
            ${r.imageUrl ? `<img class="recipe-card-img" src="${esc(r.imageUrl)}" alt="${esc(r.name)}" loading="lazy" onerror="this.closest('.recipe-card-photo').classList.remove('has-photo'); this.remove();" />` : ""}
            <div class="recipe-photo-fallback" aria-hidden="true">${esc(initials)}</div>
            <div class="recipe-photo-scrim"></div>
            <div class="recipe-vis-top">
              <span class="recipe-vis-pill">${sched?.totalMin ? `⏱ ${formatDurationMin(sched.totalMin)}` : esc(r.category)}</span>
            </div>
            <div class="recipe-vis-bottom">
              <span class="recipe-vis-cat">${esc(r.category)} • ${s} srv</span>
              ${renderPersonDotsBadge(r.eatenBy)}
            </div>
          </div>
          <div class="recipe-card-body">
            <h3 class="recipe-card-title">${esc(r.name)}</h3>
            <div class="recipe-card-footer num">
              <div class="recipe-cal-pill">${kcalPerSrv} kcal</div>
              <div class="recipe-pro-pill">${proPerSrv}g P</div>
              <button type="button" class="recipe-card-edit-dot" onclick="event.stopPropagation(); openRecipeForm('${esc(r.id)}')" title="Edit recipe" aria-label="Edit ${esc(r.name)}">✎</button>
            </div>
          </div>
        </div>
      `;
    }).join("");
  } catch (err) {
    if (wrap) {
      wrap.innerHTML = `<div class="ios-card" style="grid-column:1/-1; color:var(--danger); font-size:13px;">Render error: ${esc(err?.message || String(err))}</div>`;
    }
  }
};
