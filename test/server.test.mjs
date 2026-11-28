import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { Schedule } from '../lib/domain/schedule.mjs';
import { createScheduleServer } from '../lib/server.mjs';

const start = (schedule) => new Promise((resolve) => {
  const server = createScheduleServer(schedule);
  server.listen(0, () => resolve(server));
});

const call = async (base, method, path, body) => {
  const response = await fetch(base + path, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const payload = await response.json();
  return { status: response.status, payload };
};

test('HTTP 后端串联登记、签到、封航与前台查询', async () => {
  const schedule = new Schedule();
  const server = await start(schedule);
  after(() => server.close());
  const base = `http://localhost:${server.address().port}`;

  let res = await call(base, 'POST', '/admin/venues', {
    id: 'V-7', zone: '湾东', sector: 'east-in', capacity: 16,
    allowedClasses: ['公开'], allowedActivities: ['桨板绕标'],
  });
  assert.equal(res.status, 201);
  await call(base, 'POST', '/admin/venues', {
    id: 'V-8', zone: '湾东', sector: 'east-out', capacity: 14,
    allowedClasses: ['公开'], allowedActivities: ['桨板绕标'],
  });
  await call(base, 'POST', '/admin/responders', {
    id: 'D7', seats: 14, sectors: ['east-in', 'east-out'], handoffArea: '湾东',
  });

  res = await call(base, 'POST', '/groups', {
    id: 'R-8', className: '公开', brief: 'V-7:v1', venueId: 'V-7',
    personKeys: ['P-1', 'P-2', 'P-3'],
  });
  assert.equal(res.status, 201);

  res = await call(base, 'POST', '/groups/R-8/check-in', { personKeys: ['P-1', 'P-2', 'P-3'] });
  assert.equal(res.status, 200);
  res = await call(base, 'POST', '/groups/R-8/release');
  assert.equal(res.status, 200);

  res = await call(base, 'POST', '/signals', {
    id: 'SIG-7', kind: '封航', venue: 'V-7', effectiveAt: '2026-12-05T10:03+08:00',
  });
  assert.equal(res.status, 201);

  res = await call(base, 'GET', '/views/on-water');
  assert.equal(res.status, 200);
  assert.equal(res.payload[0].onWaterCount, 3);

  res = await call(base, 'GET', '/groups/R-8');
  assert.equal(res.status, 200);
  assert.equal(res.payload.venueStatus.closed, true);

  res = await call(base, 'GET', '/views/release-gaps');
  assert.equal(res.status, 200);
  assert.ok(Array.isArray(res.payload));

  res = await call(base, 'GET', '/people/P-1/trace');
  assert.equal(res.status, 200);
  assert.equal(res.payload.sessions.length, 1);

  res = await call(base, 'GET', '/venues/V-7/status');
  assert.equal(res.status, 200);
  assert.equal(res.payload.closed, true);
});

test('领域规则错误返回 422 与稳定 code，未找到返回 404', async () => {
  const schedule = new Schedule();
  const server = await start(schedule);
  after(() => server.close());
  const base = `http://localhost:${server.address().port}`;

  let res = await call(base, 'POST', '/groups/R-X/check-in', { personKeys: [] });
  assert.equal(res.status, 404);
  assert.equal(res.payload.code, 'GROUP_NOT_FOUND');

  await call(base, 'POST', '/admin/venues', {
    id: 'V-7', zone: '湾东', sector: 'east-in', capacity: 16,
  });
  res = await call(base, 'POST', '/groups', {
    id: 'R-1', className: '公开', brief: 'V-7:v1', venueId: 'V-7', personKeys: ['P-1'],
  });
  res = await call(base, 'POST', '/groups/R-1/check-in', { personKeys: ['P-9'] });
  assert.equal(res.status, 422);
  assert.equal(res.payload.code, 'PERSON_NOT_ON_ROSTER');

  res = await call(base, 'GET', '/no-such-route');
  assert.equal(res.status, 404);
  assert.equal(res.payload.code, 'ROUTE_NOT_FOUND');
});
