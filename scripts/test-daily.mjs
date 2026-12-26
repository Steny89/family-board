// Unit tests for daily-task logic. Run: node scripts/test-daily.mjs
import assert from 'node:assert';
import { todayInZone, addDays, effectiveStatus, isDoneToday, completionPatch, reopenPatch } from '../src/lib/daily.ts';

let pass = 0;
const check = (name, fn) => { fn(); pass++; console.log('ok -', name); };

check('todayInZone uses Chicago date, not UTC', () => {
  // 2026-12-27T05:30Z is still Dec 26 in Chicago (CST, UTC-6).
  assert.equal(todayInZone('America/Chicago', new Date('2026-12-27T05:30:00Z')), '2026-12-26');
  assert.equal(todayInZone('America/Chicago', new Date('2026-12-27T07:30:00Z')), '2026-12-27');
});

check('addDays crosses month/year', () => {
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(addDays('2027-01-01', -1), '2026-12-31');
  assert.equal(addDays('2026-02-28', 1), '2026-03-01');
});

const base = { daily: true, status: 'done', last_done_date: '2026-12-25', streak: 4, times_done: 9 };

check('daily done yesterday returns to todo today', () => {
  assert.equal(effectiveStatus(base, '2026-12-26'), 'todo');
  assert.equal(isDoneToday(base, '2026-12-26'), false);
});

check('daily done today stays done', () => {
  const item = { ...base, last_done_date: '2026-12-26' };
  assert.equal(effectiveStatus(item, '2026-12-26'), 'done');
  assert.equal(isDoneToday(item, '2026-12-26'), true);
});

check('non-daily done stays done', () => {
  assert.equal(effectiveStatus({ ...base, daily: false }, '2026-12-26'), 'done');
});

check('completing after yesterday extends streak', () => {
  const p = completionPatch(base, '2026-12-26');
  assert.equal(p.streak, 5);
  assert.equal(p.times_done, 10);
  assert.equal(p.alreadyCounted, false);
});

check('completing after a gap resets streak to 1', () => {
  const p = completionPatch({ ...base, last_done_date: '2026-12-20' }, '2026-12-26');
  assert.equal(p.streak, 1);
  assert.equal(p.times_done, 10);
});

check('completing twice same day does not double-count', () => {
  const p = completionPatch({ ...base, last_done_date: '2026-12-26' }, '2026-12-26');
  assert.equal(p.streak, 4);
  assert.equal(p.times_done, 9);
  assert.equal(p.alreadyCounted, true);
});

check('reopening same day undoes the count', () => {
  const p = reopenPatch({ ...base, last_done_date: '2026-12-26' }, '2026-12-26');
  assert.equal(p.status, 'todo');
  assert.equal(p.streak, 3);
  assert.equal(p.times_done, 8);
  assert.equal(p.undoCounted, true);
});

check('reopening an old completion keeps history', () => {
  const p = reopenPatch(base, '2026-12-26');
  assert.equal(p.streak, 4);
  assert.equal(p.undoCounted, false);
});

console.log(`\n${pass} pass / 0 fail`);
