import express from 'express';
import FacultyTestResult from '../models/FacultyTestResult.js';
import { validateFacultyResults } from '../services/facultyResults.js';
import FacultyProfile from '../models/FacultyProfile.js';
import { validateFacultyProfile, fillFacultyProfile } from '../services/facultyProfiles.js';
const router = express.Router();
router.use((req,res,next) => ['admin','centre'].includes(req.user?.role) ? next() : res.status(403).json({ message: 'Management or centre access required.' }));
router.get('/', async (req,res) => {
  try {
    const query = req.user.role === 'centre' && req.user.id !== 'centre' ? { centres: req.user.centerCode || '__NO_CENTRE__' } : {};
    const rows = await FacultyTestResult.find(query).select('-__v').lean();
    const profiles = await FacultyProfile.find(query).select('year email name subject centres joiningDate -_id').lean();
    res.json({ rows, profiles });
  } catch { res.status(500).json({ message: 'Unable to load faculty results.' }); }
});
// Registration does not create test results or affect analytics.
router.get('/profiles', async (req,res) => {
  if (req.user.role !== 'admin') return res.status(403).json({message: 'Admin access required.'});
  try { res.json({profiles: await FacultyProfile.find({}).select('-__v').sort({createdAt: -1}).lean()}); }
  catch { res.status(500).json({message: 'Unable to load registered trainee faculty.'}); }
});
router.post('/profiles', async (req,res) => {
  if (req.user.role !== 'admin') return res.status(403).json({message: 'Admin access required.'});
  let profile;
  try { profile = validateFacultyProfile(req.body); }
  catch(error) { return res.status(400).json({message: error.message}); }
  try {
    const key = {year: profile.year, email: profile.email, subject: profile.subject};
    if (await FacultyTestResult.exists(key)) return res.status(409).json({message: 'This trainee already has results for this year and subject. Existing details were not changed.'});
    const saved = await FacultyProfile.create(profile);
    res.status(201).json({profile: saved});
  } catch(error) {
    if (error.code === 11000) return res.status(409).json({message: 'This trainee is already registered for this year and subject.'});
    res.status(500).json({message: 'Unable to save trainee faculty. Reload the list before retrying.'});
  }
});
router.post('/import', async (req,res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ message: 'Management upload only.' });
  let rows;
  try { rows = validateFacultyResults(req.body.rows); } catch(error) { return res.status(400).json({ message: error.message }); }
  try {
    const profiles = await FacultyProfile.find({year: {$in: [...new Set(rows.map(r => r.year))]}, email: {$in: [...new Set(rows.map(r => r.email))]}}).lean();
    rows = rows.map(row => fillFacultyProfile(row, profiles));
    const profileFields = ['facultyId','serialNumber','contact','projectManager','mentor','degree','college','passingYear','joiningDate'];
    await FacultyTestResult.bulkWrite(rows.map(row => {
      const values = { ...row };
      // Missing optional profile columns in marks uploads must not erase saved details.
      for (const key of profileFields) {
        if (values[key] === null || values[key] === undefined || String(values[key]).trim() === '') delete values[key];
      }
      return { updateOne: { filter: { year: row.year, email: row.email, test: row.test, subject: row.subject }, update: { $set: values }, upsert: true } };
    }));
    res.json({ count: rows.length });
  } catch { res.status(500).json({ message: 'Import could not finish. Please retry the same file; existing results will not be duplicated.' }); }
});
router.post('/delete', async (req,res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ message: 'Admin access required.' });
  const { year, test, ids, confirmation } = req.body || {};
  if (typeof year !== 'string' || !year.trim() || year === 'ALL' ||
      typeof test !== 'string' || !test.trim() || test === 'ALL' ||
      confirmation !== 'DELETE' || !Array.isArray(ids) || !ids.length || ids.length > 10000 ||
      ids.some(id => typeof id !== 'string' || !/^[a-f0-9]{24}$/i.test(id))) {
    return res.status(400).json({ message: 'Select an academic year and test, review the records, and confirm deletion.' });
  }
  try {
    const result = await FacultyTestResult.deleteMany({ year, test, _id: { $in: ids } });
    res.json({ deletedCount: result.deletedCount });
  } catch { res.status(500).json({ message: 'Unable to delete faculty results. Reload before retrying.' }); }
});

router.post('/delete-all', async (req,res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ message: 'Admin access required.' });
  const { ids, confirmation } = req.body || {};
  if (confirmation !== 'DELETE ALL' || !Array.isArray(ids) || !ids.length || ids.length > 100000 ||
      ids.some(id => typeof id !== 'string' || !/^[a-f0-9]{24}$/i.test(id))) {
    return res.status(400).json({ message: 'Review all trainee faculty records and type DELETE ALL to confirm.' });
  }
  try {
    // Delete only records reviewed by this admin; concurrent new uploads are preserved.
    const result = await FacultyTestResult.deleteMany({ _id: { $in: ids } });
    res.json({ deletedCount: result.deletedCount });
  } catch { res.status(500).json({ message: 'Unable to delete trainee faculty results. Reload before retrying.' }); }
});

export default router;

