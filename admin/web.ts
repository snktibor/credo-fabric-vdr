import { createServer, type Server } from 'node:http'

import { type FabricVdrClient, FabricVdrError } from '../src/index.js'
import {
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
const second = (iso: string | undefined) => utc(iso).slice(0, 19)

/** A label with the short id under it, or the short id alone; the full id is in the tooltip. */
function idCell(labels: Labels, id: string, href?: string): Html {
  const label = labelOf(labels, id)
  const text = label ? html`${label}<span class="id">${shortId(id)}</span>` : html`<code>${shortId(id)}</code>`
  return href ? html`<a href="${href}" title="${id}">${text}</a>` : html`<span title="${id}">${text}</span>`
}

const css = `
body { margin: 0; font: 15px/1.45 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; color: #222; background: #fff; }
a { color: #1a5fb4; text-decoration: none; }
a:hover { text-decoration: underline; }
code, .id { font: 13px ui-monospace, Menlo, Consolas, monospace; }
.id { display: block; color: #666; overflow-wrap: anywhere; }
header { display: flex; flex-wrap: wrap; gap: 4px 16px; padding: 10px 16px; background: #f4f4f4; border-bottom: 1px solid #ddd; }
header b { margin-right: 8px; }
header a[aria-current] { color: #222; font-weight: 600; }
.n, .gray { color: #777; }
main { padding: 16px; }
h1 { margin: 0; font-size: 20px; font-weight: 600; }
h2 { margin: 24px 0 8px; font-size: 16px; font-weight: 600; }
p { margin: 8px 0; }
.scroll { overflow-x: auto; }
table { border-collapse: collapse; }
th, td { padding: 5px 10px; border: 1px solid #ddd; text-align: left; vertical-align: baseline; }
.facts th { white-space: nowrap; }
.facts code { overflow-wrap: anywhere; }
th { background: #f4f4f4; font-weight: 600; }
.list, .lanes { width: 100%; }
.nw { white-space: nowrap; }
td.new { background: #fff3c4; }
.bits { display: grid; grid-template-columns: repeat(25, 12px); gap: 3px; }
.bits span { height: 12px; border: 1px solid #bbb; }
.bits .on { background: #c62828; border-color: #c62828; }
@media (max-width: 480px) {
  main { padding: 12px; }
  .bits { grid-template-columns: repeat(25, 9px); gap: 2px; }
  .bits span { height: 9px; }
}
`

const tabs = [
  { key: 'registries', title: 'Revocation registries', count: (l: Ledger) => l.revRegDefs.length },
  { key: 'creddefs', title: 'Cred defs', count: (l: Ledger) => l.credDefs.length },
  { key: 'schemas', title: 'Schemas', count: (l: Ledger) => l.schemas.length },
  { key: 'dids', title: 'DIDs', count: (l: Ledger) => l.dids.length },
]

function page(title: string, body: Html, nav?: { ledger: Ledger; current: string }): string {
  return render(html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · VDR admin</title>
<style>${new Html(css)}</style>
</head>
<body>
<header><b>VDR admin</b>${tabs.map(
    (t) => html`<a href="/?tab=${t.key}"${nav?.current === t.key ? html` aria-current="page"` : ''}>${t.title}${
      nav ? html` <span class="n">${t.count(nav.ledger)}</span>` : ''
    }</a>`
  )}</header>
<main>${body}</main>
</body>
</html>`)
}

function listTable(head: string[], rows: Html[], empty: string): Html {
  if (!rows.length) return html`<p class="gray">${empty}</p>`
  return html`<div class="scroll"><table class="list"><thead><tr>${head.map((h) => html`<th>${h}</th>`)}</tr></thead><tbody>${rows}</tbody></table></div>`
}

function registriesSection(registries: Registry[], labels: Labels): Html {
  if (!registries.length) return html`<p class="gray">No revocation registry yet.</p>`
  return html`<form action="/compare" method="get">
<p><button type="submit">Compare selected</button></p>
${listTable(
  ['', 'Registry', 'Profile', 'Version', 'Last write (UTC)'],
  registries.map(
    (r) => html`<tr>
<td><input type="checkbox" name="id" value="${r.id}" aria-label="Compare ${labelOf(labels, r.id) ?? shortId(r.id)}"></td>
<td>${idCell(labels, r.id, registryHref(r.id))}</td>
<td class="nw">${r.profile} · ${typeShort(r.type)}</td>
<td>${r.version === undefined ? html`<span class="gray">–</span>` : `v${r.version}`}</td>
<td class="nw">${minute(r.updatedAt ?? r.createdAt)}</td>
</tr>`
  ),
  ''
)}
</form>`
}

function otherSection(ledger: Ledger, tab: string, labels: Labels): Html {
  const schemaName = new Map(ledger.schemas.map((s) => [s.id, `${s.value.name} ${s.value.version}`]))
  switch (tab) {
    case 'creddefs':
      return listTable(
        ['Cred def', 'Type', 'Tag', 'Schema', 'Created (UTC)'],
        ledger.credDefs.map(
          ({ id, value }: Entry) => html`<tr><td>${idCell(labels, id)}</td><td class="nw">${id.includes('/anoncreds/v1/') ? 'v1' : 'v2'} · ${typeShort(value.type)}</td>
<td class="nw">${value.tag}</td><td>${schemaName.get(value.schemaId) ?? shortId(value.schemaId)}</td><td class="nw">${minute(value.createdAt)}</td></tr>`
        ),
        'No credential definition yet.'
      )
    case 'schemas':
      return listTable(
        ['Schema', 'Attributes', 'Issuer', 'Created (UTC)'],
        ledger.schemas.map(
          ({ id, value }: Entry) => html`<tr><td title="${id}">${value.name} ${value.version}<span class="id">${shortId(id)}</span></td>
<td>${value.attrNames.join(', ')}</td><td>${idCell(labels, value.issuerId)}</td><td class="nw">${minute(value.createdAt)}</td></tr>`
        ),
        'No schema yet.'
      )
    default:
      return listTable(
        ['DID', 'Status', 'Key', 'Created (UTC)'],
        ledger.dids.map(
          ({ id, value }: Entry) => html`<tr><td>${idCell(labels, id)}</td><td>${value.status}</td>
<td>${value.verificationMethod?.map((m: any) => m.publicKeyJwk?.crv ?? m.type).join(', ')}</td><td class="nw">${minute(value.createdAt)}</td></tr>`
        ),
        'No DID yet.'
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
  return page(current.title, section, { ledger, current: current.key })
}

function revocationState(registry: Registry): Html {
  if (registry.version === undefined) return html`<p class="gray">No entry yet.</p>`
  if (registry.profile === 'v2') {
    return html`<p>v${registry.version}, accumulator <code title="${registry.accumulator}">${registry.accumulator?.slice(0, 24)}…</code></p>`
  }
  const revoked = new Set(registry.revoked)
  const length = registry.listLength ?? 0
  return html`<p>v${registry.version}, ${revoked.size} of ${registry.maxCredNum} revoked${revoked.size ? `: ${indexList([...revoked])}` : ''}</p>
${
  // shortcut: one cell per index stops being readable past a few hundred; above that only the indexes are listed
  length <= 512
    ? html`<div class="bits" role="img" aria-label="${revoked.size} of ${length} revoked">${Array.from(
        { length },
        (_, i) => html`<span${revoked.has(i) ? html` class="on"` : ''} title="#${i}"></span>`
      )}</div>`
    : ''
}`
}

function history(revisions: Revision[]): Html {
  if (!revisions.length) return html`<p class="gray">No write yet.</p>`
  return html`<div class="scroll"><table>
<thead><tr><th>Version</th><th>Written (UTC)</th><th>Block</th><th>Tx</th><th>Change</th></tr></thead>
<tbody>${revisions.map(
    (r) => html`<tr><td>v${r.version}</td><td class="nw">${utc(r.timestamp)}</td><td>${r.block}</td>
<td><code title="${r.txId}">${r.txId.slice(0, 8)}</code></td><td class="nw">${r.change}</td></tr>`
  )}</tbody>
</table></div>`
}

async function registryPage(client: FabricVdrClient, id: string, labels: Labels): Promise<string> {
  const { registry, history: revisions } = await readRegistryView(client, id)
  // Only the registry's own label names it; the issuer's label belongs to the Issuer row.
  const name = labels[id] ?? 'Revocation registry'
  return page(
    name,
    html`<h1>${name}</h1>
<p class="id">${id}</p>
<table class="facts">
<tr><th>Issuer</th><td>${idCell(labels, registry.issuerId)}</td></tr>
<tr><th>Profile</th><td>AnonCreds ${registry.profile}, ${registry.type}</td></tr>
<tr><th>Capacity</th><td>${registry.maxCredNum}</td></tr>
<tr><th>Cred def</th><td>${idCell(labels, registry.credDefId)}</td></tr>
${registry.tailsLocation ? html`<tr><th>Tails</th><td><code>${registry.tailsLocation}</code></td></tr>` : ''}
<tr><th>Created (UTC)</th><td>${utc(registry.createdAt)}</td></tr>
</table>
<h2>Status list</h2>
${revocationState(registry)}
<h2>History</h2>
${history(revisions)}`
  )
}

function laneCell(cell: Cell): Html {
  switch (cell.kind) {
    case 'absent':
      return html`<td class="gray">–</td>`
    case 'unchanged':
      return html`<td class="gray">v${cell.version}</td>`
    default:
      return html`<td class="new">v${cell.revision.version} ${cell.revision.change}</td>`
  }
}

async function comparePage(client: FabricVdrClient, ids: string[], labels: Labels): Promise<string> {
  if (!ids.length) return page('Compare', html`<p>Select at least one registry on the <a href="/">list</a>.</p>`)
  const { registries, rows } = await readComparison(client, ids)
  return page(
    'Compare',
    html`<div class="scroll"><table class="lanes">
<thead><tr><th>Block</th><th>Time (UTC)</th>${registries.map((r) => html`<th>${idCell(labels, r.id, registryHref(r.id))}</th>`)}</tr></thead>
<tbody>${rows.map((row) => html`<tr><td>${row.block}</td><td class="nw">${second(row.timestamp)}</td>${row.cells.map(laneCell)}</tr>`)}</tbody>
</table></div>`
  )
}

function errorPage(status: number, message: string): string {
  return page(status === 404 ? 'Not found' : 'Error', html`<h1>${status === 404 ? 'Not found' : 'The peer did not answer'}</h1><p>${message}</p>`)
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
