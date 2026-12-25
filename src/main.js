import './styles.css'
import { registerSW } from 'virtual:pwa-register'
import * as store from './store.js'
import * as sync from './sync.js'

const { ACTIVE, COLORS } = store

const LABEL = {
  waiting: 'Waiting',
  inprocess: 'In Process',
  help: 'Help Needed',
  done: 'Completed',
  later: 'Later pile'
}
const SHOW_ONLY = {
  waiting: 'Show only Waiting',
  inprocess: 'Show only In Process',
  help: 'Show only Help Needed',
  done: 'Show only Completed',
  later: 'Show only Later'
}
const MOVED = {
  waiting: 'Moved to Waiting',
  inprocess: 'Moved to In Process',
  help: 'Moved to Help Needed',
  done: 'Moved to Completed',
  later: 'Moved to the Later pile'
}

const ICON = {
  expand:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 4h6v6M20 4l-7 7M10 20H4v-6M4 20l7-7"/></svg>',
  collapse:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 14h6v6M3 21l7-7M20 10h-6V4M21 3l-7 7"/></svg>',
  check:
    '<svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.4 6.3l2.4 2.3 4.8-5.1"/></svg>',
  mic:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/></svg>',
  trash:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14M10 11v6M14 11v6"/></svg>'
}

const RESIZER_ATTRS = 'role="separator" aria-orientation="vertical" tabindex="0" title="Drag to resize. Double-click to reset."'
const RESIZERS =
  `<div class="col-resizer r-waiting" data-resize="waiting" aria-label="Resize the Waiting column" ${RESIZER_ATTRS}></div>` +
  `<div class="col-resizer r-inproc" data-resize="inproc" aria-label="Resize In Process and Help Needed" ${RESIZER_ATTRS}></div>`

const DELETE_UNDO_MS = 7000
const MOVE_ORDER = ['waiting', 'inprocess', 'help', 'done', 'later']

const ui = { focus: null, open: new Set() } // open: stacks expanded in place, as "box:priority"

// ---------------------------------------------------------------- helpers

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])

const pad = (n) => String(n).padStart(2, '0')
const localDay = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
const todayKey = () => localDay(new Date())

function fmtDue(due) {
  const [y, m, d] = due.split('-').map(Number)
  return new Date(y, m - 1, d).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
}

const DUE_SOON_DAYS = 4
// Whole days from today to the due date (negative once overdue), or null.
function daysLeft(due) {
  if (!due) return null
  return Math.round((Date.parse(due) - Date.parse(todayKey())) / 86400000)
}

function daysIn(n) {
  return Math.floor((Date.now() - Date.parse(n.enteredAt)) / 86400000)
}

function weekStart() {
  const d = new Date()
  d.setHours(0, 0, 0, 0)
  const offset = (d.getDay() + 6) % 7 // Monday = 0
  d.setDate(d.getDate() - offset)
  return d.getTime()
}

// Within each priority: notes with a due date first (soonest first), then
// undated notes, oldest first.
const byPriority = (a, b) =>
  a.priority - b.priority ||
  (a.due ? 0 : 1) - (b.due ? 0 : 1) ||
  (a.due && b.due && a.due !== b.due ? (a.due < b.due ? -1 : 1) : 0) ||
  Date.parse(a.enteredAt) - Date.parse(b.enteredAt)

function grouped() {
  const g = { waiting: [], inprocess: [], help: [], done: [], later: [] }
  const ws = weekStart()
  for (const n of store.liveNotes()) {
    if (n.status === 'done') {
      if (n.completedAt && Date.parse(n.completedAt) >= ws) g.done.push(n)
    } else if (g[n.status]) g[n.status].push(n)
  }
  for (const k of ['waiting', 'inprocess', 'help', 'later']) g[k].sort(byPriority)
  g.done.sort((a, b) => Date.parse(b.completedAt) - Date.parse(a.completedAt))
  return g
}

// ---------------------------------------------------------------- shell

const root = document.getElementById('app')
root.innerHTML = `
  <div class="app">
    <main class="sheet" id="sheet"></main>
    <aside id="aside">
      <div class="later-resizer" data-resize="later" role="separator" aria-orientation="vertical" aria-label="Resize the Later pile" tabindex="0" title="Drag to resize. Double-click to reset."></div>
      <div id="asideInner"></div>
    </aside>
  </div>
  <div class="trash" data-drop="delete">${ICON.trash}<span>Drop here to delete</span></div>
  <div id="layer"></div>
  <div id="toastLayer" aria-live="polite"></div>`

const sheet = document.getElementById('sheet')
const asideEl = document.getElementById('aside')
const aside = document.getElementById('asideInner')
const layer = document.getElementById('layer')
const toastLayer = document.getElementById('toastLayer')
const trash = document.querySelector('.trash')

// ---------------------------------------------------------------- render

function syncChipHTML() {
  if (!sync.enabled) return ''
  const s = sync.getStatus()
  const text = {
    local: 'Sign in to sync',
    synced: 'Synced',
    syncing: 'Syncing…',
    pending: `${s.pending} to sync`,
    offline: s.pending ? `Offline · ${s.pending} to sync` : 'Offline',
    error: 'Sync error'
  }[s.state]
  return `<button class="sync-chip" id="syncChip" data-act="sync" data-state="${s.state}" aria-label="Sync: ${esc(text)}"><span class="sync-dot"></span><span class="sync-text">${esc(text)}</span></button>`
}

function cardHTML(n, { interactive = true } = {}) {
  const done = n.status === 'done'
  const meta = []
  const left = done ? null : daysLeft(n.due)
  let dueAttr = ''
  if (left !== null && left <= DUE_SOON_DAYS) {
    // Due soon: the red rises a step each day and a countdown replaces the date.
    const label = left < 0 ? `${-left} day${left === -1 ? '' : 's'} late` : left === 0 ? 'Due today' : `${left} day${left === 1 ? '' : 's'} left`
    dueAttr = ` data-due="${left < 0 ? 'over' : left}"`
    meta.push(`<span class="due-pill">${label}</span>`)
  } else if (n.due && !done) {
    meta.push(`<span>due ${esc(fmtDue(n.due))}</span>`)
  }
  if (n.body) meta.push('<span>✎ note</span>')
  const days = daysIn(n)
  const age = !done && days >= 1 ? `<span class="age">${days}d</span>` : ''
  const dot =
    done || !interactive
      ? `<span class="dot p${n.priority}" aria-hidden="true"></span>`
      : `<button class="dot p${n.priority}" data-act="prio" aria-label="Priority ${n.priority}. Tap to change"></button>`
  const kit =
    done || !interactive
      ? ''
      : `<button class="kit ${n.fullKit ? 'on' : ''}" data-act="kit" aria-label="Full kit ${n.fullKit ? 'ready' : 'not ready'}. Tap to change">${ICON.check}</button>`
  return `<div class="note c-${esc(n.color)} ${done ? 'is-done' : ''}"${dueAttr} data-id="${esc(n.id)}" role="button" tabindex="0" aria-label="${esc(n.title)}">
    ${dot}
    <div class="note-title">${done ? `<del>${esc(n.title)}</del>` : esc(n.title)}</div>
    ${meta.length || age ? `<div class="note-meta">${meta.join('')}${age}</div>` : ''}
    ${kit}
  </div>`
}

