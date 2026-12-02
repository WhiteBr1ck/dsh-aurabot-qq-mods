// 暂离 / 睡眠期间主动外发消息的延迟排队与按序补发队列。
// 独立持久化到 outbound-queue.json，避免把图片/语音等大 base64 段写进每 30 秒心跳保存的 state.json。

import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs'
import { dirname } from 'node:path'

const clamp = (v, min, max) => Math.max(min, Math.min(max, Number.isFinite(v) ? v : min))

function readJsonSafe(file, fallback) {
  if (!file) return typeof fallback === 'function' ? fallback() : fallback
  try {
    let raw = readFileSync(file, 'utf8')
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1)
    return JSON.parse(raw)
  } catch {
    return typeof fallback === 'function' ? fallback() : fallback
  }
}

function writeJsonSafe(file, data) {
  if (!file) return
  try {
    mkdirSync(dirname(file), { recursive: true })
    const raw = JSON.stringify(data)
    const tmp = `${file}.tmp-${process.pid}`
    writeFileSync(tmp, raw, 'utf8')
    try {
      renameSync(tmp, file)
    } catch {
      writeFileSync(file, raw, 'utf8')
    }
  } catch {}
}

function cloneSegments(message) {
  try {
    return JSON.parse(JSON.stringify(message))
  } catch {
    return null
  }
}

function summarizeSegments(segments) {
  const segTypes = []
  const textParts = []
  for (const seg of segments || []) {
    const t = String(seg?.type || 'unknown')
    if (!segTypes.includes(t)) segTypes.push(t)
    if (t === 'text' && seg?.data?.text) {
      textParts.push(String(seg.data.text).trim())
    }
  }
  const textPreview = textParts.join(' ').replace(/\s+/g, ' ').trim().slice(0, 60)
  return { segTypes, textPreview }
}

function sleep(ms) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms)
    t.unref?.()
  })
}

