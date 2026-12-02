// Kelola Akun (admin): cari & lihat semua akun mahasiswa, konselor, dan koordinator; ubah profil & institusi
// (termasuk memindahkan konselor antara kampus ↔ PAN-JALU atau keduanya); aktifkan/nonaktifkan; blokir/buka blokir;
// atur ulang kata sandi; hapus akun (identitas dianonimkan sehingga email/NIM dapat dipakai mendaftar ulang).
const express = require('express');
const { all, get, run, insert, update, tx, audit, nowIso } = require('../db');
const { requireRole, fail, str } = require('../http');
const { hashPassword, randomToken, enc, dec, sha256 } = require('../security');
const { mails, validateEmail } = require('../mailer');
const { notify } = require('../services');
const campus = require('../campus');

const r = express.Router();
const admin = requireRole('admin');
const ROLES = ['mahasiswa', 'konselor', 'koordinator'];

const accountOr404 = (id) => {
  const u = get('SELECT * FROM users WHERE id = ? AND dihapus_pada IS NULL', id);
  if (!u || !ROLES.includes(u.role)) fail(404, 'Akun tidak ditemukan.');
  return u;
};
const statusLabel = (u) => (u.diblokir ? 'diblokir' : u.status);
function view(u) {
  const uni = u.university_id ? get('SELECT id, nama FROM universities WHERE id = ?', u.university_id) : null;
  const p = u.prodi_id ? get('SELECT id, nama_prodi, fakultas, jenjang FROM prodi WHERE id = ?', u.prodi_id) : null;
  const c = u.role === 'konselor' ? get('SELECT gelar, spesialisasi FROM counselors WHERE user_id = ?', u.id) : null;
  const k = u.role === 'koordinator' ? get('SELECT jabatan, unit FROM coordinators WHERE user_id = ?', u.id) : null;
  const pj = u.role === 'konselor' ? get('SELECT id, status, independen, kapasitas FROM panjalu_counselors WHERE user_id = ?', u.id) : null;
  return {
    id: u.id, role: u.role, nama: u.nama, email: u.email, nim_nip: u.nim_nip, status: statusLabel(u), diblokir: !!u.diblokir, alasan_penolakan: u.alasan_penolakan,
    telepon: dec(u.telepon), alamat: dec(u.alamat), angkatan: u.angkatan, kelas: u.kelas, gender: u.gender, akun_google: !!u.google_sub, profil_lengkap: u.profil_lengkap !== 0,
    universitas: uni ? { id: uni.id, nama: uni.nama } : null, prodi: p ? { id: p.id, nama: p.nama_prodi, fakultas: p.fakultas, jenjang: p.jenjang } : null,
    profesi: c?.gelar || null, spesialisasi: c?.spesialisasi || null, jabatan: k?.jabatan || null, unit: k?.unit || null,
    panjalu: pj ? { status: pj.status, independen: !!pj.independen, kapasitas: pj.kapasitas } : null,
    dibuat: u.created_at, terakhir_masuk: u.last_login_at,
  };
}

r.get('/admin/accounts', admin, (req, res) => {
  const w = ['dihapus_pada IS NULL', "role IN ('mahasiswa','konselor','koordinator')"]; const p = [];
  if (ROLES.includes(req.query.role)) { w.push('role = ?'); p.push(req.query.role); }
  const st = str(req.query.status, 30);
  if (st === 'diblokir') w.push('diblokir = 1');
  else if (['aktif', 'nonaktif', 'menunggu_verifikasi', 'menunggu_persetujuan', 'ditolak'].includes(st)) { w.push('status = ? AND diblokir = 0'); p.push(st); }
  const uni = str(req.query.uni, 12); if (uni) { w.push('university_id = ?'); p.push(uni); }
  const q = str(req.query.q, 80);
  if (q) { w.push('(nama LIKE ? OR email LIKE ? OR nim_nip LIKE ?)'); p.push(`%${q}%`, `%${q}%`, `%${q}%`); }
  const total = get(`SELECT COUNT(*) AS n FROM users WHERE ${w.join(' AND ')}`, ...p).n;
  const rows = all(`SELECT * FROM users WHERE ${w.join(' AND ')} ORDER BY created_at DESC LIMIT 200`, ...p);
  const n = (x) => get(`SELECT COUNT(*) AS n FROM users WHERE dihapus_pada IS NULL AND role IN ('mahasiswa','konselor','koordinator') AND ${x}`).n;
  res.json({ total, items: rows.map(view), ringkasan: { aktif: n("status = 'aktif' AND diblokir = 0"), nonaktif: n("status = 'nonaktif' AND diblokir = 0"), menunggu: n("status IN ('menunggu_persetujuan','menunggu_verifikasi') AND diblokir = 0"), diblokir: n('diblokir = 1') } });
});
r.get('/admin/accounts/:id', admin, (req, res) => {
  const u = accountOr404(req.params.id);
  res.json({ ...view(u), prodi_kampus: u.university_id ? campus.campusProdi(u.university_id) : [] });
});

