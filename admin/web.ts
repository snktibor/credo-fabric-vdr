import { createServer, type Server } from 'node:http'

import { type FabricVdrClient, FabricVdrError } from '../src/index.js'
import {
  type BlockRow,
  type Cell,
  type Entry,
  indexList,
  type Labels,
  labelOf,
  type Ledger,
  readComparison,
  readLedger,
  readRegistries,
  readRegistryView,
  readerContext,
  type Registry,
  type Revision,
  shortId,
  typeShort,
  utc,
} from './ledger.js'

/** HTML that is already escaped. Everything else interpolated into {@link html} gets escaped. */
class Html {
  constructor(readonly text: string) {}
}

function render(value: unknown): string {
  if (value instanceof Html) return value.text
  if (Array.isArray(value)) return value.map(render).join('')
  if (value === undefined || value === null || value === false) return ''
  return String(value).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
}

function html(strings: TemplateStringsArray, ...values: unknown[]): Html {
  return new Html(strings.reduce((out, text, i) => out + text + (i < values.length ? render(values[i]) : ''), ''))
}

const registryHref = (id: string) => `/registry?id=${encodeURIComponent(id)}`
const minute = (iso: string | undefined) => utc(iso).slice(0, 16)

/** A label on top and the short id under it, or the short id alone; the full id is in the tooltip. */
function idCell(labels: Labels, id: string, href?: string): Html {
  const label = labelOf(labels, id)
  const name = label ? html`<span class="name">${label}</span><span class="id">${shortId(id)}</span>` : html`<span class="name id">${shortId(id)}</span>`
  return href ? html`<a class="ref" href="${href}" title="${id}">${name}</a>` : html`<span class="ref" title="${id}">${name}</span>`
}