function notesHTML(list, box, allowStacks) {
  let shown = list
  const stacks = []
  if (allowStacks && list.length > 12) {
    for (const p of [3, 2]) {
      if (shown.length + stacks.length <= 12) break
      const grp = shown.filter((n) => n.priority === p)
      if (grp.length < 2) continue
      shown = shown.filter((n) => n.priority !== p)
      stacks.push({ p, notes: grp })
    }
  }
  // A stack opens in place: its notes join the box as normal, draggable cards,
  // followed by a small control to fold them back into a stack.
  // Groups always read red, yellow, green, whether stacked or not.
  const stackOf = Object.fromEntries(stacks.map((st) => [st.p, st.notes]))
  const stackHTML = (p, notes) => {
    const colour = p === 3 ? 'green' : 'yellow'
    if (ui.open.has(`${box}:${p}`)) {
      return (
        notes.map((n) => cardHTML(n)).join('') +
        `<button class="stack-fold" data-act="stack" data-box="${box}" data-p="${p}" aria-label="Stack the ${colour} notes again"><span class="ldot p${p}"></span>Stack ${notes.length} ${colour}</button>`
      )
    }
    return `<button class="stack p${p}" data-act="stack" data-box="${box}" data-p="${p}" aria-label="Open stack of ${notes.length} ${colour} notes"><span class="dot p${p}"></span><b class="stack-n">${notes.length}</b> ${colour} notes<small>tap to open</small></button>`
  }
  const html = [1, 2, 3]
    .map((p) => (stackOf[p] ? stackHTML(p, stackOf[p]) : shown.filter((n) => n.priority === p).map((n) => cardHTML(n)).join('')))
    .join('')
  return `<div class="notes">${html}</div>`
}

function boxHead(status, count) {
  const focused = ui.focus === status
  const sub = status === 'done' ? '<span class="sub">this week</span>' : ''
  const label = focused ? 'Show whole board' : SHOW_ONLY[status]
  return `<h2 class="box-head">${LABEL[status]}${sub}${count ? `<span class="count">${count}</span>` : ''}<button class="expand" data-act="${focused ? 'unfocus' : 'focus'}" data-box="${status}" aria-label="${label}" title="${label}">${focused ? ICON.collapse : ICON.expand}</button></h2>`
}

function boxHTML(status, list) {
  const focused = ui.focus === status
  let body
  if (!list.length) {
    if (status === 'waiting') body = '<p><button class="btn-add" data-act="new">+ Add note</button></p>'
    else if (status === 'done') body = '<p class="empty narrow">drag finished notes here</p>'
    else body = '<p class="empty">empty</p>'
  } else body = notesHTML(list, status, !focused)
  return `<div class="box" data-drop="${status}">${boxHead(status, list.length)}${body}</div>`
}

function laterHTML(list) {
  const focused = ui.focus === 'later'
  const body = list.length ? notesHTML(list, 'later', !focused) : '<p class="empty">nothing parked</p>'
  return `<section class="later ${focused ? 'box' : ''}" data-drop="later">
    ${boxHead('later', list.length)}
    <p class="hint">Not on the board yet. Doesn't count toward WIP.</p>
    ${body}
  </section>`
}

function legendHTML() {
  return `<div class="legend">
    <h3>Legend</h3>
    <div class="legend-cols">
      <div><div class="lh">Priority</div>
        <div class="li"><span class="ldot p1"></span>1</div>
        <div class="li"><span class="ldot p2"></span>2</div>
        <div class="li"><span class="ldot p3"></span>3</div>
      </div>
      <div><div class="lh">Full Kit</div>
        <div class="li"><span class="lkit">${ICON.check}</span>Yes</div>
      </div>
    </div>
    <p>Tap a dot to change priority, the circle to mark full kit. Drag notes to move them (on a phone, press and hold first). When a box has more than 12 notes, green notes stack first, then yellow if needed: tap a stack to open it. The arrow shows one box on its own. "3d" = days in that box.</p>
    <div class="pill-row">
      <button class="btn-ghost" data-act="rules">Rules</button>
      <button class="btn-ghost" data-act="backup">Backup</button>
    </div>
  </div>`
}

function calHTML() {
  const now = new Date()
  const y = now.getFullYear()
  const m = now.getMonth()
  const dim = new Date(y, m + 1, 0).getDate()
  const counts = {}
  for (const n of store.liveNotes()) {
    if (n.status !== 'done' || !n.completedAt) continue
    const key = localDay(new Date(n.completedAt))
    counts[key] = (counts[key] || 0) + 1
  }
  let monthTotal = 0
  for (let d = 1; d <= dim; d++) monthTotal += counts[`${y}-${pad(m + 1)}-${pad(d)}`] || 0
  // streak: consecutive days with a completion, ending today (or yesterday if today is still open)
  let streak = 0
  const cur = new Date(y, m, now.getDate())
  if (!counts[localDay(cur)]) cur.setDate(cur.getDate() - 1)
  while (counts[localDay(cur)]) {
    streak++
    cur.setDate(cur.getDate() - 1)
  }
  const month = now.toLocaleDateString('en-US', { month: 'long' })
  let cells = ''
  for (let d = 1; d <= dim; d++) {
    const key = `${y}-${pad(m + 1)}-${pad(d)}`
    const c = counts[key] || 0
    cells += `<div class="cal-cell ${d === now.getDate() ? 'today' : ''}">${d}${c ? `<span class="n">${c}</span>` : ''}</div>`
  }
  const fill = (7 - (dim % 7)) % 7
  for (let i = 0; i < fill; i++) cells += '<div class="cal-cell filler"></div>'
  return `<div class="cal">
    <div class="cal-head"><h3>Total Tasks Completed</h3><div class="sub">${month}: ${monthTotal} done · streak ${streak} day${streak === 1 ? '' : 's'}</div></div>
    <div class="cal-grid">${cells}</div>
  </div>`
}

let pendingRender = false

function render() {
  if (drag) {
    pendingRender = true
    return
  }
  const s = store.get()
  const g = grouped()
  const limit = s.settings.wipLimit
  const active = g.waiting.length + g.inprocess.length + g.help.length
  const free =
    active < limit
      ? `${limit - active} free`
      : active === limit
        ? 'limit reached'
        : `over by ${active - limit} <button class="btn-park" data-act="park">Move ${active - limit} to Later</button>`

  let boardInner
  if (ui.focus === 'later') boardInner = laterHTML(g.later)
  else if (ui.focus) boardInner = boxHTML(ui.focus, g[ui.focus])
  else
    boardInner =
      boxHTML('waiting', g.waiting) +
      boxHTML('inprocess', g.inprocess) +
      boxHTML('help', g.help) +
      boxHTML('done', g.done) +
      legendHTML() +
      calHTML()

  const scrollY = window.scrollY
  sheet.innerHTML = `
    <div class="top">
      <header class="header">
        <h1>My WIP Board</h1>
        ${syncChipHTML()}
        <button class="btn-new" data-act="new" aria-label="Add a note"><span class="plus">+</span>New note</button>
      </header>
      <div class="wipbar">
        <div class="wip-label">Max Active WIP <span>(Not Started + In Process + Help Needed)</span>:</div>
        <div class="stepper">
          <button data-act="lower" aria-label="Lower WIP limit">−</button>
          <output>${limit}</output>
          <button data-act="raise" aria-label="Raise WIP limit">+</button>
        </div>
        <div class="wip-status"><span class="badge ${active >= limit ? 'full' : ''}">${active} / ${limit} active</span>${free}</div>
      </div>
    </div>
    <section class="board ${ui.focus ? 'focus' : ''}">${boardInner}${ui.focus ? '' : RESIZERS}</section>`
  aside.innerHTML = ui.focus === 'later' ? '' : laterHTML(g.later)
  asideEl.classList.toggle('is-empty', ui.focus === 'later')
  window.scrollTo(0, scrollY)
}

function updateChip() {
  const el = document.getElementById('syncChip')
  if (el) el.outerHTML = syncChipHTML()
  if (current?.kind === 'sync') renderSyncDialog()
}

// ---------------------------------------------------------------- toast

