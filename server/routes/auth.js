// Autentikasi, pendaftaran mandiri dengan verifikasi email, lupa kata sandi, data publik (web Home).
const express = require('express');
const crypto = require('node:crypto');
const { get, run, all, insert, update, tx, audit, getConfig, nowIso } = require('../db');
const { verifyPassword, hashPassword, signJwt, sha256, randomToken, dec, enc } = require('../security');
const { fail, authenticate, rateLimit, str } = require('../http');
const { mails, validateEmail, mailMode } = require('../mailer');
const { notify, activePeer, coordinatorUsers } = require('../services');
const { DEFAULT_HOME, DARURAT_FAQ } = require('../home');
const campus = require('../campus');
const google = require('../google');

const r = express.Router();
const ACCESS_TTL = 15 * 60;
const REFRESH_DAYS = 7;
const TOKEN_MIN = 30;
const VERIFY_MIN = 24 * 60;
const COOKIE = 'mc_refresh';

function readCookie(req, name) {
  const m = (req.headers.cookie || '').split(';').map((s) => s.trim()).find((s) => s.startsWith(name + '='));
  return m ? decodeURIComponent(m.slice(name.length + 1)) : null;
}
function setRefreshCookie(req, res, token) {
  const secure = req.secure || req.headers['x-forwarded-proto'] === 'https';
  res.setHeader('Set-Cookie', `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/api/auth; Max-Age=${REFRESH_DAYS * 86400}${secure ? '; Secure' : ''}`);
}

function publicUser(u) {
  const p = u.prodi_id ? get('SELECT * FROM prodi WHERE id = ?', u.prodi_id) : null;
  const c = u.role === 'konselor' ? get('SELECT * FROM counselors WHERE user_id = ?', u.id) : null;
  const k = u.role === 'koordinator' ? get('SELECT jabatan, unit FROM coordinators WHERE user_id = ?', u.id) : null;
  const uni = u.university_id ? get('SELECT * FROM universities WHERE id = ?', u.university_id) : null;
  return {
    id: u.id, role: u.role, nim_nip: u.nim_nip, nama: u.nama, email: u.email, angkatan: u.angkatan, kelas: u.kelas, gender: u.gender,
    tanggal_lahir: u.tanggal_lahir, alamat: dec(u.alamat), telepon: dec(u.telepon), identitas_disamarkan: !!u.identitas_disamarkan, peer: u.role === 'mahasiswa' && !!activePeer(u.id),
    prodi: p ? { id: p.id, nama: p.nama_prodi, fakultas: p.fakultas, fakultas_kode: p.fakultas_kode, jenjang: p.jenjang } : null,
    universitas: campus.universityView(uni),
    konselor: c ? { profesi: c.gelar || null, spesialisasi: c.spesialisasi, status_jaga: !!c.status_jaga, lingkup_fakultas: JSON.parse(c.lingkup_fakultas), lingkup_prodi: JSON.parse(c.lingkup_prodi || '[]'), layanan_terbuka: !!c.layanan_terbuka } : null,
    koordinator: k ? { jabatan: k.jabatan, unit: k.unit } : null,
    konselor_panjalu: u.role === 'konselor' ? (get('SELECT status, catatan, independen, kapasitas, ditinjau_pada FROM panjalu_counselors WHERE user_id = ?', u.id) || null) : null,
    // Mahasiswa yang belum memilih konselor (kampus maupun PAN-JALU) diminta memilih saat masuk
    perlu_pilih_konselor: u.role === 'mahasiswa' && !u.pilih_konselor_pada && !get('SELECT 1 AS x FROM student_counselors WHERE student_id = ?', u.id),
    status: u.status, alasan_penolakan: u.status === 'ditolak' ? u.alasan_penolakan : null,
    profil_lengkap: u.profil_lengkap !== 0, akun_google: !!u.google_sub, sandi_diatur: u.sandi_diatur !== 0,
    rangkap_koordinator: u.role === 'konselor' ? (get("SELECT status, catatan, created_at, ditinjau_pada FROM coordinator_claims WHERE user_id = ? ORDER BY created_at DESC LIMIT 1", u.id) || null) : null,
  };
}

function issue(req, res, user) {
  const refresh = randomToken();
  insert('sessions', { user_id: user.id, token_hash: sha256(refresh), expires_at: new Date(Date.now() + REFRESH_DAYS * 86400000).toISOString(), user_agent: str(req.headers['user-agent'], 300), ip: req.ip });
  setRefreshCookie(req, res, refresh);
  return { access_token: signJwt({ sub: user.id, role: user.role, tv: user.token_version }, ACCESS_TTL), expires_in: ACCESS_TTL, user: publicUser(user) };
}

const STATUS_MSG = {
  menunggu_verifikasi: ['Email belum diverifikasi. Buka email dari PAN-JALU lalu klik tombol Verifikasi email.', 'EMAIL_UNVERIFIED'],
  menunggu_persetujuan: ['Email sudah terverifikasi. Akun Anda sedang menunggu persetujuan; kami akan mengabari lewat email.', 'PENDING_APPROVAL'],
  ditolak: ['Pendaftaran Anda belum disetujui. Periksa email Anda untuk alasannya atau hubungi Unit Layanan Konseling.', 'REJECTED'],
  nonaktif: ['Akun dinonaktifkan. Hubungi Unit Layanan Konseling.', 'INACTIVE'],
  diblokir: ['Akun ini diblokir admin PAN-JALU. Hubungi admin bila menurut Anda ini keliru.', 'BLOCKED'],
};