const css = `
:root {
  color-scheme: light;
  --ink: #1a2132; --muted: #576075; --rule: #dde2ea; --tint: #f3f5f8;
  --accent: #26458f; --accent-strong: #1b3470; --accent-tint: #e6ecf8;
  --moved: #1c6b45; --moved-tint: #e3f1e9; --revoked: #b3261e;
  --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
  --mono: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
}
* { box-sizing: border-box; }
html { font: 16px/1.45 var(--sans); color: var(--ink); background: #fff; -webkit-font-smoothing: antialiased; }
body { margin: 0; font-variant-numeric: tabular-nums; }
::selection { background: var(--accent-tint); color: var(--ink); }
a { color: var(--accent); text-decoration: none; }
a:hover { text-decoration: underline; text-underline-offset: 3px; text-decoration-thickness: 1px; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: 3px; }
code, .id, .v, .tx { font-family: var(--mono); }

.bar { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 4px 16px;
  padding: 12px 24px; background: var(--ink); color: #fff; }
.bar a { color: #fff; font-weight: 650; letter-spacing: -0.01em; }
.bar span { color: #c3c9d5; font-size: 0.8125rem; }
main { max-width: 1040px; margin: 0 auto; padding: 24px 24px 48px; }
h1 { margin: 0; font-size: 1.5rem; line-height: 1.25; font-weight: 650; letter-spacing: -0.015em; text-wrap: balance; }
h2 { margin: 36px 0 10px; font-size: 1.125rem; font-weight: 650; }
p { margin: 0; }
.crumbs { margin-bottom: 8px; font-size: 0.875rem; }
.lede, .hint { color: var(--muted); }
.lede { margin-top: 8px; max-width: 62ch; }
.hint { font-size: 0.875rem; }
h2 + .hint { margin: -4px 0 12px; }
.muted { color: var(--muted); }
.id { display: block; color: var(--muted); font-size: 0.8125rem; overflow-wrap: anywhere; }
.name { display: block; }
.name.id { color: inherit; font-size: 0.875rem; }
.ref { display: block; }
a.ref:hover { text-decoration: none; }
a.ref:hover .name { text-decoration: underline; text-underline-offset: 3px; }
.v { font-weight: 650; }

.tabs { display: flex; flex-wrap: wrap; gap: 0 20px; margin: 20px 0 0; border-bottom: 1px solid var(--rule); }
.tabs a { margin-bottom: -1px; padding: 8px 0; color: var(--muted); border-bottom: 2px solid transparent; }
.tabs a:hover { color: var(--ink); text-decoration: none; }
.tabs a[aria-current] { color: var(--ink); font-weight: 600; border-bottom-color: var(--accent); }
.tabs .count { margin-left: 4px; color: var(--muted); font-weight: 400; }

.toolbar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 16px; margin: 16px 0 4px; }
button { font: inherit; font-size: 0.875rem; font-weight: 600; color: #fff; background: var(--accent);
  border: 0; border-radius: 6px; padding: 7px 14px; cursor: pointer; }
button:hover { background: var(--accent-strong); }
button:active { transform: translateY(1px); }
input[type=checkbox] { width: 16px; height: 16px; margin: 3px 0 0; accent-color: var(--accent); }

table { width: 100%; border-collapse: collapse; }
th, td { padding: 10px 14px 10px 0; text-align: left; vertical-align: top; border-bottom: 1px solid var(--rule); }
thead th { padding-top: 12px; font-size: 0.8125rem; font-weight: 600; color: var(--muted); border-bottom-color: #c5ccd8; }
th:last-child, td:last-child { padding-right: 0; }
td.pick, th.pick { width: 30px; }
td.when { white-space: nowrap; }
.empty { padding: 24px 0; color: var(--muted); }
.sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }

.facts { display: grid; grid-template-columns: 10.5rem 1fr; gap: 8px 16px; margin: 20px 0 0; }
.facts dt { color: var(--muted); }
.facts dd { margin: 0; min-width: 0; }
.state { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 12px; }
.state .v { font-size: 1.375rem; }
.revoked { margin-top: 12px; }
.bits { display: grid; grid-template-columns: repeat(auto-fill, 14px); gap: 3px; margin-top: 10px; }
.bits span { height: 14px; border-radius: 3px; background: var(--tint); box-shadow: inset 0 0 0 1px var(--rule); }
.bits span.on { background: var(--revoked); box-shadow: none; }
.legend { display: flex; gap: 16px; margin-top: 8px; font-size: 0.8125rem; color: var(--muted); }
.legend i { display: inline-block; width: 12px; height: 12px; margin-right: 6px; border-radius: 3px; vertical-align: -1px;
  background: var(--tint); box-shadow: inset 0 0 0 1px var(--rule); }
.legend i.on { background: var(--revoked); box-shadow: none; }

.timeline { list-style: none; margin: 0; padding: 0; border-top: 1px solid #c5ccd8; }
.timeline li { display: grid; grid-template-columns: 3.25rem 1fr; gap: 0 12px; padding: 10px 0; border-bottom: 1px solid var(--rule); }
.timeline .v { padding-top: 1px; }
.meta { margin-top: 2px; color: var(--muted); font-size: 0.8125rem; }
.meta .tx { font-size: inherit; }

.scroll { overflow-x: auto; margin-top: 20px; }
.lanes { min-width: 520px; }
.lanes thead th:not(:first-child) { color: var(--ink); font-size: 1rem; font-weight: 600; }
.lanes thead .id { font-weight: 400; }
.lanes tbody th { width: 9.5rem; font-weight: 400; }
.lanes td { padding-left: 12px; padding-right: 12px; }
.lanes td:last-child { padding-right: 12px; }
.lanes .block { display: block; font-weight: 600; }
.lanes .time { display: block; color: var(--muted); font-size: 0.8125rem; }
.tally { display: inline-block; margin-top: 6px; padding: 1px 8px; border-radius: 999px; font-size: 0.8125rem;
  background: var(--tint); box-shadow: inset 0 0 0 1px var(--rule); white-space: nowrap; }
td.updated, td.created { background: var(--tint); }
td.updated { background: var(--moved-tint); }
td.updated .v { color: var(--moved); }
td.unchanged, td.absent { color: var(--muted); }
td .tx { display: block; margin-top: 2px; color: var(--muted); font-size: 0.8125rem; }
tr.now th, tr.now td { border-bottom: 0; border-top: 1px solid #c5ccd8; font-weight: 600; }

@media (max-width: 480px) {
  .bar, main { padding-left: 16px; padding-right: 16px; }
  .facts { grid-template-columns: 1fr; gap: 2px; }
  .facts dd { margin-bottom: 8px; }
}
`

