'use strict';
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const { Pool } = require('pg');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const helmet = require('helmet');
const cors = require('cors');
const rateLimit = require('express-rate-limit');

const required = ['DATABASE_URL', 'JWT_SECRET', 'ADMIN_KEY'];
for (const key of required) if (!process.env[key]) { console.error(`Missing required environment variable: ${key}`); process.exit(1); }
const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: process.env.CLIENT_ORIGIN || '*', methods: ['GET','POST','PATCH'] } });
const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: process.env.DATABASE_URL.includes('localhost') ? false : { rejectUnauthorized: false } });
const PORT = process.env.PORT || 10000;
const JWT_SECRET = process.env.JWT_SECRET;
const FARE_PER_KM = 150;
const CABBY_RATE = 0.05;

app.use(helmet({ contentSecurityPolicy: false }));
app.use(cors({ origin: process.env.CLIENT_ORIGIN || true }));
app.use(express.json({ limit: '200kb' }));
app.use('/api', rateLimit({ windowMs: 15 * 60 * 1000, limit: 300, standardHeaders: true, legacyHeaders: false }));
app.use(express.static('public'));

async function initDb() {
  await pool.query(`CREATE TABLE IF NOT EXISTS users (
    id BIGSERIAL PRIMARY KEY, name TEXT NOT NULL, phone TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('rider','driver','admin')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
  await pool.query(`CREATE TABLE IF NOT EXISTS drivers (
    user_id BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    vehicle_type TEXT NOT NULL CHECK(vehicle_type IN ('boda','taxi','tuktuk')),
    vehicle_model TEXT NOT NULL DEFAULT '', plate TEXT NOT NULL DEFAULT '',
    mpesa_phone TEXT NOT NULL DEFAULT '', approved BOOLEAN NOT NULL DEFAULT FALSE,
    online BOOLEAN NOT NULL DEFAULT FALSE, lat DOUBLE PRECISION, lng DOUBLE PRECISION,
    last_seen TIMESTAMPTZ, rating NUMERIC(3,2) NOT NULL DEFAULT 5.00)`);
  await pool.query(`CREATE TABLE IF NOT EXISTS trips (
    id BIGSERIAL PRIMARY KEY, trip_code TEXT UNIQUE NOT NULL,
    rider_id BIGINT NOT NULL REFERENCES users(id), driver_id BIGINT REFERENCES users(id),
    pickup TEXT NOT NULL, dropoff TEXT NOT NULL, pickup_lat DOUBLE PRECISION, pickup_lng DOUBLE PRECISION,
    dropoff_lat DOUBLE PRECISION, dropoff_lng DOUBLE PRECISION, distance_km NUMERIC(8,2) NOT NULL,
    vehicle_type TEXT NOT NULL, fare INTEGER NOT NULL, driver_payout INTEGER NOT NULL,
    platform_fee INTEGER NOT NULL, payment_method TEXT NOT NULL CHECK(payment_method IN ('cash','mpesa')),
    payment_status TEXT NOT NULL DEFAULT 'pending', payment_code TEXT,
    status TEXT NOT NULL DEFAULT 'searching', created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
  await pool.query(`CREATE INDEX IF NOT EXISTS trips_rider_idx ON trips(rider_id, created_at DESC)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS trips_driver_idx ON trips(driver_id, created_at DESC)`);
  console.log('CABBY database tables ready');
}
function tokenFor(user) { return jwt.sign({ id: Number(user.id), role: user.role, name: user.name }, JWT_SECRET, { expiresIn: '30d' }); }
function auth(req,res,next) {
  const h = req.headers.authorization || '';
  try { if (!h.startsWith('Bearer ')) throw new Error(); req.user = jwt.verify(h.slice(7), JWT_SECRET); next(); }
  catch { res.status(401).json({ error: 'Please sign in again.' }); }
}
function role(...roles) { return (req,res,next) => roles.includes(req.user.role) ? next() : res.status(403).json({ error: 'Not permitted.' }); }
function safeUser(u) { return { id:Number(u.id), name:u.name, phone:u.phone, role:u.role }; }
function tripView(t) { return { id:Number(t.id), code:t.trip_code, riderId:Number(t.rider_id), driverId:t.driver_id ? Number(t.driver_id) : null, pickup:t.pickup, dropoff:t.dropoff, pickupLat:t.pickup_lat, pickupLng:t.pickup_lng, dropoffLat:t.dropoff_lat, dropoffLng:t.dropoff_lng, distanceKm:Number(t.distance_km), vehicleType:t.vehicle_type, fare:t.fare, driverPayout:t.driver_payout, platformFee:t.platform_fee, paymentMethod:t.payment_method, paymentStatus:t.payment_status, paymentCode:t.payment_code, status:t.status, createdAt:t.created_at }; }
async function getTrip(id) { const r = await pool.query('SELECT * FROM trips WHERE id=$1',[id]); return r.rows[0] || null; }
async function emitTrip(t) {
  if (!t) return;
  const payload = tripView(t);
  io.to(`user:${t.rider_id}`).emit('trip:update', payload);
  if (t.driver_id) io.to(`user:${t.driver_id}`).emit('trip:update', payload);
  io.to('admins').emit('trip:update', payload);
}

app.get('/api/health', async (_req,res) => { try { await pool.query('SELECT 1'); res.json({ ok:true, service:'CABBY RIDES ISIOLO', database:'connected' }); } catch { res.status(503).json({ ok:false, database:'unavailable' }); } });
app.get('/api/config', (_req,res) => res.json({ farePerKm:FARE_PER_KM, cabbyCommissionRate:CABBY_RATE, currency:'KES', serviceArea:'Isiolo County' }));

app.post('/api/auth/register', async (req,res) => {
  try {
    const { name, phone, password, role: userRole, vehicleType, vehicleModel, plate, mpesaPhone } = req.body || {};
    const cleanPhone = String(phone || '').replace(/\s/g,'');
    if (!name || name.trim().length < 2 || !/^(07|01)\d{8}$/.test(cleanPhone) || String(password || '').length < 8 || !['rider','driver'].includes(userRole)) return res.status(400).json({ error:'Enter a name, valid Kenyan phone number, password of at least 8 characters and account type.' });
    if (userRole === 'driver' && !['boda','taxi','tuktuk'].includes(vehicleType)) return res.status(400).json({ error:'Choose a valid driver vehicle type.' });
    const hash = await bcrypt.hash(password, 12);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const u = await client.query('INSERT INTO users(name,phone,password_hash,role) VALUES($1,$2,$3,$4) RETURNING id,name,phone,role',[name.trim(),cleanPhone,hash,userRole]);
      if (userRole === 'driver') await client.query('INSERT INTO drivers(user_id,vehicle_type,vehicle_model,plate,mpesa_phone) VALUES($1,$2,$3,$4,$5)',[u.rows[0].id,vehicleType,String(vehicleModel||''),String(plate||''),String(mpesaPhone||'').replace(/\s/g,'')]);
      await client.query('COMMIT');
      res.status(201).json({ token:tokenFor(u.rows[0]), user:safeUser(u.rows[0]), message:userRole === 'driver' ? 'Application submitted. An administrator must approve the driver account before going online.' : 'Account created.' });
    } catch(e) { await client.query('ROLLBACK'); if (e.code === '23505') return res.status(409).json({ error:'That phone number already has an account.' }); throw e; }
    finally { client.release(); }
  } catch(e) { console.error(e); res.status(500).json({ error:'Could not create account.' }); }
});
app.post('/api/auth/login', async (req,res) => {
  try {
    const phone = String(req.body.phone||'').replace(/\s/g,'');
    const r = await pool.query('SELECT id,name,phone,role,password_hash FROM users WHERE phone=$1',[phone]);
    if (!r.rowCount || !(await bcrypt.compare(String(req.body.password||''),r.rows[0].password_hash))) return res.status(401).json({ error:'Incorrect phone number or password.' });
    const u = r.rows[0];
    let driver = null;
    if (u.role === 'driver') { const d = await pool.query('SELECT * FROM drivers WHERE user_id=$1',[u.id]); driver = d.rows[0] || null; }
    res.json({ token:tokenFor(u), user:safeUser(u), driver:driver ? { vehicleType:driver.vehicle_type, approved:driver.approved, online:driver.online, mpesaPhone:driver.mpesa_phone } : null });
  } catch(e) { console.error(e); res.status(500).json({ error:'Could not sign in.' }); }
});
app.get('/api/me',auth,async(req,res)=>{
  const u = await pool.query('SELECT id,name,phone,role FROM users WHERE id=$1',[req.user.id]);
  if (!u.rowCount) return res.status(404).json({error:'Account not found.'});
  let driver = null; if(req.user.role==='driver'){const d=await pool.query('SELECT * FROM drivers WHERE user_id=$1',[req.user.id]); driver=d.rows[0] ? {vehicleType:d.rows[0].vehicle_type,approved:d.rows[0].approved,online:d.rows[0].online,mpesaPhone:d.rows[0].mpesa_phone} : null;}
  res.json({user:safeUser(u.rows[0]),driver});
});

app.post('/api/driver/online',auth,role('driver'),async(req,res)=>{
  const { online, lat, lng, mpesaPhone } = req.body || {};
  const d=await pool.query('SELECT approved FROM drivers WHERE user_id=$1',[req.user.id]);
  if(!d.rowCount || !d.rows[0].approved) return res.status(403).json({error:'Your driver account is awaiting administrator approval.'});
  const result=await pool.query('UPDATE drivers SET online=$1,lat=$2,lng=$3,last_seen=NOW(),mpesa_phone=COALESCE(NULLIF($4,\'\'),mpesa_phone) WHERE user_id=$5 RETURNING *',[!!online,Number.isFinite(Number(lat))?Number(lat):null,Number.isFinite(Number(lng))?Number(lng):null,String(mpesaPhone||'').replace(/\s/g,''),req.user.id]);
  io.to('admins').emit('driver:presence',{driverId:req.user.id,online:!!online});
  // When a driver comes online, try the oldest waiting request in that driver's vehicle category.
  if (online) {
    const waiting = await pool.query("SELECT id,pickup_lat,pickup_lng FROM trips WHERE status='searching' AND vehicle_type=$1 ORDER BY created_at ASC LIMIT 1",[result.rows[0].vehicle_type]);
    if (waiting.rowCount) {
      const w = waiting.rows[0];
      const assigned = await pool.query("UPDATE trips SET driver_id=$1,status='driver_assigned',updated_at=NOW() WHERE id=$2 AND status='searching' RETURNING *",[req.user.id,w.id]);
      if (assigned.rowCount) {
        await pool.query('UPDATE drivers SET online=FALSE WHERE user_id=$1',[req.user.id]);
        io.to(`user:${req.user.id}`).emit('trip:offer',tripView(assigned.rows[0]));
        await emitTrip(assigned.rows[0]);
      }
    }
  }
  res.json({online:result.rows[0].online});
});
app.post('/api/driver/location',auth,role('driver'),async(req,res)=>{
  const {lat,lng}=req.body||{}; if(!Number.isFinite(Number(lat))||!Number.isFinite(Number(lng))||Math.abs(Number(lat))>90||Math.abs(Number(lng))>180) return res.status(400).json({error:'Invalid GPS coordinates.'});
  await pool.query('UPDATE drivers SET lat=$1,lng=$2,last_seen=NOW() WHERE user_id=$3',[Number(lat),Number(lng),req.user.id]); res.json({ok:true});
});
app.get('/api/driver/jobs',auth,role('driver'),async(req,res)=>{const r=await pool.query("SELECT * FROM trips WHERE driver_id=$1 AND status NOT IN ('completed','cancelled') ORDER BY created_at DESC LIMIT 20",[req.user.id]);res.json(r.rows.map(tripView));});

app.post('/api/trips',auth,role('rider'),async(req,res)=>{
  try {
    const {pickup,dropoff,distanceKm,vehicleType,paymentMethod,pickupLat,pickupLng,dropoffLat,dropoffLng}=req.body||{};
    const km=Number(distanceKm);
    if(!pickup||!dropoff||String(pickup).length>250||String(dropoff).length>250||!Number.isFinite(km)||km<=0||km>500||!['boda','taxi','tuktuk'].includes(vehicleType)||!['cash','mpesa'].includes(paymentMethod)) return res.status(400).json({error:'Enter pickup, destination, valid distance, vehicle and payment method.'});
    const fare=Math.round(km*FARE_PER_KM), fee=Math.round(fare*CABBY_RATE), payout=fare-fee;
    const code='CAB-'+Date.now().toString(36).toUpperCase()+'-'+Math.floor(100+Math.random()*900);
    const ins=await pool.query(`INSERT INTO trips(trip_code,rider_id,pickup,dropoff,pickup_lat,pickup_lng,dropoff_lat,dropoff_lng,distance_km,vehicle_type,fare,driver_payout,platform_fee,payment_method)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING *`,[code,req.user.id,String(pickup),String(dropoff),pickupLat??null,pickupLng??null,dropoffLat??null,dropoffLng??null,km,vehicleType,fare,payout,fee,paymentMethod]);
    let trip=ins.rows[0];
    // Assign the closest recently-seen approved online driver in the requested vehicle category.
    const ds=await pool.query(`SELECT user_id,lat,lng FROM drivers WHERE approved=TRUE AND online=TRUE AND vehicle_type=$1 AND last_seen>NOW()-INTERVAL '3 minutes' ORDER BY CASE WHEN lat IS NULL OR $2::float IS NULL THEN 999999 ELSE (POWER(lat-$2,2)+POWER(lng-$3,2)) END ASC LIMIT 1`,[vehicleType,pickupLat??null,pickupLng??null]);
    if(ds.rowCount){const assigned=await pool.query("UPDATE trips SET driver_id=$1,status='driver_assigned',updated_at=NOW() WHERE id=$2 RETURNING *",[ds.rows[0].user_id,trip.id]);trip=assigned.rows[0];await pool.query('UPDATE drivers SET online=FALSE WHERE user_id=$1',[ds.rows[0].user_id]);io.to(`user:${ds.rows[0].user_id}`).emit('trip:offer',tripView(trip));}
    else io.to('admins').emit('trip:new',tripView(trip));
    await emitTrip(trip); res.status(201).json({trip:tripView(trip),message:trip.driver_id?'A nearby driver has been assigned.':'Your request is in the dispatch queue. We are looking for an available driver.'});
  } catch(e){console.error(e);res.status(500).json({error:'Could not create ride request.'});}
});
app.get('/api/trips/mine',auth,async(req,res)=>{const col=req.user.role==='driver'?'driver_id':'rider_id';const r=await pool.query(`SELECT * FROM trips WHERE ${col}=$1 ORDER BY created_at DESC LIMIT 50`,[req.user.id]);res.json(r.rows.map(tripView));});
app.patch('/api/trips/:id/status',auth,role('driver','admin'),async(req,res)=>{
  const {status}=req.body||{}; if(!['accepted','arrived','in_progress','completed','cancelled'].includes(status)) return res.status(400).json({error:'Invalid trip status.'});
  const t=await getTrip(req.params.id);if(!t)return res.status(404).json({error:'Trip not found.'});
  if(req.user.role==='driver' && Number(t.driver_id)!==req.user.id)return res.status(403).json({error:'This trip is not assigned to you.'});
  const allowed={driver_assigned:['accepted','cancelled'],accepted:['arrived','cancelled'],arrived:['in_progress','cancelled'],in_progress:['completed']};
  if(!(allowed[t.status]||[]).includes(status))return res.status(409).json({error:`Cannot change trip from ${t.status} to ${status}.`});
  const r=await pool.query('UPDATE trips SET status=$1,updated_at=NOW() WHERE id=$2 RETURNING *',[status,t.id]);const updated=r.rows[0];await emitTrip(updated);res.json({trip:tripView(updated)});
});
app.post('/api/trips/:id/payment-code',auth,role('rider'),async(req,res)=>{
  const t=await getTrip(req.params.id);if(!t||Number(t.rider_id)!==req.user.id)return res.status(404).json({error:'Trip not found.'});
  const code=String(req.body.code||'').trim().toUpperCase();if(!/^[A-Z0-9]{6,20}$/.test(code))return res.status(400).json({error:'Enter a valid M-Pesa transaction code.'});
  const r=await pool.query("UPDATE trips SET payment_code=$1,payment_status='code_submitted',updated_at=NOW() WHERE id=$2 RETURNING *",[code,t.id]);await emitTrip(r.rows[0]);res.json({trip:tripView(r.rows[0]),message:'Code submitted. This is not automatic Safaricom verification.'});
});
app.post('/api/trips/:id/confirm-payment',auth,role('driver'),async(req,res)=>{
  const t=await getTrip(req.params.id);if(!t||Number(t.driver_id)!==req.user.id)return res.status(404).json({error:'Trip not found.'});if(!t.payment_code)return res.status(400).json({error:'No M-Pesa code has been submitted.'});
  const r=await pool.query("UPDATE trips SET payment_status='paid_to_driver',updated_at=NOW() WHERE id=$1 RETURNING *",[t.id]);await emitTrip(r.rows[0]);res.json({trip:tripView(r.rows[0])});
});

app.post('/api/admin/login',(req,res)=>{if(String(req.body.key||'')!==process.env.ADMIN_KEY)return res.status(401).json({error:'Incorrect administrator key.'});const u={id:0,name:'CABBY Administrator',role:'admin'};res.json({token:tokenFor(u),user:u});});
app.get('/api/admin/drivers',auth,role('admin'),async(_req,res)=>{const r=await pool.query(`SELECT u.id,u.name,u.phone,d.vehicle_type,d.vehicle_model,d.plate,d.mpesa_phone,d.approved,d.online,d.last_seen FROM users u JOIN drivers d ON d.user_id=u.id ORDER BY d.approved ASC,u.created_at DESC`);res.json(r.rows.map(x=>({...x,id:Number(x.id)})));});
app.patch('/api/admin/drivers/:id/approval',auth,role('admin'),async(req,res)=>{const approved=!!req.body.approved;const r=await pool.query('UPDATE drivers SET approved=$1 WHERE user_id=$2 RETURNING *',[approved,req.params.id]);if(!r.rowCount)return res.status(404).json({error:'Driver not found.'});io.to(`user:${req.params.id}`).emit('driver:approval',{approved});res.json({approved});});
app.get('/api/admin/trips',auth,role('admin'),async(_req,res)=>{const r=await pool.query('SELECT * FROM trips ORDER BY created_at DESC LIMIT 200');res.json(r.rows.map(tripView));});
app.get('/api/admin/summary',auth,role('admin'),async(_req,res)=>{const r=await pool.query(`SELECT COUNT(*)::int AS trips,COALESCE(SUM(fare),0)::int AS gross,COALESCE(SUM(platform_fee),0)::int AS commission,COUNT(*) FILTER(WHERE status='searching')::int AS waiting FROM trips`);res.json(r.rows[0]);});

io.use((socket,next)=>{try{const token=socket.handshake.auth?.token;if(!token)throw new Error();socket.user=jwt.verify(token,JWT_SECRET);next();}catch{next(new Error('Authentication required'));}});
io.on('connection',socket=>{if(socket.user.role==='admin')socket.join('admins');else socket.join(`user:${socket.user.id}`);socket.on('disconnect',()=>{});});
app.get('*',(req,res)=>res.sendFile(require('path').join(__dirname,'public','index.html')));
initDb().then(()=>server.listen(PORT,'0.0.0.0',()=>console.log(`CABBY running on ${PORT}`))).catch(e=>{console.error('Database initialization failed',e);process.exit(1);});
