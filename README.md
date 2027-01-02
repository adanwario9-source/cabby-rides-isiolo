# CABBY RIDES ISIOLO — Render deployment package

This package replaces the browser-only pilot with a single Node.js service that serves the web app and API, stores shared data in PostgreSQL, and uses Socket.IO for live trip updates.

## Confirmed business settings
- Service area: Isiolo County
- Fare: KES 150 per km (distance is currently entered by the passenger)
- CABBY platform commission: 5%
- Driver share: 95%
- Vehicle categories: boda boda, taxi/car, tuk-tuk
- M-Pesa: pay the driver directly; a submitted transaction code is manually confirmed by the driver. Safaricom Daraja/STK Push is not connected in this release.

## Render setup
Use one Render **Web Service** connected to the GitHub repository containing these files.
- Runtime: Node
- Build command: `npm install`
- Start command: `npm start`
- Add a PostgreSQL database and copy its **Internal Database URL** into the web service as `DATABASE_URL`.
- Add `NODE_ENV=production`.
- Add `JWT_SECRET` as a long, random secret (at least 32 random characters).
- Add `ADMIN_KEY` as a different long, private secret. Do not share it with drivers or passengers.
- Optional: `CLIENT_ORIGIN` set to the exact public service URL. Leave unset if the same service serves the frontend.

The service creates its required tables on startup. Health check: `/api/health`.

## First use
1. Open the public Render URL.
2. Create a passenger account.
3. Create driver accounts for each driver. Driver applications remain pending.
4. Sign in as admin using `ADMIN_KEY` and approve driver accounts.
5. Drivers sign in and go online with location permission enabled. Keep the page open to receive live requests.
6. Passengers request rides. Fare is calculated at KES 150/km; CABBY commission is 5%, driver share 95%.

## Important release limitations
- The current booking form uses a passenger-entered distance. It does not yet calculate road distance from a map-routing provider.
- Dispatch selects a recently seen online driver in the selected vehicle category; it uses GPS proximity when pickup and driver coordinates are available. The driver must accept the assigned request.
- Browser GPS requires HTTPS and permission. Continuous background tracking/push notifications are not included.
- M-Pesa code entry is a manual record, not proof of payment and not Safaricom verification. Add an approved Daraja integration and production credentials before advertising automatic M-Pesa payments.
- Before public launch, complete operational testing, driver identity/vehicle/document checks, privacy notice, support and emergency procedures, and security review. Do not put `ADMIN_KEY` or `JWT_SECRET` in frontend code.
