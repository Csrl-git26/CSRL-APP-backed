import test from 'node:test';
import assert from 'node:assert/strict';
import {validateFacultyProfile,fillFacultyProfile} from './facultyProfiles.js';
const input={year:'2026-27',name:'Faculty',email:'TEST@example.com',subject:'physics',centres:'agr,JDH,agr',contact:'123'};
test('normalize registration and reject malformed identities',()=>{
  const p=validateFacultyProfile(input);
  assert.equal(p.email,'test@example.com');assert.deepEqual(p.centres,['AGR','JDH']);
  for(const patch of [{year:'2026-28'},{email:'bad'},{name:''},{subject:''},{centres:''},{name:{$gt:''}},{joiningDate:'2026-02-30'}]) assert.throws(()=>validateFacultyProfile({...input,...patch}));
});
test('profile enrichment preserves results, explicit details and input',()=>{
  const p=validateFacultyProfile(input), row={...p,contact:'',centres:[],marks:0,accuracy:null,status:'APPEARED'};
  const copy=structuredClone(row), result=fillFacultyProfile(row,[p]);
  assert.deepEqual(row,copy);assert.equal(result.contact,'123');assert.equal(result.marks,0);assert.equal(result.accuracy,null);
  assert.equal(fillFacultyProfile({...row,contact:'new'},[p]).contact,'new');
  assert.deepEqual(fillFacultyProfile({...row,year:'2025-26'},[p]),{...row,year:'2025-26'});
});
