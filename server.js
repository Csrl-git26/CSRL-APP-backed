import { recordResultUpload } from './services/testBranchService.js';
import { gmailPublicRouter, gmailAdminRouter } from './routes/gmail.js';
import { resultWorkbooksRouter } from './routes/resultWorkbooks.js';
import { sameStudentMetricCentre } from './utils/studentMetricCentre.js';
import { matchesTestStream } from './utils/testStream.js';
import advancedAttemptsRouter from './routes/advancedAttempts.js';
import { currentTestBranch } from './services/testBranchService.js';
import { aggregateAttemptRecords, isAdvanced, loadAdvancedMetrics, applyAdvancedChartMetrics } from './services/advancedAttemptService.js';
import { createResultNotificationsRouter, startNotificationWorker } from './routes/resultNotifications.js';
import { buildQualificationSummary, qualificationMetrics } from './services/resultNotificationAnalysis.js';
import { TestBranch, scopeApplicationData } from './services/testBranchService.js';
import chatRouter from './routes/chat.js';
import { portalUsers } from './services/portalUserService.js';
import portalUsersRouter from './routes/portalUsers.js';
import { randomUUID } from 'node:crypto';
import PortalLoginSession from './models/PortalLoginSession.js';
import portalTrackingRouter from './routes/portalTracking.js';
import { normalizeTopicSubjects } from './utils/normalizeTopicSubjects.js';
import { replaceCompleteTest } from './services/completeTestImport.js';
import { testBranchMiddleware, filterTestDocuments, registerTestBranch, registerScoreBranches, registerBulkScoreBranches } from './services/testBranchService.js';
import { enrichStudentChartFromRawMarks } from './services/studentChartRawMarks.js';
import './bootstrap-env.js';
import express from 'express';
import facultyTestsRouter from './routes/facultyTests.js';
import cors from 'cors';
import compression from 'compression';
import jwt from 'jsonwebtoken';
import multer from 'multer';
import { isMongoReady, initMongo, dropLegacyIndexes } from './services/mongoInit.js';
import TopicMap from './models/TopicMap.js';
import StudentRawMarks from './models/StudentRawMarks.js';
import StudentWeakTopics from './models/StudentWeakTopics.js';
import CenterWeakTopics from './models/CenterWeakTopics.js';
import StudentOverallWeakTopics from './models/StudentOverallWeakTopics.js';
import CenterOverallWeakTopics from './models/CenterOverallWeakTopics.js';
import SyllabusTopics from './models/SyllabusTopics.js';
import TestScore from './models/TestScore.js';
import PastYearData from './models/PastYearData.js';
import { seedTopics } from './seedTopics.js';
import { parseTestSheet, parseTopicMapSheet, parseMarksOnlySheet, buildTopicSubjectLookup } from './services/csvParserService.js';
import { computeWeakTopics } from './services/weakTopicService.js';
import {
  isDbEnabled,
  upsertProfileDoc,
  deleteStudentDocs,
  upsertTestDoc,
  loadApplicationData,
  loadCenterApplicationData,
  loadSingleStudentDataFromDb,
  sliceCenterFromGlobal,
  getReadCacheStatus,
  invalidateDataCache,
} from './services/dbService.js';
import { flatToNested, parseTestColumn } from './utils/testColumns.js';
import { compareTestsAsc, getNeetTestOrder } from './utils/testSort.js';
import {
  computeOverview,
  rankStudentsByTest,
  absentCount,
  rankCentresByTest,
  computeWeakSubjectAnalysis,
  subjectAverages,
  subjectAveragesForTest,
  computeStudentWeakSubject,
  computeTestInsights,
  buildCentreChartData,
  buildStudentChartData,
} from './services/analyticsService.js';
import { CENTERS_CONFIG, ADMIN_CREDENTIALS } from './config/centers.js';

const app = express();
app.use(testBranchMiddleware);
app.use(compression());
const PORT = process.env.PORT || 5001;
const JWT_SECRET = process.env.JWT_SECRET || 'csrl_super_secret_key_2026';

app.use(cors({ origin: '*' }));
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));


app.get('/api/debug/student/:roll', async (req, res) => {
  const { roll } = req.params;
  const { Profile, TestScore } = require('./services/dbService.js');
  // wait, dbService doesn't export models, let me just read all global data
  const global = await loadApplicationData();
  const p = global.profiles.find(x => String(x.ROLL_KEY) === String(roll));
  const t = global.tests.find(x => String(x.ROLL_KEY) === String(roll));
  res.json({ profile: p, test: t, profileCenterCode: p?.centerCode, testCenter: t?.Center });
});

app.get('/api/health', async (_req, res) => {
  const global = await loadApplicationData();
  res.json({
    ok: true,
    mongoReady: isMongoReady(),
    dbEnabled: isDbEnabled(),
    readCache: getReadCacheStatus(),
    counts: {
      profiles: global.profiles.length,
      tests: global.tests.length,
      testColumns: global.testColumns.length,
    },
  });
});

// ── Profile helpers ────────────────────────────────────────────────────────────

function normalizeRollKey(v) {
  return String(v ?? '').trim().replace(/\.0+$/, '').toUpperCase();
}

function normalizeCenterCode(v) {
  return String(v ?? '').trim().toUpperCase();
}

function findProfileIndex(globalData, rollKey, centerCode) {
  const normalizedRoll = normalizeRollKey(rollKey);
  const normalizedCenter = normalizeCenterCode(centerCode);

  if (centerCode) {
    return globalData.profiles.findIndex(
      (p) =>
        normalizeRollKey(p.ROLL_KEY) === normalizedRoll &&
        normalizeCenterCode(p.centerCode) === normalizedCenter
    );
  }
  const matches = globalData.profiles.filter((p) => normalizeRollKey(p.ROLL_KEY) === normalizedRoll);
  if (matches.length > 1) return -2;
  return globalData.profiles.findIndex((p) => normalizeRollKey(p.ROLL_KEY) === normalizedRoll);
}

function findProfile(globalData, rollKey, centerCode) {
  const idx = findProfileIndex(globalData, rollKey, centerCode);
  if (idx < 0) return null;
  return globalData.profiles[idx];
}

// ── Auth ───────────────────────────────────────────────────────────────────────

app.post('/api/auth/login', async (req, res) => {
  const { role, id, password } = req.body;

  if (role === 'admin') {
    let account;
    try { account = await portalUsers.authenticate('admin', id, password); }
    catch { return res.status(503).json({ success: false, message: 'Login service temporarily unavailable. Please retry.' }); }
    if (account) {
      try {
        const now = new Date();
        const portalSessionId = randomUUID();
        await PortalLoginSession.create({ _id: portalSessionId, userId: account.id, name: account.name, centres: account.centres, role: 'admin', loginAt: now, lastSeenAt: now });
        const token = jwt.sign({ role: 'admin', id: 'admin', loginUserId: account.id, accountVersion: account.version, portalSessionId }, JWT_SECRET, { expiresIn: '12h' });
        return res.json({ success: true, token, role: 'admin', id: 'admin', loginUserId: account.id, name: account.name, portalSessionId });
      } catch {
        return res.status(503).json({ success: false, message: 'Login service temporarily unavailable. Please retry.' });
      }
    }
    if (id === ADMIN_CREDENTIALS.username && password === ADMIN_CREDENTIALS.password) {
      const token = jwt.sign({ role: 'admin', id: 'admin' }, JWT_SECRET, { expiresIn: '12h' });
      return res.json({ success: true, token, role: 'admin', id: 'admin', name: 'CSRL Admin' });
    }
  } else if (role === 'centre') {
    let account;
    try { account = await portalUsers.authenticate('centre', id, password); }
    catch { return res.status(503).json({ success: false, message: 'Login service temporarily unavailable. Please retry.' }); }
    if (account) {
      try {
        const now = new Date();
        const portalSessionId = randomUUID();
        await PortalLoginSession.create({ _id: portalSessionId, userId: account.id, name: account.name, centres: account.centres, role: 'centre', loginAt: now, lastSeenAt: now });
        // Retain the existing centre dashboard access semantics; identity is separate.
        const token = jwt.sign({ role: 'centre', id: 'centre', loginUserId: account.id, accountVersion: account.version, portalSessionId }, JWT_SECRET, { expiresIn: '12h' });
        return res.json({ success: true, token, role: 'centre', id: 'centre', loginUserId: account.id, name: account.name, portalSessionId });
      } catch {
        return res.status(503).json({ success: false, message: 'Login service temporarily unavailable. Please retry.' });
      }
    }
    if (id === 'centre' && password === 'Csrl@123') {
      const token = jwt.sign({ role: 'centre', id: 'centre' }, JWT_SECRET, { expiresIn: '12h' });
      return res.json({ success: true, token, role: 'centre', id: 'centre', name: 'Centre Dashboard' });
    }
  } else if (role === 'bog') {
    if (id === 'BOG' && password === 'Csrl@123') {
      const token = jwt.sign({ role: 'bog', id: 'bog' }, JWT_SECRET, { expiresIn: '12h' });
      return res.json({ success: true, token, role: 'bog', id: 'bog', name: 'BOG Dashboard' });
    }
  } else if (role === 'student') {
    const globalData = await loadApplicationData();
    const normalizedId = normalizeRollKey(id);
    const student = globalData.profiles.find(
      (p) => normalizeRollKey(p.ROLL_KEY) === normalizedId || normalizeRollKey(p['ROLL NO.']) === normalizedId
    );
    if (student) {
      const token = jwt.sign(
        { role: 'student', id: student.ROLL_KEY, centerCode: student.centerCode },
        JWT_SECRET,
        { expiresIn: '12h' }
      );
      return res.json({
        success: true,
        token,
        role: 'student',
        id: student.ROLL_KEY,
        name: student["STUDENT'S NAME"],
        centerCode: student.centerCode,
        stream: student.stream || 'JEE',
      });
    }
  }

  return res.status(401).json({ success: false, message: 'Invalid credentials' });
});

// ── Auth Middleware ────────────────────────────────────────────────────────────

function authenticateToken(req, res, next) {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];
  if (!token) return res.sendStatus(401);
  jwt.verify(token, JWT_SECRET, async (err, user) => {
    if (err) return res.sendStatus(403);
    try {
      if (!await portalUsers.isTokenActive(user)) return res.status(401).json({ message: 'This user login has been deleted. Please sign in again.' });
    } catch { return res.status(503).json({ message: 'Unable to verify account access. Please retry.' }); }
    req.user = user;
    next();
  });
}

function requireAdmin(req, res, next) {
  if (req.user.role !== 'admin') return res.status(403).json({ message: 'Admin only' });
  next();
}

// ── Data Read Routes ───────────────────────────────────────────────────────────

app.use('/api/portal-users', authenticateToken, portalUsersRouter);
app.use('/api/advanced-attempts', authenticateToken, advancedAttemptsRouter);

app.use('/api/gmail', gmailPublicRouter);
app.use('/api/gmail', authenticateToken, gmailAdminRouter);
app.use('/api/result-workbooks', authenticateToken, resultWorkbooksRouter);
app.use('/api/result-notifications', authenticateToken, createResultNotificationsRouter(async selection => {
  const { testKey, stream, branch } = selection;
  const catalog = await TestBranch.find({}).lean();
  const metadata = catalog.find(t => t.testId === testKey);
  const testStream = metadata?.stream || (/^(MMT|NCT|NMT|NRT|NAT|NEET)/i.test(testKey) ? 'NEET' : 'JEE');
  if (testStream !== stream || (stream === 'JEE' && (metadata?.branch || 'MAIN') !== branch)) {
    throw Object.assign(new Error('The selected test belongs to a different stream or branch.'), { status: 400 });
  }
  const global = scopeApplicationData(await loadApplicationData(), branch, catalog);
  if (!global.testColumns.some(column => parseTestColumn(column).testName === testKey)) {
    throw Object.assign(new Error('This test has no saved results in the selected scope.'), { status: 400 });
  }
  const scoped = filterByStream(global.profiles, global.tests, stream);
  const insights = computeTestInsights(scoped.profiles, scoped.tests, testKey, global.testColumns, { stream, branch });
  const board = rankCentresByTest(scoped.profiles, scoped.tests, testKey, global.testColumns).map(centre => ({
    ...centre, qualifiedCount: insights.centreRows.find(row => row.code === centre.code)?.qualified || 0,
  }));
  const report = { ...buildQualificationSummary({ ...global, ...scoped }, board, testKey, stream), stream, warnings: [] };
  if (isAdvanced(stream, branch)) {
    const metrics = await loadAdvancedMetrics([testKey], scoped.profiles);
    report.rows = report.rows.map(row => ({ ...row, ...metrics.centres[row.code] }));
    report.overall = { ...report.overall, ...metrics.overall };
    if (report.rows.some(row => row.records !== row.appeared)) report.warnings.push('Upload the JEE Advanced attempt-count sheet for all appeared students before sending.');
    return report;
  }
  const [raw, maps] = await Promise.all([StudentRawMarks.find({ testId: testKey }).lean(), TopicMap.find({ testId: testKey }).lean()]);
  const metrics = qualificationMetrics(scoped, testKey, stream, raw, maps);
  report.rows = report.rows.map(row => ({ ...row, ...(metrics.centres[row.code] || {}) }));
  report.overall = { ...report.overall, ...metrics.overall };
  if (!raw.length || !maps.some(map => map.topics?.length)) report.warnings.push('Question-wise marks or the topic mapping is missing. Upload both to include attempt and accuracy.');
  const allowed = new Set(scoped.profiles.map(p => String(p.ROLL_KEY).trim()));
  const rawRows = [...new Map(raw.filter(r => allowed.has(String(r.studentId).trim())).map(r => [String(r.studentId).trim(),r])).values()];
  if (rawRows.length !== report.overall.appeared) report.warnings.push('The result sheet and question-wise marks have different student counts. Reconcile the uploads before sending.');
  const rawMean = rawRows.length ? rawRows.reduce((sum, doc) => sum + Object.values(doc.marks instanceof Map ? Object.fromEntries(doc.marks) : doc.marks || {}).reduce((total, value) => total + (value !== null && String(value).trim() !== '' && Number.isFinite(Number(value)) ? Number(value) : 0), 0), 0) / rawRows.length : null;
  if (rawMean !== null && Math.abs(rawMean - report.overall.Total) > 0.15) report.warnings.push('The result-sheet average differs from the question-wise marks. Verify that both uploads use the same result version.');
  if (report.rows.some(row => report.subjects.some(subject => !Number.isFinite(row[subject]) || !Number.isFinite(metrics.centres[row.code]?.[subject + '_Attempted']) || !Number.isFinite(metrics.centres[row.code]?.[subject + '_Accuracy'])))) report.warnings.push('Some centres have incomplete subject marks or question-wise analysis. Complete the data before sending.');
  return report;
}));
startNotificationWorker();

