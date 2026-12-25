import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

import * as progression from '../pwa/progression.mjs';

const STORAGE_KEY = 'accessory-lift-tracker-v1';
const appSource = readFileSync(new URL('../pwa/app.js', import.meta.url), 'utf8')
  .replace(/^import\s*\{[\s\S]*?\}\s*from\s*["']\.\/progression\.mjs[^"']*["'];\s*/, '');

class Element {
  constructor(tagName) {
    this.tagName = tagName;
    this.children = [];
    this.dataset = {};
    this.style = {};
    this.disabled = false;
    this.classList = { add() {}, toggle() {} };
  }

  append(...children) {
    this.children.push(...children);
  }

  replaceChildren(...children) {
    this.children = children;
  }

  setAttribute() {}

  matches(selector) {
    return selector === '#import-file' && this.id === 'import-file';
  }

  closest(selector) {
    if (selector === '[data-action]' && this.dataset.action) return this;
    if (selector === '[data-view]' && this.dataset.view) return this;
    return null;
  }
}

function createApp(savedState) {
  const app = new Element('main');
  const installButton = new Element('button');
  const listeners = new Map();
  const storage = new Map(savedState ? [[STORAGE_KEY, JSON.stringify(savedState)]] : []);
  const context = vm.createContext({
    ...progression,
    structuredClone,
    crypto: { randomUUID: () => 'test-workout-id' },
    navigator: {},
    localStorage: {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value)
    },
    window: { addEventListener() {}, confirm: () => true },
    FileReader: class {
      addEventListener(type, listener) {
        if (type === 'load') this.onLoad = listener;
      }
      readAsText(file) {
        this.result = file.text;
        this.onLoad();
      }
    },
    document: {
      querySelector: (selector) => selector === '#app' ? app : installButton,
      querySelectorAll: () => [],
      createElement: (tagName) => new Element(tagName),
      addEventListener: (type, listener) => listeners.set(type, listener)
    }
  });
  vm.runInContext(appSource, context, { filename: 'pwa/app.js' });

  function elements(node = app) {
    return [node, ...node.children.flatMap((child) => child instanceof Element ? elements(child) : [])];
  }

  function actionButton(action, exerciseId) {
    const button = elements().find((element) => element.dataset.action === action && element.dataset.exerciseId === exerciseId);
    assert.ok(button, `Missing ${action} button${exerciseId ? ` for ${exerciseId}` : ''}`);
    return button;
  }

  return {
    actionButton,
    click(action, exerciseId) {
      const button = actionButton(action, exerciseId);
      assert.equal(button.disabled, false, `${action} button should be enabled`);
      listeners.get('click')({ target: button });
    },
    dispatchAction(action) {
      const target = new Element('button');
      target.dataset.action = action;
      listeners.get('click')({ target });
    },
    view(name) {
      const target = new Element('button');
      target.dataset.view = name;
      listeners.get('click')({ target });
    },
    change(exerciseId, field, value) {
      const target = elements().find((element) => element.dataset.exerciseId === exerciseId && element.dataset.exerciseField === field);
      assert.ok(target, `Missing ${field} control for ${exerciseId}`);
      assert.equal(target.disabled, false, `${field} control should be enabled`);
      target.value = String(value);
      listeners.get('change')({ target });
    },
    importBackup(value) {
      const target = new Element('input');
      target.id = 'import-file';
      target.files = [{ text: JSON.stringify(value) }];
      listeners.get('change')({ target });
    },
    readState: () => JSON.parse(vm.runInContext('JSON.stringify(state)', context)),
    readSavedState: () => JSON.parse(storage.get(STORAGE_KEY)),
    headings: () => elements().filter((element) => element.tagName === 'h2').map((element) => element.textContent),
    text: () => elements().map((element) => element.textContent || '').join('\n')
  };
}

const initialState = createApp().readState();

function workoutState(enabledCount) {
  const state = structuredClone(initialState);
  state.exercises.forEach((exercise, index) => { exercise.enabled = index < enabledCount; });
  return state;
}

function historyEntry(exercise, result) {
  return {
    exerciseId: exercise.id,
    name: exercise.name,
    equipment: exercise.equipment,
    weight: result.weight,
    sets: result.sets,
    reps: result.reps,
    outcome: result.outcome
  };
}

