const Anthropic = require('@anthropic-ai/sdk')
const { createClient } = require('@supabase/supabase-js')
const { downloadMediaMessage } = require('@whiskeysockets/baileys')

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY })
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY)

const conversations = new Map()

// ── Provinces (static) ──────────────────────────────────────────────────────
const PROVINCES = {
  '1': { id: 'EC',  name: 'Eastern Cape' },
  '2': { id: 'FS',  name: 'Free State' },
  '3': { id: 'GP',  name: 'Gauteng' },
  '4': { id: 'KZN', name: 'KwaZulu-Natal' },
  '5': { id: 'LP',  name: 'Limpopo' },
  '6': { id: 'MP',  name: 'Mpumalanga' },
  '7': { id: 'NC',  name: 'Northern Cape' },
  '8': { id: 'NW',  name: 'North West' },
  '9': { id: 'WC',  name: 'Western Cape' },
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function getState(jid) {
  return conversations.get(jid) || { step: 'idle', data: {} }
}

function setState(jid, state) {
  conversations.set(jid, state)
}

function extractText(msg) {
  return (
    msg.message?.conversation ||
    msg.message?.extendedTextMessage?.text ||
    msg.message?.buttonsResponseMessage?.selectedDisplayText ||
    msg.message?.listResponseMessage?.title ||
    ''
  ).trim()
}

function hasMedia(msg) {
  return !!(
    msg.message?.imageMessage ||
    msg.message?.documentMessage ||
    msg.message?.videoMessage
  )
}

function mediaType(msg) {
  if (msg.message?.imageMessage) return 'image'
  if (msg.message?.documentMessage) return 'document'
  if (msg.message?.videoMessage) return 'video'
  return null
}

function mediaExt(msg) {
  const doc = msg.message?.documentMessage
  if (doc?.fileName) {
    const parts = doc.fileName.split('.')
    return parts.length > 1 ? parts.pop().toLowerCase() : 'pdf'
  }
  if (msg.message?.imageMessage) return 'jpg'
  return 'bin'
}

// SA ID: 13 digits, Luhn check, valid date
function validateSaId(id) {
  if (!/^\d{13}$/.test(id)) return false
  const month = parseInt(id.substring(2, 4))
  const day   = parseInt(id.substring(4, 6))
  if (month < 1 || month > 12 || day < 1 || day > 31) return false
  let sum = 0
  for (let i = 0; i < 12; i++) {
    let d = parseInt(id[i])
    if (i % 2 === 1) { d *= 2; if (d > 9) d -= 9 }
    sum += d
  }
  return (10 - (sum % 10)) % 10 === parseInt(id[12])
}

// Passport / permit number: letters and numbers only, 5-20 characters (same rule as the web form)
function validatePassport(id) {
  return /^[A-Z0-9]{5,20}$/i.test(id)
}

// Normalise a cell number to +<country code><number>. Accepts SA formats and other international numbers
// (same rules as the web form).
function formatPhone(raw) {
  const s = (raw || '').trim()
  const digits = s.replace(/\D/g, '')
  const intl = s.startsWith('+') ? digits : s.startsWith('00') ? digits.slice(2) : null
  if (intl !== null) return intl.length >= 9 && intl.length <= 15 ? '+' + intl : null
  if (digits.startsWith('27') && digits.length === 11) return '+' + digits
  if (digits.startsWith('0') && digits.length === 10) return '+27' + digits.slice(1)
  return null
}

// Upload WhatsApp media buffer to Supabase storage
async function uploadDoc(sock, msg, ref, docType) {
  try {
    const buffer = await downloadMediaMessage(msg, 'buffer', {}, {
      logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, trace: () => {}, child: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, trace: () => {} }) },
      reuploadRequest: sock.updateMediaMessage
    })
    const ext = mediaExt(msg)
    const path = `applications/${ref}/${docType}-${Date.now()}.${ext}`
    const contentType = ext === 'pdf' ? 'application/pdf' : `image/${ext}`
    const { error } = await supabase.storage.from('documents').upload(path, buffer, { contentType, upsert: false })
    if (error) { console.error('Storage upload error:', error.message); return null }
    return path
  } catch (err) {
    console.error('Media download error:', err.message)
    return null
  }
}

// ── Registration choices (kept identical to the web form's option values) ───────
const numbered = (items) => items.map((t, i) => `${i + 1}️⃣ ${t}`).join('\n')

