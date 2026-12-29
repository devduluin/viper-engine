import { readFileSync } from 'node:fs';

const attempts = readFileSync(process.argv[2], 'utf8').trim().split('\n').map(JSON.parse);
const key = row => [row.group, row.i, row.rep, row.candidate].join(':');
const valid = new Map(attempts.filter(x => !x.error).map(x => [key(x), x]));
const complete = [...valid.values()].filter(x => valid.has(key({ ...x, candidate: !x.candidate })));
const sum = (a, k) => a.reduce((n, r) => n + Number(r[k] ?? 0), 0);
function p95(a) {
  const sorted = a.map(r => r.ms).sort((x,y) => x - y);
  return sorted[Math.ceil(.95 * sorted.length) - 1];
}
function summary(group, candidate) {
  const a = complete.filter(r => r.group === group && r.candidate === candidate);
  const successful = a.filter(x => x.pass);
  const consistent = [...new Set(a.map(x => x.i))].filter(i => successful.filter(r => r.i === i).length === 3);
  return { group, candidate, n: a.length, pass: successful.length, all3: consistent.length,
    savedTags: a.filter(r => /\bSAVED\**[.!\s]*$/.test(r.answer)).length, saved: sum(a, 'saved'),
    repeatedWrites: a.filter(r => r.writes > 1).length, hostFinal: sum(a, 'hostFinal'),
    tools: sum(a, 'tools'), calls: sum(a, 'calls'), tokens: sum(a, 'tokens'),
    p95ms: a.some(x => x.replay) ? null : p95(a) };
}
const groups = [...new Set(complete.map(x => x.group))].sort();
const rows = groups.flatMap(g => [summary(g, false), summary(g, true)]);
const errors = attempts.filter(r => r.error).length;
console.log(JSON.stringify({ model: attempts[0].model, attempts: attempts.length, errors, pairedRows: complete.length, rows }, null, 2));

