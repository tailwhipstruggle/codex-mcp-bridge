// Ledger: atomic check-and-reserve, including a real cross-process
// race — two child processes hammer the same keys; each key must be
// reserved by exactly one of them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { Ledger } from '../src/server/ledger.mjs';

const dir = mkdtempSync(join(tmpdir(), 'bridge-ledger-'));
const path = join(dir, 'ledger.jsonl');

test('reserve, duplicate, and state transitions', () => {
  const l = new Ledger(path);
  const r1 = l.tryReserve('key-0001', { tool: 't', message_sha256: 'aaa' });
  assert.equal(r1.reserved, true);
  const r2 = l.tryReserve('key-0001', { tool: 't', message_sha256: 'aaa' });
  assert.equal(r2.reserved, false);
  assert.equal(r2.existing.state, 'reserved');
  l.append({ request_id: 'key-0001', tool: 't', message_sha256: 'aaa', state: 'verified' });
  assert.equal(l.byKey().get('key-0001').state, 'verified');
});

test('cross-process race: exactly one winner for a contended key', async () => {
  const racePath = join(dir, 'race.jsonl');
  const goPath = join(dir, 'go');
  const child = join(dir, 'racer.mjs');
  const ledgerUrl = new URL('../src/server/ledger.mjs', import.meta.url).href;
  writeFileSync(child, `
    import { Ledger } from ${JSON.stringify(ledgerUrl)};
    import { existsSync } from 'node:fs';
    while (!existsSync(${JSON.stringify(goPath)})) { /* barrier */ }
    const l = new Ledger(${JSON.stringify(racePath)});
    let wins = 0;
    for (let i = 0; i < 200; i++) {
      if (l.tryReserve('race-key', { tool: 't' }).reserved) wins++;
    }
    console.log(wins);
  `);
  const run = () => new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [child], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve(Number(out.trim())) : reject(new Error(err))));
  });
  const pa = run();
  const pb = run();
  writeFileSync(goPath, 'go');
  const [wa, wb] = await Promise.all([pa, pb]);
  assert.equal(wa + wb, 1, 'exactly one process may win the reservation');
  const reservedLines = readFileSync(racePath, 'utf8').split('\n')
    .filter((ln) => ln.includes('"reserved"'));
  assert.equal(reservedLines.length, 1);
});