app.use('/api/portal-login-tracking', authenticateToken, portalTrackingRouter);
app.use('/api/faculty-tests', authenticateToken, facultyTestsRouter);
app.use('/api/chat', authenticateToken, chatRouter);

app.get('/api/data/global', authenticateToken, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ message: 'Forbidden' });
  res.json(await loadApplicationData());
});

app.get('/api/data/center', authenticateToken, async (req, res) => {
  if (req.user.role !== 'centre' && req.user.role !== 'admin' && req.user.role !== 'bog') {
    return res.status(403).json({ message: 'Forbidden' });
  }
  
  let centerCode = req.query.centerCode;
  if (!centerCode || centerCode === 'undefined' || centerCode === 'null') {
    if (req.user.role === 'centre' && req.user.id !== 'centre') {
      centerCode = req.user.id;
    } else {
      centerCode = '';
    }
  }
  if (centerCode === 'ALL' || centerCode === 'All centres') {
    centerCode = '';
  }

  if (centerCode) {
    res.json(await loadCenterApplicationData(centerCode));
  } else {
    res.json(await loadApplicationData());
  }
});

app.get('/api/data/centers', authenticateToken, async (req, res) => {
  if (req.user.role !== 'centre' && req.user.role !== 'admin' && req.user.role !== 'bog') {
    return res.status(403).json({ message: 'Forbidden' });
  }
  const global = await loadApplicationData();
  const centerMap = {};
  
  global.profiles.forEach((p) => {
    if (!p.centerCode) return;
    let code = p.centerCode.toUpperCase();
    const sponsors = ['GAIL GAS', 'GAIL', 'OIL INDIA', 'OIL'];
    for (const sponsor of sponsors) {
      if (code.startsWith(sponsor + ' ')) {
        code = code.substring(sponsor.length + 1).trim();
      }
    }
    if (code === 'OIL INDIA' || code === 'OIL_INDIA') code = 'JDH';
    if (code === 'GAIL') code = 'KNP';

    const sponsor = p.SPONSOR || '';
    
    if (!centerMap[code]) {
      centerMap[code] = { code, name: code, sponsor: '', streams: [] };
    }
    
    if (sponsor) centerMap[code].sponsor = sponsor;
    const pStream = p.stream || 'JEE';
    if (!centerMap[code].streams.includes(pStream)) centerMap[code].streams.push(pStream);
    const currentSponsor = centerMap[code].sponsor;
    const currentCenterCode = p['CENTRE CODE'] || code;
    
    centerMap[code].name = currentCenterCode;
  });

  res.json(Object.values(centerMap));
});

app.get('/api/data/student', authenticateToken, async (req, res) => {
  if (req.user.role !== 'student') return res.status(403).json({ message: 'Forbidden' });
  try {
    const studentData = await loadSingleStudentDataFromDb(req.user.centerCode, req.user.id);
    res.json(studentData);
  } catch (err) {
    console.error('Error fetching student data:', err);
    res.status(500).json({ message: 'Internal server error' });
  }
});

// ── Analytics Routes ───────────────────────────────────────────────────────────

/**
 * GET /api/analytics/overview?centerCode=
 * Returns high-level KPIs. Scoped to a centre if centerCode is provided.
 */
app.get('/api/analytics/overview', authenticateToken, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  const { centerCode, stream } = req.query;
  let source;
  if (centerCode) {
    source = await loadCenterApplicationData(centerCode);
  } else {
    source = await loadApplicationData();
  }
  const { profiles: filteredProfiles, tests: filteredTests } = filterByStream(source.profiles, source.tests, stream);
  const result = computeOverview(filteredProfiles, filteredTests, source.testColumns);
  res.json(result);
});


// ── Stream filter helper ────────────────────────────────────────────────────
// Centres that run the NEET stream. Kept as a single source of truth so it can't
// drift out of sync between the different places that need to auto-detect stream
// from a centre code (this list previously existed in two places, each missing
// several centres — e.g. JKEM, JMM, JKM, GLT, MUM, SKM, RCH — which caused those
// centres' NEET data to be silently treated as JEE in some analytics views).
const NEET_CENTRE_CODES = new Set(['JRT', 'JKM', 'GLT', 'GVM', 'TEZ', 'SKM', 'PUN', 'JKEM', 'JRS', 'RCH', 'JMM']);

function filterByStream(profiles, tests, stream) {
  if (!stream || stream === 'ALL') return { profiles, tests };
  const targetStream = stream.toUpperCase();
  
  const testsByRoll = {};
  tests.forEach(t => { testsByRoll[t.ROLL_KEY] = t; });

  const profileStreams = {};
  
  const detectStreams = (roll, rawStream, center, doc) => {
    // MUM is a JEE centre; override historical inferred NEET labels.
    if (String(center || '').trim().toUpperCase() === 'MUM') return new Set(['JEE']);
    // Known NEET centres must not enter JEE rankings through stale stream labels
    // or incorrectly imported JEE score columns.
    if (NEET_CENTRE_CODES.has(String(center || '').trim().toUpperCase())) {
      return new Set(['NEET']);
    }
    const streams = new Set();
    if (rawStream) {
      streams.add(String(rawStream).trim().toUpperCase());
    }

    if (center && NEET_CENTRE_CODES.has(String(center).toUpperCase())) {
      streams.add('NEET');
    }
    
    if (doc) {
      let hasNeet = false;
      let hasJee = false;
      for (const k of Object.keys(doc)) {
        if (k === 'ROLL_KEY' || k === 'centerCode' || k === 'stream') continue;
        const v = doc[k];
        const isValid = v !== undefined && v !== null && String(v).trim() !== '' && String(v).toLowerCase() !== 'absent';
        if (isValid) {
          const kTrim = k.trim().toUpperCase();
          if (kTrim.startsWith('NCT') || kTrim.startsWith('MMT') || kTrim.startsWith('NMT') || kTrim.startsWith('NRT') || kTrim.startsWith('NEET')) {
            hasNeet = true;
          }
          if (kTrim.startsWith('MT') || kTrim.startsWith('CMT') || kTrim.startsWith('FMT') || kTrim.startsWith('PT') || kTrim.startsWith('JCT')) {
            hasJee = true;
          }
        }
        if (hasNeet && hasJee) break;
      }
      if (hasNeet) streams.add('NEET');
      if (hasJee) streams.add('JEE');
    }

    if (streams.size === 0) {
      streams.add('JEE'); // fallback
    }
    return streams;
  };

  profiles.forEach(p => {
    profileStreams[p.ROLL_KEY] = detectStreams(p.ROLL_KEY, p.stream || p.STREAM || p.Stream, p.centerCode, testsByRoll[p.ROLL_KEY]);
  });

  const profilesByRoll = new Map(profiles.map(p => [String(p.ROLL_KEY).trim(), p]));
  const filteredProfiles = [];
  const filteredTests = [];
  const profileKeys = new Set();

  tests.forEach(t => {
    const roll = t.ROLL_KEY;
    if (!profileStreams[roll]) {
      profileStreams[roll] = detectStreams(roll, t.stream, t.centerCode, t);
    }
    
    if (profileStreams[roll].has(targetStream)) {
      filteredTests.push(t);
      if (!profileKeys.has(roll)) {
        filteredProfiles.push(profilesByRoll.get(String(roll).trim()) || {
          ROLL_KEY: roll,
          centerCode: t.centerCode || '',
          stream: Array.from(profileStreams[roll])[0],
          name: t.name || ''
        });
        profileKeys.add(roll);
      }
    }
  });

  profiles.forEach(p => {
    const roll = p.ROLL_KEY;
    if (profileStreams[roll].has(targetStream)) {
      if (!profileKeys.has(roll)) {
        filteredProfiles.push(p);
        profileKeys.add(roll);
      }
    }
  });

  return { profiles: filteredProfiles, tests: filteredTests };
}

/**
 * GET /api/analytics/rankings?testKey=&centerCode=&limit=30&order=desc
 * Rank students by a test column.
 * order=asc returns bottom (lowest scores first).
 */
app.get('/api/analytics/rankings', authenticateToken, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  const { testKey, limit = '30', order = 'desc', stream } = req.query;
  if (!testKey) return res.status(400).json({ message: 'testKey is required' });

  let resolvedCenterCode = req.query.centerCode;
  if (!resolvedCenterCode || resolvedCenterCode === 'undefined' || resolvedCenterCode === 'null') {
    if (req.user.role === 'centre' && req.user.id !== 'centre') {
      resolvedCenterCode = req.user.id;
    } else {
      resolvedCenterCode = '';
    }
  }
  if (resolvedCenterCode === 'ALL' || resolvedCenterCode === 'All centres') {
    resolvedCenterCode = '';
  }

  const details = req.query.studentDetails === '1';
  const source = resolvedCenterCode && !details ? await loadCenterApplicationData(resolvedCenterCode) : await loadApplicationData();
  
  let resolvedTestKey = testKey;
  if (testKey === 'ALL_FMT') {
    const fmtKeys = Array.from(new Set(source.testColumns.filter(k => k.startsWith('FMT')).map(k => k.split('_')[0])));
    resolvedTestKey = fmtKeys.join(',');
  }

  const { profiles: rankProfiles, tests: rankTests } = filterByStream(source.profiles, source.tests, stream);
  let ranked = rankStudentsByTest(rankProfiles, rankTests, resolvedTestKey);
  const absent = absentCount(rankProfiles, rankTests, resolvedTestKey);

  if (details) {
    try {
      const subjects = stream === 'NEET' ? ['Physics','Chemistry','Botany','Zoology'] : ['Physics','Chemistry','Math'];
      const ranks = Object.fromEntries(subjects.map(subject => [subject, new Map(rankStudentsByTest(rankProfiles, rankTests, resolvedTestKey.split(',').map(key => `${key}_${subject}`).join(',')).map(row => [String(row.roll), row.rank]))]));
      const selected = ranked.filter(row => !resolvedCenterCode || row.center === resolvedCenterCode);
      const single = !resolvedTestKey.includes(',');
      let raw = [], maps = [], sheet;
      if (single && isAdvanced(stream, currentTestBranch())) {
        const Model = (await import('./models/AdvancedAttemptSheet.js')).default;
        sheet = await Model.findById(resolvedTestKey).lean();
      } else if (single) {
        [raw, maps] = await Promise.all([
          StudentRawMarks.find({testId: resolvedTestKey, studentId: {$in: selected.map(row => String(row.roll))}}).lean(),
          TopicMap.find({testId: resolvedTestKey}).lean()
        ]);
      }
      const rawByRoll = new Map(raw.map(row => [String(row.studentId), row]));
      const advancedByRoll = new Map((sheet?.records || []).map(row => [JSON.stringify([String(row.roll), row.centre]), row]));
      const output = selected.map(student => {
        const stored = single && !isAdvanced(stream, currentTestBranch())
          ? buildStudentChartData(student.rawScores || {}, source.testColumns, stream).find(row => row.name === resolvedTestKey)
          : null;
        const metric = { ...stored, name: resolvedTestKey, Total_Rank: student.rank };
        for (const subject of subjects) metric[subject+'_Rank'] = ranks[subject].get(String(student.roll)) ?? null;
        if (isAdvanced(stream, currentTestBranch())) {
          const record = advancedByRoll.get(JSON.stringify([String(student.roll), student.center]));
          if (record) Object.assign(metric, aggregateAttemptRecords([record]));
        } else {
          const record = rawByRoll.get(String(student.roll));
          if (record && sameStudentMetricCentre(record.centerId, student.center, stream)) enrichStudentChartFromRawMarks([metric], [record], maps, stream);
        }
        return {...student, detailMetrics: metric};
      });
      return res.json({ranked: output, total: output.length, testKey});
    } catch (error) {
      return res.status(503).json({message: 'Unable to load student metrics. Please retry.'});
    }
  }

  if (order === 'asc') ranked = ranked.filter(s => s.marks !== 'Absent').reverse();

  const n = Math.min(parseInt(limit, 10) || 30, ranked.length);
  const sliced = ranked.slice(0, n);

  // Compute ranks for all FMT tests to display as extra columns
  // Compute ranks for ALL test keys (not just FMT) to display as extra columns
  const fmtKeysList = Array.from(new Set(source.testColumns.filter(k => !k.includes('_'))));
  const fmtRanksMap = {};
  
  for (const fk of fmtKeysList) {
    const fkRanked = rankStudentsByTest(source.profiles, source.tests, fk);
    fkRanked.forEach(st => {
      if (!fmtRanksMap[st.roll]) fmtRanksMap[st.roll] = {};
      if (st.rank && st.rank !== '-') fmtRanksMap[st.roll][fk] = st.rank;
    });
  }

  const finalRanked = sliced.map(st => ({
     ...st,
     fmtRanks: fmtRanksMap[st.roll] || {}
  }));

  res.json({
    ranked: finalRanked,
    total: ranked.length,
    absentCount: absent,
    testKey,
  });
});

/**
 * GET /api/analytics/centre-leaderboard?testKey=
 * Rank all centres by average score for the given test column.
 */