let toastTimer = null
function toast(msg, undoSnap, { ms } = {}) {
  clearTimeout(toastTimer)
  const life = ms || (undoSnap ? 6000 : 2600)
  toastLayer.innerHTML = `<div class="toast ${ms ? 'timed' : ''}" role="status" style="--life:${life}ms"><span>${esc(msg)}</span>${undoSnap ? '<button type="button">Undo</button>' : ''}${ms ? '<i class="toast-bar" aria-hidden="true"></i>' : ''}</div>`
  if (undoSnap) {
    toastLayer.querySelector('button').addEventListener('click', () => {
      if (undoWouldOverflow(undoSnap)) return toast("Can't undo: your board is at its WIP limit")
      store.restore(undoSnap)
      toast('Undone')
    })
  }
  toastTimer = setTimeout(() => (toastLayer.innerHTML = ''), life)
}

// ---------------------------------------------------------------- dialogs

let current = null

function openDialog(html, { small = false, role = 'dialog', kind = '', onDismiss } = {}) {
  closeDialog()
  layer.innerHTML = `<div class="overlay"><div class="dialog ${small ? 'small' : ''}" role="${role}" aria-modal="true">${html}</div></div>`
  const ov = layer.firstElementChild
  const dlg = ov.firstElementChild
  let downOnOverlay = false
  ov.addEventListener('pointerdown', (e) => (downOnOverlay = e.target === ov))
  ov.addEventListener('click', (e) => {
    if (e.target === ov && downOnOverlay) dismiss()
  })
  current = { kind, dlg, onDismiss }
  return dlg
}

function closeDialog() {
  current = null
  layer.innerHTML = ''
}

function dismiss() {
  const cb = current?.onDismiss
  closeDialog()
  if (cb) cb()
}

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && current) dismiss()
  if (e.key === 'Enter' && !current) {
    const card = e.target.closest?.('.note[data-id]')
    if (card && e.target === card) openView(card.dataset.id)
  }
})

function alertDialog({ title, html, primary, secondary, onPrimary, onSecondary }) {
  const dlg = openDialog(
    `<h3>${esc(title)}</h3><p>${html}</p>
     <button class="btn-primary" data-r="p">${esc(primary)}</button>
     ${secondary ? `<button class="btn-secondary" data-r="s">${esc(secondary)}</button>` : ''}`,
    { small: true, role: 'alertdialog', onDismiss: onPrimary }
  )
  dlg.querySelector('[data-r="p"]').addEventListener('click', () => {
    closeDialog()
    onPrimary && onPrimary()
  })
  dlg.querySelector('[data-r="s"]')?.addEventListener('click', () => {
    closeDialog()
    onSecondary && onSecondary()
  })
  dlg.querySelector('[data-r="p"]').focus()
}

const RULES = [
  ['Respect the WIP limit', 'Waiting + In Process + Help Needed never goes over your limit. Stop starting, start finishing.'],
  ['Full kit before you start', 'A note moves to In Process only when everything needed to finish it is ready: information, inputs, approvals, tools. If something is missing, getting it is the work.'],
  ['Highest priority first', 'Pull red (1) before yellow (2) before green (3). For equal priority, oldest first.'],
  ['Finish what you start', 'Stay on the task in process until it is done. Avoid switching back and forth between tasks.'],
  ['Stuck? Ask right away', 'Move a blocked note to Help Needed and ask for help the same day. Do not wait silently.'],
  ['Pull only when a slot frees', 'Bring notes in from Later only when your active WIP is below the limit.'],
  ['Review the board daily, reset each period', 'Update every note daily. At the start of each week, decide on anything carried over: keep it, park it in Later, or drop it.']
]

function openRules(welcome = false) {
  const dlg = openDialog(
    `<div class="dlg-head"><h3>How to use the board</h3><button class="x" data-r="x" aria-label="Close">×</button></div>
     <ol class="rules">${RULES.map(([t, d]) => `<li><b>${t}</b>${d}</li>`).join('')}</ol>
     <p class="fine">Red dot 1, yellow 2, green 3. Notes in the Later pile don't count toward WIP. Rules follow standard Goldratt (TOC) personal WIP practice.</p>
     ${welcome ? '<button class="btn-primary" data-r="add">Add note</button><button class="btn-secondary" data-r="x">Look around first</button>' : '<button class="btn-primary" data-r="x">Got it</button>'}`,
    { kind: 'rules', onDismiss: () => store.setFlag('seenWelcome', true) }
  )
  dlg.querySelectorAll('[data-r="x"]').forEach((b) =>
    b.addEventListener('click', () => {
      store.setFlag('seenWelcome', true)
      closeDialog()
    })
  )
  dlg.querySelector('[data-r="add"]')?.addEventListener('click', () => {
    store.setFlag('seenWelcome', true)
    openNew()
  })
}

function tagOptions() {
  const tags = new Set(['Work', 'Freelance', 'Personal'])
  for (const n of store.liveNotes()) if (n.tag) tags.add(n.tag)
  return [...tags].map((t) => `<option value="${esc(t)}"></option>`).join('')
}

function priorityChips(sel) {
  return [1, 2, 3]
    .map((p) => `<button type="button" class="chip ${sel === p ? 'on' : ''}" data-prio="${p}" aria-label="${p}" aria-pressed="${sel === p}"><span class="ldot p${p}"></span>${p}</button>`)
    .join('')
}

function swatches(sel) {
  return COLORS.map(
    (c) => `<button type="button" class="swatch ${sel === c ? 'on' : ''}" data-color="${c}" style="background:var(--c-${c})" aria-label="Note colour" title="${c}" aria-pressed="${sel === c}"></button>`
  ).join('')
}

function wireChoice(dlg, attr, onPick) {
  dlg.querySelectorAll(`[data-${attr}]`).forEach((b) =>
    b.addEventListener('click', () => {
      if (b.disabled) return
      dlg.querySelectorAll(`[data-${attr}]`).forEach((x) => {
        x.classList.toggle('on', x === b)
        x.setAttribute('aria-pressed', x === b)
      })
      onPick(b.dataset[attr])
    })
  )
}

function wireCounter(dlg) {
  const ta = dlg.querySelector('[name="title"]')
  const ctr = dlg.querySelector('.ctr')
  const upd = () => (ctr.textContent = `${ta.value.length}/80`)
  ta.addEventListener('input', upd)
  upd()
  return ta
}

function dueTagHTML(f) {
  const open = f.due || f.tag ? 'open' : ''
  return `<details class="more" ${open}>
    <summary>Due date and tag</summary>
    <div class="field"><label class="field-label" for="f-due">Due date</label><input class="input" id="f-due" type="date" name="due" value="${esc(f.due || '')}"></div>
    <div class="field" style="margin-bottom:0"><label class="field-label" for="f-tag">Tag</label><input class="input" id="f-tag" name="tag" list="tag-list" placeholder="Work, Freelance, Personal" value="${esc(f.tag || '')}" autocomplete="off"><datalist id="tag-list">${tagOptions()}</datalist></div>
  </details>`
}

function wireMic(dlg, ta, setPriority) {
  const btn = dlg.querySelector('.mic')
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition
  let rec = null
  btn.addEventListener('click', () => {
    if (!SR) return toast("Voice input isn't available in this browser")
    if (rec) {
      rec.stop()
      return
    }
    rec = new SR()
    rec.lang = navigator.language || 'en-US'
    rec.interimResults = true
    rec.continuous = false
    const base = ta.value ? ta.value.trim() + ' ' : ''
    btn.classList.add('listening')
    rec.onresult = (e) => {
      let text = ''
      for (const r of e.results) text += r[0].transcript
      const m = text.match(/\bpriority\s*(one|two|three|1|2|3)\b/i)
      if (m) {
        const p = { one: 1, two: 2, three: 3 }[m[1].toLowerCase()] || Number(m[1])
        setPriority(p)
        text = text.replace(m[0], '').replace(/\s{2,}/g, ' ').trim()
      }
      ta.value = (base + text).slice(0, 80)
      ta.dispatchEvent(new Event('input'))
    }
    rec.onerror = (e) => {
      if (e.error === 'not-allowed') toast('Microphone permission was blocked')
    }
    rec.onend = () => {
      btn.classList.remove('listening')
      rec = null
    }
    rec.start()
  })
}