const CHOICES = {
  nationality: { ask: 'What is your *nationality*?',
    labels: ['South African', 'Zimbabwean', 'Mozambican', 'Malawian', 'Somali', 'Nigerian', 'Pakistani', 'Other'],
    values: ['za', 'zw', 'mz', 'mw', 'so', 'ng', 'pk', 'other'] },
  cipc: { ask: 'Are you registered with *CIPC*?',
    labels: ['Yes — I have a CIPC number', 'No — sole trader / not registered yet', 'Not sure'],
    values: ['yes', 'no', 'unsure'] },
  products: { ask: 'What do you *sell or plan to sell*?',
    labels: ['Packaged & dry goods (groceries, drinks)', 'Fresh / perishables (produce, meat, dairy)', 'Cooked & prepared food (magwinya, kotas, braai)', 'Mix of food types', 'Non-food only (airtime, clothing, paraffin)'],
    values: ['packaged', 'fresh', 'cooked', 'mix', 'nonfood'] },
  years: { ask: 'How long have you been trading?',
    labels: ['Starting now / less than 1 year', '1 – 3 years', 'More than 3 years'],
    values: ['new', '1to3', '3plus'] },
  staff: { ask: 'How many people work in the shop?',
    labels: ['Just me', '2 – 5 people', '6 or more'],
    values: ['solo', '2to5', '6plus'] },
  ownership: { ask: 'Who owns the property?',
    labels: ['I own it (title deed)', 'A family member owns it — I live here', "RDP — I'm the occupant", 'Old permit-to-occupy (PTO)', 'Other'],
    values: ['owner', 'family', 'rdp', 'pto', 'other'] },
  bond: { ask: 'What is the bond or lease situation?',
    labels: ['Property has a bond (home loan)', 'Bond fully paid up', 'Renting — I have a lease agreement', 'No bond, no lease — informal occupancy', 'Not sure'],
    values: ['bonded', 'paid_up', 'renting', 'no_bond', 'unsure'] },
  size: { ask: 'Approximate size of the trading space?',
    labels: ['Under 6 m²', '6 – 12 m²', '12 – 36 m²', 'More than 36 m²'],
    values: ['under6', '6to12', '12to36', 'over36'] },
  trading: { ask: 'Are you currently trading?',
    labels: ['Yes, already trading (without a certificate)', 'No, space is ready but not trading', 'No, I need to prepare / build first'],
    values: ['yes', 'ready', 'notready'] },
  land: { ask: 'Do you already have land or a site for the container?',
    labels: ['Yes — I own a stand or have family land', 'I have a possible site, not confirmed', 'No — I need help finding a suitable site'],
    values: ['own', 'possible', 'none'] },
}

function choicePrompt(key, optional) {
  const c = CHOICES[key]
  return `${c.ask}\n\n${numbered(c.labels)}${optional ? '\n\n_Reply with the number, or *skip* if you are not sure._' : ''}`
}

function parseChoice(key, text, optional) {
  const t = (text || '').trim()
  if (optional && /^skip$/i.test(t)) return { ok: true, value: null }
  const idx = /^\d+$/.test(t) ? parseInt(t, 10) - 1 : -1
  const c = CHOICES[key]
  if (idx >= 0 && idx < c.values.length) return { ok: true, value: c.values[idx] }
  return { ok: false }
}

function choiceLabel(key, value) {
  const c = CHOICES[key]
  const i = c.values.indexOf(value)
  return i >= 0 ? c.labels[i] : null
}

const TRACK_PROMPT = `Which track fits your situation?\n\n*A* — I already have a room or space to trade from\n*B* — I need a container or kiosk built\n\n_Reply A or B._`
const ID_PROMPT_SA = `What is your *SA ID number* (13 digits)?\n\n_e.g. 8001015009087_`
const ID_PROMPT_OTHER = `What is your *passport or permit number*?\n\n_Letters and numbers only, e.g. A12345678_`
const SITE_PROMPT = `What is the *address or a description of the site*?\n\n_This is needed to start the land-use (LUDM) application. e.g. Corner Hospital & Church Street, next to the clinic_`

function provinceList() {
  return Object.entries(PROVINCES).map(([k, v]) => `${k}️⃣ ${v.name}`).join('\n')
}

// Municipalities for a province: metros and local municipalities only. District
// municipalities are not selectable (a shop is never "in" a district) — they are used
// only as a hint next to each local municipality. Same rule as the web form.
async function loadMunicipalities(provinceId) {
  const { data, error } = await supabase
    .from('sk_municipalities')
    .select('id, code, name, display_name, type, district_id')
    .eq('province_id', provinceId)
    .order('name')
  if (error || !data) {
    console.error('Municipality load error:', error && error.message, '| provinceId:', provinceId)
    return null
  }
  const districtNames = {}
  data.filter(m => m.type === 'district').forEach(d => { districtNames[d.code] = d.name })
  const rows = data.filter(m => m.type !== 'district').map(m => ({
    id: m.id,
    name: m.name,
    display_name: m.display_name || m.name,
    metro: m.type === 'metropolitan',
    label: m.type === 'metropolitan'
      ? `${m.name} (Metro)`
      : (districtNames[m.district_id] ? `${m.name} (${districtNames[m.district_id]})` : m.name)
  }))
  rows.sort((a, b) => (b.metro - a.metro) || a.name.localeCompare(b.name))
  return rows
}

const muniList = (rows) => rows.map((m, i) => `${i + 1}. ${m.label}`).join('\n')

function afterMunicipality(state, m) {
  const { _muniResults, _muniAll, ...clean } = state.data
  const data = { ...clean, municipalityId: m.id, municipalityName: m.display_name }
  if (data.track === 'B') {
    return {
      reply: `✅ ${m.display_name}\n\nWhich *area or township* would you like the container in?\n\n_e.g. Diepsloot, Alexandra, Tembisa_`,
      newState: { ...state, step: 'shop_b_area', data }
    }
  }
  return {
    reply: `✅ ${m.display_name}\n\nWhat is your *suburb or township*?\n\n_Reply *skip* to leave it out._`,
    newState: { ...state, step: 'shop_suburb', data }
  }
}

