// Konten Psikoedukasi: konten admin yang disetujui konselor langsung dapat diakses mahasiswa; rekomendasi prioritas
// mengikuti kata kunci hasil asesmen (termasuk konten yang disetujui SETELAH asesmen diisi); konten lain tetap bisa diakses kapan saja.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-konten-'));
process.env.MC_DATA_DIR = dir;
process.env.MC_EMAIL_MX_CHECK = '0';
const { server } = require('../server/index');
const { get, insert } = require('../server/db');
const { ITEMS } = require('../server/reference');

let base;
test.before(() => new Promise((r) => server.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/api`; r(); })));
test.after(() => { server.close(); server.closeAllConnections?.(); fs.rmSync(dir, { recursive: true, force: true }); setTimeout(() => process.exit(0), 50).unref(); });

const call = (t, p, { method = 'GET', body } = {}) => fetch(base + p, { method, headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
const json = async (t, p, o) => (await call(t, p, o)).json();
const login = async (id) => (await (await fetch(`${base}/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ identifier: id, password: 'mindcampus123' }) })).json()).access_token;

test('disetujui konselor → langsung terlihat; cocok asesmen → Prioritas; lainnya → bisa diakses kapan saja', async () => {
  const adm = await login('admin'); const kons = await login('K001'); const mhs = await login('2313020001');
  const sid = get("SELECT id FROM users WHERE nim_nip = '2313020001'").id;
  const a = JSON.parse(get('SELECT hasil_json FROM assessments WHERE user_id = ? ORDER BY diisi_pada DESC LIMIT 1', sid).hasil_json);
  assert.ok(a.butir_pemicu.length, 'mahasiswa demo memiliki butir pemicu');
  const kw = ITEMS.find((x) => x.no === a.butir_pemicu[0].no).kata_kunci;
  const mk = async (judul, kata_kunci) => { const r = await json(adm, '/content', { method: 'POST', body: { judul, tipe: 'artikel', kategori: 'V1', thumbnail_url: '/thumbs/V1.svg', ringkasan: 'Uji', isi: 'Isi uji konten.', kata_kunci, status: 'published' } }); if (!r.id) console.log('GAGAL', r); return r.id; };
  const cocok = await mk('Konten Uji Cocok Asesmen', [...kw, 'zzunik-cocok']);
  const umum = await mk('Konten Uji Umum Kapan Saja', ['zz-tanpa-kaitan']);
  assert.ok(cocok && umum, 'konten dibuat');
  // Sebelum disetujui konselor: belum terlihat mahasiswa
  let list = (await json(mhs, '/content')).items;
  assert.ok(!list.some((c) => c.id === cocok || c.id === umum));
  assert.equal((await call(mhs, `/content/${cocok}`)).status, 404);
  // Konselor menyetujui ("Gunakan untuk kampus saya") → langsung terlihat
  for (const id of [cocok, umum]) assert.equal((await call(kons, `/content/${id}/adopt`, { method: 'PUT', body: { status: 'published' } })).status, 200);
  const r = await json(mhs, '/content');
  const c1 = r.items.find((c) => c.id === cocok); const c2 = r.items.find((c) => c.id === umum);
  assert.ok(c1 && c2); assert.equal(r.ada_asesmen, true);
  assert.equal(c1.sesuai_asesmen, true); assert.ok(c1.kata_kunci_cocok.length);
  assert.equal(c2.sesuai_asesmen, false); assert.equal(c2.disarankan, false); // bisa diakses kapan saja
  assert.equal((await call(mhs, `/content/${umum}`)).status, 200);
  // Rekomendasi asesmen terakhir ikut diperbarui bila konten baru masuk 3 teratas
  const prio = r.items.filter((c) => c.prioritas).sort((a, b) => a.prioritas - b.prioritas).map((c) => c.id);
  const me = await json(mhs, '/assessments/me');
  const rec = (await json(mhs, `/assessments/${me.at(-1).id}`)).rekomendasi.filter((x) => x.jenis === 'konten' && x.sumber === 'otomatis').map((x) => x.target_id);
  assert.deepEqual(rec, prio);
  // Konselor menonaktifkan persetujuan → konten tidak lagi terlihat
  await call(kons, `/content/${umum}/adopt`, { method: 'PUT', body: { status: 'nonaktif' } });
  list = (await json(mhs, '/content')).items;
  assert.ok(!list.some((c) => c.id === umum));
});

test('mahasiswa dengan Konselor PAN-JALU lintas kampus melihat konten yang disetujui konselor tersebut', async () => {
  const adm = await login('admin');
  const pjId = get("SELECT p.user_id FROM panjalu_counselors p WHERE p.status = 'aktif' LIMIT 1")?.user_id;
  assert.ok(pjId, 'data demo memiliki Konselor PAN-JALU aktif');
  const pj = get('SELECT nim_nip, university_id FROM users WHERE id = ?', pjId);
  const pjTok = await login(pj.nim_nip);
  const uni = get("SELECT id FROM universities WHERE id NOT IN (SELECT DISTINCT university_id FROM users WHERE university_id IS NOT NULL) AND status != 'LAYANAN' LIMIT 1").id;
  const { hashPassword } = require('../server/security');
  const sid = insert('users', { role: 'mahasiswa', nim_nip: 'LUAR0001', nama: 'Mhs Luar', email: 'luar0001@x.id', password_hash: hashPassword('mindcampus123'), status: 'aktif', aktif: 1, university_id: uni, angkatan: 2024 });
  insert('student_counselors', { student_id: sid, counselor_id: pjId, jenis: 'panjalu' });
  const mhs = await login('LUAR0001');
  const id = (await json(adm, '/content', { method: 'POST', body: { judul: 'Konten PAN-JALU Uji', tipe: 'artikel', kategori: 'V2', thumbnail_url: '/thumbs/V1.svg', ringkasan: 'Uji', isi: 'Isi.', kata_kunci: ['zz-pj'], status: 'published' } })).id;
  assert.ok(!(await json(mhs, '/content')).items.some((c) => c.id === id));
  assert.equal((await call(pjTok, `/content/${id}/adopt`, { method: 'PUT', body: { status: 'published' } })).status, 200);
  assert.ok((await json(mhs, '/content')).items.some((c) => c.id === id));
  void pj.university_id;
});
