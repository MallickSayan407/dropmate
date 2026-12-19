// Agent 2: rider dispatch coach = ranks jobs by earnings per hour, suggests next job, finds demand.
const km = (a, b) => { const r = (x) => x * Math.PI / 180, h = Math.sin(r(b.lat - a.lat) / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(r(b.lng - a.lng) / 2) ** 2; return 12742 * Math.asin(Math.sqrt(h)); };
const ROAD = 1.35, SPEED = 22, HANDLE = 4, cache = new Map(); // straight-line to road factor, km/h, minutes per stop
const mins = (d) => d / SPEED * 60;
async function advise({ here, open, active, commission, ratingOf, llm }) {
  const ranked = open.map((j) => {
    const pickupKm = km(here, j.pickup) * ROAD, tripKm = km(j.pickup, j.drop) * ROAD, etaMin = Math.max(5, Math.round(mins(pickupKm + tripKm) + HANDLE * 2));
    const net = Math.round(j.payout * (1 - commission)), perHour = Math.round(net / (etaMin / 60)), rating = ratingOf(j.companyId);
    return { id: j.id, company: j.company, item: j.item, payout: j.payout, pickup: j.pickup, drop: j.drop, companyRating: rating, pickupKm: +pickupKm.toFixed(1), tripKm: +tripKm.toFixed(1), etaMin, net, perHour, score: perHour * (1 + ((rating || 4) - 4) * 0.05) };
  }).filter((j) => j.pickupKm <= 8).sort((a, b) => b.score - a.score).slice(0, 10);
  ranked.forEach((j, i) => { j.best = i === 0; j.why = `About ₹${j.perHour}/hr: ${j.pickupKm} km to pickup, ${j.tripKm} km trip, ~${j.etaMin} min`; });
  let nextUp = null;
  if (active) { // a job whose pickup is close to where the rider will finish
    const c = open.map((j) => ({ j, gap: km(active.drop, j.pickup) * ROAD })).filter((x) => x.gap <= 1.5).sort((a, b) => b.j.payout - a.j.payout)[0];
    if (c) nextUp = { id: c.j.id, company: c.j.company, item: c.j.item, payout: c.j.payout, gapKm: +c.gap.toFixed(1) };
  }
  let hotspot = null;
  if (!ranked.length && open.length) {
    const n = open.map((j) => ({ j, d: km(here, j.pickup) * ROAD })).sort((a, b) => a.d - b.d)[0];
    const count = open.filter((j) => km(n.j.pickup, j.pickup) < 2).length;
    hotspot = `${count} open job${count > 1 ? 's' : ''} near ${n.j.pickup.address}, ${n.d.toFixed(1)} km away.`;
  }
  let tip = ranked[0] ? `Best pick: ${ranked[0].item} from ${ranked[0].company}. ${ranked[0].why}.` : '';
  if (ranked.length > 1) {
    const key = ranked.slice(0, 3).map((j) => j.id).join(',');
    if (cache.has(key) && Date.now() - cache.get(key).at < 60000) tip = cache.get(key).text;
    else {
      const t = await llm.ask({ system: 'You are a dispatch coach for gig delivery riders in India. In at most 30 words, tell the rider which job to take and why, using only the numbers given. Plain text.', content: JSON.stringify(ranked.slice(0, 3).map(({ company, item, payout, pickupKm, tripKm, etaMin, perHour, companyRating }) => ({ company, item, payout, pickupKm, tripKm, etaMin, perHour, companyRating }))), maxTokens: 100 });
      if (t) { tip = t.trim(); cache.set(key, { text: tip, at: Date.now() }); }
    }
  }
  return { ranked, nextUp, hotspot, tip };
}
module.exports = { advise };
