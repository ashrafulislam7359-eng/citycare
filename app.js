/* Hospital appointment serial system: login by role, data saved in this browser */
const KEY = 'hospital-appt-v1', SK = 'hospital-session', MAX_AHEAD = 30, MAX_LIMIT = 200, RETAIN = 30, WARN_DAYS = 7;
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const pad = n => String(n).padStart(2, '0');
const iso = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; // local date, not UTC
const today = () => iso(new Date());
const addDays = (s, n) => { const [y, m, d] = s.split('-').map(Number); return iso(new Date(y, m - 1, d + n)); };
const nice = s => { const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString('en-GB', {weekday:'short', day:'numeric', month:'short', year:'numeric'}); };

const WD = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'], WORDER = [6,0,1,2,3,4,5];   // week shown Saturday first
const wd = s => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d).getDay(); };

/* ---------- passwords ---------- */
async function hash(p) {
  const s = 'hc1:' + p;
  try { const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
    return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
  } catch { let h = 5381; for (const c of s) h = ((h << 5) + h + c.charCodeAt(0)) >>> 0; return 'x' + h; }
}

/* ---------- data ---------- */
const seed = () => ({
  nextId: 10, users: [], notes: [], orders: [],
  stock: [{id:1, name:'Paracetamol 500 mg', price:2, qty:500, unit:'tablet'}, {id:2, name:'Omeprazole 20 mg', price:6, qty:200, unit:'capsule'},
    {id:3, name:'ORS', price:12, qty:100, unit:'sachet'}, {id:4, name:'Cetirizine 10 mg', price:3, qty:150, unit:'tablet'}],
  shop: {delivery: 60, freeOver: 1000},   // delivery charge, and the order total above which delivery is free (0 = never)
  doctors: [
    {id:1, name:'Dr. Farhana Rahman', spec:'Cardiology', degree:'MBBS, FCPS (Cardiology)', exp:12, room:'Room 304, Block B', time:'5:00 PM to 9:00 PM', fee:1200, limit:20, virtual:true, vfee:900, about:'Heart disease, blood pressure and ECG.'},
    {id:2, name:'Dr. Imran Hossain', spec:'Medicine', degree:'MBBS, MD (Medicine)', exp:8, room:'Room 112', time:'10:00 AM to 2:00 PM', fee:800, limit:20, virtual:true, vfee:600, about:''},
    {id:3, name:'Dr. Nusrat Jahan', spec:'Pediatrics', degree:'MBBS, DCH', exp:6, room:'Room 205', time:'3:00 PM to 7:00 PM', fee:700, limit:5, about:'Child health and vaccination.'}
  ],
  schedules: {},  // "doctorId|date" -> limit for that date (0 = day off)
  appts: [],      // {id, doctorId, name, phone, date, serial, status}
  meta: {purged: 0, last: null},  // retention cleanup log
  serving: {}                     // "doctorId|date" -> serial the doctor is seeing now
});
async function seedUsers() {
  const [a, d] = [await hash('admin123'), await hash('doctor123')];
  return [{id:1, role:'admin', name:'Hospital Admin', login:'admin', pw:a},
    {id:2, role:'doctor', name:'Dr. Farhana Rahman', login:'dr.farhana', pw:d, doctorId:1},
    {id:3, role:'doctor', name:'Dr. Imran Hossain', login:'dr.imran', pw:d, doctorId:2},
    {id:4, role:'doctor', name:'Dr. Nusrat Jahan', login:'dr.nusrat', pw:d, doctorId:3}];
}
let S;
try { S = Object.assign(seed(), JSON.parse(localStorage.getItem(KEY))); } catch { S = seed(); }
const save = () => { try { localStorage.setItem(KEY, JSON.stringify(S)); } catch {} };
let session = null;                                // per browser tab, so two tabs can be two different people
try { session = Number(sessionStorage.getItem(SK)) || null; } catch {}
const setSession = id => { session = id; try { id ? sessionStorage.setItem(SK, id) : sessionStorage.removeItem(SK); } catch {} };
const me = () => S.users.find(u => u.id === session) || null;
const U = {tab:'appts', date:today(), q:'', doctorId:1, asPatient:null, editId:null, last:null, lrole:'patient', lmode:'login', rf:'', rt:'', rdoc:'', rst:'', resch:null, hist:'', pay:null, range:14, rxd:null, rxv:null, docs:null, ord:null, stockEdit:null};  // screen state, not saved

/* ---------- messages, advance fee ---------- */
const ADV_PCT = .2, ADV_MIN = 100, PAY = {bKash:'01700-000000', Nagad:'01800-000000'};   // put the hospital's own merchant numbers here
const vfee = d => d.vfee || Math.round(d.fee * .7 / 10) * 10;
const advance = (d, mode) => { const fee = mode === 'VIRTUAL' ? vfee(d) : d.fee; return Math.min(fee, Math.max(ADV_MIN, Math.round(fee * ADV_PCT / 10) * 10)); };
const rnd = () => Array.from(crypto.getRandomValues(new Uint8Array(8)), b => (b % 36).toString(36)).join('');
function notify(login, text) { if (!login) return; S.notes.push({id: S.nextId++, login, text, at: Date.now(), read: false}); if (S.notes.length > 300) S.notes.splice(0, S.notes.length - 300); }
const docLogin = id => (S.users.find(u => u.doctorId === id) || {}).login;

/* ---------- serial logic ---------- */
const FREED = ['CANCELLED', 'REJECTED'];   // these give the serial number back
const LABEL = {PENDING:'Waiting', APPROVED:'Accepted', REJECTED:'Rejected', CANCELLED:'Cancelled', COMPLETED:'Completed', NOSHOW:'No-show', DONE:'Done · with admin'};
const MSG = {
  PENDING: 'Waiting for the doctor to accept. Check this page again later.',
  APPROVED: 'Accepted by the doctor. Please come on this date and show your serial number.',
  REJECTED: 'The doctor could not accept this one and your serial was released. Please book another date.',
  CANCELLED: 'This appointment was cancelled.',
  DONE: 'Your visit is finished. The hospital desk will confirm it shortly.',
  COMPLETED: 'Visit completed.',
  NOSHOW: 'You did not come on this date. The advance fee is not refunded.'
};
const doctor = id => S.doctors.find(d => d.id === Number(id));
const active = (docId, date) => S.appts.filter(a => a.doctorId === docId && a.date === date && !FREED.includes(a.status));
function dayInfo(doc, date) {
  const key = doc.id + '|' + date, special = key in S.schedules;
  const weekOff = !special && !!doc.days && !doc.days.includes(wd(date));   // doctor does not sit on this weekday
  const limit = special ? S.schedules[key] : weekOff ? 0 : doc.limit;
  const taken = new Set(active(doc.id, date).map(a => a.serial));
  let next = null, left = 0;
  for (let i = 1; i <= limit; i++) if (!taken.has(i)) { left++; if (next === null) next = i; }
  return {limit, taken, left, next, weekOff, off: limit === 0, full: limit > 0 && left === 0,
          pct: limit ? Math.min(100, taken.size * 100 / limit) : 0};
}
/* one set of rules for booking and for moving an appointment */
function slotCheck(phone, doc, date, skipId) {
  if (date < today()) return {err: 'Choose today or a future date.'};
  if (date > addDays(today(), MAX_AHEAD)) return {err: `You can book up to ${MAX_AHEAD} days ahead.`};
  if (active(doc.id, date).some(a => a.phone === phone && a.id !== skipId)) return {err: 'This patient already has a serial with this doctor on this date.'};
  const info = dayInfo(doc, date);
  if (info.off) return {err: info.weekOff ? `The doctor does not sit on ${WD[wd(date)]}.` : 'The doctor is not seeing patients on this date.'};
  if (info.full) return {err: `All ${info.limit} serials for this date are taken. Please choose another date.`};
  return {info};
}
function book(p, docId, date, mode) {
  const doc = doctor(docId);
  if (!p) return 'Choose a patient first.';
  if (!doc) return 'Doctor not found.';
  if (mode === 'VIRTUAL' && !doc.virtual) return 'This doctor does not take online consultations.';
  const c = slotCheck(p.login, doc, date); if (c.err) return c.err;
  const virt = mode === 'VIRTUAL', a = {id: S.nextId++, doctorId: doc.id, name: p.name, phone: p.login, date, serial: c.info.next, status: 'PENDING', mode: virt ? 'VIRTUAL' : 'OFFLINE', pay: {amount: advance(doc, mode), status: 'DUE'}};
  if (virt) a.room = 'CityCare-' + rnd();
  S.appts.push(a); U.last = a.id; notify(docLogin(doc.id), `New${virt ? ' online' : ''} booking: ${p.name}, serial ${a.serial} on ${nice(date)}.`);
  return null;
}
function reschedule(a, date) {                      // same appointment, new date, new serial; the old serial is freed
  const doc = doctor(a.doctorId);
  if (!doc) return 'Doctor not found.';
  if (!['PENDING', 'APPROVED'].includes(a.status)) return 'This appointment cannot be moved any more.';
  if (date === a.date) return 'Choose a different date.';
  const c = slotCheck(a.phone, doc, date, a.id); if (c.err) return c.err;
  a.from = a.date; a.date = date; a.serial = c.info.next; a.status = 'PENDING'; a.reminded = false;
  notify(docLogin(doc.id), `${a.name} moved to ${nice(date)}, serial ${a.serial}.`); U.last = a.id; U.resch = null;
  return null;
}
/* live queue: "now serving" */
const serving = (docId, date) => S.serving[docId + '|' + date] || 0;
const WAITING = ['PENDING', 'APPROVED'];
function callNext(docId) {
  const date = today(), cur = serving(docId, date);
  const nxt = active(docId, date).filter(a => a.serial > cur && WAITING.includes(a.status)).sort((x, y) => x.serial - y.serial)[0];
  if (!nxt) return 'No more waiting patients today.';
  S.serving[docId + '|' + date] = nxt.serial; return null;
}
function queueHtml(a) {
  if (a.date !== today() || !WAITING.includes(a.status)) return '';
  const s = serving(a.doctorId, a.date);
  const ahead = active(a.doctorId, a.date).filter(x => x.serial > s && x.serial < a.serial && WAITING.includes(x.status)).length;
  const msg = !s ? 'The queue has not started yet.' : s === a.serial ? 'It is your turn now! Please go to the doctor.'
    : s > a.serial ? 'Your number has been passed. Please tell the hospital desk.'
    : `Now serving ${s} · ${ahead} patient${ahead === 1 ? '' : 's'} before you`;
  return `<div class="queue ${s === a.serial ? 'turn' : ''}">${msg}</div>`;
}
const FLOW = {PENDING:['APPROVED','REJECTED'], APPROVED:['DONE','COMPLETED','REJECTED'], DONE:['COMPLETED']};
function setStatus(id, status) {
  const a = S.appts.find(x => x.id === id); if (!a) return 'Appointment not found.';
  if (status === 'CANCELLED' ? !['PENDING','APPROVED'].includes(a.status) : !(FLOW[a.status] || []).includes(status))
    return 'This change is not allowed any more.';
  a.status = status; if (FREED.includes(status)) a.serial = null;
  if (status === 'DONE') a.doneAt = Date.now();
  if (status === 'COMPLETED') a.completedAt = Date.now();
  const d = doctor(a.doctorId), dn = d ? d.name : 'The doctor';
  if (status === 'APPROVED') notify(a.phone, `${dn} accepted your appointment on ${nice(a.date)}. Serial ${a.serial}.${a.mode === 'VIRTUAL' ? ' Join the video call from My appointments on that day.' : ''}`);
  if (status === 'REJECTED') notify(a.phone, `${dn} could not accept your appointment on ${nice(a.date)}. Please book another date.`);
  if (status === 'COMPLETED') notify(a.phone, `Your visit with ${dn} is complete. You can rate it now.`);
  if (FREED.includes(status) && a.pay && a.pay.status === 'PAID') a.pay.status = 'REFUND';
  return null;
}

/* ---------- small view helpers ---------- */
const badge = s => `<span class="badge ${s}">${LABEL[s]}</span>`;
const dateField = val => `<label>Date<input type="date" id="date" value="${val}" min="${today()}"></label>`;
const details = d => `${d.degree ? `<p class="meta">${esc(d.degree)}</p>` : ''}
  <p class="meta">${d.exp ? d.exp + ' years experience · ' : ''}${esc(d.room || '')}</p>
  ${d.time ? `<p class="meta">Visiting hours: ${esc(d.time)}</p>` : ''}${d.about ? `<p class="meta">${esc(d.about)}</p>` : ''}
  ${d.days && d.days.length < 7 ? `<p class="meta">Sits on: ${WORDER.filter(n => d.days.includes(n)).map(n => WD[n]).join(', ')}</p>` : ''}
  ${d.rcount ? `<p class="meta">★ ${(d.rsum / d.rcount).toFixed(1)} from ${d.rcount} rating${d.rcount > 1 ? 's' : ''}</p>` : ''}`;
const sel = (name, label, opts, val) => `<label>${label}<select name="${name}">${opts.map(o =>
  `<option value="${esc(o)}" ${o === (val || '') ? 'selected' : ''}>${esc(o || 'Not set')}</option>`).join('')}</select></label>`;
const select = (id, label, opts, val) => `<label>${label}<select id="${id}">${opts.map(([v, t]) =>
  `<option value="${v}" ${Number(v) === Number(val) ? 'selected' : ''}>${esc(t)}</option>`).join('')}</select></label>`;
const statusBtns = a => {
  const adm = me()?.role === 'admin', B = (s, t, cls = '', title = '') => `<button class="btn ${cls} sm" data-act="status" data-id="${a.id}" data-s="${s}" ${title ? `title="${title}"` : ''}>${t}</button>`;
  const cash = a.pay && ['DUE', 'SENT'].includes(a.pay.status) && ['PENDING', 'APPROVED'].includes(a.status)
    ? `<button class="btn ghost sm" data-act="cash" data-id="${a.id}" title="Patient paid the advance in cash">Cash ৳${a.pay.amount} received</button>` : '';
  return `<div class="acts">${a.status === 'PENDING' ? B('APPROVED', 'Accept') : ''}
  ${a.status === 'APPROVED' ? B('DONE', 'Done ✓', '', adm ? 'Mark complete' : 'Patient seen: tell the admin') : ''}
  ${a.status === 'DONE' ? (adm ? B('COMPLETED', 'Confirm complete') : '<span class="meta">Sent to admin ✓</span>') : ''}
  ${vBtns(a)}${cash}${rxBtns(a)}${['PENDING', 'APPROVED'].includes(a.status) ? B('REJECTED', 'Reject', 'danger') : ''}</div>`;
};