function searchMunicipalities(state, text) {
  const all = state.data._muniAll || []
  const q = (text || '').trim().toLowerCase()
  if (/^list$/.test(q)) {
    return { reply: `All municipalities in ${state.data.provinceName} — reply with the number:\n\n${muniList(all)}`,
      newState: { ...state, step: 'shop_municipality_pick', data: { ...state.data, _muniResults: all } } }
  }
  if (q.length < 2) return { reply: `Please type at least 2 letters of your municipality name, or reply *list* to see them all:`, newState: state }
  const results = all.filter(m => m.name.toLowerCase().includes(q) || m.display_name.toLowerCase().includes(q)).slice(0, 10)
  if (results.length === 0) {
    return { reply: `No municipality matching "*${text.trim()}*" in ${state.data.provinceName}. Try another spelling, or reply *list* to see all ${all.length}.`, newState: state }
  }
  if (results.length === 1) return afterMunicipality(state, results[0])
  return { reply: `Found these — reply with the number:\n\n${muniList(results)}`,
    newState: { ...state, step: 'shop_municipality_pick', data: { ...state.data, _muniResults: results } } }
}

function buildSummary(d) {
  const lines = [
    `👤 ${d.firstName} ${d.lastName}`,
    `📞 ${d.phone}  _← please check this number is correct_`,
    d.email ? `✉️ ${d.email}` : null,
    `🪪 ${d.idNumber}`,
    d.bizName ? `🏪 ${d.bizName}` : null,
    `🌍 ${d.municipalityName}, ${d.provinceName}`,
    d.track === 'B'
      ? `📍 Container area: ${d.preferredArea}${d.address ? `\n🏞️ Site: ${d.address}${d.erf ? ` (Erf ${d.erf})` : ''}` : ''}`
      : `📍 ${[d.address, d.suburb].filter(Boolean).join(', ')}${d.erf ? ` (Erf ${d.erf})` : ''}`,
    `🛒 ${choiceLabel('products', d.products) || d.products}`,
    `🏗️ Track ${d.track}: ${d.track === 'B' ? 'Container Build' : 'Existing Premises'}`,
    (d.yearsTrading || d.staffCount)
      ? `📅 ${[choiceLabel('years', d.yearsTrading), choiceLabel('staff', d.staffCount)].filter(Boolean).join(' · ')}`
      : null
  ].filter(Boolean)
  return `📋 *Please check your details:*\n\n${lines.join('\n')}\n\n_By replying *Confirm* you declare that this information is correct to the best of your knowledge, you understand that the Spaza Kulture team will contact you to verify details and arrange a site visit, and you consent to your personal information being processed in accordance with POPIA._\n\nReply *Confirm* ✅ to submit or *Edit* to start over.`
}

const confirmStep = (d) => ({ step: 'shop_confirm', reply: buildSummary(d) })

// Numbered-choice steps, driven by the table so every question validates the same way.
const CHOICE_STEPS = {
  shop_nationality: { key: 'nationality', field: 'nationality', optional: false,
    next: (d) => ({ step: 'shop_idnumber', reply: d.nationality === 'za' ? ID_PROMPT_SA : ID_PROMPT_OTHER }) },
  shop_cipc: { key: 'cipc', field: 'cipc', optional: true,
    next: () => ({ step: 'shop_products', reply: choicePrompt('products', false) }) },
  shop_products: { key: 'products', field: 'products', optional: false,
    next: () => ({ step: 'shop_years', reply: choicePrompt('years', true) }) },
  shop_years: { key: 'years', field: 'yearsTrading', optional: true,
    next: () => ({ step: 'shop_staff', reply: choicePrompt('staff', true) }) },
  shop_staff: { key: 'staff', field: 'staffCount', optional: true,
    next: () => ({ step: 'shop_track', reply: TRACK_PROMPT }) },
  shop_ownership: { key: 'ownership', field: 'ownership', optional: true,
    next: () => ({ step: 'shop_bond', reply: choicePrompt('bond', true) }) },
  shop_bond: { key: 'bond', field: 'bondStatus', optional: true,
    next: () => ({ step: 'shop_size', reply: choicePrompt('size', true) }) },
  shop_size: { key: 'size', field: 'size', optional: true,
    next: () => ({ step: 'shop_trading', reply: choicePrompt('trading', true) }) },
  shop_trading: { key: 'trading', field: 'tradingNow', optional: true,
    next: (d) => confirmStep(d) },
  shop_b_land: { key: 'land', field: 'landStatus', optional: false,
    next: (d) => d.landStatus === 'none' ? confirmStep(d) : { step: 'shop_b_site', reply: SITE_PROMPT } },
}


// ── Status updates: message applicants when a team member moves their application on ──
const STAGE_MESSAGES = {
  2: (n, ref) => `✅ Hi ${n}, good news! A Spaza Kulture team member has *reviewed your application*.\n\n📋 Ref: *${ref}*\n\nNext we'll contact you to arrange a site visit. Please keep this number handy.`,
  3: (n, ref) => `📍 Hi ${n}, your application (*${ref}*) has moved to the *site visit* stage. Our team will be in touch to confirm the date.`,
  4: (n, ref) => `📄 Hi ${n}, your application (*${ref}*) is now at the *certificates* stage. We're working on your paperwork and will update you.`,
  5: (n, ref) => `🎉 Congratulations ${n}! Your application (*${ref}*) is *ready to trade*. Our team will contact you with the next steps.`
}