// Pengguna satu Wi-Fi kampus berbagi satu alamat IP publik. Karena itu batas percobaan dihitung per akun/email
// (melindungi dari tebak kata sandi), sedangkan batas per IP dibuat longgar agar satu kelas bisa masuk bersamaan.
const idKey = (prefix, field) => (req) => `${prefix}:${req.ip}:${String(req.body?.[field] || '').trim().toLowerCase()}`;
const ipLimit = (windowMs, max) => rateLimit({ windowMs, max: Number(process.env.MC_IP_RATE_MULT || 1) * max, key: (req) => 'ip:' + req.path + ':' + req.ip, message: 'Server sedang menerima banyak permintaan dari jaringan Anda. Tunggu sebentar lalu coba lagi.' });
r.post('/auth/login', ipLimit(60000, 600), rateLimit({ windowMs: 60000, max: Number(process.env.MC_LOGIN_RATE || 10), key: idKey('login', 'identifier'), message: 'Terlalu banyak percobaan masuk untuk akun ini. Tunggu 1 menit.' }), (req, res) => {
  const id = str(req.body?.identifier, 120); const pw = String(req.body?.password || '');
  const user = get('SELECT * FROM users WHERE nim_nip = ? OR email = ?', id, id.toLowerCase());
  if (!user || !verifyPassword(pw, user.password_hash)) { audit({ aksi: 'login_gagal', entitas: 'users', entitas_id: user?.id, ip: req.ip }); fail(401, 'Email/NIM/NIP atau kata sandi salah.'); }
  const tolak = loginBlock(user); if (tolak) return res.status(403).json(tolak);
  update('users', user.id, { last_login_at: nowIso() });
  audit({ actor: user, aksi: 'login', entitas: 'users', entitas_id: user.id, ip: req.ip });
  res.json(issue(req, res, user));
});

// Akun yang menunggu persetujuan atau ditolak tetap dapat masuk (akses terbatas pada profil sendiri);
// akun belum terverifikasi, dinonaktifkan, atau diblokir tidak dapat masuk.
function loginBlock(user) {
  if (user.diblokir) { const [m, code] = STATUS_MSG.diblokir; return { error: m, code, email: user.email }; }
  if (['aktif', 'menunggu_persetujuan', 'ditolak'].includes(user.status)) return null;
  const [m, code] = STATUS_MSG[user.status] || STATUS_MSG.nonaktif; return { error: m, code, email: user.email };
}

r.post('/auth/refresh', (req, res) => {
  const token = readCookie(req, COOKIE);
  const s = token ? get('SELECT * FROM sessions WHERE token_hash = ? AND revoked = 0', sha256(token)) : null;
  if (!s || s.expires_at < nowIso()) fail(401, 'Sesi berakhir. Silakan masuk kembali.', 'UNAUTHENTICATED');
  const user = get('SELECT * FROM users WHERE id = ?', s.user_id);
  if (!user || loginBlock(user)) fail(401, 'Akun tidak aktif.', 'UNAUTHENTICATED');
  update('sessions', s.id, { revoked: 1 }); // rotasi refresh token
  res.json(issue(req, res, user));
});

r.post('/auth/logout', (req, res) => {
  const token = readCookie(req, COOKIE);
  if (token) run('UPDATE sessions SET revoked = 1 WHERE token_hash = ?', sha256(token));
  res.setHeader('Set-Cookie', `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/api/auth; Max-Age=0`);
  res.json({ ok: true });
});

// ---------- Pendaftaran mandiri ----------
function strongPassword(pw) {
  if (pw.length < 8) return 'Kata sandi minimal 8 karakter.';
  if (!/[a-zA-Z]/.test(pw) || !/\d/.test(pw)) return 'Kata sandi harus memuat huruf dan angka.';
  return null;
}

async function sendToken(user, tujuan) {
  run('UPDATE email_tokens SET used_at = ? WHERE user_id = ? AND tujuan = ? AND used_at IS NULL', nowIso(), user.id, tujuan);
  const token = randomToken();
  // Verifikasi cukup dengan mengklik tombol di email (tanpa kode); tautan berlaku 24 jam
  const menit = tujuan === 'verifikasi' ? VERIFY_MIN : TOKEN_MIN;
  insert('email_tokens', { user_id: user.id, tujuan, kode_hash: null, tautan_hash: sha256(token), expires_at: new Date(Date.now() + menit * 60000).toISOString() });
  if (tujuan === 'verifikasi') await mails.verifikasi(user.email, user.nama, token);
  else await mails.reset(user.email, user.nama, token);
}