/* ---------- typed prescription ---------- */
const HOSP = {name: 'CityCare Hospital', sub: 'Caring for every family', addr: 'Hospital address, City', phone: 'Phone: 0000-000000 · Emergency: 24 hours'};   // change to your own
const RX_OK = ['APPROVED', 'DONE', 'COMPLETED'];
const blankMed = () => ({name: '', dose: '', freq: '', meal: '', days: ''}), blankTest = () => ({name: '', note: ''});
const tl = t => Array.isArray(t) ? t : String(t || '').split('\n').filter(Boolean).map(name => ({name, note: ''}));
const nl = s => esc(s).replace(/\n/g, '<br>');
const FREQ = ['1+0+1', '1+1+1', '1+0+0', '0+1+0', '0+0+1', '0+0+2', 'Every 8 hours', 'As needed'];
const MEAL = ['', 'After meal', 'Before meal', 'Empty stomach', 'Any time'];
const COMMON = ['Paracetamol 500 mg', 'Omeprazole 20 mg', 'Esomeprazole 20 mg', 'Pantoprazole 40 mg', 'Domperidone 10 mg', 'Cetirizine 10 mg', 'Fexofenadine 120 mg',
  'Montelukast 10 mg', 'Amoxicillin 500 mg', 'Azithromycin 500 mg', 'Ciprofloxacin 500 mg', 'Cefuroxime 500 mg', 'Metformin 500 mg', 'Amlodipine 5 mg', 'Losartan 50 mg',
  'Atorvastatin 10 mg', 'Aspirin 75 mg', 'Salbutamol inhaler', 'ORS', 'Vitamin D3', 'Calcium + D', 'Iron + Folic acid', 'Ibuprofen 400 mg'];
const TESTS = ['CBC', 'ESR', 'CRP', 'Blood sugar (fasting)', 'Blood sugar (2 hrs after breakfast)', 'HbA1c', 'Lipid profile', 'S. Creatinine', 'S. Electrolytes', 'SGPT (ALT)',
  'Serum uric acid', 'Urine R/E', 'Stool R/E', 'TSH', 'Vitamin D (25-OH)', 'Dengue NS1 antigen', 'Chest X-ray P/A view', 'ECG', 'Echocardiogram', 'USG of whole abdomen'];
const BND = '০১২৩৪৫৬৭৮৯', bnum = s => String(s).replace(/\d/g, c => BND[c]);
const BMEAL = {'After meal': 'খাবারের পরে', 'Before meal': 'খাবারের আগে', 'Empty stomach': 'খালি পেটে', 'Any time': 'যেকোনো সময়'};
function bnHow(m) {                                  // the same instruction in Bangla, so the patient cannot misread it
  const f = m.freq.trim(), t = /^(\d)\+(\d)\+(\d)$/.exec(f), out = [];
  if (t) ['সকাল', 'দুপুর', 'রাত'].forEach((n, i) => { if (+t[i + 1]) out.push(`${n} ${bnum(t[i + 1])}`); });
  else if (/^every 8 hours$/i.test(f)) out.push('প্রতি ৮ ঘণ্টা পর পর'); else if (/^as needed$/i.test(f)) out.push('প্রয়োজন হলে');
  if (BMEAL[m.meal]) out.push(BMEAL[m.meal]);
  const d = /^(\d+)\s*(days?|d)$/i.exec(m.days.trim()); if (d) out.push(`${bnum(d[1])} দিন`);
  return out.join(' · ');
}
const rxBtn = a => a.rx ? `<button class="btn sm" data-act="rxview" data-id="${a.id}">View / Print Rx</button>` : '';
const rxBtns = a => { const doc = me()?.role === 'doctor';
  return `${doc && RX_OK.includes(a.status) ? `<button class="btn ghost sm" data-act="rxopen" data-id="${a.id}">${a.rx ? 'Edit Rx' : 'Write Rx'}</button>` : ''}${a.rx
    ? (doc ? `<button class="btn ghost sm" data-act="rxview" data-id="${a.id}">Preview / Print</button>` : `<button class="btn ghost sm" data-act="rxprint" data-id="${a.id}">Print Rx</button>`) : ''}`; };
function rxRead(f) {                                  // copy what the doctor typed so nothing is lost when the screen redraws
  const g = n => [...f.querySelectorAll(`[name="${n}"]`)].map(i => i.value), nm = g('mname'), ds = g('mdose'), fr = g('mfreq'), ml = g('mmeal'), dy = g('mdays'), tn = g('tname'), tt = g('tnote');
  return {id: U.rxd ? U.rxd.id : null, complaint: f.elements.complaint.value, diagnosis: f.elements.diagnosis.value, advice: f.elements.advice.value, follow: f.elements.follow.value,
    meds: nm.map((name, i) => ({name, dose: ds[i], freq: fr[i], meal: ml[i], days: dy[i]})), tests: tn.map((name, i) => ({name, note: tt[i]}))};
}
function rxForm(d) {
  const r = U.rxd, a = r && S.appts.find(x => x.id === r.id && x.doctorId === d.id); if (!a) return '';
  const mine = S.appts.filter(x => x.doctorId === d.id && x.rx);
  const names = [...new Set([...mine.flatMap(x => x.rx.meds.map(m => m.name)), ...COMMON])], tnames = [...new Set([...mine.flatMap(x => tl(x.rx.tests).map(t => t.name)), ...TESTS])];
  const row = (m, i) => `<div class="rxrow"><input name="mname" list="meds" placeholder="Medicine" value="${esc(m.name)}" maxlength="60" aria-label="Medicine ${i + 1}">
    <input name="mdose" placeholder="Dose" value="${esc(m.dose)}" maxlength="20" aria-label="Dose"><input name="mfreq" list="freqs" placeholder="1+0+1" value="${esc(m.freq)}" maxlength="20" aria-label="How many times">
    <select name="mmeal" aria-label="Meal">${MEAL.map(o => `<option value="${o}" ${o === m.meal ? 'selected' : ''}>${o || 'Meal: any'}</option>`).join('')}</select>
    <input name="mdays" placeholder="7 days" value="${esc(m.days)}" maxlength="20" aria-label="Duration">
    <button type="button" class="btn ghost sm" data-act="rxdel" data-i="${i}" aria-label="Remove medicine">✕</button></div>`;
  const trow = (t, i) => `<div class="rxrow trow"><input name="tname" list="tests" placeholder="Test, e.g. CBC" value="${esc(t.name)}" maxlength="60" aria-label="Test ${i + 1}">
    <input name="tnote" placeholder="Note (optional)" value="${esc(t.note)}" maxlength="80" aria-label="Test note"><button type="button" class="btn ghost sm" data-act="rxtdel" data-i="${i}" aria-label="Remove test">✕</button></div>`;
  return `<form class="panel rxform noprint" data-form="rx"><h3>Prescription · ${esc(a.name)} <span class="muted small">serial ${a.serial ?? '–'} · ${nice(a.date)}</span></h3>${pinfo(a.phone)}
    <div class="form"><label class="wide">Complaints<textarea name="complaint" rows="2" maxlength="300">${esc(r.complaint)}</textarea></label>
      <label class="wide">Diagnosis<input name="diagnosis" maxlength="150" value="${esc(r.diagnosis)}"></label></div>
    <h4>Medicines</h4>${r.meds.map(row).join('')}<button type="button" class="btn ghost sm" data-act="rxadd">+ Add medicine</button>
    <h4>Tests to do</h4>${r.tests.map(trow).join('')}<button type="button" class="btn ghost sm" data-act="rxtadd">+ Add test</button>
    <div class="form" style="margin-top:16px"><label class="wide">Advice<textarea name="advice" rows="2" maxlength="400">${esc(r.advice)}</textarea></label>
      <label>Follow-up date<input type="date" name="follow" min="${today()}" value="${esc(r.follow)}"></label></div>
    <datalist id="meds">${names.map(n => `<option value="${esc(n)}">`).join('')}</datalist><datalist id="tests">${tnames.map(n => `<option value="${esc(n)}">`).join('')}</datalist>
    <datalist id="freqs">${FREQ.map(n => `<option value="${n}">`).join('')}</datalist>
    <div class="acts" style="margin-top:16px"><button class="btn" data-print="1">Save &amp; print</button><button class="btn ghost">Save only</button><button type="button" class="btn ghost" data-act="rxclose">Cancel</button></div></form>`;
}
function rxCard(a) {
  const d = doctor(a.doctorId) || {}, r = a.rx, p = S.users.find(u => u.role === 'patient' && u.login === a.phone) || {}, tests = tl(r.tests);
  const sec = (t, v) => v ? `<h4>${t}</h4><p>${nl(v)}</p>` : '';
  const meds = r.meds.map(m => { const bn = bnHow(m), how = [esc(m.freq), m.meal && esc(m.meal), m.days && esc(m.days)].filter(Boolean).join(' · ');
    return `<li><div class="rx-mn"><b>${esc(m.name)}</b>${m.dose ? `<span>${esc(m.dose)}</span>` : ''}</div>${how ? `<div class="rx-md">${how}</div>` : ''}${bn ? `<div class="rx-bn">${bn}</div>` : ''}</li>`; }).join('');
  const cell = (k, v) => v ? `<div><small>${k}</small><b>${esc(v)}</b></div>` : '';
  return `<div class="rx-card"><div class="rx-top"><div class="rx-hosp"><b>${esc(HOSP.name)}</b><span>${esc(HOSP.sub)}</span></div><div class="rx-hinfo">${esc(HOSP.addr)}<br>${esc(HOSP.phone)}</div></div>
    <div class="rx-docrow"><div><div class="rx-doc">${esc(d.name || '')}</div><div>${esc(d.degree || '')}</div><div class="muted">${esc(d.spec || '')}${d.exp ? ' · ' + d.exp + ' years experience' : ''}</div></div>
      <div class="r">${d.room ? esc(d.room) + '<br>' : ''}${d.time ? 'Visiting: ' + esc(d.time) : ''}</div></div>
    <div class="rx-pt">${cell('Patient', a.name)}${cell('Age / Sex', [p.age ? p.age + ' yrs' : '', p.gender].filter(Boolean).join(' / '))}${cell('Blood group', p.blood)}${cell('Phone', a.phone)}${cell('Date', nice(a.date))}${cell('Serial', a.serial ?? '–')}${cell('Visit', a.mode === 'VIRTUAL' ? 'Online (video)' : '')}${cell('Rx no.', '#' + a.id)}</div>
    ${p.note ? `<p class="rx-allergy"><b>Allergy / health notes:</b> ${esc(p.note)}</p>` : ''}
    <div class="rx-body"><aside class="rx-left">${sec('Complaints', r.complaint)}${sec('Diagnosis', r.diagnosis)}
      ${tests.length ? `<h4>Tests to do</h4><ol>${tests.map(t => `<li>${esc(t.name)}${t.note ? `<small>${esc(t.note)}</small>` : ''}</li>`).join('')}</ol>` : ''}</aside>
      <section class="rx-right"><div class="rx-sym">℞</div>${meds ? `<ol class="rx-list">${meds}</ol>` : '<p class="muted">No medicine written.</p>'}${sec('Advice', r.advice)}</section></div>
    ${r.follow ? `<div class="rx-follow"><span>Next visit / follow-up</span><b>${nice(r.follow)}</b></div>` : ''}
    <div class="rx-sign"><div>${esc(d.name || '')}<span>Typed prescription · no signature needed</span></div></div>
    <div class="rx-foot"><span>Written ${new Date(r.at).toLocaleString('en-GB')}</span><span>Take medicines exactly as the doctor told you. Bring this paper on your next visit.</span></div></div>`;
}
const rxPanel = (a, canOrder) => `<section class="panel rxview noprint"><div class="acts" style="justify-content:flex-end;margin-bottom:12px">${canOrder && orderable(a) ? `<button class="btn" data-act="ordopen" data-id="${a.id}">Order these medicines</button>` : ''}<button class="btn sm" data-act="rxprint" data-id="${a.id}">Print / Save as PDF</button>
  <button class="btn ghost sm" data-act="rxclose">Close</button></div>${rxCard(a)}${canOrder ? pharmBox(a) : ''}<p class="meta" style="text-align:center;margin-top:10px">Prescriptions are kept ${RETAIN} days with the appointment. Save a PDF copy.</p></section>`;
const rxShow = p => { const a = S.appts.find(x => x.id === U.rxv && x.phone === p.login && x.rx); return a ? rxPanel(a, true) : ''; };
const rxShowDoc = d => { const a = !U.rxd && S.appts.find(x => x.id === U.rxv && x.doctorId === d.id && x.rx); return a ? rxPanel(a) : ''; };
function printRx(a) {
  const el = document.createElement('div'); el.id = 'slip'; el.innerHTML = rxCard(a);
  document.body.appendChild(el); document.body.classList.add('slipmode');
  const done = () => { document.body.classList.remove('slipmode'); el.remove(); window.removeEventListener('afterprint', done); };
  window.addEventListener('afterprint', done); window.print(); setTimeout(done, 3000);
}

/* ---------- online consultation: video call + past documents ---------- */
const modeTag = a => a.mode === 'VIRTUAL' ? '<span class="badge VIRT">Online</span>' : '';
const joinUrl = a => 'https://meet.jit.si/' + encodeURIComponent(a.room);   // free browser video call, no app or account needed
const MAXF = 4;
const vBtns = a => { const role = me()?.role; if (a.mode !== 'VIRTUAL' || role === 'admin') return '';
  const n = (a.files || []).length, live = a.status === 'APPROVED' && a.date === today();
  return `${live ? `<a class="btn sm" href="${joinUrl(a)}" target="_blank" rel="noopener noreferrer">Join video call</a>`
    : WAITING.includes(a.status) ? '<span class="meta">Video call opens on the day, after the doctor accepts</span>' : ''}<button class="btn ghost sm" data-act="docs" data-id="${a.id}">Documents${n ? ' (' + n + ')' : ''}</button>`; };
function docsPanel(a) {
  const u = me(), files = a.files || [], canEdit = u.role === 'patient' && WAITING.includes(a.status);
  return `<section class="panel docsp noprint"><div class="row" style="justify-content:space-between;align-items:center"><h3 style="margin:0">Past prescriptions and reports <span class="muted small">${esc(a.name)} · ${nice(a.date)}</span></h3>
    <button class="btn ghost sm" data-act="docsx">Close</button></div>
    ${files.length ? `<div class="files">${files.map(f => `<div class="file"><button class="thumb" data-act="openfile" data-id="${a.id}" data-f="${f.id}" aria-label="Open ${esc(f.name)}">${f.type === 'application/pdf' ? '<b>PDF</b>' : `<img src="${f.data}" alt="${esc(f.name)}">`}</button>
      <span class="small">${esc(f.name)}</span>${canEdit ? `<button class="btn danger sm" data-act="delfile" data-id="${a.id}" data-f="${f.id}">Remove</button>` : ''}</div>`).join('')}</div>`
      : `<p class="muted">${canEdit ? 'Nothing added yet.' : 'The patient has not added any document.'}</p>`}
    ${canEdit && files.length < MAXF ? `<label class="btn sm upl">Add photo or PDF<input type="file" id="upfile" accept="image/*,application/pdf" multiple></label>
      <p class="meta">Up to ${MAXF} files. Photos are shrunk automatically, a PDF can be up to 700 KB. The doctor reads them before the call.</p>` : ''}</section>`;
}
const docsFor = f => { const a = S.appts.find(x => x.id === U.docs && x.mode === 'VIRTUAL' && f(x)); return a ? docsPanel(a) : ''; };
const readFile = (file, max) => new Promise((ok, no) => { if (file.size > max) return no(new Error(`${file.name}: a PDF must be under ${Math.round(max / 1024)} KB.`));
  const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = () => no(new Error('Could not read this file.')); r.readAsDataURL(file); });