// Ubah profil & institusi akun lain
r.patch('/admin/accounts/:id', admin, async (req, res) => {
  const u = accountOr404(req.params.id); const b = req.body || {}; const f = {};
  if ('nama' in b) { const n = str(b.nama, 120); if (n.length < 3) fail(400, 'Nama minimal 3 karakter.'); f.nama = n; }
  if ('nim_nip' in b && str(b.nim_nip, 30) !== u.nim_nip) {
    const nim = str(b.nim_nip, 30); if (!/^[A-Za-z0-9.\-]{4,30}$/.test(nim)) fail(400, 'NIM/NIP tidak valid.');
    if (get('SELECT 1 AS x FROM users WHERE nim_nip = ? AND id != ?', nim, u.id)) fail(409, 'NIM/NIP sudah dipakai akun lain.');
    f.nim_nip = nim;
  }
  if ('email' in b && str(b.email, 120).toLowerCase() !== u.email) {
    const v = await validateEmail(b.email, []); if (!v.ok) fail(400, v.message);
    if (get('SELECT 1 AS x FROM users WHERE email = ? AND id != ?', v.email, u.id)) fail(409, 'Email sudah dipakai akun lain.');
    Object.assign(f, { email: v.email, email_verified_at: nowIso() }); // diubah admin = dianggap terverifikasi
  }
  if ('telepon' in b) f.telepon = enc(str(b.telepon, 40));
  if ('alamat' in b) f.alamat = enc(str(b.alamat, 300));
  // Institusi: kampus mana pun dari daftar; konselor juga dapat dijadikan Konselor PAN-JALU independen (tanpa kampus)
  let uniBaru = null;
  if ('university_id' in b && b.university_id !== (u.university_id || '')) {
    const id = str(b.university_id, 12);
    if (!id) { if (u.role !== 'mahasiswa') fail(400, 'Konselor dan koordinator wajib memiliki institusi.'); uniBaru = { id: null }; }
    else {
      uniBaru = get('SELECT id FROM universities WHERE id = ?', id) || fail(400, 'Perguruan tinggi tidak ditemukan.');
      if (uniBaru.id === campus.PANJALU_UNI && u.role !== 'konselor') fail(400, 'Hanya konselor yang dapat menjadi Konselor PAN-JALU independen.');
    }
    f.university_id = uniBaru.id;
  }
  const uniAkhir = uniBaru ? uniBaru.id : u.university_id;
  if (u.role === 'mahasiswa') {
    if ('prodi_id' in b || uniBaru) {
      const pid = str(b.prodi_id, 40);
      if (pid && !get('SELECT 1 AS x FROM prodi WHERE id = ? AND university_id = ?', pid, uniAkhir)) fail(400, 'Program studi tidak ada di kampus tersebut.');
      f.prodi_id = pid || null;
    }
    if ('angkatan' in b) { const a = Number(b.angkatan); const y = new Date().getFullYear(); if (b.angkatan && !(a >= y - 15 && a <= y)) fail(400, 'Angkatan tidak valid.'); f.angkatan = b.angkatan ? a : null; }
    if ('kelas' in b) f.kelas = str(b.kelas, 5) || null;
    if ('gender' in b) f.gender = ['L', 'P'].includes(b.gender) ? b.gender : null;
  }
  // Status Konselor PAN-JALU: 'aktif' (dapat dipilih mahasiswa lintas kampus) atau 'tidak'. Konselor tanpa kampus wajib aktif.
  let pjMode = ['aktif', 'tidak'].includes(b.panjalu) ? b.panjalu : null;
  if (u.role === 'konselor' && uniAkhir === campus.PANJALU_UNI) pjMode = 'aktif';
  tx(() => {
    update('users', u.id, f);
    if (u.role === 'konselor' && ('profesi' in b || 'spesialisasi' in b)) {
      const c = get('SELECT id FROM counselors WHERE user_id = ?', u.id);
      const cf = { ...('profesi' in b ? { gelar: str(b.profesi, 120) } : {}), ...('spesialisasi' in b ? { spesialisasi: str(b.spesialisasi, 120) } : {}) };
      if (c) update('counselors', c.id, cf);
    }
    if (u.role === 'koordinator' && ('jabatan' in b || 'unit' in b)) {
      const k = get('SELECT id FROM coordinators WHERE user_id = ?', u.id);
      const kf = { ...('jabatan' in b ? { jabatan: str(b.jabatan, 120) } : {}), ...('unit' in b ? { unit: str(b.unit, 160) } : {}) };
      if (k) update('coordinators', k.id, kf); else insert('coordinators', { user_id: u.id, jabatan: kf.jabatan || 'Koordinator Layanan BK', unit: kf.unit || null });
    }
    if (uniBaru) {
      // Pindah institusi: hubungan pendampingan kampus lama berakhir; Konselor PAN-JALU pilihan mahasiswa tetap
      if (u.role === 'mahasiswa') { run("DELETE FROM student_counselors WHERE student_id = ? AND jenis = 'kampus'", u.id); run('UPDATE users SET pilih_konselor_pada = NULL WHERE id = ?', u.id); }
      if (u.role === 'konselor') {
        run("DELETE FROM student_counselors WHERE counselor_id = ? AND jenis = 'kampus'", u.id);
        const c = get('SELECT id FROM counselors WHERE user_id = ?', u.id); if (c) update('counselors', c.id, { lingkup_fakultas: '[]', lingkup_prodi: '[]' });
        run("UPDATE content_adoptions SET university_id = ? WHERE counselor_id = ?", uniBaru.id, u.id);
      }
      if (u.role === 'koordinator') run("UPDATE coordinator_claims SET status = 'dicabut' WHERE user_id = ? AND status IN ('menunggu','disetujui')", u.id);
    }
    if (u.role === 'konselor' && pjMode) {
      const pj = get('SELECT * FROM panjalu_counselors WHERE user_id = ?', u.id);
      const independen = uniAkhir === campus.PANJALU_UNI ? 1 : 0;
      if (pjMode === 'aktif') {
        if (pj) update('panjalu_counselors', pj.id, { status: 'aktif', independen, ditinjau_oleh: req.user.id, ditinjau_pada: nowIso(), ...(b.kapasitas ? { kapasitas: Number(b.kapasitas) } : {}) });
        else insert('panjalu_counselors', { user_id: u.id, alasan: 'Ditetapkan admin.', independen, status: 'aktif', diajukan_pada: nowIso(), ditinjau_oleh: req.user.id, ditinjau_pada: nowIso(), ...(b.kapasitas ? { kapasitas: Number(b.kapasitas) } : {}) });
      } else if (pj && pj.status === 'aktif') {
        update('panjalu_counselors', pj.id, { status: 'dicabut', independen, ditinjau_oleh: req.user.id, ditinjau_pada: nowIso(), catatan: 'Diatur admin melalui Kelola Akun.' });
        const ids = all("SELECT student_id FROM student_counselors WHERE counselor_id = ? AND jenis = 'panjalu'", u.id).map((x) => x.student_id);
        run("DELETE FROM student_counselors WHERE counselor_id = ? AND jenis = 'panjalu'", u.id);
        for (const sid of ids) notify(sid, { tipe: 'akun', judul: 'Konselor PAN-JALU-mu berganti', isi: 'Status Konselor PAN-JALU konselormu telah berakhir. Pilih konselor baru di menu Profil.', tautan: '#/s/profil' });
      } else if (pj) update('panjalu_counselors', pj.id, { independen });
    }
  });
  audit({ actor: req.user, aksi: 'admin_ubah_akun', entitas: 'users', entitas_id: u.id, alasan: [...Object.keys(f), ...(pjMode ? [`panjalu:${pjMode}`] : [])].join(', '), ip: req.ip });
  if (uniBaru || pjMode) notify(u.id, { tipe: 'akun', judul: 'Data akun Anda diperbarui admin', isi: uniBaru ? `Institusi: ${campus.universityName(uniBaru.id) || '-'}` : null });
  res.json(view(get('SELECT * FROM users WHERE id = ?', u.id)));
});