// Data profil (kampus, prodi, angkatan, Konselor PAN-JALU) — dipakai saat mendaftar dan saat melengkapi profil akun Google
function parseProfile(role, b) {
  // Konselor independen (tidak terikat kampus) mendaftar langsung sebagai Konselor PAN-JALU; disetujui admin
  const independen = role === 'konselor' && !!b.independen;
  const ajukanPanjalu = role === 'konselor' && (independen || !!b.ajukan_panjalu);
  const alasanPj = str(b.alasan_panjalu, 1000);
  if (ajukanPanjalu && alasanPj.length < 10) fail(400, 'Tuliskan alasan/pengalaman Anda sebagai Konselor PAN-JALU (minimal 10 karakter).');
  let uniId = independen ? campus.PANJALU_UNI : str(b.university_id, 12);
  // Mahasiswa dari kampus yang belum ada di daftar: kampus diusulkan dari nama yang diketik
  if (!uniId && role === 'mahasiswa' && b.kampus_baru) uniId = campus.proposeUniversity(b.kampus_baru?.nama, b.kampus_baru?.kota) || fail(400, 'Tuliskan nama perguruan tinggi lengkap (minimal 5 karakter).');
  const uni = get('SELECT id FROM universities WHERE id = ?', uniId);
  if (!uni || (!independen && uni.id === campus.PANJALU_UNI)) fail(400, 'Pilih perguruan tinggi Anda dari daftar.');
  let prodiId = null; let angkatan = null; let prodiBaru = null;
  if (role === 'mahasiswa') {
    prodiId = str(b.prodi_id, 40);
    if (prodiId && !get("SELECT 1 AS x FROM prodi WHERE id = ? AND university_id = ? AND status = 'aktif'", prodiId, uni.id)) fail(400, 'Program studi tidak ditemukan di kampus ini.');
    if (!prodiId) {
      // Kampus belum punya daftar prodi lengkap: mahasiswa mengusulkan prodinya, koordinator kampus merapikannya
      prodiBaru = { nama: str(b.prodi_baru?.nama, 120), fakultas: str(b.prodi_baru?.fakultas, 120) || 'Belum ditentukan', jenjang: str(b.prodi_baru?.jenjang, 10) || 'S1' };
      if (prodiBaru.nama.length < 3) fail(400, 'Pilih program studi, atau tuliskan nama program studi Anda bila belum ada di daftar.');
    }
    angkatan = Number(b.angkatan);
    const y = new Date().getFullYear();
    if (!(angkatan >= y - 10 && angkatan <= y)) fail(400, 'Angkatan tidak valid.');
  }
  return { independen, ajukanPanjalu, alasanPj, uni, prodiId, angkatan, prodiBaru };
}
const prodiFor = (pf) => {
  if (!pf.prodiBaru) return pf.prodiId;
  const ada = get('SELECT id FROM prodi WHERE university_id = ? AND lower(nama_prodi) = lower(?)', pf.uni.id, pf.prodiBaru.nama);
  return ada?.id || insert('prodi', { university_id: pf.uni.id, nama_prodi: pf.prodiBaru.nama, fakultas: pf.prodiBaru.fakultas, fakultas_kode: campus.facultyCode(pf.prodiBaru.fakultas), jenjang: pf.prodiBaru.jenjang, status: 'usulan' });
};
const counselorRow = (id, b) => ({
  user_id: id, spesialisasi: str(b.spesialisasi, 120), gelar: str(b.profesi, 120),
  lingkup_fakultas: '[]', // konteks kerja (fakultas/prodi) diisi konselor setelah akun aktif
  jam_operasional: JSON.stringify({ Senin: '08.00–15.00', Selasa: '08.00–15.00', Rabu: '08.00–15.00', Kamis: '08.00–15.00', Jumat: '08.00–11.00', Sabtu: 'Tutup', Minggu: 'Tutup' }),
  jenis_layanan_aktif: JSON.stringify(['Konseling Individu', 'Konseling Daring']),
});

const registerLimiter = [ipLimit(3600000, 1000), rateLimit({ windowMs: 3600000, max: 10, key: idKey('reg', 'email'), message: 'Terlalu banyak percobaan pendaftaran dengan email ini. Coba lagi nanti.' })];
r.post('/auth/register', registerLimiter, async (req, res) => {
  const b = req.body || {};
  const role = ['mahasiswa', 'konselor', 'koordinator'].includes(b.role) ? b.role : fail(400, 'Pilih jenis akun: mahasiswa, konselor, atau koordinator layanan BK.');
  const nama = str(b.nama, 120); const nim = str(b.nim_nip, 30); const pw = String(b.password || '');
  if (nama.length < 3) fail(400, 'Isi nama lengkap.');
  if (!/^[A-Za-z0-9.\-]{4,30}$/.test(nim)) fail(400, role === 'mahasiswa' ? 'NIM tidak valid.' : 'NIP/NIDN/nomor pegawai tidak valid.');
  const pwErr = strongPassword(pw); if (pwErr) fail(400, pwErr);
  if (!b.persetujuan) fail(400, 'Centang persetujuan kebijakan privasi untuk melanjutkan.');
  const domains = getConfig('domain_email', { mahasiswa: [], konselor: [] })[role === 'mahasiswa' ? 'mahasiswa' : 'konselor'] || []; // koordinator memakai aturan domain staf
  const v = await validateEmail(b.email, domains);
  if (!v.ok) fail(400, v.message);
  const existing = get('SELECT * FROM users WHERE email = ? OR nim_nip = ?', v.email, nim);
  if (existing) {
    // Pendaftaran ulang untuk akun yang belum diverifikasi: perbarui data & kirim kode baru
    if (existing.status === 'menunggu_verifikasi' && existing.email === v.email && existing.nim_nip === nim && existing.role === role) {
      update('users', existing.id, { nama, password_hash: hashPassword(pw) });
      await sendToken({ ...existing, nama }, 'verifikasi');
      return res.status(201).json({ email: v.email, mail_mode: mailMode() });
    }
    if (existing.diblokir) fail(403, 'Email atau NIM/NIP ini diblokir admin PAN-JALU dan tidak dapat didaftarkan.', 'BLOCKED');
    fail(409, existing.email === v.email ? 'Email sudah terdaftar. Silakan masuk atau gunakan "Lupa kata sandi".' : `${role === 'mahasiswa' ? 'NIM' : 'NIP'} sudah terdaftar.`);
  }
  const pf = parseProfile(role, b);
  const user = tx(() => {
    const prodiId = prodiFor(pf);
    const id = insert('users', {
      role, nim_nip: nim, nama, email: v.email, password_hash: hashPassword(pw), status: 'menunggu_verifikasi', aktif: 0, university_id: pf.uni.id,
      prodi_id: prodiId, angkatan: pf.angkatan, kelas: str(b.kelas, 5) || null, gender: ['L', 'P'].includes(b.gender) ? b.gender : null, telepon: enc(str(b.telepon, 40)),
    });
    if (role === 'koordinator') insert('coordinators', { user_id: id, jabatan: str(b.jabatan, 120) || 'Koordinator Layanan BK', unit: str(b.unit, 160) });
    if (role === 'konselor') insert('counselors', counselorRow(id, b));
    if (pf.ajukanPanjalu) insert('panjalu_counselors', { user_id: id, alasan: pf.alasanPj, independen: pf.independen ? 1 : 0, status: 'menunggu', diajukan_pada: nowIso() });
    insert('consents', { user_id: id, jenis_consent: 'layanan_umum', disetujui_pada: nowIso(), versi_kebijakan: getConfig('versi_kebijakan', 'v1'), alamat_ip: req.ip });
    if (role === 'mahasiswa') campus.setStudentCounselors(id, pf.uni.id, b.konselor_ids);
    return get('SELECT * FROM users WHERE id = ?', id);
  });
  audit({ actor: user, aksi: 'daftar_akun', entitas: 'users', entitas_id: user.id, alasan: role, ip: req.ip });
  await sendToken(user, 'verifikasi');
  res.status(201).json({ email: user.email, mail_mode: mailMode() });
});

