// Local-first store. The browser copy is the source of truth for the UI;
// every change is saved to localStorage at once and queued for sync.

const KEY = 'wipboard:v1'

export const STATUSES = ['waiting', 'inprocess', 'help', 'done', 'later']
export const ACTIVE = ['waiting', 'inprocess', 'help']
export const COLORS = ['yellow', 'pink', 'blue', 'green', 'orange', 'lavender']

const DEFAULT = () => ({
  notes: {},
  settings: { wipLimit: 5, updatedAt: 0 },
  dirty: {},            // note id -> updatedAt waiting to be pushed
  dirtySettings: false,
  seenWelcome: false,
  boundUser: null,      // Supabase user id this local board belongs to
  cursor: null,         // server_updated_at of the last pulled row
  lastSyncedAt: null
})

let state = load()
let lastStamp = 0
const listeners = new Set()

function load() {
  try {
    const raw = localStorage.getItem(KEY)
    if (!raw) return DEFAULT()
    return { ...DEFAULT(), ...JSON.parse(raw) }
  } catch {
    return DEFAULT()
  }
}

function save() {
  try {
    localStorage.setItem(KEY, JSON.stringify(state))
  } catch (e) {
    console.warn('Could not save board', e)
  }
}

function emit(reason) {
  for (const fn of listeners) fn(reason)
}

export function subscribe(fn) {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

export function get() {
  return state
}

// Strictly increasing client clock in ms, used for last-write-wins.
export function stamp() {
  const t = Math.max(Date.now(), lastStamp + 1)
  lastStamp = t
  return t
}

export function uuid() {
  if (crypto.randomUUID) return crypto.randomUUID()
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16)
  })
}

export function liveNotes() {
  return Object.values(state.notes).filter((n) => !n.deleted)
}

export function note(id) {
  const n = state.notes[id]
  return n && !n.deleted ? n : null
}

export function activeCount() {
  return liveNotes().filter((n) => ACTIVE.includes(n.status)).length
}

function touch(n) {
  n.updatedAt = stamp()
  state.notes[n.id] = n
  state.dirty[n.id] = n.updatedAt
}

export function createNote(fields) {
  const t = new Date().toISOString()
  const n = {
    id: uuid(),
    title: '',
    body: '',
    status: 'waiting',
    priority: 2,
    color: 'yellow',
    fullKit: false,
    due: null,
    tag: null,
    help: null,
    createdAt: t,
    enteredAt: t,
    completedAt: null,
    deleted: false,
    updatedAt: 0,
    ...fields
  }
  touch(n)
  save()
  emit('local')
  return n
}

export function updateNote(id, patch) {
  const cur = state.notes[id]
  if (!cur) return null
  const n = { ...cur, ...patch }
  touch(n)
  save()
  emit('local')
  return n
}

export function moveNote(id, status, extra = {}) {
  const cur = state.notes[id]
  if (!cur) return null
  const t = new Date().toISOString()
  const patch = { status, enteredAt: t, ...extra }
  if (status === 'done') patch.completedAt = t
  else patch.completedAt = null
  return updateNote(id, patch)
}

export function deleteNote(id) {
  return updateNote(id, { deleted: true })
}

export function setWipLimit(n) {
  const v = Math.max(1, Math.min(50, Math.round(n)))
  state.settings = { wipLimit: v, updatedAt: stamp() }
  state.dirtySettings = true
  save()
  emit('local')
}

export function setFlag(key, value) {
  state[key] = value
  save()
}

// Undo support: capture the notes (and limit) an action is about to change.
export function snapshot(ids = []) {
  return {
    notes: ids.map((id) => (state.notes[id] ? { ...state.notes[id] } : { id, missing: true })),
    wipLimit: state.settings.wipLimit
  }
}

export function restore(snap) {
  for (const s of snap.notes) {
    if (s.missing) {
      if (state.notes[s.id]) touch({ ...state.notes[s.id], deleted: true })
    } else {
      touch({ ...s })
    }
  }
  if (snap.wipLimit !== state.settings.wipLimit) {
    state.settings = { wipLimit: snap.wipLimit, updatedAt: stamp() }
    state.dirtySettings = true
  }
  save()
  emit('local')
}

// Replace the whole board (restore from backup). Old notes become tombstones
// so the deletion reaches the server too.
export function replaceBoard(notes, wipLimit) {
  for (const n of Object.values(state.notes)) {
    if (!n.deleted) touch({ ...n, deleted: true })
  }
  for (const n of notes) touch({ ...n, deleted: false })
  if (wipLimit) {
    state.settings = { wipLimit, updatedAt: stamp() }
    state.dirtySettings = true
  }
  save()
  emit('local')
}

// ---- sync helpers -------------------------------------------------------

export function pendingCount() {
  return Object.keys(state.dirty).length + (state.dirtySettings ? 1 : 0)
}

export function dirtyNotes() {
  return Object.keys(state.dirty)
    .map((id) => state.notes[id])
    .filter(Boolean)
}

export function markPushed(pushed) {
  for (const n of pushed) {
    if (state.dirty[n.id] === n.updatedAt) delete state.dirty[n.id]
  }
  save()
}

export function markSettingsPushed(updatedAt) {
  if (state.settings.updatedAt === updatedAt) state.dirtySettings = false
  save()
}

export function applyRemoteNotes(remote) {
  let changed = false
  for (const r of remote) {
    const local = state.notes[r.id]
    if (!local || r.updatedAt > local.updatedAt) {
      state.notes[r.id] = r
      if (state.dirty[r.id] !== undefined && state.dirty[r.id] <= r.updatedAt) delete state.dirty[r.id]
      changed = true
    } else if (r.updatedAt === local.updatedAt && state.dirty[r.id] === r.updatedAt) {
      delete state.dirty[r.id]
    }
  }
  if (changed) {
    save()
    emit('remote')
  }
  return changed
}

export function applyRemoteSettings(r) {
  if (!r) return
  if (r.updatedAt > state.settings.updatedAt) {
    state.settings = { wipLimit: r.wipLimit, updatedAt: r.updatedAt }
    state.dirtySettings = false
    save()
    emit('remote')
  }
}

// Called when a user signs in. A board that was never linked joins the
// account (all of it gets pushed); a board linked to someone else is cleared.
export function bindUser(userId) {
  if (state.boundUser === userId) return
  if (state.boundUser && state.boundUser !== userId) {
    const seen = state.seenWelcome
    state = { ...DEFAULT(), seenWelcome: seen }
  } else {
    for (const n of Object.values(state.notes)) state.dirty[n.id] = n.updatedAt
    if (state.settings.updatedAt) state.dirtySettings = true
  }
  state.boundUser = userId
  state.cursor = null
  save()
  emit('remote')
}

export function setCursor(c) {
  state.cursor = c
  state.lastSyncedAt = new Date().toISOString()
  save()
}