test('finishing early preserves done, failed, and manually skipped results and skips only unfinished included lifts', () => {
  const fixture = workoutState(4);
  fixture.exercises[3].currentIndex = 2;
  fixture.exercises[3].benchmarkIndex = 5;
  fixture.exercises[3].volumeChart[2] = { sets: 3, reps: 8 };
  const previousSession = { id: 'previous-workout', date: '2026-10-01', completedAt: '2026-10-01T12:00:00.000Z', exercises: [] };
  fixture.sessions.push(previousSession);
  const app = createApp(fixture);
  const [done, failed, skipped, unfinished] = app.readState().exercises;

  app.click('log-success', done.id);
  app.click('log-failure', failed.id);
  app.click('log-skipped', skipped.id);
  const beforeFinishing = app.readState();
  assert.equal(app.actionButton('complete-workout').textContent, 'Finish workout early');

  app.click('complete-workout');

  const saved = app.readSavedState();
  assert.deepEqual(saved.sessions[0].exercises, [
    ...[done, failed, skipped].map((exercise) => historyEntry(exercise, beforeFinishing.active.results[exercise.id])),
    historyEntry(unfinished, { outcome: 'skipped', weight: unfinished.levels[2], sets: 3, reps: 8 })
  ]);
  assert.deepEqual(saved.exercises, beforeFinishing.exercises);
  assert.deepEqual(saved.sessions[1], previousSession);
  assert.equal(saved.sessions.length, 2);
  assert.deepEqual(saved.active.results, {});
  assert.ok(app.headings().includes('Workout history'));
});

test('finishing before logging anything skips included lifts and preserves all prescriptions', () => {
  const fixture = workoutState(2);
  fixture.exercises[0].currentIndex = fixture.exercises[0].levels.length - 1;
  fixture.exercises[0].benchmarkIndex = fixture.exercises[0].currentIndex;
  fixture.exercises[0].volumeChart.forEach((prescription, index) => {
    prescription.sets = index % 3 + 1;
    prescription.reps = index + 5;
  });
  const app = createApp(fixture);
  const before = app.readState();
  assert.equal(app.actionButton('complete-workout').disabled, false);
  assert.equal(app.actionButton('complete-workout').textContent, 'Finish workout early');

  app.click('complete-workout');

  const saved = app.readSavedState();
  assert.equal(saved.sessions.length, 1);
  assert.deepEqual(saved.sessions[0].exercises, before.exercises.filter((exercise) => exercise.enabled).map((exercise) => historyEntry(exercise, {
    outcome: 'skipped',
    weight: exercise.levels[exercise.currentIndex],
    ...progression.prescriptionAt(exercise)
  })));
  assert.deepEqual(saved.exercises, before.exercises);
  assert.deepEqual(saved.active.results, {});
  assert.deepEqual(createApp(saved).readState(), saved);
});

test('a fully logged workout keeps the complete label and saves existing results unchanged', () => {
  const app = createApp(workoutState(2));
  const [done, failed] = app.readState().exercises;
  app.click('log-success', done.id);
  app.click('log-failure', failed.id);
  const before = app.readState();
  assert.equal(app.actionButton('complete-workout').disabled, false);
  assert.equal(app.actionButton('complete-workout').textContent, 'Complete workout');

  app.click('complete-workout');

  const saved = app.readSavedState();
  assert.deepEqual(saved.sessions[0].exercises, [done, failed].map((exercise) => historyEntry(exercise, before.active.results[exercise.id])));
  assert.deepEqual(saved.exercises, before.exercises);
  assert.deepEqual(saved.active.results, {});
});

test('a workout with no included exercises cannot be completed', () => {
  const app = createApp(workoutState(0));
  const before = app.readState();
  assert.equal(app.actionButton('complete-workout').disabled, true);

  app.dispatchAction('complete-workout');

  assert.deepEqual(app.readState(), before);
  assert.deepEqual(app.readSavedState(), before);
});