function openNew(defaults = {}) {
  const limit = store.get().settings.wipLimit
  const active = store.activeCount()
  const full = active >= limit
  const f = { priority: 2, color: 'yellow', fullKit: false, where: full ? 'later' : 'waiting', ...defaults }
  const dlg = openDialog(
    `<div class="dlg-head"><h3>New note</h3><button class="x" data-r="x" aria-label="Close">×</button></div>
     <div class="field">
       <div class="field-label"><label for="f-title">Note</label><span class="ctr">0/80</span></div>
       <div class="title-row">
         <textarea class="textarea" id="f-title" name="title" maxlength="80" rows="3" placeholder="What needs doing?" aria-label="Note"></textarea>
         <button type="button" class="mic" aria-label="Speak instead of typing">${ICON.mic}</button>
       </div>
       <p class="help-text">Type it, or tap the mic and speak. Say "priority one" for a red dot.</p>
     </div>
     <div class="field"><div class="field-label">Priority</div><div class="chips">${priorityChips(f.priority)}</div></div>
     <div class="field" style="margin-bottom:12px"><div class="field-label">Colour</div><div class="swatches">${swatches(f.color)}</div></div>
     <label class="check"><input type="checkbox" name="fullKit" ${f.fullKit ? 'checked' : ''}> Full kit is ready</label>
     <div class="field"><div class="field-label">Stick it on</div>
       <div class="chips">
         <button type="button" class="chip ${f.where === 'waiting' ? 'on' : ''}" data-where="waiting" ${full ? 'disabled' : ''}>Board (Waiting)</button>
         <button type="button" class="chip ${f.where === 'later' ? 'on' : ''}" data-where="later">Later pile</button>
       </div>
       ${full ? `<p class="notice">Your board is full (${active} / ${limit} active), so this note will go to the <b>Later pile</b>, not the board. Pull it onto the board when a slot frees up.</p>` : ''}
     </div>
     <div class="field"><label class="field-label" for="f-body">Notes</label><textarea class="textarea notes-area" id="f-body" name="body" placeholder="What does this involve? What's in the full kit?"></textarea></div>
     ${dueTagHTML({})}
     <button class="btn-primary" data-r="save">${f.where === 'later' ? 'Add to Later pile' : 'Stick it'}</button>`,
    { kind: 'new' }
  )
  const ta = wireCounter(dlg)
  const saveBtn = dlg.querySelector('[data-r="save"]')
  const setPrio = (p) => {
    f.priority = Number(p)
    dlg.querySelectorAll('[data-prio]').forEach((x) => {
      x.classList.toggle('on', Number(x.dataset.prio) === f.priority)
      x.setAttribute('aria-pressed', Number(x.dataset.prio) === f.priority)
    })
  }
  wireChoice(dlg, 'prio', setPrio)
  wireChoice(dlg, 'color', (c) => (f.color = c))
  wireChoice(dlg, 'where', (w) => {
    f.where = w
    saveBtn.textContent = w === 'later' ? 'Add to Later pile' : 'Stick it'
  })
  wireMic(dlg, ta, setPrio)
  dlg.querySelector('[data-r="x"]').addEventListener('click', () => closeDialog())
  const submit = () => {
    const title = ta.value.trim()
    if (!title) {
      ta.focus()
      return
    }
    const where = store.activeCount() >= store.get().settings.wipLimit ? 'later' : f.where
    store.createNote({
      title,
      body: dlg.querySelector('[name="body"]').value.trim(),
      priority: f.priority,
      color: f.color,
      fullKit: dlg.querySelector('[name="fullKit"]').checked,
      status: where,
      due: dlg.querySelector('[name="due"]').value || null,
      tag: dlg.querySelector('[name="tag"]').value.trim() || null
    })
    closeDialog()
    toast(where === 'later' ? 'Added to the Later pile' : 'Stuck on Waiting')
  }
  saveBtn.addEventListener('click', submit)
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      submit()
    }
  })
  setTimeout(() => ta.focus(), 30)
}

function openView(id) {
  const n = store.note(id)
  if (!n) return closeDialog()
  const rows = [
    ['Where', LABEL[n.status]],
    ['Priority', String(n.priority)],
    ['Full kit', n.fullKit ? 'Ready ✓' : 'Not yet']
  ]
  if (n.due) rows.push(['Due', fmtDue(n.due)])
  if (n.tag) rows.push(['Tag', n.tag])
  if (n.help) rows.push(['Help', n.help])
  rows.push(['Added', new Date(n.createdAt).toLocaleDateString()])
  if (n.status === 'done' && n.completedAt) rows.push(['Done', new Date(n.completedAt).toLocaleDateString()])
  const dlg = openDialog(
    `<div class="dlg-head"><button class="x" data-r="x" aria-label="Close">×</button></div>
     <div class="preview note-preview c-${esc(n.color)} ${n.status === 'done' ? 'is-done' : ''}" style="background:var(--c-${esc(n.color)})">
       <span class="dot p${n.priority}" aria-hidden="true"></span>
       <h4>${esc(n.title)}</h4>
       ${n.body ? `<div class="body">${esc(n.body)}</div>` : ''}
     </div>
     <dl class="facts">${rows.map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join('')}</dl>
     <div class="field move-field">
       <div class="field-label" id="mv-label">Move to</div>
       <div class="chips move-chips" role="group" aria-labelledby="mv-label">${MOVE_ORDER.map(
         (s) =>
           `<button type="button" class="chip ${s === n.status ? 'here' : ''}" data-to="${s}" aria-pressed="false" ${s === n.status ? 'disabled title="Already here"' : ''}>${LABEL[s]}</button>`
       ).join('')}</div>
     </div>
     <div class="move-confirm" hidden>
       <button class="btn-primary" data-r="move"></button>
       <button class="btn-secondary" data-r="cancel-move">Cancel</button>
     </div>
     <div class="view-actions">
       <button class="btn-primary" data-r="edit">Edit</button>
       <button class="btn-delete" data-r="del" aria-label="Delete note" title="Delete note">${ICON.trash}</button>
     </div>`,
    { kind: 'view' }
  )
  dlg.querySelector('[data-r="x"]').addEventListener('click', () => closeDialog())
  const editBtn = dlg.querySelector('[data-r="edit"]')
  editBtn.addEventListener('click', () => openEdit(id))
  const actions = dlg.querySelector('.view-actions')
  dlg.querySelector('.view-actions [data-r="del"]').addEventListener('click', () => {
    closeDialog()
    doDelete(id)
  })
  const confirmBox = dlg.querySelector('.move-confirm')
  const moveBtn = dlg.querySelector('[data-r="move"]')
  const chips = dlg.querySelectorAll('[data-to]')
  let target = null
  const pick = (to) => {
    target = to
    chips.forEach((c) => {
      c.classList.toggle('on', c.dataset.to === to)
      c.setAttribute('aria-pressed', c.dataset.to === to)
    })
    confirmBox.hidden = !to
    actions.hidden = !!to
    if (to) moveBtn.textContent = `Move to ${LABEL[to]}`
  }
  chips.forEach((c) => c.addEventListener('click', () => !c.disabled && pick(target === c.dataset.to ? null : c.dataset.to)))
  dlg.querySelector('[data-r="cancel-move"]').addEventListener('click', () => pick(null))
  moveBtn.addEventListener('click', () => {
    if (!target) return
    closeDialog()
    requestMove(id, target)
  })
}

