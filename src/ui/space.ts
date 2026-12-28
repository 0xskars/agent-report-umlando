import type { DayRow } from '../cleanup'
import { record } from '../model'
import { esc } from './html'

export type Review = {
  count: number; bytes: number; damaged: boolean; ambiguous: boolean
  /** Absent when logging is active, null when the selection will resume it. */
  needed?: { bytes: number; keys: number } | null
}

function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`
  return bytes < 1048576 ? `${(bytes / 1024).toFixed(1)} KiB` : `${(bytes / 1048576).toFixed(2)} MiB`
}

function entries(n: number): string {
  return `${n} ${n === 1 ? 'entry' : 'entries'}`
}

const cancel = '<button class="link" type="button" value="cancel">Cancel</button>'

export function listHtml(rows: DayRow[]): string {
  let list = '', month = ''
  for (const { day, bytes, count, damaged } of rows) {
    if (day.slice(0, 7) !== month) {
      if (month) list += '</section>'
      month = day.slice(0, 7)
      const label = new Date(`${day}T12:00:00`).toLocaleDateString('en', { month: 'long', year: 'numeric' })
      list += `<section><label class="space-month"><input type="checkbox" name="month" aria-label="Select ${esc(label)}">${esc(label)}</label>`
    }
    list += `<label><input type="checkbox" name="day" value="${esc(day)}"><span>${esc(day)}${damaged ? '<small>Unreadable data</small>' : ''}</span><span>${entries(count)}</span><span>${size(bytes)}</span></label>`
  }
  return `<h2 id="space-title">Choose days to delete</h2>${list ? `<p>Pick days or whole months. Today stays. To keep a written summary, open that day and use Copy beside More first.</p><div class="space-days">${list}</section></div><p role="status">No days selected</p>` : '<p>There are no older days to delete. To free space today, delete individual entries from their menus.</p>'}<footer>${cancel}${list ? '<button class="link" type="button" value="review" disabled>Review</button>' : ''}</footer>`
}

/** The month controls only the offered days inside its section, never today. */
export function syncMonth(month: Pick<HTMLInputElement, 'checked' | 'indeterminate'>, days: Iterable<Pick<HTMLInputElement, 'checked'>>, selectMonth: boolean): void {
  let any = false, all = true
  for (const day of days) {
    if (selectMonth) day.checked = month.checked
    any ||= day.checked
    all &&= day.checked
  }
  month.checked = all
  month.indeterminate = any && !all
}

function total(days: number, review: Review): string {
  const summary = `${days} ${days === 1 ? 'day' : 'days'} · ${entries(review.count)}${review.damaged ? ' we can read' : ''} · Frees ${size(review.bytes)}`
  const { needed } = review
  if (needed === undefined) return summary
  if (!needed) return `${summary}. Enough to start saving again.`
  const more = needed.bytes ? `Select at least ${Math.ceil(needed.bytes / 1024)} KiB more.` : 'Select another day.'
  return `${summary}. Not enough to start saving again. ${more}`
}

export function confirmHtml(dates: string[], review: Review): string {
  const damage = review.damaged ? '<p class="error">This includes unreadable data. It will be deleted too.</p>' : ''
  const groups = review.ambiguous ? 'Only grouping choices we can match to these days will be removed. Others may belong to an unreadable day you’re keeping.' : 'Their grouping choices will also be removed.'
  return `<h2 id="space-title">Delete ${dates.length === 1 ? 'this day' : 'these days'}?</h2><p>${total(dates.length, review)}</p><div class="space-dates">${dates.map(esc).join(', ')}</div><p>This removes the entries and daily summaries. ${groups}</p>${damage}<p><strong>This can’t be undone.</strong></p><footer><button class="link" type="button" value="back">Back</button>${cancel}<button type="button" class="space-delete" value="delete">Delete ${dates.length === 1 ? 'day' : 'days'}</button></footer>`
}

export function dayChooser(dialog: HTMLDialogElement) {
  let nonce = '', ticket = ''
  let dates: string[] = []
  let review: (Review & { review: string }) | null = null
  let pending = false
  let list: HTMLElement[] = []
  const show = (html: string): void => {
    dialog.innerHTML = html
    dialog.querySelector('button')?.focus()
  }
  const fail = (error: unknown) => show(`<h2 id="space-title">Free space</h2><p role="alert">${esc(error instanceof Error ? error.message : 'Could not open this selection.')}</p><footer>${cancel}</footer>`)
  orca.plugin.on('log.ticket', (value) => {
    const v = record(value)
    if (nonce && v.nonce === nonce && typeof v.ticket === 'string') ticket = v.ticket
  })
  dialog.addEventListener('cancel', (event) => { if (pending) event.preventDefault() })
  dialog.addEventListener('close', () => {
    nonce = ticket = ''
    list = []
    dates = []
    review = null
  })
  dialog.addEventListener('change', async (event) => {
    if (!(event.target instanceof HTMLInputElement)) return
    const section = event.target.closest('section')!
    const month = section.querySelector<HTMLInputElement>('[name="month"]')!
    syncMonth(month, section.querySelectorAll<HTMLInputElement>('[name="day"]'), event.target === month)
    const chosen = dates = [...dialog.querySelectorAll<HTMLInputElement>('[name="day"]:checked')].map((input) => input.value)
    const button = dialog.querySelector<HTMLButtonElement>('[value="review"]')!
    const status = dialog.querySelector<HTMLElement>('[role="status"]')!
    button.disabled = true
    review = null
    status.textContent = chosen.length ? 'Calculating space…' : 'No days selected'
    if (!chosen.length) return
    try {
      const result = await orca.plugin.request('log.review', { ticket, dates: chosen }) as Review & { review: string }
      if (chosen !== dates) return
      review = result
      status.textContent = total(chosen.length, result)
      button.disabled = false
    } catch (error) {
      if (chosen === dates) fail(error)
    }
  })
  dialog.addEventListener('click', async (event) => {
    if (!event.isTrusted || !(event.target instanceof HTMLButtonElement) || pending) return
    switch (event.target.value) {
      case 'cancel': dialog.close(); break
      case 'review':
        if (!review) return
        list = [...dialog.children] as HTMLElement[]
        show(confirmHtml(dates, review))
        break
      case 'back':
        dialog.replaceChildren(...list)
        dialog.querySelector<HTMLButtonElement>('[value="review"]')?.focus()
        break
      case 'delete':
        if (!review) return
        pending = true
        show('<h2 id="space-title">Deleting days…</h2>')
        try {
          await orca.plugin.request('log.delete', { ticket, review: review.review }, { timeoutMs: 120000 })
          dialog.close()
        } catch (error) { fail(error) } finally { pending = false }
        break
    }
  })
  return async () => {
    const id = nonce = crypto.getRandomValues(new Uint32Array(4)).join('-')
    show(`<h2 id="space-title">Checking logged days…</h2><footer>${cancel}</footer>`)
    dialog.showModal()
    try {
      const rows = await orca.plugin.request('log.space', id, { timeoutMs: 120000 }) as DayRow[]
      if (nonce === id) show(listHtml(rows))
    } catch (error) {
      if (nonce === id) fail(error)
    }
  }
}