test('running starts at one five-minute set and remembers edited minutes at each speed', () => {
  const app = createApp();
  const running = app.readState().exercises.find((exercise) => exercise.id === 'running');
  assert.ok(running, 'Running should be included in the default workout');
  assert.equal(running.name, 'Running');
  assert.equal(running.equipment, 'Treadmill');
  assert.equal(running.volumeUnit, 'minutes');
  assert.deepEqual(running.levels, Array.from({ length: 15 }, (_, index) => `${3 + index * 0.5} mph`));
  assert.equal(running.currentIndex, 0);
  assert.equal(running.benchmarkIndex, 0);
  assert.deepEqual(progression.prescriptionAt(running), { sets: 1, reps: 5 });
  assert.match(app.text(), /1 set × 5 minutes/);
  assert.ok(app.readState().exercises.filter((exercise) => exercise.id !== 'running').every((exercise) => !Object.hasOwn(exercise, 'volumeUnit')));

  app.view('exercises');
  assert.match(app.text(), /Current speed/);
  assert.match(app.text(), /Sets at this speed/);
  assert.match(app.text(), /Target minutes/);
  assert.match(app.text(), /Target reps/);
  app.change('running', 'goalReps', 7);
  app.change('running', 'currentIndex', 1);
  assert.deepEqual(progression.prescriptionAt(app.readState().exercises.find((exercise) => exercise.id === 'running')), { sets: 1, reps: 5 });
  app.change('running', 'currentIndex', 0);
  app.view('workout');
  assert.match(app.text(), /1 set × 7 minutes/);
  assert.equal(createApp(app.readSavedState()).readState().exercises.find((exercise) => exercise.id === 'running').volumeUnit, 'minutes');
});

test('adding running to a version-four save preserves existing volume charts, history, and active results', () => {
  const oldApp = createApp(workoutState(2));
  const firstLift = oldApp.readState().exercises[0];
  oldApp.click('log-failure', firstLift.id);
  const fixture = oldApp.readSavedState();
  fixture.exercises = fixture.exercises.filter((exercise) => exercise.id !== 'running');
  fixture.sessions = [{
    id: 'pre-running-workout',
    date: '2026-10-01',
    completedAt: '2026-10-01T12:00:00.000Z',
    exercises: [historyEntry(firstLift, fixture.active.results[firstLift.id])]
  }];
  assert.equal(fixture.version, 4);

  const saved = createApp(fixture).readSavedState();
  assert.equal(saved.version, 4);
  assert.deepEqual(saved.exercises.filter((exercise) => exercise.id !== 'running'), fixture.exercises);
  assert.deepEqual(saved.sessions, fixture.sessions);
  assert.deepEqual(saved.active, fixture.active);
  const running = saved.exercises.find((exercise) => exercise.id === 'running');
  assert.equal(running.volumeUnit, 'minutes');
  assert.equal(running.levels[running.currentIndex], '3 mph');
  assert.deepEqual(progression.prescriptionAt(running), { sets: 1, reps: 5 });
});

test('running results retain minutes across reload, undo, and completed history without changing lift results', () => {
  const fixture = workoutState(0);
  const running = fixture.exercises.find((exercise) => exercise.id === 'running');
  const lift = fixture.exercises[0];
  running.enabled = true;
  running.currentIndex = 6;
  running.benchmarkIndex = 6;
  lift.enabled = true;
  const originalRunning = structuredClone(running);
  const app = createApp(fixture);

  app.click('log-failure', running.id);
  const failedState = app.readSavedState();
  const result = failedState.active.results[running.id];
  assert.equal(result.volumeUnit, 'minutes');
  assert.equal(result.weight, '6 mph');
  assert.equal(result.sets, 1);
  assert.equal(result.reps, 5);
  const rebuilding = failedState.exercises.find((exercise) => exercise.id === 'running');
  assert.equal(rebuilding.levels[rebuilding.currentIndex], '3.5 mph');
  assert.deepEqual(progression.prescriptionAt(rebuilding), { sets: 2, reps: 5 });
  assert.match(app.text(), /1×5 min at 6 mph/);

  const reloaded = createApp(failedState);
  assert.deepEqual(reloaded.readState(), failedState);
  reloaded.click('undo-result', running.id);
  assert.deepEqual(reloaded.readSavedState().exercises.find((exercise) => exercise.id === 'running'), originalRunning);
  assert.equal(reloaded.readSavedState().active.results[running.id], undefined);

  reloaded.click('log-success', running.id);
  reloaded.click('log-success', lift.id);
  assert.equal(Object.hasOwn(reloaded.readSavedState().active.results[lift.id], 'volumeUnit'), false);
  reloaded.click('complete-workout');
  const saved = reloaded.readSavedState();
  const runningEntry = saved.sessions[0].exercises.find((entry) => entry.exerciseId === running.id);
  assert.deepEqual(runningEntry, {
    exerciseId: 'running',
    name: 'Running',
    equipment: 'Treadmill',
    weight: '6 mph',
    sets: 1,
    reps: 5,
    outcome: 'success',
    volumeUnit: 'minutes'
  });
  assert.equal(Object.hasOwn(saved.sessions[0].exercises.find((entry) => entry.exerciseId === lift.id), 'volumeUnit'), false);
  assert.match(reloaded.text(), /1×5 min at 6 mph/);
  const historyReload = createApp(saved);
  assert.deepEqual(historyReload.readState(), saved);
  historyReload.view('history');
  assert.match(historyReload.text(), /1×5 min at 6 mph/);
});