// Siapa yang meninjau akun baru setelah email terverifikasi:
// - Koordinator Layanan BK: selalu disetujui admin.
// - Konselor di kampus yang belum terdaftar (belum ada konselor/koordinator aktif): pendaftar pertama langsung aktif.
// - Konselor di kampus yang sudah punya Koordinator Layanan BK: disetujui koordinator kampus.
// - Konselor di kampus yang sudah punya konselor tetapi belum punya koordinator: disetujui admin.
// - Konselor independen (tanpa kampus): ditinjau admin bersama pengajuan Konselor PAN-JALU.
function reviewFor(user) {
  if (user.role === 'koordinator') return { peran: 'koordinator layanan BK', peninjau: 'admin', pemeriksa: [['admin', '#/a/koordinator', false]] };
  if (user.role !== 'konselor') return null;
  if (user.university_id === campus.PANJALU_UNI) return { peran: 'Konselor PAN-JALU', peninjau: 'admin PAN-JALU', pemeriksa: [['admin', '#/a/panjalu', false]] };
  const st = campus.campusStatus(user.university_id, user.id);
  if (!st.terdaftar) return null;
  if (st.koordinator_aktif) return { peran: 'konselor', peninjau: 'koordinator layanan BK kampus Anda', pemeriksa: [['koordinator', '#/k/konselor', true]] };
  return { peran: 'konselor', peninjau: 'admin PAN-JALU', pemeriksa: [['admin', '#/a/konselor', false]] };
}
function completeVerification(user) {
  const rv = reviewFor(user);
  const status = rv ? 'menunggu_persetujuan' : 'aktif';
  update('users', user.id, { status, aktif: status === 'aktif' ? 1 : 0, email_verified_at: user.email_verified_at || nowIso(), ...(status === 'aktif' && user.role === 'konselor' ? { disetujui_pada: nowIso() } : {}) });
  if (rv) {
    mails.konselorMenunggu(user.email, user.nama, rv.peran, rv.peninjau).catch((e) => console.error('[email]', e.message));
    for (const [role, tautan, perKampus] of rv.pemeriksa) {
      const list = role === 'koordinator' && perKampus ? coordinatorUsers(user.university_id) : all(`SELECT id, email FROM users WHERE role = ? AND status = 'aktif' ${perKampus ? 'AND university_id IS ?' : ''}`, ...(perKampus ? [role, user.university_id] : [role]));
      for (const a of list) {
        notify(a.id, { tipe: 'pendaftar', judul: `Pendaftar ${rv.peran} baru`, isi: `${user.nama} menunggu persetujuan.`, tautan });
        mails.pendaftarBaru(a.email, user.nama, rv.peran, tautan).catch((e) => console.error('[email]', e.message));
      }
    }
  }
  // Konselor kampus yang juga mengajukan diri sebagai Konselor PAN-JALU: admin diberi tahu
  if (user.role === 'konselor' && user.university_id !== campus.PANJALU_UNI && get("SELECT 1 AS x FROM panjalu_counselors WHERE user_id = ? AND status = 'menunggu'", user.id)) {
    for (const a of all("SELECT id FROM users WHERE role = 'admin' AND status = 'aktif'")) notify(a.id, { tipe: 'pendaftar', judul: 'Pengajuan Konselor PAN-JALU', isi: `${user.nama} (${campus.universityName(user.university_id) || '-'}) mengajukan diri sebagai Konselor PAN-JALU.`, tautan: '#/a/panjalu' });
  }
  audit({ actor: user, aksi: 'email_terverifikasi', entitas: 'users', entitas_id: user.id });
  return status;
}

// Tombol "Verifikasi email" di email: akun diverifikasi lalu pengguna kembali ke Home.
// Akun yang langsung aktif sekaligus masuk (sesi dibuat), akun yang menunggu persetujuan diberi keterangan.
r.get('/auth/verify-link/:token', (req, res) => {
  const t = get("SELECT * FROM email_tokens WHERE tautan_hash = ? AND tujuan = 'verifikasi'", sha256(str(req.params.token, 200)));
  const user = t && get('SELECT * FROM users WHERE id = ?', t.user_id);
  if (user && t.used_at && user.status !== 'menunggu_verifikasi') return res.redirect(`/?verifikasi=${user.status === 'aktif' ? 'sudah' : 'menunggu'}#/`);
  if (!t || t.used_at || t.expires_at < nowIso() || !user || user.status !== 'menunggu_verifikasi') return res.redirect('/?verifikasi=gagal#/');
  update('email_tokens', t.id, { used_at: nowIso() });
  const status = completeVerification(user);
  if (status === 'aktif') {
    const u = get('SELECT * FROM users WHERE id = ?', user.id);
    const refresh = randomToken();
    insert('sessions', { user_id: u.id, token_hash: sha256(refresh), expires_at: new Date(Date.now() + REFRESH_DAYS * 86400000).toISOString(), user_agent: str(req.headers['user-agent'], 300), ip: req.ip });
    setRefreshCookie(req, res, refresh);
    update('users', u.id, { last_login_at: nowIso() });
  }
  res.redirect(`/?verifikasi=${status === 'aktif' ? 'aktif' : `menunggu-${user.role}`}#/`);
});

const resendLimiter = rateLimit({ windowMs: 60000, max: 1, key: (req) => 'r:' + String(req.body?.email || '').toLowerCase(), message: 'Tunggu 1 menit sebelum meminta email verifikasi baru.' });
r.post('/auth/resend', resendLimiter, async (req, res) => {
  const user = get("SELECT * FROM users WHERE email = ? AND status = 'menunggu_verifikasi'", str(req.body?.email, 120).toLowerCase());
  if (user) await sendToken(user, 'verifikasi');
  res.json({ ok: true, mail_mode: mailMode() });
});