app.get('/api/analytics/centre-leaderboard', authenticateToken, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  const { testKey, stream } = req.query;
  if (!testKey) return res.status(400).json({ message: 'testKey is required' });

  const global = await loadApplicationData();
  
  let resolvedTestKey = testKey;
  if (testKey === 'ALL_FMT') {
    const fmtKeys = Array.from(new Set(global.testColumns.filter(k => k.startsWith('FMT')).map(k => k.split('_')[0])));
    resolvedTestKey = fmtKeys.join(',');
  }

  const { profiles: lbProfiles, tests: lbTests } = filterByStream(global.profiles, global.tests, stream);
  let result = rankCentresByTest(lbProfiles, lbTests, resolvedTestKey, global.testColumns);
  
  const baseTestKeys = resolvedTestKey.split(',').map(k => k.split('_')[0]).join(',');
  const insights = computeTestInsights(lbProfiles, lbTests, baseTestKeys, global.testColumns, { isAllFMT: testKey === 'ALL_FMT', stream, branch: currentTestBranch() });

  try {
    const weakData = await CenterWeakTopics.find({ testId: testKey }).lean();
    
    result = result.map(centre => {
      const centerAccData = weakData.find(d => d.centerId === centre.code);
      let accuracyWeakSubject = 'None';
      
      if (centerAccData && centerAccData.subjectWise) {
        // Find the subject with the most weak topics (new 70/30 schema)
        let maxWeak = 0;
        let weakestSub = null;
        let isModerate = false;
        
        ['PHYSICS', 'CHEMISTRY', 'MATHEMATICS'].forEach(sub => {
          const sw = centerAccData.subjectWise[sub];
          if (!sw) return;
          if ((sw.weak?.length || 0) > maxWeak) {
            maxWeak = sw.weak.length;
            weakestSub = sub;
            isModerate = false;
          } else if ((sw.moderate?.length || 0) > maxWeak) {
            maxWeak = sw.moderate.length;
            weakestSub = sub;
            isModerate = true;
          }
        });
        
        if (weakestSub) {
          const displayName = weakestSub.charAt(0) + weakestSub.slice(1).toLowerCase();
          accuracyWeakSubject = isModerate ? `${displayName} (Moderate)` : displayName;
        }
      }
      
      const insightRow = insights.centreRows.find(r => r.code === centre.code);
      const qualRate = insightRow ? insightRow.qualRate : 0;
      const qualifiedCount = insightRow ? insightRow.qualified : 0;
      
      const notQualBySub = {};
      if (insights.subjects) {
         insights.subjects.forEach(subj => {
            if (insights.notQualifiedBySubject[subj] && insights.notQualifiedBySubject[subj][centre.code]) {
               notQualBySub[subj] = insights.notQualifiedBySubject[subj][centre.code];
            }
         });
      }
      
      return { ...centre, accuracyWeakSubject, qualRate, qualifiedCount, notQualBySub };
    });
  } catch (error) {
    console.error('Error fetching accuracy weak topics for leaderboard:', error);
  }

  res.json(result);
});

/**
 * GET /api/analytics/subject-averages?centerCode=&testKey=
 * Per-subject averages (weakest first). Scoped to a centre if centerCode provided.
 * If testKey is set, only that test’s subject columns are included (not all tests).
 */
app.get('/api/analytics/subject-averages', authenticateToken, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  const { centerCode, testKey } = req.query;
  const source = centerCode ? await loadCenterApplicationData(centerCode) : await loadApplicationData();
  const result = testKey
    ? subjectAveragesForTest(source.tests, source.testColumns, testKey)
    : subjectAverages(source.tests, source.testColumns);
  res.json(result);
});

/**
 * GET /api/analytics/test-insights?testKey=&rollKey=
 * CAT-style analysis (marks-based). Uses global data. Optional rollKey for student card.
 */
app.get('/api/analytics/test-insights', authenticateToken, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  const { testKey, rollKey, stream, centerCode } = req.query;
  if (!testKey) return res.status(400).json({ message: 'testKey is required' });

  let resolvedCenterCode = centerCode;
  if (!resolvedCenterCode || resolvedCenterCode === 'undefined' || resolvedCenterCode === 'null') {
    if (req.user.role === 'centre' && req.user.id !== 'centre') {
      resolvedCenterCode = req.user.id;
    } else {
      resolvedCenterCode = '';
    }
  }
  if (resolvedCenterCode === 'ALL' || resolvedCenterCode === 'All centres') {
    resolvedCenterCode = '';
  }

  const global = resolvedCenterCode ? await loadCenterApplicationData(resolvedCenterCode) : await loadApplicationData();
  
  let effectiveStream = stream;
  if (!stream || stream === 'ALL') {
    if (rollKey) {
      const studentProfile = global.profiles.find(p => p.ROLL_KEY === rollKey || p.ROLL_NO === rollKey);
      if (studentProfile) {
        effectiveStream = studentProfile.stream || studentProfile.STREAM || studentProfile.Stream || effectiveStream;
      }
    }
  }

  let resolvedTestKey = testKey;
  if (testKey === 'ALL_FMT') {
    const fmtKeys = Array.from(new Set(global.testColumns.filter(k => k.startsWith('FMT')).map(k => k.split('_')[0])));
    resolvedTestKey = fmtKeys.join(',');
  }
  const { profiles: insProfiles, tests: insTests } = filterByStream(global.profiles, global.tests, effectiveStream);
  const result = computeTestInsights(insProfiles, insTests, resolvedTestKey, global.testColumns, {
    rollKey: rollKey || undefined,
    isAllFMT: testKey === 'ALL_FMT',
    branch: currentTestBranch(),
    stream: effectiveStream || 'ALL'
  });
  res.json(result);
});

/**
 * GET /api/analytics/student-profile?rollKey=
 * Returns the full profile document for a student from global data.
 * Used by the Centre Dashboard as a fallback when the center slice doesn't include the profile.
 */
app.get('/api/analytics/student-profile', authenticateToken, async (req, res) => {
  const { rollKey } = req.query;
  if (!rollKey) return res.status(400).json({ message: 'rollKey is required' });
  const globalData = await loadApplicationData();
  const profile = globalData.profiles.find(
    (p) => String(p.ROLL_KEY).trim() === String(rollKey).trim() || String(p['ROLL NO.'] || '').trim() === String(rollKey).trim()
  );
  if (!profile) return res.status(404).json({ message: 'Profile not found' });
  res.json(profile);
});

/**
 * GET /api/analytics/student-chart?rollKey=&centerCode=
 * Chart-ready performance data for a single student.
 */
app.get('/api/analytics/student-chart', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');

  const { rollKey, centerCode } = req.query;
  if (!rollKey) return res.status(400).json({ message: 'rollKey is required' });

  // Always load global data so that:
  //   1. Ranks are computed against ALL students (not just this centre's)
  //   2. We can fall back to global data if the centre slice is missing this student
  const globalData = await loadApplicationData();
  let source;
  if (centerCode) {
    source = await loadCenterApplicationData(centerCode);
  } else {
    source = globalData;
  }
  
  // Try to find testDoc and profileDoc in center data first, then fall back to global data
  let testDoc = source.tests.find((t) => String(t.ROLL_KEY).trim() === String(rollKey).trim()) || null;
  if (!testDoc) {
    testDoc = globalData.tests.find((t) => String(t.ROLL_KEY).trim() === String(rollKey).trim()) || {};
  }
  let profileDoc = source.profiles.find((p) => String(p.ROLL_KEY).trim() === String(rollKey).trim() || String(p['ROLL NO.'] || '').trim() === String(rollKey).trim()) || null;
  if (!profileDoc) {
    profileDoc = globalData.profiles.find((p) => String(p.ROLL_KEY).trim() === String(rollKey).trim() || String(p['ROLL NO.'] || '').trim() === String(rollKey).trim()) || {};
  }

  // Filter testColumns to only include tests relevant to the student's stream.
  // NEET-specific prefixes: MMT, NCT, NMT, NEET  /  JEE-specific prefixes: MT, CMT, FMT, PT, JCT
  const rawStream = profileDoc.stream || profileDoc.STREAM || profileDoc.Stream || req.query.stream || testDoc.stream || 'JEE';
  const studentStream = String(rawStream).trim().toUpperCase();
  const NEET_PREFIXES = /^(MMT|NCT|NMT|NRT|NAT|NEET)/i;
  const filteredTestColumns = source.testColumns.filter((col) => {
    const { testName } = parseTestColumn(col);
    const isNeetTest = NEET_PREFIXES.test(testName);
    if (studentStream === 'NEET') return isNeetTest;
    return !isNeetTest; // JEE student: exclude NEET tests
  });

  const chartData = buildStudentChartData(testDoc, filteredTestColumns, studentStream);
  const weakSubj = computeStudentWeakSubject(testDoc, filteredTestColumns);

  try {
    const rawMarks = await filterTestDocuments(await StudentRawMarks.find({ studentId: rollKey }).lean());
    if (rawMarks && rawMarks.length > 0) {
      const topicMaps = await TopicMap.find({ testId: { $in: rawMarks.map(m => m.testId) } }).lean();
      
      enrichStudentChartFromRawMarks(chartData, rawMarks, topicMaps, studentStream);
    }

    // Enrich chart data with rankings (raw marks accuracy already computed above from StudentRawMarks)
    let enrichedChartData = [...chartData];
    enrichedChartData.sort((a, b) => compareTestsAsc(a.name, b.name));

    const finalChartData = enrichedChartData.map((row) => {
      // Calculate GLOBAL rankings for this test (against ALL students, not just this centre)
      (studentStream === 'NEET' ? ['Total', 'Physics', 'Chemistry', 'Botany', 'Zoology'] : ['Total', 'Physics', 'Chemistry', 'Math']).forEach((sub) => {
        const testKey = sub === 'Total' ? row.name : `${row.name}_${sub}`;
        const rankedList = rankStudentsByTest(globalData.profiles, globalData.tests, testKey);
        const studentRankObj = rankedList.find(s => String(s.roll).trim() === String(rollKey).trim());
        if (studentRankObj && studentRankObj.rank !== '-') {
          row[`${sub}_Rank`] = studentRankObj.rank;
        }
      });
      return row;
    });

    await applyAdvancedChartMetrics(finalChartData, { stream: studentStream, branch: currentTestBranch(), profiles: globalData.profiles, roll: rollKey, centre: profileDoc.centerCode || centerCode });
    res.json({ chartData: finalChartData.map(row => ({ ...row, testSequence: getNeetTestOrder(row.name) })), weakSubject: weakSubj });
  } catch (e) {
    console.error('Error fetching student chart details', e);
    if (isAdvanced(studentStream, currentTestBranch())) return res.status(503).json({ message: 'Unable to load JEE Advanced attempt-sheet data.', chartData: [] });
    // fallback with error info for debugging
    chartData.push({ name: 'ERROR: ' + e.message, Physics: 0, Chemistry: 0, Math: 0, Total: 0 });
    res.json({ chartData: chartData.map(row => ({ ...row, testSequence: getNeetTestOrder(row.name) })), weakSubject: weakSubj });
  }
});

/**
 * GET /api/analytics/centre-chart?centerCode=
 * Aggregates all students in a centre to provide chart-ready performance averages.
 */

/** Question-level attempt and accuracy metrics for the qualification summary. */
app.get('/api/analytics/qualification-summary', authenticateToken, async (req, res) => {
  if (!['centre', 'admin', 'bog'].includes(req.user.role)) return res.status(403).json({message:'Forbidden'});
  const {testKey, stream = 'JEE'} = req.query;
  if (!testKey) return res.status(400).json({message:'testKey is required'});
  try {
    const data = await loadApplicationData();
    const scoped = filterByStream(data.profiles, data.tests, stream);
    const keys = testKey === 'ALL_FMT' ? [...new Set(data.testColumns.filter(k => k.startsWith('FMT')).map(k => k.split('_')[0]))].join(',') : String(testKey);
    const insights = computeTestInsights(scoped.profiles, scoped.tests, keys, data.testColumns, {stream, branch: currentTestBranch()});
    const board = rankCentresByTest(scoped.profiles, scoped.tests, keys, data.testColumns).map(row => ({...row, qualifiedCount: insights.centreRows.find(c => c.code === row.code)?.qualified || 0}));
    const summary = buildQualificationSummary({...data, ...scoped}, board, keys, stream);
    if (isAdvanced(stream, currentTestBranch())) for (const row of [...summary.rows, summary.overall]) for (const key of Object.keys(row)) if (/_(Attempted|Accuracy)$/.test(key)) row[key] = null;
    res.setHeader('Cache-Control', 'no-store');
    res.json(summary);
  } catch { res.status(503).json({message:'Unable to load qualification summary.'}); }
});