test('finishing early records an unlogged run in minutes without advancing its target', () => {
  const fixture = workoutState(0);
  const running = fixture.exercises.find((exercise) => exercise.id === 'running');
  running.enabled = true;
  const app = createApp(fixture);

  app.click('complete-workout');

  const saved = app.readSavedState();
  assert.deepEqual(saved.exercises.find((exercise) => exercise.id === 'running'), running);
  assert.deepEqual(saved.sessions[0].exercises, [{
    exerciseId: 'running',
    name: 'Running',
    equipment: 'Treadmill',
    weight: '3 mph',
    sets: 1,
    reps: 5,
    outcome: 'skipped',
    volumeUnit: 'minutes'
  }]);
  assert.match(app.text(), /Skipped · 1×5 min at 3 mph/);
});

function legacyCurlState(currentWeight = '55 lb') {
  const state = workoutState(0);
  const curl = state.exercises.find((exercise) => exercise.id === 'bicep-curls');
  curl.enabled = true;
  curl.currentIndex = curl.levels.indexOf(currentWeight);
  curl.benchmarkIndex = curl.levels.indexOf('55 lb');
  curl.volumeChart = curl.volumeChart.map((prescription, index) => {
    if (index <= 6) return { sets: 2, reps: 5 };
    if (index === 7) return { sets: 2, reps: 6 };
    if (index <= 12) return { sets: 2, reps: 7 };
    if (index === 13) return { sets: 3, reps: 6 };
    return prescription;
  });
  delete curl.highestFailedIndex;
  delete curl.rebuilds;
  state.sessions = [
    ['2025-02-05', '50 lb', 1, 5, 'success'],
    ['2025-02-04', '45 lb', 3, 6, 'success'],
    ['2025-02-03', '30 lb', 2, 7, 'success'],
    ['2025-02-02', '45 lb', 3, 6, 'failure'],
    ['2025-02-01', '50 lb', 1, 5, 'failure']
  ].map(([date, weight, sets, reps, outcome]) => ({
    id: `curl-${date}`,
    date,
    completedAt: `${date}T12:00:00.000Z`,
    exercises: [historyEntry(curl, { weight, sets, reps, outcome })]
  }));
  return state;
}

function withoutFailureTracking(value) {
  return JSON.parse(JSON.stringify(value, (key, entry) => ['highestFailedIndex', 'rebuilds'].includes(key) ? undefined : entry));
}

test('legacy version-four loading preserves every chart and history entry while recovering the highest failed weight', () => {
  const fixture = legacyCurlState('30 lb');
  const curl = fixture.exercises.find((exercise) => exercise.id === 'bicep-curls');
  curl.volumeChart[curl.levels.indexOf('50 lb')] = { sets: 2, reps: 5 };
  fixture.sessions.unshift({
    id: 'curl-2025-02-06',
    date: '2025-02-06',
    completedAt: '2025-02-06T12:00:00.000Z',
    exercises: [historyEntry(curl, { weight: '55 lb', sets: 1, reps: 5, outcome: 'failure' })]
  });

  const saved = createApp(fixture).readSavedState();
  const savedCurl = saved.exercises.find((exercise) => exercise.id === curl.id);
  assert.equal(saved.version, 4);
  assert.equal(savedCurl.highestFailedIndex, curl.levels.indexOf('55 lb'));
  assert.deepEqual(progression.prescriptionAt(savedCurl), { sets: 2, reps: 7 });
  assert.deepEqual(withoutFailureTracking(saved), withoutFailureTracking(fixture));
  assert.deepEqual(createApp(saved).readSavedState(), saved);
});

