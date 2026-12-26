import { MEAL_SLOTS, SLOT_CALORIE_WEIGHTS } from "./config.js";
import { getDowIndex } from "./dates.js";
import { TEMPLATE_SLOTS, emptyDayRecord, getPersonSlotList, hydrateRecipe, isMultiSlot, normalizeAutofillRules, normalizePersonTemplate } from "./models.js";
import { app, getActiveSessionDates, getActiveSessionDays, persist } from "./state.js";
import { toast } from "./utils.js";
import { renderPlanner } from "./calendar.js";

/* =====================================================================
   SMART AUTOFILL ENGINE & SIMILAR-MACRO SWAP RANKER
   - Respects each person's Weekly Meal Template (days & slot counts)
   - Respects each person's macroPriority ("protein" vs "calories")
   - Respects household Autofill & Batching Rules (maxRepeats, shared)
   - Preserves all locked meals (entry.locked === true)
   - Avoids repeating the exact same combination on consecutive clicks
   ===================================================================== */

// Remembers recipe IDs chosen in the previous autofill run so re-rolling creates fresh combos
let lastRunByBucket = new Map(); // key: `${wkIdx}::${slot}::${scope}` -> Set<recipeId>

function perServing(r) {
  const srv = r.servings > 0 ? r.servings : 1;
  return {
    calories: r.totalCalories / srv,
    protein: r.totalProtein / srv,
    carbs: r.totalCarbs / srv,
    fat: r.totalFat / srv
  };
}

function recipeAllowedForPeople(r, peopleKeys) {
  const eb = r.eatenBy || "both";
  if (peopleKeys.includes("p1") && peopleKeys.includes("p2")) return eb === "both";
  if (peopleKeys.includes("p1")) return eb === "both" || eb === "p1";
  if (peopleKeys.includes("p2")) return eb === "both" || eb === "p2";
  return true;
}

function getCandidateRecipes(allRecipes, slot, peopleKeys) {
  const nonSides = allRecipes.filter(r => r.category !== "Side");
  const eligibleAll = nonSides.filter(r => recipeAllowedForPeople(r, peopleKeys));
  const pool = eligibleAll.length ? eligibleAll : nonSides;

  const exactCat = pool.filter(r => r.category === slot);
  if (exactCat.length >= 2) return exactCat;

  // For Lunch/Dinner, allow cross-using Dinner/Lunch if a category only has 0-1 recipes
  if (slot === "Lunch" || slot === "Dinner") {
    const mainPool = pool.filter(r => r.category === "Lunch" || r.category === "Dinner");
    if (mainPool.length) return mainPool;
  }
  if (exactCat.length) return exactCat;
  return pool;
}

