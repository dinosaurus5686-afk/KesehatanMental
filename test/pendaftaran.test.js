// Revisi pendaftaran: status kampus terdaftar, konselor pertama langsung aktif, koordinator selalu ditinjau admin,
// verifikasi email cukup klik tombol, serta masuk/daftar dengan Google dan Lengkapi profil.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-daftar-'));
process.env.MC_DATA_DIR = dir;
process.env.MC_EMAIL_MX_CHECK = '0';
process.env.MC_LOGIN_RATE = '100';
process.env.MC_GOOGLE_CLIENT_ID = 'uji-client.apps.googleusercontent.com';
const { server } = require('../server/index');
const google = require('../server/google');
const { get: dbGet } = require('../server/db');

// Kunci RSA uji menggantikan kunci publik Google
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
google._setKeysForTest({ kunci1: publicKey });
const gToken = (claims, { kid = 'kunci1', key = privateKey } = {}) => {
  const h = Buffer.from(JSON.stringify({ alg: 'RS256', kid, typ: 'JWT' })).toString('base64url');
  const p = Buffer.from(JSON.stringify({ iss: 'https://accounts.google.com', aud: process.env.MC_GOOGLE_CLIENT_ID, exp: Math.floor(Date.now() / 1000) + 600, email_verified: true, ...claims })).toString('base64url');
  return `${h}.${p}.${crypto.sign('RSA-SHA256', Buffer.from(`${h}.${p}`), key).toString('base64url')}`;
};