r.post('/auth/forgot', ipLimit(600000, 500), rateLimit({ windowMs: 600000, max: 5, key: idKey('forgot', 'email'), message: 'Terlalu banyak permintaan untuk email ini. Coba lagi 10 menit lagi.' }), async (req, res) => {
  const user = get("SELECT * FROM users WHERE email = ? AND email_verified_at IS NOT NULL AND status IN ('aktif','menunggu_persetujuan')", str(req.body?.email, 120).toLowerCase());
  if (user) await sendToken(user, 'reset');
  res.json({ ok: true, mail_mode: mailMode() }); // selalu sama agar tidak membocorkan email terdaftar
});

r.post('/auth/reset', ipLimit(600000, 500), rateLimit({ windowMs: 600000, max: 10, key: idKey('reset', 'token') }), (req, res) => {
  const t = get("SELECT * FROM email_tokens WHERE tautan_hash = ? AND tujuan = 'reset'", sha256(str(req.body?.token, 200)));
  if (!t || t.used_at || t.expires_at < nowIso()) fail(400, 'Tautan sudah tidak berlaku. Minta tautan baru dari halaman "Lupa kata sandi".');
  const pw = String(req.body?.password || ''); const err = strongPassword(pw); if (err) fail(400, err);
  const u = get('SELECT * FROM users WHERE id = ?', t.user_id);
  update('users', u.id, { password_hash: hashPassword(pw), token_version: u.token_version + 1 });
  update('email_tokens', t.id, { used_at: nowIso() });
  run('UPDATE sessions SET revoked = 1 WHERE user_id = ?', u.id);
  audit({ actor: u, aksi: 'reset_kata_sandi_email', entitas: 'users', entitas_id: u.id, ip: req.ip });
  res.json({ ok: true });
});

// ---------- Masuk / daftar dengan Google ----------
// Akun Google sudah terverifikasi oleh Google, jadi tidak perlu verifikasi email. Akun baru (mahasiswa/konselor)
// dibuat dengan profil belum lengkap; kampus, NIM/NIP, dan data lain diisi di halaman Lengkapi profil setelah masuk.
const googleLimiter = ipLimit(600000, 2000);
r.post('/auth/google', googleLimiter, async (req, res) => {
  if (!google.clientId()) fail(503, 'Masuk dengan Google belum diaktifkan di server ini.');
  const g = await google.verifyIdToken(str(req.body?.credential, 5000)).catch((e) => fail(401, e.message || 'Token Google tidak valid.'));
  if (!g.email_verified) fail(401, 'Email akun Google belum terverifikasi oleh Google.');
  const email = String(g.email).toLowerCase();
  let user = get('SELECT * FROM users WHERE google_sub = ? AND dihapus_pada IS NULL', g.sub) || get('SELECT * FROM users WHERE email = ?', email);
  if (user) {
    if (!user.google_sub) { update('users', user.id, { google_sub: g.sub }); user = get('SELECT * FROM users WHERE id = ?', user.id); }
    // Akun lama yang belum memverifikasi email: email terbukti lewat Google
    if (user.status === 'menunggu_verifikasi') { run("UPDATE email_tokens SET used_at = ? WHERE user_id = ? AND tujuan = 'verifikasi' AND used_at IS NULL", nowIso(), user.id); completeVerification(user); user = get('SELECT * FROM users WHERE id = ?', user.id); }
  } else {
    const role = ['mahasiswa', 'konselor'].includes(req.body?.role) ? req.body.role : null;
    if (!role) return res.status(409).json({ error: 'Pilih jenis akun yang akan dibuat.', code: 'NEED_ROLE', email, nama: g.name || '' });
    const domains = getConfig('domain_email', { mahasiswa: [], konselor: [] })[role === 'mahasiswa' ? 'mahasiswa' : 'konselor'] || [];
    const dom = email.split('@')[1];
    if (domains.length && !domains.some((d) => dom === d || dom.endsWith('.' + d))) fail(400, `Gunakan akun Google dengan email domain: ${domains.join(', ')}.`);
    let nim; do { nim = 'G' + crypto.randomBytes(5).toString('hex').toUpperCase(); } while (get('SELECT 1 AS x FROM users WHERE nim_nip = ?', nim));
    const id = tx(() => {
      const uid = insert('users', { role, nim_nip: nim, nama: str(g.name, 120) || email.split('@')[0], email, password_hash: hashPassword(randomToken()), status: 'aktif', aktif: 1,
        email_verified_at: nowIso(), google_sub: g.sub, profil_lengkap: 0, sandi_diatur: 0 });
      if (role === 'konselor') insert('counselors', counselorRow(uid, {}));
      return uid;
    });
    user = get('SELECT * FROM users WHERE id = ?', id);
    audit({ actor: user, aksi: 'daftar_akun_google', entitas: 'users', entitas_id: user.id, alasan: role, ip: req.ip });
  }
  const tolak = loginBlock(user); if (tolak) return res.status(403).json(tolak);
  update('users', user.id, { last_login_at: nowIso() });
  audit({ actor: user, aksi: 'login_google', entitas: 'users', entitas_id: user.id, ip: req.ip });
  res.json(issue(req, res, user));
});

