import test from 'node:test';
import assert from 'node:assert/strict';
import { reconcileMainResults } from '../utils/reconcileMainResults.js';
import { computeTestInsights, rankCentresByTest } from '../services/analyticsService.js';
import { buildQualificationSummary } from '../services/resultNotificationAnalysis.js';

const profile = (roll, centre = 'JDH') => ({ ROLL_KEY: roll, centerCode: centre, stream: 'JEE', CATEGORY: 'GEN' });
const map = [{ testId: 'RMT02', topics: ['PHYSICS', 'CHEMISTRY', 'MATH'].map((subject, i) => ({ subject, questions: [`Q${i + 1}`] })) }];
const raw = (roll, values = [4, -1, 0], centre = 'JDH') => ({ studentId: roll, centerId: centre, testId: 'RMT02', marks: Object.fromEntries(values.map((v, i) => [`Q${i + 1}`, v])) });
const input = () => ({ profiles: [profile('1'), profile('1', 'OIL_INDIA'), profile('2'), profile('3', 'AGR')], tests: [
  { ...profile('1'), RMT02: 200, RMT02_Physics: 90, RMT01: 150 },
  { ...profile('1', 'OIL_INDIA'), RMT02: 200, RMT01: 150 },
  { ...profile('2'), RMT02: 150, RMT01: 100 },
  { ...profile('3', 'AGR'), RMT02: 50 },
], testColumns: ['RMT02', 'RMT02_Physics', 'RMT01'] });

test('replaces only the uploaded test/centre cohort, deduplicates aliases and calculates total from questions', () => {
  const source = input(), before = JSON.stringify(source);
  const data = reconcileMainResults(source, [raw('1')], map);
  assert.equal(JSON.stringify(source), before);
  assert.equal(data.profiles.length, 3);
  const row = data.tests.find(r => r.ROLL_KEY === '1');
  assert.equal(row.RMT02, 3);
  assert.equal(row.RMT02_Physics, 4);
  assert.equal(row.RMT02_Chemistry, -1);
  assert.equal(row.RMT02_Math, 0);
  assert.equal(row.RMT02_Total_Attempted, 2);
  assert.equal(row.RMT02_Total_Accuracy, 50);
  assert.equal(row.RMT01, 150);
  assert.equal(data.tests.find(r => r.ROLL_KEY === '2').RMT02, undefined);
  assert.equal(data.tests.find(r => r.ROLL_KEY === '2').RMT01, 100);
  assert.equal(data.tests.find(r => r.ROLL_KEY === '3').RMT02, 50);
  const insights = computeTestInsights(data.profiles, data.tests, 'RMT02', data.testColumns, { stream: 'JEE', branch: 'MAIN' });
  assert.equal(insights.centreRows.find(r => r.code === 'JDH').appeared, 1);
});

test('does not reconcile incomplete marks, incomplete maps, duplicates or unresolved profiles', () => {
  for (const [docs, maps] of [
    [[raw('1', [4, null, 0])], map],
    [[raw('1')], [{ ...map[0], topics: map[0].topics.slice(0, 2) }]],
    [[raw('1'), raw('1')], map],
    [[raw('999')], map],
  ]) assert.deepEqual(reconcileMainResults(input(), docs, maps), input());
});

test('all zero scores mean appeared, all blank scores mean absent', () => {
  const data = reconcileMainResults(input(), [raw('1', [0, 0, 0]), raw('2', [null, null, null])], map);
  assert.equal(data.tests.find(r => r.ROLL_KEY === '1').RMT02, 0);
  assert.equal(data.tests.find(r => r.ROLL_KEY === '2').RMT02, undefined);
});

test('does not change Advanced or NEET data even when test names look like JEE Main', () => {
  for (const metadata of [{ testId: 'RMT02', stream: 'JEE', branch: 'ADVANCED' }, { testId: 'RMT02', stream: 'NEET' }]) {
    assert.deepEqual(reconcileMainResults(input(), [raw('1')], map, [metadata]), input());
  }
});

test('qualification summary uses reconciled totals/counts and student-weighted averages', () => {
  const data = reconcileMainResults(input(), [raw('1', [60, 40, 20]), raw('2', [0, 0, 0])], map);
  const insights = computeTestInsights(data.profiles, data.tests, 'RMT02', data.testColumns, { stream: 'JEE', branch: 'MAIN' });
  const board = rankCentresByTest(data.profiles, data.tests, 'RMT02', data.testColumns).map(c => ({ ...c, qualifiedCount: insights.centreRows.find(r => r.code === c.code)?.qualified }));
  const summary = buildQualificationSummary(data, board, 'RMT02', 'JEE');
  const centre = summary.rows.find(r => r.code === 'JDH');
  assert.equal(centre.appeared, 2);
  assert.equal(centre.qualified, 1);
  assert.equal(centre.Total, 60);
  assert.equal(centre.Physics + centre.Chemistry + centre.Math, centre.Total);
});
