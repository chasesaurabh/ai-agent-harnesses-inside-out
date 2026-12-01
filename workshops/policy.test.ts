import assert from 'node:assert/strict'
import test from 'node:test'
import { assessLoan, competingRule, register, runPolicyWorkshop } from './policy.ts'

test('two pickup dates at one review date have independent, literal answer keys', () => {
  const result = runPolicyWorkshop()
  assert.deepEqual(result.juneReviewedInOctober, {
    decision: 'yes', reason: 'resolved', maxDays: 5, required: ['P20', 'E21'], read: ['P20', 'E21']
  })
  assert.deepEqual(result.septemberReviewedInOctober, {
    decision: 'no', reason: 'resolved', maxDays: 2, required: ['P30'], read: ['P30']
  })
  assert.equal(result.juneOnTheDay.decision, 'no')
  assert.equal(result.juneOnTheDay.maxDays, 3)
})

test('filing day and effective day are inclusive and serve different purposes', () => {
  const loan = (pickup: string, asOf: string) => assessLoan(register, pickup, asOf, 4)
  assert.equal(loan('2031-06-15', '2031-07-09').decision, 'no')
  assert.equal(loan('2031-06-15', '2031-07-10').decision, 'yes')
  assert.equal(loan('2031-08-31', '2031-10-01').maxDays, 5)
  assert.equal(loan('2031-09-01', '2031-10-01').maxDays, 2)
  assert.equal(loan('2031-01-04', '2031-10-01').reason, 'no_applicable_rule')
})

test('lack of evidence and competing authority have different receipts', () => {
  const result = runPolicyWorkshop()
  assert.deepEqual(result.oneBodyOnly.read, [])
  assert.equal(result.oneBodyOnly.reason, 'source_budget')
  assert.equal(result.missingCorrection.reason, 'missing_body')
  assert.deepEqual(result.missingCorrection.read, ['P20'])
  assert.deepEqual(result.conflictingSeptember, {
    decision: 'unknown', reason: 'competing_rules', maxDays: null, required: ['P30', 'P31'], read: []
  })
  assert.equal(assessLoan({ ...register, complete: false }, '2031-09-15', '2031-10-01', 4).reason, 'incomplete_index')
})

test('reordering entries never establishes priority and unrelated corrections stay behind', () => {
  const reversed = { ...register, entries: register.entries.toReversed() }
  assert.deepEqual(assessLoan(reversed, '2031-06-15', '2031-10-01', 5),
    assessLoan(register, '2031-06-15', '2031-10-01', 5))
  assert.equal(assessLoan(reversed, '2031-06-15', '2031-10-01', 5).decision, 'yes')
  assert.equal(assessLoan({ ...register, entries: [competingRule, ...reversed.entries] },
    '2031-09-15', '2031-10-01', 4).reason, 'competing_rules')
})

test('malformed queries, unreadable terms and competing errata do not authorize loans', () => {
  assert.throws(() => assessLoan(register, '2031-02-30', '2031-10-01', 4))
  assert.throws(() => assessLoan(register, '2031-06-15', '2031-10-01', 0))
  assert.throws(() => assessLoan(register, '2031-06-15', '2031-10-01', 4, -1))
  const bad = { ...register, terms: { ...register.terms, E21: 1.5 } }
  assert.equal(assessLoan(bad, '2031-06-15', '2031-10-01', 4).reason, 'invalid_term')
  const extra = { ...register.entries[2], id: 'E22' }
  assert.equal(assessLoan({ ...register, entries: [...register.entries, extra] },
    '2031-06-15', '2031-10-01', 4).reason, 'competing_corrections')
})
