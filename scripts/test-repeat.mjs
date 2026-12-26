import assert from 'node:assert';
import { occurrenceOnOrAfter, nextOccurrenceAfter, effectiveStatus, completionPatch, repeatLabel, repeatWeekdaysOf, maxWeeklyGap } from '../src/lib/daily.ts';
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
// Multi-day weekly: Sun/Wed/Fri = [0,3,5]. 2026-12-26 Sat, 27 Sun, 30 Wed, 2027-01-01 Fri.
check('multi-day occurrence on/after picks soonest selected day',()=>{
  assert.equal(occurrenceOnOrAfter('2026-12-26','weekly',[0,3,5]),'2026-12-27');
  assert.equal(occurrenceOnOrAfter('2026-12-27','weekly',[0,3,5]),'2026-12-27');
  assert.equal(occurrenceOnOrAfter('2026-12-28','weekly',[0,3,5]),'2026-12-30');
  assert.equal(occurrenceOnOrAfter('2026-12-31','weekly',[0,3,5]),'2027-01-01');});
check('multi-day next strictly after cycles Sun->Wed->Fri->Sun',()=>{
  assert.equal(nextOccurrenceAfter('2026-12-27','weekly',[0,3,5]),'2026-12-30');
  assert.equal(nextOccurrenceAfter('2026-12-30','weekly',[0,3,5]),'2027-01-01');
  assert.equal(nextOccurrenceAfter('2027-01-01','weekly',[0,3,5]),'2027-01-03');});
check('multi-day unsorted/duplicates normalize',()=>{
  assert.equal(occurrenceOnOrAfter('2026-12-26','weekly',[5,0,3,0]),'2026-12-27');
  assert.deepEqual(repeatWeekdaysOf({repeat_weekdays:[5,0,3,3]}),[0,3,5]);
  assert.deepEqual(repeatWeekdaysOf({repeat_weekday:2}),[2]);
  assert.deepEqual(repeatWeekdaysOf({repeat_weekdays:[],repeat_weekday:4}),[4]);});
const multi={daily:false,repeat_type:'weekly',repeat_weekday:0,repeat_weekdays:[0,3,5],repeat_monthday:null,status:'todo',last_done_date:'2026-12-25',streak:3,times_done:9,due_date:'2026-12-27'};
check('multi-day completion sets next selected day + streak within gap',()=>{
  const p=completionPatch(multi,'2026-12-27');
  assert.equal(p.due_date,'2026-12-30'); assert.equal(p.streak,4);});
check('multi-day streak breaks after long gap, tolerance is max gap + 3',()=>{
  assert.equal(maxWeeklyGap([0,3,5]),3);
  assert.equal(maxWeeklyGap([1]),7);
  const late=completionPatch({...multi,last_done_date:'2026-12-18'},'2026-12-27');
  assert.equal(late.streak,1);});
check('multi-day label and done-until-next',()=>{
  assert.equal(repeatLabel(multi),'weekly · Sun/Wed/Fri');
  assert.equal(repeatLabel(wk),'weekly · Mondays');
  const done={...multi,status:'done',last_done_date:'2026-12-27',due_date:'2026-12-30'};
  assert.equal(effectiveStatus(done,'2026-12-29'),'done');
  assert.equal(effectiveStatus(done,'2026-12-30'),'todo');});
console.log(`\n${pass} pass / 0 fail`);
