// Offline-first sync with Supabase.
// Push: every locally changed note is upserted (the database keeps the newest
// write per note). Pull: rows changed on the server since our cursor are merged
// in. Runs on start, on reconnect, when the app comes to the foreground, a
// moment after each local change, on a timer, and on realtime events.

import { createClient } from '@supabase/supabase-js'
import { SUPABASE_URL, SUPABASE_KEY } from './config.js'
import * as store from './store.js'

export const enabled = Boolean(SUPABASE_URL && SUPABASE_KEY)

let client = null
let session = null
let running = false
let again = false
let timer = null
let retryMs = 2000
let channel = null
let statusListeners = new Set()

const status = { state: 'local', message: '', email: null }

export function getStatus() {
  return { ...status, pending: store.pendingCount(), lastSyncedAt: store.get().lastSyncedAt }
}

export function onStatus(fn) {
  statusListeners.add(fn)
  return () => statusListeners.delete(fn)
}

function setStatus(state, message = '') {
  status.state = state
  status.message = message
  for (const fn of statusListeners) fn(getStatus())
}

function refreshStatus() {
  if (!enabled || !session) return setStatus('local')
  if (!navigator.onLine) return setStatus('offline')
  if (status.state === 'syncing' || status.state === 'error') return setStatus(status.state, status.message)
  setStatus(store.pendingCount() ? 'pending' : 'synced')
}

const toRow = (n, userId) => ({
  id: n.id,
  user_id: userId,
  title: n.title,
  body: n.body || '',
  status: n.status,
  priority: n.priority,
  color: n.color,
  full_kit: !!n.fullKit,
  due_date: n.due || null,
  tag: n.tag || null,
  help: n.help || null,
  created_at: n.createdAt,
  entered_at: n.enteredAt,
  completed_at: n.completedAt || null,
  deleted: !!n.deleted,
  updated_at: n.updatedAt
})

const fromRow = (r) => ({
  id: r.id,
  title: r.title,
  body: r.body || '',
  status: r.status,
  priority: r.priority,
  color: r.color,
  fullKit: r.full_kit,
  due: r.due_date,
  tag: r.tag,
  help: r.help,
  createdAt: r.created_at,
  enteredAt: r.entered_at,
  completedAt: r.completed_at,
  deleted: r.deleted,
  updatedAt: Number(r.updated_at)
})

export function init() {
  if (!enabled) return setStatus('local')
  client = createClient(SUPABASE_URL, SUPABASE_KEY, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
    realtime: { params: { eventsPerSecond: 5 } }
  })

  client.auth.onAuthStateChange((event, s) => {
    if (event === 'PASSWORD_RECOVERY' && recoveryHandler) setTimeout(recoveryHandler, 0)
    const prevUser = session?.user?.id
    session = s
    status.email = s?.user?.email || null
    if (s) {
      if (prevUser !== s.user.id) {
        store.bindUser(s.user.id)
        startRealtime()
      }
      schedule(0)
    } else {
      stopRealtime()
    }
    refreshStatus()
  })

  window.addEventListener('online', () => { retryMs = 2000; schedule(0) })
  window.addEventListener('offline', refreshStatus)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') schedule(0)
  })
  setInterval(() => {
    if (document.visibilityState === 'visible') schedule(0)
  }, 60000)

  store.subscribe((reason) => {
    if (reason === 'local') {
      refreshStatus()
      schedule(700)
    }
  })
}

export function schedule(delay = 0) {
  if (!client) return
  clearTimeout(timer)
  timer = setTimeout(syncNow, delay)
}

export async function syncNow() {
  if (!client || !session) return refreshStatus()
  if (!navigator.onLine) return refreshStatus()
  if (running) { again = true; return }
  running = true
  setStatus('syncing')
  try {
    const userId = session.user.id

    // push notes
    const dirty = store.dirtyNotes()
    for (let i = 0; i < dirty.length; i += 200) {
      const batch = dirty.slice(i, i + 200).map((n) => ({ ...n }))
      const { error } = await client
        .from('wip_notes')
        .upsert(batch.map((n) => toRow(n, userId)), { onConflict: 'id' })
      if (error) throw error
      store.markPushed(batch)
    }

    // push settings
    const st = store.get()
    if (st.dirtySettings) {
      const { wipLimit, updatedAt } = st.settings
      const { error } = await client
        .from('wip_settings')
        .upsert({ user_id: userId, wip_limit: wipLimit, updated_at: updatedAt }, { onConflict: 'user_id' })
      if (error) throw error
      store.markSettingsPushed(updatedAt)
    }

    // pull notes changed since the cursor (with a small overlap; merging is idempotent)
    let cursor = store.get().cursor
    for (;;) {
      let q = client.from('wip_notes').select('*').order('server_updated_at', { ascending: true }).limit(1000)
      if (cursor) q = q.gte('server_updated_at', new Date(Date.parse(cursor) - 30000).toISOString())
      const { data, error } = await q
      if (error) throw error
      store.applyRemoteNotes(data.map(fromRow))
      if (data.length) cursor = data[data.length - 1].server_updated_at
      if (data.length < 1000) break
    }
    store.setCursor(cursor)

    // pull settings
    const { data: srow, error: serr } = await client.from('wip_settings').select('*').maybeSingle()
    if (serr) throw serr
    if (srow) store.applyRemoteSettings({ wipLimit: srow.wip_limit, updatedAt: Number(srow.updated_at) })

    retryMs = 2000
    status.state = 'synced'
    refreshStatus()
  } catch (err) {
    console.warn('Sync failed', err)
    if (!navigator.onLine) setStatus('offline')
    else setStatus('error', err?.message || 'Sync failed')
    clearTimeout(timer)
    timer = setTimeout(syncNow, retryMs)
    retryMs = Math.min(retryMs * 2, 60000)
  } finally {
    running = false
    if (again) { again = false; schedule(300) }
  }
}

function startRealtime() {
  stopRealtime()
  if (!session) return
  const uid = session.user.id
  channel = client
    .channel('wip-board-' + uid)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'wip_notes', filter: `user_id=eq.${uid}` }, (p) => {
      if (p.new && p.new.id) store.applyRemoteNotes([fromRow(p.new)])
    })
    .on('postgres_changes', { event: '*', schema: 'public', table: 'wip_settings', filter: `user_id=eq.${uid}` }, (p) => {
      if (p.new && p.new.user_id) store.applyRemoteSettings({ wipLimit: p.new.wip_limit, updatedAt: Number(p.new.updated_at) })
    })
    .subscribe()
}

function stopRealtime() {
  if (channel && client) client.removeChannel(channel)
  channel = null
}

// ---- auth ---------------------------------------------------------------

export async function signIn(email, password) {
  const { error } = await client.auth.signInWithPassword({ email, password })
  if (error) throw error
}

export async function signUp(email, password) {
  const { data, error } = await client.auth.signUp({
    email,
    password,
    options: { emailRedirectTo: location.origin }
  })
  if (error) throw error
  return { needsConfirm: !data.session }
}

export async function resetPassword(email) {
  const { error } = await client.auth.resetPasswordForEmail(email, { redirectTo: location.origin })
  if (error) throw error
}

let recoveryHandler = null
export function onPasswordRecovery(fn) {
  recoveryHandler = fn
}

export async function updatePassword(password) {
  const { error } = await client.auth.updateUser({ password })
  if (error) throw error
}

export async function signOut() {
  await client.auth.signOut({ scope: 'local' })
}

export function isSignedIn() {
  return !!session
}
