import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import path from 'node:path'
import { buffer } from 'node:stream/consumers'
import * as zip from 'yauzl-promise'
import { serializeBlueprint } from '../build/soong'
import { OS_CHECKOUT_DIR } from '../config/paths'
import { listFilesRecursive, mkdirAndWriteFile } from '../util/fs'
import { Partition, PathResolver } from '../util/partitions'

export const IMS_CARRIER_CONFIG_MODULE = 'imsstack-device-carrier-config'

export function getImsStackApk(source: PathResolver) {
  return source.resolve(Partition.SystemExt, 'priv-app/ImsStack/ImsStack.apk')
}

export async function readImsCarrierConfig(apk: string) {
  const aospDir = path.join(OS_CHECKOUT_DIR, 'packages/modules/ImsStack/java/assets')
  const aosp = new Map<string, Buffer>()
  for await (const file of listFilesRecursive(aospDir)) {
    aosp.set(path.relative(aospDir, file), await fs.readFile(file))
  }
  assert(aosp.size > 0, `missing AOSP assets in ${aospDir}`)
  const assets = new Map<string, Buffer>()
  // AAPT2 uses UTF-8 names even when the ZIP UTF-8 flag is clear.
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const archive = await zip.open(apk, { decodeStrings: false })
  try {
    for await (const entry of archive) {
      assert(Buffer.isBuffer(entry.filename))
      const file = decoder.decode(entry.filename)
      if (!file.startsWith('assets/') || file.endsWith('/')) continue
      const name = file.slice('assets/'.length)
      if (assets.has(name) || name.includes('\\') || name.split('/').some(p => !p || p === '.' || p === '..')) {
        throw new Error(`${apk}: invalid or duplicate asset ${name}`)
      }
      if (!aosp.has(name) && !/^carrier_config(?:_override)?\/.+\.xml$/u.test(name)) {
        throw new Error(`${apk}: unexpected ImsStack asset ${name}`)
      }
      assets.set(name, await buffer(await entry.openReadStream()))
    }
  } finally {
    await archive.close()
  }
  // ImsStack supplies its own defaults from source. Changes to those require review.
  for (const [name, data] of aosp) {
    if (!assets.get(name)?.equals(data)) throw new Error(`${apk}: ${name} is missing or differs from AOSP`)
    assets.delete(name)
  }
  return assets
}

export async function generateImsCarrierConfig(source: PathResolver, vendorDir: string) {
  const assets = await readImsCarrierConfig(getImsStackApk(source))
  const dir = path.join(vendorDir, 'ims-carrier-config')
  await fs.mkdir(path.join(dir, 'assets'), { recursive: true })
  for (const [name, data] of assets) {
    await mkdirAndWriteFile(path.join(dir, 'assets', path.dirname(name)), path.basename(name), data)
  }
  const module = {
    _type: 'android_library',
    name: IMS_CARRIER_CONFIG_MODULE,
    visibility: ['//vendor/adevtool/config/mk/google_devices/common/ims-carrier-config:__pkg__'],
    licenses: ['Android-Apache-2.0'],
    sdk_version: 'current',
    package_name: 'app.grapheneos.ims.carrierconfig.device',
    resource_dirs: [],
    asset_dirs: ['assets'],
  }
  await fs.writeFile(path.join(dir, 'Android.bp'), serializeBlueprint({ modules: [module] }))
}
