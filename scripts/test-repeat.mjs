import assert from 'node:assert';
import { occurrenceOnOrAfter, nextOccurrenceAfter, effectiveStatus, completionPatch } from '../src/lib/daily.ts';
let pass=0; const check=(n,f)=>{f();pass++;console.log('ok -',n)};
// 2026-12-26 is Saturday
check('weekly next Monday',()=>assert.equal(occurrenceOnOrAfter('2026-12-26','weekly',1),'2026-12-28'));
check('weekly same day inclusive, next strictly after',()=>{
  assert.equal(occurrenceOnOrAfter('2026-12-28','weekly',1),'2026-12-28');
  assert.equal(nextOccurrenceAfter('2026-12-28','weekly',1),'2027-01-04');});
check('monthly clamp Feb',()=>{
  assert.equal(occurrenceOnOrAfter('2027-02-01','monthly',null,31),'2027-02-28');
  assert.equal(nextOccurrenceAfter('2027-01-31','monthly',null,31),'2027-02-28');
  assert.equal(nextOccurrenceAfter('2027-02-28','monthly',null,31),'2027-03-31');});
check('monthly same month past day rolls',()=>assert.equal(occurrenceOnOrAfter('2026-12-26','monthly',null,15),'2027-01-15'));
const wk={daily:false,repeat_type:'weekly',repeat_weekday:1,repeat_monthday:null,status:'todo',last_done_date:null,streak:2,times_done:5,due_date:'2026-12-28'};
check('weekly completion sets next due + streak',()=>{
  const p=completionPatch(wk,'2026-12-28'); assert.equal(p.due_date,'2027-01-04'); assert.equal(p.streak,1);});
check('weekly done stays done until next occurrence',()=>{
  const done={...wk,status:'done',last_done_date:'2026-12-28',due_date:'2027-01-04'};
  assert.equal(effectiveStatus(done,'2027-01-03'),'done');
  assert.equal(effectiveStatus(done,'2027-01-04'),'todo');});
check('daily legacy still works',()=>{
  const d={daily:true,status:'done',last_done_date:'2026-12-25',streak:1,times_done:1};
  assert.equal(effectiveStatus(d,'2026-12-26'),'todo');});
console.log(`\n${pass} pass / 0 fail`);