// Aktifkan / nonaktifkan / blokir / buka blokir
r.post('/admin/accounts/:id/status', admin, (req, res) => {
  const u = accountOr404(req.params.id); const aksi = str(req.body?.aksi, 20);
  const putus = () => run('UPDATE sessions SET revoked = 1 WHERE user_id = ?', u.id);
  if (aksi === 'aktifkan') update('users', u.id, { status: 'aktif', aktif: 1, diblokir: 0, alasan_penolakan: null, email_verified_at: u.email_verified_at || nowIso(), ...(u.status !== 'aktif' ? { disetujui_oleh: req.user.id, disetujui_pada: nowIso() } : {}) });
  else if (aksi === 'nonaktifkan') { update('users', u.id, { status: 'nonaktif', aktif: 0, token_version: u.token_version + 1 }); putus(); }
  else if (aksi === 'blokir') { update('users', u.id, { diblokir: 1, aktif: 0, token_version: u.token_version + 1 }); putus(); }
  else if (aksi === 'buka_blokir') update('users', u.id, { diblokir: 0, status: 'aktif', aktif: 1 });
  else fail(400, 'Aksi tidak dikenal.');
  audit({ actor: req.user, aksi: `admin_${aksi}_akun`, entitas: 'users', entitas_id: u.id, alasan: str(req.body?.alasan, 300) || null, ip: req.ip });
  res.json(view(get('SELECT * FROM users WHERE id = ?', u.id)));
});

