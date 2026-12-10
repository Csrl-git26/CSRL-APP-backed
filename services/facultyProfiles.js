export const profileFields = ['facultyId','serialNumber','contact','projectManager','mentor','degree','college','passingYear','joiningDate'];
export function validateFacultyProfile(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Enter trainee faculty details.');
  const text = key => {
    if (input[key] != null && typeof input[key] !== 'string') throw new Error(`Invalid ${key}.`);
    const value = (input[key] || '').trim();
    if (value.length > 250) throw new Error(`${key} is too long.`);
    return value;
  };
  const year = text('year'), name = text('name'), email = text('email').toLowerCase(), subject = text('subject').toUpperCase();
  const centres = [...new Set(text('centres').toUpperCase().split(/\s*(?:&|,|;)\s*/).filter(Boolean))];
  if (!/^\d{4}-\d{2}$/.test(year) || Number(year.slice(5)) !== (Number(year.slice(0,4))+1)%100) throw new Error('Enter an academic year such as 2026-27.');
  if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !subject || !centres.length) throw new Error('Name, valid email, subject and centre/project are required.');
  const profile = Object.fromEntries(profileFields.map(key => [key,text(key)]));
  if (profile.joiningDate && (!/^\d{4}-\d{2}-\d{2}$/.test(profile.joiningDate) || !Number.isFinite(Date.parse(profile.joiningDate)) || new Date(profile.joiningDate).toISOString().slice(0,10) !== profile.joiningDate)) throw new Error('Enter a valid joining date.');
  return {year,name,email,subject,centres,...profile};
}
export function fillFacultyProfile(row, profiles) {
  const profile = profiles.find(p => p.year === row.year && p.email === row.email && p.subject === row.subject);
  if (!profile) return row;
  const result = {...row};
  for (const key of profileFields) if (!result[key]) result[key] = profile[key] || '';
  if (!result.centres.length) result.centres = profile.centres;
  return result;
}