let notifyWarned = false
async function pollNotifications(sock) {
  const secret = process.env.BOT_NOTIFY_SECRET
  if (!secret) {
    if (!notifyWarned) { console.log('Status updates are off (BOT_NOTIFY_SECRET not set)'); notifyWarned = true }
    return
  }
  const { data, error } = await supabase.rpc('bot_pending_notifications', { p_secret: secret })
  if (error) { console.error('Notify poll error:', error.message); return }
  for (const row of data || []) {
    const make = STAGE_MESSAGES[row.stage]
    try {
      if (make) {
        const name = (row.first_name || '').trim() || 'there'
        await sock.sendMessage(row.wa_jid, { text: make(name, row.ref) })
        console.log(`Status update sent for ${row.ref} (stage ${row.stage})`)
      }
      const { error: markErr } = await supabase.rpc('bot_mark_notified', { p_secret: secret, p_ref: row.ref, p_stage: row.stage })
      if (markErr) console.error('Mark notified error:', markErr.message)
    } catch (err) {
      console.error(`Status update failed for ${row.ref}:`, err.message)   // left unmarked, retried next round
    }
  }
}

// ── Message handler ──────────────────────────────────────────────────────────

async function handleMessage(sock, msg) {
  const jid = msg.key.remoteJid
  if (!jid || !/@(s\.whatsapp\.net|lid)$/.test(jid)) return // direct chats only
  const text = extractText(msg)
  const media = hasMedia(msg)

  if (!text && !media) return

  let state = getState(jid)
  // Store sender's WhatsApp number in state
  if (!state.data.waPhone) {
    const waNum = jid.replace(/@.*/, '')
    state = { ...state, data: { ...state.data, waPhone: waNum, waJid: jid } }
  }

  const result = await processMessage(sock, state, text, msg, media)
  setState(jid, result.newState)

  const replies = Array.isArray(result.reply) ? result.reply : [result.reply]
  for (const r of replies) {
    if (r) await sock.sendMessage(jid, { text: r })
    if (replies.length > 1) await delay(600)
  }
}

// ── Main router ──────────────────────────────────────────────────────────────