// Atur ulang kata sandi: admin menetapkan kata sandi sementara, atau mengirim tautan atur ulang ke email
r.post('/admin/accounts/:id/password', admin, async (req, res) => {
  const u = accountOr404(req.params.id);
  if (req.body?.mode === 'email') {
    run("UPDATE email_tokens SET used_at = ? WHERE user_id = ? AND tujuan = 'reset' AND used_at IS NULL", nowIso(), u.id);
    const token = randomToken();
    insert('email_tokens', { user_id: u.id, tujuan: 'reset', kode_hash: null, tautan_hash: sha256(token), expires_at: new Date(Date.now() + 24 * 3600000).toISOString() });
    await mails.reset(u.email, u.nama, token);
    audit({ actor: req.user, aksi: 'admin_kirim_reset_sandi', entitas: 'users', entitas_id: u.id, ip: req.ip });
    return res.json({ ok: true, terkirim_ke: u.email });
  }
  const pw = String(req.body?.password || '');
  if (pw.length < 8 || !/[a-zA-Z]/.test(pw) || !/\d/.test(pw)) fail(400, 'Kata sandi minimal 8 karakter dan memuat huruf serta angka.');
  update('users', u.id, { password_hash: hashPassword(pw), sandi_diatur: 1, token_version: u.token_version + 1 });
  run('UPDATE sessions SET revoked = 1 WHERE user_id = ?', u.id);
  audit({ actor: req.user, aksi: 'admin_atur_sandi', entitas: 'users', entitas_id: u.id, ip: req.ip });
  notify(u.id, { tipe: 'akun', judul: 'Kata sandi Anda diatur ulang admin', isi: 'Masuk dengan kata sandi baru dari admin, lalu gantilah di menu Profil.' });
  res.json({ ok: true });
});

// Hapus akun: identitas dianonimkan dan akses dicabut; email & NIM/NIP bebas dipakai untuk mendaftar sebagai akun baru.
// Rekam layanan (asesmen, jurnal terenkripsi, sesi) tetap tersimpan tanpa identitas untuk keutuhan data & laporan agregat.
r.delete('/admin/accounts/:id', admin, (req, res) => {
  const u = accountOr404(req.params.id);
  const tag = u.id.replace(/-/g, '').slice(0, 10);
  tx(() => {
    update('users', u.id, { nama: 'Akun dihapus', email: `dihapus-${tag}@akun-dihapus.invalid`, nim_nip: `DEL-${tag}`, telepon: null, alamat: null, tanggal_lahir: null, google_sub: null,
      password_hash: hashPassword(randomToken()), status: 'nonaktif', aktif: 0, diblokir: 0, dihapus_pada: nowIso(), token_version: u.token_version + 1, identitas_disamarkan: 1 });
    run('UPDATE sessions SET revoked = 1 WHERE user_id = ?', u.id);
    run('DELETE FROM student_counselors WHERE student_id = ? OR counselor_id = ?', u.id, u.id);
    run("UPDATE panjalu_counselors SET status = 'dicabut', catatan = 'Akun dihapus admin.' WHERE user_id = ?", u.id);
    run("UPDATE content_adoptions SET status = 'nonaktif' WHERE counselor_id = ?", u.id);
    run("UPDATE email_tokens SET used_at = ? WHERE user_id = ? AND used_at IS NULL", nowIso(), u.id);
  });
  audit({ actor: req.user, aksi: 'admin_hapus_akun', entitas: 'users', entitas_id: u.id, alasan: `${u.role} ${u.nim_nip}`, ip: req.ip });
  res.json({ ok: true });
});

module.exports = r;
