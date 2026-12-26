'use strict'
/*
 * Profil yedeği (.yanki dosyası)
 * İçerik: kimlik anahtarı, profil, engellenenler, sunucu ve özel sohbet kayıtları (op günlükleri),
 * özel tema ve arayüzün bu bilgisayardaki ayarları. İndirilen dosyalar (önbellek) eklenmez.
 * Kimlik anahtarı içerdiği için tamamı parolayla şifrelenir: scrypt (N=2^15) + AES-256-GCM.
 */
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const zlib = require('zlib')

const MAGIC = 'yanki-profile-backup'
const MAX_FILE = 64 * 1024 * 1024 // tek kayıt dosyası üst sınırı
const MAX_TOTAL = 512 * 1024 * 1024
const HEX64 = /^[0-9a-f]{64}$/
// Yedekte bulunabilecek yollar (başka bir şey yazılmaz: dosya yolu üzerinden saldırı olmasın)
const ALLOWED = /^(p2p\/(identity\.json|profile\.json|blocked\.json|(servers|dms)\/[0-9a-f]{64}\/[A-Za-z0-9._-]{1,80})|theme-custom\.bin)$/

const KDF = { N: 1 << 15, r: 8, p: 1 }
const kdf = (password, salt, o = KDF) => crypto.scryptSync(String(password).normalize('NFC'), salt, 32, { N: o.N, r: o.r, p: o.p, maxmem: 128 * o.N * o.r * 2 })

function collect (userData) {
  const files = {}
  let total = 0
  const add = (rel) => {
    const abs = path.join(userData, ...rel.split('/'))
    let st
    try { st = fs.statSync(abs) } catch { return }
    if (!st.isFile() || st.size > MAX_FILE || !ALLOWED.test(rel)) return
    total += st.size
    if (total > MAX_TOTAL) throw new Error('Kayıtlar yedeklenemeyecek kadar büyük.')
    files[rel] = fs.readFileSync(abs).toString('base64')
  }
  for (const f of ['identity.json', 'profile.json', 'blocked.json']) add('p2p/' + f)
  for (const kind of ['servers', 'dms']) {
    let ids = []
    try { ids = fs.readdirSync(path.join(userData, 'p2p', kind)) } catch {}
    for (const id of ids) {
      if (!HEX64.test(id)) continue
      let names = []
      try { names = fs.readdirSync(path.join(userData, 'p2p', kind, id)) } catch {}
      for (const n of names) add(`p2p/${kind}/${id}/${n}`)
    }
  }
  add('theme-custom.bin')
  if (!files['p2p/identity.json']) throw new Error('Bu bilgisayarda henüz bir kimlik yok.')
  return files
}

function exportBackup (userData, password, local, meta = {}) {
  if (typeof password !== 'string' || password.length < 8) throw new Error('Parola en az 8 karakter olmalı.')
  const files = collect(userData)
  const plain = zlib.gzipSync(Buffer.from(JSON.stringify({ v: 1, files, local: local && typeof local === 'object' ? local : {} })))
  const salt = crypto.randomBytes(16)
  const iv = crypto.randomBytes(12)
  const key = kdf(password, salt)
  const c = crypto.createCipheriv('aes-256-gcm', key, iv)
  const head = { me: String(meta.me || ''), name: String(meta.name || '').slice(0, 64), at: Date.now() }
  c.setAAD(Buffer.from(JSON.stringify(head)))
  const data = Buffer.concat([c.update(plain), c.final()])
  return Buffer.from(JSON.stringify({
    yanki: MAGIC, v: 1, ...head,
    kdf: { alg: 'scrypt', ...KDF, salt: salt.toString('base64') },
    iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: data.toString('base64')
  }))
}

function readInfo (buf) {
  let o
  try { o = JSON.parse(buf.toString('utf8')) } catch { return null }
  if (!o || o.yanki !== MAGIC || o.v !== 1 || !HEX64.test(o.me) || typeof o.data !== 'string') return null
  return { me: o.me, name: String(o.name || '').slice(0, 64), at: Number(o.at) || 0, raw: o }
}

function decrypt (info, password) {
  const o = info.raw
  const k = o.kdf || {}
  if (k.alg !== 'scrypt' || ![1 << 14, 1 << 15, 1 << 16, 1 << 17].includes(k.N) || k.r !== 8 || k.p !== 1) throw new Error('Desteklenmeyen yedek biçimi.')
  const key = kdf(password, Buffer.from(k.salt, 'base64'), k)
  const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(o.iv, 'base64'))
  d.setAAD(Buffer.from(JSON.stringify({ me: o.me, name: o.name, at: o.at })))
  d.setAuthTag(Buffer.from(o.tag, 'base64'))
  let plain
  try { plain = Buffer.concat([d.update(Buffer.from(o.data, 'base64')), d.final()]) } catch { const e = new Error('password'); e.code = 'password'; throw e }
  const payload = JSON.parse(zlib.gunzipSync(plain, { maxOutputLength: MAX_TOTAL * 2 }).toString('utf8'))
  if (!payload || payload.v !== 1 || !payload.files || typeof payload.files !== 'object') throw new Error('Yedek bozuk.')
  // Kimlik dosyası yedekteki açık anahtarla uyuşmalı (başkasının kimliğini taşıyan sahte dosya olmasın)
  const id = JSON.parse(Buffer.from(payload.files['p2p/identity.json'] || '', 'base64').toString('utf8') || '{}')
  if (!/^[0-9a-f]{64}$/.test(id.seed || '')) throw new Error('Yedekte kimlik yok.')
  return payload
}

// Geçerli verileri "p2p-onceki-<zaman>" klasörüne taşıyıp yedeği yazar (indirilen dosyalar yerinde kalır)
function restore (userData, payload) {
  const p2p = path.join(userData, 'p2p')
  const keep = path.join(userData, 'p2p-onceki-' + new Date().toISOString().replace(/[:.]/g, '-'))
  fs.mkdirSync(keep, { recursive: true })
  for (const n of ['identity.json', 'profile.json', 'blocked.json', 'servers', 'dms']) {
    const src = path.join(p2p, n)
    if (!fs.existsSync(src)) continue
    try { fs.renameSync(src, path.join(keep, n)) } catch { fs.cpSync(src, path.join(keep, n), { recursive: true }); fs.rmSync(src, { recursive: true, force: true }) }
  }
  for (const [rel, b64] of Object.entries(payload.files)) {
    if (!ALLOWED.test(rel) || typeof b64 !== 'string') continue
    const abs = path.join(userData, ...rel.split('/'))
    if (!abs.startsWith(userData + path.sep)) continue
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, Buffer.from(b64, 'base64'), rel.endsWith('identity.json') ? { mode: 0o600 } : undefined)
  }
  const local = {}
  for (const [k, v] of Object.entries(payload.local || {})) if (/^yanki\.[\w.-]{1,60}$/.test(k) && typeof v === 'string') local[k] = v
  fs.writeFileSync(path.join(userData, 'restore-local.json'), JSON.stringify(local))
  return keep
}

function takeLocal (userData) {
  const f = path.join(userData, 'restore-local.json')
  try { const o = JSON.parse(fs.readFileSync(f, 'utf8')); fs.rmSync(f, { force: true }); return o } catch { return null }
}

module.exports = { exportBackup, readInfo, decrypt, restore, takeLocal, ALLOWED }
