/**
 * Regenerates docs/screenshots/ from the live network after two demos have run on it: the credo demo
 * of this repository and the self-orchestration demo, in which two suppliers race to withdraw an order.
 * Their run directories sit next to this checkout, in credo-demo/runs/ and self-orchestration/runs/.
 *
 * The newest passing report of each demo says which registries raced and gives the parties' names.
 * Everything on the pages is read from the ledger.
 *
 * The pages are captured 640 CSS pixels wide, so at the full text width of an A4 thesis page (15 cm)
 * the 15 px body text prints at about 10 pt and the smallest text (13 px) at about 8.5 pt. Three
 * device pixels per CSS pixel give about 325 dpi at that width.
 */
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { join, resolve } from 'node:path'

import { chromium } from 'playwright'

import { connectReader, type Labels, readComparison, readRegistryView } from './ledger.js'
import { compareText, showText } from './text.js'
import { adminServer } from './web.js'

const workspace = resolve(import.meta.dirname, '../..')
const out = resolve(import.meta.dirname, '../docs/screenshots')

async function newestReport(demo: string, passed: (report: any) => boolean) {
  const runs = join(workspace, demo, 'runs')
  const dirs = (await readdir(runs).catch(() => []))
    .filter((dir) => /^\d{8}T\d{6}Z$/.test(dir))
    .sort()
    .reverse()
  for (const dir of dirs) {
    const report = JSON.parse(await readFile(join(runs, dir, 'report.json'), 'utf8').catch(() => 'null'))
    if (report && passed(report)) return report
  }
  throw new Error(`no passing report under ${runs}: run the ${demo} demo first`)
}

const selfOrchestration = await newestReport('self-orchestration', (r) => Boolean(r.finishedAt))
const credo = await newestReport('credo-demo', (r) => r.outcome === 'passed')

const labels: Labels = {}
for (const party of [...selfOrchestration.parties, ...credo.parties]) if (party.did) labels[party.did] = party.name

/** The two registries of one double-award attempt, named after their owner and order. */
function racedRegistries(stepId: string): string[] {
  const step = selfOrchestration.steps.find((s: any) => s.id === stepId)
  const own = step.reads.filter((read: any) => /'s registry nitc-order-\d+$/.test(read.what))
  for (const read of own) labels[read.registry] = read.what.replace(/'s registry nitc-order-(\d+)$/, ', order #$1')
  return own.map((read: any) => read.registry)
}
const unguarded = racedRegistries('double-award-unguarded')
const guarded = racedRegistries('double-award-guarded')
const university = credo.objects.revocationRegistryDefinitionId
const institute = credo.objects.instituteRegistryId

const client = await connectReader()
const server = adminServer(client, labels).listen(0, '127.0.0.1')
await new Promise((resolveListen) => server.once('listening', resolveListen))
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
const browser = await chromium.launch()

try {
  await mkdir(out, { recursive: true })
  const page = await browser.newPage({ viewport: { width: 640, height: 900 }, deviceScaleFactor: 3 })
  const shot = async (name: string, path: string, fullPage = true) => {
    if (path) await page.goto(base + path)
    // A full-page capture is never shorter than the viewport: shrink it so the image ends with the content.
    await page.setViewportSize({ width: 640, height: fullPage ? 200 : 900 })
    await page.evaluate(() => document.fonts.ready)
    await page.screenshot({ path: join(out, name), fullPage })
    console.log(`docs/screenshots/${name}`)
  }
  const query = (ids: string[]) => ids.map((id) => `id=${encodeURIComponent(id)}`).join('&')

  // The list as an operator sees it, with the Credo demo's two registries ticked, then the comparison they open.
  await page.goto(`${base}/`)
  for (const id of [university, institute]) await page.check(`input[value="${id}"]`)
  await shot('registries.png', '', false)
  await Promise.all([page.waitForURL(/\/compare\?/), page.click('button[type=submit]')])
  await shot('credo-race.png', '')

  await shot('registry.png', `/registry?id=${encodeURIComponent(university)}`)
  await shot('guard-unguarded.png', `/compare?${query(unguarded)}`)
  await shot('guard-guarded.png', `/compare?${query(guarded)}`)

  const view = await readRegistryView(client, university)
  await writeFile(join(out, 'cli-show.txt'), `${showText(view.registry, view.history, labels)}\n`)
  const race = await readComparison(client, [university, institute])
  await writeFile(join(out, 'cli-compare.txt'), `${compareText(race.registries, race.rows, labels)}\n`)
  console.log('docs/screenshots/cli-show.txt\ndocs/screenshots/cli-compare.txt')
} finally {
  await browser.close()
  server.close()
  client.close()
}
