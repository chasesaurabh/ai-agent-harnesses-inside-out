import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { reserveEvidence } from '../research/evidence.ts'

async function directory(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'harness-evidence-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

test('two writers cannot reserve the same output or publish over existing evidence', async t => {
  const file = join(await directory(t), 'record.json')
  const attempts = await Promise.allSettled([
    reserveEvidence(file, { model: 'one' }, 1), reserveEvidence(file, { model: 'two' }, 1),
  ])
  const winners = attempts.filter(r => r.status === 'fulfilled')
  assert.equal(winners.length, 1)
  const evidence = winners[0].value
  await assert.rejects(evidence.finish({}), /0 of 1/)
  await evidence.trial({ number: 123 })
  await writeFile(file, 'independent evidence', { flag: 'wx' })
  await assert.rejects(evidence.finish({}), { code: 'EEXIST' })
  assert.equal(await readFile(file, 'utf8'), 'independent evidence')
  const journal = await readFile(file + '.partial.jsonl', 'utf8')
  assert.deepEqual(JSON.parse(journal.trimEnd().split('\n')[1]), { kind: 'trial', number: 1, data: { number: 123 } })
})

for (const mode of ['context', 'booking'] as const) {
  test(`${mode} stops before HTTP on a collision and preserves a completed trial after interruption`, { timeout: 20000 }, async t => {
    const dir = await directory(t)
    const output = join(dir, mode === 'context' ? 'context-results.json' : 'booking.json')
    const args = mode === 'context' ? ['research/context.ts', 'live', dir]
      : ['providers/cli.ts', 'live', 'qwen', 'synthetic-fixture', '--out', output]
    let calls = 0
    let generation = 0
    let interrupt: () => void = () => {}
    const server = createServer(async (request, response) => {
      calls++
      let body = ''
      for await (const chunk of request) body += chunk
      if (request.url === '/tokenize') {
        response.end(JSON.stringify({ count: body.includes('[LOG-55]') ? 1000 : 100 }))
        return
      }
      generation++
      // The context study has an extra accounting call before its first trial.
      if (generation === (mode === 'context' ? 3 : 2)) {
        interrupt()
        response.end()
        return
      }
      if (mode === 'booking') {
        response.writeHead(503)
        response.end('Simulated unavailable provider')
      } else {
        response.end(JSON.stringify({
          choices: [{ message: { content: '{}' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 100, completion_tokens: 1 },
        }))
      }
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => { server.closeAllConnections(); server.close() })
    const address = server.address()
    assert.ok(address && typeof address === 'object')
    const env = { ...process.env, HARNESS_MODEL_URL: 'http://127.0.0.1:' + address.port }
    const run = () => spawn(process.execPath, args, { env, stdio: 'ignore', windowsHide: true })

    await writeFile(output, 'original')
    assert.notEqual((await once(run(), 'exit'))[0], 0)
    assert.equal(calls, 0)
    assert.equal(await readFile(output, 'utf8'), 'original')
    await rm(output)

    const child = run()
    t.after(() => { if (child.exitCode === null && !child.killed) child.kill() })
    interrupt = () => { child.kill('SIGKILL') }
    await once(child, 'exit')
    assert.ok(child.killed, 'The real process reached the planned interruption.')
    await assert.rejects(readFile(output), { code: 'ENOENT' })
    const partial = await readFile(output + '.partial.jsonl', 'utf8')
    const entries = partial.trimEnd().split('\n').map(s => JSON.parse(s))
    assert.equal(entries[0].expectedTrials, mode === 'context' ? 85 : 4)
    const records = entries.filter(r => r.kind === 'trial')
    assert.equal(records.length, 1)
    assert.equal(records[0].number, 1)
    if (mode === 'context') {
      assert.equal(records[0].data.scheduledOrder, 1)
      assert.ok(entries.find(r => r.kind === 'setup').data.accounting)
    } else {
      assert.equal(records[0].data.id, 'choice-1')
      assert.equal(records[0].data.trial.complete, false)
    }
    const beforeRetry = calls
    assert.notEqual((await once(run(), 'exit'))[0], 0)
    assert.equal(calls, beforeRetry)
    assert.equal(await readFile(output + '.partial.jsonl', 'utf8'), partial)
    if (mode === 'context') {
      const next = join(dir, 'repeat')
      const repeat = spawn(process.execPath, ['research/context.ts', 'live', next], { env, stdio: 'ignore', windowsHide: true })
      assert.equal((await once(repeat, 'exit'))[0], 0)
      const result = JSON.parse(await readFile(join(next, 'context-results.json'), 'utf8'))
      assert.equal(result.trials.length, 85)
      assert.equal(result.summary.length, 17)
      assert.equal(await readFile(output + '.partial.jsonl', 'utf8'), partial)
    }
  })
}

test('a completed scripted booking batch publishes a normal JSON archive', async t => {
  const output = join(await directory(t), 'result.json')
  const child = spawn(process.execPath, ['providers/cli.ts', 'scripted', '--out', output], { stdio: 'ignore', windowsHide: true })
  assert.equal((await once(child, 'exit'))[0], 0)
  const archive = JSON.parse(await readFile(output, 'utf8'))
  assert.equal(archive.runs.length, 4)
  assert.equal(archive.mode, 'scripted')
  await assert.rejects(readFile(output + '.partial.jsonl'), { code: 'ENOENT' })
})

test('a Codex startup failure leaves a failed assignment in the journal', { timeout: 15000 }, async t => {
  const dir = await directory(t)
  const output = join(dir, 'recording.json')
  const child = spawn(process.execPath, ['codex-lab/cli.ts', 'synthetic-fixture', output], {
    env: { ...process.env, CODEX_EXECUTABLE: join(dir, 'missing-executable') },
    stdio: 'ignore', windowsHide: true,
  })
  assert.notEqual((await once(child, 'exit'))[0], 0)
  await assert.rejects(readFile(output), { code: 'ENOENT' })
  const journal = (await readFile(output + '.partial.jsonl', 'utf8')).trimEnd().split('\n').map(s => JSON.parse(s))
  assert.equal(journal[0].expectedTrials, 4)
  assert.equal(journal.length, 2)
  assert.equal(journal[1].data.trial.failure, 'transport_or_protocol_error')
})