function openEdit(id) {
  const n = store.note(id)
  if (!n) return closeDialog()
  const f = { priority: n.priority, color: n.color }
  const dlg = openDialog(
    `<div class="dlg-head"><h3>Edit note</h3><button class="x" data-r="x" aria-label="Back to note">×</button></div>
     <div class="field">
       <div class="field-label"><label for="f-title">Note</label><span class="ctr">0/80</span></div>
       <textarea class="textarea" id="f-title" name="title" maxlength="80" rows="3" placeholder="What needs doing?" aria-label="Note">${esc(n.title)}</textarea>
     </div>
     <div class="field"><label class="field-label" for="f-body">Notes</label><textarea class="textarea notes-area" id="f-body" name="body" placeholder="What does this involve? What's in the full kit?">${esc(n.body)}</textarea></div>
     <div class="field"><div class="field-label">Priority</div><div class="chips">${priorityChips(n.priority)}</div></div>
     <div class="field" style="margin-bottom:12px"><div class="field-label">Colour</div><div class="swatches">${swatches(n.color)}</div></div>
     <label class="check"><input type="checkbox" name="fullKit" ${n.fullKit ? 'checked' : ''}> Full kit is ready</label>
     ${n.status === 'help' || n.help ? `<div class="field"><label class="field-label" for="f-help">Who can help?</label><input class="input" id="f-help" name="help" placeholder="e.g. PM to share user notes" value="${esc(n.help || '')}"></div>` : ''}
     ${dueTagHTML(n)}
     <button class="btn-primary" data-r="save">Done</button>
     <button class="btn-danger-link" data-r="del">Delete note</button>`,
    { kind: 'edit', onDismiss: () => openView(id) }
  )
  const ta = wireCounter(dlg)
  wireChoice(dlg, 'prio', (p) => (f.priority = Number(p)))
  wireChoice(dlg, 'color', (c) => (f.color = c))
  dlg.querySelector('[data-r="x"]').addEventListener('click', () => openView(id))
  dlg.querySelector('[data-r="save"]').addEventListener('click', () => {
    const title = ta.value.trim()
    if (!title) return ta.focus()
    const helpEl = dlg.querySelector('[name="help"]')
    store.updateNote(id, {
      title,
      body: dlg.querySelector('[name="body"]').value.trim(),
      priority: f.priority,
      color: f.color,
      fullKit: dlg.querySelector('[name="fullKit"]').checked,
      due: dlg.querySelector('[name="due"]').value || null,
      tag: dlg.querySelector('[name="tag"]').value.trim() || null,
      ...(helpEl ? { help: helpEl.value.trim() || null } : {})
    })
    openView(id)
  })
  dlg.querySelector('[data-r="del"]').addEventListener('click', () => {
    closeDialog()
    doDelete(id)
  })
}

function toggleStack(box, p) {
  const key = `${box}:${p}`
  if (ui.open.has(key)) ui.open.delete(key)
  else ui.open.add(key)
  render()
}

// ---------------------------------------------------------------- WIP guard

// Notes to send to the Later pile so the board fits the limit:
// Waiting first, then Help Needed, then In Process; lowest priority, newest first.
function overflowIds(notes, limit) {
  const active = notes.filter((n) => !n.deleted && ACTIVE.includes(n.status))
  const extra = active.length - limit
  if (extra <= 0) return []
  const rank = { waiting: 0, help: 1, inprocess: 2 }
  return active
    .sort((a, b) => rank[a.status] - rank[b.status] || b.priority - a.priority || Date.parse(b.enteredAt) - Date.parse(a.enteredAt))
    .slice(0, extra)
    .map((n) => n.id)
}

function parkExtras() {
  const ids = overflowIds(store.liveNotes(), store.get().settings.wipLimit)
  if (!ids.length) return
  const snap = store.snapshot(ids)
  for (const id of ids) store.moveNote(id, 'later')
  toast(`Moved ${ids.length} note${ids.length === 1 ? '' : 's'} to the Later pile`, snap)
}

// Would undoing this snapshot push the board over its WIP limit?
function undoWouldOverflow(snap) {
  const now = store.activeCount()
  let after = now
  for (const s of snap.notes) {
    const cur = store.note(s.id)
    if (cur && ACTIVE.includes(cur.status)) after--
    if (!s.missing && !s.deleted && ACTIVE.includes(s.status)) after++
  }
  return after > snap.wipLimit && after > now
}

function askHelp(id) {
  const n = store.note(id)
  const dlg = openDialog(
    `<h3>Who can help?</h3>
     <p style="margin-bottom:12px">Ask for help today. Note what you need and from whom.</p>
     <input class="input" name="help" placeholder="e.g. PM to share user notes" aria-label="e.g. PM to share user notes" value="${esc(n?.help || '')}" style="margin-bottom:30px">
     <button class="btn-primary" data-r="save">Save</button>
     <button class="btn-secondary" data-r="skip">Skip</button>`,
    { small: true, role: 'alertdialog' }
  )
  const inp = dlg.querySelector('input')
  const save = () => {
    const v = inp.value.trim()
    if (v) store.updateNote(id, { help: v })
    closeDialog()
  }
  dlg.querySelector('[data-r="save"]').addEventListener('click', save)
  inp.addEventListener('keydown', (e) => e.key === 'Enter' && save())
  dlg.querySelector('[data-r="skip"]').addEventListener('click', () => closeDialog())
  setTimeout(() => inp.focus(), 30)
}

// ---------------------------------------------------------------- moves

function doDelete(id) {
  const snap = store.snapshot([id])
  store.deleteNote(id)
  toast('Note deleted', snap, { ms: DELETE_UNDO_MS })
}

function requestMove(id, to) {
  const n = store.note(id)
  if (!n) return
  if (to === 'delete') return doDelete(id)
  if (to === n.status) return
  const limit = store.get().settings.wipLimit
  const entering = ACTIVE.includes(to) && !ACTIVE.includes(n.status)
  const active = store.activeCount()
  const snap = store.snapshot([id])
  if (entering && active >= limit) {
    return alertDialog({
      title: 'WIP limit reached',
      html: `You have ${active} of ${limit} active notes. Finish one, or move one back to Later, before pulling a new one in.`,
      primary: 'Got it',
      secondary: `Raise limit to ${limit + 1}`,
      onSecondary: () => {
        store.setWipLimit(limit + 1)
        continueMove(id, to, snap)
      }
    })
  }
  continueMove(id, to, snap)
}

function continueMove(id, to, snap) {
  const n = store.note(id)
  if (!n) return
  if (to === 'inprocess' && !n.fullKit) {
    return alertDialog({
      title: 'Get the full kit first',
      html: `<b>${esc(n.title)}</b> doesn't have its full kit yet. Before starting, make sure you have everything needed to finish it: info, inputs, approvals, tools. Getting the full kit is the work right now.`,
      primary: 'Keep it where it is',
      secondary: 'Full kit is ready, start it',
      onSecondary: () => finishMove(id, to, snap, { fullKit: true })
    })
  }
  finishMove(id, to, snap)
}

function finishMove(id, to, snap, extra = {}) {
  store.moveNote(id, to, extra)
  toast(MOVED[to], snap)
  if (to === 'help') askHelp(id)
}

// ---------------------------------------------------------------- backup

