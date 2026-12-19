# Dropmate: freelance pickup & drop for quick-commerce

Companies (Flipkart, Amazon, Myntra, Blinkit-style) post pickup/drop jobs. Freelance riders see jobs nearby, accept one, deliver, and get paid.

## What's new in v3: AI agents (`agents/`)
Every agent works without an API key (rules only) and gets smarter when `ANTHROPIC_API_KEY` is set. Without the key, Claude calls are skipped and nothing breaks.

| Agent | File | What it does |
|---|---|---|
| Document verification | `agents/documents.js` | Instantly checks number format and checksums (PAN, Aadhaar Verhoeff, GSTIN, CIN, DL) and blocks a document already used on another account. Then Claude reads the uploaded image/PDF and compares type, number, name, legibility and signs of editing. Clear failures are rejected with a reason; clean passes are approved only if `AI_AUTO_APPROVE=true`, otherwise an admin confirms with one tap, with the AI's findings shown. |
| Dispatch coach | `agents/routes.js` | Ranks open jobs for a rider by estimated earnings per hour (pickup distance, trip length, company rating), flags the best pick, suggests a next job near the current drop, and points to demand when nothing is close. The active-job screen picks the fastest of Google's route alternatives using live traffic. |
| Payment security | `agents/risk.js` | Scores top-ups, withdrawals, delivery payouts and tips from 0 to 100: GPS proof of delivery, impossible delivery speed, rider/company/tipper sharing an IP, velocity, new-account cash-outs, tip-heavy balances. 35+ is flagged, 60+ is held in escrow until an admin releases or blocks it. Claude writes a short analyst note on each alert. |

Admins see both queues (documents, payment risk) and agent status in their dashboard.

**Read before going live:** Aadhaar images are sensitive and are sent to the Anthropic API for checking, so review India's Aadhaar and DPDP rules and your privacy policy first, and consider DigiLocker or a licensed KYC provider instead. AI image checks reduce fraud but cannot prove a document is genuine. Shared-IP signals are weak on mobile networks, so tune the weights in `agents/risk.js` with real data.

## What's new in v2
- **Document verification:** riders (Aadhaar / Driving Licence / PAN) and companies (GST / PAN / CIN) upload a document. Nothing can be posted or accepted until an admin approves it. Only the last 4 characters of the number are stored; files are kept outside the public folder.
- **Admin:** sign up using the email set in `ADMIN_EMAIL` to get the review screen.
- **Google Maps:** address autocomplete when posting jobs, live rider marker for companies and customers, one-tap navigation for riders.
- **Push alerts:** new jobs, rider assigned, picked up, delivered, payment, tips and ratings. Works on Android/desktop browsers; on iPhone the site must be added to the Home Screen first.
- **Ratings:** company and rider rate each other, customers rate the rider. Averages show on job cards.
- **Tips:** each job has a private customer link (`/r/<token>`, no login) for live tracking, rating and a 100% tip to the rider.

## Setup for the new features
1. `npm install` then `npx web-push generate-vapid-keys` and put the keys in your environment (see `.env.example`).
2. Google Cloud: enable *Maps JavaScript API* and *Places API*, create a key, restrict it to your domain.
3. Set `ADMIN_EMAIL`, sign up with it, and approve documents from that account.

## Features
- Separate login/signup for **companies** and **riders** (scrypt passwords, signed tokens)
- Company dashboard: wallet, post jobs, live tracking
- Rider dashboard: nearby jobs sorted by distance, accept, pickup/delivered flow, earnings, withdraw
- Live tracking via Server-Sent Events (rider GPS streams to the company)
- Payments: wallet escrow check on posting; on delivery the rider is credited payout minus 10%
- Scale/speed: zero dependencies, non-blocking Node, atomic job acceptance, per-IP rate limiting, cached static files

## Run
    node server.js        # http://localhost:3000
    node test.js          # smoke test

## Deploy
- **Render**: push to GitHub, New > Blueprint, pick the repo (uses `render.yaml`). Set `DB_FILE=/data/data.json`.
- **Anywhere with Docker**: `docker build -t dropmate . && docker run -p 3000:3000 -e JWT_SECRET=change-me dropmate`

## Push to GitHub
    git init && git add . && git commit -m "Dropmate v1"
    git branch -M main
    git remote add origin https://github.com/<you>/dropmate.git
    git push -u origin main

## Real payments (Razorpay)
Payments run in mock mode until `RAZORPAY_KEY_ID` and `RAZORPAY_KEY_SECRET` are set. Then implement in `/api/wallet/topup`:
create an order (`POST https://api.razorpay.com/v1/orders`), open Razorpay Checkout in the browser, and credit the wallet only after verifying the payment signature in a webhook. Use RazorpayX or Stripe Connect for rider payouts.

## Known gaps
- Verification is manual review. For automatic Aadhaar/PAN/GST checks, integrate a KYC provider (Digio, Signzy, IDfy, DigiLocker).
- Tips are credited instantly in mock mode; with Razorpay keys set they return 501 until Checkout is connected.
- The customer link must be sent to the customer (SMS/WhatsApp via Twilio, MSG91, etc.); today the company copies it.
- New-job alerts go to every approved rider; filter by distance once riders' last location is stored.

## Before real production traffic
1. Replace `data.json` with PostgreSQL (job accept becomes `UPDATE ... WHERE status='open'`)
2. Run multiple instances behind a load balancer; use Redis pub/sub for tracking streams
3. Add address geocoding + map tiles (Google Maps / Mapbox), rider KYC, OTP on delivery, and push notifications
