// Cabut–pasang status Konselor PAN-JALU tanpa memengaruhi login, dan batas percobaan yang ramah Wi-Fi bersama.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-cabut-'));
process.env.MC_DATA_DIR = dir;
process.env.MC_EMAIL_MX_CHECK = '0';
const { server } = require('../server/index');
const { get, insert } = require('../server/db');
const { hashPassword } = require('../server/security');

let base;
test.before(() => new Promise((r) => server.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/api`; r(); })));
test.after(() => { server.close(); server.closeAllConnections?.(); fs.rmSync(dir, { recursive: true, force: true }); setTimeout(() => process.exit(0), 50).unref(); });

const post = (p, body, t) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(t ? { Authorization: 'Bearer ' + t } : {}) }, body: JSON.stringify(body) });
const login = async (id, pw = 'mindcampus123') => post('/auth/login', { identifier: id, password: pw });
const token = async (id, pw) => (await (await login(id, pw)).json()).access_token;

test('status Konselor PAN-JALU independen dicabut → tetap bisa masuk & memperbarui akun → dipasang kembali', async () => {
  const uid = insert('users', { role: 'konselor', nim_nip: 'INDCP01', nama: 'Psikolog Independen', email: 'indcp@x.id', password_hash: hashPassword('Rahasia123'), status: 'aktif', aktif: 1, university_id: 'PANJALU' });
  insert('counselors', { user_id: uid, spesialisasi: 'Kecemasan', lingkup_fakultas: '[]', jam_operasional: '{}', jenis_layanan_aktif: '[]' });
  const pid = insert('panjalu_counselors', { user_id: uid, alasan: 'Psikolog klinis berlisensi.', independen: 1, status: 'aktif', diajukan_pada: new Date().toISOString(), kapasitas: 40 });
  const adm = await token('admin');
  assert.equal((await post(`/admin/panjalu/${pid}/revoke`, { catatan: 'Jeda tugas sementara.' }, adm)).status, 200);
  assert.equal(get('SELECT status FROM users WHERE id = ?', uid).status, 'aktif');
  const l = await login('INDCP01', 'Rahasia123');
  assert.equal(l.status, 200);
  const t = (await l.json()).access_token;
  const me = await (await fetch(base + '/users/me', { headers: { Authorization: 'Bearer ' + t } })).json();
  assert.equal(me.konselor_panjalu.status, 'dicabut');
  const upd = await fetch(base + '/users/me', { method: 'PATCH', headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, body: JSON.stringify({ telepon: '0812-1111-2222' }) });
  assert.equal(upd.status, 200); assert.equal((await upd.json()).telepon, '0812-1111-2222');
  // Pasang kembali
  assert.equal((await post(`/admin/panjalu/${pid}/restore`, { kapasitas: 25 }, adm)).status, 200);
  const p = get('SELECT status, kapasitas FROM panjalu_counselors WHERE id = ?', pid);
  assert.equal(p.status, 'aktif'); assert.equal(p.kapasitas, 25);
  // Cabut lagi & pasang lagi: berulang tanpa masalah
  assert.equal((await post(`/admin/panjalu/${pid}/revoke`, { catatan: 'Cabut kedua.' }, adm)).status, 200);
  assert.equal((await login('INDCP01', 'Rahasia123')).status, 200);
  assert.equal((await post(`/admin/panjalu/${pid}/restore`, {}, adm)).status, 200);
  assert.equal((await post(`/admin/panjalu/${pid}/restore`, {}, adm)).status, 404); // sudah aktif
});

test('akun yang dulu ikut dinonaktifkan saat dicabut bisa dipasang kembali dan aktif lagi', async () => {
  const uid = insert('users', { role: 'konselor', nim_nip: 'INDCP02', nama: 'Psikolog Lama', email: 'indcp2@x.id', password_hash: hashPassword('Rahasia123'), status: 'nonaktif', aktif: 0, university_id: 'PANJALU' });
  insert('counselors', { user_id: uid, spesialisasi: 'Karier', lingkup_fakultas: '[]', jam_operasional: '{}', jenis_layanan_aktif: '[]' });
  const pid = insert('panjalu_counselors', { user_id: uid, alasan: 'Psikolog.', independen: 1, status: 'dicabut', diajukan_pada: new Date().toISOString() });
  assert.equal((await login('INDCP02', 'Rahasia123')).status, 403);
  assert.equal((await post(`/admin/panjalu/${pid}/restore`, {}, await token('admin'))).status, 200);
  assert.equal((await login('INDCP02', 'Rahasia123')).status, 200);
});

test('Wi-Fi bersama: 40 akun berbeda dari satu IP dapat masuk bersamaan; tebak sandi satu akun tetap dibatasi', async () => {
  for (let i = 0; i < 40; i++) insert('users', { role: 'mahasiswa', nim_nip: `WIFI${String(i).padStart(4, '0')}`, nama: `Mhs ${i}`, email: `wifi${i}@x.id`, password_hash: hashPassword('Rahasia123'), status: 'aktif', aktif: 1, university_id: '071072' });
  const res = await Promise.all(Array.from({ length: 40 }, (_, i) => login(`WIFI${String(i).padStart(4, '0')}`, 'Rahasia123')));
  assert.ok(res.every((r) => r.status === 200), res.map((r) => r.status).join(','));
  const salah = []; for (let i = 0; i < 12; i++) salah.push((await login('WIFI0000', 'salah')).status);
  assert.equal(salah.at(-1), 429);
  assert.equal((await login('WIFI0001', 'Rahasia123')).status, 200); // akun lain di Wi-Fi yang sama tidak ikut terblokir
  const cari = await Promise.all(Array.from({ length: 200 }, () => fetch(base + '/public/universities?q=kediri')));
  assert.ok(cari.every((r) => r.status === 200));
});
