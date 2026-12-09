import { open } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const MAX_BYTES = 8 * 1024 * 1024;
const MAX_COUNT = 50000;
const ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const validId = x => typeof x === 'string' && ID.test(x);
function requireThat(ok, message) { if (!ok) throw new Error(message); }
function shape(x, fields, where) {
  requireThat(x !== null && typeof x === 'object' && !Array.isArray(x) &&
    Object.keys(x).length === fields.length && fields.every(k => Object.hasOwn(x, k)),
  `${where}: expected fields ${fields.join(', ')}`);
}

// The order in events is the recorded machine-ledger order, not a wall clock.
export function audit(input) {
  shape(input, ['runs', 'events'], 'input');
  const { runs, events } = input;
  requireThat(Array.isArray(runs) && runs.length > 0 && runs.length <= MAX_COUNT, 'invalid runs array');
  requireThat(Array.isArray(events) && events.length <= MAX_COUNT, 'invalid events array');
  const expected = new Map();
  const seenRuns = new Set();
  for (const [i, run] of runs.entries()) {
    shape(run, ['id', 'prefix', 'width', 'first', 'last'], `run ${i + 1}`);
    const { id, prefix, width, first, last } = run;
    requireThat(validId(id) && !seenRuns.has(id), `run ${i + 1}: invalid or duplicate run ID`);
    requireThat(typeof prefix === 'string' && /^[A-Z]{1,16}-$/.test(prefix), `run ${id}: invalid prefix`);
    requireThat(Number.isInteger(width) && width >= 1 && width <= 12 &&
      Number.isSafeInteger(first) && Number.isSafeInteger(last) && first >= 0 && last >= first && last < 10 ** width,
    `run ${id}: invalid width or range`);
    requireThat(expected.size + last - first + 1 <= MAX_COUNT, `run ${id}: authorized serial limit exceeded`);
    seenRuns.add(id);
    for (let n = first; n <= last; n++) {
      const serial = prefix + String(n).padStart(width, '0');
      requireThat(!expected.has(serial), `run ${id}: overlapping authorized serial ${serial}`);
      expected.set(serial, id);
    }
  }

  const recorded = new Map();
  const impressions = new Map();
  const bySerial = new Map();
  const replayedEvents = [];
  const unexpected = [];
  for (const [i, event] of events.entries()) {
    const where = `event ${i + 1}`;
    const type = event?.type;
    const fields = type === 'print' ? ['id', 'type', 'serial', 'impression']
      : type === 'spoil' ? ['id', 'type', 'impression']
      : type === 'reprint' ? ['id', 'type', 'serial', 'impression', 'replaces'] : null;
    requireThat(fields, `${where}: unknown type`);
    shape(event, fields, where);
    const { id, serial, impression, replaces } = event;
    requireThat(validId(id) && validId(impression), `${where}: invalid event or impression ID`);
    const signature = JSON.stringify(fields.map(k => event[k]));
    if (recorded.has(id)) {
      requireThat(recorded.get(id) === signature, `${where}: conflicting reuse of event ID ${id}`);
      replayedEvents.push(id);
      continue;
    }
    recorded.set(id, signature);
    if (type === 'spoil') {
      const old = impressions.get(impression);
      requireThat(old && !old.spoiled, `${where}: spoil must reference a previously usable impression`);
      old.spoiled = true;
      continue;
    }
    requireThat(typeof serial === 'string' && /^[A-Z]{1,16}-[0-9]{1,12}$/.test(serial), `${where}: invalid serial`);
    requireThat(!impressions.has(impression), `${where}: duplicate impression ID ${impression}`);
    if (type === 'reprint') {
      requireThat(validId(replaces), `${where}: invalid replacement reference`);
      const old = impressions.get(replaces);
      requireThat(old?.spoiled && !old.replaced && old.serial === serial,
        `${where}: reprint must replace an unreplaced spoiled impression of the same serial`);
      old.replaced = true;
    }
    const row = { impression, serial, spoiled: false, replaced: false };
    impressions.set(impression, row);
    if (!bySerial.has(serial)) bySerial.set(serial, []);
    bySerial.get(serial).push(row);
    if (!expected.has(serial)) unexpected.push(row);
  }

  const missing = [];
  const duplicates = [];
  const perRun = new Map(runs.map(({ id }) => [id, { expected: 0, usableOnce: 0, missing: 0, duplicate: 0 }]));
  for (const [serial, run] of expected) {
    const stat = perRun.get(run);
    stat.expected++;
    const usable = (bySerial.get(serial) ?? []).filter(x => !x.spoiled).map(x => x.impression);
    if (!usable.length) { stat.missing++; missing.push({ serial, run }); }
    else if (usable.length > 1) { stat.duplicate++; duplicates.push({ serial, run, usable }); }
    else stat.usableOnce++;
  }
  for (const [serial, rows] of bySerial) {
    if (expected.has(serial)) continue;
    const usable = rows.filter(x => !x.spoiled).map(x => x.impression);
    if (usable.length > 1) duplicates.push({ serial, run: null, usable });
  }

  return {
    result: missing.length || duplicates.length || unexpected.length ? 'hold' : 'clear',
    runs: runs.map(({ id }) => ({ id, ...perRun.get(id) })),
    totals: { authorizedSerials: expected.size, physicalImpressions: impressions.size,
      spoiledImpressions: [...impressions.values()].filter(x => x.spoiled).length },
    missing, duplicates,
    unexpected: unexpected.map(({ impression, serial, spoiled }) => ({ impression, serial, spoiled })),
    replayedEvents,
  };
}

async function main(args) {
  if (args.length === 1 && args[0] === '--help') {
    console.log('Usage: node audit.mjs <ledger.json> [--strict]');
    return;
  }
  if (!(args.length === 1 || (args.length === 2 && args[1] === '--strict')) || args[0]?.startsWith('-')) {
    throw new Error('usage: node audit.mjs <ledger.json> [--strict]');
  }
  const file = await open(args[0], 'r');
  let input;
  try {
    const meta = await file.stat();
    requireThat(meta.isFile() && meta.size <= MAX_BYTES, 'input must be a regular file of at most 8 MiB');
    const buffer = Buffer.alloc(MAX_BYTES + 1);
    let read = 0;
    while (read < buffer.length) {
      const { bytesRead } = await file.read(buffer, read, buffer.length - read, read);
      if (!bytesRead) break;
      read += bytesRead;
    }
    requireThat(read <= MAX_BYTES, 'input exceeds 8 MiB');
    input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, read)));
  } finally {
    await file.close();
  }
  const result = audit(input);
  console.log(JSON.stringify(result, null, 2));
  if (args.includes('--strict') && result.result === 'hold') process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch(err => {
    console.error(`label-run-audit: ${err.message}`);
    process.exitCode = 2;
  });
}