function page(title: string, body: Html): string {
  return render(html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · VDR admin</title>
<style>${new Html(css)}</style>
</head>
<body>
<header class="bar"><a href="/">VDR admin</a><span>${readerContext} · read-only</span></header>
<main>${body}</main>
</body>
</html>`)
}

const tabs = [
  { key: 'registries', title: 'Revocation registries', count: (l: Ledger) => l.revRegDefs.length },
  { key: 'creddefs', title: 'Cred defs', count: (l: Ledger) => l.credDefs.length },
  { key: 'schemas', title: 'Schemas', count: (l: Ledger) => l.schemas.length },
  { key: 'dids', title: 'DIDs', count: (l: Ledger) => l.dids.length },
]

function listTable(head: string[], rows: Html[], empty: string): Html {
  if (!rows.length) return html`<p class="empty">${empty}</p>`
  return html`<table><thead><tr>${head.map((h) => html`<th>${h}</th>`)}</tr></thead><tbody>${rows}</tbody></table>`
}

function registriesSection(registries: Registry[], labels: Labels): Html {
  if (!registries.length) return html`<p class="empty">No revocation registry on the ledger yet. An issuer opens one with createRevRegDef.</p>`
  return html`<form action="/compare" method="get">
<div class="toolbar"><p class="hint">Tick two or more to line up their histories block by block.</p><button type="submit">Compare selected</button></div>
<table>
<thead><tr><th class="pick"><span class="sr">Compare</span></th><th>Revocation registry</th><th>Profile</th><th>Version</th><th>Last write, UTC</th></tr></thead>
<tbody>${registries.map(
    (r) => html`<tr>
<td class="pick"><input type="checkbox" name="id" value="${r.id}" aria-label="Compare ${labelOf(labels, r.id) ?? shortId(r.id)}"></td>
<td>${idCell(labels, r.id, registryHref(r.id))}</td>
<td>${r.profile} · ${typeShort(r.type)}</td>
<td>${r.version === undefined ? html`<span class="muted">no entry</span>` : html`<span class="v">v${r.version}</span>`}</td>
<td class="when">${minute(r.updatedAt ?? r.createdAt)}</td>
</tr>`
  )}</tbody>
</table>
</form>`
}

function otherSection(ledger: Ledger, tab: string, labels: Labels): Html {
  const schemaName = new Map(ledger.schemas.map((s) => [s.id, `${s.value.name} ${s.value.version}`]))
  switch (tab) {
    case 'creddefs':
      return listTable(
        ['Credential definition', 'Type', 'Tag', 'Schema', 'Created, UTC'],
        ledger.credDefs.map(
          ({ id, value }: Entry) => html`<tr><td>${idCell(labels, id)}</td><td>${id.includes('/anoncreds/v1/') ? 'v1' : 'v2'} · ${typeShort(value.type)}</td>
<td>${value.tag}</td><td>${schemaName.get(value.schemaId) ?? shortId(value.schemaId)}</td><td class="when">${minute(value.createdAt)}</td></tr>`
        ),
        'No credential definition on the ledger yet.'
      )
    case 'schemas':
      return listTable(
        ['Schema', 'Attributes', 'Issuer', 'Created, UTC'],
        ledger.schemas.map(
          ({ id, value }: Entry) => html`<tr><td><span class="ref" title="${id}"><span class="name">${value.name} ${value.version}</span><span class="id">${shortId(id)}</span></span></td>
<td>${value.attrNames.join(', ')}</td><td>${idCell(labels, value.issuerId)}</td><td class="when">${minute(value.createdAt)}</td></tr>`
        ),
        'No schema on the ledger yet.'
      )
    default:
      return listTable(
        ['DID', 'Status', 'Key', 'Created, UTC'],
        ledger.dids.map(
          ({ id, value }: Entry) => html`<tr><td>${idCell(labels, id)}</td><td>${value.status}</td>
<td>${value.verificationMethod?.map((m: any) => m.publicKeyJwk?.crv ?? m.type).join(', ')}</td><td class="when">${minute(value.createdAt)}</td></tr>`
        ),
        'No DID on the ledger yet.'
      )
  }
}

async function overviewPage(client: FabricVdrClient, tab: string, labels: Labels): Promise<string> {
  const ledger = await readLedger(client)
  const current = tabs.find((t) => t.key === tab) ?? tabs[0]
  const section =
    current.key === 'registries'
      ? registriesSection(await readRegistries(client, ledger.revRegDefs), labels)
      : otherSection(ledger, current.key, labels)
  return page(
    current.title,
    html`<h1>What the registry holds</h1>
<nav class="tabs" aria-label="Object kinds">${tabs.map(
      (t) => html`<a href="/?tab=${t.key}"${t === current ? html` aria-current="page"` : ''}>${t.title}<span class="count">${t.count(ledger)}</span></a>`
    )}</nav>
${section}`
  )
}

function revocationState(registry: Registry): Html {
  if (registry.version === undefined) return html`<p class="muted">No entry written yet: the issuer has not published the first status list.</p>`
  const head = html`<p class="state"><span class="v">v${registry.version}</span><span class="muted">written ${utc(registry.updatedAt)} UTC</span></p>`
  if (registry.profile === 'v2') {
    return html`${head}<p class="revoked">Accumulator <code title="${registry.accumulator}">${registry.accumulator?.slice(0, 24)}…</code></p>
<p class="hint">A v2 registry publishes only the accumulator; which credentials are revoked is not on the ledger.</p>`
  }
  const revoked = new Set(registry.revoked)
  const length = registry.listLength ?? 0
  return html`${head}
<p class="revoked">${revoked.size} of ${registry.maxCredNum} revoked${revoked.size ? `: ${indexList([...revoked])}` : ''}</p>
${
  // shortcut: one cell per index stops being readable past a few hundred; above that only the indexes are listed
  length <= 512
    ? html`<div class="bits" role="img" aria-label="Revocation list of ${length} indexes, ${revoked.size} revoked">${Array.from(
        { length },
        (_, i) => html`<span${revoked.has(i) ? html` class="on"` : ''} title="#${i}${revoked.has(i) ? ' revoked' : ''}"></span>`
      )}</div>
<p class="legend"><span><i class="on"></i>revoked</span><span><i></i>valid or not issued</span></p>`
    : ''
}`
}

function timeline(history: Revision[]): Html {
  if (!history.length) return html`<p class="empty">No revision yet.</p>`
  return html`<ol class="timeline">${history.map(
    (r) => html`<li><span class="v">v${r.version}</span><div><span>${r.change}</span>
<p class="meta">${utc(r.timestamp)} UTC · block ${r.block} · tx <span class="tx" title="${r.txId}">${r.txId.slice(0, 12)}…</span></p></div></li>`
  )}</ol>`
}

async function registryPage(client: FabricVdrClient, id: string, labels: Labels): Promise<string> {
  const { registry, history } = await readRegistryView(client, id)
  // Only the registry's own label names it; the issuer's label belongs to the Issuer row.
  const name = labels[id] ?? 'Revocation registry'
  return page(
    name,
    html`<p class="crumbs"><a href="/">Revocation registries</a></p>
<h1>${name}</h1>
<span class="id">${id}</span>
<dl class="facts">
<dt>Issuer</dt><dd>${idCell(labels, registry.issuerId)}</dd>
<dt>Profile</dt><dd>AnonCreds ${registry.profile} · ${registry.type}</dd>
<dt>Capacity</dt><dd>${registry.maxCredNum} credentials</dd>
<dt>Credential definition</dt><dd>${idCell(labels, registry.credDefId)}</dd>
${registry.tailsLocation ? html`<dt>Tails file</dt><dd><span class="id">${registry.tailsLocation}</span></dd>` : ''}
<dt>Created</dt><dd>${utc(registry.createdAt)} UTC</dd>
</dl>
<h2>Current state</h2>
${revocationState(registry)}
<h2>History</h2>
<p class="hint">Every write to the entry, oldest first, as getRevRegEntryHistory returns it. The block comes from the channel's query chaincode.</p>
${timeline(history)}`
  )
}

function laneCell(cell: Cell): Html {
  switch (cell.kind) {
    case 'absent':
      return html`<td class="absent">not created yet</td>`
    case 'unchanged':
      return html`<td class="unchanged"><span class="v">v${cell.version}</span> unchanged</td>`
    default:
      return html`<td class="${cell.kind}"><span class="v">v${cell.revision.version}</span> ${cell.revision.change}
<span class="tx" title="${cell.revision.txId}">tx ${cell.revision.txId.slice(0, 10)}…</span></td>`
  }
}

function rowHead(row: BlockRow, previous?: BlockRow): Html {
  const time = utc(row.timestamp)
  const sameDay = previous && utc(previous.timestamp).slice(0, 10) === time.slice(0, 10)
  return html`<th scope="row"><span class="block">Block ${row.block}</span><span class="time">${sameDay ? time.slice(11) : time}</span>${
    row.updated ? html`<span class="tally">${row.updated} of ${row.existing} updated</span>` : ''
  }</th>`
}

async function comparePage(client: FabricVdrClient, ids: string[], labels: Labels): Promise<string> {
  if (!ids.length) {
    return page('Compare', html`<p class="crumbs"><a href="/">Revocation registries</a></p><h1>Compare registries</h1>
<p class="lede">Tick at least one registry in the list, then press Compare selected.</p>`)
  }
  const { registries, rows } = await readComparison(client, ids)
  return page(
    'Compare',
    html`<p class="crumbs"><a href="/">Revocation registries</a></p>
<h1>${registries.length} registries, block by block</h1>
<p class="lede">Each row is a block that wrote at least one of them. Writes in the same block were endorsed against the same ledger state. A registry with no write in a block keeps its version.</p>
<div class="scroll"><table class="lanes">
<thead><tr><th>Block, UTC</th>${registries.map((r) => html`<th>${idCell(labels, r.id, registryHref(r.id))}</th>`)}</tr></thead>
<tbody>
${rows.map((row, i) => html`<tr>${rowHead(row, rows[i - 1])}${row.cells.map(laneCell)}</tr>`)}
<tr class="now"><th scope="row">Now</th>${registries.map((r) => html`<td>${r.version === undefined ? '–' : html`<span class="v">v${r.version}</span>`}</td>`)}</tr>
</tbody>
</table></div>`
  )
}

function errorPage(status: number, message: string): string {
  return page(
    status === 404 ? 'Not found' : 'Ledger unreachable',
    html`<p class="crumbs"><a href="/">Revocation registries</a></p><h1>${status === 404 ? 'Not on the ledger' : 'The peer did not answer'}</h1>
<p class="lede">${message}</p>`
  )
}

/** The admin pages over one ledger connection. Answers GET only: the tool cannot write. */
export function adminServer(client: FabricVdrClient, labels: Labels = {}): Server {
  return createServer(async (request, response) => {
    const send = (status: number, body: string) => {
      response.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      response.end(request.method === 'HEAD' ? undefined : body)
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405, { allow: 'GET, HEAD' }).end()
      return
    }
    const url = new URL(request.url ?? '/', 'http://localhost')
    try {
      if (url.pathname === '/') return send(200, await overviewPage(client, url.searchParams.get('tab') ?? '', labels))
      if (url.pathname === '/registry') return send(200, await registryPage(client, url.searchParams.get('id') ?? '', labels))
      if (url.pathname === '/compare') return send(200, await comparePage(client, url.searchParams.getAll('id'), labels))
      send(404, errorPage(404, `There is no page at ${url.pathname}.`))
    } catch (error) {
      const notFound = error instanceof FabricVdrError && (error.code === 'NOT_FOUND' || error.code === 'INVALID_ARGUMENT')
      send(notFound ? 404 : 502, errorPage(notFound ? 404 : 502, error instanceof Error ? error.message : String(error)))
    }
  })
}
