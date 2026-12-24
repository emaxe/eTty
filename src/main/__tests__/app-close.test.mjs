import test from 'node:test'
import assert from 'node:assert/strict'
import {
  AppCloseController,
  prepareWindowCloseExpression,
} from '../services/app-close-controller.js'
import { WindowCloseGate } from '../../renderer/core/window-close-gate.js'

const flush = () => new Promise(resolve => setImmediate(resolve))

function deferred() {
  let resolve
  const promise = new Promise(r => { resolve = r })
  return { promise, resolve }
}

function makeEvent() {
  return {
    prevented: 0,
    preventDefault() { this.prevented++ },
  }
}

function setup({
  prepare = async () => true,
  saveState = async () => {},
  teardownFn = () => {},
  chooseQuitWithoutSaving = () => false,
  crashed = false,
  loading = false,
  hasWindow = true,
} = {}) {
  const log = { errors: [], error(...args) { this.errors.push(args) } }
  const dialog = {
    shownErrors: [],
    choices: 0,
    showError(title, message) { this.shownErrors.push({ title, message }) },
    chooseQuitWithoutSaving() { this.choices++; return chooseQuitWithoutSaving() },
  }
  const calls = {
    teardown: 0, save: 0, prepare: 0, release: 0, cancel: 0,
    quit: 0, quitAttempts: 0, relaunch: 0, close: 0,
    prepareIds: [], releaseIds: [], cancelIds: [],
  }
  let controller
  let win = null
  let rendererLockId = null
  const app = {
    quit() {
      calls.quitAttempts++
      // В Electron app.quit() инициирует before-quit; отменённый before-quit отменяет выход.
      const ev = makeEvent()
      controller.requestBeforeQuit(ev)
      if (!ev.prevented) calls.quit++
    },
    relaunch() { calls.relaunch++ },
  }
  const dispatchClose = () => {
    const ev = makeEvent()
    controller.requestWindowClose(ev, win)
    if (!ev.prevented && win && !win.isDestroyed()) {
      win.destroyed = true
      if (win._allClosed) win._allClosed()
    }
    return ev
  }
  if (hasWindow) {
    const wc = {
      _listeners: new Map(),
      _crashed: crashed,
      _loading: loading,
      isDestroyed: () => win.destroyed,
      isCrashed: () => wc._crashed,
      isLoading: () => wc._loading,
      once(event, fn) {
        const list = wc._listeners.get(event) || []
        list.push(fn)
        wc._listeners.set(event, list)
      },
      removeListener(event, fn) {
        const list = wc._listeners.get(event) || []
        wc._listeners.set(event, list.filter(f => f !== fn))
      },
      emit(event) {
        for (const fn of [...(wc._listeners.get(event) || [])]) fn()
      },
      async executeJavaScript(expr) {
        const prepareMatch = /__prepareWindowClose\((\d+)\)/.exec(expr)
        if (prepareMatch) {
          calls.prepare++
          const id = Number(prepareMatch[1])
          calls.prepareIds.push(id)
          assert.equal(expr, prepareWindowCloseExpression(id))
          const result = await prepare(id)
          if (result === true) rendererLockId = id
          return result
        }
        const releaseMatch = /__releaseWindowClose\((\d+)\)/.exec(expr)
        if (releaseMatch) {
          calls.release++
          const id = Number(releaseMatch[1])
          calls.releaseIds.push(id)
          if (rendererLockId === id) rendererLockId = null
          return null
        }
        const cancelMatch = /__cancelWindowClose\((\d+)\)/.exec(expr)
        if (cancelMatch) {
          calls.cancel++
          const id = Number(cancelMatch[1])
          calls.cancelIds.push(id)
          if (rendererLockId === id) rendererLockId = null
          return null
        }
        return []
      },
    }
    win = {
      destroyed: false,
      webContents: wc,
      isDestroyed: () => win.destroyed || !hasWindow,
      close() {
        calls.close++
        dispatchClose()
      },
    }
  }
  controller = new AppCloseController({
    getWindow: () => win,
    app,
    dialog,
    log,
    saveState: async (w) => { calls.save++; return saveState(w) },
    teardown: () => { calls.teardown++; return teardownFn() },
  })
  if (win) {
    win._allClosed = () => controller.requestQuit()
  }
  return {
    controller, app, dialog, log, calls,
    get win() { return win },
    get rendererLockId() { return rendererLockId },
    dispatchClose,
  }
}