export function createOutboundQueue({
  file = '',
  getMaxItems = () => 20,
  maxBytes = 24 * 1024 * 1024,
  nowFn = () => Date.now(),
  log = { info() {}, warn() {}, debug() {} },
} = {}) {
  const loaded = readJsonSafe(file, () => ({ items: [] }))
  const items = Array.isArray(loaded?.items) ? loaded.items.filter((x) => x && x.chatId && Array.isArray(x.message) && x.message.length) : []
  let seq = 0
  let flushing = false

  function save() {
    if (!file) return
    writeJsonSafe(file, { version: 1, items })
  }

  function maxItemsCap() {
    const raw = typeof getMaxItems === 'function' ? getMaxItems() : getMaxItems
    const n = Number(raw)
    return Math.round(clamp(Number.isFinite(n) && raw !== '' && raw !== null && raw !== undefined ? n : 20, 1, 100))
  }

  function approxBytes(item) {
    try {
      return Buffer.byteLength(JSON.stringify(item), 'utf8')
    } catch {
      return 0
    }
  }

  function totalBytes() {
    return items.reduce((sum, it) => sum + (Number(it.bytes) || approxBytes(it)), 0)
  }

  /**
   * 将被暂离/睡眠拦下的主动外发入队。
   * 保留原始 OneBot 消息段（文字、表情、图片、链接、语音等），超出上限时丢弃最旧并记录日志。
   */
  function enqueue({ chatId, message, note = '', reason = '' } = {}) {
    const cid = String(chatId || '').trim()
    if (!cid || !Array.isArray(message) || !message.length) {
      return { queued: false, reason: 'invalid-payload', count: items.length }
    }
    const cloned = cloneSegments(message)
    if (!cloned || !cloned.length) {
      return { queued: false, reason: 'unserializable', count: items.length }
    }

    const now = nowFn()
    const cleanNote = String(note || '').slice(0, 120)
    const { segTypes, textPreview } = summarizeSegments(cloned)

    // 防重复：Aurabot 的 sendVoice 被拦后会立刻回退调一次 sendText，避免醒来时语音和同文案文字重复发两条
    const prev = items[items.length - 1]
    if (
      prev &&
      prev.chatId === cid &&
      now - (prev.queuedAt || 0) < 5_000 &&
      /^\[语音/.test(String(prev.note || '')) &&
      segTypes.length === 1 &&
      segTypes[0] === 'text' &&
      textPreview &&
      String(prev.note || '').includes(textPreview.slice(0, 20))
    ) {
      log.debug?.(`暂存外发跳过语音回退重复文字（${cid}）：${cleanNote || textPreview}`)
      return { queued: false, deduplicated: true, count: items.length }
    }

    const entry = {
      id: `out-${now}-${++seq}`,
      chatId: cid,
      message: cloned,
      note: cleanNote,
      reason: String(reason || ''),
      queuedAt: now,
      segTypes,
      textPreview,
      bytes: 0,
    }
    entry.bytes = approxBytes(entry)

    if (entry.bytes > maxBytes) {
      log.warn?.(`暂存外发单条体积超限（${Math.round(entry.bytes / 1024)} KB），已丢弃（${cid}：${cleanNote || textPreview}）`)
      return { queued: false, reason: 'too-large', count: items.length }
    }

    items.push(entry)
    const cap = maxItemsCap()
    let droppedOldest = 0
    while (items.length > cap) {
      const old = items.shift()
      droppedOldest += 1
      log.warn?.(
        `暂存外发队列超出上限（${cap} 条），已丢弃最旧一条（${old?.chatId || ''}：${old?.note || old?.textPreview || '无备注'}）`
      )
    }
    while (items.length > 1 && totalBytes() > maxBytes) {
      const old = items.shift()
      droppedOldest += 1
      log.warn?.(
        `暂存外发队列总体积超出上限，已丢弃最旧一条（${old?.chatId || ''}：${old?.note || old?.textPreview || '无备注'}）`
      )
    }

    save()
    return { queued: true, item: entry, droppedOldest, count: items.length }
  }

  /** 按原入队顺序依次补发暂存外发消息。补发失败时打警告日志，不静默吞错。 */
  async function flush({ canSend = () => true, isMuted = () => false, sendFn, delayMs = 1200, reason = '' } = {}) {
    if (!items.length) return { ok: true, sent: 0, failed: 0, skippedMuted: 0, remaining: 0 }
    if (flushing) return { ok: true, busy: true, sent: 0, failed: 0, skippedMuted: 0, remaining: items.length }
    if (typeof sendFn !== 'function') {
      log.warn?.('延迟补发未执行：缺少可用的发送函数')
      return { ok: false, sent: 0, failed: 0, skippedMuted: 0, remaining: items.length }
    }

    flushing = true
    let sent = 0
    let failed = 0
    let skippedMuted = 0
    try {
      while (items.length > 0) {
        if (canSend && !canSend()) break
        const item = items[0]
        if (isMuted && isMuted(item.chatId)) {
          items.shift()
          save()
          skippedMuted += 1
          log.info?.(`跳过延迟补发（目标会话已闭嘴 ${item.chatId}）：${item.note || item.textPreview || '[消息]'}`)
          continue
        }
        items.shift()
        save()
        try {
          const r = await sendFn(item)
          if (r === false || r === null) {
            failed += 1
            log.warn?.(`延迟补发未送达（${item.chatId}：${item.note || item.textPreview || '[消息]'}）`)
          } else {
            sent += 1
          }
        } catch (err) {
          failed += 1
          log.warn?.(
            `延迟补发失败（${item.chatId}：${item.note || item.textPreview || '[消息]'}）：${err?.message || err}`
          )
        }
        if (items.length > 0 && delayMs > 0) {
          await sleep(delayMs)
        }
      }
      if (sent > 0 || failed > 0 || skippedMuted > 0) {
        log.info?.(
          `暂存外发补发完成${reason ? `（${reason}）` : ''}：成功 ${sent} 条${failed ? `，失败 ${failed} 条` : ''}${skippedMuted ? `，闭嘴跳过 ${skippedMuted} 条` : ''}${items.length ? `，剩余 ${items.length} 条` : ''}`
        )
      }
      return { ok: true, sent, failed, skippedMuted, remaining: items.length }
    } finally {
      flushing = false
    }
  }

  function clear() {
    const prev = items.length
    if (!prev) return 0
    items.splice(0, items.length)
    save()
    return prev
  }

  function preview(limit = 10) {
    return items.slice(0, limit).map((it) => ({
      id: it.id,
      chatId: it.chatId,
      note: it.note,
      reason: it.reason,
      queuedAt: it.queuedAt,
      segTypes: [...(it.segTypes || [])],
      textPreview: it.textPreview || '',
    }))
  }

  return {
    enqueue,
    flush,
    clear,
    preview,
    count: () => items.length,
    list: () => items.map((it) => ({ ...it })),
    isFlushing: () => flushing,
  }
}