const shrink = file => new Promise((ok, no) => { const url = URL.createObjectURL(file), img = new Image();
  img.onload = () => { const k = Math.min(1, 1400 / Math.max(img.width, img.height)), c = document.createElement('canvas'); c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
    const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.drawImage(img, 0, 0, c.width, c.height); URL.revokeObjectURL(url); ok(c.toDataURL('image/jpeg', .72)); };
  img.onerror = () => { URL.revokeObjectURL(url); no(new Error(`${file.name}: could not open this photo.`)); }; img.src = url; });
async function addFiles(input) {
  const u = me(), a = S.appts.find(x => x.id === U.docs);
  if (!u || u.role !== 'patient' || !a || a.phone !== u.login || a.mode !== 'VIRTUAL' || !WAITING.includes(a.status)) return say('You cannot add documents here.', true);
  a.files = a.files || [];
  for (const file of [...input.files]) {
    if (a.files.length >= MAXF) { say(`You can add up to ${MAXF} files.`, true); break; }
    try {
      const data = file.type === 'application/pdf' ? await readFile(file, 700 * 1024) : /^image\//.test(file.type) ? await shrink(file) : null;
      if (!data) { say('Only photos and PDF files are allowed.', true); continue; }
      a.files.push({id: S.nextId++, name: file.name.slice(0, 40), type: file.type === 'application/pdf' ? 'application/pdf' : 'image/jpeg', at: Date.now(), data});
      try { localStorage.setItem(KEY, JSON.stringify(S)); } catch { a.files.pop(); say('Browser storage is full. Remove an old file and try again.', true); break; }
    } catch (err) { say(err.message || 'Could not read this file.', true); }
  }
  render();
}
function openFile(f) {                               // data URLs cannot be opened directly, so go through a temporary blob
  const bin = atob(f.data.split(',')[1]), arr = Uint8Array.from(bin, c => c.charCodeAt(0));
  const url = URL.createObjectURL(new Blob([arr], {type: f.type === 'application/pdf' ? 'application/pdf' : 'image/jpeg'}));
  window.open(url, '_blank', 'noopener'); setTimeout(() => URL.revokeObjectURL(url), 6e4);
}

/* ---------- pharmacy stock and medicine orders ---------- */
const money = n => '৳' + Math.round(n * 100) / 100;
const nm = s => String(s || '').toLowerCase().replace(/\b(tab|tabs|tablet|cap|caps|capsule|syp|syr|syrup|inj)\b\.?/g, ' ').replace(/[^a-z0-9+%. ]/g, ' ').replace(/\s+/g, ' ').replace(/(\d) (mg|mcg|g|ml|iu)\b/g, '$1$2').trim();   // 500 mg = 500mg
function findStock(m) {                              // match a prescribed medicine with the pharmacy stock list
  const a = nm(m.name), b = nm(m.name + ' ' + (m.dose || ''));
  const exact = S.stock.find(s => nm(s.name) === a || nm(s.name) === b); if (exact) return exact;
  const c = a.length >= 3 ? S.stock.filter(s => { const x = nm(s.name); return x.startsWith(a) || a.startsWith(x); }) : [];
  return c.length === 1 ? c[0] : undefined;          // two strengths of the same medicine: do not guess
}
function needQty(m) {                                // 1+1+1 for 5 days = 15 pieces
  const t = /^(\d)\+(\d)\+(\d)$/.exec((m.freq || '').trim()), d = /^(\d+)/.exec((m.days || '').trim());
  return t && d ? Math.min(999, (+t[1] + +t[2] + +t[3]) * +d[1]) || 1 : 1;
}
const deliveryFee = sub => S.shop.delivery > 0 && !(S.shop.freeOver > 0 && sub >= S.shop.freeOver) ? S.shop.delivery : 0;
const quote = (lines, mode) => { const sub = Math.round(lines.reduce((s, l) => s + l.st.price * l.qty, 0) * 100) / 100, fee = mode === 'DELIVERY' && lines.length ? deliveryFee(sub) : 0;
  return {sub, fee, total: Math.round((sub + fee) * 100) / 100}; };
const feeNote = () => S.shop.delivery > 0 ? `Delivery charge ${money(S.shop.delivery)}${S.shop.freeOver > 0 ? `, free above ${money(S.shop.freeOver)}` : ''}` : 'Delivery is free';
const avail = a => a.rx.meds.map((m, i) => { const st = findStock(m); return {i, m, st, need: needQty(m), ok: !!st && st.qty > 0}; });
const orderable = a => a.rx && avail(a).some(x => x.ok);
const totalHtml = (q, mode) => `Medicines <b>${money(q.sub)}</b> + ${mode === 'DELIVERY' ? 'delivery' : 'no delivery (pickup)'} <b>${money(q.fee)}</b> = total <b>${money(q.total)}</b>`;
function pharmBox(a) {
  const L = avail(a), ok = L.filter(x => x.ok); if (!L.length) return '';
  const lines = ok.map(x => ({st: x.st, qty: Math.min(x.need, x.st.qty)})), home = quote(lines, 'DELIVERY'), pick = quote(lines, 'PICKUP');
  return `<section class="panel pharm noprint"><h3 style="margin-top:0">Our pharmacy</h3><div class="tablewrap"><table><tr><th>Medicine</th><th>Stock</th><th class="num">Price</th></tr>
    ${L.map(x => { const q = x.ok ? Math.min(x.need, x.st.qty) : 0; return `<tr><td><b>${esc(x.m.name)}</b> ${esc(x.m.dose)}</td>
      <td>${!x.st ? '<span class="badge CANCELLED">Not sold here</span>' : !x.ok ? '<span class="badge CANCELLED">Out of stock</span>' : `<span class="badge COMPLETED">In stock</span>${x.st.qty < x.need ? `<div class="meta">Only ${x.st.qty} ${esc(x.st.unit)} left</div>` : ''}`}</td>
      <td class="num">${x.ok ? `${money(x.st.price)} / ${esc(x.st.unit)}<div class="meta">${q} × = ${money(x.st.price * q)}</div>` : '–'}</td></tr>`; }).join('')}</table></div>
    ${ok.length ? `<p class="otot">Home delivery: ${totalHtml(home, 'DELIVERY')}<br>Pick up at the pharmacy: <b>${money(pick.total)}</b></p>
      <p class="meta">${feeNote()}. The quantity comes from the dose and days, and you can change it when you order. You pay in cash.</p>`
      : '<p class="muted">None of these medicines is in our pharmacy stock right now.</p>'}</section>`;
}
const OLABEL = {NEW: 'Placed', CONFIRMED: 'Accepted', OUT: 'Out for delivery', READY: 'Ready for pickup', DELIVERED: 'Delivered', CANCELLED: 'Cancelled'};
const oOpen = o => ['NEW', 'CONFIRMED', 'OUT', 'READY'].includes(o.status);
const obadge = s => `<span class="badge ${{DELIVERED: 'COMPLETED', CANCELLED: 'CANCELLED', NEW: 'PENDING'}[s] || 'APPROVED'}">${OLABEL[s]}</span>`;
const oHow = m => [m.freq, m.meal, m.days].filter(Boolean).map(esc).join(' · ');
const oItems = o => o.items.map(m => `${esc(m.name)}${m.qty ? ' × ' + m.qty : ''}`).join(', ');
const oSum = o => o.total != null ? `Medicines ${money(o.sub)} + delivery ${money(o.fee)} = <b>${money(o.total)}</b>` : o.price ? `Total ${money(o.price)}` : 'Waiting for the price';
function readOrder(f, a) {                           // what the patient ticked and typed in the order form
  const mode = f.elements.mode.value === 'PICKUP' ? 'PICKUP' : 'DELIVERY', lines = [];
  [...new Set(new FormData(f).getAll('m').map(Number))].forEach(i => { const m = a.rx.meds[i], st = m && findStock(m); if (!st) return;
    lines.push({i, m, st, qty: Math.floor(Number((f.elements['q' + i] || {}).value)) || 0}); });
  return {mode, lines};
}
function updateOrderTotal(f) {
  const a = S.appts.find(x => x.id === U.ord), box = $('#otot'); if (!a || !box) return;
  const r = readOrder(f, a); box.innerHTML = r.lines.length ? totalHtml(quote(r.lines, r.mode), r.mode) : 'Choose at least one medicine.';
}
function orderForm(p) {
  const a = S.appts.find(x => x.id === U.ord && x.phone === p.login && x.rx && x.rx.meds.length); if (!a) return '';
  const d = doctor(a.doctorId), L = avail(a), start = quote(L.filter(x => x.ok).map(x => ({st: x.st, qty: Math.min(x.need, x.st.qty)})), 'DELIVERY');
  return `<form class="panel orderform noprint" data-form="order"><input type="hidden" name="id" value="${a.id}"><h3>Order medicines</h3>
    <p class="muted small">From the prescription of ${esc(d ? d.name : 'your doctor')} on ${nice(a.date)}. Only medicines in our pharmacy stock can be ordered.</p>
    <div class="ochecks">${L.map(x => x.ok ? `<div class="orow"><label class="check"><input type="checkbox" name="m" value="${x.i}" checked><span><b>${esc(x.m.name)}</b> ${esc(x.m.dose)}<small>${oHow(x.m)} · ${money(x.st.price)} per ${esc(x.st.unit)} · ${x.st.qty} in stock</small></span></label>
        <input class="qty" type="number" name="q${x.i}" min="1" max="${x.st.qty}" value="${Math.min(x.need, x.st.qty)}" aria-label="How many ${esc(x.st.unit)} of ${esc(x.m.name)}"></div>`
      : `<div class="orow"><div class="muted"><b>${esc(x.m.name)}</b> ${esc(x.m.dose)}<small>${x.st ? 'Out of stock' : 'Not sold at our pharmacy'}</small></div></div>`).join('')}</div>
    <div class="form" style="margin-top:12px"><label>How do you want it?<select name="mode"><option value="DELIVERY">Home delivery</option><option value="PICKUP">Pick up from the hospital pharmacy</option></select></label>
      <label class="wide">Delivery address (not needed for pickup)<textarea name="addr" rows="2" maxlength="160" placeholder="House, road, area">${esc(p.addr || '')}</textarea></label>
      <label class="wide">Note for the pharmacy (optional)<input name="note" maxlength="120"></label></div>
    <p class="otot" id="otot">${totalHtml(start, 'DELIVERY')}</p><p class="meta">${feeNote()}. You pay in cash when you receive or pick up the medicines.</p>
    <div class="acts"><button class="btn">Place order</button><button type="button" class="btn ghost" data-act="ordx">Cancel</button></div></form>`;
}
const myOrders = p => { const L = S.orders.filter(o => o.phone === p.login).sort((a, b) => b.at - a.at); if (!L.length) return '';
  return `<h2 class="block">My medicine orders</h2><div class="panel tablewrap"><table><tr><th>Order</th><th>Medicines</th><th>How</th><th>Status</th><th></th></tr>
    ${L.map(o => `<tr><td>#${o.id}<div class="meta">${nice(iso(new Date(o.at)))}</div></td><td>${oItems(o)}</td>
      <td>${o.mode === 'DELIVERY' ? `Home delivery<div class="meta">${esc(o.addr)}</div>` : 'Pick up at the pharmacy'}</td>
      <td>${obadge(o.status)}${o.status === 'CANCELLED' ? '' : `<div class="meta">${oSum(o)} · pay in cash</div>`}</td>
      <td>${['NEW', 'CONFIRMED'].includes(o.status) ? `<button class="btn danger sm" data-act="ostatus" data-id="${o.id}" data-s="CANCELLED">Cancel</button>` : ''}</td></tr>`).join('')}</table></div>`; };
const oBtn = (o, s, t, cls = '') => `<button class="btn ${cls} sm" data-act="ostatus" data-id="${o.id}" data-s="${s}">${t}</button>`;
const oActions = o => o.status === 'NEW' ? `<div class="acts">${oBtn(o, 'CONFIRMED', 'Accept order')}${oBtn(o, 'CANCELLED', 'Cancel', 'danger')}</div>`
  : o.status === 'CONFIRMED' ? `<div class="acts">${o.mode === 'DELIVERY' ? oBtn(o, 'OUT', 'Out for delivery') : oBtn(o, 'READY', 'Ready for pickup')}${oBtn(o, 'CANCELLED', 'Cancel', 'danger')}</div>`
  : ['OUT', 'READY'].includes(o.status) ? `<div class="acts">${oBtn(o, 'DELIVERED', 'Delivered ✓')}${oBtn(o, 'CANCELLED', 'Cancel', 'danger')}</div>` : '';
function ordersAdmin() {
  const L = S.orders.slice().sort((a, b) => oOpen(b) - oOpen(a) || b.at - a.at);
  return `<h1>Medicine orders</h1><p class="muted">Patients order from their typed prescription. The price comes from your stock list. Accept the order, then send it out or get it ready for pickup. Stock goes down when an order is placed and comes back if it is cancelled.</p>
    <div class="panel tablewrap"><table><tr><th>Order</th><th>Patient</th><th>Medicines</th><th>How</th><th>Status</th><th>Action</th></tr>
    ${L.map(o => `<tr><td>#${o.id}<div class="meta">${nice(iso(new Date(o.at)))} · ${hm(o.at)}</div></td><td>${esc(o.name)}<div class="meta">${esc(o.phone)}</div></td>
      <td><ul class="olist">${o.items.map(m => `<li>${esc(m.name)} ${esc(m.dose)}${m.qty ? ` <b>× ${m.qty}</b>` : ''}<small>${oHow(m)}</small></li>`).join('')}</ul>${o.note ? `<div class="meta">Note: ${esc(o.note)}</div>` : ''}</td>
      <td>${o.mode === 'DELIVERY' ? `Home delivery<div class="meta">${esc(o.addr)}</div>` : 'Pickup at the pharmacy'}</td><td>${obadge(o.status)}<div class="meta">${oSum(o)}</div></td><td>${oActions(o)}</td></tr>`).join('') || '<tr><td colspan="6">No orders yet.</td></tr>'}</table></div>`;
}
function stockAdmin() {
  const e = S.stock.find(s => s.id === U.stockEdit), x = e || {name: '', price: '', qty: '', unit: 'tablet'};
  const low = S.stock.filter(s => s.qty > 0 && s.qty <= 10).length, out = S.stock.filter(s => s.qty <= 0).length;
  return `<h1>Medicine inventory</h1><p class="muted">Add every medicine you keep in stock with its price and quantity. When a doctor prescribes it, the patient sees the price and can order it.</p>
    <form class="panel form" data-form="shop"><label>Delivery charge (৳)<input type="number" name="delivery" min="0" max="2000" value="${S.shop.delivery}" required></label>
      <label>Free delivery above (৳, 0 = never)<input type="number" name="freeOver" min="0" max="100000" value="${S.shop.freeOver}" required></label>
      <div class="wide"><button class="btn">Save delivery charge</button></div></form>
    <h2 class="block">${e ? 'Edit medicine' : 'Add a medicine to stock'}</h2>
    <form class="panel form" data-form="stock"><input type="hidden" name="id" value="${e ? e.id : ''}">
      <label class="wide">Medicine name and strength<input name="name" list="stocknames" required maxlength="60" placeholder="e.g. Paracetamol 500 mg" value="${esc(x.name)}"></label>
      <label>Price per unit (৳)<input type="number" name="price" step="0.01" min="0.01" max="100000" required value="${x.price}"></label>
      <label>Quantity in stock<input type="number" name="qty" min="0" max="1000000" required value="${x.qty}"></label>
      <label>Unit<input name="unit" maxlength="14" placeholder="tablet, capsule, bottle" value="${esc(x.unit)}"></label>
      <datalist id="stocknames">${COMMON.map(n => `<option value="${esc(n)}">`).join('')}</datalist>
      <div class="wide"><button class="btn">${e ? 'Save changes' : '+ Add to stock'}</button>${e ? ' <button type="button" class="btn ghost" data-act="stockcancel">Cancel</button>' : ''}</div></form>
    <h2 class="block">Stock (${S.stock.length} medicines${low ? ` · ${low} low` : ''}${out ? ` · ${out} out` : ''})</h2>
    <div class="panel tablewrap"><table><tr><th>Medicine</th><th class="num">Price</th><th class="num">In stock</th><th>Add stock</th><th></th></tr>
    ${S.stock.slice().sort((a, b) => a.name.localeCompare(b.name)).map(s => `<tr><td><b>${esc(s.name)}</b></td><td class="num"><form class="row inl price" data-form="reprice"><input type="hidden" name="id" value="${s.id}"><span class="cur">৳</span><input type="number" name="price" step="0.01" min="0.01" max="100000" value="${s.price}" required aria-label="Price of ${esc(s.name)}"><span class="muted small">/ ${esc(s.unit)}</span><button class="btn sm">Save</button></form></td>
      <td class="num">${s.qty} ${s.qty <= 0 ? '<span class="badge CANCELLED">Out</span>' : s.qty <= 10 ? '<span class="badge PENDING">Low</span>' : ''}</td>
      <td><form class="row inl" data-form="restock"><input type="hidden" name="id" value="${s.id}"><input type="number" name="add" min="1" max="1000000" placeholder="+ qty" required aria-label="Quantity to add"><button class="btn sm">Add</button></form></td>
      <td class="actions"><button class="btn ghost sm" data-act="stockedit" data-id="${s.id}">Edit</button> <button class="btn danger sm" data-act="stockdel" data-id="${s.id}">Remove</button></td></tr>`).join('') || '<tr><td colspan="5">No medicine in stock yet. Add your first one above.</td></tr>'}</table></div>`;
}