async function processMessage(sock, state, text, msg, media) {
  const lower = (text || '').toLowerCase().trim()

  const cs = CHOICE_STEPS[state.step]
  if (cs) {
    const parsed = parseChoice(cs.key, text, cs.optional)
    if (!parsed.ok) {
      return { reply: `Please reply with one of the numbers${cs.optional ? ' (or *skip*)' : ''}:\n\n${choicePrompt(cs.key, cs.optional)}`, newState: state }
    }
    const data = { ...state.data, [cs.field]: parsed.value }
    const nxt = cs.next(data)
    return { reply: nxt.reply, newState: { ...state, step: nxt.step, data } }
  }

  switch (state.step) {

    // ─── IDLE ────────────────────────────────────────────────────────────────
    case 'idle': {
      const pick = lower.trim()
      const isSummit = /summit|rsvp|attend|seat|expo/i.test(lower) || /^2\b/.test(pick)
      const isShop = !isSummit && (/^1\b/.test(pick) || /spaza|shop|compliance|certificate|open a/i.test(lower))

      if (/^3\b/.test(pick) && !isSummit) {
        return { reply: [`📣 *Follow our WhatsApp channel*\n\nShop tips, summit updates and the Spaza Kulture Magazine:\nspazakulture.co.za/channel\n\n(Channels are for following only. To register, reply *menu*.)`], newState: state }
      }
      if (/^4\b/.test(pick) && !isSummit) {
        return { reply: [`🙋 *Speak to someone*\n\nEmail us at info@spazakulture.co.za and the team will get back to you.\n\nWant to exhibit? Register your stand at spazakulture.co.za/exhibit\n\nReply *menu* to see the options again.`], newState: state }
      }

      if (isShop) {
        return {
          reply: [
            `👋 Welcome to *Spaza Kulture!*`,
            `🏪 *Register Your Spaza Shop*\n\nFree help to open or formalise your spaza shop — compliance, certificates and set-up done with you.\n\nThis takes about 3 minutes. Let's start.\n\nWhat is your *first name*?`
          ],
          newState: { step: 'shop_firstname', data: {} }
        }
      }
      if (isSummit) {
        return {
          reply: [
            `👋 Welcome to *Spaza Kulture!*`,
            `🎉 *Spaza Kulture Summit & Expo*\n📅 Friday, 29 January 2027\n📍 Council Chamber Dining Hall, Sammy Marks Square, Tshwane\n🎟️ Free entry on registration\n\nLet's get you registered — it only takes 2 minutes.\n\nWhat is your *first name*?`
          ],
          newState: { step: 'rsvp_firstname', data: {} }
        }
      }
      if (/^(hi|hello|hey|hola|sawubona|molo|dumela|menu|start|help|register|join|book|event|options?)\W*$/i.test(pick) || pick.split(/\s+/).length <= 3) {
        return {
          reply: [
            `👋 Welcome to *Spaza Kulture!*\n\nWhat would you like to do? Reply with a number:\n\n*1* 🏪 Register my spaza shop\n*2* 📅 Book a seat at the Summit (29 Jan 2027, Council Chamber Dining Hall, Sammy Marks Square)\n*3* 📣 Follow our WhatsApp channel\n*4* 🙋 Speak to someone`
          ],
          newState: state
        }
      }
      return aiResponse(state, text)
    }

    // ─── SHOP: PERSONAL DETAILS ───────────────────────────────────────────────
    case 'shop_firstname': {
      const name = cleanName(text)
      if (!name) return { reply: `Please tell me your first name:`, newState: state }
      return {
        reply: `Nice to meet you, *${name}*! What is your *surname*?`,
        newState: { ...state, step: 'shop_lastname', data: { ...state.data, firstName: name } }
      }
    }

    case 'shop_lastname': {
      const name = cleanName(text)
      if (!name) return { reply: `Your surname please:`, newState: state }
      return {
        reply: `What is your *SA cell number*?\n\n_e.g. 073 123 4567_`,
        newState: { ...state, step: 'shop_phone', data: { ...state.data, lastName: name } }
      }
    }

    case 'shop_phone': {
      const formatted = formatPhone(text)
      if (!formatted) {
        return {
          reply: `That doesn't look like a valid cell number. Please enter a 10-digit number like *073 123 4567* (or include the country code, e.g. +263 77 123 4567):`,
          newState: state
        }
      }
      return {
        reply: `Got it. What is your *email address*?\n\n_Optional — we'll send you a confirmation. Reply *skip* to leave it out._`,
        newState: { ...state, step: 'shop_email', data: { ...state.data, phone: formatted } }
      }
    }

    case 'shop_email': {
      let email = null
      if (!/^skip$/i.test(lower)) {
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(text.trim())) {
          return { reply: `That doesn't look like a valid email address. Please check it, or reply *skip*:`, newState: state }
        }
        email = text.trim()
      }
      return {
        reply: choicePrompt('nationality', false),
        newState: { ...state, step: 'shop_nationality', data: { ...state.data, email } }
      }
    }

    case 'shop_idnumber': {
      const val = text.replace(/\s/g, '').toUpperCase()
      const isSa = state.data.nationality === 'za'
      if (isSa ? validateSaId(val) : validatePassport(val)) {
        return {
          reply: `What is your *trading / business name*?\n\n_Reply *skip* if you haven't chosen a name yet._`,
          newState: { ...state, step: 'shop_bizname', data: { ...state.data, idNumber: val, idType: isSa ? 'sa_id' : 'passport' } }
        }
      }
      return {
        reply: isSa
          ? `That doesn't look like a valid South African ID number. Please check all *13 digits* (e.g. 8001015009087) and try again:`
          : `That doesn't look right. Please enter your passport or permit number using letters and numbers only (5–20 characters):`,
        newState: state
      }
    }

    case 'shop_bizname': {
      const val = /^skip$/i.test(lower) ? null : text.trim()
      return {
        reply: choicePrompt('cipc', true),
        newState: { ...state, step: 'shop_cipc', data: { ...state.data, bizName: val } }
      }
    }

    // ─── SHOP: LOCATION ───────────────────────────────────────────────────────
    case 'shop_track': {
      const t = text.trim().toUpperCase()
      if (t !== 'A' && t !== 'B') return { reply: `Please reply *A* or *B*:\n\n${TRACK_PROMPT}`, newState: state }
      return {
        reply: `Which *province* is your shop in?\n\n${provinceList()}`,
        newState: { ...state, step: 'shop_province', data: { ...state.data, track: t } }
      }
    }

    case 'shop_province': {
      const p = PROVINCES[text.trim()]
      if (!p) return { reply: `Please reply with a number 1–9 for your province:`, newState: state }
      const munis = await loadMunicipalities(p.id)
      if (!munis || munis.length === 0) {
        return { reply: `Sorry, I couldn't load the municipality list just now. Please try again in a minute, or register at spazakulture.co.za.`, newState: state }
      }
      const data = { ...state.data, provinceId: p.id, provinceName: p.name, _muniAll: munis }
      if (munis.length <= 15) {
        return {
          reply: `Which *municipality* are you in?\n\n${muniList(munis)}\n\n_Reply with the number._`,
          newState: { ...state, step: 'shop_municipality_pick', data: { ...data, _muniResults: munis } }
        }
      }
      return {
        reply: `Type your *municipality name* (or part of it) and I'll find it.\n\n_e.g. "Msunduzi" — or reply *list* to see all ${munis.length}._`,
        newState: { ...state, step: 'shop_municipality_search', data }
      }
    }

    case 'shop_municipality_search': {
      return searchMunicipalities(state, text)
    }

    case 'shop_municipality_pick': {
      const results = state.data._muniResults || []
      const t = text.trim()
      if (/^\d+$/.test(t)) {
        const idx = parseInt(t, 10) - 1
        if (idx >= 0 && idx < results.length) return afterMunicipality(state, results[idx])
        return { reply: `Please reply with a number from the list:\n\n${muniList(results)}`, newState: state }
      }
      return searchMunicipalities(state, text)   // they typed a name instead of a number
    }

    // ─── SHOP: TRACK A (existing premises) ────────────────────────────────────
    case 'shop_suburb': {
      const val = /^skip$/i.test(lower) ? null : text.trim()
      return {
        reply: `What is the *street address* of the premises?\n\n_e.g. 14 Mahlangu Street, Soweto_`,
        newState: { ...state, step: 'shop_address', data: { ...state.data, suburb: val } }
      }
    }

    case 'shop_address': {
      const val = text.trim()
      if (val.length < 5 || /^skip$/i.test(lower)) {
        return { reply: `The street address of the premises is required to continue. Please type it (e.g. 14 Mahlangu Street, Soweto):`, newState: state }
      }
      return {
        reply: `What is the *Erf / stand number*, if you know it?\n\n_Reply *skip* if you don't._`,
        newState: { ...state, step: 'shop_erf', data: { ...state.data, address: val } }
      }
    }

    case 'shop_erf': {
      const val = /^skip$/i.test(lower) ? null : text.trim()
      return {
        reply: choicePrompt('ownership', true),
        newState: { ...state, step: 'shop_ownership', data: { ...state.data, erf: val } }
      }
    }

    // ─── SHOP: TRACK B (container build) ──────────────────────────────────────
    case 'shop_b_area': {
      const val = text.trim()
      if (val.length < 2 || /^skip$/i.test(lower)) {
        return { reply: `Please tell me the area or township where you'd like the container (e.g. Diepsloot, Alexandra, Tembisa):`, newState: state }
      }
      return {
        reply: choicePrompt('land', false),
        newState: { ...state, step: 'shop_b_land', data: { ...state.data, preferredArea: val } }
      }
    }

    case 'shop_b_site': {
      const val = text.trim()
      if (val.length < 3 || /^skip$/i.test(lower)) {
        return { reply: `The site address or description is required to start the land-use application. Please type it:\n\n${SITE_PROMPT}`, newState: state }
      }
      return {
        reply: `What is the *Erf / stand number* of the site, if you know it?\n\n_Reply *skip* if you don't._`,
        newState: { ...state, step: 'shop_b_erf', data: { ...state.data, address: val } }
      }
    }

    case 'shop_b_erf': {
      const val = /^skip$/i.test(lower) ? null : text.trim()
      const data = { ...state.data, erf: val }
      const nxt = confirmStep(data)
      return { reply: nxt.reply, newState: { ...state, step: nxt.step, data } }
    }

    case 'shop_confirm': {
      if (/^(edit|no|nope|start|again|restart|change)\b/i.test(lower)) {
        return { reply: `No problem! Let's start over. What is your *first name*?`, newState: { step: 'shop_firstname', data: {} } }
      }
      if (/^(confirm|yes|y|correct|ok|okay|✅)\W*$/i.test(lower)) {
        const saved = await saveShopApplication(state.data)
        if (saved.error) return saved
        return {
          reply: [
            saved.reply,
            `📄 *Documents (optional — upload now or later)*\n\nSend each document as a photo or PDF, or reply *skip* to upload later.\n\n*1 of 4:* Copy of your SA ID or Passport`
          ],
          newState: { step: 'shop_doc_id', data: { ...state.data, ref: saved.ref } }
        }
      }
      return { reply: `Please reply *Confirm* to submit or *Edit* to start over.`, newState: state }
    }

    // ─── SHOP: DOCUMENTS ──────────────────────────────────────────────────────
    case 'shop_doc_id': {
      let docPath = null
      if (media) {
        docPath = await uploadDoc(sock, msg, state.data.ref, 'id_doc')
      }
      const skipped = /^skip$/i.test(lower) || (!media && !text)
      await updateDocs(state.data.ref, 'id_doc', docPath)
      return {
        reply: skipped || !docPath
          ? `Skipped. *2 of 4:* Proof of address (utility bill or bank statement, 3 months)\n\nSend the file or reply *skip*.`
          : `Saved. *2 of 4:* Proof of address (utility bill or bank statement, 3 months)\n\nSend the file or reply *skip*.`,
        newState: { ...state, step: 'shop_doc_addr' }
      }
    }

    case 'shop_doc_addr': {
      let docPath = null
      if (media) docPath = await uploadDoc(sock, msg, state.data.ref, 'proof_addr')
      await updateDocs(state.data.ref, 'proof_addr', docPath)
      const nextPrompt = state.data.track === 'A'
        ? `*3 of 4:* Title deed, lease agreement or consent letter for the premises\n\nSend the file or reply *skip*.`
        : `*3 of 4:* Proof of land / site for the container (consent letter or sketch map)\n\nSend the file or reply *skip*.`
      return {
        reply: nextPrompt,
        newState: { ...state, step: 'shop_doc_title' }
      }
    }

    case 'shop_doc_title': {
      let docPath = null
      if (media) docPath = await uploadDoc(sock, msg, state.data.ref, 'title_deed')
      await updateDocs(state.data.ref, 'title_deed', docPath)
      return {
        reply: `*4 of 4:* CIPC registration certificate (COR14.3 or CoR9.1) — only if you have one\n\nSend the file or reply *skip*.`,
        newState: { ...state, step: 'shop_doc_cipc' }
      }
    }

    case 'shop_doc_cipc': {
      let docPath = null
      if (media) docPath = await uploadDoc(sock, msg, state.data.ref, 'cipc_doc')
      await updateDocs(state.data.ref, 'cipc_doc', docPath)
      return {
        reply: [
          `All done! Our team will review your application and contact you within 2 working days.\n\n📋 Ref: *${state.data.ref}*`,
          `📲 Any missing documents can be sent later — just message us your reference number.\n\nvisit spazakulture.co.za for more info.`
        ],
        newState: { step: 'idle', data: {} }
      }
    }

    // ─── RSVP FLOW ────────────────────────────────────────────────────────────
    case 'rsvp_firstname': {
      const name = cleanName(text)
      if (!name) return { reply: `Please tell me your first name:`, newState: state }
      return {
        reply: `Nice to meet you, *${name}*! What is your *last name*?`,
        newState: { ...state, step: 'rsvp_lastname', data: { ...state.data, firstName: name } }
      }
    }

    case 'rsvp_lastname': {
      const name = cleanName(text)
      if (!name) return { reply: `Your last name please:`, newState: state }
      return {
        reply: `Thanks! What is your *email address*?`,
        newState: { ...state, step: 'rsvp_email', data: { ...state.data, lastName: name } }
      }
    }

    case 'rsvp_email': {
      const email = text.toLowerCase().replace(/\s/g, '')
      if (!email.includes('@') || !email.includes('.')) {
        return { reply: `That doesn't look right. Please send a valid email address:`, newState: state }
      }
      return {
        reply: `Got it. What is your *business name*?`,
        newState: { ...state, step: 'rsvp_business', data: { ...state.data, email } }
      }
    }

    case 'rsvp_business': {
      return {
        reply: `What *sector* are you in?\n\n1️⃣ Spaza Shop / Township Entrepreneur\n2️⃣ Banking / Financial Services / FinTech\n3️⃣ Wholesale / Retail / Supply Chain\n4️⃣ Government / Municipality / Dev Finance\n5️⃣ NGO / Media / Advisory\n6️⃣ Other\n\n_Reply with a number or type your sector._`,
        newState: { ...state, step: 'rsvp_sector', data: { ...state.data, businessName: text.trim() } }
      }
    }

    case 'rsvp_sector': {
      const sectorMap = {
        '1': 'Spaza Shop / Township Entrepreneur',
        '2': 'Banking / Financial Services',
        '3': 'Wholesale / Retail / Supply Chain',
        '4': 'Government / Municipality',
        '5': 'NGO / Media / Advisory',
        '6': 'Other'
      }
      const sector = sectorMap[text.trim()] || text.trim()
      return {
        reply: `Which *organisation or department* are you from?\n_(e.g. City of Tshwane — EHP Dept, FNB Township Banking)_\n\nOr reply *skip* to continue.`,
        newState: { ...state, step: 'rsvp_organisation', data: { ...state.data, industry: sector } }
      }
    }

    case 'rsvp_organisation': {
      const org = /^skip$/i.test(lower) ? null : text.trim()
      return {
        reply: `Do you have a *business bank account*?\n\nReply *Yes* or *No*`,
        newState: { ...state, step: 'rsvp_bank', data: { ...state.data, organisation: org } }
      }
    }

    case 'rsvp_bank': {
      const val = /yes|y|yep|ja/i.test(lower) ? 'yes' : 'no'
      return {
        reply: `Do you currently *accept card payments*?\n\nReply *Yes* or *No*`,
        newState: { ...state, step: 'rsvp_card', data: { ...state.data, bankAccount: val } }
      }
    }

    case 'rsvp_card': {
      const val = /yes|y|yep|ja/i.test(lower) ? 'yes' : 'no'
      const d = { ...state.data, cardPayments: val }
      const orgLine = d.organisation ? `\n🏢 ${d.organisation}` : ''
      return {
        reply: `📋 *Please confirm your details:*\n\n👤 ${d.firstName} ${d.lastName}\n📧 ${d.email}\n🏪 ${d.businessName}\n🏷️ ${d.industry}${orgLine}\n🏦 Bank account: ${d.bankAccount}\n💳 Card payments: ${d.cardPayments}\n\nReply *Confirm* ✅ to register or *Edit* to start over.`,
        newState: { ...state, step: 'rsvp_confirm', data: d }
      }
    }

    case 'rsvp_confirm': {
      if (/confirm|yes|correct|ok|✅/i.test(lower)) return saveRsvp(state.data)
      if (/edit|no|start|again/i.test(lower)) {
        return { reply: `No problem! Let's start over. What is your *first name*?`, newState: { step: 'rsvp_firstname', data: {} } }
      }
      return { reply: `Please reply *Confirm* to register or *Edit* to start over.`, newState: state }
    }

    default:
      return aiResponse(state, text)
  }
}

