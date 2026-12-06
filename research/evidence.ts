import { randomUUID } from 'node:crypto'
import { appendFile, link, lstat, mkdir, unlink, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

/** Reserve one output name and durably journal each completed trial before starting the next. */
export async function reserveEvidence(output: string, description: object, expectedTrials: number) {
  const journal = output + '.partial.jsonl'
  await mkdir(dirname(output), { recursive: true })
  const line = (record: object) => JSON.stringify(record) + '\n'
  await writeFile(journal, line({ kind: 'start', expectedTrials, description }), { flag: 'wx', flush: true })
  // Check the final name while owning the reservation, including after a competing writer finished.
  const existing = await lstat(output).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  if (existing) {
    await unlink(journal)
    throw Error(`Evidence already exists at ${output}. Choose a fresh output name.`)
  }
  let count = 0
  return {
    async setup(data: object) {
      await appendFile(journal, line({ kind: 'setup', data }), { flush: true })
    },
    async trial(data: object) {
      if (count >= expectedTrials) throw Error('Too many trials for this evidence file.')
      await appendFile(journal, line({ kind: 'trial', number: count + 1, data }), { flush: true })
      count++
    },
    async finish(result: object) {
      if (count !== expectedTrials) throw Error(`Only ${count} of ${expectedTrials} trials are recorded.`)
      const staged = output + '.' + randomUUID() + '.tmp'
      await writeFile(staged, JSON.stringify(result, null, 2) + '\n', { flag: 'wx', flush: true })
      try {
        // Publish complete bytes in one operation. A competing final file must never be replaced.
        await link(staged, output)
      } finally {
        await unlink(staged)
      }
      await unlink(journal)
    },
  }
}
