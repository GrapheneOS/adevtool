import assert from 'assert'
import { readFile, writeFile } from 'node:fs/promises'
import { BriefPackageInfo } from '../proto-ts/frameworks/base/tools/aapt2/BriefPackageInfo'
import { spawnAsync2 } from './process'
import { getRootChildren } from './xml'

let briefPackageInfoCache = new Map<string, BriefPackageInfo>()

export async function getBriefPackageInfo(aapt2: string, sdkVersion: string, apkPath: string) {
  let cache = briefPackageInfoCache.get(apkPath)
  if (cache !== undefined) {
    return cache
  }

  let out = await spawnAsync2({
    command: aapt2,
    args: ['dump', 'brief-package-info', '--sdk-version', sdkVersion, apkPath],
  })
  let bpi = BriefPackageInfo.decode(out)
  briefPackageInfoCache.set(apkPath, bpi)
  return bpi
}

// Writes resource IDs of apkPath to outPath in the format that is used by "aapt2 link --stable-ids"
export async function dumpResourceIds(aapt2: string, apkPath: string, outPath: string, publicResourceFile?: string) {
  await spawnAsync2({
    command: aapt2,
    args: ['dump', 'ids', '--out', outPath, apkPath],
  })

  if (publicResourceFile === undefined) {
    return
  }

  // A newer platform can assign a final public ID to a formerly private slot,
  // or make a formerly private resource public at a different ID.
  let publicNames = new Map<number, string>()
  let publicIds = new Map<string, number>()
  let children = getRootChildren(await readFile(publicResourceFile), ['resources']).rootChildren as {
    public?: unknown
    ':@'?: { '@_id'?: string; '@_type': string; '@_name': string }
  }[]
  for (let child of children) {
    let attrs = child[':@']
    if (child.public === undefined || attrs?.['@_id'] === undefined) {
      continue
    }
    let name = `android:${attrs['@_type']}/${attrs['@_name']}`
    let id = Number(attrs['@_id'])
    publicNames.set(id, name)
    publicIds.set(name, id)
  }
  assert(publicIds.size > 0)

  let lines = (await readFile(outPath, 'utf8')).trimEnd().split('\n')
  let compatibleIds = lines.filter(line => {
    let [name, value] = line.split(' = ')
    let id = Number(value)
    assert(Number.isInteger(id))
    return (publicNames.get(id) ?? name) === name && (publicIds.get(name) ?? id) === id
  })
  await writeFile(outPath, compatibleIds.join('\n') + '\n')
}