// ── Save helpers ──────────────────────────────────────────────────────────────

async function saveShopApplication(data) {
  const year = new Date().getFullYear()
  const rand = Math.floor(Math.random() * 90000 + 10000)
  const ref = `SK-WA-${year}-${rand}`

  const { error } = await supabase.from('applications').insert({
    ref,
    first_name: data.firstName,
    last_name: data.lastName,
    id_number: data.idNumber,
    nationality: data.nationality || 'za',
    phone: data.phone || data.waPhone || 'unknown',
    wa_jid: data.waJid || null,
    email: data.email || null,
    biz_name: data.bizName || null,
    cipc: data.cipc || null,
    products: data.products,
    track: data.track,
    address: data.address || null,
    suburb: data.track === 'A' ? (data.suburb || null) : null,
    erf: data.erf || null,
    ownership: data.track === 'A' ? (data.ownership || null) : null,
    bond_status: data.track === 'A' ? (data.bondStatus || null) : null,
    size: data.track === 'A' ? (data.size || null) : null,
    trading_now: data.track === 'A' ? (data.tradingNow || null) : null,
    preferred_area: data.track === 'B' ? (data.preferredArea || null) : null,
    land_status: data.track === 'B' ? (data.landStatus || null) : null,
    municipality_id: data.municipalityId || null,
    municipality_name: data.municipalityName || null,
    province_id: data.provinceId || null,
    province_name: data.provinceName || null,
    years_trading: data.yearsTrading || null,
    staff_count: data.staffCount || null,
    docs: {},
    consent: true,
    stage: 1
  })

  if (error) {
    console.error('Shop application save error:', error.message)
    return {
      error: true,
      reply: `Sorry, something went wrong saving your application. Please try the web form at spazakulture.co.za or call us on 073 900 0321.`,
      newState: { step: 'idle', data: {} }
    }
  }

  return { ref, reply: `✅ *Application received!*\n\n📋 *Ref: ${ref}*\n\nOur team will contact you within 2 working days.` }
}