test('a completed success at a former sticking point clears its old rebuild even on legacy import', () => {
  const fixture = legacyCurlState('50 lb');
  const app = createApp(fixture);
  const curl = app.readState().exercises.find((exercise) => exercise.id === 'bicep-curls');
  assert.equal(curl.highestFailedIndex, curl.levels.indexOf('50 lb'));

  app.click('log-failure', curl.id);

  const saved = app.readSavedState();
  const rebuilt = saved.exercises.find((exercise) => exercise.id === curl.id);
  assert.equal(rebuilt.levels[rebuilt.currentIndex], '27.5 lb');
  assert.deepEqual(progression.prescriptionAt(rebuilt), { sets: 2, reps: 5 });
  assert.deepEqual(saved.sessions, fixture.sessions);
});

test('a new failure starts fresh and repeated failures keep advancing across completed workouts and reloads', () => {
  const fixture = legacyCurlState();
  let app = createApp(fixture);
  const curlId = 'bicep-curls';
  const initialCurl = app.readState().exercises.find((exercise) => exercise.id === curlId);

  app.click('log-failure', curlId);
  let saved = app.readSavedState();
  let rebuilt = saved.exercises.find((exercise) => exercise.id === curlId);
  assert.equal(rebuilt.levels[rebuilt.currentIndex], '30 lb');
  assert.deepEqual(progression.prescriptionAt(rebuilt), { sets: 2, reps: 5 });
  assert.equal(rebuilt.highestFailedIndex, rebuilt.levels.indexOf('55 lb'));
  assert.deepEqual(saved.active.results[curlId].before, {
    currentIndex: initialCurl.currentIndex,
    benchmarkIndex: initialCurl.benchmarkIndex,
    highestFailedIndex: initialCurl.highestFailedIndex,
    rebuilds: initialCurl.rebuilds,
    volumeChart: initialCurl.volumeChart
  });
  assert.deepEqual(saved.sessions, fixture.sessions);
  assert.deepEqual(createApp(saved).readSavedState(), saved);

  app.click('complete-workout');
  saved = app.readSavedState();
  assert.deepEqual(saved.sessions[0].exercises, [historyEntry(initialCurl, {
    weight: '55 lb', sets: 1, reps: 5, outcome: 'failure'
  })]);
  assert.deepEqual(saved.sessions.slice(1), fixture.sessions);

  for (const prescription of [{ sets: 3, reps: 5 }, { sets: 1, reps: 6 }]) {
    app = createApp(saved);
    for (let step = 0; step < 5; step += 1) {
      app.click('log-success', curlId);
      app.click('complete-workout');
      app.view('workout');
    }
    const returned = app.readState().exercises.find((exercise) => exercise.id === curlId);
    assert.equal(returned.levels[returned.currentIndex], '55 lb');
    assert.deepEqual(progression.prescriptionAt(returned), { sets: 1, reps: 5 });
    app.click('log-failure', curlId);
    rebuilt = app.readSavedState().exercises.find((exercise) => exercise.id === curlId);
    assert.equal(rebuilt.levels[rebuilt.currentIndex], '30 lb');
    assert.deepEqual(progression.prescriptionAt(rebuilt), prescription);
    app.click('complete-workout');
    saved = app.readSavedState();
  }
});

