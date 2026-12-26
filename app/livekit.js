// The few LiveKit server calls this app needs: tokens, room control and checking webhooks.
const crypto = require('crypto');
module.exports = function livekit({ key, secret, url }) {
  const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
  const hmac = t => crypto.createHmac('sha256', secret).update(t).digest('base64url');
  function token(claims, minutes) {
    const now = Math.floor(Date.now() / 1000);
    const t = b64({ alg: 'HS256', typ: 'JWT' }) + '.' + b64({ iss: key, nbf: now - 10, exp: now + minutes * 60, ...claims });
    return t + '.' + hmac(t);
  }
  async function api(method, body, video, service = 'RoomService') {
    const r = await fetch(`${url}/twirp/livekit.${service}/${method}`, { method: 'POST', signal: AbortSignal.timeout(5000),
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token({ sub: 'app', video }, 1) }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(`LiveKit ${method}: ${j.msg || r.status}`), { missing: j.code === 'not_found' });
    return j;
  }
  // Every camera and microphone is recorded to its own file; recorder.js merges them after the call
  const filepath = '/out/{room_name}_{track_id}-{time}';
  const get = (o, snake) => o?.[snake] ?? o?.[snake.replace(/_(\w)/g, (_, c) => c.toUpperCase())];
  return {
    // Only used to join: connected callers are kept signed in by LiveKit itself.
    join: (room, identity, name) => token({ sub: identity, name,
      video: { room, roomJoin: true, canPublish: true, canSubscribe: true, canPublishData: false } }, 10),
    // Rooms are never created by joining (auto_create is off), so a deleted room cannot be reopened with an old token.
    open: (room, seconds) => api('CreateRoom', { name: room, empty_timeout: seconds, departure_timeout: seconds, egress: { tracks: { filepath } } }, { roomCreate: true }),
    close: room => api('DeleteRoom', { room }, { roomCreate: true }).catch(e => { if (!e.missing) throw e; }),
    people: room => api('ListParticipants', { room }, { roomAdmin: true, room }).then(r => r.participants || [], e => { if (e.missing) return []; throw e; }),
    // All recordings of a room, running and finished. Times are in nanoseconds.
    recordings: room => api('ListEgress', { room_name: room }, { roomRecord: true }, 'Egress').then(r => (r.items || []).map(e => ({ status: typeof e.status === 'string' ? e.status : 'EGRESS_STARTING',
      track: get(e.track, 'track_id'), files: (get(e, 'file_results') || []).map(f => ({ name: f.filename || '', start: +get(f, 'started_at') || 0 })) }))),
    record: (room, track) => api('StartTrackEgress', { room_name: room, track_id: track, file: { filepath: filepath.replace('{track_id}', track) } }, { roomRecord: true }, 'Egress'),
    webhook(header, body) { // returns the event, or null if LiveKit did not sign it
      const p = String(header || '').replace(/^Bearer /, '').split('.');
      if (p.length !== 3) return null;
      const want = Buffer.from(hmac(p[0] + '.' + p[1])), got = Buffer.from(p[2]);
      if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return null;
      try {
        const c = JSON.parse(Buffer.from(p[1], 'base64url')), now = Date.now() / 1000;
        if (c.iss !== key || !(c.exp > now) || c.sha256 !== crypto.createHash('sha256').update(body).digest('base64')) return null;
        return JSON.parse(body);
      } catch { return null; }
    },
  };
};
