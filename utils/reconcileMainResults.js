import { parseTestColumn } from './testColumns.js';

const rollKey = value => String(value ?? '').trim().replace(/\.0+$/, '').toUpperCase();
const centreKey = value => {
  const code = String(value ?? '').trim().toUpperCase();
  if (['GAIL', 'GAIL KNP', 'GAIL GAS KNP'].includes(code)) return 'KNP';
  if (['OIL', 'OIL INDIA', 'OIL_INDIA', 'OIL INDIA JDH'].includes(code)) return 'JDH';
  return code;
};
const subjectNames = { PHYSICS: 'Physics', PHY: 'Physics', CHEMISTRY: 'Chemistry', CHEM: 'Chemistry', CHE: 'Chemistry', MATHEMATICS: 'Math', MATH: 'Math', MATHS: 'Math', MAT: 'Math' };
const subjects = ['Physics', 'Chemistry', 'Math'];
const questionKey = value => String(value).trim().replace(/^Q/i, '');
const numeric = value => value !== null && value !== undefined && typeof value !== 'boolean' && String(value).trim() !== '' && Number.isFinite(Number(value));
const identity = row => JSON.stringify([String(row.stream || 'JEE').toUpperCase(), centreKey(row.centerCode), rollKey(row.ROLL_KEY)]);
const testColumn = (column, testId) => parseTestColumn(column).testName === testId;