test('an active legacy failure loads without applying progression twice and undo restores its original chart and failure history', () => {
  const fixture = legacyCurlState();
  const curl = fixture.exercises.find((exercise) => exercise.id === 'bicep-curls');
  const before = {
    currentIndex: curl.currentIndex,
    benchmarkIndex: curl.benchmarkIndex,
    volumeChart: structuredClone(curl.volumeChart)
  };
  fixture.active.results[curl.id] = {
    outcome: 'failure',
    levelIndex: curl.currentIndex,
    weight: '55 lb',
    sets: 1,
    reps: 5,
    before,
    loggedAt: '2025-02-06T11:59:59.000Z'
  };
  curl.currentIndex = curl.levels.indexOf('30 lb');
  curl.volumeChart[curl.levels.indexOf('50 lb')] = { sets: 2, reps: 5 };

  const app = createApp(fixture);
  const loaded = app.readSavedState();
  assert.deepEqual(withoutFailureTracking(loaded), withoutFailureTracking(fixture));
  assert.equal(loaded.exercises.find((exercise) => exercise.id === curl.id).highestFailedIndex, curl.levels.indexOf('55 lb'));
  assert.equal(loaded.active.results[curl.id].before.highestFailedIndex, curl.levels.indexOf('50 lb'));
  assert.deepEqual(createApp(loaded).readSavedState(), loaded);

  const reloaded = createApp(loaded);
  reloaded.click('undo-result', curl.id);
  const undone = reloaded.readSavedState();
  const restored = undone.exercises.find((exercise) => exercise.id === curl.id);
  assert.equal(restored.currentIndex, before.currentIndex);
  assert.equal(restored.benchmarkIndex, before.benchmarkIndex);
  assert.equal(restored.highestFailedIndex, curl.levels.indexOf('50 lb'));
  assert.deepEqual(restored.volumeChart, before.volumeChart);
  assert.deepEqual(undone.sessions, fixture.sessions);
  assert.deepEqual(undone.active.results, {});
  reloaded.click('log-failure', curl.id);
  assert.deepEqual(progression.prescriptionAt(reloaded.readSavedState().exercises.find((exercise) => exercise.id === curl.id)), { sets: 2, reps: 5 });
});

test('resetting a workout restores the failure frontier so a new weight can be retried as a fresh rebuild', () => {
  const app = createApp(legacyCurlState());
  const original = app.readState();
  app.click('log-failure', 'bicep-curls');
  app.click('reset-workout');
  const reset = app.readSavedState();
  assert.deepEqual(reset.exercises, original.exercises);
  assert.deepEqual(reset.sessions, original.sessions);
  assert.deepEqual(reset.active.results, {});
  app.click('log-failure', 'bicep-curls');
  assert.deepEqual(progression.prescriptionAt(app.readSavedState().exercises.find((exercise) => exercise.id === 'bicep-curls')), { sets: 2, reps: 5 });
});

test('an explicit exercise reset remains fresh after reload and backup import despite older failure history', () => {
  const app = createApp(legacyCurlState());
  app.view('exercises');
  app.click('reset-exercise', 'bicep-curls');
  const reset = app.readSavedState();
  const curl = reset.exercises.find((exercise) => exercise.id === 'bicep-curls');
  assert.equal(curl.highestFailedIndex, null);
  assert.equal(curl.currentIndex, curl.baseIndex);
  assert.deepEqual(curl.volumeChart, progression.makeVolumeChart(curl.levels.length));
  assert.deepEqual(createApp(reset).readSavedState(), reset);

  const imported = createApp();
  imported.importBackup(reset);
  assert.deepEqual(imported.readSavedState(), reset);
  imported.view('exercises');
  imported.change(curl.id, 'currentIndex', curl.levels.indexOf('55 lb'));
  imported.view('workout');
  imported.click('log-failure', curl.id);
  assert.deepEqual(progression.prescriptionAt(imported.readSavedState().exercises.find((exercise) => exercise.id === curl.id)), { sets: 2, reps: 5 });
});

test('importing legacy and current backups preserves active results, undo snapshots, and completed history', () => {
  const fixture = legacyCurlState();
  const source = createApp(fixture);
  source.click('log-failure', 'bicep-curls');
  const currentBackup = source.readSavedState();
  const imported = createApp();
  imported.importBackup(currentBackup);
  assert.deepEqual(imported.readSavedState(), currentBackup);
  imported.click('undo-result', 'bicep-curls');
  assert.deepEqual(imported.readSavedState().exercises, createApp(fixture).readState().exercises);
  assert.deepEqual(imported.readSavedState().sessions, fixture.sessions);

  const legacyImport = createApp();
  legacyImport.importBackup(fixture);
  assert.deepEqual(withoutFailureTracking(legacyImport.readSavedState()), withoutFailureTracking(fixture));
  assert.equal(legacyImport.readSavedState().exercises.find((exercise) => exercise.id === 'bicep-curls').highestFailedIndex, 14);
});

test('running totals follow the selected speed and volume through logging and undo', () => {
  const app = createApp();
  app.view('exercises');
  app.change('running', 'currentIndex', 5);
  app.change('running', 'sets', 3);
  app.change('running', 'goalReps', 5);
  app.view('workout');
  assert.ok(app.text().includes('15 min of running · 1.38 mi · 10:55 /mi'));
  app.click('log-success', 'running');
  assert.ok(app.text().includes('5 min of running · 0.50 mi · 10:00 /mi'));
  app.click('undo-result', 'running');
  assert.ok(app.text().includes('15 min of running · 1.38 mi · 10:55 /mi'));
});

