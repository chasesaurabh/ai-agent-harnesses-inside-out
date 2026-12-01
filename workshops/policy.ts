// Fictional, desk-certified index for one field of one equipment class.
// Dates are local civil dates. Each revision has an inclusive effective start.
export type Entry = {
  id: string
  filed: string
  effective: string
  kind: 'rule' | 'erratum'
  target?: string
}

export type Register = {
  complete: boolean
  entries: readonly Entry[]
  terms: Readonly<Record<string, number | undefined>>
}

export const register: Register = {
  complete: true,
  entries: [
    { id: 'P10', kind: 'rule', filed: '2031-01-02', effective: '2031-01-05' },
    { id: 'P20', kind: 'rule', filed: '2031-04-20', effective: '2031-05-01', target: 'P10' },
    { id: 'E21', kind: 'erratum', filed: '2031-07-10', effective: '2031-05-01', target: 'P20' },
    { id: 'P30', kind: 'rule', filed: '2031-08-20', effective: '2031-09-01', target: 'P20' }
  ],
  terms: { P10: 7, P20: 3, E21: 5, P30: 2 }
}

function validDay(day: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false
  const time = Date.parse(day + 'T00:00:00Z')
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === day
}

type Result = {
  decision: 'yes' | 'no' | 'unknown'
  reason: string
  maxDays: number | null
  required: string[]
  read: string[]
}

export function assessLoan(
  catalog: Register, pickup: string, asOf: string, days: number, budget = 2
): Result {
  if (!validDay(pickup) || !validDay(asOf) || !Number.isSafeInteger(days) ||
      days < 1 || !Number.isSafeInteger(budget) || budget < 0) {
    throw Error('Invalid date, duration or source budget')
  }
  const unknown = (reason: string, required: string[] = [], read: string[] = []): Result =>
    ({ decision: 'unknown', reason, maxDays: null, required, read })
  if (!catalog.complete) return unknown('incomplete_index')

  const visible = catalog.entries.filter(e => e.filed <= asOf && e.effective <= pickup)
  const rules = visible.filter(e => e.kind === 'rule')
  const superseded = new Set(rules.map(e => e.target))
  const current = rules.filter(e => !superseded.has(e.id))
  if (!current.length) return unknown('no_applicable_rule')
  if (current.length > 1) {
    return unknown('competing_rules', current.map(e => e.id).sort())
  }
  const rule = current[0]
  const corrections = visible.filter(e => e.kind === 'erratum' && e.target === rule.id)
  const required = [rule.id, ...corrections.map(e => e.id).sort()]
  if (corrections.length > 1) return unknown('competing_corrections', required)
  if (required.length > budget) return unknown('source_budget', required)
  const read: string[] = []
  let maxDays = 0
  for (const id of required) {
    const value = catalog.terms[id]
    if (value === undefined) return unknown('missing_body', required, read)
    read.push(id)
    if (!Number.isSafeInteger(value) || value < 1) return unknown('invalid_term', required, read)
    maxDays = value
  }
  return { decision: days <= maxDays ? 'yes' : 'no', reason: 'resolved', maxDays, required, read }
}

export const competingRule: Entry = {
  id: 'P31', kind: 'rule', filed: '2031-08-25', effective: '2031-09-01', target: 'P20'
}

export function runPolicyWorkshop() {
  const june = '2031-06-15'
  const september = '2031-09-15'
  const review = '2031-10-01'
  const contested = {
    ...register, entries: [...register.entries, competingRule], terms: { ...register.terms, P31: 6 }
  }
  return {
    juneOnTheDay: assessLoan(register, june, june, 4),
    juneReviewedInOctober: assessLoan(register, june, review, 4),
    septemberReviewedInOctober: assessLoan(register, september, review, 4),
    oneBodyOnly: assessLoan(register, june, review, 4, 1),
    missingCorrection: assessLoan({ ...register, terms: { ...register.terms, E21: undefined } }, june, review, 4),
    conflictingSeptember: assessLoan(contested, september, review, 4)
  }
}