app.get('/api/analytics/qualification-metrics', authenticateToken, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const { testKey, stream = 'JEE' } = req.query;
    if (!testKey) return res.status(400).json({ message: 'testKey is required' });
    const global = await loadApplicationData();
    const scoped = filterByStream(global.profiles, global.tests, stream);
    const keys = testKey === 'ALL_FMT'
      ? [...new Set(global.testColumns.filter(k => k.startsWith('FMT')).map(k => k.split('_')[0]))]
      : String(testKey).split(',').map(k => k.trim()).filter(Boolean);
    if (isAdvanced(stream, currentTestBranch())) return res.json({ testKey, ...await loadAdvancedMetrics(keys, scoped.profiles) });
    const allowed = new Map(scoped.profiles.map(p => [String(p.ROLL_KEY).trim(), p.centerCode]));
    const [raw, maps] = await Promise.all([
      StudentRawMarks.find({ testId: { $in: keys } }).lean(),
      TopicMap.find({ testId: { $in: keys } }).lean(),
    ]);
    const docs = await filterTestDocuments(raw);
    const aliases = { PHYSICS: 'Physics', PHY: 'Physics', CHEMISTRY: 'Chemistry', CHEM: 'Chemistry', MATHEMATICS: 'Math', MATH: 'Math', MATHS: 'Math', BOTANY: 'Botany', ZOOLOGY: 'Zoology', BIOLOGY: 'Biology' };
    const questions = new Map(maps.map(map => {
      const lookup = new Map();
      for (const topic of map.topics || []) {
        const subject = aliases[String(topic.subject).trim().toUpperCase()];
        if (!subject || (stream === 'NEET' ? subject === 'Math' : ['Botany', 'Zoology', 'Biology'].includes(subject))) continue;
        for (const q of topic.questions || []) lookup.set(String(q), subject);
      }
      return [map.testId, lookup];
    }));
    const byCentre = {};
    const overall = {};
    const add = (target, subject, metric) => {
      const item = target[subject] ||= { attempted: 0, correct: 0, records: 0 };
      item.attempted += metric.attempted; item.correct += metric.correct; item.records++;
    };
    const seen = new Set();
    for (const doc of docs) {
      const roll = String(doc.studentId).trim(), centre = allowed.get(roll);
      const lookup = questions.get(doc.testId);
      const identity = roll + ':' + doc.testId;
      if (!centre || !lookup?.size || seen.has(identity)) continue;
      seen.add(identity);
      const marks = doc.marks instanceof Map ? Object.fromEntries(doc.marks) : doc.marks || {};
      const metrics = {};
      for (const [question, subject] of lookup) {
        const rawMark = marks[question];
        if (rawMark === null || rawMark === undefined || String(rawMark).trim() === '' || !Number.isFinite(Number(rawMark))) continue;
        const metric = metrics[subject] ||= { attempted: 0, correct: 0 };
        const value = Number(rawMark);
        if (value !== 0) metric.attempted++;
        if (value > 0) metric.correct++;
      }
      if (!Object.keys(metrics).length) continue;
      metrics.Total = Object.values(metrics).reduce((sum, m) => ({ attempted: sum.attempted + m.attempted, correct: sum.correct + m.correct }), { attempted: 0, correct: 0 });
      const centreMetrics = byCentre[centre] ||= {};
      for (const [subject, metric] of Object.entries(metrics)) { add(centreMetrics, subject, metric); add(overall, subject, metric); }
    }
    const finish = group => Object.fromEntries(Object.entries(group).flatMap(([subject, m]) => [
      [subject + '_Attempted', m.attempted / m.records],
      [subject + '_Accuracy', m.attempted ? m.correct / m.attempted * 100 : 0],
    ]));
    res.json({ testKey, centres: Object.fromEntries(Object.entries(byCentre).map(([centre, metrics]) => [centre, finish(metrics)])), overall: finish(overall) });
  } catch (error) {
    console.error('Qualification metrics failed:', error.message);
    res.status(500).json({ message: 'Unable to load attempt and accuracy data.' });
  }
});

app.get('/api/analytics/centre-chart', authenticateToken, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');

  const { centerCode, stream = 'JEE' } = req.query;
  if (!centerCode) return res.status(400).json({ message: 'centerCode is required' });

  try {
    const global = await loadApplicationData();
    const source = sliceCenterFromGlobal(global, centerCode);
    const centerTests = source.tests;

    const chartData = buildCentreChartData(centerTests, source.testColumns, stream);

    chartData.sort((a, b) => compareTestsAsc(a.name, b.name));

    const { profiles: streamProfiles, tests: streamTests } = filterByStream(global.profiles, global.tests, stream);
    const finalChartData = chartData.map((row) => {
      const testName = row.name;
      const insights = computeTestInsights(streamProfiles, streamTests, testName, global.testColumns, { stream, branch: currentTestBranch() });
      const centreRow = insights.centreRows.find(r => r.code === centerCode);
      row.qualRate = centreRow && centreRow.appeared > 0 ? centreRow.qualRate : null;
      row.qualificationCounts = centreRow?.appeared > 0 ? { qualified: centreRow.qualified, appeared: centreRow.appeared } : null;
      if (centreRow) {
        row['Total_Rank'] = insights.centreRows.findIndex(r => r.code === centerCode) + 1;
        const subjectsForStream = String(stream).toUpperCase() === 'NEET'
          ? ['Physics', 'Chemistry', 'Botany', 'Zoology']
          : ['Physics', 'Chemistry', 'Math'];
        subjectsForStream.forEach(sub => {
          const validCentres = insights.centreRows.filter(r => r.subjectAvgs[sub] !== null && r.subjectAvgs[sub] !== undefined);
          if (validCentres.some(r => r.code === centerCode)) {
            validCentres.sort((a, b) => b.subjectAvgs[sub] - a.subjectAvgs[sub]);
            row[`${sub}_Rank`] = validCentres.findIndex(r => r.code === centerCode) + 1;
          }
        });
      }
      return row;
    });

    // ── Merge MongoDB Data from StudentRawMarks ──
    try {
      await initMongo();
      let mongoCenterId = centerCode;
      if (mongoCenterId === 'KNP') mongoCenterId = 'GAIL';
      if (mongoCenterId === 'JDH') mongoCenterId = 'OIL_INDIA';

      let rawDocs = await StudentRawMarks.find({ centerId: mongoCenterId }).lean();
      
      // If exact match fails, try case-insensitive and base code regex match (e.g. CMT01 -> CMT)
      if (rawDocs.length === 0) {
        rawDocs = await StudentRawMarks.find({ centerId: new RegExp(`^${mongoCenterId}$`, 'i') }).lean();
      }
      if (rawDocs.length === 0) {
        const baseCode = mongoCenterId.replace(/[0-9]+$/, '');
        if (baseCode && baseCode !== mongoCenterId) {
          rawDocs = await StudentRawMarks.find({ centerId: new RegExp(`^${baseCode}`, 'i') }).lean();
        }
      }

      rawDocs = (await filterTestDocuments(rawDocs)).filter(doc => matchesTestStream(doc.testId, stream));
      if (rawDocs.length > 0) {
        const testIds = Array.from(new Set(rawDocs.map(d => d.testId)));
        const topicMaps = await TopicMap.find({ testId: { $in: testIds } }).lean();

        // Build question→subject lookup per testId
        const qSubjectPerTest = {};
        for (const tm of topicMaps) {
          const qs = {};
          for (const entry of (tm.topics || [])) {
            const rawSub = (entry.subject || '').toUpperCase();
            const displaySub = rawSub === 'PHYSICS' ? 'Physics'
              : rawSub === 'CHEMISTRY' ? 'Chemistry'
              : rawSub === 'MATHEMATICS' ? 'Math'
              : rawSub === 'BOTANY' ? 'Botany'
              : (rawSub === 'ZOOLOGY' || rawSub === 'BIOLOGY') ? 'Zoology' : null;
            for (const q of (entry.questions || [])) {
              qs[q] = displaySub;
            }
          }
          qSubjectPerTest[tm.testId] = qs;
        }

        // Aggregate per testId
        const testAggMap = {};
        for (const doc of rawDocs) {
          const tid = doc.testId;
          if (!testAggMap[tid]) {
            testAggMap[tid] = { 
              sumTotal: 0, count: 0, 
              subjectSums: {}, subjectCounts: {},
              totalAttemptedSum: 0, totalCorrectSum: 0,
              subjectAttemptedSum: {}, subjectCorrectSum: {},
              studentTotals: []
            };
          }
          const agg = testAggMap[tid];
          const marks = doc.marks instanceof Map ? Object.fromEntries(doc.marks) : (doc.marks || {});
          const qSubs = qSubjectPerTest[tid] || {};

          let total = 0;
          let studentTotalAttempted = 0;
          let studentTotalCorrect = 0;

          for (const [q, m] of Object.entries(marks)) {
            const v = parseFloat(m);
            if (isNaN(v)) continue;
            total += v;
            
            const sub = qSubs[q];
            if (sub) {
              agg.subjectSums[sub] = (agg.subjectSums[sub] || 0) + v;
              agg.subjectCounts[sub] = (agg.subjectCounts[sub] || 0) + 1;
              
              if (m !== undefined && m !== null && m !== "" && m !== 0 && m !== "0") {
                agg.subjectAttemptedSum[sub] = (agg.subjectAttemptedSum[sub] || 0) + 1;
                studentTotalAttempted++;
                if (v > 0) {
                  agg.subjectCorrectSum[sub] = (agg.subjectCorrectSum[sub] || 0) + 1;
                  studentTotalCorrect++;
                }
              }
            }
          }
          agg.sumTotal += total;
          agg.studentTotals.push(total);
          agg.totalAttemptedSum += studentTotalAttempted;
          agg.totalCorrectSum += studentTotalCorrect;
          agg.count += 1;
        }

        const rawChartData = Object.entries(testAggMap).map(([tid, agg]) => {
          const row = { name: tid };
          row['Total'] = agg.count > 0 ? (agg.sumTotal / agg.count) : null;
          
          if (agg.count > 0) {
            const avgTotalAttempted = (agg.totalAttemptedSum / agg.count);
            row['Total_Attempted'] = avgTotalAttempted;
            row['Total_Accuracy'] = agg.totalAttemptedSum > 0 ? ((agg.totalCorrectSum / agg.totalAttemptedSum) * 100) : 0;
            const streamKey = String(stream).toUpperCase() === 'NEET' ? 'NEET' : 'JEE';
            const defaultMin = streamKey === 'NEET' ? 550 : 100;
            const qCount = agg.studentTotals.filter(t => t >= defaultMin).length;
            row.qualRate = ((qCount / agg.count) * 100);
            row.qualificationCounts = { qualified: qCount, appeared: agg.count };
          } else {
            row['Total_Attempted'] = null;
            row['Total_Accuracy'] = null;
            row.qualRate = null;
          }

          const subjectsForStream = String(stream).toUpperCase() === 'NEET'
            ? ['Physics', 'Chemistry', 'Botany', 'Zoology']
            : ['Physics', 'Chemistry', 'Math'];

          subjectsForStream.forEach(sub => {
            row[sub] = agg.count > 0 ? ((agg.subjectSums[sub] || 0) / agg.count) : null;
            if (agg.count > 0) {
              const avgAttempted = ((agg.subjectAttemptedSum[sub] || 0) / agg.count);
              row[`${sub}_Attempted`] = avgAttempted;
              const subAttSum = agg.subjectAttemptedSum[sub] || 0;
              const subCorSum = agg.subjectCorrectSum[sub] || 0;
              row[`${sub}_Accuracy`] = subAttSum > 0 ? ((subCorSum / subAttSum) * 100) : 0;
            } else {
              row[`${sub}_Attempted`] = null;
              row[`${sub}_Accuracy`] = null;
            }
          });
          return row;
        });

        // Merge rawChartData into finalChartData
        for (const rawRow of rawChartData) {
          const existing = finalChartData.find(r => r.name === rawRow.name);
          if (existing) {
            // Keep marks from the same score dataset used for rankings. Raw sheets
            // enrich attempt/accuracy metrics and fill genuinely missing marks.
            for (const [key, value] of Object.entries(rawRow)) {
              if (key === 'name') continue;
              if (key.endsWith('_Attempted') || key.endsWith('_Accuracy') || existing[key] == null) existing[key] = value;
            }
            if (existing.qualRate == null && rawRow.qualRate != null) {
              existing.qualRate = rawRow.qualRate;
            }
          } else {
            finalChartData.push(rawRow);
          }
        }
        
        // Re-sort after merge
        finalChartData.sort((a, b) => compareTestsAsc(a.name, b.name));

        // ── 2nd pass: fill in ranks for rows that came only from MongoDB (no spreadsheet data) ──
        // These rows were pushed into finalChartData AFTER the rank loop, so they have no _Rank fields.
        const subjectsForRank = String(stream).toUpperCase() === 'NEET'
          ? ['Physics', 'Chemistry', 'Botany', 'Zoology']
          : ['Physics', 'Chemistry', 'Math'];

        for (const row of finalChartData) {
          if (row['Total_Rank'] !== undefined && row['Total_Rank'] !== null) continue; // already ranked
          const testName = row.name;
          const rankInsights = computeTestInsights(streamProfiles, streamTests, testName, global.testColumns, { stream, branch: currentTestBranch() });
          
          // Combine centres from rankInsights with this centre's row if not present
          const allCentres = (rankInsights.centreRows || []).map(r => ({
            code: r.code,
            totalAvg: r.totalAvg,
            subjectAvgs: { ...(r.subjectAvgs || {}) }
          }));

          const existingCentre = allCentres.find(r => r.code === centerCode);
          if (!existingCentre) {
            const thisCentreRow = {
              code: centerCode,
              totalAvg: row['Total'] != null ? Number(row['Total']) : 0,
              subjectAvgs: {}
            };
            subjectsForRank.forEach(sub => {
              thisCentreRow.subjectAvgs[sub] = row[sub] != null ? Number(row[sub]) : null;
            });
            allCentres.push(thisCentreRow);
          }

          if (allCentres.length > 0) {
            allCentres.sort((a, b) => (b.totalAvg || 0) - (a.totalAvg || 0));
            const totalRankIdx = allCentres.findIndex(r => r.code === centerCode);
            if (totalRankIdx !== -1) {
              row['Total_Rank'] = totalRankIdx + 1;
            }

            subjectsForRank.forEach(sub => {
              if (row[sub] != null) {
                const validCentres = allCentres.filter(r => r.subjectAvgs && r.subjectAvgs[sub] !== null && r.subjectAvgs[sub] !== undefined);
                if (validCentres.some(r => r.code === centerCode)) {
                  validCentres.sort((a, b) => b.subjectAvgs[sub] - a.subjectAvgs[sub]);
                  row[`${sub}_Rank`] = validCentres.findIndex(r => r.code === centerCode) + 1;
                }
              }
            });
          }

          if (row.qualRate == null && testAggMap[testName]) {
            const agg = testAggMap[testName];
            const streamKey = String(stream).toUpperCase() === 'NEET' ? 'NEET' : 'JEE';
            const overallMin = rankInsights.cutoffs?.[streamKey]?.overallMin ?? (streamKey === 'NEET' ? 550 : 100);
            if (agg.studentTotals && agg.studentTotals.length > 0) {
              const qCount = agg.studentTotals.filter(t => t >= overallMin).length;
              row.qualRate = ((qCount / agg.studentTotals.length) * 100);
              row.qualificationCounts = { qualified: qCount, appeared: agg.studentTotals.length };
            }
          }
        }
      }
    } catch (dbErr) {
      console.error('[Analytics] Error merging MongoDB data:', dbErr);
    }

    if (isAdvanced(stream, currentTestBranch())) {
      for (const row of finalChartData) {
        const result = computeTestInsights(streamProfiles, streamTests, row.name, global.testColumns, { stream, branch: 'ADVANCED' });
        const centre = result.centreRows.find(c => c.code === centerCode);
        row.qualRate = centre?.appeared > 0 ? centre.qualRate : null;
        row.qualificationCounts = centre?.appeared > 0 ? { qualified: centre.qualified, appeared: centre.appeared } : null;
      }
    }
    await applyAdvancedChartMetrics(finalChartData, { stream, branch: currentTestBranch(), profiles: streamProfiles, centre: centerCode });
    res.json({ chartData: finalChartData.map(row => ({ ...row, testSequence: getNeetTestOrder(row.name) })) });
  } catch (e) {
    console.error('Error fetching centre chart details', e);
    res.status(500).json({ chartData: [], message: e.message });
  }
});