test('History compares completed runs across two seven-day windows without changing saved sessions', () => {
  const saved = structuredClone(initialState);
  function session(daysAgo, outcome = 'success', weight = '6 mph') {
    const date = new Date();
    date.setDate(date.getDate() - daysAgo);
    date.setHours(12, 0, 0, 0);
    return {
      id: String(daysAgo), completedAt: date.toISOString(),
      exercises: [{ exerciseId: 'running', name: 'Running', volumeUnit: 'minutes', sets: 2, reps: 5, weight, outcome }]
    };
  }
  saved.sessions = [session(0), session(6), session(7), session(13, 'success', '5 mph'), session(14), session(-1), session(1, 'failure'), session(2, 'skipped')];
  const app = createApp(saved);
  app.view('history');
  assert.match(app.text(), /Last 7 days\n2 runs · 20 min · 2\.00 mi/);
  assert.match(app.text(), /Previous 7 days\n2 runs · 20 min · 1\.83 mi/);
  assert.deepEqual(app.readSavedState().sessions, saved.sessions);
  saved.sessions = [session(0, 'success', 'custom')];
  const imported = createApp(saved);
  imported.view('history');
  assert.match(imported.text(), /1 run · 10 min · distance unavailable/);
});

test('Scared keeps the lift open, preserves other results and records only the attempted weight', () => {
  const app = createApp();
  const [lift, other] = app.readState().exercises;
  app.click('log-success', other.id);
  const previous = app.readState().active.results[other.id];
  app.click('scared', lift.id);
  const restored = createApp(app.readSavedState());
  const state = restored.readState();
  const lighter = progression.progressExercise(lift, 'failure', 5);
  assert.equal(state.active.results[lift.id], undefined);
  assert.deepEqual(state.active.results[other.id], previous);
  assert.equal(state.exercises[0].currentIndex, lift.currentIndex - 5);
  assert.deepEqual(state.exercises[0].volumeChart, lighter.volumeChart);
  assert.equal(state.exercises[0].highestFailedIndex, null);
  restored.click('log-success', lift.id);
  restored.click('complete-workout');
  const entry = restored.readSavedState().sessions[0].exercises[0];
  assert.deepEqual(entry.passedWeights, ['25 lb']);
  assert.equal(entry.weight, '12.5 lb');
  assert.equal(entry.outcome, 'success');
});

test('Repeated backoffs stop at the minimum and unwind with undo or reset', () => {
  const app = createApp();
  const lift = app.readState().exercises[0];
  app.click('scared', lift.id);
  app.click('scared', lift.id);
  assert.equal(app.actionButton('scared', lift.id).disabled, true);
  app.click('log-failure', lift.id);
  const restored = createApp(app.readSavedState());
  restored.click('undo-result', lift.id);
  restored.click('undo-backoff', lift.id);
  assert.equal(restored.readState().exercises[0].currentIndex, lift.currentIndex - 5);
  restored.click('reset-workout');
  assert.deepEqual(restored.readState().exercises[0], lift);
});