test('Q2/Q3: cancel window close leaves resources; retry succeeds and saves/tears down once', async () => {
  let allow = false
  const env = setup({ prepare: async () => allow })
  const ev = env.dispatchClose()
  assert.equal(ev.prevented, 1)
  await flush()
  assert.equal(env.calls.prepare, 1)
  assert.equal(env.calls.save, 0)
  assert.equal(env.calls.teardown, 0)
  assert.equal(env.calls.close, 0)
  assert.equal(env.calls.quit, 0)
  assert.equal(env.controller.state, 'idle')

  allow = true
  const ev2 = env.dispatchClose()
  assert.equal(ev2.prevented, 1)
  await flush()
  assert.equal(env.calls.prepare, 2)
  assert.equal(env.calls.save, 1)
  assert.equal(env.calls.teardown, 1)
  assert.equal(env.calls.close, 1)
  assert.equal(env.calls.quit, 1)
  assert.equal(env.win.destroyed, true)
})

test('Q2/Q3: Cmd/Ctrl+Q cancel leaves app alive; second quit succeeds once', async () => {
  let allow = false
  const env = setup({ prepare: async () => allow })
  const ev = makeEvent()
  env.controller.requestBeforeQuit(ev)
  assert.equal(ev.prevented, 1)
  await flush()
  assert.equal(env.calls.prepare, 1)
  assert.equal(env.calls.save, 0)
  assert.equal(env.calls.teardown, 0)
  assert.equal(env.calls.quit, 0)
  assert.equal(env.controller.state, 'idle')

  allow = true
  const ev2 = makeEvent()
  env.controller.requestBeforeQuit(ev2)
  assert.equal(ev2.prevented, 1)
  await flush()
  assert.equal(env.calls.prepare, 2)
  assert.equal(env.calls.save, 1)
  assert.equal(env.calls.teardown, 1)
  assert.equal(env.calls.quit, 1)
  assert.equal(env.calls.relaunch, 0)
})

test('Q3: double quit and quit during window-close decision never open a second dialog/chain', async () => {
  const gate = deferred()
  const env = setup({ prepare: () => gate.promise })
  const closeEv = env.dispatchClose()
  const ev1 = makeEvent()
  env.controller.requestBeforeQuit(ev1)
  const ev2 = makeEvent()
  env.controller.requestBeforeQuit(ev2)
  assert.equal(closeEv.prevented, 1)
  assert.equal(ev1.prevented, 1)
  assert.equal(ev2.prevented, 1)
  await flush()
  assert.equal(env.calls.prepare, 1)
  gate.resolve(false)
  await flush()
  assert.equal(env.calls.save, 0)
  assert.equal(env.calls.teardown, 0)
  assert.equal(env.calls.quit, 0)
  assert.equal(env.controller.state, 'idle')
})

test('Q3: successful quit with double before-quit does save/teardown/quit once', async () => {
  const gate = deferred()
  const env = setup({ prepare: () => gate.promise })
  const ev1 = makeEvent()
  env.controller.requestBeforeQuit(ev1)
  await flush()
  const ev2 = makeEvent()
  env.controller.requestBeforeQuit(ev2)
  assert.equal(ev1.prevented, 1)
  assert.equal(ev2.prevented, 1)
  assert.equal(env.calls.prepare, 1)
  gate.resolve(true)
  await flush()
  assert.equal(env.calls.save, 1)
  assert.equal(env.calls.teardown, 1)
  assert.equal(env.calls.quit, 1)
  // Повторный window-all-closed/quit не дублирует teardown/quit
  env.controller.requestQuit()
  await flush()
  assert.equal(env.calls.teardown, 1)
  assert.equal(env.calls.quit, 1)
})