function scoreRecipeForPeople(r, slot, peopleKeys, { usedThisWeek, prevRunIds, prevWeekIds, expectedServings = 0, minimizeLeftovers = false }) {
  const m = perServing(r);
  const kcal = Math.max(1, m.calories);
  const proCalRatio = (m.protein * 4) / kcal;
  const carbCalRatio = (m.carbs * 4) / kcal;
  const fatCalRatio = (m.fat * 9) / kcal;

  let personScoreSum = 0;

  peopleKeys.forEach(pk => {
    const p = app.people?.[pk] || {};
    const calGoal = Math.max(1000, Number(p.calories) || 2000);
    const proGoal = Math.max(40, Number(p.protein) || 140);
    const carbGoal = Math.max(20, Number(p.carbs) || 200);
    const fatGoal = Math.max(20, Number(p.fat) || 65);
    const priority = p.macroPriority === "protein" ? "protein" : "calories";

    const targetProRatio = (proGoal * 4) / calGoal;
    const targetCarbRatio = (carbGoal * 4) / calGoal;
    const targetFatRatio = (fatGoal * 9) / calGoal;

    const slotWeight = SLOT_CALORIE_WEIGHTS[slot] || 0.25;
    const slotCalTarget = calGoal * slotWeight;
    const slotProTarget = proGoal * slotWeight;

    if (priority === "protein") {
      // Strongly prioritize hitting/exceeding protein target even if calories run higher
      const proRatio = m.protein / Math.max(12, slotProTarget);
      const proHitScore = proRatio >= 1
        ? 100 + Math.min(20, (proRatio - 1) * 18)
        : Math.max(0, proRatio * 95);
      const densityBonus = proCalRatio >= targetProRatio ? 18 : Math.max(-15, (proCalRatio - targetProRatio) * 60);
      const lowProPenalty = m.protein < 5 ? -40 : 0;
      personScoreSum += proHitScore + densityBonus + lowProPenalty;
    } else {
      // Reward balanced macro ratios & clean calorie fit for the slot
      const macroDist =
        Math.abs(proCalRatio - targetProRatio) +
        Math.abs(carbCalRatio - targetCarbRatio) +
        Math.abs(fatCalRatio - targetFatRatio);
      const ratioScore = 100 - Math.min(85, macroDist * 85);
      const calPortionFit = 100 - Math.min(85, (Math.abs(kcal - slotCalTarget) / Math.max(150, slotCalTarget)) * 65);
      personScoreSum += ratioScore * 0.45 + calPortionFit * 0.55;
    }
  });

  let score = personScoreSum / Math.max(1, peopleKeys.length);

  // Category exact match bonus
  if (r.category === slot) score += 16;

  // Favorite small nudge
  if (r.favorite) score += 5;

  // Batch-fit bonus/penalty when Minimize Leftovers is enabled
  if (minimizeLeftovers && expectedServings > 0) {
    const batchSrv = r.servings > 0 ? r.servings : 1;
    const batchMult = Math.max(1, Math.ceil((expectedServings / batchSrv) - 1e-6));
    const leftoverSrv = Math.max(0, batchMult * batchSrv - expectedServings);
    const wasteRatio = leftoverSrv / (batchMult * batchSrv);
    if (leftoverSrv <= 0.05) {
      score += 32;
    } else if (wasteRatio <= 0.15) {
      score += 14;
    } else {
      score -= wasteRatio * 55;
      score -= Math.min(12, leftoverSrv * 2.5);
    }
  }

  // Strong penalty if already used in this same week for this slot
  const weekUseCount = usedThisWeek.get(r.id) || 0;
  if (weekUseCount > 0) score -= 75 * weekUseCount;

  // Freshness penalty if picked in the previous autofill click
  if (prevRunIds && prevRunIds.has(r.id)) score -= 42;

  // Mild penalty if used in the immediately preceding week of a multi-week plan
  if (prevWeekIds && prevWeekIds.has(r.id)) score -= 18;

  // Controlled randomness so re-clicking Autofill explores fresh balanced combinations
  score += Math.random() * 24;

  return score;
}

function pickBestRecipe(candidates, slot, peopleKeys, ctx) {
  if (!candidates.length) return null;
  let best = candidates[0];
  let bestScore = -Infinity;
  candidates.forEach(r => {
    const sc = scoreRecipeForPeople(r, slot, peopleKeys, ctx);
    if (sc > bestScore) {
      bestScore = sc;
      best = r;
    }
  });
  return best;
}

function chunkIntoBlocks(items, maxLen) {
  const size = Math.max(1, maxLen);
  const blocks = [];
  for (let i = 0; i < items.length; i += size) {
    blocks.push(items.slice(i, i + size));
  }
  return blocks;
}

function countLockedEntries(dates) {
  const days = getActiveSessionDays();
  let locked = 0;
  dates.forEach(iso => {
    const rec = days?.[iso];
    if (!rec) return;
    TEMPLATE_SLOTS.forEach(slot => {
      ["p1", "p2"].forEach(pk => {
        getPersonSlotList(rec[slot], pk, slot).forEach(e => {
          if (e?.recipeId && e.locked) locked++;
        });
      });
    });
  });
  return locked;
}

function clearUnlockedForDates(dates) {
  const days = getActiveSessionDays();
  dates.forEach(iso => {
    if (!days[iso]) days[iso] = emptyDayRecord();
    const rec = days[iso];
    TEMPLATE_SLOTS.forEach(slot => {
      ["p1", "p2"].forEach(pk => {
        if (isMultiSlot(slot)) {
          const kept = getPersonSlotList(rec[slot], pk, slot).filter(e => e?.recipeId && e.locked);
          rec[slot][pk] = kept.length ? kept : [null];
        } else {
          const cur = rec[slot][pk];
          if (!(cur?.recipeId && cur.locked)) {
            rec[slot][pk] = null;
          }
        }
      });
    });
  });
}

