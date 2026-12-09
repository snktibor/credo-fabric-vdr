import { readFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'

import { connectReader, type Labels, readComparison, readerContext, readLedger, readRegistries, readRegistryView } from './ledger.js'
import { compareText, countsText, type Kind, kinds, listText, showText } from './text.js'
import { adminServer } from './web.js'

const usage = `Read-only admin tool for the Fabric VDR: what the registry holds, and the history of its
revocation registries.

  npm run admin -- list [registries|creddefs|schemas|dids]   the objects of one kind; without a kind, the counts
  npm run admin -- show <revRegDefId>                         one revocation registry: definition, state, history
  npm run admin -- compare <revRegDefId> <revRegDefId>...     several registries side by side, block by block
  npm run admin -- serve [--port 8090]                        the same as web pages on http://127.0.0.1:<port>

  --labels <file>   a JSON object of names for DIDs and object ids, e.g. {"did:vdr:...": "University"}
  --json            print the data as JSON instead of a table

It reads through ${readerContext}, and only evaluates: no
transaction is ever submitted. Set VDR_CRYPTO_CONFIG if the network's crypto-config is elsewhere.`

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    labels: { type: 'string' },
    port: { type: 'string', default: '8090' },
    json: { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h', default: false },
  },
})
const [command, ...args] = positionals
const print = (data: unknown, text: () => string) => console.log(values.json ? JSON.stringify(data, null, 2) : text())

if (values.help || !['list', 'show', 'compare', 'serve'].includes(command)) {
  console.log(usage)
  process.exit(values.help ? 0 : 2)
}
if (command === 'list' && args[0] && !kinds.includes(args[0] as Kind)) {
  console.error(`unknown kind ${args[0]}: one of ${kinds.join(', ')}`)
  process.exit(2)
}
if ((command === 'show' && args.length !== 1) || (command === 'compare' && args.length < 2)) {
  console.error(command === 'show' ? 'show takes one revocation registry id' : 'compare takes two or more revocation registry ids')
  process.exit(2)
}

const labels: Labels = values.labels ? JSON.parse(await readFile(values.labels, 'utf8')) : {}
const client = await connectReader()

try {
  if (command === 'serve') {
    const port = Number(values.port)
    // Loopback only: the pages carry no authentication of their own.
    adminServer(client, labels).listen(port, '127.0.0.1', () => console.log(`VDR admin on http://127.0.0.1:${port}/ (Ctrl+C to stop)`))
    process.on('SIGINT', () => {
      client.close()
      process.exit(0)
    })
  } else if (command === 'list') {
    const ledger = await readLedger(client)
    const kind = args[0] as Kind | undefined
    if (!kind) print(ledger, () => countsText(ledger))
    else {
      const registries = kind === 'registries' ? await readRegistries(client, ledger.revRegDefs) : []
      const data = { registries, creddefs: ledger.credDefs, schemas: ledger.schemas, dids: ledger.dids }[kind]
      print(data, () => listText(ledger, kind, registries, labels))
    }
  } else if (command === 'show') {
    const view = await readRegistryView(client, args[0])
    print(view, () => showText(view.registry, view.history, labels))
  } else {
    const comparison = await readComparison(client, args)
    print(comparison, () => compareText(comparison.registries, comparison.rows, labels))
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
} finally {
  if (command !== 'serve') client.close()
}