test('Q3: no window quits without dialog; unavailable renderer requires explicit native choice (default cancel)', async () => {
  {
    const env = setup({ hasWindow: false })
    const ev = makeEvent()
    env.controller.requestBeforeQuit(ev)
    assert.equal(ev.prevented, 1)
    await flush()
    assert.equal(env.dialog.choices, 0)
    assert.equal(env.calls.save, 0)
    assert.equal(env.calls.teardown, 1)
    assert.equal(env.calls.quit, 1)
  }
  {
    const env = setup({ crashed: true, chooseQuitWithoutSaving: () => false })
    const ev = makeEvent()
    env.controller.requestBeforeQuit(ev)
    await flush()
    assert.equal(env.dialog.choices, 1)
    assert.equal(env.calls.teardown, 0)
    assert.equal(env.calls.quit, 0)
    assert.equal(env.controller.state, 'idle')

    let discard = true
    env.dialog.chooseQuitWithoutSaving = () => { env.dialog.choices++; return discard }
    const ev2 = makeEvent()
    env.controller.requestBeforeQuit(ev2)
    await flush()
    assert.equal(env.calls.teardown, 1)
    assert.equal(env.calls.quit, 1)
    assert.equal(env.calls.save, 0) // не трогаем упавший webContents
  }
  {
    const env = setup({ loading: true, chooseQuitWithoutSaving: () => false })
    env.controller.requestBeforeQuit(makeEvent())
    await flush()
    assert.equal(env.dialog.choices, 1)
    assert.equal(env.calls.prepare, 0)
    assert.equal(env.calls.teardown, 0)
  }
})

test('Q3: unresponsive event resolves by explicit native choice; renderer exception shows reason', async () => {
  {
    const gate = deferred()
    const env = setup({ prepare: () => gate.promise })
    let discard = false
    env.dialog.chooseQuitWithoutSaving = () => { env.dialog.choices++; return discard }
    env.controller.requestBeforeQuit(makeEvent())
    await flush()
    env.win.webContents.emit('unresponsive')
    await flush()
    assert.equal(env.dialog.choices, 1)
    assert.equal(env.controller.state, 'idle')
    gate.resolve(true) // поздний результат после отмены игнорируется
    await flush()
    assert.equal(env.calls.teardown, 0)
  }
  {
    const env = setup({ prepare: async () => { throw new Error('renderer boom') } })
    env.controller.requestBeforeQuit(makeEvent())
    await flush()
    assert.equal(env.dialog.shownErrors.length, 1)
    assert.match(env.dialog.shownErrors[0].message, /renderer boom/)
    assert.equal(env.calls.teardown, 0)
    assert.equal(env.controller.state, 'idle')
  }
})

test('Q3: saveState failure releases renderer lock, reports error, allows retry', async () => {
  let fail = true
  const env = setup({
    prepare: async () => true,
    saveState: async () => { if (fail) throw new Error('disk full') },
  })
  const ev = env.dispatchClose()
  assert.equal(ev.prevented, 1)
  await flush()
  assert.equal(env.calls.save, 1)
  assert.equal(env.calls.release, 1)
  assert.equal(env.dialog.shownErrors.length, 1)
  assert.equal(env.calls.close, 0)
  assert.equal(env.calls.teardown, 0)
  assert.equal(env.controller.state, 'idle')

  fail = false
  const ev2 = env.dispatchClose()
  assert.equal(ev2.prevented, 1)
  await flush()
  assert.equal(env.calls.save, 2)
  assert.equal(env.calls.close, 1)
  assert.equal(env.calls.teardown, 1)
})

test('Q3: close prevented by another handler rolls back granted lock and allows retry', async () => {
  const env = setup({ prepare: async () => true })
  env.win.close = () => { env.calls.close++ } // другой обработчик не даёт окну закрыться
  const ev = env.dispatchClose()
  assert.equal(ev.prevented, 1)
  await flush()
  await flush()
  assert.equal(env.calls.close, 1)
  assert.equal(env.calls.save, 1)
  assert.equal(env.calls.release, 1)
  assert.equal(env.calls.teardown, 0)
  assert.equal(env.controller.state, 'idle')

  // Повторная попытка после снятия блокировки снова проходит подготовку и сохраняет свежее состояние
  delete env.win.close
  env.win.close = function () { env.calls.close++; env.win.destroyed = true; env.win._allClosed?.() }
  const ev2 = env.dispatchClose()
  assert.equal(ev2.prevented, 1)
  await flush()
  await flush()
  assert.equal(env.calls.save, 2)
  assert.equal(env.calls.teardown, 1)
})