function setEntry(iso, slot, pk, recipeId, multiIdx = null) {
  const days = getActiveSessionDays();
  if (!days[iso]) days[iso] = emptyDayRecord();
  const entry = { recipeId, portions: 1, sides: [], locked: false };
  if (isMultiSlot(slot)) {
    const arr = getPersonSlotList(days[iso][slot], pk, slot).filter(e => e?.recipeId);
    if (multiIdx !== null && multiIdx < arr.length) {
      arr.splice(multiIdx, 0, entry);
    } else {
      arr.push(entry);
    }
    days[iso][slot][pk] = arr.length ? arr : [null];
  } else {
    days[iso][slot][pk] = entry;
  }
}

function addSuggestedSidesForDates(dates, allRecipes, minimizeLeftovers = false) {
  const days = getActiveSessionDays();
  const recipeMap = new Map(allRecipes.map(r => [r.id, r]));
  const sideUseCounts = new Map();
  let sidesAdded = 0;

  if (minimizeLeftovers) {
    dates.forEach(iso => {
      const rec = days?.[iso];
      if (!rec) return;
      MEAL_SLOTS.forEach(slot => {
        ["p1", "p2"].forEach(pk => {
          getPersonSlotList(rec[slot], pk, slot).forEach(entry => {
            (entry?.sides || []).forEach(side => {
              if (side?.recipeId) {
                sideUseCounts.set(side.recipeId, (sideUseCounts.get(side.recipeId) || 0) + (Number(side.portions) || 1));
              }
            });
          });
        });
      });
    });
  }

  dates.forEach(iso => {
    const rec = days?.[iso];
    if (!rec) return;

    ["p1", "p2"].forEach(pk => {
      const person = app.people?.[pk] || {};
      const calGoal = Math.max(0, Number(person.calories) || 0);
      const proGoal = Math.max(0, Number(person.protein) || 0);
      const carbGoal = Math.max(0, Number(person.carbs) || 0);
      const fatGoal = Math.max(0, Number(person.fat) || 0);
      if (calGoal <= 0 && proGoal <= 0) return;

      const priority = person.macroPriority === "protein" ? "protein" : "calories";

      // Sum current day totals (including locked meals and any existing sides)
      const cur = { calories: 0, protein: 0, carbs: 0, fat: 0 };
      const unlockedWithSuggestions = [];

      MEAL_SLOTS.forEach(slot => {
        getPersonSlotList(rec[slot], pk, slot).forEach(entry => {
          if (!entry?.recipeId) return;
          const mainR = recipeMap.get(entry.recipeId);
          if (mainR) {
            const mp = perServing(mainR);
            const port = Number(entry.portions) || 1;
            cur.calories += mp.calories * port;
            cur.protein += mp.protein * port;
            cur.carbs += mp.carbs * port;
            cur.fat += mp.fat * port;
          }
          (entry.sides || []).forEach(side => {
            const sr = recipeMap.get(side?.recipeId);
            if (sr) {
              const sp = perServing(sr);
              const sport = Number(side.portions) || 1;
              cur.calories += sp.calories * sport;
              cur.protein += sp.protein * sport;
              cur.carbs += sp.carbs * sport;
              cur.fat += sp.fat * sport;
            }
          });

          if (!entry.locked && mainR && Array.isArray(mainR.suggestedSideIds) && mainR.suggestedSideIds.length) {
            unlockedWithSuggestions.push({ entry, mainR });
          }
        });
      });

      if (!unlockedWithSuggestions.length) return;

      const dayError = (t) => {
        const calDenom = Math.max(200, calGoal);
        const proDenom = Math.max(30, proGoal);
        const calDist = calGoal > 0 ? Math.abs(t.calories - calGoal) / calDenom : 0;
        const proShort = proGoal > 0 ? Math.max(0, proGoal - t.protein) / proDenom : 0;

        if (priority === "protein") {
          const calOver = (calGoal > 0 && t.calories > calGoal * 1.12)
            ? ((t.calories - calGoal * 1.12) / calDenom) * 0.6
            : 0;
          return proShort * 4.0 + calDist * 0.45 + calOver;
        }

        const calOver = (calGoal > 0 && t.calories > calGoal * 1.05)
          ? ((t.calories - calGoal * 1.05) / calDenom) * 0.8
          : 0;
        const carbDist = carbGoal > 0 ? Math.abs(t.carbs - carbGoal) / Math.max(40, carbGoal) : 0;
        const fatDist = fatGoal > 0 ? Math.abs(t.fat - fatGoal) / Math.max(20, fatGoal) : 0;
        return calDist * 0.70 + calOver + proShort * 0.20 + carbDist * 0.05 + fatDist * 0.05;
      };

      // Greedily attach suggested sides that meaningfully move the day closer to targets
      for (let iter = 0; iter < 6; iter++) {
        // Stop if calories are already at/over target and protein target is satisfied (or not prioritized)
        if (calGoal > 0 && cur.calories >= calGoal * 1.02 && (priority !== "protein" || proGoal <= 0 || cur.protein >= proGoal - 0.5)) {
          break;
        }

        const baseErr = dayError(cur);
        let bestChoice = null;
        let bestGain = 0.015;

        unlockedWithSuggestions.forEach(({ entry, mainR }) => {
          const existingSideIds = new Set((entry.sides || []).map(s => s?.recipeId).filter(Boolean));
          mainR.suggestedSideIds.forEach(sideId => {
            if (!sideId || sideId === mainR.id || existingSideIds.has(sideId)) return;
            const sideR = recipeMap.get(sideId);
            if (!sideR || !recipeAllowedForPeople(sideR, [pk])) return;

            const sp = perServing(sideR);
            if (sp.calories <= 0 && sp.protein <= 0) return;

            const next = {
              calories: cur.calories + sp.calories,
              protein: cur.protein + sp.protein,
              carbs: cur.carbs + sp.carbs,
              fat: cur.fat + sp.fat
            };
            const gain = baseErr - dayError(next);
            let adjustedGain = gain;
            if (minimizeLeftovers && gain > 0.015) {
              const sBatch = sideR.servings > 0 ? sideR.servings : 1;
              const usedSoFar = sideUseCounts.get(sideR.id) || 0;
              const remInBatch = usedSoFar > 0
                ? (Math.ceil((usedSoFar / sBatch) - 1e-6) * sBatch - usedSoFar)
                : 0;
              if (remInBatch >= 0.95) {
                // Strongly prefer using up an already-started side batch
                adjustedGain += 0.04;
              } else if (usedSoFar === 0 && sBatch > 2) {
                // Slight caution against opening a large brand-new side batch when another fits better
                adjustedGain -= 0.015;
              }
            }
            if (adjustedGain > bestGain) {
              bestGain = adjustedGain;
              bestChoice = { entry, sideR, sp };
            }
          });
        });

        if (!bestChoice) break;
        if (!Array.isArray(bestChoice.entry.sides)) bestChoice.entry.sides = [];
        bestChoice.entry.sides.push({ recipeId: bestChoice.sideR.id, portions: 1 });
        if (minimizeLeftovers) {
          sideUseCounts.set(bestChoice.sideR.id, (sideUseCounts.get(bestChoice.sideR.id) || 0) + 1);
        }
        cur.calories += bestChoice.sp.calories;
        cur.protein += bestChoice.sp.protein;
        cur.carbs += bestChoice.sp.carbs;
        cur.fat += bestChoice.sp.fat;
        sidesAdded++;
      }
    });
  });

  return sidesAdded;
}