function payNow(a, method, trx) {
  if (!a.pay || a.pay.status !== 'DUE') return 'Nothing to pay for this appointment.';
  if (!WAITING.includes(a.status)) return 'This appointment is not active.';
  if (!PAY[method]) return 'Choose bKash or Nagad.';
  if (!/^[A-Za-z0-9]{6,20}$/.test(trx)) return 'Enter the transaction ID (6 to 20 letters or numbers) from your payment message.';
  if (S.appts.some(x => x.pay && x.pay.trx && x.pay.trx.toLowerCase() === trx.toLowerCase())) return 'This transaction ID was already used.';
  Object.assign(a.pay, {method, trx, status: 'SENT'}); return null;
}
const payBadge = a => { const p = a.pay; if (!p) return '';
  if (a.status === 'NOSHOW' && p.status === 'PAID') return `<span class=\"badge NOSHOW\">৳${p.amount} kept (no-show)</span>`;
  return {DUE: `<span class=\"badge PENDING\">Advance ৳${p.amount} due</span>`, SENT: `<span class=\"badge DONE\">৳${p.amount} being checked</span>`,
    PAID: `<span class=\"badge COMPLETED\">৳${p.amount} paid · ${p.method}</span>`, REFUND: `<span class=\"badge FULL\">Refund ৳${p.amount}</span>`}[p.status] || ''; };
const payForm = a => `<form class=\"payform\" data-form=\"pay\"><input type=\"hidden\" name=\"id\" value=\"${a.id}\">
  <p class=\"small\" style=\"margin:0\">Send <b>৳${a.pay.amount}</b> with Send Money, then enter the transaction ID.</p>
  <select name=\"method\" aria-label=\"Payment method\">${Object.entries(PAY).map(([k, v]) => `<option value=\"${k}\">${k} · ${v}</option>`).join('')}</select>
  <input name=\"trx\" required maxlength=\"20\" placeholder=\"Transaction ID\" autocomplete=\"off\">
  <div class=\"acts\"><button class=\"btn sm\">Submit</button><button type=\"button\" class=\"btn ghost sm\" data-act=\"payx\">Back</button></div></form>`;
/* yesterday and older: an accepted patient who never came is a no-show; an unanswered request is closed */
function markNoShows() {
  let n = 0;
  S.appts.forEach(a => { if (a.date >= today()) return;
    if (a.status === 'APPROVED') { a.status = 'NOSHOW'; notify(a.phone, `You missed your appointment on ${nice(a.date)}. The advance fee is not refunded.`); n++; }
    else if (a.status === 'PENDING') { a.status = 'CANCELLED'; n++; } });
  return n;
}
function remind() {                                  // one reminder the day before
  const t = addDays(today(), 1);
  S.appts.filter(a => a.date === t && WAITING.includes(a.status) && !a.reminded).forEach(a => { a.reminded = true; const d = doctor(a.doctorId);
    notify(a.phone, `Reminder: tomorrow you have serial ${a.serial} with ${d ? d.name : 'your doctor'}${d && d.time ? ' (' + d.time + ')' : ''}.`); });
}
function notesPanel(u) {
  const L = u ? S.notes.filter(n => n.login === u.login && !n.read).sort((a, b) => b.at - a.at) : []; if (!L.length) return '';
  return `<section class=\"panel inbox noprint\"><div class=\"row\" style=\"justify-content:space-between;align-items:center\">
    <h3 style=\"margin:0\"><span class=\"ping\"></span>${L.length} new message${L.length > 1 ? 's' : ''}</h3><button class=\"btn ghost sm\" data-act=\"notesread\">Mark all read</button></div>
    <ul class=\"inbox-list\">${L.map(n => `<li><div>${esc(n.text)}<div class=\"meta\">${nice(iso(new Date(n.at)))} · ${hm(n.at)}</div></div></li>`).join('')}</ul></section>`;
}

/* ---------- login ---------- */
const ROLE_INFO = {
  patient: {label:'Patient', who:'Phone number', note:'Book a doctor and follow your serial number.', demo:null},
  doctor:  {label:'Doctor',  who:'Username', note:'See your patient list and accept bookings.', demo:['dr.farhana', 'doctor123']},
  admin:   {label:'Admin',   who:'Username', note:'Manage doctors, patients and every appointment.', demo:['admin', 'admin123']}
};
function authTicket() {
  const d = S.doctors[0]; if (!d) return '';
  const i = dayInfo(d, today());
  return `<div class="stub" aria-hidden="true"><div class="stub-main"><div class="meta">Next serial today</div>
    <h3>${esc(d.name)}</h3><p class="meta">${esc(d.spec)}</p>
    <p class="meta">${esc(d.room || '')}</p>${d.time ? `<p class="meta">${esc(d.time)}</p>` : ''}</div>
    <div class="stub-no"><div class="meta">Serial</div><b>${i.next ?? '–'}</b></div></div>`;
}
const pwField = (label, auto, extra = '') => `<label>${label}<span class="pwbox"><input type="password" name="pw" required ${extra} autocomplete="${auto}">
  <button type="button" class="peek" data-act="peek" aria-label="Show password">Show</button></span></label>`;
function authStats() {
  const t = today(), booked = S.appts.filter(a => a.date === t && !FREED.includes(a.status)).length;
  const done = S.appts.filter(a => a.status === 'COMPLETED').length;
  return `<div class="auth-stats"><div><b>${S.doctors.length}</b><span>Doctors</span></div>
    <div><b>${booked}</b><span>Serials today</span></div><div><b>${done}</b><span>Visits completed</span></div></div>`;
}
function loginView() {
  const r = U.lrole, R = ROLE_INFO[r], reg = U.lmode === 'register' && r === 'patient';
  const tabs = Object.entries(ROLE_INFO).map(([k, v]) =>
    `<button type="button" role="tab" aria-selected="${k === r}" class="${k === r ? 'on' : ''}" data-act="lrole" data-r="${k}">${v.label}</button>`).join('');
  const form = reg
    ? `<form class="auth-form" data-form="register">
        <label>Full name<input name="name" required maxlength="60" autocomplete="name"></label>
        <label>Phone number<input name="login" required pattern="[0-9+ -]{6,20}" title="Phone number" inputmode="tel" autocomplete="tel"></label>
        ${pwField('Password (at least 4 characters)', 'new-password', 'minlength="4"')}
        <button class="btn lg">Create account</button></form>`
    : `<form class="auth-form" data-form="login">
        <label>${R.who}<input name="login" required autocomplete="username" ${r === 'patient' ? 'inputmode="tel" placeholder="e.g. 01712345678"' : ''}></label>
        ${pwField('Password', 'current-password')}
        <button class="btn lg">Log in as ${R.label.toLowerCase()}</button></form>`;
  const links = reg ? `Already registered? <a href="#" data-act="lmode" data-m="login">Log in</a>`
    : r === 'patient' ? `New patient? <a href="#" data-act="lmode" data-m="register">Create an account</a>`
    : `Doctor and admin accounts are created by the hospital admin. <a href="#" data-act="demo">Fill demo login</a>`;
  return `<section class="auth-shell">
    <aside class="auth-art"><i class="orb o1"></i><i class="orb o2"></i><i class="ring r1"></i><i class="ring r2"></i>
      <a class="auth-brand" href="#">City<span>Care</span> Hospital</a>
      <div class="auth-mid"><span class="live"><i></i>Live serial system</span>
        <h1>Get your serial before you leave home.</h1>
        <p>Pick a doctor, choose a date and see your number right away. No standing in line just to book.</p>
        <ol class="steps">
          <li><b>1</b><div><strong>Pick a doctor</strong><span>See visiting hours, room and fee.</span></div></li>
          <li><b>2</b><div><strong>Choose a date</strong><span>Book up to ${MAX_AHEAD} days ahead.</span></div></li>
          <li><b>3</b><div><strong>Get your serial</strong><span>Your number appears instantly.</span></div></li>
        </ol>${authStats()}</div>
      ${authTicket()}</aside>
    <div class="auth-side"><div class="auth-card">
      <h2>${reg ? 'Create your patient account' : 'Welcome back'}</h2>
      <p class="muted" style="margin:0">${reg ? 'It takes less than a minute.' : 'Choose who you are, then log in.'}</p>
      ${reg ? '' : `<div class="seg" role="tablist" aria-label="Log in as">${tabs}</div><p class="muted small" style="margin:0">${R.note}</p>`}
      ${form}
      <p class="auth-links muted">${links}</p>
      <p class="small muted" style="margin-top:28px"><a href="#" data-act="resetdemo" style="color:inherit">Reset demo data</a></p>
    </div></div></section>`;
}

/* ---------- patient ---------- */
function ticket(p) {
  const a = S.appts.find(x => x.id === U.last && x.phone === p.login), d = a && doctor(a.doctorId);
  if (!a || !d) return '';
  return `<div class="panel ticket s-${a.status}"><div class="row" style="justify-content:space-between;align-items:start">
    <div><h3>Latest appointment ${badge(a.status)}</h3><p style="margin:.2em 0"><b>${esc(d.name)}</b>, ${esc(d.spec)}</p>
    <p class="meta">${nice(a.date)} · ${esc(d.room || '')} · ${esc(d.time || '')}</p>${a.from ? `<p class="meta">Moved from ${nice(a.from)}</p>` : ''}
    <p style="margin:.6em 0 0">${MSG[a.status]}</p>${payBadge(a)}${queueHtml(a)}</div>
    <div class="right"><div class="meta">Serial</div><div class="serial">${a.serial ?? '–'}</div>
    ${WAITING.includes(a.status) ? `<button class="btn ghost sm" data-act="slip" data-id="${a.id}">Print slip</button><br>` : ''}
    <a href="#" class="small" data-act="hide">Hide</a></div></div></div>`;
}
function rowActs(a) {
  if (U.resch === a.id) return `<form class="row inl" data-form="resched"><input type="hidden" name="id" value="${a.id}">
    <input type="date" name="date" min="${today()}" max="${addDays(today(), MAX_AHEAD)}" required aria-label="New date">
    <button class="btn sm">Move</button><button type="button" class="btn ghost sm" data-act="reschx">Back</button></form>`;
  if (U.pay === a.id && a.pay) return payForm(a);
  if (WAITING.includes(a.status)) return `<div class="acts">${vBtns(a)}${rxBtn(a)}${a.pay && a.pay.status === 'DUE' ? `<button class="btn sm" data-act="pay" data-id="${a.id}">Pay ৳${a.pay.amount}</button>` : ''}
    <button class="btn ghost sm" data-act="slip" data-id="${a.id}">Print slip</button>
    <button class="btn ghost sm" data-act="resch" data-id="${a.id}">Reschedule</button>
    <button class="btn danger sm" data-act="cancel" data-id="${a.id}">Cancel</button></div>`;
  if (a.status === 'COMPLETED') return `<div class="acts">${rxBtn(a)}` + (a.rating ? `<span class="stars" title="Your rating">${'★'.repeat(a.rating)}${'☆'.repeat(5 - a.rating)}</span>`
    : `<span class="rate">Rate this visit ${[1, 2, 3, 4, 5].map(n => `<button class="star" data-act="rate" data-id="${a.id}" data-n="${n}" aria-label="${n} star">★</button>`).join('')}</span>`) + '</div>';
  return rxBtn(a) ? `<div class="acts">${rxBtn(a)}</div>` : '';
}
const BLOOD = ['', 'A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-'];
function profilePanel(p) {
  const bits = [p.age ? p.age + ' yrs' : '', p.gender || '', p.blood || ''].filter(Boolean);
  return `<details class="panel profile"><summary>Profile <span class="muted small">· ${bits.length ? esc(bits.join(' · ')) : 'add age and blood group so your doctor knows'}</span></summary>
    <form class="form" data-form="profile"><label>Age<input type="number" name="age" min="0" max="120" value="${esc(p.age ?? '')}"></label>
      ${sel('gender', 'Gender', ['', 'Male', 'Female', 'Other'], p.gender)}${sel('blood', 'Blood group', BLOOD, p.blood)}
      <label class="wide">Allergies or health notes<input name="note" maxlength="120" value="${esc(p.note || '')}" placeholder="e.g. allergic to penicillin"></label>
      <div class="wide"><button class="btn sm">Save profile</button></div></form></details>`;
}
function patientView(p, admin) {
  if (!p) return '<p class="muted">No patient accounts yet. Patients create their own account on the login page.</p>';
  const mine = S.appts.filter(a => a.phone === p.login).sort((a, b) => b.date.localeCompare(a.date) || b.id - a.id);
  return `<h1>${admin ? 'Book for a patient' : 'Book a doctor'}</h1>
    ${admin ? `<div class="row">${select('asPatient', 'Patient', S.users.filter(u => u.role === 'patient').map(u => [u.id, u.name + ' (' + u.login + ')']), p.id)}</div>`
      : `<p class="muted">Welcome, <b>${esc(p.name)}</b> (${esc(p.login)})</p>`}${admin ? '' : notesPanel(p)}${profilePanel(p)}${ticket(p)}${admin ? '' : docsFor(x => x.phone === p.login)}
    <div class="row block" style="margin-top:20px">${dateField(U.date)}
      <label>Search<input id="q" value="${esc(U.q)}" placeholder="Name or specialty"></label></div>
    <div class="grid block" id="list" style="margin-top:20px">${doctorCards()}</div>
    ${rxShow(p)}${admin ? '' : orderForm(p)}<h2 class="block">${admin ? 'Appointments of this patient' : 'My appointments'}</h2>${mine.length ? `<div class="panel tablewrap"><table>
      <tr><th>Date</th><th>Doctor</th><th>Serial</th><th>Status</th><th></th></tr>
      ${mine.map(a => { const d = doctor(a.doctorId); return `<tr><td>${nice(a.date)}${a.from ? `<div class="meta">Moved from ${nice(a.from)}</div>` : ''}</td><td>${esc(d ? d.name : 'Removed')}${modeTag(a)}</td>
        <td>${a.serial ?? '–'}</td><td>${badge(a.status)} ${payBadge(a)}<div class="meta">${MSG[a.status]}</div>${queueHtml(a)}</td><td>${rowActs(a)}</td></tr>`; }).join('')}
      </table></div>` : '<p class="muted">No appointments yet.</p>'}${admin ? '' : myOrders(p)}`;
}
const nowServing = d => { const s = U.date === today() && serving(d.id, U.date);
  return s && !dayInfo(d, U.date).off ? `<p class="small" style="margin:8px 0 0">Now serving: <b>${s}</b></p>` : ''; };