function exportData() {
  const s = store.get()
  return {
    app: 'wip-board',
    version: 1,
    exportedAt: new Date().toISOString(),
    settings: { wipLimit: s.settings.wipLimit },
    notes: store.liveNotes().map(({ updatedAt, deleted, ...n }) => n)
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function toISO(v) {
  if (v === undefined || v === null || v === '') return null
  const d = typeof v === 'number' ? new Date(v) : new Date(String(v))
  return isNaN(d) ? null : d.toISOString()
}

function toDay(v) {
  if (!v) return null
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return v
  const d = new Date(v)
  return isNaN(d) ? null : localDay(d)
}

function mapStatus(v) {
  const s = String(v ?? '').toLowerCase().replace(/[^a-z]/g, '')
  if (['inprocess', 'inprogress', 'doing', 'active', 'started', 'wip'].includes(s)) return 'inprocess'
  if (['help', 'helpneeded', 'blocked', 'stuck', 'needhelp'].includes(s)) return 'help'
  if (['done', 'completed', 'complete', 'finished'].includes(s)) return 'done'
  if (['later', 'laterpile', 'parked', 'parking', 'parkinglot', 'someday', 'pile'].includes(s)) return 'later'
  return 'waiting'
}

function normalizeNote(x) {
  if (!x || typeof x !== 'object') return null
  const title = String(x.title ?? x.text ?? x.name ?? x.task ?? x.label ?? '').trim().slice(0, 200)
  if (!title) return null
  const status = mapStatus(x.status ?? x.column ?? x.box ?? x.lane ?? x.where ?? x.state ?? x.list)
  const createdAt = toISO(x.createdAt ?? x.created ?? x.added ?? x.created_at ?? x.addedAt) || new Date().toISOString()
  const enteredAt = toISO(x.enteredAt ?? x.movedAt ?? x.since ?? x.entered_at ?? x.boxSince) || createdAt
  let color = String(x.color ?? x.colour ?? 'yellow').toLowerCase()
  if (!COLORS.includes(color)) color = 'yellow'
  const p = Number(x.priority ?? x.prio ?? x.p ?? 2)
  return {
    id: UUID_RE.test(String(x.id)) ? String(x.id) : store.uuid(),
    title,
    body: String(x.body ?? x.notes ?? x.details ?? x.description ?? x.note ?? '').trim(),
    status,
    priority: [1, 2, 3].includes(p) ? p : 2,
    color,
    fullKit: Boolean(x.fullKit ?? x.full_kit ?? x.fullkit ?? x.kit ?? false),
    due: toDay(x.due ?? x.dueDate ?? x.due_date),
    tag: x.tag ? String(x.tag) : null,
    help: x.help ? String(x.help) : null,
    createdAt,
    enteredAt,
    completedAt: toISO(x.completedAt ?? x.doneAt ?? x.completed_at) || (status === 'done' ? enteredAt : null),
    deleted: false
  }
}

function parseBackup(text) {
  const data = JSON.parse(text)
  let arr = Array.isArray(data) ? data : data.notes ?? data.cards ?? data.items ?? data.tasks ?? data.board?.notes
  if (arr && !Array.isArray(arr) && typeof arr === 'object') arr = Object.values(arr)
  if (!Array.isArray(arr)) throw new Error("This doesn't look like a WIP Board backup.")
  const notes = arr.map(normalizeNote).filter(Boolean)
  const lim = Number(data.settings?.wipLimit ?? data.wipLimit ?? data.limit ?? data.settings?.limit ?? data.wip)
  return { notes, wipLimit: lim >= 1 && lim <= 50 ? lim : null }
}

function openBackup() {
  const signedIn = sync.isSignedIn()
  const dlg = openDialog(
    `<div class="dlg-head"><h3>Backup</h3><button class="x" data-r="x" aria-label="Close">×</button></div>
     <p class="fine" style="margin-bottom:24px">${
       signedIn
         ? 'Your board is saved on this device and synced to your account, so it follows you to your other devices. A backup file is still a good safety net.'
         : 'Your board lives only in this browser on this device until you sign in to sync. Save a backup now and then, and use it to move your board to another device.'
     }</p>
     <button class="btn-primary" data-r="dl">Download backup file</button>
     <button class="btn-secondary" data-r="copy">Copy backup text</button>
     <button class="btn-secondary" data-r="file">Restore from file</button>
     <input type="file" accept="application/json,.json,.txt" hidden>
     <details class="more" style="margin:18px 0 0">
       <summary>Restore from pasted text</summary>
       <textarea class="textarea" placeholder="Paste backup text here" aria-label="Paste backup text here"></textarea>
       <button class="btn-secondary" data-r="paste" style="margin-top:12px">Restore</button>
     </details>
     <p class="msg" aria-live="polite"></p>`,
    { kind: 'backup' }
  )
  const msg = dlg.querySelector('.msg')
  const say = (t, cls = '') => {
    msg.textContent = t
    msg.className = 'msg ' + cls
  }
  const json = () => JSON.stringify(exportData(), null, 2)
  dlg.querySelector('[data-r="x"]').addEventListener('click', () => closeDialog())
  dlg.querySelector('[data-r="dl"]').addEventListener('click', () => {
    const blob = new Blob([json()], { type: 'application/json' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = `wip-board-backup-${todayKey()}.json`
    document.body.append(a)
    a.click()
    a.remove()
    setTimeout(() => URL.revokeObjectURL(a.href), 1000)
    say('Backup file saved.')
  })
  dlg.querySelector('[data-r="copy"]').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(json())
      say('Copied. Paste it into a note or file to keep it safe.')
    } catch {
      const ta = dlg.querySelector('details textarea')
      dlg.querySelector('details').open = true
      ta.value = json()
      ta.select()
      say("Couldn't reach the clipboard, so the backup is in the box above. Copy it from there.")
    }
  })
  const restore = (text) => {
    let parsed
    try {
      parsed = parseBackup(text)
    } catch (e) {
      return say(e.message.startsWith('This') ? e.message : "That text isn't a valid backup.", 'err')
    }
    alertDialog({
      title: 'Replace your board?',
      html: `This backup has ${parsed.notes.length} note${parsed.notes.length === 1 ? '' : 's'}. Restoring replaces everything on your board now.`,
      primary: 'Keep my board',
      secondary: 'Replace with backup',
      onPrimary: () => openBackup(),
      onSecondary: () => {
        // never restore a board that breaks the WIP limit: extras go to the Later pile
        const limit = parsed.wipLimit || store.get().settings.wipLimit
        const park = new Set(overflowIds(parsed.notes, limit))
        const notes = parsed.notes.map((n) => (park.has(n.id) ? { ...n, status: 'later', completedAt: null } : n))
        store.replaceBoard(notes, parsed.wipLimit)
        const base = `Restored ${notes.length} note${notes.length === 1 ? '' : 's'}`
        toast(park.size ? `${base}. ${park.size} went to the Later pile to fit your WIP limit.` : base)
      }
    })
  }
  const fileInput = dlg.querySelector('input[type="file"]')
  dlg.querySelector('[data-r="file"]').addEventListener('click', () => fileInput.click())
  fileInput.addEventListener('change', async () => {
    const file = fileInput.files[0]
    if (file) restore(await file.text())
  })
  dlg.querySelector('[data-r="paste"]').addEventListener('click', () => {
    const t = dlg.querySelector('details textarea').value.trim()
    if (!t) return say('Paste your backup text first.', 'err')
    restore(t)
  })
}

// ---------------------------------------------------------------- sync dialog

let authMode = 'in'

function statusText(s) {
  const when = s.lastSyncedAt ? new Date(s.lastSyncedAt).toLocaleString() : 'not yet'
  switch (s.state) {
    case 'synced': return `All changes synced. Last sync ${when}.`
    case 'syncing': return 'Syncing…'
    case 'pending': return `${s.pending} change${s.pending === 1 ? '' : 's'} waiting to sync.`
    case 'offline': return `You're offline. ${s.pending ? `${s.pending} change${s.pending === 1 ? '' : 's'} will sync` : 'Changes will sync'} when you're back online.`
    case 'error': return `Sync hit a problem and will retry: ${s.message}`
    default: return 'Not syncing.'
  }
}

function renderSyncDialog(force = false) {
  const s = sync.getStatus()
  const dlg = current?.dlg
  if (!dlg) return
  const box = dlg.querySelector('.sync-body')
  if (!box) return
  if (!sync.enabled) {
    box.innerHTML = '<p class="fine">Sync is not configured for this copy of the app. Your board is saved on this device.</p>'
    return
  }
  const view = sync.isSignedIn() ? 'signed' : 'auth-' + authMode
  if (!force && box.dataset.view === view) {
    // only refresh the live status line; never wipe what the user is typing
    const line = box.querySelector('.status-line')
    if (line) {
      line.querySelector('.sync-chip').dataset.state = s.state
      line.lastChild.textContent = statusText(s)
    }
    return
  }
  box.dataset.view = view
  if (sync.isSignedIn()) {
    box.innerHTML = `
      <p class="status-line"><span class="sync-chip" data-state="${s.state}" style="position:static;transform:none;padding:4px"><span class="sync-dot"></span></span><span>${esc(statusText(s))}</span></p>
      <p class="fine">Signed in as <b>${esc(s.email || '')}</b>. Your board works offline and syncs whenever you're connected.</p>
      <button class="btn-primary" data-r="now">Sync now</button>
      <button class="btn-secondary" data-r="out">Sign out</button>`
    box.querySelector('[data-r="now"]').addEventListener('click', () => sync.syncNow())
    box.querySelector('[data-r="out"]').addEventListener('click', async () => {
      if (store.pendingCount() && !confirm('Some changes have not synced yet. Sign out anyway? They stay on this device.')) return
      await sync.signOut()
      toast('Signed out. Your board stays on this device.')
      renderSyncDialog()
    })
    return
  }
  box.innerHTML = `
    <p class="fine">Your board is saved on this device and works offline. Sign in to back it up to your account and keep your phone and computer in sync.</p>
    <div class="auth-tabs chips">
      <button type="button" class="chip ${authMode === 'in' ? 'on' : ''}" data-mode="in">Sign in</button>
      <button type="button" class="chip ${authMode === 'up' ? 'on' : ''}" data-mode="up">Create account</button>
    </div>
    <form class="auth-form" novalidate>
      <div class="field"><label class="field-label" for="a-email">Email</label><input class="input" id="a-email" name="email" type="email" autocomplete="email" inputmode="email" required></div>
      <div class="field"><label class="field-label" for="a-pass">Password</label><input class="input" id="a-pass" name="password" type="password" autocomplete="${authMode === 'in' ? 'current-password' : 'new-password'}" minlength="6" required></div>
      <button class="btn-primary" type="submit">${authMode === 'in' ? 'Sign in' : 'Create account'}</button>
    </form>
    ${authMode === 'in' ? '<button class="linkish" data-r="forgot">Forgot password?</button>' : ''}
    <p class="msg" aria-live="polite"></p>`
  const msg = box.querySelector('.msg')
  const say = (t, cls = '') => {
    msg.textContent = t
    msg.className = 'msg ' + cls
  }
  box.querySelectorAll('[data-mode]').forEach((b) =>
    b.addEventListener('click', () => {
      authMode = b.dataset.mode
      renderSyncDialog(true)
    })
  )
  const form = box.querySelector('form')
  form.addEventListener('submit', async (e) => {
    e.preventDefault()
    const email = form.email.value.trim()
    const password = form.password.value
    if (!email || !password) return say('Enter your email and password.', 'err')
    if (!navigator.onLine) return say("You're offline. Connect to the internet to sign in.", 'err')
    const btn = form.querySelector('button')
    btn.disabled = true
    try {
      if (authMode === 'in') {
        await sync.signIn(email, password)
        toast('Signed in. Syncing your board')
      } else {
        if (password.length < 6) throw new Error('Use at least 6 characters for the password.')
        const r = await sync.signUp(email, password)
        if (r.needsConfirm) {
          authMode = 'in'
          renderSyncDialog(true)
          const m = current?.dlg?.querySelector('.msg')
          if (m) {
            m.className = 'msg ok'
            m.textContent = 'Account created. Check your email to confirm it, then sign in here.'
          }
          const em = current?.dlg?.querySelector('[name="email"]')
          if (em) em.value = email
          return
        }
        toast('Account created. Syncing your board')
      }
    } catch (err) {
      say(err.message || 'Something went wrong.', 'err')
    } finally {
      btn.disabled = false
    }
  })
  box.querySelector('[data-r="forgot"]')?.addEventListener('click', async () => {
    const email = form.email.value.trim()
    if (!email) return say('Enter your email above first.', 'err')
    try {
      await sync.resetPassword(email)
      say('Check your email for a link to reset your password.', 'ok')
    } catch (err) {
      say(err.message, 'err')
    }
  })
}

function openSync() {
  const dlg = openDialog(
    `<div class="dlg-head"><h3>Sync</h3><button class="x" data-r="x" aria-label="Close">×</button></div><div class="sync-body"></div>`,
    { kind: 'sync' }
  )
  dlg.querySelector('[data-r="x"]').addEventListener('click', () => closeDialog())
  renderSyncDialog(true)
}

function openRecovery() {
  const dlg = openDialog(
    `<div class="dlg-head"><h3>Set a new password</h3><button class="x" data-r="x" aria-label="Close">×</button></div>
     <div class="field"><label class="field-label" for="r-pass">New password</label><input class="input" id="r-pass" type="password" autocomplete="new-password" minlength="6"></div>
     <button class="btn-primary" data-r="save">Save password</button><p class="msg"></p>`,
    { kind: 'recovery' }
  )
  dlg.querySelector('[data-r="x"]').addEventListener('click', () => closeDialog())
  dlg.querySelector('[data-r="save"]').addEventListener('click', async () => {
    const v = dlg.querySelector('input').value
    const msg = dlg.querySelector('.msg')
    if (v.length < 6) {
      msg.className = 'msg err'
      msg.textContent = 'Use at least 6 characters.'
      return
    }
    try {
      await sync.updatePassword(v)
      closeDialog()
      toast('Password updated')
    } catch (err) {
      msg.className = 'msg err'
      msg.textContent = err.message
    }
  })
}

// ---------------------------------------------------------------- board clicks

let suppressClick = false

function onBoardClick(e) {
  if (suppressClick) {
    e.preventDefault()
    e.stopPropagation()
    return
  }
  const actEl = e.target.closest('[data-act]')
  const card = e.target.closest('.note[data-id]')
  if (actEl) {
    const act = actEl.dataset.act
    const s = store.get()
    switch (act) {
      case 'new': return openNew()
      case 'lower': {
        const next = s.settings.wipLimit - 1
        const active = store.activeCount()
        if (next < 1) return
        if (next < active)
          return toast(`You have ${active} active notes. Finish one or move it to Later before lowering the limit.`)
        store.setWipLimit(next)
        return
      }
      case 'park': return parkExtras()
      case 'raise':
        if (s.settings.wipLimit < 50) store.setWipLimit(s.settings.wipLimit + 1)
        return
      case 'focus':
        ui.focus = actEl.dataset.box
        render()
        window.scrollTo({ top: 0 })
        return
      case 'unfocus':
        ui.focus = null
        return render()
      case 'rules': return openRules(false)
      case 'backup': return openBackup()
      case 'sync': return openSync()
      case 'stack': return toggleStack(actEl.dataset.box, actEl.dataset.p)
      case 'prio': {
        const n = store.note(card.dataset.id)
        const p = (n.priority % 3) + 1
        store.updateNote(n.id, { priority: p })
        return toast(`Priority ${p}`)
      }
      case 'kit': {
        const n = store.note(card.dataset.id)
        store.updateNote(n.id, { fullKit: !n.fullKit })
        return toast(n.fullKit ? 'Full kit unmarked' : 'Full kit marked')
      }
    }
    return
  }
  if (card) openView(card.dataset.id)
}

sheet.addEventListener('click', onBoardClick)
aside.addEventListener('click', onBoardClick)

// ---------------------------------------------------------------- drag & drop
// Mouse: drag after a few pixels. Touch/pen: press and hold, then drag.

let press = null
let drag = null

function clearPress() {
  if (press) clearTimeout(press.timer)
  press = null
}

document.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || drag || current) return
  const card = e.target.closest('.note[data-id]')
  if (!card || e.target.closest('button') || !card.closest('#sheet, #aside')) return
  press = { id: card.dataset.id, card, x: e.clientX, y: e.clientY, lx: e.clientX, ly: e.clientY, pid: e.pointerId, type: e.pointerType, timer: null }
  if (e.pointerType !== 'mouse') {
    press.timer = setTimeout(() => {
      if (!press) return
      navigator.vibrate?.(12)
      startDrag(press.lx, press.ly)
    }, 380)
  }
})