function ensureProteinTargetsForDates(dates, allRecipes) {
  const recipeMap = new Map(allRecipes.map(r => [r.id, r]));
  const entryProteinPerSrv = (entry) => {
    const r = recipeMap.get(entry?.recipeId);
    if (!r) return 0;
    return perServing(r).protein;
  };
  const entryTotalProtein = (entry) => {
    let total = entryProteinPerSrv(entry) * (Number(entry?.portions) || 1);
    (entry?.sides || []).forEach(side => {
      const sr = recipeMap.get(side?.recipeId);
      if (sr) total += perServing(sr).protein * (Number(side.portions) || 1);
    });
    return total;
  };

  const days = getActiveSessionDays();
  dates.forEach(iso => {
    const rec = days?.[iso];
    if (!rec) return;

    ["p1", "p2"].forEach(pk => {
      const person = app.people?.[pk];
      if (!person || person.macroPriority !== "protein") return;
      const proGoal = Number(person.protein) || 0;
      if (proGoal <= 0) return;

      let lockedPro = 0;
      let unlockedBasePro = 0;
      const scalable = [];

      MEAL_SLOTS.forEach(slot => {
        getPersonSlotList(rec[slot], pk, slot).forEach(entry => {
          if (!entry?.recipeId) return;
          if (entry.locked) {
            lockedPro += entryTotalProtein(entry);
            return;
          }
          const mainPro = entryProteinPerSrv(entry);
          let sidesPro = 0;
          (entry.sides || []).forEach(side => {
            const sr = recipeMap.get(side?.recipeId);
            if (sr) sidesPro += perServing(sr).protein * (Number(side.portions) || 1);
          });
          if (mainPro > 0) {
            unlockedBasePro += mainPro * (Number(entry.portions) || 1) + sidesPro;
            scalable.push({ entry, mainPro, sidesPro });
          } else {
            lockedPro += sidesPro;
          }
        });
      });

      if (lockedPro + unlockedBasePro >= proGoal - 0.01) return;
      if (!scalable.length) return;

      const adjustableProAtCur = scalable.reduce((s, it) => s + it.mainPro * (Number(it.entry.portions) || 1), 0);
      const fixedSidePro = scalable.reduce((s, it) => s + it.sidesPro, 0);
      if (adjustableProAtCur <= 0) return;

      const neededFromMains = Math.max(0, proGoal - lockedPro - fixedSidePro);
      const scale = neededFromMains / adjustableProAtCur;

      // Scale unlocked protein-bearing meals in clean 0.25-serving steps (ignoring calorie ceiling)
      scalable.forEach(it => {
        const curPort = Number(it.entry.portions) || 1;
        const rawNext = Math.max(0.25, Math.min(20, curPort * scale));
        it.entry.portions = Math.max(0.25, Math.min(20, Math.round(rawNext * 4) / 4));
      });

      const calcCurrentPro = () => lockedPro + fixedSidePro + scalable.reduce((s, it) => s + it.mainPro * (Number(it.entry.portions) || 1), 0);
      let curPro = calcCurrentPro();
      let guard = 0;

      // Guarantee day protein >= proGoal by bumping by +0.25 servings until met
      while (curPro < proGoal - 0.01 && guard < 200) {
        guard++;
        const deficit = proGoal - curPro;
        const candidates = scalable.filter(it => (Number(it.entry.portions) || 1) < 20);
        if (!candidates.length) break;

        // Pick the meal whose +0.25 step lands closest to (or cleanly covers) the remaining deficit
        let best = candidates[0];
        let bestMetric = Infinity;
        candidates.forEach(it => {
          const stepGain = it.mainPro * 0.25;
          const after = deficit - stepGain;
          // Prefer smallest overshoot if this step finishes the target, otherwise largest protein step
          const metric = after <= 0 ? Math.abs(after) : (10000 - stepGain);
          if (metric < bestMetric) {
            bestMetric = metric;
            best = it;
          }
        });

        best.entry.portions = Math.min(20, Math.round(((Number(best.entry.portions) || 1) + 0.25) * 4) / 4);
        curPro = calcCurrentPro();
      }
    });
  });
}