async function updateDocs(ref, docType, path) {
  if (!path) return
  try {
    const { error } = await supabase.rpc('attach_application_doc', { p_ref: ref, p_type: docType, p_path: path })
    if (error) throw error
  } catch (err) {
    console.error('updateDocs error:', err.message)
  }
}

async function saveRsvp(data) {
  const ref = `RSVP-WA-${new Date().getFullYear()}-${Math.floor(Math.random() * 90000 + 10000)}`

  const { error } = await supabase.from('event_rsvps').insert({
    event_name: 'Spaza Kulture Summit - Tshwane - 29 Jan 2027',
    ref_number: ref,
    first_name: data.firstName,
    last_name: data.lastName,
    email: data.email,
    phone: null,
    business_name: data.businessName,
    industry: data.industry,
    bank_account: data.bankAccount || null,
    card_payments: data.cardPayments || null,
    topics: data.organisation ? `WhatsApp Registration — ${data.organisation}` : 'WhatsApp Registration'
  })

  if (error) {
    console.error('RSVP save error:', error.message)
    return {
      reply: `Sorry, something went wrong. Please try the web form at spazakulture.co.za/event-rsvp.html`,
      newState: { step: 'idle', data: {} }
    }
  }

  return {
    reply: [
      `✅ *You're registered!*\n\n🎟️ *Ref: ${ref}*\n\n📅 Friday, 29 January 2027\n📍 Council Chamber Dining Hall, Sammy Marks Square, Tshwane\n\nWe'll send your final details and start time soon. See you there!`,
      `📲 Know someone who should attend?\nShare this link:\nspazakulture.co.za/event-rsvp.html`,
      `📣 Get summit updates and the Spaza Kulture Magazine on our WhatsApp channel:\nspazakulture.co.za/channel`
    ],
    newState: { step: 'idle', data: {} }
  }
}