// ---------- Aktivasi akun mahasiswa yang didaftarkan kolektif oleh konselor ----------
const inviteOf = (token) => {
  const t = get("SELECT * FROM email_tokens WHERE tautan_hash = ? AND tujuan = 'reset'", sha256(str(token, 200)));
  const u = t ? get("SELECT u.*, i.counselor_id FROM users u JOIN student_invites i ON i.user_id = u.id WHERE u.id = ?", t.user_id) : null;
  if (!t || !u || t.used_at || t.expires_at < nowIso() || u.status !== 'menunggu_verifikasi') fail(400, 'Tautan aktivasi sudah tidak berlaku. Minta konselor Anda mengirim ulang undangan, atau daftar sendiri dengan NIM & email yang sama.');
  return { t, u };
};
r.get('/auth/activate/:token', ipLimit(600000, 1000), (req, res) => {
  const { u } = inviteOf(req.params.token);
  res.json({ nama: u.nama, nim: u.nim_nip, email: u.email, kampus: campus.universityName(u.university_id), konselor: get('SELECT nama FROM users WHERE id = ?', u.counselor_id)?.nama || '-', versi_kebijakan: getConfig('versi_kebijakan', 'v1') });
});
r.post('/auth/activate', ipLimit(600000, 1000), rateLimit({ windowMs: 600000, max: 10, key: idKey('act', 'token') }), (req, res) => {
  const { t, u } = inviteOf(req.body?.token);
  const pw = String(req.body?.password || ''); const err = strongPassword(pw); if (err) fail(400, err);
  if (!req.body?.persetujuan) fail(400, 'Centang persetujuan kebijakan privasi untuk melanjutkan.');
  tx(() => {
    update('users', u.id, { password_hash: hashPassword(pw), status: 'aktif', aktif: 1, email_verified_at: nowIso(), token_version: u.token_version + 1 });
    update('email_tokens', t.id, { used_at: nowIso() });
    insert('consents', { user_id: u.id, jenis_consent: 'layanan_umum', disetujui_pada: nowIso(), versi_kebijakan: getConfig('versi_kebijakan', 'v1'), alamat_ip: req.ip });
    insert('consents', { user_id: u.id, jenis_consent: 'akses_konselor_pendamping', disetujui_pada: nowIso(), versi_kebijakan: getConfig('versi_kebijakan', 'v1'), alamat_ip: req.ip });
  });
  require('./import').activateInvite(u, u);
  audit({ actor: u, aksi: 'aktivasi_akun_undangan', entitas: 'users', entitas_id: u.id, ip: req.ip });
  res.json({ ok: true, nim: u.nim_nip });
});

// ---------- Data publik ----------
r.get('/public/config', (_req, res) => {
  res.json({
    versi_kebijakan: getConfig('versi_kebijakan', 'v1'), demo: process.env.MC_DEMO !== '0' && !!get("SELECT 1 AS x FROM users WHERE nim_nip = 'admin'"),
    prodi: [], // daftar prodi per kampus: GET /public/universities/:id (sebelum masuk) atau GET /campus (setelah masuk)
    domain_email: getConfig('domain_email', { mahasiswa: [], konselor: [] }), mail_mode: mailMode(), google_client_id: google.clientId() || null,
    brand: (({ logo_url, nama_singkat, kepanjangan, institusi }) => ({ logo_url, nama_singkat, kepanjangan, institusi }))({ ...DEFAULT_HOME, ...getConfig('home', {}) }),
  });
});

r.get('/public/universities', ipLimit(60000, 3000), (req, res) => res.json(campus.searchUniversities(str(req.query.q, 80))));
r.get('/public/universities/:id', (req, res) => {
  const u = get('SELECT * FROM universities WHERE id = ?', str(req.params.id, 12));
  if (!u) fail(404, 'Perguruan tinggi tidak ditemukan.');
  res.json({ ...campus.universityView(u), prodi: campus.campusProdi(u.id), fakultas: campus.campusFaculties(u.id),
    konselor: campus.campusCounselors(u.id, str(req.query.prodi, 40) || null), ...campus.campusStatus(u.id) });
});

r.get('/public/home', (_req, res) => {
  const home = { ...DEFAULT_HOME, ...getConfig('home', {}) };
  // Jawaban FAQ lama yang masih merujuk nomor darurat 119 diganti dengan arahan ke layanan konseling PAN-JALU
  home.faq = (home.faq || []).map((f) => (/\b119\b|Healing119/i.test(`${f.tanya} ${f.jawab}`) ? { ...f, jawab: DARURAT_FAQ } : f));
  const stats = home.tampilkan_statistik ? {
    mahasiswa: get("SELECT COUNT(*) AS n FROM users WHERE role = 'mahasiswa' AND status = 'aktif'").n,
    konselor: get("SELECT COUNT(*) AS n FROM users WHERE role = 'konselor' AND status = 'aktif'").n,
    konten: get("SELECT COUNT(*) AS n FROM content_items WHERE status = 'published'").n,
    sesi: get("SELECT COUNT(*) AS n FROM appointments WHERE status = 'selesai'").n,
  } : null;
  const lite = (m) => (m ? { ...m, kode: undefined } : m); // kode embed hanya disajikan lewat /embed/<id>
  res.json({ ...home, blok: (home.blok || []).filter((b) => b.tampil !== false).map((b) => ({ ...b, media: lite(b.media) })), hero_media: lite(home.hero_media), stats });
});

r.use(authenticate);

r.get('/users/me', (req, res) => res.json(publicUser(req.user)));

// Data kampus pengguna: prodi, fakultas, dan konselor pilihan (mahasiswa)
r.get('/campus', (req, res) => {
  const uni = req.user.university_id;
  if (!uni) return res.json({ universitas: null, prodi: [], fakultas: [] });
  res.json({ universitas: campus.universityView(get('SELECT * FROM universities WHERE id = ?', uni)), prodi: campus.campusProdi(uni), fakultas: campus.campusFaculties(uni),
    ...(req.user.role === 'mahasiswa' ? { konselor: campus.campusCounselors(uni, req.user.prodi_id), konselor_saya: campus.myCounselorIds(req.user.id) } : {}) });
});
r.put('/users/me/counselors', (req, res) => {
  if (req.user.role !== 'mahasiswa') fail(403, 'Hanya untuk mahasiswa.');
  const ids = campus.setStudentCounselors(req.user.id, req.user.university_id, req.body?.ids);
  audit({ actor: req.user, aksi: 'ubah_konselor_pilihan', entitas: 'student_counselors', student_id: req.user.id, alasan: `${ids.length} konselor`, ip: req.ip });
  res.json({ konselor_saya: ids });
});

