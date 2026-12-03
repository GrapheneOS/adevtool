import { Command, Flags } from '@oclif/core'
import { promises as fs } from 'fs'
import { createInterface } from 'readline/promises'
import { text } from 'stream/consumers'
import {
  NAMESPACE_LIST_FLAG,
  NAMESPACE_LIST_PATH,
  parseNamespaceList,
  writeNamespaceList,
} from '../blobs/deviceconfig-namespace-list'

async function readInput(file?: string) {
  if (file !== undefined) return fs.readFile(file, 'utf8')
  if (!process.stdin.isTTY) return text(process.stdin)

  // A terminal cuts a pasted line at 4096 bytes. readline avoids this by reading in raw mode.
  let rl = createInterface({ input: process.stdin, output: process.stderr })
  try {
    return await rl.question(`Paste the base64 value of ${NAMESPACE_LIST_FLAG}, then press Enter:\n`)
  } finally {
    rl.close()
  }
}

export default class UpdateDeviceconfigNamespaceList extends Command {
  static description =
    'Write the Play services list of DeviceConfig namespaces to deviceconfig-flags/namespace_list.textproto. ' +
    `The input is the base64 value of the Phenotype flag ${NAMESPACE_LIST_FLAG} in ` +
    'com.google.android.gms.platformconfigurator. ' +
    'Use the default in the Play services APK, or try fetch-phenotype-flags, though the server may have no value. ' +
    'Without --file, paste the value or pipe it to standard input.'

  static flags = {
    file: Flags.file({ char: 'f', exists: true, description: 'file containing the base64 value' }),
  }

  async run() {
    let { flags } = await this.parse(UpdateDeviceconfigNamespaceList)

    // The value may be copied from decompiled code with its quotes, or wrapped over several lines.
    let base64 = (await readInput(flags.file)).replace(/[\s"]/g, '')
    // Buffer.from skips characters that are not base64, so reject them here.
    if (!/^[A-Za-z0-9+/_-]+=*$/.test(base64)) {
      throw new Error('The input is not a base64 string')
    }

    let binary = Buffer.from(base64, 'base64')
    let namespaces = parseNamespaceList(binary)

    await writeNamespaceList(binary)
    this.log(`Wrote ${namespaces.length} namespaces to ${NAMESPACE_LIST_PATH}`)
  }
}