// TEMPORARY DEBUG ROUTE
app.get('/api/debug-chart/:rollKey', async (req, res) => {
  try {
    const rollKey = req.params.rollKey;
    const global = await loadApplicationData();
    const testDoc = global.tests.find((t) => t.ROLL_KEY === rollKey) || {};
    const chartData = buildStudentChartData(testDoc, global.testColumns);
    
    const weakTopics = await StudentWeakTopics.find({ studentId: rollKey }).lean();
    const weakMap = {};
    for (const wt of weakTopics) {
      const normKey = (wt.testId || '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
      weakMap[normKey] = wt;
    }

    const enrichedChartData = [...chartData];
    const finalChartData = enrichedChartData.map((row) => {
      const normRowName = (row.name || '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
      
      // Calculate global rankings for this test
      ['Total', 'Physics', 'Chemistry', 'Mathematics'].forEach((sub) => {
        const outSub = sub === 'Mathematics' ? 'Math' : sub;
        const testKey = `${row.name}-${sub}`;
        const rankedList = rankStudentsByTest(global.profiles, global.tests, testKey);
        const studentRankObj = rankedList.find(s => String(s.roll).trim() === String(rollKey).trim());
        if (studentRankObj && studentRankObj.rank !== '-') {
          row[`${outSub}_Rank`] = studentRankObj.rank;
        }
      });

      return row;
    });

    const StudentOverallWeakTopics = (await import('./models/StudentOverallWeakTopics.js')).default;
    const overallWeak = await StudentOverallWeakTopics.findOne({ studentId: rollKey }).lean();

    
    const rawFMT02 = await StudentRawMarks.findOne({ testId: 'FMT02', studentId: rollKey }).lean();
    const topicMapFMT02 = await TopicMap.findOne({ testId: 'FMT02' }).lean();
    const weakFMT02 = await StudentWeakTopics.findOne({ testId: 'FMT02', studentId: rollKey }).lean();
    
    // Simulate the fallback logic
    let marksEntries = [];
    if (rawFMT02 && rawFMT02.marks) {
      if (rawFMT02.marks instanceof Map) marksEntries = Array.from(rawFMT02.marks.entries());
      else if (typeof rawFMT02.marks === 'object' && rawFMT02.marks !== null) marksEntries = Object.entries(rawFMT02.marks);
    }
    
    let qToSub = {};
    if (topicMapFMT02) {
      (topicMapFMT02.topics || []).forEach(t => {
        (t.questions || []).forEach(q => {
          qToSub[q] = t.subject;
        });
      });
    }

    res.json({ 
      hasRaw: !!rawFMT02,
      rawMarksKeys: rawFMT02 ? Object.keys(rawFMT02.marks || {}).slice(0, 5) : [],
      marksEntriesCount: marksEntries.length,
      hasTopicMap: !!topicMapFMT02,
      topicMapTopicsCount: topicMapFMT02 ? (topicMapFMT02.topics || []).length : 0,
      qToSubKeysCount: Object.keys(qToSub).length,
      weakTopics: weakFMT02
    });

  } catch (e) {
    res.json({ error: e.message });
  }
});

/**
 * GET /api/analytics/test-columns
 * Return all known test columns and their parsed metadata.
 * Scoped to a centre if centerCode provided.
 */
app.get('/api/debug-state/:rollKey', async (req, res) => {
  try {
    const rollKey = req.params.rollKey;
    const rawMarks = await filterTestDocuments(await StudentRawMarks.find({ studentId: rollKey }).lean());
    const weakTopics = await StudentWeakTopics.find({ studentId: rollKey }).lean();
    const allRaw = await StudentRawMarks.find({ testId: 'FMT02' }).select('studentId').lean();
    
    
    const rawFMT02 = await StudentRawMarks.findOne({ testId: 'FMT02', studentId: rollKey }).lean();
    const topicMapFMT02 = await TopicMap.findOne({ testId: 'FMT02' }).lean();
    const weakFMT02 = await StudentWeakTopics.findOne({ testId: 'FMT02', studentId: rollKey }).lean();
    
    // Simulate the fallback logic
    let marksEntries = [];
    if (rawFMT02 && rawFMT02.marks) {
      if (rawFMT02.marks instanceof Map) marksEntries = Array.from(rawFMT02.marks.entries());
      else if (typeof rawFMT02.marks === 'object' && rawFMT02.marks !== null) marksEntries = Object.entries(rawFMT02.marks);
    }
    
    let qToSub = {};
    if (topicMapFMT02) {
      (topicMapFMT02.topics || []).forEach(t => {
        (t.questions || []).forEach(q => {
          qToSub[q] = t.subject;
        });
      });
    }

    res.json({ 
      hasRaw: !!rawFMT02,
      rawMarksKeys: rawFMT02 ? Object.keys(rawFMT02.marks || {}).slice(0, 5) : [],
      marksEntriesCount: marksEntries.length,
      hasTopicMap: !!topicMapFMT02,
      topicMapTopicsCount: topicMapFMT02 ? (topicMapFMT02.topics || []).length : 0,
      qToSubKeysCount: Object.keys(qToSub).length,
      weakTopics: weakFMT02
    });

  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/analytics/test-columns', authenticateToken, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  const { centerCode } = req.query;
  const source = centerCode ? await loadCenterApplicationData(centerCode) : await loadApplicationData();
  const columns = source.testColumns;

  // Derive unique test names (total columns = no underscore / recognised total)
  const testNames = [...new Set(
    columns
      .filter((c) => !c.includes('_') && !c.match(/^(PHY|CHE|MAT|BIO|BOT|ZOO)\s/i))
      .map((c) => c)
  )];

  res.json({ columns, testNames });
});

// ── Student CRUD (Admin only) ──────────────────────────────────────────────────

/**
 * POST /api/students/bulk-upsert
 * High-performance bulk import: accepts an array of student objects and uses
 * MongoDB bulkWrite to insert/update ALL of them in a single database round-trip.
 * Body: { students: [ { ROLL_KEY, centerCode, ... }, ... ] }
 */
app.post('/api/students/bulk-upsert', authenticateToken, requireAdmin, async (req, res) => {
  const { students } = req.body;
  if (!Array.isArray(students) || students.length === 0) {
    return res.status(400).json({ message: 'students array is required' });
  }

  try {
    if (!isDbEnabled()) {
      return res.status(500).json({ message: 'Database not enabled' });
    }

    await initMongo();

    const ops = students.map((student) => {
      const roll = normalizeRollKey(student.ROLL_KEY);
      const center = normalizeCenterCode(student.centerCode);
      if (!roll || !center) return null;

      // MongoDB does not allow dots in field names.
      const sanitizedStudent = {};
      for (const [k, v] of Object.entries(student)) {
        const safeKey = k.replace(/\./g, '___dot___');
        sanitizedStudent[safeKey] = v;
      }

      const doc = { ...sanitizedStudent, ROLL_KEY: roll, centerCode: center };
      if (!doc.stream) doc.stream = 'JEE';

      return {
        updateOne: {
          filter: { ROLL_KEY: roll, centerCode: center },
          update: { $set: doc },
          upsert: true,
        },
      };
    }).filter(Boolean);

    if (ops.length === 0) {
      return res.status(400).json({ message: 'No valid students in array' });
    }

    const Profile = (await import('./models/Profile.js')).default;
    const result = await Profile.bulkWrite(ops, { ordered: false });

    invalidateDataCache();

    const inserted = result.upsertedCount || 0;
    const modified = result.modifiedCount || 0;
    console.log(`[BULK] Bulk upsert: ${inserted} inserted, ${modified} updated out of ${ops.length} students`);

    return res.json({ success: true, inserted, updated: modified, total: ops.length });

  } catch (e) {
    console.error('[BULK] Bulk upsert failed:', e);
    return res.status(500).json({ message: e.message || 'Bulk upsert failed' });
  }
});

app.post('/api/students', authenticateToken, requireAdmin, async (req, res) => {
  const student = req.body;
  if (!student.ROLL_KEY) return res.status(400).json({ message: 'ROLL_KEY is required' });
  if (!student.centerCode) return res.status(400).json({ message: 'centerCode is required' });

  // Default stream to JEE
  if (!student.stream) student.stream = 'JEE';

  const globalData = await loadApplicationData();
  const exists = globalData.profiles.find(
    (p) => p.centerCode === student.centerCode && p.ROLL_KEY === student.ROLL_KEY
  );
  if (exists) {
    return res.status(409).json({ message: 'Student with this roll already exists at this centre' });
  }

  try {
    if (isDbEnabled()) {
      await upsertProfileDoc(student);
    } else {
      globalData.profiles.push(student);
    }
    const fresh = await loadApplicationData();
    const saved = fresh.profiles.find(
      (p) => p.centerCode === student.centerCode && p.ROLL_KEY === student.ROLL_KEY
    );
    console.log(`[CRUD] Added student: ${student.ROLL_KEY}`);
    return res.status(201).json({ success: true, student: saved });
  } catch (e) {
    console.error('[CRUD] Add student failed:', e);
    return res.status(500).json({ message: e.message || 'Save failed' });
  }
});

app.put('/api/students/:rollKey', authenticateToken, requireAdmin, async (req, res) => {
  const { rollKey } = req.params;
  const centerCode = req.query.centerCode;
  const globalData = await loadApplicationData();
  const idx = findProfileIndex(globalData, rollKey, centerCode);

  if (idx === -2) return res.status(400).json({ message: 'Multiple students share this roll; pass centerCode query' });
  if (idx === -1) return res.status(404).json({ message: 'Student not found' });

  const merged = { ...globalData.profiles[idx], ...req.body, ROLL_KEY: rollKey };

  try {
    if (isDbEnabled()) {
      await upsertProfileDoc(merged);
    } else {
      globalData.profiles[idx] = merged;
    }
    const fresh = await loadApplicationData();
    const updated = fresh.profiles.find(
      (p) => p.ROLL_KEY === rollKey && p.centerCode === merged.centerCode
    );
    console.log(`[CRUD] Updated student: ${rollKey}`);
    return res.json({ success: true, student: updated });
  } catch (e) {
    console.error('[CRUD] Update student failed:', e);
    return res.status(500).json({ message: e.message || 'Update failed' });
  }
});

/**
 * POST /api/students/bulk-delete
 * Fast deletion of multiple students using MongoDB $in operator.
 * Body: { rollKeys: ["roll1", "roll2", ...] }
 */
app.post('/api/students/bulk-delete', authenticateToken, requireAdmin, async (req, res) => {
  const { rollKeys } = req.body;
  if (!Array.isArray(rollKeys) || rollKeys.length === 0) {
    return res.status(400).json({ message: 'rollKeys array is required' });
  }

  try {
    if (!isDbEnabled()) {
      return res.status(500).json({ message: 'Database not enabled' });
    }
    await initMongo();
    const Profile = (await import('./models/Profile.js')).default;
    const TestScore = (await import('./models/TestScore.js')).default;

    const profileResult = await Profile.deleteMany({ ROLL_KEY: { $in: rollKeys } });
    await TestScore.deleteMany({ ROLL_KEY: { $in: rollKeys } });

    invalidateDataCache();
    console.log(`[BULK] Deleted ${profileResult.deletedCount} student profiles for ${rollKeys.length} requested keys.`);

    return res.json({ success: true, deletedCount: profileResult.deletedCount });
  } catch (e) {
    console.error('[BULK] Bulk delete failed:', e);
    return res.status(500).json({ message: e.message || 'Bulk delete failed' });
  }
});

app.delete('/api/students/clear-all', authenticateToken, requireAdmin, async (req, res) => {
  try {
    if (!isDbEnabled()) return res.status(500).json({ message: 'DB not enabled' });
    await initMongo();
    
    const Profile = (await import('./models/Profile.js')).default;
    const TestScore = (await import('./models/TestScore.js')).default;
    const StudentWeakTopics = (await import('./models/StudentWeakTopics.js')).default;
    const CenterWeakTopics = (await import('./models/CenterWeakTopics.js')).default;
    const CenterOverallWeakTopics = (await import('./models/CenterOverallWeakTopics.js')).default;
    const StudentOverallWeakTopics = (await import('./models/StudentOverallWeakTopics.js')).default;
    const TopicMap = (await import('./models/TopicMap.js')).default;
    const StudentRawMarks = (await import('./models/StudentRawMarks.js')).default;
    
    await Profile.deleteMany({});
    await TestScore.deleteMany({});
    await StudentWeakTopics.deleteMany({});
    await CenterWeakTopics.deleteMany({});
    await CenterOverallWeakTopics.deleteMany({});
    await StudentOverallWeakTopics.deleteMany({});
    await TopicMap.deleteMany({});
    await StudentRawMarks.deleteMany({});
    
    invalidateDataCache();
    console.log('[CRUD] Deleted ALL student data globally');
    
    return res.json({ success: true, message: 'All student data cleared' });
  } catch (e) {
    console.error('[CRUD] Clear all data failed:', e);
    return res.status(500).json({ message: e.message || 'Clear all failed' });
  }
});

// Delete one explicitly selected profile; retain all test and analysis records.
app.post('/api/student-profiles/delete-one', authenticateToken, requireAdmin, async (req, res) => {
  const roll = normalizeRollKey(req.body.rollKey);
  const center = normalizeCenterCode(req.body.centerCode);
  if (!roll || !center) return res.status(400).json({ message: 'Roll number and centre are required.' });
  try {
    if (!isDbEnabled()) return res.status(503).json({ message: 'Database not enabled' });
    await initMongo();
    const Profile = (await import('./models/Profile.js')).default;
    const matches = await Profile.find({ ROLL_KEY: roll, centerCode: center }).limit(2).lean();
    if (!matches.length) return res.status(404).json({ message: 'Profile not found. Refresh the student list.' });
    if (matches.length !== 1) return res.status(409).json({ message: 'More than one profile matches this roll and centre. No profile was deleted.' });
    const result = await Profile.deleteOne({ _id: matches[0]._id, ROLL_KEY: roll, centerCode: center });
    if (result.deletedCount !== 1) return res.status(409).json({ message: 'Profile changed. Refresh and try again.' });
    invalidateDataCache();
    return res.json({ success: true, deletedCount: 1, rollKey: roll, centerCode: center });
  } catch (e) {
    return res.status(500).json({ message: e.message || 'Unable to delete profile.' });
  }
});

app.delete('/api/students/:rollKey', authenticateToken, requireAdmin, async (req, res) => {
  const { rollKey } = req.params;
  const centerCode = req.query.centerCode;
  const globalData = await loadApplicationData();
  const idx = findProfileIndex(globalData, rollKey, centerCode);

  if (idx === -2) return res.status(400).json({ message: 'Multiple students share this roll; pass centerCode query' });
  if (idx === -1) return res.status(404).json({ message: 'Student not found' });

  const cc = globalData.profiles[idx].centerCode;

  try {
    if (isDbEnabled()) {
      await deleteStudentDocs(cc, rollKey);
    } else {
      globalData.profiles.splice(idx, 1);
      const tIdx = globalData.tests.findIndex(
        (t) => t.ROLL_KEY === rollKey && t.centerCode === cc
      );
      if (tIdx !== -1) globalData.tests.splice(tIdx, 1);
    }
    console.log(`[CRUD] Deleted student: ${rollKey}`);
    return res.json({ success: true });
  } catch (e) {
    console.error('[CRUD] Delete student failed:', e);
    return res.status(500).json({ message: e.message || 'Delete failed' });
  }
});

// ── Test Score Upsert (Admin only) ────────────────────────────────────────────

/**
 * POST /api/tests/bulk-upsert
 * High-performance bulk import for test scores.
 * Body: { marks: [ { rollKey, centerCode, scores }, ... ] }
 */
app.post(['/api/tests/bulk-upsert', '/api/tests/import/replace-complete'], authenticateToken, requireAdmin, async (req, res) => {
  const { marks } = req.body;
  if (!Array.isArray(marks) || marks.length === 0) {
    return res.status(400).json({ message: 'marks array is required' });
  }

  try {
    if (!isDbEnabled()) {
      return res.status(500).json({ message: 'Database not enabled' });
    }
    await initMongo();
    const TestScore = (await import('./models/TestScore.js')).default;

    if (req.path === '/api/tests/import/replace-complete') {
      // Register/validate the immutable test destination before starting the transaction.
      await registerTestBranch(req.body.testKey, req.body);
      const result = await replaceCompleteTest({ testKey: req.body.testKey, stream: req.body.stream, marks });
      await recordResultUpload([req.body.testKey]);
      invalidateDataCache();
      return res.json(result);
    }

    await registerBulkScoreBranches(marks, req.body);

    const ops = marks.map((mark) => {
      const roll = normalizeRollKey(mark.rollKey);
      let center = normalizeCenterCode(mark.centerCode);

      // If no centerCode provided, try to derive it from the roll number itself
      // e.g. rolls containing 'JRS', 'TEZ', 'PUN', 'GVM', 'JRT' etc.
      if (!center && roll) {
        const rollUpper = roll.toUpperCase();
        const knownCentres = ['JKEM', 'JMM', 'JRS', 'JRT', 'JKM', 'GLT', 'GVM', 'TEZ', 'PUN', 'MUM', 'JAM', 'SKM', 'RCH', 'BOT', 'ZOO'];
        for (const c of knownCentres) {
          if (rollUpper.includes(c)) { center = c; break; }
        }
      }

      if (!roll || !center) return null;

      // Auto-detect stream from centre code if not provided
      const autoStream = req.body.stream || (NEET_CENTRE_CODES.has(center) ? 'NEET' : (mark.scores?.stream || 'JEE'));

      const $setObj = { stream: autoStream };
      
      let patchNested;
      if (mark.scores && typeof mark.scores.tests === 'object') {
        patchNested = { tests: mark.scores.tests };
      } else {
        patchNested = flatToNested(mark.scores || {});
      }

      if (patchNested.tests) {
        for (const [testName, testData] of Object.entries(patchNested.tests)) {
          for (const [subject, value] of Object.entries(testData)) {
            // MongoDB safe key (dots are not allowed in object keys, but here we intentionally use them for update paths)
            const safeTestName = testName.replace(/\./g, '___dot___');
            const safeSubject = subject.replace(/\./g, '___dot___');
            $setObj[`tests.${safeTestName}.${safeSubject}`] = value;
          }
        }
      }

      return {
        updateOne: {
          filter: { ROLL_KEY: roll, centerCode: center },
          update: { $set: $setObj },
          upsert: true,
        },
      };
    }).filter(Boolean);

    if (ops.length === 0) {
      return res.status(400).json({ message: 'No valid marks in array' });
    }

    const result = await TestScore.bulkWrite(ops, { ordered: false });
    invalidateDataCache();
    console.log(`[BULK] Upserted ${marks.length} test scores`);

    return res.json({ 
      success: true, 
      matchedCount: result.matchedCount,
      modifiedCount: result.modifiedCount,
      upsertedCount: result.upsertedCount
    });
  } catch (e) {
    console.error('[BULK] Bulk upsert tests failed:', e);
    return res.status(e.statusCode || 500).json({ message: e.message || 'Bulk upsert tests failed' });
  }
});

/**
 * POST /api/tests/:rollKey?centerCode=
 * Body can be:
 *   { scores: { "CAT-1(TEST)_Physics": 45, "CAT-1(TEST)": 145, ... } }  (flat)
 *   { scores: { tests: { "CAT-1(TEST)": { Physics: 45, total: 145 } } } } (nested patch)
 */
app.post('/api/tests/:rollKey', authenticateToken, requireAdmin, async (req, res) => {
  const { rollKey } = req.params;
  const centerCode = req.query.centerCode;
  const { scores } = req.body;

  const globalData = await loadApplicationData();
  const profile = findProfile(globalData, rollKey, centerCode);

  if (!profile) {
    if (!centerCode && globalData.profiles.filter((p) => normalizeRollKey(p.ROLL_KEY) === normalizeRollKey(rollKey)).length > 1) {
      return res.status(400).json({ message: 'Multiple students share this roll; pass centerCode query' });
    }
    return res.status(404).json({ message: 'Student not found' });
  }

  const cc = profile.centerCode;

  try {
    if (isDbEnabled()) {
      await registerScoreBranches(scores, req.body);
      const testRecord = await upsertTestDoc(cc, rollKey, scores);
      console.log(`[CRUD] Upserted test scores for: ${rollKey}`);
      return res.json({ success: true, testRecord });
    }

    // In-memory fallback
    let testRecord = globalData.tests.find(
      (t) => t.ROLL_KEY === rollKey && t.centerCode === cc
    );
    if (!testRecord) {
      testRecord = { ROLL_KEY: rollKey, centerCode: cc };
      globalData.tests.push(testRecord);
    }
    Object.assign(testRecord, scores);
    console.log(`[CRUD] Upserted test scores for: ${rollKey}`);
    return res.json({ success: true, testRecord });
  } catch (e) {
    console.error('[CRUD] Test upsert failed:', e);
    return res.status(e.statusCode || 500).json({ message: e.message || 'Save failed' });
  }
});

/**
 * DELETE /api/admin/tests-all/clear
 * Format (delete) all marks and analytics data for ALL tests.
 */
app.delete('/api/admin/tests-all/clear', authenticateToken, requireAdmin, async (req, res) => {
  try {
    if (!isDbEnabled()) return res.status(500).json({ message: 'DB not enabled' });
    await initMongo();
    
    const TestScore = (await import('./models/TestScore.js')).default;
    const StudentWeakTopics = (await import('./models/StudentWeakTopics.js')).default;
    const CenterWeakTopics = (await import('./models/CenterWeakTopics.js')).default;
    const CenterOverallWeakTopics = (await import('./models/CenterOverallWeakTopics.js')).default;
    const StudentOverallWeakTopics = (await import('./models/StudentOverallWeakTopics.js')).default;
    const TopicMap = (await import('./models/TopicMap.js')).default;
    const StudentRawMarks = (await import('./models/StudentRawMarks.js')).default;
    
    await TestScore.deleteMany({});
    await StudentWeakTopics.deleteMany({});
    await CenterWeakTopics.deleteMany({});
    await CenterOverallWeakTopics.deleteMany({});
    await StudentOverallWeakTopics.deleteMany({});
    await TopicMap.deleteMany({});
    await StudentRawMarks.deleteMany({});
    
    invalidateDataCache();
    console.log('[CRUD] Formatted ALL test data globally');
    return res.json({ success: true, message: 'Successfully cleared ALL test data globally.' });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ success: false, message: e.message || 'Error clearing test data' });
  }
});

/**
 * DELETE /api/admin/tests/:testKey
 * Format (delete) all marks and analytics data for a specific test.
 */
app.delete('/api/admin/tests/:testKey', authenticateToken, requireAdmin, async (req, res) => {
  const { testKey } = req.params;
  try {
    if (isDbEnabled()) {
      await initMongo();
      
      const updateResult = await TestScore.updateMany(
        {},
        { $unset: { [`tests.${testKey}`]: "" } }
      );
      
      const res1 = await StudentWeakTopics.deleteMany({ testId: testKey });
      const res2 = await CenterWeakTopics.deleteMany({ testId: testKey });
      const res3 = await TopicMap.deleteMany({ testId: testKey });
      const res4 = await StudentRawMarks.deleteMany({ testId: testKey });
      
      invalidateDataCache();
      console.log(`[CRUD] Formatted test data for ${testKey} | Scores updated: ${updateResult.modifiedCount} | SRM: ${res4.deletedCount}`);
      return res.json({ success: true, message: `Successfully formatted test data for ${testKey}` });
    } else {
       const globalData = await loadApplicationData();
       globalData.tests.forEach(t => {
         if (t[testKey] !== undefined) delete t[testKey];
       });
       return res.json({ success: true, message: `Formatted test data (memory) for ${testKey}` });
    }
  } catch (e) {
    console.error('[CRUD] Format test failed:', e);
    return res.status(500).json({ message: e.message || 'Format failed' });
  }
});

// ── Weak Topics — Admin Routes ────────────────────────────────────────────────

const upload = multer({ storage: multer.memoryStorage() });

/**
 * DELETE /api/admin/weak-topics/clear
 * Clear all weak topics data across all collections.
 */
app.delete('/api/admin/weak-topics/clear', authenticateToken, requireAdmin, async (req, res) => {
  try {
    await initMongo();
    await CenterWeakTopics.deleteMany({});
    await StudentWeakTopics.deleteMany({});
    await CenterOverallWeakTopics.deleteMany({});
    await StudentOverallWeakTopics.deleteMany({});
    console.log('[WeakTopics] All weak topic data cleared.');
    return res.json({ success: true, message: 'All weak topic data has been cleared.' });
  } catch (e) {
    console.error('[WeakTopics] Clear error:', e);
    return res.status(500).json({ success: false, message: e.message || 'Failed to clear weak topics data.' });
  }
});

/**
 * DELETE /api/admin/raw-marks/clear
 * Clear all marks-awarded-sheet (StudentRawMarks) data. Admin only.
 */
app.delete('/api/admin/raw-marks/clear', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { testId } = req.query;
    await initMongo();
    if (testId) {
      const result = await StudentRawMarks.deleteMany({ testId });
      console.log(`[RawMarks] Cleared ${result.deletedCount} records for testId="${testId}".`);
      return res.json({ success: true, message: `Cleared ${result.deletedCount} records for test "${testId}".`, deletedCount: result.deletedCount });
    }
    const result = await StudentRawMarks.deleteMany({});
    console.log(`[RawMarks] All raw marks cleared (${result.deletedCount} records).`);
    return res.json({ success: true, message: `All marks awarded data cleared (${result.deletedCount} records).`, deletedCount: result.deletedCount });
  } catch (e) {
    console.error('[RawMarks] Clear error:', e);
    return res.status(500).json({ success: false, message: e.message || 'Failed to clear marks data.' });
  }
});