export function autofillActiveSession() {
  const allRecipes = (Array.isArray(app.recipes) ? app.recipes : [])
    .filter(r => r && typeof r === "object")
    .map(hydrateRecipe);

  if (!allRecipes.filter(r => r.category !== "Side").length) {
    toast("Add at least one meal recipe before using Autofill", true);
    return;
  }

  const dates = getActiveSessionDates();
  if (!dates.length) return;
  const days = getActiveSessionDays();

  const tplByPerson = {
    p1: normalizePersonTemplate(app.people?.p1?.template, "p1"),
    p2: normalizePersonTemplate(app.people?.p2?.template, "p2")
  };
  const rules = normalizeAutofillRules(app.autofillRules);

  // Check if at least one person has at least one enabled slot on these dates
  let totalTemplateSlots = 0;
  dates.forEach(iso => {
    const dow = getDowIndex(iso);
    ["p1", "p2"].forEach(pk => {
      const dayCfg = tplByPerson[pk].days[dow];
      if (!dayCfg?.enabled) return;
      TEMPLATE_SLOTS.forEach(slot => {
        totalTemplateSlots += Number(dayCfg.slots?.[slot]) || 0;
      });
    });
  });

  if (totalTemplateSlots === 0) {
    toast("No meals enabled in Weekly Templates — check Profile settings", true);
    return;
  }

  const lockedKept = countLockedEntries(dates);
  clearUnlockedForDates(dates);

  const nextRunByBucket = new Map();
  const prevWeekUsedBySlot = new Map(); // `${slot}::${scope}` -> Set<recipeId>

  // Split session dates into 7-day weeks
  const weeks = [];
  for (let i = 0; i < dates.length; i += 7) {
    weeks.push(dates.slice(i, i + 7));
  }

  let filledCount = 0;

  weeks.forEach((wkDates, wkIdx) => {
    TEMPLATE_SLOTS.forEach(slot => {
      const rule = rules[slot];
      const maxRep = rule.mode === "same_all_week"
        ? wkDates.length
        : (rule.mode === "no_repeats" ? 1 : Math.max(1, rule.maxRepeats));

      if (rule.shared && !isMultiSlot(slot)) {
        // Shared single-entry slot (e.g. Lunch, Dinner, or shared Breakfast)
        const bucketKey = `${wkIdx}::${slot}::shared`;
        const prevRunIds = lastRunByBucket.get(bucketKey) || new Set();
        const prevWeekIds = prevWeekUsedBySlot.get(`${slot}::shared`) || new Set();
        const usedThisWeek = new Map();
        const chosenThisRun = new Set();

        // Count any already-locked recipes in this week/slot
        wkDates.forEach(iso => {
          ["p1", "p2"].forEach(pk => {
            const lockedEntry = days?.[iso]?.[slot]?.[pk];
            if (lockedEntry?.recipeId && lockedEntry.locked) {
              usedThisWeek.set(lockedEntry.recipeId, (usedThisWeek.get(lockedEntry.recipeId) || 0) + 1);
            }
          });
        });

        // Collect days needing unlocked assignment for p1 and/or p2
        const needingDays = [];
        wkDates.forEach(iso => {
          const dow = getDowIndex(iso);
          const peopleNeeded = [];
          ["p1", "p2"].forEach(pk => {
            const dayCfg = tplByPerson[pk].days[dow];
            const wants = dayCfg?.enabled && (Number(dayCfg.slots?.[slot]) || 0) > 0;
            const isLocked = Boolean(days?.[iso]?.[slot]?.[pk]?.locked);
            if (wants && !isLocked) peopleNeeded.push(pk);
          });
          if (peopleNeeded.length) {
            needingDays.push({ iso, peopleNeeded });
          }
        });

        const blocks = chunkIntoBlocks(needingDays, maxRep);
        blocks.forEach(block => {
          const unionPeople = Array.from(new Set(block.flatMap(b => b.peopleNeeded)));
          const expectedServings = block.reduce((sum, b) => sum + b.peopleNeeded.length, 0);
          const candidates = getCandidateRecipes(allRecipes, slot, unionPeople);
          const chosen = pickBestRecipe(candidates, slot, unionPeople, {
            usedThisWeek,
            prevRunIds,
            prevWeekIds,
            expectedServings,
            minimizeLeftovers: Boolean(rules.minimizeLeftovers)
          });
          if (!chosen) return;
          usedThisWeek.set(chosen.id, (usedThisWeek.get(chosen.id) || 0) + 1);
          chosenThisRun.add(chosen.id);
          block.forEach(({ iso, peopleNeeded }) => {
            peopleNeeded.forEach(pk => {
              setEntry(iso, slot, pk, chosen.id);
              filledCount++;
            });
          });
        });

        nextRunByBucket.set(bucketKey, chosenThisRun);
        prevWeekUsedBySlot.set(`${slot}::shared`, chosenThisRun);
      } else if (rule.shared && isMultiSlot(slot)) {
        // Shared multi-slot (Snack when toggled to Shared)
        const bucketKey = `${wkIdx}::${slot}::shared`;
        const prevRunIds = lastRunByBucket.get(bucketKey) || new Set();
        const prevWeekIds = prevWeekUsedBySlot.get(`${slot}::shared`) || new Set();
        const usedThisWeek = new Map();
        const chosenThisRun = new Set();

        let maxSnacks = 0;
        wkDates.forEach(iso => {
          const dow = getDowIndex(iso);
          ["p1", "p2"].forEach(pk => {
            const dayCfg = tplByPerson[pk].days[dow];
            if (dayCfg?.enabled) {
              maxSnacks = Math.max(maxSnacks, Number(dayCfg.slots?.[slot]) || 0);
            }
          });
        });

        for (let sIdx = 0; sIdx < maxSnacks; sIdx++) {
          const needingDays = [];
          wkDates.forEach(iso => {
            const dow = getDowIndex(iso);
            const peopleNeeded = [];
            ["p1", "p2"].forEach(pk => {
              const dayCfg = tplByPerson[pk].days[dow];
              const targetCnt = dayCfg?.enabled ? (Number(dayCfg.slots?.[slot]) || 0) : 0;
              const existingCnt = getPersonSlotList(days?.[iso]?.[slot], pk, slot).filter(e => e?.recipeId).length;
              if (existingCnt < targetCnt && sIdx < targetCnt) peopleNeeded.push(pk);
            });
            if (peopleNeeded.length) needingDays.push({ iso, peopleNeeded });
          });

          const blocks = chunkIntoBlocks(needingDays, maxRep);
          blocks.forEach(block => {
            const unionPeople = Array.from(new Set(block.flatMap(b => b.peopleNeeded)));
            const expectedServings = block.reduce((sum, b) => sum + b.peopleNeeded.length, 0);
            const candidates = getCandidateRecipes(allRecipes, slot, unionPeople);
            const chosen = pickBestRecipe(candidates, slot, unionPeople, {
              usedThisWeek,
              prevRunIds,
              prevWeekIds,
              expectedServings,
              minimizeLeftovers: Boolean(rules.minimizeLeftovers)
            });
            if (!chosen) return;
            usedThisWeek.set(chosen.id, (usedThisWeek.get(chosen.id) || 0) + 1);
            chosenThisRun.add(chosen.id);
            block.forEach(({ iso, peopleNeeded }) => {
              peopleNeeded.forEach(pk => {
                setEntry(iso, slot, pk, chosen.id);
                filledCount++;
              });
            });
          });
        }

        nextRunByBucket.set(bucketKey, chosenThisRun);
        prevWeekUsedBySlot.set(`${slot}::shared`, chosenThisRun);
      } else {
        // Individual per-person slot (default for Breakfast & Snack, or Lunch/Dinner if set Individual)
        ["p1", "p2"].forEach(pk => {
          const bucketKey = `${wkIdx}::${slot}::${pk}`;
          const prevRunIds = lastRunByBucket.get(bucketKey) || new Set();
          const prevWeekIds = prevWeekUsedBySlot.get(`${slot}::${pk}`) || new Set();
          const usedThisWeek = new Map();
          const chosenThisRun = new Set();

          wkDates.forEach(iso => {
            getPersonSlotList(days?.[iso]?.[slot], pk, slot).forEach(e => {
              if (e?.recipeId && e.locked) {
                usedThisWeek.set(e.recipeId, (usedThisWeek.get(e.recipeId) || 0) + 1);
              }
            });
          });

          if (isMultiSlot(slot)) {
            let maxCount = 0;
            wkDates.forEach(iso => {
              const dow = getDowIndex(iso);
              const dayCfg = tplByPerson[pk].days[dow];
              if (dayCfg?.enabled) maxCount = Math.max(maxCount, Number(dayCfg.slots?.[slot]) || 0);
            });

            for (let sIdx = 0; sIdx < maxCount; sIdx++) {
              const needingDays = [];
              wkDates.forEach(iso => {
                const dow = getDowIndex(iso);
                const dayCfg = tplByPerson[pk].days[dow];
                const targetCnt = dayCfg?.enabled ? (Number(dayCfg.slots?.[slot]) || 0) : 0;
                const existingCnt = getPersonSlotList(days?.[iso]?.[slot], pk, slot).filter(e => e?.recipeId).length;
                if (existingCnt < targetCnt && sIdx < targetCnt) needingDays.push(iso);
              });

              const blocks = chunkIntoBlocks(needingDays, maxRep);
              blocks.forEach(block => {
                const candidates = getCandidateRecipes(allRecipes, slot, [pk]);
                const chosen = pickBestRecipe(candidates, slot, [pk], {
                  usedThisWeek,
                  prevRunIds,
                  prevWeekIds,
                  expectedServings: block.length,
                  minimizeLeftovers: Boolean(rules.minimizeLeftovers)
                });
                if (!chosen) return;
                usedThisWeek.set(chosen.id, (usedThisWeek.get(chosen.id) || 0) + 1);
                chosenThisRun.add(chosen.id);
                block.forEach(iso => {
                  setEntry(iso, slot, pk, chosen.id);
                  filledCount++;
                });
              });
            }
          } else {
            const needingDays = [];
            wkDates.forEach(iso => {
              const dow = getDowIndex(iso);
              const dayCfg = tplByPerson[pk].days[dow];
              const wants = dayCfg?.enabled && (Number(dayCfg.slots?.[slot]) || 0) > 0;
              const isLocked = Boolean(days?.[iso]?.[slot]?.[pk]?.locked);
              if (wants && !isLocked) needingDays.push(iso);
            });

            const blocks = chunkIntoBlocks(needingDays, maxRep);
            blocks.forEach(block => {
              const candidates = getCandidateRecipes(allRecipes, slot, [pk]);
              const chosen = pickBestRecipe(candidates, slot, [pk], {
                usedThisWeek,
                prevRunIds,
                prevWeekIds,
                expectedServings: block.length,
                minimizeLeftovers: Boolean(rules.minimizeLeftovers)
              });
              if (!chosen) return;
              usedThisWeek.set(chosen.id, (usedThisWeek.get(chosen.id) || 0) + 1);
              chosenThisRun.add(chosen.id);
              block.forEach(iso => {
                setEntry(iso, slot, pk, chosen.id);
                filledCount++;
              });
            });
          }

          nextRunByBucket.set(bucketKey, chosenThisRun);
          prevWeekUsedBySlot.set(`${slot}::${pk}`, chosenThisRun);
        });
      }
    });
  });

  lastRunByBucket = nextRunByBucket;

  // Optionally attach suggested sides when helpful to hit daily calorie/protein targets
  const sidesAdded = rules.includeSuggestedSides !== false
    ? addSuggestedSidesForDates(dates, allRecipes, Boolean(rules.minimizeLeftovers))
    : 0;

  // For anyone set to Prioritize Protein, always hit their daily protein target even if calories go over
  ensureProteinTargetsForDates(dates, allRecipes);

  persist();
  renderPlanner();

  const sideNote = sidesAdded > 0 ? ` + ${sidesAdded} suggested side${sidesAdded === 1 ? "" : "s"}` : "";
  const lockNote = lockedKept > 0 ? ` (${lockedKept} locked kept)` : "";
  toast(filledCount > 0 ? `Autofilled ${filledCount} meal${filledCount === 1 ? "" : "s"}${sideNote}${lockNote}` : `All template slots are locked${lockNote}`);
}