document.addEventListener(
  'pointermove',
  (e) => {
    if (drag) {
      if (e.pointerId !== drag.pid) return
      e.preventDefault()
      moveDrag(e.clientX, e.clientY)
      return
    }
    if (!press || e.pointerId !== press.pid) return
    press.lx = e.clientX
    press.ly = e.clientY
    const dist = Math.hypot(e.clientX - press.x, e.clientY - press.y)
    if (press.type === 'mouse') {
      if (dist > 5) startDrag(e.clientX, e.clientY)
    } else if (dist > 10) clearPress() // it's a scroll
  },
  { passive: false }
)

document.addEventListener('pointerup', (e) => {
  if (drag && e.pointerId === drag.pid) endDrag(e.clientX, e.clientY)
  clearPress()
})
document.addEventListener('pointercancel', () => {
  if (drag) endDrag(null, null, true)
  clearPress()
})
document.addEventListener('touchmove', (e) => drag && e.cancelable && e.preventDefault(), { passive: false })
document.addEventListener('contextmenu', (e) => {
  if (e.target.closest('.note[data-id]') && (press || drag)) e.preventDefault()
})

function startDrag(x, y) {
  if (!press) return
  const { card, id, pid } = press
  const r = card.getBoundingClientRect()
  const ghost = card.cloneNode(true)
  ghost.classList.add('ghost')
  ghost.removeAttribute('data-id')
  ghost.style.width = r.width + 'px'
  ghost.style.height = r.height + 'px'
  document.body.append(ghost)
  drag = { id, pid, ghost, src: card, offX: x - r.left, offY: y - r.top, target: null }
  card.classList.add('dragging-src')
  document.body.classList.add('dragging')
  clearPress()
  moveDrag(x, y)
}

