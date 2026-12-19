// Dropmate API: zero-dependency Node server (auth, jobs, tracking via SSE, wallet payments)
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const PORT = process.env.PORT || 3000;
const SECRET = process.env.JWT_SECRET || 'dev-secret-change-me';
const DB_FILE = process.env.DB_FILE || path.join(__dirname, 'data.json');
const COMMISSION = 0.10; // platform keeps 10% of each payout
const PAYMENT_MODE = process.env.RAZORPAY_KEY_ID ? 'razorpay' : 'mock';

const UP = process.env.UPLOAD_DIR || path.join(__dirname, 'uploads'); fs.mkdirSync(UP, { recursive: true });
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || '').toLowerCase();
const MAPS_KEY = process.env.GOOGLE_MAPS_KEY || '';
let webpush = null; // optional: needs `npm install` + VAPID keys, otherwise alerts stay in-app only
try { webpush = require('web-push'); if (process.env.VAPID_PUBLIC && process.env.VAPID_PRIVATE) webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:admin@example.com', process.env.VAPID_PUBLIC, process.env.VAPID_PRIVATE); else webpush = null; } catch { webpush = null; }
function notify(userId, title, body, url = '/') {
  const u = db.users.find((x) => x.id === userId); if (!u) return;
  u.notes = [{ title, body, at: Date.now() }, ...(u.notes || [])].slice(0, 30); save();
  if (webpush) (u.subs || []).forEach((s) => webpush.sendNotification(s, JSON.stringify({ title, body, url })).catch((e) => { if (e.statusCode === 404 || e.statusCode === 410) u.subs = u.subs.filter((x) => x.endpoint !== s.endpoint); }));
}
const ratingOf = (id) => { const u = db.users.find((x) => x.id === id); return u ? pub(u).rating : null; };
const kycOk = (u) => u.kyc && u.kyc.status === 'approved';
let db = { users: [], jobs: [] };
try { db = JSON.parse(fs.readFileSync(DB_FILE)); } catch {}
let dirty = false;
const save = () => { dirty = true; };
setInterval(() => { if (dirty) { dirty = false; fs.writeFile(DB_FILE, JSON.stringify(db), () => {}); } }, 1000);

// ---------- helpers ----------
const b64 = (o) => Buffer.from(typeof o === 'string' ? o : JSON.stringify(o)).toString('base64url');
const sign = (p) => crypto.createHmac('sha256', SECRET).update(p).digest('base64url');
const makeToken = (id) => { const p = b64({ id, exp: Date.now() + 7 * 864e5 }); return p + '.' + sign(p); };
function readToken(t) {
  if (!t) return null; const [p, s] = t.split('.');
  if (!p || s !== sign(p)) return null;
  const d = JSON.parse(Buffer.from(p, 'base64url')); if (d.exp < Date.now()) return null;
  return db.users.find((u) => u.id === d.id) || null;
}
const hash = (pw, salt = crypto.randomBytes(16).toString('hex')) => salt + ':' + crypto.scryptSync(pw, salt, 32).toString('hex');
const checkPw = (pw, h) => { const [s] = h.split(':'); return crypto.timingSafeEqual(Buffer.from(hash(pw, s)), Buffer.from(h)); };
const uid = () => crypto.randomBytes(6).toString('hex');
const km = (a, b) => { const r = (x) => x * Math.PI / 180, dLa = r(b.lat - a.lat), dLo = r(b.lng - a.lng);
  const h = Math.sin(dLa / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(dLo / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h)); };
const pub = (u) => ({ id: u.id, role: u.role, name: u.name, email: u.email, wallet: u.wallet, kyc: u.kyc ? u.kyc.status : 'none', kycNote: u.kyc && u.kyc.note, rating: u.ratingCount ? +(u.ratingSum / u.ratingCount).toFixed(1) : null, ratingCount: u.ratingCount || 0 });
const num = (x) => (typeof x === 'number' && isFinite(x) ? x : null);
const validPt = (p) => p && num(p.lat) !== null && num(p.lng) !== null && p.address;

// rate limit: 120 req/min per IP (protects against abuse under load)
const hits = new Map();
setInterval(() => hits.clear(), 60000);
const limited = (ip) => { const n = (hits.get(ip) || 0) + 1; hits.set(ip, n); return n > 120; };

// live tracking subscribers: jobId -> Set(res)
const streams = new Map();
const push = (job) => (streams.get(job.id) || []).forEach((r) => r.write(`data: ${JSON.stringify(trackView(job))}\n\n`));
const trackView = (j) => ({ id: j.id, status: j.status, partnerLoc: j.partnerLoc || null, pickup: j.pickup, drop: j.drop, updatedAt: j.updatedAt });

// ---------- routes ----------
const routes = [];
const route = (method, pattern, fn, role) => routes.push({ method, re: new RegExp('^' + pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$'), fn, role });

route('POST', '/api/register', (req, res, b) => {
  let { role, name, email, password } = b; if (role === 'admin') role = null; if (ADMIN_EMAIL && String(email || '').toLowerCase() === ADMIN_EMAIL) role = 'admin';
  if (!['company', 'partner', 'admin'].includes(role) || !name || !email || !password || password.length < 6) return err(res, 400, 'Name, email, role and a password of 6+ characters are required');
  if (db.users.some((u) => u.email === email.toLowerCase())) return err(res, 409, 'Email already registered');
  const u = { id: uid(), role, name, email: email.toLowerCase(), pw: hash(password), wallet: 0, kyc: null, ratingSum: 0, ratingCount: 0, createdAt: Date.now() };
  db.users.push(u); save(); json(res, { token: makeToken(u.id), user: pub(u) });
});
route('POST', '/api/login', (req, res, b) => {
  const u = db.users.find((x) => x.email === String(b.email || '').toLowerCase());
  if (!u || !checkPw(b.password || '', u.pw)) return err(res, 401, 'Wrong email or password');
  json(res, { token: makeToken(u.id), user: pub(u) });
});
route('GET', '/api/me', (req, res, b, q, p, user) => json(res, { user: pub(user) }), 'any');

// Wallet top-up. Mock mode credits instantly; with Razorpay keys set, create an order then verify (see README).
route('POST', '/api/wallet/topup', (req, res, b, q, p, user) => {
  const amt = Number(b.amount); if (!(amt >= 1 && amt <= 100000)) return err(res, 400, 'Amount must be between 1 and 100000');
  if (PAYMENT_MODE === 'mock') {
    const rk = risk.assess(db, { type: 'topup', user, amount: amt, ip: ipOf(req) }); ledger(user, 'topup', amt);
    if (rk.action === 'hold') { hold(rk, user, { credit: { userId: user.id, amount: amt } }); return json(res, { held: true, message: 'This top-up needs a quick security check. We will notify you.', user: pub(user) }, 202); }
    if (rk.action === 'flag') flag(rk, user, {});
    user.wallet += amt; save(); return json(res, { user: pub(user), mode: 'mock' });
  }
  err(res, 501, 'Razorpay order creation: wire up POST https://api.razorpay.com/v1/orders here (see README)');
}, 'company');
route('POST', '/api/wallet/withdraw', (req, res, b, q, p, user) => {
  const amt = Number(b.amount); if (!(amt > 0 && amt <= user.wallet)) return err(res, 400, 'Amount exceeds your balance');
  const rk = risk.assess(db, { type: 'withdraw', user, amount: amt, ip: ipOf(req) }); ledger(user, 'withdraw', amt); user.wallet -= amt;
  if (rk.action === 'hold') { hold(rk, user, { refund: { userId: user.id, amount: amt } }); return json(res, { held: true, message: 'This withdrawal is being checked for security. You will be notified.', user: pub(user) }, 202); }
  if (rk.action === 'flag') flag(rk, user, {});
  save(); json(res, { user: pub(user), note: 'Payout queued (connect RazorpayX/Stripe Connect for real transfers)' });
}, 'partner');

route('POST', '/api/jobs', (req, res, b, q, p, user) => {
  if (!kycOk(user)) return err(res, 403, 'Verify your business documents before posting jobs');
  const payout = Number(b.payout);
  if (!validPt(b.pickup) || !validPt(b.drop) || !b.item || !(payout >= 10)) return err(res, 400, 'Pickup, drop, item and payout (min 10) are required');
  const reserved = db.jobs.filter((j) => j.companyId === user.id && ['open', 'accepted', 'picked_up'].includes(j.status)).reduce((s, j) => s + j.payout, 0);
  if (user.wallet - reserved < payout) return err(res, 402, 'Wallet balance too low. Add funds first');
  const job = { id: uid(), companyId: user.id, company: user.name, item: b.item, pickup: b.pickup, drop: b.drop, payout, status: 'open', receiverToken: uid() + uid(), createdAt: Date.now(), updatedAt: Date.now() };
  db.jobs.push(job); save();
  db.users.filter((u) => u.role === 'partner' && kycOk(u)).forEach((u) => notify(u.id, 'New delivery job', `${job.item} from ${user.name}, pays ₹${payout}`));
  json(res, { job });
}, 'company');

route('GET', '/api/jobs', (req, res, b, q, p, user) => {
  if (user.role === 'company') return json(res, { jobs: db.jobs.filter((j) => j.companyId === user.id).sort((a, c) => c.createdAt - a.createdAt) });
  const here = { lat: Number(q.get('lat')), lng: Number(q.get('lng')) }, radius = Number(q.get('radius') || 5);
  const open = db.jobs.filter((j) => j.status === 'open').map((j) => ({ ...j, receiverToken: undefined, companyRating: ratingOf(j.companyId), distanceKm: isFinite(here.lat) ? +km(here, j.pickup).toFixed(2) : null }))
    .filter((j) => j.distanceKm === null || j.distanceKm <= radius).sort((a, c) => (a.distanceKm ?? 0) - (c.distanceKm ?? 0));
  json(res, { open, mine: db.jobs.filter((j) => j.partnerId === user.id).sort((a, c) => c.updatedAt - a.updatedAt).map((j) => ({ ...j, receiverToken: undefined })) });
}, 'any');

// Accepting is atomic: Node runs this synchronously, so two partners can never take the same job
route('POST', '/api/jobs/:id/accept', (req, res, b, q, p, user) => {
  const job = db.jobs.find((j) => j.id === p.id);
  if (!job) return err(res, 404, 'Job not found');
  if (!kycOk(user)) return err(res, 403, 'Verify your documents before accepting jobs');
  if (job.status !== 'open') return err(res, 409, 'Someone else already took this job');
  if (db.jobs.some((j) => j.partnerId === user.id && ['accepted', 'picked_up'].includes(j.status))) return err(res, 409, 'Finish your current job first');
  Object.assign(job, { acceptedAt: Date.now(), status: 'accepted', partnerId: user.id, partner: user.name, updatedAt: Date.now() }); save(); push(job); notify(job.companyId, 'Rider assigned', `${user.name} accepted "${job.item}"`); json(res, { job });
}, 'partner');

route('POST', '/api/jobs/:id/status', (req, res, b, q, p, user) => {
  const job = db.jobs.find((j) => j.id === p.id && j.partnerId === user.id);
  if (!job) return err(res, 404, 'Job not found');
  const next = { accepted: 'picked_up', picked_up: 'delivered' }[job.status];
  if (!next || b.status !== next) return err(res, 409, `Job is ${job.status}; next step is ${next || 'none'}`);
  job.status = next; job.updatedAt = Date.now(); job[next === 'picked_up' ? 'pickedAt' : 'deliveredAt'] = Date.now();
  if (next === 'delivered') { // settle payment
    const co = db.users.find((u) => u.id === job.companyId);
    co.wallet -= job.payout; const net = +(job.payout * (1 - COMMISSION)).toFixed(2), rk = risk.assess(db, { type: 'delivery', user, job, company: co, ip: ipOf(req) });
    if (rk.action === 'hold') { job.paymentStatus = 'held'; hold(rk, user, { jobId: job.id, credit: { userId: user.id, amount: net }, refund: { userId: co.id, amount: job.payout } }); }
    else { user.wallet += net; job.paid = true; if (rk.action === 'flag') flag(rk, user, { jobId: job.id }); }
  }
  save(); push(job);
  if (next === 'picked_up') notify(job.companyId, 'Order picked up', `${user.name} picked up "${job.item}"`);
  else { notify(job.companyId, 'Order delivered', `"${job.item}" was delivered. Please rate the rider.`); notify(user.id, job.paid ? 'Payment received' : 'Payment under review', job.paid ? `₹${(job.payout * (1 - COMMISSION)).toFixed(2)} added to your wallet` : 'A security check is holding this payout. We will update you soon.'); }
  json(res, { job, user: pub(user) });
}, 'partner');

route('POST', '/api/location', (req, res, b, q, p, user) => {
  if (num(b.lat) === null || num(b.lng) === null) return err(res, 400, 'lat and lng required');
  db.jobs.filter((j) => j.partnerId === user.id && ['accepted', 'picked_up'].includes(j.status))
    .forEach((j) => { j.partnerLoc = { lat: b.lat, lng: b.lng, at: Date.now() }; j.updatedAt = Date.now(); push(j); });
  dirty = true; json(res, { ok: true });
}, 'partner');

// Live tracking: Server-Sent Events (token in query because EventSource can't set headers)
route('GET', '/api/jobs/:id/stream', (req, res, b, q, p, user) => {
  const job = db.jobs.find((j) => j.id === p.id && (j.companyId === user.id || j.partnerId === user.id));
  if (!job) return err(res, 404, 'Job not found');
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  res.write(`data: ${JSON.stringify(trackView(job))}\n\n`);
  if (!streams.has(job.id)) streams.set(job.id, new Set());
  streams.get(job.id).add(res); req.on('close', () => streams.get(job.id)?.delete(res));
}, 'any');

route('GET', '/api/health', (req, res) => json(res, { ok: true, payments: PAYMENT_MODE }));

// ---------- v2: documents (KYC), config, push, ratings, tips ----------
const DOCS = { partner: ['Aadhaar', 'Driving Licence', 'PAN'], company: ['GST Certificate', 'Company PAN', 'CIN'] };
route('GET', '/api/config', (req, res) => json(res, { mapsKey: MAPS_KEY, vapid: webpush ? process.env.VAPID_PUBLIC : null, kycDocs: DOCS }));

route('POST', '/api/kyc', (req, res, b, q, p, user) => {
  if (!DOCS[user.role]) return err(res, 403, 'Admins do not need verification');
  if (kycOk(user)) return err(res, 409, 'Already verified');
  const m = /^data:(image\/(?:png|jpeg)|application\/pdf);base64,(.+)$/.exec(b.file || '');
  if (!DOCS[user.role].includes(b.docType) || !b.docNumber || !m) return err(res, 400, 'Choose a document type, enter its number and attach a JPG, PNG or PDF');
  const buf = Buffer.from(m[2], 'base64'); if (buf.length > 2e6) return err(res, 413, 'File must be under 2 MB');
  const file = uid() + { 'image/png': '.png', 'image/jpeg': '.jpg', 'application/pdf': '.pdf' }[m[1]];
  const chk = docAgent.validate(b.docType, b.docNumber); if (!chk.ok) return err(res, 400, chk.message);
  const numHash = crypto.createHmac('sha256', SECRET).update(b.docType + ':' + chk.normalized).digest('hex');
  if (db.users.some((u) => u.id !== user.id && u.kyc && u.kyc.numHash === numHash && u.kyc.status !== 'rejected')) return err(res, 409, 'This document is already registered to another account');
  fs.writeFileSync(path.join(UP, file), buf);
  const n = String(b.docNumber).replace(/\s/g, ''); // only the last 4 characters are stored
  user.kyc = { status: 'pending', docType: b.docType, docMasked: '••••' + n.slice(-4), numHash, file, mime: m[1], submittedAt: Date.now() };
  reviewDoc(user, buf, m[1], chk.normalized, file);
  save(); json(res, { user: pub(user) });
}, 'any');
route('GET', '/api/admin/kyc', (req, res) => json(res, { items: db.users.filter((u) => u.kyc && u.kyc.status === 'pending').map((u) => ({ id: u.id, name: u.name, role: u.role, docType: u.kyc.docType, docMasked: u.kyc.docMasked, ai: u.kyc.ai || null })) }), 'admin');
route('GET', '/api/admin/kyc/:id/file', (req, res, b, q, p) => {
  const u = db.users.find((x) => x.id === p.id); if (!u || !u.kyc) return err(res, 404, 'No document');
  fs.readFile(path.join(UP, path.basename(u.kyc.file)), (e, d) => { if (e) return err(res, 404, 'File missing'); res.writeHead(200, { 'Content-Type': u.kyc.mime, 'Cache-Control': 'no-store' }); res.end(d); });
}, 'admin');
route('POST', '/api/admin/kyc/:id', (req, res, b, q, p) => {
  const u = db.users.find((x) => x.id === p.id); if (!u || !u.kyc || u.kyc.status !== 'pending') return err(res, 404, 'Nothing pending for this user');
  if (!['approve', 'reject'].includes(b.decision)) return err(res, 400, 'Decision must be approve or reject');
  const ok = b.decision === 'approve'; u.kyc.status = ok ? 'approved' : 'rejected'; u.kyc.note = ok ? '' : String(b.note || '').slice(0, 200); save();
  notify(u.id, ok ? 'Account verified' : 'Verification rejected', ok ? 'You can now use Dropmate.' : u.kyc.note || 'Please upload a clearer document.');
  json(res, { ok: true });
}, 'admin');

route('POST', '/api/push/subscribe', (req, res, b, q, p, user) => {
  if (!b.subscription || !b.subscription.endpoint) return err(res, 400, 'Invalid subscription');
  user.subs = (user.subs || []).filter((s) => s.endpoint !== b.subscription.endpoint).concat(b.subscription); save(); json(res, { ok: true });
}, 'any');
route('GET', '/api/notifications', (req, res, b, q, p, user) => json(res, { notes: user.notes || [] }), 'any');

// Ratings between company and rider (both directions, once per job)
const addRating = (u, s) => { u.ratingSum = (u.ratingSum || 0) + s; u.ratingCount = (u.ratingCount || 0) + 1; };
const stars = (v) => { const n = Math.round(Number(v)); return n >= 1 && n <= 5 ? n : 0; };
route('POST', '/api/jobs/:id/rate', (req, res, b, q, p, user) => {
  const job = db.jobs.find((j) => j.id === p.id && (j.companyId === user.id || j.partnerId === user.id));
  if (!job || job.status !== 'delivered') return err(res, 404, 'Only delivered jobs can be rated');
  const n = stars(b.rating); if (!n) return err(res, 400, 'Rating must be 1 to 5');
  const side = user.role === 'company' ? 'byCompany' : 'byPartner'; job.ratings = job.ratings || {};
  if (job.ratings[side]) return err(res, 409, 'You already rated this job');
  job.ratings[side] = { stars: n, comment: String(b.comment || '').slice(0, 300) };
  const target = db.users.find((u) => u.id === (user.role === 'company' ? job.partnerId : job.companyId));
  addRating(target, n); notify(target.id, 'New rating', `${user.name} gave you ${n} stars`); save(); json(res, { job });
}, 'any');

// Receiver (customer) page: no login, access via the private link on the job
route('GET', '/api/public/:token', (req, res, b, q, p) => {
  const j = db.jobs.find((x) => x.receiverToken === p.token); if (!j) return err(res, 404, 'Tracking link not found');
  const r = db.users.find((u) => u.id === j.partnerId);
  json(res, { status: j.status, item: j.item, company: j.company, drop: { lat: j.drop.lat, lng: j.drop.lng }, partnerLoc: j.status === 'delivered' ? null : j.partnerLoc || null,
    rider: r ? { name: r.name.split(' ')[0], rating: pub(r).rating } : null, canFeedback: j.status === 'delivered' && !(j.ratings && j.ratings.byReceiver), tip: j.tip || 0 });
});
route('POST', '/api/public/:token/feedback', (req, res, b, q, p) => {
  const j = db.jobs.find((x) => x.receiverToken === p.token); if (!j || j.status !== 'delivered') return err(res, 404, 'Feedback opens once the order is delivered');
  j.ratings = j.ratings || {}; if (j.ratings.byReceiver) return err(res, 409, 'Feedback already sent');
  const n = stars(b.rating), tip = Number(b.tip) || 0;
  if (!n || tip < 0 || tip > 2000) return err(res, 400, 'Rating must be 1 to 5 and tip between 0 and 2000');
  if (tip > 0 && PAYMENT_MODE !== 'mock') return err(res, 501, 'Connect Razorpay Checkout to collect tips');
  const rider = db.users.find((u) => u.id === j.partnerId);
  j.ratings.byReceiver = { stars: n, comment: String(b.comment || '').slice(0, 300) }; addRating(rider, n);
  let tipHeld = false;
  if (tip > 0) { // tips go 100% to the rider unless the security agent holds them
    j.tip = tip; const rk = risk.assess(db, { type: 'tip', user: rider, job: j, tip, ip: ipOf(req) });
    if (rk.action === 'hold') { tipHeld = true; j.tipStatus = 'held'; hold(rk, rider, { jobId: j.id, credit: { userId: rider.id, amount: tip } }); }
    else { rider.wallet += tip; if (rk.action === 'flag') flag(rk, rider, { jobId: j.id }); }
    j.tipIp = ipOf(req); j.tipAt = Date.now();
  }
  notify(rider.id, tip && !tipHeld ? `You got a ₹${tip} tip` : 'New rating', `The customer gave you ${n} stars${tipHeld ? '. The tip is being verified.' : ''}`); save(); json(res, { ok: true, tipHeld });
});

// ---------- v3: AI agents (documents, dispatch coach, payment security) ----------
const llm = require('./agents/llm'), docAgent = require('./agents/documents'), routeAgent = require('./agents/routes'), risk = require('./agents/risk');
const AI_AUTO_APPROVE = process.env.AI_AUTO_APPROVE === 'true', TRUST_PROXY = !!process.env.TRUST_PROXY;
const ipOf = (req) => TRUST_PROXY ? String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress : req.socket.remoteAddress;
const ledger = (u, type, amount) => { u.ledger = [{ type, amount, at: Date.now() }, ...(u.ledger || [])].slice(0, 50); };
const admins = () => db.users.filter((u) => u.role === 'admin');
function mkAlert(rk, user, status, extra) {
  db.alerts = db.alerts || [];
  const a = { id: uid(), status, type: rk.type, userId: user.id, userName: user.name, score: rk.score, reasons: rk.reasons, createdAt: Date.now(), ...extra };
  db.alerts.unshift(a); db.alerts.length = Math.min(db.alerts.length, 500); save();
  risk.explain(a, llm).then((t) => { if (t) { a.ai = t.trim(); save(); } }).catch(() => {});
  return a;
}
const hold = (rk, user, pending) => { mkAlert(rk, user, 'open', { pending }); admins().forEach((a) => notify(a.id, 'Payment held', `${rk.type} for ${user.name} scored ${rk.score}/100`)); };
const flag = (rk, user, extra) => mkAlert(rk, user, 'info', extra);

// Document agent runs in the background after upload. Obvious failures are rejected; approvals need AI_AUTO_APPROVE=true, otherwise an admin confirms.
async function reviewDoc(user, buf, mime, number, file) {
  let res; try { res = await docAgent.review({ user, docType: user.kyc.docType, number, mime, buf, llm }); } catch { res = { verdict: 'review', confidence: 0, source: 'rules', reasons: ['AI check failed, needs human review.'] }; }
  if (!user.kyc || user.kyc.file !== file) return; // user re-uploaded meanwhile
  user.kyc.ai = res;
  if (res.verdict === 'reject') { user.kyc.status = 'rejected'; user.kyc.note = res.reasons.slice(0, 2).join(' '); notify(user.id, 'Verification rejected', user.kyc.note); }
  else if (res.verdict === 'approve' && AI_AUTO_APPROVE) { user.kyc.status = 'approved'; notify(user.id, 'Account verified', 'You can now use Dropmate.'); }
  else admins().forEach((a) => notify(a.id, 'Document ready for review', `${user.name}: AI says ${res.verdict}`));
  save();
}

route('GET', '/api/agent/advice', (req, res, b, q, p, user) => {
  const here = { lat: Number(q.get('lat')), lng: Number(q.get('lng')) };
  if (!isFinite(here.lat) || !isFinite(here.lng)) return err(res, 400, 'Turn on location to get suggestions');
  const active = db.jobs.find((j) => j.partnerId === user.id && ['accepted', 'picked_up'].includes(j.status));
  routeAgent.advise({ here, open: db.jobs.filter((j) => j.status === 'open'), active, commission: COMMISSION, ratingOf, llm }).then((a) => json(res, a)).catch(() => err(res, 500, 'Suggestions unavailable'));
}, 'partner');
route('GET', '/api/admin/agents', (req, res) => json(res, { llm: !!process.env.ANTHROPIC_API_KEY, model: llm.MODEL, autoApprove: AI_AUTO_APPROVE, stats: llm.stats }), 'admin');
route('GET', '/api/admin/alerts', (req, res) => json(res, { alerts: (db.alerts || []).filter((a) => ['open', 'info'].includes(a.status)).slice(0, 30) }), 'admin');
route('POST', '/api/admin/alerts/:id', (req, res, b, q, p) => {
  const a = (db.alerts || []).find((x) => x.id === p.id); if (!a || !['open', 'info'].includes(a.status)) return err(res, 404, 'Alert not found');
  const d = b.decision; if (!(a.status === 'open' ? ['release', 'block'] : ['dismiss']).includes(d)) return err(res, 400, 'Invalid decision for this alert');
  if (a.status === 'open') {
    const pend = a.pending || {}, give = (x) => { const u = db.users.find((y) => y.id === x.userId); if (u) u.wallet += x.amount; };
    if (d === 'release' && pend.credit) give(pend.credit); if (d === 'block' && pend.refund) give(pend.refund);
    const j = pend.jobId && db.jobs.find((x) => x.id === pend.jobId);
    if (j) { if (a.type === 'tip') j.tipStatus = d; else { j.paymentStatus = d === 'release' ? 'released' : 'blocked'; if (d === 'release') j.paid = true; } }
    a.status = d === 'release' ? 'released' : 'blocked'; notify(a.userId, d === 'release' ? 'Payment released' : 'Payment blocked', d === 'release' ? 'Your held payment was approved.' : 'A held payment was declined after review. Contact support.');
  } else a.status = 'dismissed';
  save(); json(res, { ok: true });
}, 'admin');

// ---------- server ----------
const json = (res, o, c = 200) => { res.writeHead(c, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
const err = (res, c, m) => json(res, { error: m }, c);
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (!url.pathname.startsWith('/api/')) { // static files
    const f = path.join(__dirname, 'public', url.pathname === '/' ? 'index.html' : url.pathname.startsWith('/r/') ? 'r.html' : path.normalize(url.pathname));
    if (!f.startsWith(path.join(__dirname, 'public'))) return err(res, 403, 'Forbidden');
    return fs.readFile(f, (e, d) => { if (e) return err(res, 404, 'Not found'); res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream', 'Cache-Control': 'public, max-age=300' }); res.end(d); });
  }
  if (limited(ipOf(req))) return err(res, 429, 'Too many requests, slow down');
  let body = ''; req.on('data', (c) => { body += c; if (body.length > (url.pathname === '/api/kyc' ? 3e6 : 1e5)) req.destroy(); });
  req.on('end', () => {
    try {
      const r = routes.find((x) => x.method === req.method && x.re.test(url.pathname));
      if (!r) return err(res, 404, 'Not found');
      const params = url.pathname.match(r.re).groups || {};
      let user = null;
      if (r.role) {
        user = readToken((req.headers.authorization || '').replace('Bearer ', '') || url.searchParams.get('token'));
        if (!user) return err(res, 401, 'Please log in');
        if (r.role !== 'any' && user.role !== r.role) return err(res, 403, `Only ${r.role}s can do this`);
        { const ip = ipOf(req); if (ip && !(user.ips || []).includes(ip)) { user.ips = [ip, ...(user.ips || [])].slice(0, 5); dirty = true; } }
      }
      r.fn(req, res, body ? JSON.parse(body) : {}, url.searchParams, params, user);
    } catch (e) { err(res, 400, 'Bad request'); }
  });
});
if (require.main === module) server.listen(PORT, () => console.log(`Dropmate running on :${PORT} (payments: ${PAYMENT_MODE})`));
module.exports = server;