// Memperbarui profil sendiri sesuai data terbaru. Semua peran: nama, NIM/NIP, telepon, alamat.
// Mahasiswa: kampus, prodi, angkatan, kelas, jenis kelamin. Konselor: profesi & spesialisasi. Koordinator: jabatan & unit.
// Kampus konselor/koordinator yang sudah aktif hanya dapat dipindahkan admin (melindungi data mahasiswa kampus);
// selama masih menunggu persetujuan atau ditolak, kampus boleh diperbaiki sendiri lalu ditinjau ulang.
r.patch('/users/me', (req, res) => {
  const u = req.user; const b = req.body || {}; const f = {};
  if ('telepon' in b) f.telepon = enc(str(b.telepon, 40));
  if ('alamat' in b) f.alamat = enc(str(b.alamat, 300));
  if ('identitas_disamarkan' in b && u.role === 'mahasiswa') f.identitas_disamarkan = b.identitas_disamarkan ? 1 : 0;
  if ('nama' in b) { const n = str(b.nama, 120); if (n.length < 3) fail(400, 'Isi nama lengkap.'); f.nama = n; }
  if ('nim_nip' in b && str(b.nim_nip, 30) !== u.nim_nip) {
    const nim = str(b.nim_nip, 30);
    if (!/^[A-Za-z0-9.\-]{4,30}$/.test(nim)) fail(400, u.role === 'mahasiswa' ? 'NIM tidak valid.' : 'NIP/NIDN/nomor pegawai tidak valid.');
    if (get('SELECT 1 AS x FROM users WHERE nim_nip = ? AND id != ?', nim, u.id)) fail(409, `${u.role === 'mahasiswa' ? 'NIM' : 'NIP'} sudah dipakai akun lain.`);
    f.nim_nip = nim;
  }
  let pindah = false;
  tx(() => {
    if (u.role === 'mahasiswa' && (b.university_id || b.kampus_baru || 'prodi_id' in b || b.prodi_baru || 'angkatan' in b)) {
      const gantiKampus = !!(b.kampus_baru || (b.university_id && b.university_id !== u.university_id));
      const prodiTetap = !gantiKampus && !b.prodi_baru && (!('prodi_id' in b) || b.prodi_id === u.prodi_id);
      if (prodiTetap) { // hanya angkatan yang mungkin berubah; prodi lama (termasuk prodi usulan) dipertahankan
        const ang = Number(b.angkatan ?? u.angkatan); const y = new Date().getFullYear();
        if ('angkatan' in b && !(ang >= y - 10 && ang <= y)) fail(400, 'Angkatan tidak valid.');
        f.angkatan = ang || null;
      } else {
      const pf = parseProfile('mahasiswa', { university_id: b.kampus_baru ? '' : (b.university_id || u.university_id), kampus_baru: b.kampus_baru, prodi_id: 'prodi_id' in b ? b.prodi_id : (gantiKampus || b.prodi_baru ? '' : u.prodi_id), prodi_baru: b.prodi_baru, angkatan: b.angkatan ?? u.angkatan });
      pindah = pf.uni.id !== u.university_id;
      Object.assign(f, { university_id: pf.uni.id, prodi_id: prodiFor(pf), angkatan: pf.angkatan });
      }
    }
    if (u.role === 'mahasiswa') { if ('kelas' in b) f.kelas = str(b.kelas, 5) || null; if ('gender' in b) f.gender = ['L', 'P'].includes(b.gender) ? b.gender : null; }
    if (u.role === 'konselor' && ('profesi' in b || 'spesialisasi' in b)) {
      const c = get('SELECT id FROM counselors WHERE user_id = ?', u.id);
      const cf = { ...('profesi' in b ? { gelar: str(b.profesi, 120) } : {}), ...('spesialisasi' in b ? { spesialisasi: str(b.spesialisasi, 120) } : {}) };
      if (c) update('counselors', c.id, cf); else insert('counselors', counselorRow(u.id, b));
    }
    if (u.role === 'koordinator' && ('jabatan' in b || 'unit' in b)) {
      const k = get('SELECT id FROM coordinators WHERE user_id = ?', u.id);
      const kf = { ...('jabatan' in b ? { jabatan: str(b.jabatan, 120) } : {}), ...('unit' in b ? { unit: str(b.unit, 160) } : {}) };
      if (k) update('coordinators', k.id, kf); else insert('coordinators', { user_id: u.id, jabatan: kf.jabatan || 'Koordinator Layanan BK', unit: kf.unit || null });
    }
    if (['konselor', 'koordinator'].includes(u.role) && b.university_id && b.university_id !== u.university_id) {
      if (u.status === 'aktif') fail(403, 'Perpindahan kampus akun yang sudah aktif dilakukan oleh admin PAN-JALU. Hubungi admin.');
      const uni = get('SELECT id FROM universities WHERE id = ?', str(b.university_id, 12));
      if (!uni || uni.id === campus.PANJALU_UNI) fail(400, 'Pilih perguruan tinggi dari daftar.');
      f.university_id = uni.id; pindah = true;
    }
    update('users', u.id, f);
    // Mahasiswa pindah kampus: pilihan konselor kampus lama berakhir (Konselor PAN-JALU tetap), diajak memilih ulang
    if (pindah && u.role === 'mahasiswa') { run("DELETE FROM student_counselors WHERE student_id = ? AND jenis = 'kampus'", u.id); run('UPDATE users SET pilih_konselor_pada = NULL WHERE id = ?', u.id); }
  });
  audit({ actor: u, aksi: 'ubah_profil_sendiri', entitas: 'users', entitas_id: u.id, alasan: Object.keys(f).join(', '), ip: req.ip });
  // Pendaftar yang masih ditinjau dan memindahkan kampusnya: ditinjau ulang oleh peninjau kampus yang baru
  if (pindah && u.status === 'menunggu_persetujuan') completeVerification(get('SELECT * FROM users WHERE id = ?', u.id));
  res.json(publicUser(get('SELECT * FROM users WHERE id = ?', u.id)));
});