/* =====================================================================
   SIMILAR PROTEIN / CALORIE SWAP CANDIDATES
   ===================================================================== */
export function getSimilarSwapCandidates(currentRecipeId, slot, peopleKeys = ["p1", "p2"]) {
  const allRecipes = (Array.isArray(app.recipes) ? app.recipes : [])
    .filter(r => r && typeof r === "object")
    .map(hydrateRecipe);

  const cur = allRecipes.find(r => r.id === currentRecipeId);
  if (!cur) return [];
  const curPer = perServing(cur);

  const anyProteinPriority = peopleKeys.some(pk => app.people?.[pk]?.macroPriority === "protein");
  const proWeight = anyProteinPriority ? 0.65 : 0.45;
  const calWeight = 1 - proWeight;

  return allRecipes
    .filter(r => r.id !== currentRecipeId && r.category !== "Side" && recipeAllowedForPeople(r, peopleKeys))
    .map(r => {
      const m = perServing(r);
      const calDiff = Math.round(m.calories - curPer.calories);
      const proDiff = Math.round(m.protein - curPer.protein);

      const calSim = Math.max(0, 1 - Math.abs(m.calories - curPer.calories) / Math.max(180, curPer.calories));
      const proSim = Math.max(0, 1 - Math.abs(m.protein - curPer.protein) / Math.max(18, curPer.protein));

      let sameCatBonus = 0;
      if (r.category === slot || r.category === cur.category) sameCatBonus = 0.08;
      else if ((slot === "Lunch" || slot === "Dinner") && (r.category === "Lunch" || r.category === "Dinner")) sameCatBonus = 0.04;

      const rawScore = Math.min(0.99, Math.max(0.1, (calSim * calWeight + proSim * proWeight) + sameCatBonus));
      const matchPct = Math.round(rawScore * 100);

      return {
        recipe: r,
        perSrv: {
          calories: Math.round(m.calories),
          protein: Math.round(m.protein),
          carbs: Math.round(m.carbs),
          fat: Math.round(m.fat)
        },
        calDiff,
        proDiff,
        matchPct
      };
    })
    .sort((a, b) => b.matchPct - a.matchPct);
}

window.autofillActiveSession = autofillActiveSession;
