import { createServer } from 'node:http';
import { DomainError } from './domain/errors.mjs';
import {
  candidateGateView,
  candidateView,
  dutyBoatsView,
  groupView,
  onWaterView,
  personTraceView,
  releaseGapsView,
} from './domain/views.mjs';

const json = (res, status, payload) => {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(body);
};

const readBody = (req) => new Promise((resolve, reject) => {
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    if (chunks.length === 0) {
      resolve({});
      return;
    }
    try {
      resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    } catch (error) {
      reject(error);
    }
  });
  req.on('error', reject);
});

/**
 * 调度 HTTP 适配层：无状态路由，状态全部保存在 Schedule 聚合内。
 * 领域规则错误统一 422 + code；未找到 404；其余输入错误 400。
 */
export function createScheduleServer(schedule) {
  return createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const method = req.method;

    try {
      let body = {};
      if (method === 'POST' || method === 'PUT') {
        body = await readBody(req);
      }

      // ---------- 登记类命令 ----------
      if (method === 'POST' && path === '/admin/venues') {
        return json(res, 201, schedule.publishVenue(body));
      }
      if (method === 'POST' && path === '/admin/responders') {
        return json(res, 201, schedule.registerResponder(body));
      }
      if (method === 'POST' && path === '/groups') {
        return json(res, 201, schedule.submitGroup(body));
      }
      if (method === 'POST' && path === '/signals') {
        return json(res, 201, schedule.ingestSignal(body));
      }

      // ---------- 按资源路由 ----------
      const groupMatch = path.match(/^\/groups\/([^/]+)(?:\/(.+))?$/);
      if (groupMatch) {
        const [, groupId, action] = groupMatch;
        if (method === 'GET' && !action) {
          const view = groupView(schedule, groupId);
          return view ? json(res, 200, view) : json(res, 404, { code: 'GROUP_NOT_FOUND' });
        }
        if (method === 'POST' && action === 'check-in') {
          return json(res, 200, schedule.checkIn({ groupId, ...body }));
        }
        if (method === 'POST' && action === 'release') {
          return json(res, 200, schedule.releaseGroup({ groupId }));
        }
        if (method === 'POST' && action === 'reroutes') {
          return json(res, 201,
            schedule.createRerouteCandidate({ groupId, ...body }));
        }
      }

      const candidateMatch = path.match(/^\/reroutes\/([^/]+)(?:\/(.+))?$/);
      if (candidateMatch) {
        const [, candidateId, action] = candidateMatch;
        if (method === 'GET' && !action) {
          const view = candidateView(schedule, candidateId);
          return view ? json(res, 200, view) : json(res, 404, { code: 'CANDIDATE_NOT_FOUND' });
        }
        if (method === 'GET' && action === 'gate') {
          const view = candidateGateView(schedule, candidateId);
          return view ? json(res, 200, view) : json(res, 404, { code: 'CANDIDATE_NOT_FOUND' });
        }
        if (method === 'PUT' && action === 'brief') {
          return json(res, 200,
            schedule.supplementLocalBrief({ candidateId, ...body }));
        }
        if (method === 'POST' && action === 'confirmations') {
          return json(res, 200,
            schedule.confirmReroute({ candidateId, ...body }));
        }
        if (method === 'POST' && action === 'release') {
          return json(res, 200,
            schedule.releaseReroute({ candidateId, ...body }));
        }
        if (method === 'POST' && action === 'recheck-in') {
          return json(res, 200,
            schedule.rerouteRecheckIn({ candidateId, ...body }));
        }
        if (method === 'POST' && action === 'cancel') {
          return json(res, 200,
            schedule.cancelRerouteCandidate({ candidateId, ...body }));
        }
      }

      const responderMatch = path.match(/^\/responders\/([^/]+)\/(divert|restore)$/);
      if (responderMatch && method === 'POST') {
        const [, responderId, action] = responderMatch;
        if (action === 'divert') {
          return json(res, 200,
            schedule.divertResponder({ responderId, ...body }));
        }
        return json(res, 200, schedule.restoreResponder({ responderId }));
      }

      // ---------- 前台查询 ----------
      if (method === 'GET' && path === '/views/on-water') {
        return json(res, 200, onWaterView(schedule, { venueId: url.searchParams.get('venueId') }));
      }
      if (method === 'GET' && path === '/views/duty-boats') {
        return json(res, 200, dutyBoatsView(schedule));
      }
      if (method === 'GET' && path === '/views/release-gaps') {
        return json(res, 200,
          releaseGapsView(schedule, { groupId: url.searchParams.get('groupId') }));
      }
      const personMatch = path.match(/^\/people\/([^/]+)\/trace$/);
      if (personMatch && method === 'GET') {
        return json(res, 200, personTraceView(schedule, decodeURIComponent(personMatch[1])));
      }
      const venueMatch = path.match(/^\/venues\/([^/]+)\/status$/);
      if (venueMatch && method === 'GET') {
        return json(res, 200, schedule.venueStatus(venueMatch[1]));
      }

      return json(res, 404, { code: 'ROUTE_NOT_FOUND', method, path });
    } catch (error) {
      if (error instanceof DomainError) {
        const status = error.code.endsWith('NOT_FOUND') ? 404 : 422;
        return json(res, status, { code: error.code, message: error.message, details: error.details });
      }
      return json(res, 400, { code: 'BAD_REQUEST', message: error.message });
    }
  });
}
