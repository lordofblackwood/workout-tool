export const MAX_SETS = 3;
export const DEFAULT_PRESCRIPTION = Object.freeze({ sets: 1, reps: 5 });

export function normalizePrescription(value, fallback = DEFAULT_PRESCRIPTION) {
  const fallbackSets = integerBetween(fallback?.sets, 1, MAX_SETS, DEFAULT_PRESCRIPTION.sets);
  const fallbackReps = integerBetween(fallback?.reps, 1, 99, DEFAULT_PRESCRIPTION.reps);
  return {
    sets: integerBetween(value?.sets, 1, MAX_SETS, fallbackSets),
    reps: integerBetween(value?.reps, 1, 99, fallbackReps)
  };
}

export function makeVolumeChart(levelCount, initialPrescription = DEFAULT_PRESCRIPTION) {
  const length = Math.max(1, Number.isInteger(levelCount) ? levelCount : 1);
  const initial = normalizePrescription(initialPrescription);
  return Array.from({ length }, () => ({ ...initial }));
}

export function normalizeVolumeChart(value, levelCount, fallback = DEFAULT_PRESCRIPTION) {
  const chart = makeVolumeChart(levelCount, fallback);
  if (!Array.isArray(value)) return chart;
  return chart.map((entry, index) => normalizePrescription(value[index], entry));
}

export function prescriptionAt(exercise, levelIndex = exercise.currentIndex) {
  const chart = normalizeVolumeChart(exercise.volumeChart, exercise.levels?.length || exercise.volumeChart?.length || 1);
  return chart[clamp(levelIndex, 0, chart.length - 1)];
}

export function nextPrescription(value) {
  const prescription = normalizePrescription(value);
  return prescription.sets < MAX_SETS
    ? { sets: prescription.sets + 1, reps: prescription.reps }
    : { sets: 1, reps: Math.min(99, prescription.reps + 1) };
}

export function laterPrescription(left, right) {
  const a = normalizePrescription(left);
  const b = normalizePrescription(right);
  return prescriptionRank(a) >= prescriptionRank(b) ? a : b;
}

// The volume chart describes what to do at a weight, not which failures led
// there. Track the last rebuild for each unresolved weight and prescription.
function rebuildKey(index, { sets, reps }) {
  return `${index}:${sets}:${reps}`;
}

export function updateRebuilds(rebuilds = {}, index, prescription, outcome) {
  if (outcome === 'success') {
    // Completing a lighter rebuild must not clear a heavier sticking point.
    return Object.fromEntries(Object.entries(rebuilds).filter(([key]) => Number(key.split(':')[0]) > index));
  }
  if (outcome !== 'failure') return rebuilds;
  const key = rebuildKey(index, prescription);
  return { ...rebuilds, [key]: nextPrescription(rebuilds[key] ?? prescription) };
}

export function progressExercise(exercise, outcome, failureDropLevels = 5) {
  if (!['success', 'failure', 'skipped'].includes(outcome)) throw new TypeError(`Unknown outcome: ${outcome}`);

  const levelCount = Math.max(1, exercise.levels?.length || exercise.volumeChart?.length || 1);
  const max = levelCount - 1;
  const baseIndex = clamp(exercise.baseIndex, 0, max);
  const currentIndex = clamp(exercise.currentIndex, baseIndex, max);
  const benchmarkIndex = clamp(Math.max(exercise.benchmarkIndex, currentIndex), baseIndex, max);
  const volumeChart = normalizeVolumeChart(exercise.volumeChart, levelCount);
  const next = { ...exercise, baseIndex, currentIndex, benchmarkIndex, volumeChart };

  if (outcome === 'skipped') return next;

  const drop = Math.max(0, Number.isInteger(failureDropLevels) ? failureDropLevels : 5);
  const deloadIndex = Math.max(baseIndex, currentIndex - drop);

  const timed = exercise.volumeUnit === 'minutes';
  const attempted = volumeChart[currentIndex];
  if (!timed) next.rebuilds = updateRebuilds(exercise.rebuilds, currentIndex, attempted, outcome);

  if (outcome === 'failure') {
    const highestFailedIndex = Number.isInteger(exercise.highestFailedIndex) && exercise.highestFailedIndex >= 0
      ? clamp(exercise.highestFailedIndex, 0, max)
      : -1;
    const corridorEnd = Math.max(currentIndex - 1, baseIndex);
    if (timed) {
      // Running keeps its existing speed-based progression.
      const fresh = currentIndex > highestFailedIndex;
      const target = nextPrescription(fresh ? attempted : volumeChart[corridorEnd]);
      for (let index = deloadIndex; index <= corridorEnd; index += 1) {
        volumeChart[index] = fresh ? { ...target } : laterPrescription(volumeChart[index], target);
      }
    } else {
      const target = next.rebuilds[rebuildKey(currentIndex, attempted)];
      for (let index = deloadIndex; index <= corridorEnd; index += 1) {
        volumeChart[index] = { ...target };
      }
    }
    next.currentIndex = deloadIndex;
    next.highestFailedIndex = Math.max(highestFailedIndex, currentIndex);
    return next;
  }

  if (currentIndex < max) {
    next.currentIndex = currentIndex + 1;
    next.benchmarkIndex = Math.max(benchmarkIndex, next.currentIndex);
    return next;
  }

  const nextMaximumPrescription = nextPrescription(volumeChart[currentIndex]);
  raiseCorridor(volumeChart, deloadIndex, currentIndex, nextMaximumPrescription);
  next.currentIndex = deloadIndex;
  next.benchmarkIndex = max;
  return next;
}

function raiseCorridor(chart, startIndex, endIndex, prescription) {
  for (let index = startIndex; index <= endIndex; index += 1) {
    chart[index] = laterPrescription(chart[index], prescription);
  }
}

function prescriptionRank(value) {
  const prescription = normalizePrescription(value);
  return ((prescription.reps - 1) * MAX_SETS) + prescription.sets - 1;
}

function integerBetween(value, min, max, fallback) {
  return Number.isInteger(value) ? clamp(value, min, max) : fallback;
}

function clamp(value, min, max) {
  const numeric = Number.isInteger(value) ? value : min;
  return Math.max(min, Math.min(numeric, max));
}