let base;
test.before(() => new Promise((r) => server.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/api`; r(); })));
test.after(() => { server.close(); server.closeAllConnections?.(); fs.rmSync(dir, { recursive: true, force: true }); setTimeout(() => process.exit(0), 50).unref(); });

const post = (p, body, t) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(t ? { Authorization: 'Bearer ' + t } : {}) }, body: JSON.stringify(body) });
const get = (p, t) => fetch(base + p, { headers: t ? { Authorization: 'Bearer ' + t } : {} });
const login = async (id) => (await (await post('/auth/login', { identifier: id, password: 'mindcampus123' })).json()).access_token;
const verifyLink = (email) => {
  const f = fs.readdirSync(path.join(dir, 'outbox')).filter((x) => x.includes(email)).sort().pop();
  const t = fs.readFileSync(path.join(dir, 'outbox', f), 'utf8');
  assert.equal(/\b\d{6}\b/.test(t.replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, '')), false, 'email verifikasi tidak lagi memuat kode 6 digit');
  return t.match(/\/api(\/auth\/verify-link\/[\w-]+)/)[1];
};
const click = (email) => fetch(base + verifyLink(email), { redirect: 'manual' });
const daftarKonselor = (nim, email, uni) => post('/auth/register', { role: 'konselor', nama: `Konselor ${nim}`, nim_nip: nim, email, password: 'abcd1234', spesialisasi: 'Akademik', university_id: uni, persetujuan: true });

test('pencarian kampus menandai kampus yang sudah terdaftar (punya konselor/koordinator aktif)', async () => {
  const unp = (await (await get('/public/universities?q=Nusantara PGRI Kediri')).json()).find((u) => u.id === '071072');
  assert.equal(unp.terdaftar, true);
  const baru = (await (await get('/public/universities?q=024137')).json()).find((u) => u.id === '024137');
  assert.equal(baru.terdaftar, false);
  const d = await (await get('/public/universities/024137')).json();
  assert.equal(d.terdaftar, false); assert.equal(d.koordinator_aktif, false);
});

test('konselor pertama di kampus yang belum terdaftar langsung aktif setelah klik verifikasi; konselor berikutnya menunggu', async () => {
  assert.equal((await daftarKonselor('NIPBARU1', 'pertama@outlook.com', '024137')).status, 201);
  const v = await click('pertama@outlook.com');
  assert.equal(v.headers.get('location'), '/?verifikasi=aktif#/');
  assert.equal(dbGet("SELECT status FROM users WHERE nim_nip = 'NIPBARU1'").status, 'aktif');
  assert.equal((await (await get('/public/universities/024137')).json()).terdaftar, true);
  // Kampus kini terdaftar tetapi belum punya koordinator → pendaftar kedua ditinjau admin
  await daftarKonselor('NIPBARU2', 'kedua@outlook.com', '024137');
  assert.equal((await click('kedua@outlook.com')).headers.get('location'), '/?verifikasi=menunggu-konselor#/');
  const admin = await login('admin');
  const list = await (await get('/admin/counselors', admin)).json();
  const c = list.items.find((x) => x.email === 'kedua@outlook.com');
  assert.equal(c.status, 'menunggu_persetujuan');
  assert.equal((await post(`/admin/counselors/${c.id}/approve`, {}, admin)).status, 200);
  assert.equal((await post('/auth/login', { identifier: 'kedua@outlook.com', password: 'abcd1234' })).status, 200);
});

test('koordinator selalu menunggu persetujuan admin, termasuk di kampus yang belum terdaftar', async () => {
  const r = await post('/auth/register', { role: 'koordinator', nama: 'Koordinator Baru', nim_nip: 'KBKBARU1', email: 'koor.baru@outlook.com', password: 'abcd1234', jabatan: 'Koordinator', university_id: '024138', persetujuan: true });
  assert.equal(r.status, 201);
  assert.equal((await click('koor.baru@outlook.com')).headers.get('location'), '/?verifikasi=menunggu-koordinator#/');
  assert.equal(dbGet("SELECT status FROM users WHERE nim_nip = 'KBKBARU1'").status, 'menunggu_persetujuan');
});

test('kode verifikasi lama tidak berlaku lagi (endpoint dihapus)', async () => {
  assert.notEqual((await post('/auth/verify', { email: 'x@outlook.com', kode: '123456' })).status, 200);
});

test('Google: token palsu ditolak; akun baru meminta jenis akun', async () => {
  const { privateKey: lain } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  assert.equal((await post('/auth/google', { credential: gToken({ sub: 'g1', email: 'a@gmail.com' }, { key: lain }) })).status, 401);
  assert.equal((await post('/auth/google', { credential: gToken({ sub: 'g1', email: 'a@gmail.com', aud: 'aplikasi-lain' }) })).status, 401);
  assert.equal((await post('/auth/google', { credential: gToken({ sub: 'g1', email: 'a@gmail.com', exp: 1000 }) })).status, 401);
  const r = await post('/auth/google', { credential: gToken({ sub: 'g1', email: 'a@gmail.com', name: 'Ani' }) });
  assert.equal(r.status, 409); assert.equal((await r.json()).code, 'NEED_ROLE');
});

test('Google mahasiswa: langsung aktif & terverifikasi, fitur terkunci sampai profil dilengkapi', async () => {
  const cred = gToken({ sub: 'g-mhs', email: 'ani.mhs@gmail.com', name: 'Ani Lestari' });
  const r = await (await post('/auth/google', { credential: cred, role: 'mahasiswa' })).json();
  assert.equal(r.user.profil_lengkap, false); assert.equal(r.user.akun_google, true);
  const u = dbGet("SELECT * FROM users WHERE email = 'ani.mhs@gmail.com'");
  assert.equal(u.status, 'aktif'); assert.ok(u.email_verified_at);
  const blocked = await get('/journal-entries', r.access_token);
  assert.equal(blocked.status, 403); assert.equal((await blocked.json()).code, 'PROFILE_INCOMPLETE');
  assert.equal((await get('/users/me', r.access_token)).status, 200);
  const c = await post('/users/me/complete', { nama: 'Ani Lestari', nim_nip: '2599111001', university_id: '071072', prodi_id: 'P01', angkatan: new Date().getFullYear(), persetujuan: true }, r.access_token);
  const cj = await c.json();
  assert.equal(c.status, 200, JSON.stringify(cj)); assert.equal(cj.status, 'aktif'); assert.equal(cj.user.profil_lengkap, true);
  assert.equal((await get('/journal-entries', r.access_token)).status, 200);
  // Masuk lagi dengan Google: akun yang sama, tanpa memilih jenis akun
  const again = await (await post('/auth/google', { credential: cred })).json();
  assert.equal(again.user.id, r.user.id);
  // Membuat kata sandi tanpa kata sandi lama, lalu bisa masuk dengan NIM
  assert.equal((await post('/users/me/password', { baru: 'sandiBaru1' }, again.access_token)).status, 200);
  assert.equal((await post('/auth/login', { identifier: '2599111001', password: 'sandiBaru1' })).status, 200);
});

test('Google konselor: kampus terdaftar → menunggu koordinator; kampus belum terdaftar → langsung aktif', async () => {
  const r1 = await (await post('/auth/google', { credential: gToken({ sub: 'g-k1', email: 'k1@gmail.com', name: 'Konselor Satu' }), role: 'konselor' })).json();
  const c1 = await (await post('/users/me/complete', { nim_nip: 'NIPG0001', university_id: '071072', spesialisasi: 'Karier', persetujuan: true }, r1.access_token)).json();
  assert.equal(c1.status, 'menunggu_persetujuan');
  const again = await (await post('/auth/google', { credential: gToken({ sub: 'g-k1', email: 'k1@gmail.com' }) })).json();
  assert.equal(again.user.status, 'menunggu_persetujuan'); // tetap bisa masuk, akses terbatas pada profil
  const r2 = await (await post('/auth/google', { credential: gToken({ sub: 'g-k2', email: 'k2@gmail.com', name: 'Konselor Dua' }), role: 'konselor' })).json();
  const c2 = await (await post('/users/me/complete', { nim_nip: 'NIPG0002', university_id: '024139', spesialisasi: 'Karier', persetujuan: true }, r2.access_token)).json();
  assert.equal(c2.status, 'aktif');
});

test('Google pada email yang sudah terdaftar tetapi belum diverifikasi: akun tertaut & terverifikasi', async () => {
  await post('/auth/register', { role: 'mahasiswa', nama: 'Budi Dua', nim_nip: '2599222002', email: 'budi.dua@gmail.com', password: 'abcd1234', prodi_id: 'P01', university_id: '071072', angkatan: new Date().getFullYear(), persetujuan: true });
  const r = await post('/auth/google', { credential: gToken({ sub: 'g-budi', email: 'budi.dua@gmail.com' }) });
  assert.equal(r.status, 200);
  const u = dbGet("SELECT * FROM users WHERE email = 'budi.dua@gmail.com'");
  assert.equal(u.status, 'aktif'); assert.equal(u.google_sub, 'g-budi'); assert.equal(u.profil_lengkap, 1);
});
