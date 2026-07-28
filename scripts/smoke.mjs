#!/usr/bin/env node
/**
 * End-to-end smoke test for Nexus AI OS.
 *
 * Usage:
 *   node scripts/smoke.mjs                      # boots `wrangler dev` locally and tests it
 *   node scripts/smoke.mjs https://example.com  # tests an already-deployed origin
 *
 * Exits non-zero on the first failed assertion so it can gate CI and deploys.
 */

import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

const target = process.argv[2];
const PORT = Number(process.env.SMOKE_PORT ?? 8787);
const BOOT_TIMEOUT_MS = 90_000;

let failures = 0;
let checks = 0;

function check(name, condition, detail = '') {
  checks++;
  if (condition) {
    console.log(`  PASS  ${name}`);
  } else {
    failures++;
    console.error(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

async function request(base, path, init = {}) {
  const headers = { ...(init.headers ?? {}) };
  if (init.body && !headers['content-type']) headers['content-type'] = 'application/json';
  const response = await fetch(`${base}${path}`, { ...init, headers });
  const text = await response.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = { raw: text };
  }
  return { status: response.status, body, headers: response.headers };
}

async function waitForReady(base) {
  const deadline = Date.now() + BOOT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/health`);
      if (res.ok) return true;
    } catch {
      // server not listening yet
    }
    await sleep(750);
  }
  return false;
}

async function runSuite(base) {
  console.log(`\nSmoke testing ${base}\n`);

  const root = await request(base, '/');
  check('GET / returns 200', root.status === 200, `status ${root.status}`);
  check('GET / identifies the OS', root.body?.data?.name === 'Nexus AI OS');

  const health = await request(base, '/health');
  check('GET /health returns 200', health.status === 200, `status ${health.status}`);
  check('GET /health reports healthy', health.body?.data?.status === 'healthy');
  check('GET /health reports capabilities', (health.body?.data?.capabilities ?? 0) > 0);

  const v1 = await request(base, '/api/v1');
  check('GET /api/v1 returns 200', v1.status === 200, `status ${v1.status}`);

  const caps = await request(base, '/api/v1/capabilities');
  check('GET /api/v1/capabilities returns 200', caps.status === 200, `status ${caps.status}`);
  check('capability registry is populated', (caps.body?.data?.count ?? 0) >= 8);

  const summarize = await request(base, '/api/v1/syscall', {
    method: 'POST',
    body: JSON.stringify({
      capability: 'text.summarize',
      input: {
        text:
          'The kernel schedules processes. Each process runs a capability under a deadline. ' +
          'The scheduler bounds concurrency so the isolate stays responsive. ' +
          'Failures are recorded as auditable events.',
        maxSentences: 2,
      },
    }),
  });
  check('POST /api/v1/syscall returns 201', summarize.status === 201, `status ${summarize.status}`);
  check('syscall process succeeded', summarize.body?.data?.state === 'succeeded');
  check('summary is non-empty', typeof summarize.body?.data?.result?.summary === 'string' && summarize.body.data.result.summary.length > 0);

  const processId = summarize.body?.data?.id;
  if (processId) {
    const read = await request(base, `/api/v1/processes/${processId}`);
    check('GET /api/v1/processes/:id returns 200', read.status === 200, `status ${read.status}`);
    check('process record round-trips', read.body?.data?.id === processId);
  } else {
    check('process id was returned', false);
  }

  const list = await request(base, '/api/v1/processes');
  check('GET /api/v1/processes returns 200', list.status === 200, `status ${list.status}`);

  const sentiment = await request(base, '/api/v1/capabilities/text.sentiment/invoke', {
    method: 'POST',
    body: JSON.stringify({ text: 'this release is excellent and the performance is fantastic' }),
  });
  check('capability invoke alias returns 200', sentiment.status === 200, `status ${sentiment.status}`);
  check('sentiment is positive', sentiment.body?.data?.result?.label === 'positive');

  const events = await request(base, '/api/v1/events');
  check('GET /api/v1/events returns 200', events.status === 200, `status ${events.status}`);

  const metrics = await request(base, '/api/v1/system/metrics');
  check('GET /api/v1/system/metrics returns 200', metrics.status === 200, `status ${metrics.status}`);

  const missing = await request(base, '/this/route/does/not/exist');
  check('unknown route returns structured 404', missing.status === 404, `status ${missing.status}`);
  check('404 payload carries an error code', missing.body?.error?.code === 'E_NOT_FOUND');

  const badMethod = await request(base, '/api/v1/syscall');
  check('wrong method returns 405', badMethod.status === 405, `status ${badMethod.status}`);

  const badJson = await request(base, '/api/v1/syscall', { method: 'POST', body: '{oops' });
  check('malformed JSON returns 400', badJson.status === 400, `status ${badJson.status}`);

  const denied = await request(base, '/api/v1/syscall', {
    method: 'POST',
    body: JSON.stringify({ capability: 'system.sleep', input: { durationMs: 5 } }),
  });
  check('privileged capability is denied anonymously', denied.status === 403, `status ${denied.status}`);

  // ---- Phase 3: memory / pipelines / agents --------------------------------

  const memoryDenied = await request(base, '/api/v1/memory', {
    method: 'POST',
    body: JSON.stringify({ namespace: 'smoke', key: 'k', value: { v: 1 } }),
  });
  check('memory writes require a key (403 anonymous)', memoryDenied.status === 403, `status ${memoryDenied.status}`);

  const memorySearch = await request(base, '/api/v1/memory/smoke-empty/search');
  check('memory search route reachable', memorySearch.status === 200, `status ${memorySearch.status}`);
  check('memory search returns a structured result', memorySearch.body?.data?.count === 0);

  const pipeline = await request(base, '/api/v1/pipelines', {
    method: 'POST',
    body: JSON.stringify({
      name: 'smoke-chain',
      steps: [
        { id: 'h1', capability: 'system.hash', input: { value: 'smoke' } },
        { id: 'h2', capability: 'system.hash', input: { value: '{{ steps.h1.result.digest }}' } },
      ],
    }),
  });
  check('POST /api/v1/pipelines returns 200', pipeline.status === 200, `status ${pipeline.status}`);
  check('pipeline reaches succeeded', pipeline.body?.data?.state === 'succeeded');
  check(
    'pipeline template chaining produced digests',
    typeof pipeline.body?.data?.steps?.[0]?.result?.digest === 'string' &&
      typeof pipeline.body?.data?.steps?.[1]?.result?.digest === 'string' &&
      pipeline.body.data.steps[0].result.digest !== pipeline.body.data.steps[1].result.digest,
  );

  const pipelineId = pipeline.body?.data?.id;
  if (pipelineId) {
    const run = await request(base, `/api/v1/pipelines/${pipelineId}`);
    check('pipeline run record round-trips', run.status === 200 && run.body?.data?.id === pipelineId);
  } else {
    check('pipeline id was returned', false);
  }

  const agentDenied = await request(base, '/api/v1/agents', {
    method: 'POST',
    body: JSON.stringify({ goal: 'smoke', steps: [{ id: 'e', capability: 'system.echo' }] }),
  });
  check('agent spawn requires a key (403 anonymous)', agentDenied.status === 403, `status ${agentDenied.status}`);

  const agents = await request(base, '/api/v1/agents');
  check('GET /api/v1/agents returns 200', agents.status === 200, `status ${agents.status}`);

  const missingAgent = await request(base, '/api/v1/agents/agent_missing');
  check('unknown agent returns structured 404', missingAgent.status === 404 && missingAgent.body?.error?.code === 'E_NOT_FOUND');
}

async function main() {
  if (target) {
    const base = target.replace(/\/$/, '');
    const ready = await waitForReady(base);
    if (!ready) {
      console.error(`Target ${base} did not become healthy in time`);
      process.exit(1);
    }
    await runSuite(base);
  } else {
    const base = `http://127.0.0.1:${PORT}`;
    console.log('Booting wrangler dev for the smoke suite...');
    const child = spawn(
      'npx',
      ['wrangler', 'dev', '--port', String(PORT), '--local', '--ip', '127.0.0.1', '--env', ''],
      { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } },
    );
    child.stdout.on('data', (d) => process.stdout.write(`  [dev] ${d}`));
    child.stderr.on('data', (d) => process.stderr.write(`  [dev] ${d}`));

    try {
      const ready = await waitForReady(base);
      if (!ready) {
        console.error('wrangler dev did not become healthy in time');
        child.kill('SIGKILL');
        process.exit(1);
      }
      await runSuite(base);
    } finally {
      child.kill('SIGKILL');
    }
  }

  console.log(`\n${checks - failures}/${checks} checks passed`);
  if (failures > 0) {
    console.error(`${failures} check(s) failed`);
    process.exit(1);
  }
  console.log('Smoke suite passed.\n');
  process.exit(0);
}

main().catch((err) => {
  console.error('Smoke suite crashed:', err);
  process.exit(1);
});
