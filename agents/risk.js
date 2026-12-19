// Agent 3: payment security = weighted risk rules (velocity, collusion, GPS proof of delivery) + Claude analyst notes.
const km = (a, b) => { const r = (x) => x * Math.PI / 180, h = Math.sin(r(b.lat - a.lat) / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(r(b.lng - a.lng) / 2) ** 2; return 12742 * Math.asin(Math.sqrt(h)); };
const HOLD = 60, FLAG = 35, MIN_SEC = Number(process.env.RISK_MIN_TRIP_SEC || 60), H = 36e5, DAY = 864e5;
const recent = (u, type, ms) => (u.ledger || []).filter((e) => e.type === type && Date.now() - e.at < ms);
const sharesIp = (a, b) => (a.ips || []).some((i) => (b.ips || []).includes(i));
function assess(db, ev) {
  const hits = [], add = (n, why) => hits.push([n, why]), u = ev.user, now = Date.now(), young = u.createdAt && now - u.createdAt;
  const user = (id) => db.users.find((x) => x.id === id);
  if (ev.type === 'topup') {
    const prev = (u.ledger || []).filter((e) => e.type === 'topup'), avg = prev.length ? prev.reduce((s, e) => s + e.amount, 0) / prev.length : 0;
    if (prev.length >= 3 && ev.amount > avg * 5) add(25, 'Top-up is more than 5x this account\'s usual amount');
    if (recent(u, 'topup', 10 * 60e3).length >= 3) add(25, '3 or more top-ups in 10 minutes');
    if (young && young < H && ev.amount > 10000) add(30, 'Large top-up on an account less than an hour old');
    if (ev.amount > 50000) add(20, 'Very large amount');
    if (db.users.filter((x) => x.id !== u.id && (x.ips || []).includes(ev.ip)).length >= 3) add(20, 'IP address shared by 3 or more other accounts');
  }
  if (ev.type === 'withdraw') {
    if (young && young < DAY) add(25, 'Withdrawal from an account less than 24 hours old');
    if (ev.amount >= (u.wallet + ev.amount) * 0.9) add(10, 'Withdrawing 90% or more of the balance');
    if (recent(u, 'withdraw', H).length >= 2) add(25, '2 or more withdrawals in the last hour');
    if (ev.amount > 20000) add(15, 'Large withdrawal');
    const tips = db.jobs.filter((j) => j.partnerId === u.id && j.tip).reduce((s, j) => s + j.tip, 0);
    if (tips > 0 && tips >= (u.wallet + ev.amount) * 0.6) add(20, 'Most of the balance came from tips');
  }
  if (ev.type === 'delivery') {
    const j = ev.job, co = ev.company, trip = km(j.pickup, j.drop);
    if (!j.partnerLoc) add(20, 'No GPS location was shared during the job');
    else {
      if (km(j.partnerLoc, j.drop) > 0.5) add(40, `Marked delivered ${km(j.partnerLoc, j.drop).toFixed(1)} km from the drop address`);
      if (now - j.partnerLoc.at > 5 * 60e3) add(15, 'Last GPS ping is more than 5 minutes old');
    }
    const elapsed = ((j.deliveredAt || now) - (j.pickedAt || j.acceptedAt || now)) / 1000;
    if (elapsed < Math.max(MIN_SEC, trip / 60 * 3600)) add(30, `Delivered in ${Math.round(elapsed)}s, faster than a ${trip.toFixed(1)} km trip allows`);
    if (sharesIp(u, co)) add(25, 'Rider and company use the same IP address');
    if (trip < 0.1) add(20, 'Pickup and drop are almost the same place');
    if (db.jobs.filter((x) => x.partnerId === u.id && x.companyId === co.id && x.status === 'delivered' && now - x.updatedAt < DAY).length >= 5) add(25, '5 or more jobs between the same rider and company in 24 hours');
  }
  if (ev.type === 'tip') {
    const j = ev.job, co = user(j.companyId);
    if (ev.tip >= j.payout * 0.5) add(15, 'Tip is at least half of the job payout');
    if (ev.tip > 500) add(15, 'Large tip');
    if ((u.ips || []).includes(ev.ip)) add(50, 'Tip sent from the rider\'s own IP address');
    else if (co && (co.ips || []).includes(ev.ip)) add(30, 'Tip sent from the company\'s IP address');
    if (db.jobs.filter((x) => x.id !== j.id && x.partnerId === u.id && x.tipIp === ev.ip && now - (x.tipAt || 0) < DAY).length >= 3) add(30, '3 or more tips from the same IP in 24 hours');
  }
  const score = Math.min(100, hits.reduce((s, h) => s + h[0], 0));
  return { type: ev.type, score, level: score >= HOLD ? 'high' : score >= FLAG ? 'medium' : 'low', action: score >= HOLD ? 'hold' : score >= FLAG ? 'flag' : 'allow', reasons: hits.map((h) => h[1]) };
}
const explain = (a, llm) => llm.ask({ system: 'You are a payments fraud analyst for a delivery marketplace. In at most 45 words explain the likely risk and say whether to release or block. Plain text.', content: JSON.stringify({ type: a.type, score: a.score, reasons: a.reasons }), maxTokens: 150 });
module.exports = { assess, explain, HOLD, FLAG };