function printSlip(a) {
  const d = doctor(a.doctorId); if (!d) return;
  const el = document.createElement('div'); el.id = 'slip';
  el.innerHTML = `<div class="slip-card"><div class="slip-head"><b>CityCare Hospital</b><span>Appointment slip</span></div>
    <div class="slip-no"><span>Serial number</span><b>${a.serial}</b></div>
    <dl><dt>Patient</dt><dd>${esc(a.name)} (${esc(a.phone)})</dd><dt>Doctor</dt><dd>${esc(d.name)}, ${esc(d.spec)}</dd>
    <dt>Date</dt><dd>${nice(a.date)}</dd><dt>Visiting hours</dt><dd>${esc(d.time || '–')}</dd><dt>${a.mode === 'VIRTUAL' ? 'Type' : 'Room'}</dt><dd>${a.mode === 'VIRTUAL' ? 'Online video consultation' : esc(d.room || '–')}</dd>
    <dt>Fee</dt><dd>৳${a.mode === 'VIRTUAL' ? vfee(d) : d.fee}</dd><dt>Status</dt><dd>${LABEL[a.status]}</dd><dt>Reference</dt><dd>#${a.id}</dd></dl>
    <p class="slip-note">Please arrive 15 minutes early and show this slip at the desk.<br>Printed ${new Date().toLocaleString('en-GB')}</p></div>`;
  document.body.appendChild(el); document.body.classList.add('slipmode');
  const done = () => { document.body.classList.remove('slipmode'); el.remove(); window.removeEventListener('afterprint', done); };
  window.addEventListener('afterprint', done); window.print(); setTimeout(done, 3000);
}
function doctorCards() {
  const q = U.q.trim().toLowerCase();
  const docs = S.doctors.filter(d => !q || (d.name + ' ' + d.spec).toLowerCase().includes(q));
  if (!docs.length) return '<p class="muted">No doctor found.</p>';
  return docs.map(d => {
    const i = dayInfo(d, U.date);
    const chips = i.off ? '' : `<div class="chips">${Array.from({length: Math.min(i.limit, 60)}, (_, k) => k + 1)
      .map(n => `<span style="--i:${n}" class="chip ${i.taken.has(n) ? 'taken' : ''} ${n === i.next ? 'next' : ''}">${n}</span>`).join('')}</div>`;
    const status = i.off ? `<span class="badge FULL">${i.weekOff ? 'Does not sit on ' + WD[wd(U.date)] : 'Not available'}</span>`
      : i.full ? '<span class="badge FULL">Full</span>' : `<b>${i.left}</b> of ${i.limit} serials left`;
    const act = i.off ? '' : i.full
      ? `<button class="btn ghost sm" data-act="nextday">See next day →</button>`
      : `<div class="acts" style="margin-top:10px"><button class="btn sm" data-act="book" data-id="${d.id}" data-mode="OFFLINE">${d.virtual ? 'In person · serial ' : 'Get serial '}${i.next}</button>${d.virtual ? `<button class="btn ghost sm" data-act="book" data-id="${d.id}" data-mode="VIRTUAL">Online · ৳${vfee(d)}</button>` : ''}</div>`;
    return `<article class="panel card"><h3>${esc(d.name)}</h3><p class="muted small" style="margin:0">${esc(d.spec)} · ৳${d.fee} per visit${d.virtual ? ` · <span class="vtag">Online ৳${vfee(d)}</span>` : ''}</p>
      ${details(d)}${nowServing(d)}<div class="bar ${i.full ? 'full' : ''}"><i style="width:${i.pct}%"></i></div><div class="small">${status}</div>${chips}${act}</article>`;
  }).join('');
}

/* ---------- doctor ---------- */
function pinfo(phone) {
  const p = S.users.find(u => u.role === 'patient' && u.login === phone); if (!p) return '';
  const bits = [p.age ? p.age + ' yrs' : '', p.gender || '', p.blood || ''].filter(Boolean);
  return bits.length ? `<div class="meta">${esc(bits.join(' · '))}</div>` : '';
}
function histPanel(d, admin) {
  if (!U.hist) return '';
  const p = S.users.find(u => u.role === 'patient' && u.login === U.hist);
  const rows = S.appts.filter(a => a.phone === U.hist && (admin || a.doctorId === d.id)).sort((a, b) => b.date.localeCompare(a.date) || b.id - a.id);
  if (!p || !rows.length) return '';
  return `<section class="panel hist noprint"><div class="row" style="justify-content:space-between;align-items:start"><div>
    <h3>${esc(p.name)} <span class="muted small">${esc(p.login)}</span></h3>${pinfo(p.login)}
    ${p.note ? `<p class="allergy">Health notes: ${esc(p.note)}</p>` : ''}</div><a href="#" data-act="hist" data-p="${esc(p.login)}">Close</a></div>
    <table><tr><th>Date</th>${admin ? '<th>Doctor</th>' : ''}<th>Serial</th><th>Status</th></tr>
    ${rows.map(a => { const x = doctor(a.doctorId); return `<tr><td>${nice(a.date)}</td>${admin ? `<td>${esc(x ? x.name : 'Removed')}</td>` : ''}<td>${a.serial ?? '–'}</td><td>${badge(a.status)}</td></tr>`; }).join('')}</table>
    <p class="meta" style="margin:10px 0 0">Past visits are kept for ${RETAIN} days only.</p></section>`;
}
function doctorView(d, admin) {
  if (!d) return '<p class="muted">No doctor selected.</p>';
  const i = dayInfo(d, U.date), rows = [], list = active(d.id, U.date), isToday = U.date === today(), sv = isToday ? serving(d.id, U.date) : 0;
  for (let n = 1; n <= i.limit; n++) {
    const a = list.find(x => x.serial === n);
    rows.push(a ? `<tr class="${a.status === 'DONE' ? 'row-done' : ''} ${n === sv ? 'now' : ''}"><td><b>${n}</b></td>
      <td><a href="#" data-act="hist" data-p="${esc(a.phone)}">${esc(a.name)}</a>${pinfo(a.phone)}</td><td>${esc(a.phone)}</td><td>${badge(a.status)} ${modeTag(a)} ${payBadge(a)}</td><td>${statusBtns(a)}</td></tr>`
      : `<tr class="free"><td>${n}</td><td colspan="4">free</td></tr>`);
  }
  const overrides = Object.keys(S.schedules).filter(k => k.startsWith(d.id + '|') && k.split('|')[1] >= today()).sort();
  const waiting = list.filter(a => a.status === 'PENDING').length;
  return `${admin ? `<div class="row" style="margin-bottom:18px">${select('docSel', 'Doctor', S.doctors.map(x => [x.id, x.name]), d.id)}</div>` : ''}
    <h1>${esc(d.name)}</h1><p class="muted" style="margin:0">${esc(d.spec)} · ৳${d.fee} per visit · normal limit: <b>${d.limit}</b> patients per day</p>${details(d)}
    ${admin ? '' : notesPanel(me())}
    ${admin ? '' : '<p class="hint">After you see a patient press <b>Done ✓</b>. The hospital admin is notified at once and confirms the visit as complete.<br>You can <b>Accept</b> without the advance fee, or press <b>Cash received</b> if the patient paid you directly.<br>After you accept, press <b>Write Rx</b> to type the prescription. The patient can read and print it.</p>'}
    ${admin ? '' : rxForm(d) + rxShowDoc(d) + docsFor(x => x.doctorId === d.id)}
    ${isToday && !i.off ? `<div class="panel serving"><div><div class="meta">Now serving</div><div class="big">${sv || '–'}</div></div>
      <div><button class="btn" data-act="callnext">Call next patient</button> ${sv ? '<button class="btn ghost sm" data-act="servreset">Reset</button>' : ''}
      <div class="meta" style="margin-top:6px">Patients see this number live on their own page.</div></div></div>` : ''}
    <div class="grid" style="margin-top:16px">
      <form class="panel row" data-form="default"><label>How many patients per day (normal)
        <input type="number" name="limit" min="1" max="${MAX_LIMIT}" value="${d.limit}" required></label><button class="btn sm">Save</button></form>
      <form class="panel row" data-form="day"><label>Special day<input type="date" name="date" min="${today()}" value="${U.date}" required></label>
        <label>Patients (0 = off)<input type="number" name="limit" min="0" max="${MAX_LIMIT}" value="${i.limit}" required></label>
        <button class="btn sm">Set</button></form>
      <form class="panel" data-form="week"><b>Days I sit</b><div class="days">${WORDER.map(n =>
        `<label class="day"><input type="checkbox" name="d" value="${n}" ${!d.days || d.days.includes(n) ? 'checked' : ''}>${WD[n]}</label>`).join('')}</div>
        <button class="btn sm">Save days</button></form>
      <form class="panel row" data-form="virt"><label class="day"><input type="checkbox" name="virtual" ${d.virtual ? 'checked' : ''}>I take online (video) consultations${d.virtual ? ` · ৳${vfee(d)}` : ''}</label><button class="btn sm">Save</button></form></div>
    ${overrides.length ? `<p class="small muted" style="margin-top:14px">Special days: ${overrides.map(k => { const dt = k.split('|')[1];
      return `<span class="badge PENDING">${nice(dt)}: ${S.schedules[k] || 'off'} <a href="#" data-act="rmday" data-k="${k}">✕</a></span>`; }).join(' ')}</p>` : ''}
    <div class="row block" style="margin-top:28px">${dateField(U.date)}
      <p class="muted" style="margin:0">${i.off ? (i.weekOff ? 'You do not sit on ' + WD[wd(U.date)] : 'Day off') : `${i.taken.size} booked · ${waiting} waiting for your answer · ${list.filter(a => a.status === 'DONE').length} sent to admin · ${i.left} serials left of ${i.limit}`}</p></div>
    ${histPanel(d, admin)}
    <div class="panel tablewrap" style="margin-top:14px">${i.off ? '<p style="padding:20px;margin:0">No patients on this date.</p>'
      : `<table><tr><th>Serial</th><th>Patient</th><th>Phone</th><th>Status</th><th></th></tr>${rows.join('')}</table>`}</div>`;
}

/* ---------- retention: keep 30 days, warn 7 days before, then delete ---------- */
const dnum = s => { const [y, m, d] = s.split('-').map(Number); return Math.round(Date.UTC(y, m - 1, d) / 864e5); };
const daysLeft = a => dnum(a.date) + RETAIN - dnum(today());
const expired = a => daysLeft(a) < 0;
const expiring = a => { const l = daysLeft(a); return l >= 0 && l <= WARN_DAYS; };
function purge() {
  S.orders = (S.orders || []).filter(o => oOpen(o) || o.at > Date.now() - RETAIN * 864e5);
  const n = S.appts.length; S.appts = S.appts.filter(a => !expired(a)); const r = n - S.appts.length;
  Object.keys(S.serving || {}).forEach(k => { if (k.split('|')[1] < addDays(today(), -RETAIN)) delete S.serving[k]; });
  if (r) { S.meta = S.meta || {purged: 0}; S.meta.purged = (S.meta.purged || 0) + r; S.meta.last = today(); }
  return r;
}
const RF = {rfrom:'rf', rto:'rt', rdoc:'rdoc', rst:'rst'};
const hm = t => new Date(t).toLocaleTimeString('en-GB', {hour:'2-digit', minute:'2-digit'});
const doneList = () => S.appts.filter(a => a.status === 'DONE').sort((a, b) => (a.doneAt || 0) - (b.doneAt || 0));

