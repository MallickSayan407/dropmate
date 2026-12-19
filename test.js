// End-to-end smoke test: node test.js (runs without API keys; LLM calls are faked)
const tmp = require('os').tmpdir(), t = Date.now();
process.env.DB_FILE = `${tmp}/dropmate-${t}.json`; process.env.UPLOAD_DIR = `${tmp}/up-${t}`; process.env.ADMIN_EMAIL = 'admin@x.com'; process.env.TRUST_PROXY = '1';
const server = require('./server'), docs = require('./agents/documents'), assert = require('assert');
(async () => {
  // ---- document agent decision logic with a fake Claude ----
  const u = { name: 'Ravi Kumar' }, base = { user: u, docType: 'PAN', number: 'ABCDE1234F', mime: 'image/png', buf: Buffer.from('x') };
  const good = { detected_type: 'Permanent Account Number card', number_visible: 'ABCDE1234F', name_on_document: 'RAVI KUMAR', legible: true, government_issued: true, screen_or_photocopy: false, tampering_signs: [], confidence: 0.95 };
  const run = (o) => docs.review({ ...base, llm: { json: async () => o } });
  assert.equal((await run(good)).verdict, 'approve');
  assert.equal((await run({ ...good, legible: false })).verdict, 'reject');
  assert.equal((await run({ ...good, detected_type: 'Library card' })).verdict, 'reject');
  assert.equal((await run({ ...good, tampering_signs: ['font mismatch'] })).verdict, 'review');
  assert.equal((await run({ ...good, number_visible: 'ZZZZZ9999Z' })).verdict, 'review');
  assert.equal((await run({ ...good, name_on_document: 'PRIYA SHARMA' })).verdict, 'review');
  assert.equal((await docs.review({ ...base, llm: { json: async () => null } })).verdict, 'review', 'no AI => human review');
  assert.equal(docs.validate('Aadhaar', '234567890123').ok, false, 'bad Verhoeff checksum');

  await new Promise((r) => server.listen(0, r));
  const base_ = 'http://localhost:' + server.address().port + '/api', IP = {};
  const call = async (p, m = 'GET', b, tk, ip) => { const r = await fetch(base_ + p, { method: m, headers: { 'Content-Type': 'application/json', 'x-forwarded-for': ip || IP[tk] || '10.0.0.9', ...(tk ? { Authorization: 'Bearer ' + tk } : {}) }, body: b ? JSON.stringify(b) : undefined }); return { s: r.status, d: await r.json() }; };
  const reg = async (role, name, email, ip) => { const d = (await call('/register', 'POST', { role, name, email, password: 'secret1' }, null, ip)).d; if (d.token) IP[d.token] = ip; return d; };
  const co = await reg('company', 'Blinkish', 'c@x.com', '10.0.0.1'), p1 = await reg('partner', 'Ravi Kumar', 'p1@x.com', '10.0.0.2'), p2 = await reg('partner', 'Asha Rao', 'p2@x.com', '10.0.0.3');
  const admin = await reg('company', 'Boss', 'admin@x.com', '10.0.0.4'); assert.equal(admin.user.role, 'admin');
  await call('/wallet/topup', 'POST', { amount: 500 }, co.token);
  assert.equal((await call('/jobs', 'POST', JOB(), co.token)).s, 403, 'unverified company blocked');

  // ---- KYC: format checks, duplicate detection, background AI review ----
  const png = 'data:image/png;base64,iVBORw0KGgo=', kyc = (tk, docType, docNumber) => call('/kyc', 'POST', { docType, docNumber, file: png }, tk);
  let aad = '23456789012'; for (let d = 0; d < 10; d++) if (docs.verhoeffOk(aad + d)) { aad += d; break; }
  assert.equal((await kyc(p1.token, 'PAN', '123')).s, 400, 'bad PAN format rejected instantly');
  assert.equal((await kyc(co.token, 'GST Certificate', '27ABCDE1234F1Z5')).s, 200);
  assert.equal((await kyc(p1.token, 'Aadhaar', aad)).s, 200);
  assert.equal((await kyc(p2.token, 'Aadhaar', aad)).s, 409, 'same document on a second account');
  assert.equal((await kyc(p2.token, 'PAN', 'ABCDE1234F')).s, 200);
  let pend; for (let i = 0; i < 20; i++) { pend = (await call('/admin/kyc', 'GET', null, admin.token)).d.items; if (pend.length === 3 && pend.every((x) => x.ai)) break; await new Promise((r) => setTimeout(r, 50)); }
  assert.equal(pend.length, 3); assert.ok(pend.every((x) => x.ai.verdict === 'review' && x.ai.source === 'rules'));
  assert.equal((await call('/admin/agents', 'GET', null, admin.token)).d.llm, false);
  for (const i of pend) await call('/admin/kyc/' + i.id, 'POST', { decision: 'approve' }, admin.token);

  // ---- dispatch coach ----
  const job1 = (await call('/jobs', 'POST', JOB(), co.token)).d.job;
  assert.equal((await call('/jobs', 'POST', { ...JOB(), item: 'Parcel', payout: 40, pickup: pt('Far store', 12.99, 77.62) }, co.token)).s, 200);
  const adv = (await call('/agent/advice?lat=12.97&lng=77.59', 'GET', null, p1.token)).d;
  assert.equal(adv.ranked.length, 2); assert.equal(adv.ranked[0].id, job1.id); assert.ok(adv.ranked[0].best && adv.ranked[0].perHour > adv.ranked[1].perHour); assert.equal(adv.ranked[0].receiverToken, undefined);
  assert.equal((await call('/agent/advice?lat=28.6&lng=77.2', 'GET', null, p1.token)).d.hotspot.includes('open job'), true);

  // ---- normal delivery passes the security agent ----
  await call(`/jobs/${job1.id}/accept`, 'POST', {}, p1.token); await call(`/jobs/${job1.id}/status`, 'POST', { status: 'picked_up' }, p1.token);
  await call('/location', 'POST', { lat: 12.98, lng: 77.6 }, p1.token);
  const ok = await call(`/jobs/${job1.id}/status`, 'POST', { status: 'delivered' }, p1.token); assert.equal(ok.d.user.wallet, 90);
  assert.equal((await call(`/public/${job1.receiverToken}/feedback`, 'POST', { rating: 3, tip: 50 }, null, '10.0.0.8')).d.tipHeld, false);
  assert.equal((await call('/me', 'GET', null, p1.token)).d.user.wallet, 140);

  // ---- fraudulent delivery is held, then blocked by admin ----
  const job2 = (await call('/jobs', 'POST', JOB(), co.token)).d.job;
  await call(`/jobs/${job2.id}/accept`, 'POST', {}, p2.token); await call(`/jobs/${job2.id}/status`, 'POST', { status: 'picked_up' }, p2.token);
  await call('/location', 'POST', { lat: 28.6, lng: 77.2 }, p2.token);
  await call(`/jobs/${job2.id}/status`, 'POST', { status: 'delivered' }, p2.token);
  assert.equal((await call('/me', 'GET', null, p2.token)).d.user.wallet, 0, 'payout held');
  let alerts = (await call('/admin/alerts', 'GET', null, admin.token)).d.alerts; const held = alerts.find((a) => a.status === 'open' && a.type === 'delivery');
  assert.ok(held && held.score >= 60 && held.reasons.length >= 2);
  const before = (await call('/me', 'GET', null, co.token)).d.user.wallet;
  assert.equal((await call('/admin/alerts/' + held.id, 'POST', { decision: 'block' }, admin.token)).s, 200);
  assert.equal((await call('/me', 'GET', null, co.token)).d.user.wallet, before + 100, 'company refunded');

  // ---- tip collusion: tip from the rider's own IP is held ----
  const tip = await call(`/public/${job2.receiverToken}/feedback`, 'POST', { rating: 5, tip: 50 }, null, '10.0.0.3'); assert.equal(tip.d.tipHeld, true);
  assert.equal((await call('/me', 'GET', null, p2.token)).d.user.wallet, 0);
  alerts = (await call('/admin/alerts', 'GET', null, admin.token)).d.alerts; const th = alerts.find((a) => a.status === 'open' && a.type === 'tip');
  await call('/admin/alerts/' + th.id, 'POST', { decision: 'release' }, admin.token); assert.equal((await call('/me', 'GET', null, p2.token)).d.user.wallet, 50);
  console.log('All checks passed'); process.exit(0);
  function pt(a, la, lo) { return { address: a, lat: la, lng: lo }; }
  function JOB() { return { item: 'Groceries', payout: 100, pickup: pt('Store', 12.97, 77.59), drop: pt('Home', 12.98, 77.6) }; }
})().catch((e) => { console.error(e); process.exit(1); });