// Marks-sheet uploads replace the roster for each included centre/test. Reconcile
// that roster on read, so legacy score rows cannot be counted alongside its revision.
// Only complete JEE Main question-level sheets qualify; incomplete sheets, NEET
// statuses and Advanced scoring retain their existing paths. No database writes.
export function reconcileMainResults(data, rawDocs, topicMaps, catalog = []) {
  const catalogById = new Map();
  for (const item of catalog) if (!catalogById.has(item.testId)) catalogById.set(item.testId, item);
  const mainTest = id => {
    const metadata = catalogById.get(id);
    const stream = metadata?.stream || (/^(MMT|NCT|NMT|NRT|NAT|NEET)/i.test(id) ? 'NEET' : 'JEE');
    return stream === 'JEE' && (metadata?.branch || 'MAIN') === 'MAIN';
  };
  const lookups = new Map();
  for (const map of topicMaps) {
    if (!mainTest(map.testId)) continue;
    const lookup = new Map();
    let valid = true;
    for (const topic of map.topics || []) {
      const subject = subjectNames[String(topic.subject).trim().toUpperCase()];
      for (const question of topic.questions || []) {
        const q = questionKey(question);
        if (!subject || (lookup.has(q) && lookup.get(q) !== subject)) valid = false;
        lookup.set(q, subject);
      }
    }
    if (valid && subjects.every(s => [...lookup.values()].includes(s))) lookups.set(map.testId, lookup);
  }
  const groups = new Map();
  for (const doc of rawDocs) {
    if (!lookups.has(doc.testId)) continue;
    const centre = centreKey(doc.centerId);
    if (!centre) continue;
    const key = JSON.stringify([doc.testId, centre]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(doc);
  }
  const profiles = data.profiles.map(p => ({ ...p }));
  let tests = data.tests.map(t => ({ ...t }));
  // Index once per snapshot; preserve row order, duplicate rows and alias rules.
  const profileIndex = new Map(), testIndex = new Map();
  const addRow = (index, row) => {
    const key = identity(row);
    if (!index.has(key)) index.set(key, []);
    index.get(key).push(row);
  };
  profiles.forEach(row => addRow(profileIndex, row));
  tests.forEach(row => addRow(testIndex, row));
  const studentIdentity = (roll, centre) => JSON.stringify(['JEE', centre, roll]);
  const reconciledIdentities = new Set();
  const columns = new Set(data.testColumns);
  for (const [key, docs] of groups) {
    const [testId, centre] = JSON.parse(key);
    const lookup = lookups.get(testId);
    const students = new Map();
    let valid = true;
    for (const doc of docs) {
      const roll = rollKey(doc.studentId);
      const matching = (profileIndex.get(studentIdentity(roll, centre)) || []);
      // Never silently remove records when an upload cannot be joined to profiles.
      if (!roll || !matching.length || new Set(matching.map(p => String(p.CATEGORY || 'GEN').trim().toUpperCase())).size > 1 || students.has(roll)) { valid = false; break; }
      const marks = new Map(Object.entries(doc.marks instanceof Map ? Object.fromEntries(doc.marks) : doc.marks || {}).map(([q, v]) => [questionKey(q), v]));
      if ([...marks.keys()].some(q => !lookup.has(q))) { valid = false; break; }
      const present = [...lookup.keys()].filter(q => numeric(marks.get(q)));
      // A wholly blank row is absent; a partially missing row is not a complete sheet.
      if (present.length && present.length !== lookup.size) { valid = false; break; }
      const scores = Object.fromEntries(subjects.map(s => [s, { marks: 0, attempted: 0, correct: 0 }]));
      for (const q of present) {
        const item = scores[lookup.get(q)], value = Number(marks.get(q));
        item.marks += value;
        if (value !== 0) item.attempted++;
        if (value > 0) item.correct++;
      }
      students.set(roll, { profile: matching.at(-1), appeared: present.length > 0, scores });
    }
    if (!valid || !students.size) continue;
    // Clear this test only in the centre whose full marks sheet replaced its roster.
    for (const row of tests) {
      if (centreKey(row.centerCode) !== centre || String(row.stream || 'JEE').toUpperCase() !== 'JEE') continue;
      for (const column of Object.keys(row)) if (testColumn(column, testId)) delete row[column];
    }
    for (const p of profiles) {
      if (centreKey(p.centerCode) === centre && String(p.stream || 'JEE').toUpperCase() === 'JEE') reconciledIdentities.add(identity(p));
    }
    for (const [roll, student] of students) {
      const matches = (testIndex.get(studentIdentity(roll, centre)) || []);
      if (!matches.length) { const row = { ROLL_KEY: roll, centerCode: centre, stream: 'JEE' }; tests.push(row); addRow(testIndex, row); matches.push(row); }
      const values = {};
      if (student.appeared) {
        const total = { marks: 0, attempted: 0, correct: 0 };
        for (const s of subjects) for (const k of Object.keys(total)) total[k] += student.scores[s][k];
        for (const [subject, m] of Object.entries({ ...student.scores, Total: total })) {
          const prefix = subject === 'Total' ? testId : `${testId}_${subject}`;
          values[prefix] = m.marks;
          // Explicit Total prefix is needed by parseTestColumn for metric suffixes.
          const metricPrefix = `${testId}_${subject}`;
          values[`${metricPrefix}_Attempted`] = m.attempted;
          values[`${metricPrefix}_Correct`] = m.correct;
          values[`${metricPrefix}_Accuracy`] = m.attempted ? m.correct / m.attempted * 100 : 0;
        }
      }
      Object.keys(values).forEach(c => columns.add(c));
      for (const row of matches) Object.assign(row, values);
    }
  }
  // Equivalent centre aliases and repeat profile imports represent one student.
  const unique = rows => {
    const result = [], positions = new Map();
    for (const row of rows) {
      const id = identity(row);
      if (!reconciledIdentities.has(id)) { result.push(row); continue; }
      const normalized = { ...row, ROLL_KEY: rollKey(row.ROLL_KEY), centerCode: centreKey(row.centerCode) };
      if (positions.has(id)) Object.assign(result[positions.get(id)], normalized);
      else { positions.set(id, result.length); result.push(normalized); }
    }
    return result;
  };
  return { ...data, profiles: unique(profiles), tests: unique(tests), testColumns: [...columns] };
}
