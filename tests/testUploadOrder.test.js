import test from 'node:test';
import assert from 'node:assert/strict';
import { compareTestsAsc, compareTestsDesc, withTestOrder, setTestOrder } from '../utils/testSort.js';
const baseline = ['NCT01','NCT02','NRT01','NAT01','NCT03','NRT02'];
test('confirmed NEET chronology, including NA01 alias', () => {
 assert.deepEqual([...baseline].reverse().sort(compareTestsAsc), baseline);
 assert.deepEqual([...baseline].sort(compareTestsDesc), [...baseline].reverse());
 assert.equal(compareTestsAsc('NA01','NCT03') < 0,true);
});
test('future tests use first result upload; edits and earlier topic registration do not move them', () => withTestOrder(() => {
 setTestOrder([
  {testId:'NRT03',stream:'NEET',createdAt:'2026-12-01',firstResultUploadedAt:'2026-12-10',updatedAt:'2026-12-20'},
  {testId:'NCT04',stream:'NEET',createdAt:'2026-11-01',firstResultUploadedAt:'2026-12-11'},
 ]);
 assert.deepEqual(['NCT04','NCT03','NRT03','NRT02'].sort(compareTestsAsc),['NCT03','NRT02','NRT03','NCT04']);
}));
test('request-local catalogs cannot leak across concurrent requests', async () => {
 const run = (early, late) => withTestOrder(async () => {
  setTestOrder([{testId:early,stream:'NEET',firstResultUploadedAt:'2026-12-10'},{testId:late,stream:'NEET',firstResultUploadedAt:'2026-12-11'}]);
  await Promise.resolve();
  return ['NCT04','NRT03'].sort(compareTestsAsc);
 });
 assert.deepEqual(await Promise.all([run('NCT04','NRT03'),run('NRT03','NCT04')]),[['NCT04','NRT03'],['NRT03','NCT04']]);
});
test('existing JEE sequence is retained', () => assert.deepEqual(['CMT03','RMT01','CMT02','MT01','MT02','CMT01'].sort(compareTestsAsc),['MT01','MT02','CMT01','CMT02','RMT01','CMT03']));
