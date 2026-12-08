import { readFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { createRequire } from 'node:module'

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

/** Served from the font packages, so the pages look the same on every machine and need no network. */
const require = createRequire(import.meta.url)
const fonts: Record<string, string> = {
  '/fonts/serif.woff2': '@fontsource-variable/source-serif-4/files/source-serif-4-latin-opsz-normal.woff2',
  '/fonts/serif-italic.woff2': '@fontsource-variable/source-serif-4/files/source-serif-4-latin-opsz-italic.woff2',
  '/fonts/mono.woff2': '@fontsource/ibm-plex-mono/files/ibm-plex-mono-latin-400-normal.woff2',
  '/fonts/mono-semibold.woff2': '@fontsource/ibm-plex-mono/files/ibm-plex-mono-latin-600-normal.woff2',
}

// The look of a printed register extract: serif text, typewriter figures, ruled columns, one red ink for change.
const css = `
@font-face { font-family: "Register Serif"; src: url(/fonts/serif.woff2) format("woff2"); font-weight: 200 900; font-display: swap; }
@font-face { font-family: "Register Serif"; src: url(/fonts/serif-italic.woff2) format("woff2"); font-weight: 200 900; font-style: italic; font-display: swap; }
@font-face { font-family: "Register Mono"; src: url(/fonts/mono.woff2) format("woff2"); font-weight: 400; font-display: swap; }
@font-face { font-family: "Register Mono"; src: url(/fonts/mono-semibold.woff2) format("woff2"); font-weight: 600; font-display: swap; }
:root {
  color-scheme: light;
  --paper: #fbfaf6; --ink: #1d1b17; --ink-2: #5b564d; --rule: #d9d4c9;
  --red: #b3321d; --red-wash: #f5e6df;
  --serif: "Register Serif", "Source Serif 4", Georgia, serif;
  --mono: "Register Mono", "IBM Plex Mono", ui-monospace, Menlo, monospace;
}
* { box-sizing: border-box; }
html { font: 16px/1.5 var(--serif); font-optical-sizing: auto; color: var(--ink); background: var(--paper); }
body { margin: 0; font-variant-numeric: lining-nums tabular-nums; }
::selection { background: var(--red-wash); color: var(--ink); }
a { color: inherit; text-decoration: underline 1px var(--rule); text-underline-offset: 3px; }
a:hover { color: var(--red); text-decoration-color: currentColor; }
:focus-visible { outline: 2px solid var(--ink); outline-offset: 2px; }
code, .id, .v, .tx, .block, .count, .source { font-family: var(--mono); }
.sc, thead th, .facts dt, button { font-variant-caps: all-small-caps; letter-spacing: 0.05em; }

.masthead, main { max-width: 1040px; margin: 0 auto; padding-left: 24px; padding-right: 24px; }
.masthead { padding-top: 20px; }
.masthead .row { display: flex; align-items: center; justify-content: space-between; gap: 12px;
  padding-bottom: 10px; border-bottom: 3px double var(--ink); }
.masthead .title { font-size: 1.1875rem; font-weight: 650; text-decoration: none; }
.masthead .title:hover { color: inherit; }
.stamp { font: 600 0.8125rem/1 var(--mono); letter-spacing: 0.14em; text-transform: uppercase; color: var(--red);
  border: 1px solid currentColor; padding: 5px 7px 4px; }
.source { margin: 8px 0 0; font-size: 0.8125rem; color: var(--ink-2); overflow-wrap: anywhere; }
main { padding-top: 28px; padding-bottom: 56px; }

h1 { margin: 0; font-size: 1.875rem; line-height: 1.15; font-weight: 600; letter-spacing: -0.01em; text-wrap: balance; }
h2 { margin: 40px 0 8px; font-size: 1.25rem; font-weight: 600; }
p { margin: 0; }
.crumbs { margin-bottom: 10px; font-size: 0.9375rem; color: var(--ink-2); }
.lede { margin-top: 10px; max-width: 60ch; color: var(--ink-2); }
.hint { font-size: 0.9375rem; font-style: italic; color: var(--ink-2); }
h2 + .hint { margin: -2px 0 14px; }
.muted { color: var(--ink-2); font-style: italic; }
.name { display: block; }
.id { display: block; font-size: 0.8125rem; color: var(--ink-2); overflow-wrap: anywhere; }
.name.id { font-size: 0.875rem; color: inherit; }
h1 + .id { margin-top: 6px; }
a.ref { display: block; text-decoration: none; }
a.ref .name { text-decoration: underline 1px var(--rule); text-underline-offset: 3px; }
a.ref:hover .name { text-decoration-color: currentColor; }
.v { font-weight: 600; }

.tabs { display: flex; flex-wrap: wrap; gap: 0 24px; margin-top: 22px; border-bottom: 1px solid var(--rule); }
.tabs a { margin-bottom: -1px; padding: 6px 0 8px; color: var(--ink-2); text-decoration: none; border-bottom: 2px solid transparent; }
.tabs a:hover { color: var(--ink); }
.tabs a[aria-current] { color: var(--ink); font-weight: 600; border-bottom-color: var(--ink); }
.tabs .count { margin-left: 6px; font-size: 0.8125rem; font-weight: 400; }

.toolbar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 16px; margin: 18px 0 6px; }
button { font: 600 1rem/1 var(--serif); color: var(--ink); background: transparent; border: 1px solid var(--ink);
  border-radius: 0; padding: 7px 14px 9px; cursor: pointer; }
button:hover { color: var(--paper); background: var(--ink); }
button:active { transform: translateY(1px); }
input[type=checkbox] { width: 16px; height: 16px; margin: 4px 0 0; accent-color: var(--ink); }

table { width: 100%; border-collapse: collapse; }
th, td { padding: 9px 14px 9px 0; text-align: left; vertical-align: top; border-bottom: 1px solid var(--rule); }
th:last-child, td:last-child { padding-right: 0; }
thead th { padding-top: 4px; padding-bottom: 6px; font-size: 1rem; font-weight: 600; color: var(--ink-2); border-bottom: 1px solid var(--ink); vertical-align: bottom; }
td.pick, th.pick { width: 30px; }
td.when, td.nw { white-space: nowrap; }
.empty { padding: 24px 0; color: var(--ink-2); font-style: italic; }
.sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }

.facts { display: grid; grid-template-columns: 11rem 1fr; margin: 24px 0 0; border-top: 1px solid var(--ink); }
.facts dt, .facts dd { margin: 0; padding: 8px 0; border-bottom: 1px solid var(--rule); min-width: 0; }
.facts dt { font-weight: 600; color: var(--ink-2); }

.state { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 14px; }
.state .v { font-size: 1.75rem; line-height: 1.1; }
.revoked { margin-top: 10px; }
.bits { display: grid; grid-template-columns: 2.75rem repeat(25, 16px); gap: 4px; align-items: center; margin-top: 14px; }
.bits b { font: 400 0.8125rem/1 var(--mono); color: var(--ink-2); }
.bits span, .legend i { height: 16px; border: 1px solid var(--rule); background: #fff; }
.bits .on, .legend i.on { background: var(--red); border-color: var(--red); }
.legend { display: flex; gap: 20px; margin-top: 10px; font-size: 0.9375rem; color: var(--ink-2); }
.legend i { display: inline-block; width: 16px; margin-right: 8px; vertical-align: -3px; }

.history td.v, .history td.block { white-space: nowrap; }
.history { min-width: 560px; }
thead .id { font-weight: 400; }
.history .tx { font-size: 0.8125rem; color: var(--ink-2); }

.scroll { overflow-x: auto; }
.lanes-wrap { margin-top: 22px; }
.lanes { min-width: 520px; }
.lanes thead th.lane { color: var(--ink); font-variant-caps: normal; letter-spacing: 0; }
.lanes thead th.lane, .lanes td { padding-left: 14px; border-left: 1px solid var(--rule); }
.lanes tbody th { width: 9.5rem; font-weight: 400; }
.lanes .block { display: block; font-size: 1.0625rem; font-weight: 600; }
.lanes .time { display: block; font-size: 0.875rem; color: var(--ink-2); }
.tally { display: block; margin-top: 4px; color: var(--red); font-weight: 600; }
.mark { display: inline-block; width: 9px; height: 9px; margin-right: 8px; border-radius: 50%; vertical-align: 1px; }
td.created .mark { box-shadow: inset 0 0 0 1.5px var(--ink); }
td.updated .mark { background: var(--red); }
td.updated .v { color: var(--red); }
td.unchanged, td.absent { color: var(--ink-2); font-style: italic; }
td.unchanged .v { font-style: normal; }
.lanes td .tx { display: block; margin: 2px 0 0 17px; font-size: 0.8125rem; color: var(--ink-2); }
tr.now th, tr.now td { border-top: 3px double var(--ink); border-bottom: 0; }
tr.now th { font-weight: 600; }

@media (max-width: 480px) {
  .masthead, main { padding-left: 16px; padding-right: 16px; }
  .facts { grid-template-columns: 1fr; }
  .facts dt { border-bottom: 0; padding-bottom: 0; }
  .bits { grid-template-columns: 2.25rem repeat(25, 9px); gap: 3px; }
  .bits span { height: 9px; }
}
`

function page(title: string, body: Html): string {
  return render(html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · VDR admin</title>
<link rel="preload" href="/fonts/serif.woff2" as="font" type="font/woff2" crossorigin>
<style>${new Html(css)}</style>
</head>
<body>
<header class="masthead">
<div class="row"><a class="title" href="/">VDR admin</a><span class="stamp">Read-only</span></div>
<p class="source">${readerContext}</p>
</header>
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
        ['Cred def', 'Type', 'Tag', 'Schema', 'Created, UTC'],
        ledger.credDefs.map(
          ({ id, value }: Entry) => html`<tr><td>${idCell(labels, id)}</td><td class="nw">${id.includes('/anoncreds/v1/') ? 'v1' : 'v2'} · ${typeShort(value.type)}</td>
<td class="nw">${value.tag}</td><td>${schemaName.get(value.schemaId) ?? shortId(value.schemaId)}</td><td class="when">${minute(value.createdAt)}</td></tr>`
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

/** The revocation list as a ruled grid, 25 indexes to a row, each row labelled with its first index. */
function revocationGrid(length: number, revoked: Set<number>): Html {
  const rows = Array.from({ length: Math.ceil(length / 25) }, (_, row) => row * 25)
  return html`<div class="bits" role="img" aria-label="Revocation list of ${length} indexes, ${revoked.size} revoked">${rows.map(
    (start) => html`<b>${start}</b>${Array.from({ length: Math.min(25, length - start) }, (_, k) => {
      const i = start + k
      return html`<span${revoked.has(i) ? html` class="on"` : ''} title="#${i}${revoked.has(i) ? ' revoked' : ''}"></span>`
    })}`
  )}</div>
<p class="legend"><span><i class="on"></i>revoked</span><span><i></i>valid or not issued</span></p>`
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
  length <= 512 ? revocationGrid(length, revoked) : ''
}`
}

function history(revisions: Revision[]): Html {
  if (!revisions.length) return html`<p class="empty">No revision yet.</p>`
  return html`<table class="history">
<thead><tr><th>Version</th><th>Written, UTC</th><th>Block</th><th>Transaction</th><th>Change</th></tr></thead>
<tbody>${revisions.map(
    (r) => html`<tr><td class="v">v${r.version}</td><td class="when">${utc(r.timestamp)}</td><td class="block">${r.block}</td>
<td><span class="tx" title="${r.txId}">${r.txId.slice(0, 8)}…</span></td><td>${r.change}</td></tr>`
  )}</tbody>
</table>`
}

async function registryPage(client: FabricVdrClient, id: string, labels: Labels): Promise<string> {
  const { registry, history: revisions } = await readRegistryView(client, id)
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
<div class="scroll">${history(revisions)}</div>`
  )
}

function laneCell(cell: Cell): Html {
  switch (cell.kind) {
    case 'absent':
      return html`<td class="absent">not created yet</td>`
    case 'unchanged':
      return html`<td class="unchanged"><span class="v">v${cell.version}</span> unchanged</td>`
    default:
      return html`<td class="${cell.kind}"><span class="mark"></span><span class="v">v${cell.revision.version}</span> ${cell.revision.change}
<span class="tx" title="${cell.revision.txId}">tx ${cell.revision.txId.slice(0, 10)}…</span></td>`
  }
}

function rowHead(row: BlockRow, previous?: BlockRow): Html {
  const time = utc(row.timestamp)
  const sameDay = previous && utc(previous.timestamp).slice(0, 10) === time.slice(0, 10)
  return html`<th scope="row"><span class="block">${row.block}</span><span class="time">${sameDay ? time.slice(11) : time}</span>${
    row.updated ? html`<span class="tally sc">${row.updated} of ${row.existing} updated</span>` : ''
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
<div class="scroll lanes-wrap"><table class="lanes">
<thead><tr><th>Block, UTC</th>${registries.map((r) => html`<th class="lane">${idCell(labels, r.id, registryHref(r.id))}</th>`)}</tr></thead>
<tbody>
${rows.map((row, i) => html`<tr>${rowHead(row, rows[i - 1])}${row.cells.map(laneCell)}</tr>`)}
<tr class="now"><th scope="row" class="sc">Now</th>${registries.map((r) => html`<td>${r.version === undefined ? '–' : html`<span class="v">v${r.version}</span>`}</td>`)}</tr>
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
    const font = fonts[url.pathname]
    if (font) {
      response.writeHead(200, { 'content-type': 'font/woff2', 'cache-control': 'max-age=86400' })
      response.end(await readFile(require.resolve(font)))
      return
    }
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