// Pendaftar yang ditolak dapat memperbaiki datanya lalu mengajukan ulang (tanpa membuat akun baru)
r.post('/users/me/reapply', (req, res) => {
  const u = req.user;
  if (u.status !== 'ditolak') fail(400, 'Akun Anda tidak dalam status ditolak.');
  update('users', u.id, { alasan_penolakan: null });
  const status = completeVerification(get('SELECT * FROM users WHERE id = ?', u.id));
  audit({ actor: u, aksi: 'ajukan_ulang_akun', entitas: 'users', entitas_id: u.id, alasan: status, ip: req.ip });
  res.json({ status, user: publicUser(get('SELECT * FROM users WHERE id = ?', u.id)) });
});

// Melengkapi profil akun yang dibuat lewat Google (kampus, NIM/NIP, prodi, dst.)
r.post('/users/me/complete', async (req, res) => {
  const u = req.user; const b = req.body || {};
  if (u.profil_lengkap !== 0) fail(400, 'Profil Anda sudah lengkap.');
  if (!['mahasiswa', 'konselor'].includes(u.role)) fail(400, 'Jenis akun tidak didukung.');
  const nama = str(b.nama, 120) || u.nama; const nim = str(b.nim_nip, 30);
  if (nama.length < 3) fail(400, 'Isi nama lengkap.');
  if (!/^[A-Za-z0-9.\-]{4,30}$/.test(nim)) fail(400, u.role === 'mahasiswa' ? 'NIM tidak valid.' : 'NIP/NIDN/nomor pegawai tidak valid.');
  if (get('SELECT 1 AS x FROM users WHERE nim_nip = ? AND id != ?', nim, u.id)) fail(409, `${u.role === 'mahasiswa' ? 'NIM' : 'NIP'} sudah terdaftar pada akun lain.`);
  if (!b.persetujuan) fail(400, 'Centang persetujuan kebijakan privasi untuk melanjutkan.');
  if (u.role === 'konselor' && str(b.spesialisasi, 120).length < 3) fail(400, 'Isi spesialisasi Anda.');
  const pw = String(b.password || ''); if (pw) { const e = strongPassword(pw); if (e) fail(400, e); }
  const pf = parseProfile(u.role, b);
  tx(() => {
    const prodiId = prodiFor(pf);
    update('users', u.id, { nama, nim_nip: nim, university_id: pf.uni.id, prodi_id: prodiId, angkatan: pf.angkatan, kelas: str(b.kelas, 5) || null,
      gender: ['L', 'P'].includes(b.gender) ? b.gender : null, telepon: enc(str(b.telepon, 40)), profil_lengkap: 1, ...(pw ? { password_hash: hashPassword(pw), sandi_diatur: 1 } : {}) });
    if (u.role === 'konselor') {
      const c = get('SELECT id FROM counselors WHERE user_id = ?', u.id);
      if (c) update('counselors', c.id, { spesialisasi: str(b.spesialisasi, 120), gelar: str(b.profesi, 120) }); else insert('counselors', counselorRow(u.id, b));
      if (pf.ajukanPanjalu && !get('SELECT 1 AS x FROM panjalu_counselors WHERE user_id = ?', u.id)) insert('panjalu_counselors', { user_id: u.id, alasan: pf.alasanPj, independen: pf.independen ? 1 : 0, status: 'menunggu', diajukan_pada: nowIso() });
    }
    insert('consents', { user_id: u.id, jenis_consent: 'layanan_umum', disetujui_pada: nowIso(), versi_kebijakan: getConfig('versi_kebijakan', 'v1'), alamat_ip: req.ip });
    if (u.role === 'mahasiswa') campus.setStudentCounselors(u.id, pf.uni.id, b.konselor_ids);
  });
  // Konselor: aturan peninjauan kampus berlaku setelah kampus diketahui (pendaftar pertama di kampusnya langsung aktif)
  let status = 'aktif';
  if (u.role === 'konselor') status = completeVerification(get('SELECT * FROM users WHERE id = ?', u.id));
  audit({ actor: u, aksi: 'lengkapi_profil', entitas: 'users', entitas_id: u.id, alasan: status, ip: req.ip });
  // Konselor yang menunggu persetujuan tetap masuk (akses terbatas pada profil) sampai disetujui
  res.json({ status, pesan: status !== 'aktif' ? STATUS_MSG[status][0] : null, user: publicUser(get('SELECT * FROM users WHERE id = ?', u.id)) });
});

r.post('/users/me/password', (req, res) => {
  const { lama, baru } = req.body || {};
  // Akun Google yang belum pernah membuat kata sandi tidak perlu memasukkan kata sandi lama
  if (req.user.sandi_diatur !== 0 && !verifyPassword(String(lama || ''), req.user.password_hash)) fail(400, 'Kata sandi lama tidak sesuai.');
  const err = strongPassword(String(baru || '')); if (err) fail(400, err);
  update('users', req.user.id, { password_hash: hashPassword(String(baru)), token_version: req.user.token_version + 1, sandi_diatur: 1 });
  run('UPDATE sessions SET revoked = 1 WHERE user_id = ?', req.user.id);
  audit({ actor: req.user, aksi: 'ganti_kata_sandi', entitas: 'users', entitas_id: req.user.id, ip: req.ip });
  res.json({ ok: true });
});

r.get('/consents/me', (req, res) => res.json(all('SELECT id, jenis_consent, disetujui_pada, versi_kebijakan, appointment_id FROM consents WHERE user_id = ? ORDER BY disetujui_pada DESC', req.user.id)));

r.post('/consents', (req, res) => {
  const jenis = str(req.body?.jenis_consent, 60);
  if (!['layanan_umum', 'asesmen', 'konseling', 'penelitian'].includes(jenis)) fail(400, 'Jenis persetujuan tidak dikenal.');
  const id = insert('consents', { user_id: req.user.id, jenis_consent: jenis, disetujui_pada: nowIso(), versi_kebijakan: getConfig('versi_kebijakan', 'v1'), alamat_ip: req.ip });
  audit({ actor: req.user, aksi: 'consent_dicatat', entitas: 'consents', entitas_id: id, student_id: req.user.id, ip: req.ip });
  res.status(201).json({ id });
});

module.exports = { router: r, publicUser };