/* doctor pressed Done: it lands here for the admin to confirm */
function inbox() {
  const L = doneList(); if (!L.length) return '';
  return `<section class="panel inbox noprint"><div class="row" style="justify-content:space-between;align-items:center">
    <h3 style="margin:0"><span class="ping"></span>${L.length} visit${L.length > 1 ? 's' : ''} marked done by doctors</h3>
    ${L.length > 1 ? '<button class="btn sm" data-act="confirmall">Confirm all</button>' : ''}</div>
    <ul class="inbox-list">${L.map(a => { const d = doctor(a.doctorId); return `<li><div><b>${esc(d ? d.name : 'Doctor')}</b> finished serial <b>${a.serial}</b> · ${esc(a.name)}
      <div class="meta">${nice(a.date)}${a.doneAt ? ' · ' + hm(a.doneAt) : ''}</div></div>
      <button class="btn sm" data-act="status" data-id="${a.id}" data-s="COMPLETED">Confirm complete</button></li>`; }).join('')}</ul></section>`;
}
function warnBanner() {
  const n = S.appts.filter(expiring).length;
  if (!n || U.tab === 'records') return '';
  return `<section class="panel warn noprint"><div><b>${n} record${n > 1 ? 's' : ''}</b> will be deleted within ${WARN_DAYS} days (records are kept ${RETAIN} days). Save a PDF copy first.</div>
    <button class="btn sm" data-act="printsoon">Open PDF report</button></section>`;
}
function recordsView() {
  const from = U.rf || addDays(today(), -RETAIN), to = U.rt || today();
  const rows = S.appts.filter(a => a.date >= from && a.date <= to && (!U.rdoc || a.doctorId === Number(U.rdoc)) && (!U.rst || a.status === U.rst))
    .sort((a, b) => a.date.localeCompare(b.date) || a.doctorId - b.doctorId || (a.serial ?? 999) - (b.serial ?? 999));
  const cnt = s => rows.filter(a => a.status === s).length, dn = U.rdoc && doctor(U.rdoc);
  const stOpts = [['', 'All statuses'], ...Object.entries(LABEL)];
  const meta = S.meta || {};
  return `<div class="noprint"><h1>Records &amp; PDF</h1>
    <p class="muted">Every appointment is kept for <b>${RETAIN} days</b> after its date and is then deleted automatically. Print it or save it as PDF before that.</p>
    <div class="stats"><div class="panel stat"><b>${S.appts.length}</b>Records stored</div>
      <div class="panel stat"><b>${S.appts.filter(expiring).length}</b>Deleted within ${WARN_DAYS} days</div>
      <div class="panel stat"><b>${meta.purged || 0}</b>Auto-deleted so far</div></div>
    <div class="panel"><div class="row">
      <label>From<input type="date" id="rfrom" value="${from}"></label><label>To<input type="date" id="rto" value="${to}"></label>
      ${select('rdoc', 'Doctor', [['', 'All doctors'], ...S.doctors.map(d => [d.id, d.name])], U.rdoc || '')}
      <label>Status<select id="rst">${stOpts.map(([v, t]) => `<option value="${v}" ${v === U.rst ? 'selected' : ''}>${esc(t)}</option>`).join('')}</select></label>
      <button class="btn" data-act="print">Print / Save as PDF</button></div>
      <p class="small muted" style="margin:12px 0 0">In the print window choose <b>Save as PDF</b> as the destination.
      ${meta.last ? `Last cleanup: ${nice(meta.last)}.` : 'No cleanup has run yet.'}</p></div></div>
    <section class="report"><div class="printonly rep-head"><h2>CityCare Hospital · Appointment records</h2>
      <p>${nice(from)} to ${nice(to)} · ${dn ? esc(dn.name) : 'All doctors'} · ${U.rst ? LABEL[U.rst] : 'All statuses'}<br>Printed on ${new Date().toLocaleString('en-GB')}</p></div>
      <h2 class="noprint block">Report preview</h2>
      <p class="small muted rep-sum">${rows.length} records · ${cnt('COMPLETED')} completed · ${cnt('DONE')} awaiting admin · ${cnt('CANCELLED') + cnt('REJECTED')} cancelled or rejected</p>
      <div class="panel tablewrap"><table><tr><th>Date</th><th>Doctor</th><th>Serial</th><th>Patient</th><th>Phone</th><th>Status</th><th>Kept until</th></tr>
      ${rows.map(a => { const d = doctor(a.doctorId), l = daysLeft(a); return `<tr><td>${nice(a.date)}</td><td>${esc(d ? d.name : 'Removed')}</td><td>${a.serial ?? '–'}</td>
        <td>${esc(a.name)}</td><td>${esc(a.phone)}</td><td>${badge(a.status)}</td>
        <td class="${l <= WARN_DAYS ? 'soon' : ''}">${nice(addDays(a.date, RETAIN))}${l <= WARN_DAYS ? ` (${l} day${l === 1 ? '' : 's'} left)` : ''}</td></tr>`; }).join('')
        || '<tr><td colspan="7">No records in this range.</td></tr>'}</table></div></section>`;
}

/* ---------- admin ---------- */
const TABS = [['appts','Appointments'], ['stats','Dashboard'], ['orders','Medicine orders'], ['stock','Medicine inventory'], ['doctors','Doctors'], ['patients','Patients'], ['doc','Doctor dashboard'], ['book','Book for patient'], ['records','Records & PDF']];
function spark() {                                  // bookings for the next 7 days
  const days = Array.from({length: 7}, (_, k) => addDays(today(), k)), c = days.map(dt => S.appts.filter(a => a.date === dt && !FREED.includes(a.status)).length), mx = Math.max(1, ...c);
  return `<div class="panel noprint" style="margin-bottom:20px"><h3 style="margin:0">Bookings, next 7 days</h3><div class="spark">${days.map((dt, k) =>
    `<div><b>${c[k]}</b><i style="height:${Math.round(c[k] / mx * 70)}px"></i><span>${k ? WD[wd(dt)] : 'Today'}</span></div>`).join('')}</div></div>`;
}
function adminView() {
  const nDone = S.appts.filter(a => a.status === 'DONE').length, nNew = S.orders.filter(o => o.status === 'NEW').length;
  const tabs = `<div class="tabs" role="tablist">${TABS.map(([k, t]) =>
    `<button role="tab" class="${U.tab === k ? 'on' : ''}" data-act="tab" data-t="${k}">${t}${(k === 'appts' && nDone) || (k === 'orders' && nNew) ? `<em class="count">${k === 'appts' ? nDone : nNew}</em>` : ''}</button>`).join('')}</div>` + warnBanner() + inbox();
  const patients = S.users.filter(u => u.role === 'patient');
  if (U.tab === 'stats') return tabs + statsView();
  if (U.tab === 'orders') return tabs + ordersAdmin();
  if (U.tab === 'stock') return tabs + stockAdmin();
  if (U.tab === 'doctors') return tabs + doctorsAdmin();
  if (U.tab === 'records') return tabs + recordsView();
  if (U.tab === 'doc') return tabs + doctorView(doctor(U.doctorId) || S.doctors[0], true);
  if (U.tab === 'book') return tabs + patientView(S.users.find(u => u.id === U.asPatient) || patients[0], true);
  if (U.tab === 'patients') return tabs + `<h1>Patients (${patients.length})</h1><div class="panel tablewrap"><table>
    <tr><th>Name</th><th>Phone</th><th>Profile</th><th>Appointments</th><th>Upcoming</th></tr>${patients.map(p => {
      const all = S.appts.filter(a => a.phone === p.login);
      return `<tr><td>${esc(p.name)}</td><td>${esc(p.login)}</td><td class="small">${esc([p.age ? p.age + ' yrs' : '', p.gender || '', p.blood || ''].filter(Boolean).join(' · ') || '–')}</td><td>${all.length}</td>
        <td>${all.filter(a => a.date >= today() && !FREED.includes(a.status) && !['COMPLETED', 'DONE'].includes(a.status)).length}</td></tr>`; }).join('')
      || '<tr><td colspan="5">No patients have registered yet.</td></tr>'}</table></div>`;
  const day = S.appts.filter(a => a.date === U.date).sort((a, b) => a.doctorId - b.doctorId || (a.serial ?? 999) - (b.serial ?? 999));
  const live = day.filter(a => !FREED.includes(a.status));
  return tabs + `<h1>All appointments</h1><div class="stats">
    <div class="panel stat"><b>${S.doctors.length}</b>Doctors</div><div class="panel stat"><b>${patients.length}</b>Patients</div>
    <div class="panel stat"><b>${live.length}</b>Booked on ${nice(U.date)}</div>
    <div class="panel stat"><b>${live.filter(a => a.status === 'PENDING').length}</b>Waiting for a doctor</div>
    <div class="panel stat"><b>${nDone}</b>Awaiting your confirm</div></div>
    ${spark()}
    <div class="row">${dateField(U.date)}</div>
    <div class="panel tablewrap" style="margin-top:14px"><table><tr><th>Doctor</th><th>Serial</th><th>Patient</th><th>Phone</th><th>Status</th><th>Advance fee</th><th></th></tr>
    ${day.map(a => { const d = doctor(a.doctorId); return `<tr class="${a.status === 'DONE' ? 'row-done' : ''}"><td>${esc(d ? d.name : 'Removed')}</td><td>${a.serial ?? '–'}</td><td>${esc(a.name)}</td>
      <td>${esc(a.phone)}</td><td>${badge(a.status)} ${modeTag(a)}</td><td>${payBadge(a)}${a.pay && a.pay.status === 'SENT' ? `<div class="meta">${a.pay.method} · ${esc(a.pay.trx)}</div><div class="acts"><button class="btn sm" data-act="verify" data-id="${a.id}">Verify</button><button class="btn danger sm" data-act="payrej" data-id="${a.id}">Wrong ID</button></div>` : ''}</td><td>${statusBtns(a)}</td></tr>`; }).join('') || '<tr><td colspan="7">No appointments on this date.</td></tr>'}</table></div>`;
}
const hbars = (obj, extra = {}) => { const e = Object.entries(obj).sort((a, b) => b[1] - a[1]), mx = Math.max(1, ...e.map(x => x[1]));
  return e.length ? `<div class="hbars">${e.map(([k, v]) => `<div class="hb"><span>${esc(k)}</span><span class="ht"><i style="width:${v / mx * 100}%"></i></span><b>${v}</b>${extra[k] ? `<em>${extra[k]}</em>` : ''}</div>`).join('')}</div>` : '<p class="muted">No data in this period.</p>'; };
function statsView() {
  const N = U.range, days = Array.from({length: N}, (_, k) => addDays(today(), k - N + 1));
  const rows = S.appts.filter(a => a.date >= days[0] && a.date <= today() && !FREED.includes(a.status));
  const by = f => rows.reduce((m, a) => (m[f(a)] = (m[f(a)] || 0) + 1, m), {}), SEEN = ['COMPLETED', 'DONE'];
  const perDay = by(a => a.date), perDoc = by(a => (doctor(a.doctorId) || {name: 'Removed'}).name), perDept = by(a => (doctor(a.doctorId) || {spec: 'Removed'}).spec);
  const ns = rows.filter(a => a.status === 'NOSHOW').length, seen = rows.filter(a => SEEN.includes(a.status)).length, rate = ns + seen ? Math.round(ns * 100 / (ns + seen)) : 0;
  const paid = rows.filter(a => a.pay && a.pay.status === 'PAID').reduce((s, a) => s + a.pay.amount, 0), nsr = {}, mx = Math.max(1, ...days.map(d => perDay[d] || 0));
  S.doctors.forEach(d => { const r = rows.filter(a => a.doctorId === d.id), n = r.filter(a => a.status === 'NOSHOW').length, s = r.filter(a => SEEN.includes(a.status)).length;
    if (n + s) nsr[d.name] = Math.round(n * 100 / (n + s)) + '% no-show'; });
  return `<h1>Dashboard</h1><div class="row">${select('range', 'Period', [[7, 'Last 7 days'], [14, 'Last 14 days'], [30, 'Last 30 days']], N)}</div>
    <div class="stats" style="margin-top:16px"><div class="panel stat"><b>${rows.length}</b>Appointments</div><div class="panel stat"><b>${seen}</b>Patients seen</div>
      <div class="panel stat"><b>${ns}</b>No-shows</div><div class="panel stat"><b>${rate}%</b>No-show rate</div><div class="panel stat"><b>৳${paid}</b>Advance collected</div></div>
    <div class="panel"><h3 style="margin:0">Patients per day</h3><div class="spark">${days.map(d => `<div><b>${perDay[d] || 0}</b><i style="height:${Math.round((perDay[d] || 0) / mx * 70)}px"></i><span>${+d.slice(8)}</span></div>`).join('')}</div></div>
    <div class="grid block"><div class="panel"><h3>By doctor</h3>${hbars(perDoc, nsr)}</div><div class="panel"><h3>By department</h3>${hbars(perDept)}</div></div>
    <p class="small muted">No-show rate = no-shows ÷ (patients seen + no-shows). Cancelled and rejected bookings are not counted.</p>`;
}
function doctorsAdmin() {
  const e = doctor(U.editId), eu = e && S.users.find(u => u.doctorId === e.id);
  const x = e || {name:'', spec:'', degree:'', exp:'', room:'', time:'', fee:500, limit:20, virtual:false, vfee:'', about:''};
  const f = (label, name, val, extra = '') => `<label>${label}<input name="${name}" value="${esc(val)}" ${extra}></label>`;
  return `<h1>Doctors</h1>
    <p class="muted">Add a doctor with full details and a login. You decide how many patients each doctor sees per day, and the doctor can change it later too.</p>
    <form class="panel form" data-form="doc"><input type="hidden" name="id" value="${x.id || ''}">
      ${f('Name', 'name', x.name, 'required maxlength="60" placeholder="Dr. ..."')}${f('Specialty', 'spec', x.spec, 'required maxlength="40"')}
      ${f('Degrees', 'degree', x.degree, 'maxlength="80" placeholder="MBBS, FCPS"')}${f('Experience (years)', 'exp', x.exp, 'type="number" min="0" max="70"')}
      ${f('Room / chamber', 'room', x.room, 'maxlength="60"')}${f('Visiting hours', 'time', x.time, 'maxlength="40" placeholder="5:00 PM to 9:00 PM"')}
      ${f('Fee (৳)', 'fee', x.fee, 'type="number" min="0" required')}${f('Patients per day (set manually)', 'limit', x.limit, `type="number" min="1" max="${MAX_LIMIT}" required`)}
      ${f('Online fee (৳)', 'vfee', x.vfee || '', 'type="number" min="0" placeholder="for video visits"')}<label class="check"><input type="checkbox" name="virtual" ${x.virtual ? 'checked' : ''}><span>Takes online (video) consultations</span></label>
      ${f('Doctor login username', 'login', eu ? eu.login : '', 'required maxlength="30" autocomplete="off"')}
      <label>Doctor password${e ? ' (leave empty to keep)' : ''}<input type="password" name="pw" ${e ? '' : 'required'} minlength="4" autocomplete="new-password"></label>
      <label class="wide">About<textarea name="about" rows="2" maxlength="160">${esc(x.about)}</textarea></label>
      <div class="wide"><button class="btn">${e ? 'Save changes' : '+ Add doctor'}</button>
        ${e ? '<button type="button" class="btn ghost" data-act="canceledit">Cancel</button>' : ''}</div></form>
    <h2 class="block">All doctors (${S.doctors.length})</h2>
    <div class="panel tablewrap"><table><tr><th>Doctor</th><th>Details</th><th>Login</th><th>Fee</th><th>Per day</th><th></th></tr>
    ${S.doctors.map(d => { const u = S.users.find(z => z.doctorId === d.id); return `<tr><td><b>${esc(d.name)}</b><div class="meta">${esc(d.spec)}</div></td>
      <td class="small">${esc(d.degree)}<div class="meta">${d.exp ? d.exp + ' yrs · ' : ''}${esc(d.room)} · ${esc(d.time)}</div>${d.virtual ? `<span class="vtag">Online ৳${vfee(d)}</span>` : ''}</td>
      <td>${u ? esc(u.login) : '<span class="muted">none</span>'}</td><td class="num">৳${d.fee}</td><td class="num">${d.limit}</td>
      <td class="actions"><button class="btn ghost sm" data-act="edit" data-id="${d.id}">Edit</button>
      <button class="btn danger sm" data-act="deldoc" data-id="${d.id}">Remove</button></td></tr>`; }).join('') || '<tr><td colspan="6">No doctors yet.</td></tr>'}</table></div>`;
}