/**
 * POST /api/admin/weak-topics/upload-test-sheet
 * Upload a unified test sheet (CSV) containing headers, topic row, answer-key row,
 * and all student marks in a single file — no paper1/paper2 split.
 *
 * Sheet format:
 *   Row 1: LOCATION | ROLL NO. | NAME | Q1 | Q2 | … | Qn  (headers)
 *   Row 2: (blank)  | (blank)  | (blank) | Kinematics | Laws of Motion | …  (topic per question)
 *   Row 3: (blank)  | (blank)  | (blank) | A | B | …  (answer key — stored only)
 *   Row 4+: student data rows
 *
 * Body fields: testId (string)
 * File field:  file (.csv)
 *
 * Returns a diagnostic summary:
 *   { success, testId, studentsProcessed, studentsAbsent, topicsFound,
 *     smallQuestionTopics, centersProcessed, warnings }
 */
app.post('/api/admin/weak-topics/upload-test-sheet', authenticateToken, requireAdmin, upload.single('file'), async (req, res) => {
  try {
    const { testId } = req.body;
    if (!testId)   return res.status(400).json({ success: false, message: 'testId is required' });
    if (!req.file) return res.status(400).json({ success: false, message: 'CSV file is required' });

    await initMongo();

    // Seed topic→subject lookup from DB syllabus (best-effort; sheet prefix format also works)
    try {
      const syllabusEntries = await SyllabusTopics.find({}).lean();
      if (syllabusEntries.length > 0) buildTopicSubjectLookup(syllabusEntries);
    } catch (e) {
      console.warn('[WeakTopics] Could not load SyllabusTopics for subject inference:', e.message);
    }

    // Parse the sheet — throws with .validationErrors if sheet is malformed
    let parsed;
    try {
      parsed = parseTestSheet(req.file.buffer, { testId });
    } catch (parseErr) {
      const errors = parseErr.validationErrors || [parseErr.message];
      return res.status(422).json({
        success:          false,
        message:          'Test sheet validation failed. Fix the errors below and re-upload.',
        validationErrors: errors,
      });
    }

    await registerTestBranch(testId, req.body);

    const {
      topicsWithQuestions,
      smallQuestionTopics,
      unknownSubjectQuestions,
      students,
      questionTopicMap,
    } = parsed;

    // Collect unique centers present in this sheet
    const centersInSheet = [...new Set(students.map(s => s.centerId))];

    // Idempotent: delete existing raw marks for this testId AND these specific centers, then re-insert
    await StudentRawMarks.deleteMany({ testId, centerId: { $in: centersInSheet } });

    // Upsert TopicMap (single doc per testId)
    const topicEntries = Object.entries(topicsWithQuestions).map(([key, { topic = key, questions, subject }]) => ({
      topic,
      subject,
      questions,
      questionCount: questions.length,
    }));
    await TopicMap.findOneAndUpdate(
      { testId },
      { $set: { topics: topicEntries } },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );

    // Insert student raw marks
    if (students.length > 0) {
      const marksDocs = students.map((s) => ({
        studentId:   s.studentId,
        testId,
        centerId:    s.centerId,
        studentName: s.name,
        marks:       s.marks,
      }));
      await StudentRawMarks.insertMany(marksDocs, { ordered: false });
      await recordResultUpload([testId]);
      invalidateDataCache();
    }

    // Compute weak topics immediately (no paper-count gate needed anymore)
    let computeResult = { studentsProcessed: 0, studentsAbsent: 0, topicsFound: 0, smallQuestionTopics: [], centersProcessed: 0 };
    try {
      computeResult = await computeWeakTopics(testId);
    } catch (e) {
      console.error('[WeakTopics] computeWeakTopics error after upload:', e);
      // Don't fail the request — data is saved; computation can be retried
    }

    const warnings = [];
    if (smallQuestionTopics.length > 0) {
      warnings.push(
        `Topics with fewer than 3 questions (quantization warning — "Weak" band may not trigger): ` +
        smallQuestionTopics.join(', ')
      );
    }

    return res.json({
      success:             true,
      testId,
      studentsIngested:    students.length,
      studentsProcessed:   computeResult.studentsProcessed,
      studentsAbsent:      computeResult.studentsAbsent,
      topicsFound:         computeResult.topicsFound,
      smallQuestionTopics: computeResult.smallQuestionTopics,
      centersProcessed:    computeResult.centersProcessed,
      message:             `Test sheet for ${testId} processed successfully.`,
      warnings,
    });
  } catch (e) {
    console.error('[WeakTopics] upload-test-sheet error:', e);
    return res.status(e.statusCode || 500).json({ success: false, message: e.message || 'Failed to process test sheet' });
  }
});