test('Q3 regression: canceled hung renderer late success is invalidated and releases its own lock', async () => {
  const gate = deferred()
  const env = setup({ prepare: () => gate.promise, chooseQuitWithoutSaving: () => false })
  env.controller.requestBeforeQuit(makeEvent())
  await flush()
  assert.equal(env.calls.prepare, 1)
  const firstId = env.calls.prepareIds[0]

  // Renderer завис: системное подтверждение, пользователь отменил выход.
  env.win.webContents.emit('unresponsive')
  await flush()
  assert.equal(env.dialog.choices, 1)
  assert.equal(env.controller.state, 'idle')
  assert.deepEqual(env.calls.cancelIds, [firstId])
  assert.equal(env.rendererLockId, null)

  // Renderer восстановился и запоздало завершил отменённый запрос подготовки.
  gate.resolve(true)
  await flush()
  await flush()
  assert.equal(env.rendererLockId, null, 'поздний ответ не оставляет renderer заблокированным')
  assert.ok(env.calls.releaseIds.includes(firstId), 'release адресован именно отменённому requestId')
  assert.equal(env.calls.teardown, 0)
  assert.equal(env.calls.quit, 0)

  // После отмены следующий выход снова проходит подготовку и завершается.
  let allow = true
  env.dialog.chooseQuitWithoutSaving = () => { env.dialog.choices++; return allow }
  const ev = makeEvent()
  env.controller.requestBeforeQuit(ev)
  await flush()
  assert.equal(env.calls.prepare, 2)
  assert.notEqual(env.calls.prepareIds[1], firstId)
  assert.equal(env.calls.quit, 1)
})

test('Q3 regression: stale release from old request does not revoke new request lock', async () => {
  const gate1 = deferred()
  const gate2 = deferred()
  const env = setup({
    prepare: id => (id === 1 ? gate1.promise : gate2.promise),
    chooseQuitWithoutSaving: () => false,
  })
  env.controller.requestBeforeQuit(makeEvent())
  await flush()
  env.win.webContents.emit('unresponsive')
  await flush()
  assert.equal(env.controller.state, 'idle')

  // Новая попытка выхода начата до прихода запоздалого ответа первого запроса.
  env.controller.requestBeforeQuit(makeEvent())
  await flush()
  assert.equal(env.calls.prepareIds[1], 2)
  gate1.resolve(true)
  await flush()
  await flush()
  assert.equal(env.rendererLockId, null)
  assert.ok(env.calls.releaseIds.includes(1))
  assert.ok(!env.calls.releaseIds.includes(2))
  gate2.resolve(false)
  await flush()
  assert.equal(env.controller.state, 'idle')
})

test('WindowCloseGate: canceled/superseded requests cannot grant late or release another request lock', () => {
  const gate = new WindowCloseGate()
  const id1 = gate.begin(1)
  assert.equal(id1, 1)
  assert.equal(gate.preparing, true)
  assert.equal(gate.cancel(1), false)
  assert.equal(gate.isCurrent(1), false)
  assert.equal(gate.grantLock(1), false)
  assert.equal(gate.locked, false)

  const id2 = gate.begin(2)
  assert.equal(id2, 2)
  assert.equal(gate.grantLock(2), true)
  assert.equal(gate.locked, true)
  assert.equal(gate.lockedBy, 2)
  // Запоздалый release/отмена старого id не снимает блокировку нового.
  assert.equal(gate.releaseLock(1), false)
  assert.equal(gate.cancel(1), false)
  assert.equal(gate.locked, true)
  assert.equal(gate.lockedBy, 2)
  assert.equal(gate.begin(3), null, 'пока блокировка активна, новый запрос не начинается')
  assert.equal(gate.releaseLock(2), true)
  assert.equal(gate.locked, false)
  // Старая подготовка, завершившаяся после нового begin, не может выдать lock.
  const id4 = gate.begin(4)
  assert.equal(gate.cancel(4), false)
  const id5 = gate.begin(5)
  assert.equal(gate.isCurrent(id4), false)
  assert.equal(gate.grantLock(id4), false)
  assert.equal(gate.grantLock(id5), true)
  assert.equal(gate.cancel(4), false)
  assert.equal(gate.lockedBy, 5)
})