test('legacy history recovers exact pending failures and Scared uses that rebuild without logging a failure', () => {
  const fixture = legacyCurlState('45 lb');
  const id = 'bicep-curls';
  const curl = fixture.exercises.find(lift => lift.id === id);
  curl.volumeChart[13] = { sets: 1, reps: 6 };
  curl.highestFailedIndex = 15;
  // Sessions are newest first. An older failure at 45 was resolved at 50.
  for (const [weight, sets, reps, outcome] of [
    ['55 lb', 1, 5, 'failure'],
    ['45 lb', 1, 6, 'failure'],
    ['40 lb', 3, 7, 'success'],
    ['45 lb', 1, 6, 'skipped']
  ]) {
    fixture.sessions.unshift({ ...fixture.sessions[0], exercises: [historyEntry(curl, { weight, sets, reps, outcome })] });
  }
  const app = createApp(fixture);
  const initial = app.readState();
  const getCurl = source => source.readState().exercises.find(lift => lift.id === id);
  app.click('scared', id);
  const reloaded = createApp(app.readSavedState());
  const backedOff = getCurl(reloaded);
  assert.equal(backedOff.levels[backedOff.currentIndex], '25 lb');
  assert.deepEqual(progression.prescriptionAt(backedOff), { sets: 3, reps: 6 });
  assert.equal(reloaded.readState().active.results[id], undefined);
  reloaded.click('undo-backoff', id);
  assert.deepEqual(reloaded.readState(), initial);

  reloaded.click('log-failure', id);
  assert.deepEqual(progression.prescriptionAt(getCurl(reloaded)), { sets: 3, reps: 6 });
  const restored = createApp();
  restored.importBackup(reloaded.readSavedState());
  restored.view('workout');
  restored.click('undo-result', id);
  assert.deepEqual(restored.readState(), initial);
  restored.click('scared', id);
  restored.click('log-success', id);
  restored.click('complete-workout');
  const history = restored.readSavedState().sessions;
  assert.deepEqual(history[0].exercises[0].passedWeights, ['45 lb']);
  assert.equal(history[0].exercises[0].outcome, 'success');
  assert.equal(history[0].exercises[0].weight, '25 lb');
  assert.deepEqual(history.slice(1), fixture.sessions);
});

test('a legacy active failure counts exactly once across reload and the next retry', () => {
  const fixture = legacyCurlState();
  const id = 'bicep-curls';
  const app = createApp(fixture);
  app.click('log-failure', id);
  const oldSave = app.readSavedState();
  delete oldSave.exercises.find(lift => lift.id === id).rebuilds;
  delete oldSave.active.results[id].before.rebuilds;
  const restored = createApp(createApp(oldSave).readSavedState());
  restored.click('complete-workout');
  for (let i = 0; i < 5; i++) {
    restored.view('workout');
    restored.click('log-success', id);
    restored.click('complete-workout');
  }
  const retry = createApp(restored.readSavedState());
  retry.click('log-failure', id);
  const curl = retry.readState().exercises.find(lift => lift.id === id);
  assert.deepEqual(progression.prescriptionAt(curl), { sets: 3, reps: 5 });
});

test('older running backups recover unresolved attempts and active results exactly once', () => {
  const fixture = workoutState(0);
  delete fixture.tracksRunningRebuilds;
  const run = fixture.exercises.find(x => x.id === 'running');
  run.enabled = true;
  run.currentIndex = run.benchmarkIndex = run.highestFailedIndex = 8;
  const entry = (weight, outcome) => ({
    ...historyEntry(run, { weight, outcome, sets: 1, reps: 5 }), volumeUnit: 'minutes'
  });
  fixture.sessions = [
    entry('7 mph', 'skipped'), entry('6 mph', 'success'),
    entry('6 mph', 'failure'), entry('7 mph', 'failure')
  ].map((e, i) => ({ id: String(i), date: '2026-01-01', exercises: [e] }));
  const app = createApp(fixture);
  const running = state => state.exercises.find(x => x.id === 'running');
  const before = running(app.readState());
  assert.deepEqual(before.rebuilds, { '8:1:5': { sets: 2, reps: 5 } });
  assert.deepEqual(before.volumeChart, run.volumeChart);
  app.click('log-failure', 'running');
  const legacy = app.readSavedState();
  delete legacy.tracksRunningRebuilds;
  running(legacy).rebuilds = {};
  legacy.active.results.running.before.rebuilds = {};
  const imported = createApp();
  imported.importBackup(legacy);
  const reloaded = createApp(imported.readSavedState());
  const after = running(reloaded.readState());
  assert.deepEqual(after.rebuilds, { '8:1:5': { sets: 3, reps: 5 } });
  assert.deepEqual(after.volumeChart, running(legacy).volumeChart);
  reloaded.click('undo-result', 'running');
  assert.deepEqual(running(reloaded.readState()), before);
  reloaded.click('log-success', 'running');
  const cleared = createApp(reloaded.readSavedState()).readState();
  assert.deepEqual(running(cleared).rebuilds, {});
  assert.deepEqual(cleared.sessions, fixture.sessions);
});

test('History puts export before the workout list and leaves reset below it', () => {
  const app = createApp(legacyCurlState());
  app.view('history');
  assert.match(app.text(), /Workout history[\s\S]*Export backup[\s\S]*Bicep Curls[\s\S]*Reset all data/);
});