function moveDrag(x, y) {
  drag.ghost.style.left = x - drag.offX + 'px'
  drag.ghost.style.top = y - drag.offY + 'px'
  const el = document.elementFromPoint(x, y)
  const target = el ? el.closest('[data-drop]') : null
  if (target !== drag.target) {
    drag.target?.classList.remove('drop-hot')
    target?.classList.add('drop-hot')
    drag.target = target
  }
  // keep things reachable on long pages
  const edge = 48
  if (y < edge) window.scrollBy(0, -12)
  else if (y > window.innerHeight - edge) window.scrollBy(0, 12)
}

function endDrag(x, y, cancelled = false) {
  const { id, ghost, src, target } = drag
  ghost.remove()
  src.classList.remove('dragging-src')
  target?.classList.remove('drop-hot')
  document.body.classList.remove('dragging')
  drag = null
  suppressClick = true
  setTimeout(() => (suppressClick = false), 60)
  if (pendingRender) {
    pendingRender = false
    render()
  }
  if (!cancelled && target) requestMove(id, target.dataset.drop)
}

// ---------------------------------------------------------------- boot

store.subscribe(() => render())
sync.onStatus(updateChip)
sync.onPasswordRecovery(openRecovery)
render()
sync.init()

if (!store.get().seenWelcome) openRules(true)

// ---------------------------------------------------------------- column resizing
// Hover a vertical divider, hold and drag to change widths. Saved per device.

const LAYOUT_KEY = 'wipboard:layout'
const DEFAULT_LAYOUT = { laterW: 196, waiting: 9 / 19, inproc: 0.5 }
const STEP = { later: 16, waiting: 0.02, inproc: 0.03 }
let layout = loadLayout()
let resize = null

function loadLayout() {
  try {
    return { ...DEFAULT_LAYOUT, ...JSON.parse(localStorage.getItem(LAYOUT_KEY) || '{}') }
  } catch {
    return { ...DEFAULT_LAYOUT }
  }
}

function saveLayout() {
  try {
    localStorage.setItem(LAYOUT_KEY, JSON.stringify(layout))
  } catch {}
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v))

function applyLayout() {
  const el = root.querySelector('.app')
  const w = layout.waiting * 100
  const rest = 100 - w
  el.style.setProperty('--later-w', Math.round(layout.laterW) + 'px')
  el.style.setProperty('--c1', w.toFixed(2) + 'fr')
  el.style.setProperty('--c2', (rest * layout.inproc).toFixed(2) + 'fr')
  el.style.setProperty('--c3', (rest * (1 - layout.inproc)).toFixed(2) + 'fr')
}

function setDim(kind, value) {
  if (kind === 'later') layout.laterW = clamp(value, 150, Math.max(150, Math.min(640, window.innerWidth * 0.45)))
  else if (kind === 'waiting') layout.waiting = clamp(value, 0.18, 0.75)
  else layout.inproc = clamp(value, 0.2, 0.8)
  applyLayout()
}

function resizeTo(kind, x) {
  if (kind === 'later') return setDim('later', asideEl.getBoundingClientRect().right - x - 7)
  const board = sheet.querySelector('.board')
  if (!board) return
  const r = board.getBoundingClientRect()
  if (kind === 'waiting') return setDim('waiting', (x - r.left) / r.width)
  const start = r.left + r.width * layout.waiting
  setDim('inproc', (x - start) / (r.width * (1 - layout.waiting)))
}

document.addEventListener(
  'pointerdown',
  (e) => {
    const h = e.target.closest('[data-resize]')
    if (!h || e.button !== 0) return
    e.preventDefault()
    e.stopPropagation()
    resize = { kind: h.dataset.resize, pid: e.pointerId }
    try { h.setPointerCapture(e.pointerId) } catch {}
    h.classList.add('active')
    document.body.classList.add('resizing')
  },
  true
)

document.addEventListener(
  'pointermove',
  (e) => {
    if (!resize || e.pointerId !== resize.pid) return
    e.preventDefault()
    resizeTo(resize.kind, e.clientX)
  },
  { passive: false }
)

function endResize() {
  if (!resize) return
  resize = null
  document.querySelectorAll('[data-resize].active').forEach((h) => h.classList.remove('active'))
  document.body.classList.remove('resizing')
  saveLayout()
}
document.addEventListener('pointerup', endResize)
document.addEventListener('pointercancel', endResize)

document.addEventListener('dblclick', (e) => {
  const h = e.target.closest('[data-resize]')
  if (!h) return
  const k = h.dataset.resize
  const key = k === 'later' ? 'laterW' : k
  layout[key] = DEFAULT_LAYOUT[key]
  applyLayout()
  saveLayout()
  toast('Width reset')
})

document.addEventListener('keydown', (e) => {
  const h = e.target.closest?.('[data-resize]')
  if (!h || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return
  e.preventDefault()
  const k = h.dataset.resize
  const dir = e.key === 'ArrowRight' ? 1 : -1
  // the Later pile grows to the left, so its arrows feel reversed
  if (k === 'later') setDim('later', layout.laterW - dir * STEP.later)
  else setDim(k, layout[k] + dir * STEP[k])
  saveLayout()
})

applyLayout()

// keep "3d" ages and today's calendar cell current
setInterval(() => !drag && render(), 60000)

registerSW({ immediate: true })