test('Q5: relaunch is scheduled once only after permission; cancel clears the intent', async () => {
  let allow = false
  const env = setup({ prepare: async () => allow })
  env.controller.requestRelaunch()
  await flush()
  assert.equal(env.calls.prepare, 1)
  assert.equal(env.calls.relaunch, 0)
  assert.equal(env.calls.quit, 0)
  assert.equal(env.controller.relaunchRequested, false)

  // Обычный последующий выход не перезапускает приложение
  allow = true
  const ev = makeEvent()
  env.controller.requestBeforeQuit(ev)
  await flush()
  assert.equal(env.calls.relaunch, 0)
  assert.equal(env.calls.quit, 1)

  // Успешный перезапуск: один relaunch, один quit
  const env2 = setup({ prepare: async () => true })
  env2.controller.requestRelaunch()
  await flush()
  assert.equal(env2.calls.save, 1)
  assert.equal(env2.calls.relaunch, 1)
  assert.equal(env2.calls.teardown, 1)
  assert.equal(env2.calls.quit, 1)
  // Повторный before-quit не планирует relaunch второй раз
  env2.controller.requestBeforeQuit(makeEvent())
  await flush()
  assert.equal(env2.calls.relaunch, 1)
})

test('R02 accepted renderer request id is unavailable after veto/save failure or native unavailable fallback',async()=>{
 let fail=true
 const env=setup({prepare:async()=>true,saveState:async()=>{if(fail)throw Error('write fail')}})
 env.dispatchClose();await flush();assert.equal(env.controller.grantedRequestId,null)
 fail=false
 env.win.close=()=>{env.calls.close++}
 env.dispatchClose();await flush();await flush();assert.equal(env.controller.grantedRequestId,null)
 env.win.close=function(){env.win.destroyed=true;env.win._allClosed?.()}
 env.dispatchClose();await flush();await flush();assert.equal(env.controller.grantedRequestId,env.calls.prepareIds.at(-1))
 const broken=setup({crashed:true,chooseQuitWithoutSaving:()=>true})
 broken.dispatchClose();await flush();await flush();assert.equal(broken.controller.grantedRequestId,null)
})

test('R02 Electron native closed may arrive after next tick; a final close event keeps grant until actual closed',async()=>{
 const env=setup()
 env.win.close=()=>{env.calls.close++;const e=makeEvent();env.controller.requestWindowClose(e,env.win);assert.equal(e.prevented,0)}
 env.dispatchClose();await flush();await flush()
 assert.equal(env.win.destroyed,false)
 assert.equal(env.controller.state,'granted')
 assert.equal(env.controller.grantedRequestId,env.calls.prepareIds.at(-1))
 env.win.destroyed=true;env.win._allClosed()
 assert.equal(env.calls.teardown,1)
})
test('R02 actual veto after final close event invalidates the granted request',async()=>{
 const env=setup()
 env.win.close=()=>{env.calls.close++;const e=makeEvent();env.controller.requestWindowClose(e,env.win);e.preventDefault()}
 env.dispatchClose();await flush();await flush()
 assert.equal(env.win.destroyed,false)
 assert.equal(env.controller.state,'idle')
 assert.equal(env.controller.grantedRequestId,null)
})


test('R09 waits for asynchronous PTY teardown and rejects repeat quit during drain', async () => {
  const gate = deferred()
  const env = setup({ teardownFn: () => gate.promise })
  env.controller.requestBeforeQuit(makeEvent())
  await flush()
  assert.equal(env.calls.teardown, 1)
  assert.equal(env.calls.quit, 0)
  const during = makeEvent()
  env.controller.requestBeforeQuit(during)
  assert.equal(during.prevented, 1)
  env.controller.requestQuit()
  gate.resolve()
  await flush()
  assert.equal(env.calls.quit, 1)
  assert.equal(env.calls.teardown, 1)
})