/* ---------- render + permissions ---------- */
/* ---------- animated 3D background (decoration only, hidden from screen readers) ---------- */
function buildScene() {
  const sc = document.createElement('div'); sc.className = 'scene'; sc.setAttribute('aria-hidden', 'true');
  const cube = c => `<div class="cube ${c}"><i></i><i></i><i></i><i></i><i></i><i></i></div>`;
  sc.innerHTML = `<i class="blob b1"></i><i class="blob b2"></i><i class="blob b3"></i><div class="floor"></div>
    <svg class="ecg" viewBox="0 0 1200 120"><path pathLength="1000" d="M0 70H260l20-8 20 8H420l18-50 26 95 20-45H640l20-10 24 10H900l18-40 24 80 16-40H1200"/></svg>
    <div class="stage">${cube('c1') + cube('c2') + cube('c3') + cube('c4')}</div>`;
  document.body.prepend(sc);
  if (!window.matchMedia || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  let raf = 0;                                       // the cubes drift a little with the mouse
  addEventListener('pointermove', e => { if (raf) return; raf = requestAnimationFrame(() => { raf = 0;
    sc.style.setProperty('--px', (e.clientX / innerWidth - .5).toFixed(3)); sc.style.setProperty('--py', (e.clientY / innerHeight - .5).toFixed(3)); }); }, {passive: true});
}
buildScene();
let lastVK = null;
function countUp() {
  if (window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  document.querySelectorAll('.stat b, .auth-stats b').forEach(el => {
    const t = el.textContent.trim(), n = parseInt(t, 10);
    if (!(n > 0) || String(n) !== t) return;
    const t0 = performance.now();
    const step = now => { const k = Math.min(1, (now - t0) / 800); el.textContent = Math.round(n * (1 - Math.pow(1 - k, 3))); if (k < 1) requestAnimationFrame(step); };
    el.textContent = '0'; requestAnimationFrame(step);
  });
}
function render() {
  const u = me();
  $('#userbox').innerHTML = u ? `<span class="role">${esc(u.name)} · ${u.role === 'admin' ? 'hospital' : u.role}</span>
    <button class="btn ghost sm" data-act="logout">Log out</button>` : '';
  document.body.classList.toggle('auth', !u);
  u ? document.body.setAttribute('data-role', u.role) : document.body.removeAttribute('data-role');   // colours follow the role
  const app = $('#app'), vk = !u ? 'auth|' + U.lrole + U.lmode : u.role + '|' + U.tab + '|' + (U.editId || '');
  app.innerHTML = !u ? loginView()
    : u.role === 'admin' ? adminView()
    : u.role === 'doctor' ? doctorView(doctor(u.doctorId), false)
    : patientView(u, false);
  const fresh = vk !== lastVK; lastVK = vk;          // entrance animation only when the screen itself changes
  app.classList.toggle('enter', fresh);
  if (fresh) countUp();
  save();
}
let timer;
function say(msg, bad) {
  const t = $('#toast'); t.textContent = msg; t.className = 'show' + (bad ? ' bad' : '');
  clearTimeout(timer); timer = setTimeout(() => t.className = '', 3200);
}
const act = (err, ok) => { err ? say(err, true) : ok && say(ok); render(); };
/* who may do what: checked again on every action, not only by hiding buttons */
const ALLOW = {book:['patient','admin'], cancel:['patient','admin'], nextday:['patient','admin'], hide:['patient','admin'],
  status:['doctor','admin'], rmday:['doctor','admin'], default:['doctor','admin'], day:['doctor','admin'],
  callnext:['doctor','admin'], servreset:['doctor','admin'], week:['doctor','admin'], hist:['doctor','admin'],
  slip:['patient','admin'], pay:['patient','admin'], payx:['patient','admin'], verify:['admin'], docs:['patient','doctor'], docsx:['patient','doctor'], openfile:['patient','doctor'], delfile:['patient'], virt:['doctor','admin'], ordopen:['patient'], ordx:['patient'], order:['patient'], oprice:['admin'], shop:['admin'], stock:['admin'], restock:['admin'], reprice:['admin'], stockedit:['admin'], stockcancel:['admin'], stockdel:['admin'], ostatus:['patient','admin'], rxopen:['doctor'], rxadd:['doctor'], rxdel:['doctor'], rx:['doctor'], rxclose:['doctor','patient','admin'], rxview:['patient','doctor','admin'], rxtadd:['doctor'], rxtdel:['doctor'], rxprint:['patient','doctor','admin'], cash:['doctor','admin'], payrej:['admin'], notesread:['patient','doctor'], resch:['patient','admin'], reschx:['patient','admin'], resched:['patient','admin'], profile:['patient','admin'], rate:['patient'],
  tab:['admin'], print:['admin'], printsoon:['admin'], confirmall:['admin'], edit:['admin'], canceledit:['admin'], deldoc:['admin'], doc:['admin']};
const allowed = k => { const u = me(); return !(k in ALLOW) || (u && ALLOW[k].includes(u.role)); };
const myDoctorId = () => { const u = me(); return u.role === 'doctor' ? u.doctorId : (doctor(U.doctorId) || S.doctors[0] || {}).id; };
const myPatient = () => { const u = me(); return u.role === 'patient' ? u : S.users.find(x => x.id === U.asPatient) || S.users.find(x => x.role === 'patient'); };

/* another tab saved something (doctor pressed Done, patient booked): show it here too */
window.addEventListener('storage', e => {
  if (e.key !== KEY || !e.newValue) return;
  try {
    const seen = new Set(S.appts.filter(a => a.status === 'DONE').map(a => a.id));
    S = Object.assign(seed(), JSON.parse(e.newValue));
    const u = me(), fresh = S.appts.filter(a => a.status === 'DONE' && !seen.has(a.id));
    render();
    if (u && u.role === 'admin' && fresh.length) { const d = doctor(fresh[0].doctorId);
      say(fresh.length > 1 ? `${fresh.length} visits were just marked done.` : `${d ? d.name : 'A doctor'} marked serial ${fresh[0].serial} done. Please confirm.`); }
  } catch {}
});
document.addEventListener('change', e => {
  const t = e.target;
  if (t.id === 'date' && t.value) { U.date = t.value; render(); }
  else if (t.id === 'asPatient' && allowed('book')) { U.asPatient = Number(t.value); render(); }
  else if (t.id === 'docSel' && me()?.role === 'admin') { U.doctorId = Number(t.value); render(); }
  else if (t.id === 'upfile') addFiles(t);
  else if (t.closest && t.closest('[data-form="order"]')) updateOrderTotal(t.closest('form'));
  else if (t.id === 'range' && me()?.role === 'admin') { U.range = Number(t.value); render(); }
  else if (RF[t.id] && me()?.role === 'admin') { U[RF[t.id]] = t.value; render(); }
});
document.addEventListener('input', e => {
  if (e.target.id === 'q') { U.q = e.target.value; $('#list').innerHTML = doctorCards(); }
  else if (e.target.closest && e.target.closest('[data-form="order"]')) updateOrderTotal(e.target.closest('form'));
  else if (U.rxd && e.target.closest && e.target.closest('[data-form="rx"]')) U.rxd = rxRead(e.target.closest('form'));
});
document.addEventListener('click', e => {
  const b = e.target.closest('[data-act]'); if (!b) return;
  e.preventDefault();
  const id = Number(b.dataset.id), a = b.dataset.act, u = me();
  if (a === 'resetdemo') {
    if (!u && confirm('Delete all data and start again?')) { S = seed(); seedUsers().then(x => { S.users = x; render(); }); }
    return;
  }
  if (a === 'logout') { setSession(null); U.last = null; U.resch = null; U.pay = null; U.rxd = null; U.rxv = null; U.docs = null; U.ord = null; U.hist = ''; return render(); }
  if (a === 'lrole') { U.lrole = b.dataset.r; if (U.lrole !== 'patient') U.lmode = 'login'; return render(); }
  if (a === 'lmode') { U.lmode = b.dataset.m; return render(); }
  if (a === 'peek') {
    const i = b.parentElement.querySelector('input'), show = i.type === 'password';
    i.type = show ? 'text' : 'password'; b.textContent = show ? 'Hide' : 'Show';
    b.setAttribute('aria-label', show ? 'Hide password' : 'Show password'); return;
  }
  if (a === 'demo') {
    const dm = ROLE_INFO[U.lrole].demo, f = document.querySelector('[data-form="login"]');
    if (dm && f) { f.elements.login.value = dm[0]; f.elements.pw.value = dm[1]; } return;
  }
  if (!u || !allowed(a)) return say('You do not have access to this.', true);
  if (a === 'book') { const err = book(myPatient(), id, U.date, b.dataset.mode), x = S.appts[S.appts.length - 1], virt = !err && x.mode === 'VIRTUAL';
    if (virt && u.role === 'patient') U.docs = x.id;                      // open the upload box straight away
    act(err, !err && (virt ? `Online visit requested! Serial ${x.serial}. Add your past prescriptions below.` : `Requested! Your serial is ${x.serial}. Waiting for the doctor to accept.`));
    if (virt && u.role === 'patient') { const f = $('.docsp'); if (f) f.scrollIntoView({behavior: 'smooth', block: 'start'}); } }
  else if (a === 'nextday') { U.date = addDays(U.date, 1); render(); }
  else if (a === 'cancel') {
    const x = S.appts.find(z => z.id === id);
    if (!x || (u.role === 'patient' && x.phone !== u.login)) return say('You do not have access to this.', true);
    act(setStatus(id, 'CANCELLED'), 'Appointment cancelled.');
  }
  else if (a === 'status') {
    const x = S.appts.find(z => z.id === id);
    if (!x || (u.role === 'doctor' && x.doctorId !== u.doctorId)) return say('You do not have access to this.', true);
    let s = b.dataset.s;
    if (s === 'DONE' && u.role === 'admin') s = 'COMPLETED';
    if (s === 'COMPLETED' && u.role !== 'admin') return say('Only the admin can confirm a completed visit.', true);
    act(setStatus(id, s), s === 'DONE' ? 'Marked done. The admin has been notified ✓' : s === 'COMPLETED' ? 'Visit confirmed as complete ✓' : 'Updated. The patient can now see this.');
  }
  else if (a === 'pay' || a === 'verify' || a === 'payrej') {
    const x = S.appts.find(z => z.id === id);
    if (!x || (a === 'pay' ? (u.role === 'patient' && x.phone !== u.login) : u.role !== 'admin')) return say('You do not have access to this.', true);
    if (a === 'pay') { U.pay = id; U.resch = null; return render(); }
    if (!x.pay || x.pay.status !== 'SENT') return say('No payment is waiting to be checked.', true);
    if (a === 'verify') { x.pay.status = 'PAID'; notify(x.phone, `Payment of ৳${x.pay.amount} received. Thank you!`); act(null, 'Payment verified ✓'); }
    else { x.pay.status = 'DUE'; delete x.pay.trx; notify(x.phone, 'We could not find your payment. Please send the correct transaction ID.'); act(null, 'Sent back to the patient.'); }
  }
  else if (a === 'cash') {
    const x = S.appts.find(z => z.id === id);
    if (!x || (u.role === 'doctor' && x.doctorId !== u.doctorId)) return say('You do not have access to this.', true);
    if (!x.pay || !['DUE', 'SENT'].includes(x.pay.status) || !WAITING.includes(x.status)) return say('No advance fee is due for this appointment.', true);
    Object.assign(x.pay, {method: 'Cash', status: 'PAID'}); delete x.pay.trx; U.pay = null;
    notify(x.phone, `Cash payment of ৳${x.pay.amount} received. Thank you!`); act(null, 'Cash received ✓');
  }
  else if (a === 'rxopen') {
    const x = S.appts.find(z => z.id === id);
    if (!x || x.doctorId !== u.doctorId) return say('You do not have access to this.', true);
    if (!RX_OK.includes(x.status)) return say('Accept the appointment before writing a prescription.', true);
    const r = x.rx || {};
    U.rxd = {id, complaint: r.complaint || '', diagnosis: r.diagnosis || '', advice: r.advice || '', tests: tl(r.tests).length ? tl(r.tests).map(t => ({...t})) : [blankTest()], follow: r.follow || '',
      meds: r.meds && r.meds.length ? r.meds.map(m => ({...m})) : [blankMed(), blankMed(), blankMed()]};
    render(); const f = $('.rxform'); if (f) f.scrollIntoView({behavior: 'smooth', block: 'start'});
  }
  else if (['rxadd', 'rxdel', 'rxtadd', 'rxtdel'].includes(a)) {
    const f = b.closest('form'); if (!U.rxd || !f) return;
    U.rxd = rxRead(f); const k = a.startsWith('rxt') ? 'tests' : 'meds', L = U.rxd[k], blank = () => k === 'tests' ? blankTest() : blankMed();
    if (a.endsWith('add')) { if (L.length < 15) L.push(blank()); } else L.splice(Number(b.dataset.i), 1);
    if (!L.length) L.push(blank());
    render();
  }
  else if (a === 'rxclose') { U.rxd = null; U.rxv = null; render(); }
  else if (a === 'rxview' || a === 'rxprint') {
    const x = S.appts.find(z => z.id === id);
    if (!x || !x.rx || !(u.role === 'admin' || (u.role === 'doctor' ? x.doctorId === u.doctorId : x.phone === u.login))) return say('You do not have access to this.', true);
    if (a === 'rxprint') return printRx(x);
    U.rxv = id; render(); const v = $('.rxview'); if (v) v.scrollIntoView({behavior: 'smooth', block: 'start'});
  }
  else if (a === 'docs' || a === 'openfile' || a === 'delfile') {
    const x = S.appts.find(z => z.id === id);
    if (!x || x.mode !== 'VIRTUAL' || (u.role === 'doctor' ? x.doctorId !== u.doctorId : x.phone !== u.login)) return say('You do not have access to this.', true);
    if (a === 'openfile') { const f = (x.files || []).find(z => z.id === Number(b.dataset.f)); return f ? openFile(f) : say('File not found.', true); }
    if (a === 'delfile') { if (!WAITING.includes(x.status)) return say('This appointment is closed.', true); x.files = (x.files || []).filter(z => z.id !== Number(b.dataset.f)); return act(null, 'File removed.'); }
    U.docs = U.docs === id ? null : id; render(); const p = $('.docsp'); if (p) p.scrollIntoView({behavior: 'smooth', block: 'start'});
  }
  else if (a === 'docsx') { U.docs = null; render(); }
  else if (a === 'ordopen') {
    const x = S.appts.find(z => z.id === id);
    if (!x || x.phone !== u.login || !x.rx || !x.rx.meds.length) return say('You do not have access to this.', true);
    if (!orderable(x)) return say('None of these medicines is in our pharmacy stock right now.', true);
    U.ord = id; render(); const f = $('.orderform'); if (f) f.scrollIntoView({behavior: 'smooth', block: 'start'});
  }
  else if (a === 'ordx') { U.ord = null; render(); }
  else if (a === 'ostatus') {
    const o = S.orders.find(z => z.id === id), s = b.dataset.s, NEXT = {NEW: ['CONFIRMED', 'CANCELLED'], CONFIRMED: ['OUT', 'READY', 'CANCELLED'], OUT: ['DELIVERED', 'CANCELLED'], READY: ['DELIVERED', 'CANCELLED']};
    if (!o || (u.role === 'patient' && (o.phone !== u.login || s !== 'CANCELLED' || !['NEW', 'CONFIRMED'].includes(o.status)))) return say('You do not have access to this.', true);
    if (!(NEXT[o.status] || []).includes(s) || (s === 'OUT' && o.mode !== 'DELIVERY') || (s === 'READY' && o.mode !== 'PICKUP')) return say('This change is not possible now.', true);
    o.status = s;
    if (s === 'CANCELLED') o.items.forEach(i => { const st = S.stock.find(x => x.id === i.stockId); if (st && i.qty) st.qty += i.qty; });   // the medicines go back on the shelf
    if (u.role === 'admin') notify(o.phone, {CONFIRMED: `Your medicine order #${o.id} is accepted. ${o.total != null ? 'Total ' + money(o.total) + '. ' : ''}You pay in cash when you ${o.mode === 'DELIVERY' ? 'receive' : 'pick up'} it.`,
      OUT: `Your medicine order #${o.id} is out for delivery.`, READY: `Your medicine order #${o.id} is ready at the hospital pharmacy.`,
      DELIVERED: `Your medicine order #${o.id} was delivered. Get well soon!`, CANCELLED: `Your medicine order #${o.id} was cancelled by the pharmacy.`}[s]);
    act(null, 'Order updated.');
  }
  else if (a === 'stockedit') { U.stockEdit = id; render(); window.scrollTo({top: 0, behavior: 'smooth'}); }
  else if (a === 'stockcancel') { U.stockEdit = null; render(); }
  else if (a === 'stockdel') { if (confirm('Remove this medicine from stock?')) { S.stock = S.stock.filter(s => s.id !== id); if (U.stockEdit === id) U.stockEdit = null; act(null, 'Removed from stock.'); } }
  else if (a === 'payx') { U.pay = null; render(); }
  else if (a === 'notesread') { S.notes.forEach(n => { if (n.login === u.login) n.read = true; }); render(); }
  else if (a === 'hide') { U.last = null; render(); }
  else if (['slip', 'resch', 'rate'].includes(a)) {
    const x = S.appts.find(z => z.id === id);
    if (!x || (u.role === 'patient' && x.phone !== u.login)) return say('You do not have access to this.', true);
    if (a === 'slip') { if (!WAITING.includes(x.status)) return say('A slip is only for a booked appointment.', true); printSlip(x); }
    else if (a === 'resch') { if (!WAITING.includes(x.status)) return say('This appointment cannot be moved any more.', true); U.resch = id; render(); }
    else {
      const n = Number(b.dataset.n);
      if (x.status !== 'COMPLETED' || x.rating || !(n >= 1 && n <= 5)) return say('You cannot rate this visit.', true);
      x.rating = n; const d = doctor(x.doctorId); if (d) { d.rsum = (d.rsum || 0) + n; d.rcount = (d.rcount || 0) + 1; }
      act(null, 'Thank you for rating!');
    }
  }
  else if (a === 'reschx') { U.resch = null; render(); }
  else if (a === 'callnext') { const err = callNext(myDoctorId()); act(err, !err && 'Called serial ' + serving(myDoctorId(), today()) + '.'); }
  else if (a === 'servreset') { delete S.serving[myDoctorId() + '|' + today()]; act(null, 'Queue number reset.'); }
  else if (a === 'hist') {
    const ph = b.dataset.p;
    if (u.role === 'doctor' && !S.appts.some(x => x.phone === ph && x.doctorId === u.doctorId)) return say('You do not have access to this.', true);
    U.hist = U.hist === ph ? '' : ph; render();
  }
  else if (a === 'confirmall') { doneList().forEach(x => setStatus(x.id, 'COMPLETED')); act(null, 'All visits confirmed as complete ✓'); }
  else if (a === 'printsoon') { U.tab = 'records'; U.rf = addDays(today(), -RETAIN); U.rt = addDays(today(), -(RETAIN - WARN_DAYS)); U.rdoc = ''; U.rst = ''; render(); window.scrollTo(0, 0); }
  else if (a === 'print') {
    const t = document.title; document.title = `CityCare-records-${U.rf || addDays(today(), -RETAIN)}_to_${U.rt || today()}`;
    window.print(); document.title = t;
  }
  else if (a === 'rmday') {
    if (!b.dataset.k.startsWith(myDoctorId() + '|')) return say('You do not have access to this.', true);
    delete S.schedules[b.dataset.k]; act(null, 'Back to normal limit.');
  }
  else if (a === 'tab') { U.tab = b.dataset.t; U.editId = null; render(); }
  else if (a === 'edit') { U.editId = id; render(); window.scrollTo(0, 0); }
  else if (a === 'canceledit') { U.editId = null; render(); }
  else if (a === 'deldoc') {
    if (!confirm('Remove this doctor, their login and all their appointments?')) return;
    S.doctors = S.doctors.filter(d => d.id !== id); S.appts = S.appts.filter(x => x.doctorId !== id);
    S.users = S.users.filter(x => x.doctorId !== id);
    if (U.doctorId === id && S.doctors[0]) U.doctorId = S.doctors[0].id;
    act(null, 'Doctor removed.');
  }
});
document.addEventListener('submit', async e => {
  const f = e.target.dataset.form; if (!f) return;
  e.preventDefault();
  const v = Object.fromEntries(new FormData(e.target)), n = Number(v.limit), u = me();
  const taken = (login, skip) => S.users.some(x => x.login.toLowerCase() === login.toLowerCase() && x.id !== skip);
  if (f === 'login') {
    const found = S.users.find(x => x.login.toLowerCase() === v.login.trim().toLowerCase());
    if (!found || found.pw !== await hash(v.pw)) return say('Wrong phone/username or password.', true);
    if (found.role !== U.lrole) return say(`This is a ${found.role === 'admin' ? 'hospital admin' : found.role} account. Choose "${ROLE_INFO[found.role].label}" above.`, true);
    setSession(found.id); U.last = null; U.date = today(); U.lmode = 'login'; return act(null, 'Welcome, ' + found.name + '!');
  }
  if (f === 'register') {
    if (taken(v.login.trim())) return say('This phone number already has an account. Please log in.', true);
    const p = {id: S.nextId++, role:'patient', name: v.name.trim(), login: v.login.trim(), pw: await hash(v.pw)};
    S.users.push(p); setSession(p.id); return act(null, 'Account created. Welcome, ' + p.name + '!');
  }
  if (!allowed(f)) return say('You do not have access to this.', true);
  if (f === 'resched') {
    const x = S.appts.find(z => z.id === Number(v.id));
    if (!x || (u.role === 'patient' && x.phone !== u.login)) return say('You do not have access to this.', true);
    const err = reschedule(x, v.date);
    return act(err, !err && `Moved to ${nice(x.date)}. New serial ${x.serial}, waiting for the doctor to accept.`);
  }
  if (f === 'pay') {
    const x = S.appts.find(z => z.id === Number(v.id));
    if (!x || (u.role === 'patient' && x.phone !== u.login)) return say('You do not have access to this.', true);
    const err = payNow(x, v.method, v.trx.trim()); if (!err) U.pay = null;
    return act(err, !err && 'Sent! The hospital will check your transaction ID.');
  }
  if (f === 'rx') {
    const x = U.rxd && S.appts.find(z => z.id === U.rxd.id);
    if (!x || x.doctorId !== u.doctorId) return say('You do not have access to this.', true);
    if (!RX_OK.includes(x.status)) return say('Accept the appointment before writing a prescription.', true);
    const r = rxRead(e.target), meds = r.meds.filter(m => m.name.trim()), tests = r.tests.filter(t => t.name.trim());
    if (r.meds.some(m => !m.name.trim() && (m.dose.trim() || m.freq.trim() || m.days.trim()))) return say('A medicine row has details but no medicine name.', true);
    if (r.tests.some(t => !t.name.trim() && t.note.trim())) return say('A test row has a note but no test name.', true);
    if (!meds.length && !tests.length && !r.diagnosis.trim() && !r.advice.trim()) return say('Write at least a diagnosis, a medicine, a test or some advice.', true);
    if (r.follow && r.follow < today()) return say('Follow-up date cannot be in the past.', true);
    const c = m => ({name: m.name.trim().slice(0, 60), dose: m.dose.trim().slice(0, 20), freq: m.freq.trim().slice(0, 20), meal: MEAL.includes(m.meal) ? m.meal : '', days: m.days.trim().slice(0, 20)});
    x.rx = {at: Date.now(), complaint: r.complaint.trim(), diagnosis: r.diagnosis.trim(), meds: meds.slice(0, 15).map(c),
      tests: tests.slice(0, 15).map(t => ({name: t.name.trim().slice(0, 60), note: t.note.trim().slice(0, 80)})), advice: r.advice.trim(), follow: r.follow};
    notify(x.phone, `${doctor(x.doctorId) ? doctor(x.doctorId).name : 'Your doctor'} wrote your prescription. Open it from My appointments.`);
    const wantPrint = e.submitter && e.submitter.dataset.print;
    U.rxd = null; U.rxv = x.id; act(null, 'Prescription saved ✓');           // the preview opens at once
    if (wantPrint) printRx(x);
    return;
  }
  if (f === 'order') {
    const x = S.appts.find(z => z.id === Number(v.id));
    if (!x || x.phone !== u.login || !x.rx) return say('You do not have access to this.', true);
    const r = readOrder(e.target, x), addr = (v.addr || '').trim();
    if (!r.lines.length) return say('Choose at least one medicine.', true);
    for (const l of r.lines) {
      if (!(l.qty >= 1)) return say(`Enter how many ${l.st.unit} of ${l.m.name} you want.`, true);
      if (l.qty > l.st.qty) return say(`Only ${l.st.qty} ${l.st.unit} of ${l.st.name} left.`, true);
    }
    if (r.mode === 'DELIVERY' && addr.length < 8) return say('Write your full delivery address.', true);
    if (S.orders.some(o => o.apptId === x.id && oOpen(o))) return say('You already have an open order for this prescription.', true);
    const q = quote(r.lines, r.mode);
    r.lines.forEach(l => { l.st.qty -= l.qty; });                                  // keep these pieces for this patient
    S.orders.push({id: S.nextId++, apptId: x.id, phone: u.login, name: u.name, mode: r.mode, addr: r.mode === 'DELIVERY' ? addr : '', note: (v.note || '').trim().slice(0, 120),
      items: r.lines.map(l => ({name: l.m.name, dose: l.m.dose, freq: l.m.freq, meal: l.m.meal, days: l.m.days, stockId: l.st.id, qty: l.qty, price: l.st.price, unit: l.st.unit})),
      sub: q.sub, fee: q.fee, total: q.total, status: 'NEW', at: Date.now()});
    if (r.mode === 'DELIVERY') u.addr = addr;
    U.ord = null; return act(null, `Order placed! Total ${money(q.total)}, pay in cash. The pharmacy will accept it soon.`);
  }
  if (f === 'shop') {
    const dl = Math.floor(Number(v.delivery)), fo = Math.floor(Number(v.freeOver));
    if (!(dl >= 0 && dl <= 2000) || !(fo >= 0 && fo <= 100000)) return say('Check the delivery numbers.', true);
    S.shop = {delivery: dl, freeOver: fo}; return act(null, 'Delivery charge saved.');
  }
  if (f === 'stock') {
    const name = v.name.trim().slice(0, 60), price = Math.round(Number(v.price) * 100) / 100, qty = Math.floor(Number(v.qty)), unit = (v.unit || '').trim().slice(0, 14) || 'unit';
    if (!name) return say('Write the medicine name.', true);
    if (!(price > 0 && price <= 100000)) return say('Enter the price per unit.', true);
    if (!(qty >= 0 && qty <= 1e6)) return say('Enter the quantity in stock.', true);
    const old = v.id && S.stock.find(s => s.id === Number(v.id));
    if (S.stock.some(s => nm(s.name) === nm(name) && s !== old)) return say('This medicine is already in the stock list. Edit it instead.', true);
    if (old) Object.assign(old, {name, price, qty, unit}); else S.stock.push({id: S.nextId++, name, price, qty, unit});
    U.stockEdit = null; return act(null, old ? 'Stock updated.' : 'Medicine added to stock.');
  }
  if (f === 'reprice') {
    const s = S.stock.find(z => z.id === Number(v.id)), price = Math.round(Number(v.price) * 100) / 100;
    if (!s || !(price > 0 && price <= 100000)) return say('Enter a price above zero.', true);
    if (price === s.price) return say('The price is the same.', true);
    const was = s.price; s.price = price;
    return act(null, `${s.name}: ${money(was)} → ${money(price)}. Orders already placed keep their old price.`);
  }
  if (f === 'restock') {
    const s = S.stock.find(z => z.id === Number(v.id)), n = Math.floor(Number(v.add));
    if (!s || !(n >= 1 && n <= 1e6)) return say('Enter how many to add.', true);
    s.qty += n; return act(null, `${n} added. ${s.name} now has ${s.qty}.`);
  }
  if (f === 'profile') {
    const p = myPatient(); if (!p) return;
    const age = Number(v.age); if (v.age !== '' && !(age >= 0 && age <= 120)) return say('Enter a valid age.', true);
    Object.assign(p, {age: v.age === '' ? '' : age, gender: v.gender, blood: v.blood, note: v.note.trim()});
    return act(null, 'Profile saved.');
  }
  if (f === 'doc') {
    if (n < 1 || n > MAX_LIMIT) return act(`Patients per day must be between 1 and ${MAX_LIMIT}.`);
    const data = {name: v.name.trim(), spec: v.spec.trim(), degree: v.degree.trim(), exp: Number(v.exp) || 0,
      room: v.room.trim(), time: v.time.trim(), fee: Number(v.fee), limit: n, virtual: v.virtual === 'on', vfee: Math.max(0, Number(v.vfee) || 0), about: v.about.trim()};
    const old = v.id && doctor(v.id), acc = old && S.users.find(x => x.doctorId === old.id);
    if (taken(v.login.trim(), acc && acc.id)) return say('This username is already used.', true);
    let d = old;
    if (old) Object.assign(old, data); else { d = {id: S.nextId++, ...data}; S.doctors.push(d); }
    if (acc) { acc.login = v.login.trim(); acc.name = d.name; if (v.pw) acc.pw = await hash(v.pw); }
    else S.users.push({id: S.nextId++, role:'doctor', name: d.name, login: v.login.trim(), pw: await hash(v.pw), doctorId: d.id});
    U.editId = null; return act(null, old ? 'Doctor updated.' : 'Doctor added. They can log in now.');
  }
  const d = doctor(myDoctorId());
  if (!d) return;
  if (f === 'virt') { d.virtual = v.virtual === 'on'; if (d.virtual && !d.vfee) d.vfee = vfee(d); return act(null, d.virtual ? 'Patients can now book online consultations.' : 'Online consultations are off.'); }
  if (f === 'week') {
    const days = new FormData(e.target).getAll('d').map(Number);
    if (!days.length) return act('Choose at least one day.');
    d.days = days; return act(null, 'Days saved. Bookings already made on other days stay.');
  }
  if (f === 'default') {
    if (n < 1 || n > MAX_LIMIT) return act(`Enter a number between 1 and ${MAX_LIMIT}.`);
    d.limit = n; return act(null, 'Daily limit saved.');
  }
  if (f === 'day') {
    if (v.date < today()) return act('Choose today or a future date.');
    const highest = Math.max(0, ...active(d.id, v.date).map(a => a.serial));
    if (n < highest) return act(`Serial ${highest} is already given on that date, so the limit cannot be below ${highest}.`);
    S.schedules[d.id + '|' + v.date] = n; U.date = v.date; return act(null, 'Saved for ' + nice(v.date) + '.');
  }
});
(async () => {
  if (!S.users.length) S.users = await seedUsers();
  purge(); markNoShows(); remind(); render();         // old records out, missed visits marked, reminders sent
  setInterval(() => { if (purge() + markNoShows() + (remind(), 0)) render(); }, 6e5);  // and re-check every 10 minutes
})();