// ── AI fallback ───────────────────────────────────────────────────────────────

async function aiResponse(state, text) {
  try {
    const res = await anthropic.messages.create({
      model: 'claude-haiku-5-5',
      max_tokens: 250,
      system: `You are the Spaza Kulture WhatsApp assistant — friendly, helpful, South African.

Spaza Kulture supports township entrepreneurs and spaza shop owners: formalisation, compliance, funding, training.

Two services:
1. SHOP REGISTRATION — free help to open or formalise a spaza shop. Say: "Reply *spaza shop* to get started!"
2. SUMMIT RSVP — Spaza Kulture Summit, Friday 29 January 2027, Council Chamber Dining Hall, Sammy Marks Square, Tshwane. Say: "Reply *summit* to register!"

Contact: info@spazakulture.co.za | 073 900 0321

Keep replies SHORT — max 3 lines. Plain text only, no markdown except *bold*.`,
      messages: [{ role: 'user', content: text || 'hello' }]
    })
    return { reply: res.content[0].text, newState: { ...state, step: 'idle' } }
  } catch (err) {
    console.error('Claude error:', err.message)
    return {
      reply: `Hi! I'm the Spaza Kulture assistant. Reply *menu* to see your options: 1 shop registration, 2 summit seat, 3 channel, 4 speak to someone.`,
      newState: { step: 'idle', data: {} }
    }
  }
}

// ── Utilities ────────────────────────────────────────────────────────────────

function cleanName(text) {
  return (text || '')
    .replace(/^(my name is|i'?m|i am|call me)\s+/i, '')
    .replace(/[^a-zA-Z\s'\-]/g, '')
    .trim()
    .split(/\s+/)
    .map(w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    .join(' ')
}

function delay(ms) {
  return new Promise(r => setTimeout(r, ms))
}

module.exports = { handleMessage, pollNotifications }