/**
 * POST /api/admin/weak-topics/upload-topic-map
 * Upload a standalone topic-mapping CSV for a testId.
 *
 * Supported CSV formats:
 *
 * Format A — Tall (one question per row, recommended):
 *   Question,Topic,Subject
 *   Q1,Kinematics,Physics
 *   Q2,Kinematics,Physics
 *
 * Format B — Wide (question headers + topic row):
 *   Q1,Q2,Q3,...
 *   Kinematics,Kinematics,Laws of Motion,...
 *
 * Body fields: testId (string)
 * File field:  file (.csv)
 */
app.post('/api/admin/weak-topics/upload-topic-map', authenticateToken, requireAdmin, upload.single('file'), async (req, res) => {
  try {
    const { testId } = req.body;
    if (!testId)   return res.status(400).json({ success: false, message: 'testId is required' });
    if (!req.file) return res.status(400).json({ success: false, message: 'CSV file is required' });

    await initMongo();

    // Seed subject lookup from DB syllabus (best-effort)
    try {
      const syllabusEntries = await SyllabusTopics.find({}).lean();
      if (syllabusEntries.length > 0) buildTopicSubjectLookup(syllabusEntries);
    } catch (e) {
      console.warn('[TopicMap] Could not load SyllabusTopics:', e.message);
    }

    // Parse the topic-map sheet
    let parsed;
    try {
      parsed = parseTopicMapSheet(req.file.buffer, { testId });
    } catch (parseErr) {
      const errors = parseErr.validationErrors || [parseErr.message];
      return res.status(422).json({
        success:          false,
        message:          'Topic map validation failed. Fix the errors below and re-upload.',
        validationErrors: errors,
      });
    }

    await registerTestBranch(testId, req.body);

    const { topicsWithQuestions, unknownSubjectQuestions } = parsed;

    // Upsert TopicMap (single doc per testId)
    const topicEntries = Object.entries(topicsWithQuestions).map(([key, { topic = key, questions, subject }]) => ({
      topic,
      subject,
      questions,
      questionCount: questions.length,
    }));

    await TopicMap.findOneAndUpdate(
      { testId },
      { $set: { topics: topicEntries } },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );

    const totalQuestions = topicEntries.reduce((sum, t) => sum + t.questionCount, 0);
    console.log(`[TopicMap] Upserted topic map for testId="${testId}": ${topicEntries.length} topics, ${totalQuestions} questions.`);

    return res.json({
      success:       true,
      testId,
      topicsFound:   topicEntries.length,
      totalQuestions,
      topics:        topicEntries.map(t => ({ topic: t.topic, subject: t.subject, questionCount: t.questionCount })),
      unknownSubjectQuestions: unknownSubjectQuestions || [],
      message:       `Topic map for "${testId}" uploaded successfully. Now upload the marks sheet.`,
    });
  } catch (e) {
    console.error('[TopicMap] upload-topic-map error:', e);
    return res.status(e.statusCode || 500).json({ success: false, message: e.message || 'Failed to process topic map' });
  }
});

/**
 * POST /api/admin/weak-topics/upload-marks-sheet
 * Upload a marks-only CSV for a testId.
 *
 * Requires that a TopicMap already exists for this testId (uploaded via upload-topic-map).
 *
 * CSV format:
 *   Row 1 (header): LOCATION | ROLL NO. | NAME | Q1 | Q2 | ... | Qn
 *   Row 2+:         student data (no topic row, no answer row embedded)
 *
 * Mark values:
 *   blank/empty → null  (excluded from computation)
 *   0           → not attempted
 *   negative    → incorrect (attempted but wrong)
 *   positive    → correct
 *
 * Body fields: testId (string)
 * File field:  file (.csv)
 */
app.post('/api/admin/weak-topics/upload-marks-sheet', authenticateToken, requireAdmin, upload.single('file'), async (req, res) => {
  try {
    const { testId } = req.body;
    if (!testId)   return res.status(400).json({ success: false, message: 'testId is required' });
    if (!req.file) return res.status(400).json({ success: false, message: 'CSV file is required' });

    await initMongo();

    // Require an existing TopicMap for this testId
    const topicMapDoc = await TopicMap.findOne({ testId }).lean();
    if (!topicMapDoc || !topicMapDoc.topics || topicMapDoc.topics.length === 0) {
      return res.status(400).json({
        success: false,
        message: `No topic map found for testId="${testId}". Please upload the topic mapping CSV first using POST /api/admin/weak-topics/upload-topic-map.`,
      });
    }

    // Parse the marks-only sheet
    let parsed;
    try {
      parsed = parseMarksOnlySheet(req.file.buffer);
    } catch (parseErr) {
      const errors = parseErr.validationErrors || [parseErr.message];
      return res.status(422).json({
        success:          false,
        message:          'Marks sheet validation failed. Fix the errors below and re-upload.',
        validationErrors: errors,
      });
    }

    await registerTestBranch(testId, req.body);

    const { students } = parsed;

    // Collect unique centers present in this sheet
    const centersInSheet = [...new Set(students.map(s => s.centerId))];

    // Idempotent: clear existing raw marks for this testId AND these specific centers, then re-insert
    const deleteResult = await StudentRawMarks.deleteMany({ testId, centerId: { $in: centersInSheet } });
    if (deleteResult.deletedCount > 0) {
      console.log(`[MarksSheet] Cleared ${deleteResult.deletedCount} existing raw mark docs for testId="${testId}" before re-insert.`);
    }

    // Insert student raw marks
    if (students.length > 0) {
      const marksDocs = students.map((s) => ({
        studentId:   s.studentId,
        testId,
        centerId:    s.centerId,
        studentName: s.name,
        marks:       s.marks,
      }));
      await StudentRawMarks.insertMany(marksDocs, { ordered: false });
      await recordResultUpload([testId]);
      invalidateDataCache();
      console.log(`[MarksSheet] Inserted ${marksDocs.length} student raw mark docs for testId="${testId}".`);
    }

    // Compute weak topics immediately
    let computeResult = { studentsProcessed: 0, studentsAbsent: 0, topicsFound: 0, smallQuestionTopics: [], centersProcessed: 0 };
    try {
      computeResult = await computeWeakTopics(testId);
    } catch (e) {
      console.error('[MarksSheet] computeWeakTopics error after upload:', e);
      // Don't fail the whole request — data is saved; computation can be retried
    }

    return res.json({
      success:            true,
      testId,
      studentsIngested:   students.length,
      studentsProcessed:  computeResult.studentsProcessed,
      studentsAbsent:     computeResult.studentsAbsent,
      topicsFound:        computeResult.topicsFound,
      centersProcessed:   computeResult.centersProcessed,
      message:            `Marks sheet for "${testId}" processed successfully.`,
    });
  } catch (e) {
    console.error('[MarksSheet] upload-marks-sheet error:', e);
    return res.status(e.statusCode || 500).json({ success: false, message: e.message || 'Failed to process marks sheet' });
  }
});

// ── Weak Topics — Student Routes ───────────────────────────────────────────────

/**
 * GET /api/student/weak-topics/:studentId?testId=
 * Get weak topic analysis for a student.
 */
app.get('/api/student/weak-topics/:studentId', authenticateToken, async (req, res) => {
  try {
    const { studentId } = req.params;
    const { testId } = req.query;

    await initMongo();

    if (testId) {
      const doc = await StudentWeakTopics.findOne({ studentId, testId }).lean();
      return res.json({ success: true, data: normalizeTopicSubjects((await filterTestDocuments(doc ? [doc] : []))[0]) || {} });
    }

    const docs = await StudentWeakTopics.find({ studentId }).sort({ testId: 1 }).lean();
    const filtered = (await filterTestDocuments(docs)).filter(d => d.testId && d.testId.length > 1 && d.testId !== 'CAT4');
    return res.json({ success: true, data: filtered.map(normalizeTopicSubjects) });
  } catch (e) {
    console.error('[WeakTopics] student route error:', e);
    return res.status(500).json({ success: false, message: e.message || 'Failed to fetch student weak topics' });
  }
});

// ── Weak Topics — Center Routes ────────────────────────────────────────────────

/**
 * GET /api/center/weak-topics/:centerId?testId=
 * Get weak topic analysis for a center.
 */
app.get('/api/center/weak-topics/:centerId', authenticateToken, async (req, res) => {
  try {
    let { centerId } = req.params;
    const { testId } = req.query;
    // Normalize physical centre codes from frontend to sponsor/alias codes stored in the DB
    if (centerId === 'KNP') centerId = 'GAIL';
    if (centerId === 'JDH') centerId = 'OIL_INDIA';

    await initMongo();

    if (testId) {
      const doc = await CenterWeakTopics.findOne({ centerId, testId }).lean();
      return res.json({ success: true, data: normalizeTopicSubjects((await filterTestDocuments(doc ? [doc] : []))[0]) || {} });
    }

    const docs = await CenterWeakTopics.find({ centerId }).sort({ testId: 1 }).lean();
    const filtered = (await filterTestDocuments(docs)).filter(d => d.testId && d.testId.length > 1 && d.testId !== 'CAT4');
    return res.json({ success: true, data: filtered.map(normalizeTopicSubjects) });
  } catch (e) {
    console.error('[WeakTopics] center route error:', e);
    return res.status(500).json({ success: false, message: e.message || 'Failed to fetch center weak topics' });
  }
});

app.get('/api/student/overall-weak-topics/:studentId', authenticateToken, async (req, res) => {
  try {
    const { studentId } = req.params;
    const stream = req.query.stream || 'JEE';
    await initMongo();
    const { getStudentOverallWeakTopicsForStream } = await import('./services/overallWeakTopicService.js');
    const doc = await getStudentOverallWeakTopicsForStream(studentId, String(stream).trim().toUpperCase());
    return res.json({ success: true, data: doc || {} });
  } catch (e) {
    console.error('[WeakTopics] student overall route error:', e);
    return res.status(500).json({ success: false, message: e.message || 'Failed to fetch student overall weak topics' });
  }
});

