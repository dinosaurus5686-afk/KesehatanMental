// Kelola Akun (admin) & profil mandiri: ubah profil/institusi, Konselor PAN-JALU ↔ kampus, aktif/nonaktif, blokir,
// atur ulang sandi, hapus akun lalu daftar ulang; mahasiswa & konselor memperbarui profilnya sendiri.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-akun-'));
process.env.MC_DATA_DIR = dir;
process.env.MC_EMAIL_MX_CHECK = '0';
const { server } = require('../server/index');
const { get } = require('../server/db');

let base;
test.before(() => new Promise((r) => server.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/api`; r(); })));
test.after(() => { server.close(); server.closeAllConnections?.(); fs.rmSync(dir, { recursive: true, force: true }); setTimeout(() => process.exit(0), 50).unref(); });

const call = (t, p, { method = 'GET', body } = {}) => fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...(t ? { Authorization: 'Bearer ' + t } : {}) }, body: body ? JSON.stringify(body) : undefined });
const json = async (t, p, o) => (await call(t, p, o)).json();
const loginRes = (id, pw = 'mindcampus123') => call(null, '/auth/login', { method: 'POST', body: { identifier: id, password: pw } });
const login = async (id, pw) => (await (await loginRes(id, pw)).json()).access_token;
const idOf = (nim) => get('SELECT id FROM users WHERE nim_nip = ?', nim).id;

test('hanya admin yang dapat mengelola akun', async () => {
  assert.equal((await call(await login('K001'), '/admin/accounts')).status, 403);
  assert.equal((await call(await login('KBK01'), '/admin/accounts')).status, 403);
  const d = await json(await login('admin'), '/admin/accounts?q=Budi');
  assert.ok(d.items.some((x) => x.nim_nip === '2313020001'));
});

test('admin memindahkan konselor: kampus → Konselor PAN-JALU independen → kampus lain + PAN-JALU (keduanya) → kampus saja', async () => {
  const adm = await login('admin'); const id = idOf('K003');
  let v = await json(adm, `/admin/accounts/${id}`, { method: 'PATCH', body: { university_id: 'PANJALU' } });
  assert.equal(v.universitas.id, 'PANJALU'); assert.equal(v.panjalu.status, 'aktif'); assert.equal(v.panjalu.independen, true);
  v = await json(adm, `/admin/accounts/${id}`, { method: 'PATCH', body: { university_id: '001001', panjalu: 'aktif' } });
  assert.equal(v.universitas.id, '001001'); assert.equal(v.panjalu.status, 'aktif'); assert.equal(v.panjalu.independen, false);
  v = await json(adm, `/admin/accounts/${id}`, { method: 'PATCH', body: { panjalu: 'tidak' } });
  assert.equal(v.panjalu.status, 'dicabut');
  assert.equal((await loginRes('K003')).status, 200); // tetap bisa masuk
  // Koordinator tidak boleh dijadikan Konselor PAN-JALU independen
  assert.equal((await call(adm, `/admin/accounts/${idOf('KBK01')}`, { method: 'PATCH', body: { university_id: 'PANJALU' } })).status, 400);
});

test('admin memindahkan mahasiswa ke kampus lain dan mengubah profilnya', async () => {
  const adm = await login('admin'); const id = idOf('2214010012');
  const v = await json(adm, `/admin/accounts/${id}`, { method: 'PATCH', body: { university_id: '001004', prodi_id: '', nama: 'Siti Nurhaliza R.', angkatan: 2022 } });
  assert.equal(v.universitas.id, '001004'); assert.equal(v.nama, 'Siti Nurhaliza R.'); assert.equal(v.prodi, null);
  assert.equal(get("SELECT COUNT(*) AS n FROM student_counselors WHERE student_id = ? AND jenis = 'kampus'", id).n, 0);
});

test('nonaktifkan → tidak bisa masuk; aktifkan → bisa; blokir → tidak bisa masuk & daftar ulang; buka blokir', async () => {
  const adm = await login('admin'); const id = idOf('2413020044');
  await call(adm, `/admin/accounts/${id}/status`, { method: 'POST', body: { aksi: 'nonaktifkan' } });
  assert.equal((await loginRes('2413020044')).status, 403);
  await call(adm, `/admin/accounts/${id}/status`, { method: 'POST', body: { aksi: 'aktifkan' } });
  assert.equal((await loginRes('2413020044')).status, 200);
  await call(adm, `/admin/accounts/${id}/status`, { method: 'POST', body: { aksi: 'blokir' } });
  const l = await loginRes('2413020044'); assert.equal(l.status, 403); assert.equal((await l.json()).code, 'BLOCKED');
  const email = get('SELECT email FROM users WHERE id = ?', id).email;
  const reg = await call(null, '/auth/register', { method: 'POST', body: { role: 'mahasiswa', nama: 'Daftar Ulang', nim_nip: '2599888001', email, password: 'abcd1234', prodi_id: 'P01', university_id: '071072', angkatan: new Date().getFullYear(), persetujuan: true } });
  assert.equal(reg.status, 403);
  await call(adm, `/admin/accounts/${id}/status`, { method: 'POST', body: { aksi: 'buka_blokir' } });
  assert.equal((await loginRes('2413020044')).status, 200);
});

test('admin mengatur ulang kata sandi (langsung & lewat email)', async () => {
  const adm = await login('admin'); const id = idOf('K002');
  assert.equal((await call(adm, `/admin/accounts/${id}/password`, { method: 'POST', body: { password: 'pendek' } })).status, 400);
  assert.equal((await call(adm, `/admin/accounts/${id}/password`, { method: 'POST', body: { password: 'SandiBaru123' } })).status, 200);
  assert.equal((await loginRes('K002')).status, 401);
  assert.equal((await loginRes('K002', 'SandiBaru123')).status, 200);
  const r = await json(adm, `/admin/accounts/${id}/password`, { method: 'POST', body: { mode: 'email' } });
  assert.ok(r.terkirim_ke);
});

test('hapus akun → tidak bisa masuk; email & NIM dapat dipakai mendaftar sebagai akun baru', async () => {
  const adm = await login('admin'); const u = get("SELECT id, email, nim_nip FROM users WHERE nim_nip = '2313020002'") || get("SELECT id, email, nim_nip FROM users WHERE role = 'mahasiswa' AND nim_nip != '2313020001' LIMIT 1");
  assert.equal((await call(adm, `/admin/accounts/${u.id}`, { method: 'DELETE' })).status, 200);
  assert.equal((await loginRes(u.nim_nip)).status, 401);
  assert.ok(!(await json(adm, `/admin/accounts?q=${u.nim_nip}`)).items.length);
  const reg = await call(null, '/auth/register', { method: 'POST', body: { role: 'mahasiswa', nama: 'Akun Baru', nim_nip: u.nim_nip, email: u.email, password: 'abcd1234', prodi_id: 'P01', university_id: '071072', angkatan: new Date().getFullYear(), persetujuan: true } });
  assert.equal(reg.status, 201);
});

test('mahasiswa memperbarui profilnya sendiri (nama, prodi, kampus)', async () => {
  const t = await login('2313020001');
  let me = await json(t, '/users/me', { method: 'PATCH', body: { nama: 'Budi Santoso Putra', kelas: 'B', telepon: '0811' } });
  assert.equal(me.nama, 'Budi Santoso Putra'); assert.equal(me.kelas, 'B');
  me = await json(t, '/users/me', { method: 'PATCH', body: { university_id: '001004', prodi_baru: { nama: 'Psikologi' }, angkatan: 2023 } });
  assert.equal(me.universitas.id, '001004'); assert.equal(me.prodi.nama, 'Psikologi');
  assert.equal(me.perlu_pilih_konselor, true);
});

test('konselor memperbarui profilnya; pindah kampus akun aktif hanya lewat admin', async () => {
  const t = await login('K001');
  const me = await json(t, '/users/me', { method: 'PATCH', body: { nama: 'Guruh Prasetyo, M.Pd.', profesi: 'Konselor (Kons.)', spesialisasi: 'Karier & akademik' } });
  assert.equal(me.nama, 'Guruh Prasetyo, M.Pd.');
  assert.equal(get("SELECT spesialisasi FROM counselors WHERE user_id = ?", idOf('K001')).spesialisasi, 'Karier & akademik');
  assert.equal((await call(t, '/users/me', { method: 'PATCH', body: { university_id: '001004' } })).status, 403);
});

test('pendaftar ditolak tetap bisa masuk, memperbaiki data, lalu mengajukan ulang', async () => {
  const email = 'ditolak.uji@outlook.com';
  await call(null, '/auth/register', { method: 'POST', body: { role: 'konselor', nama: 'Konselor Ditolak', nim_nip: 'NIPTOLAK1', email, password: 'abcd1234', spesialisasi: 'Akademik', university_id: '071072', persetujuan: true } });
  const f = fs.readdirSync(path.join(dir, 'outbox')).filter((x) => x.includes(email)).pop();
  const link = fs.readFileSync(path.join(dir, 'outbox', f), 'utf8').match(/\/api(\/auth\/verify-link\/[\w-]+)/)[1];
  await fetch(base + link, { redirect: 'manual' });
  const k = await login('KBK01'); const uid = idOf('NIPTOLAK1');
  await call(k, `/admin/counselors/${uid}/reject`, { method: 'POST', body: { alasan: 'Lengkapi profesi/lisensi.' } });
  const l = await (await loginRes('NIPTOLAK1', 'abcd1234')).json();
  assert.equal(l.user.status, 'ditolak'); assert.equal(l.user.alasan_penolakan, 'Lengkapi profesi/lisensi.');
  await call(l.access_token, '/users/me', { method: 'PATCH', body: { profesi: 'Psikolog Klinis (SIPP 123)' } });
  const r = await json(l.access_token, '/users/me/reapply', { method: 'POST', body: {} });
  assert.equal(r.status, 'menunggu_persetujuan');
});