/**
 * GET /api/center/overall-weak-topics/:centerId
 * Get overall weak topic analysis for a center across all tests.
 */
app.get('/api/center/overall-weak-topics/:centerId', authenticateToken, async (req, res) => {
  try {
    let { centerId } = req.params;
    const stream = req.query.stream || 'JEE';
    // Normalize physical centre codes from frontend to sponsor/alias codes stored in the DB
    if (centerId === 'KNP') centerId = 'GAIL';
    if (centerId === 'JDH') centerId = 'OIL_INDIA';
    await initMongo();
    const { getCenterOverallWeakTopicsWithRates } = await import('./services/overallWeakTopicService.js');
    const doc = await getCenterOverallWeakTopicsWithRates(centerId, stream);
    return res.json({ success: true, data: doc || {} });
  } catch (e) {
    console.error('[WeakTopics] center overall route error:', e);
    return res.status(500).json({ success: false, message: e.message || 'Failed to fetch center overall weak topics' });
  }
});

// ── Admin Overall Analytics Recomputation ──────────────────────────────────
app.post('/api/admin/recompute-overall', authenticateToken, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ message: 'Admin only' });

  // Run the heavy recomputation in the background to prevent request timeout
  (async () => {
    try {
      const mongoose = (await import('mongoose')).default;
      const StudentRawMarks = (await import('./models/StudentRawMarks.js')).default;
      const StudentOverallWeakTopics = (await import('./models/StudentOverallWeakTopics.js')).default;
      const CenterOverallWeakTopics = (await import('./models/CenterOverallWeakTopics.js')).default;
      const { computeStudentOverallWeakTopics, computeCenterOverallWeakTopics } = await import('./services/overallWeakTopicService.js');
      
      await initMongo();
      console.log('[Admin] Recomputing overall analytics for all students and centers in the background...');

      // Drop legacy single-field unique indexes so stream-partitioned documents can be saved
      await dropLegacyIndexes();
      const db = mongoose.connection.db;
      if (db) {
        try {
          await db.collection('studentoverallweaktopics').dropIndex('studentId_1');
          console.log('[Admin] Explicitly dropped legacy index studentId_1');
        } catch (e) {}
        try {
          await db.collection('centeroverallweaktopics').dropIndex('centerId_1');
          console.log('[Admin] Explicitly dropped legacy index centerId_1');
        } catch (e) {}
      }

      // Clear legacy overall cache documents to prevent collisions and remove stale non-partitioned data
      await StudentOverallWeakTopics.deleteMany({});
      await CenterOverallWeakTopics.deleteMany({});

      // Ensure new compound { studentId, stream } and { centerId, stream } unique indexes are active
      try {
        await StudentOverallWeakTopics.syncIndexes();
        await CenterOverallWeakTopics.syncIndexes();
      } catch (e) {
        console.warn('[Admin] syncIndexes warning:', e.message);
      }
      
      const allDocs = await StudentRawMarks.find({}, { studentId: 1, centerId: 1 }).lean();
      const studentIds = Array.from(new Set(allDocs.map(d => d.studentId)));
      const centerIds = Array.from(new Set(allDocs.map(d => d.centerId).filter(Boolean)));
      
      // Process overall in batches
      for (let i = 0; i < studentIds.length; i += 50) {
        const chunk = studentIds.slice(i, i + 50);
        await Promise.all(chunk.map(id => computeStudentOverallWeakTopics(id)));
      }
      
      // Process centers in small batches to prevent OOM
      for (let i = 0; i < centerIds.length; i += 5) {
        const chunk = centerIds.slice(i, i + 5);
        await Promise.all(chunk.map(id => computeCenterOverallWeakTopics(id)));
      }
      
      console.log(`[Admin] Successfully recomputed overall analytics for ${studentIds.length} students and ${centerIds.length} centers.`);
    } catch (e) {
      console.error('[Admin] background recompute overall error:', e);
    }
  })();

  // Return immediately to avoid 'failed to fetch' timeout on the frontend
  return res.json({ success: true, message: 'Recomputation started in the background. This may take a few minutes.' });
});


// ── Temporary Migration Endpoint ────────────────────────────────────────────────
app.post('/api/admin/backfill-test-topics', async (req, res) => {
  try {
    const { computeWeakTopics } = await import('./services/weakTopicService.js');
    const StudentRawMarks = (await import('./models/StudentRawMarks.js')).default;

    await initMongo();
    
    // 1. Find all unique testIds that have raw marks
    const distinctTests = await StudentRawMarks.distinct('testId');
    console.log(`[Backfill] Found ${distinctTests.length} tests to recompute.`);

    for (const testId of distinctTests) {
      console.log(`[Backfill] Recomputing testId: ${testId}`);
      await computeWeakTopics(testId);
    }
    
    return res.json({ success: true, message: 'Backfill complete. Recomputed ' + distinctTests.length + ' tests.' });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ success: false, message: e.message });
  }
});

// ── Past Year Data Management (separate from main data) ───────────────────────

// Upload past year data (admin only) — expects JSON array from frontend Excel parse
app.post('/api/past-year-data/upload', authenticateToken, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ message: 'Admin only' });
  try {
    const rows = req.body.rows;
    if (!Array.isArray(rows) || rows.length === 0) {
      return res.status(400).json({ message: 'No rows provided' });
    }
    // Insert all rows into PastYearData collection
    const result = await PastYearData.insertMany(rows, { ordered: false });
    return res.json({ success: true, inserted: result.length });
  } catch (e) {
    console.error('[PastYearData] upload error:', e);
    return res.status(500).json({ message: e.message || 'Upload failed' });
  }
});

// Get past year data with optional filters
app.get('/api/past-year-data', authenticateToken, async (req, res) => {
  if (req.user.role !== 'admin' && req.user.role !== 'centre') {
    return res.status(403).json({ message: 'Forbidden' });
  }
  try {
    const filter = {};
    if (req.query.year) filter.Year = req.query.year;
    if (req.query.sponsor) filter.Sponsor = { $regex: new RegExp(req.query.sponsor, 'i') };
    if (req.query.centre) filter['Centre Code'] = { $regex: new RegExp(req.query.centre, 'i') };
    if (req.query.state) filter.STATE = { $regex: new RegExp(req.query.state, 'i') };
    if (req.query.category) filter.Category = { $regex: new RegExp(req.query.category, 'i') };
    if (req.query.gender) filter.Gender = { $regex: new RegExp(req.query.gender, 'i') };
    if (req.query.remark) filter['ADMISSION REMARKS'] = { $regex: new RegExp(req.query.remark, 'i') };

    const docs = await PastYearData.find(filter).lean();
    return res.json({ success: true, data: docs });
  } catch (e) {
    console.error('[PastYearData] fetch error:', e);
    return res.status(500).json({ message: e.message || 'Fetch failed' });
  }
});

// Get distinct filter values for dropdowns
app.get('/api/past-year-data/filters', authenticateToken, async (req, res) => {
  if (req.user.role !== 'admin' && req.user.role !== 'centre') {
    return res.status(403).json({ message: 'Forbidden' });
  }
  try {
    const [years, sponsors, centres, states, categories, genders, remarks] = await Promise.all([
      PastYearData.distinct('Year'),
      PastYearData.distinct('Sponsor'),
      PastYearData.distinct('Centre Code'),
      PastYearData.distinct('STATE'),
      PastYearData.distinct('Category'),
      PastYearData.distinct('Gender'),
      PastYearData.distinct('ADMISSION REMARKS'),
    ]);
    return res.json({
      success: true,
      years: years.filter(Boolean).sort(),
      sponsors: sponsors.filter(Boolean).sort(),
      centres: centres.filter(Boolean).sort(),
      states: states.filter(Boolean).sort(),
      categories: categories.filter(Boolean).sort(),
      genders: genders.filter(Boolean).sort(),
      remarks: remarks.filter(Boolean).sort(),
    });
  } catch (e) {
    console.error('[PastYearData] filters error:', e);
    return res.status(500).json({ message: e.message || 'Fetch filters failed' });
  }
});

// Delete all past year data (admin only)
app.delete('/api/past-year-data', authenticateToken, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ message: 'Admin only' });
  try {
    const filter = {};
    if (req.query.year) filter.Year = req.query.year;
    if (req.query.sponsor) filter.Sponsor = req.query.sponsor;
    const result = await PastYearData.deleteMany(filter);
    return res.json({ success: true, deleted: result.deletedCount });
  } catch (e) {
    console.error('[PastYearData] delete error:', e);
    return res.status(500).json({ message: e.message || 'Delete failed' });
  }
});

// ── Errors (async route failures + thrown errors) ─────────────────────────────
app.get('/api/debug-profiles', async (req, res) => {
  try {
    await initMongo();
    const Profile = (await import('./models/Profile.js')).default;
    const centers = await Profile.distinct('centerCode');
    res.json({ centers });
  } catch(e) { res.json({error: e.message}) }
});

app.get('/api/debug-marks', async (req, res) => {
  try {
    const centerCode = req.query.centerCode || 'AGR';
    const global = await loadApplicationData();
    const source = sliceCenterFromGlobal(global, centerCode);
    const finalChartData = buildCentreChartData(source.tests, source.testColumns, req.query.stream);

    await initMongo();
    const StudentRawMarks = (await import('./models/StudentRawMarks.js')).default;
    const TopicMap = (await import('./models/TopicMap.js')).default;
    
    let mongoCenterId = centerCode;
    if (mongoCenterId === 'KNP') mongoCenterId = 'GAIL';
    if (mongoCenterId === 'JDH') mongoCenterId = 'OIL_INDIA';

    let rawDocs = await StudentRawMarks.find({ centerId: mongoCenterId }).lean();
    if (rawDocs.length === 0) {
      rawDocs = await StudentRawMarks.find({ centerId: new RegExp(`^${mongoCenterId}$`, 'i') }).lean();
    }
    if (rawDocs.length === 0) {
      const baseCode = mongoCenterId.replace(/[0-9]+$/, '');
      if (baseCode && baseCode !== mongoCenterId) {
        rawDocs = await StudentRawMarks.find({ centerId: new RegExp(`^${baseCode}`, 'i') }).lean();
      }
    }
    
    let rawChartData = [];
    if (rawDocs.length > 0) {
      const testIds = Array.from(new Set(rawDocs.map(d => d.testId)));
      const topicMaps = await TopicMap.find({ testId: { $in: testIds } }).lean();

      const qSubjectPerTest = {};
      for (const tm of topicMaps) {
        const qs = {};
        for (const entry of (tm.topics || [])) {
          const rawSub = (entry.subject || '').toUpperCase();
          const displaySub = rawSub === 'PHYSICS' ? 'Physics'
            : rawSub === 'CHEMISTRY' ? 'Chemistry'
            : rawSub === 'MATHEMATICS' ? 'Math' : null;
          for (const q of (entry.questions || [])) {
            qs[q] = displaySub;
          }
        }
        qSubjectPerTest[tm.testId] = qs;
      }

      const testAggMap = {};
      for (const doc of rawDocs) {
        const tid = doc.testId;
        if (!testAggMap[tid]) testAggMap[tid] = { sumTotal: 0, count: 0, subjectSums: {}, subjectCounts: {} };

        const qs = qSubjectPerTest[tid] || {};
        let total = 0;
        const marks = doc.marks instanceof Map ? Object.fromEntries(doc.marks) : (doc.marks || {});
        for (const [q, m] of Object.entries(marks)) {
          const v = parseFloat(m);
          if (isNaN(v)) continue;
          total += v;
          const sub = qs[q];
          if (sub) {
            testAggMap[tid].subjectSums[sub] = (testAggMap[tid].subjectSums[sub] || 0) + v;
            testAggMap[tid].subjectCounts[sub] = (testAggMap[tid].subjectCounts[sub] || 0) + 1;
          }
        }
        testAggMap[tid].sumTotal += total;
        testAggMap[tid].count += 1;
      }

      rawChartData = Object.entries(testAggMap).map(([tid, agg]) => {
        const row = { name: tid };
        row['Total'] = agg.count > 0 ? (agg.sumTotal / agg.count) : null;
        ['Physics', 'Chemistry', 'Math'].forEach(sub => {
          row[sub] = agg.count > 0 ? ((agg.subjectSums[sub] || 0) / agg.count) : null;
        });
        return row;
      });

      for (const rawRow of rawChartData) {
        const existing = finalChartData.find(r => r.name === rawRow.name);
        if (existing) {
          Object.assign(existing, rawRow);
        } else {
          finalChartData.push(rawRow);
        }
      }
      finalChartData.sort((a, b) => compareTestsAsc(a.name, b.name));
    }

    res.json({ finalChartData, rawDocsCount: rawDocs ? rawDocs.length : 0 });
  } catch (e) {
    res.json({ error: e.message, stack: e.stack });
  }
});

// Generic Error Handler
app.use((err, req, res, next) => {
  void next;
  console.error('[API]', req.method, req.path, err);
  const status = Number(err.statusCode || err.status) || 500;
  const message =
    err.message ||
    (status === 500 ? 'Internal Server Error' : 'Request failed');
  res.status(status).json({
    message,
    ...(process.env.NODE_ENV !== 'production' && err.stack ? { detail: err.stack } : {}),
  });
});

// ── Server Start ──────────────────────────────────────────────────────────────

app.get('/api/admin/clear-cache', async (req, res) => {
  invalidateDataCache();
  res.json({ success: true, message: 'Cache explicitly cleared' });
});

app.listen(PORT, async () => {
  console.log(`[Server] Core API Backend running on port ${PORT}`);

  try {
    if (process.env.MONGODB_URI || process.env.MONGO_URI) {
      await initMongo();
      await seedTopics(); // Seed the syllabus right after connecting!
    }
    const mongoStatus = isMongoReady();
    console.log("Mongo Ready Status:", mongoStatus);
  } catch (e) {
    console.log("Mongo Check Error:", e);
  }
});



