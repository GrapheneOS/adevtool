import { promises as fs } from 'fs'

import assert from 'assert'
import path from 'path'
import type { PixelModemCarrierInfoOverride } from '../config/device'
import { getHostBinPath } from '../config/paths'
import { readFile } from '../util/fs'
import { Partition, PathResolver } from '../util/partitions'
import { spawnAsync, spawnAsyncNoOut } from '../util/process'
import { BlobEntry } from './entry'

export async function copyBlobs(
  entries: Iterable<BlobEntry>,
  pathResolver: PathResolver,
  destDir: string,
  device: string,
  pixelModemCarrierInfoOverrides: PixelModemCarrierInfoOverride[],
) {
  let promises = Array.from(entries).map(async entry => {
    let srcPath = entry.partPath.resolve(pathResolver)

    // Symlinks are created at build time, not copied
    let stat = await fs.lstat(srcPath)
    if (stat.isSymbolicLink()) {
      return
    }

    let patched: string | undefined

    // Some files need patching
    if (entry.partPath.relPath.endsWith('.xml')) {
      let xml = await readFile(srcPath)
      // Fix Qualcomm XMLs
      if (xml.startsWith('<?xml version="2.0"')) {
        patched = xml.replace(/^<\?xml version="2.0"/, '<?xml version="1.0"')
      } else if (xml.startsWith('/*')) {
        patched = xml
          .split('\n')
          .map(line => {
            switch (line) {
              case '/*':
                return '<!--'
              case ' */':
                return '-->'
              default:
                return line
            }
          })
          .join('\n')
      }
    }

    if (patched === undefined) {
      patched = await maybePatch(entry, srcPath, device)
    }

    let outPath = path.join(destDir, entry.partPath.asPseudoPath())
    await fs.mkdir(path.dirname(outPath), { recursive: true })

    if (patched !== undefined) {
      await fs.writeFile(outPath, patched, { mode: 0o666 | (stat.mode & 0o111) })
    } else {
      await fs.copyFile(srcPath, outPath, fs.constants.COPYFILE_FICLONE)
    }

    if (entry.partPath.partition === Partition.Vendor && entry.partPath.relPath === 'firmware/carrierconfig/cfg.db') {
      await patchPixelModemCarrierInfo(outPath, device, pixelModemCarrierInfoOverrides)
    }
  })
  await Promise.all(promises)
}

// Only supports the Pixel modem cfg.db schema, not arbitrary vendor carrier databases.
// Extending this to update existing rows needs extra care: MCC/MNC is not unique, and multiple
// rows can have different SIM matching rules whose wildcard fields must not be overwritten blindly.
async function patchPixelModemCarrierInfo(dbPath: string, device: string, overrides: PixelModemCarrierInfoOverride[]) {
  let origMode = (await fs.stat(dbPath)).mode
  await fs.chmod(dbPath, 0o600)
  let sqlite3 = await getHostBinPath('sqlite3')
  for (let override of overrides) {
    let numRows = await spawnAsync(sqlite3, [
      dbPath,
      `SELECT COUNT(*) FROM carrier_info WHERE mccmnc = '${override.mccmnc}';`,
    ])
    if (numRows !== '0\n') {
      throw new Error(
        `${device}: cfg.db already contains mccmnc ${override.mccmnc} (${override.name}) - ` +
          `the Pixel carrier_info override is no longer needed for this device and should be removed; ` +
          `check other devices before removing their overrides, since upstream may not update their cfg.db; ` +
          `sqlite query output: ${numRows}`,
      )
    }
    await spawnAsyncNoOut(sqlite3, [
      dbPath,
      `INSERT INTO carrier_info (carrier_id, mccmnc, imsi_prefix_xpattern, spn, gid1, gid2) ` +
        `VALUES (${override.carrier_id}, '${override.mccmnc}', '${override.imsi_prefix_xpattern}', ` +
        `'${override.spn}', '${override.gid1}', '${override.gid2}');`,
    ])
  }
  await fs.chmod(dbPath, origMode)
}

async function maybePatch(entry: BlobEntry, srcPath: string, device: string) {
  let relPath = entry.partPath.relPath
  switch (entry.partPath.partition) {
    case Partition.Vendor: {
      switch (relPath) {
        case 'bin/storage_init.sh': {
          // logd runs on all builds. On userdebug and eng builds, init starts the persistent
          // log writer when logd.logpersistd is set to logcatd. This can happen at boot,
          // before Developer options is opened. The "Store logger data persistently on device"
          // setting selects buffers and leaves the rotation count untouched.
          // On devices with up to 128 GB of storage, this script halves logd.logpersistd.size.
          // A count of 0 stays 0. The script also writes 0 if the property is unset. Init uses
          // its default of 256 rotated files only when the property is empty. With an explicit
          // 0, init passes -n 0 and logcatd exits with status 1 on every restart.
          // Init reports the repeated exits as an updatable process crash, triggering flag recovery.
          let script = await readFile(srcPath)
          return script.replace(
            'setprop $logpersistd_size_prop "$log_buf_size"',
            'setprop $logpersistd_size_prop "$((log_buf_size == 0 ? 64 : log_buf_size))"',
          )
        }
        case 'etc/gnss/ca.pem':
          return patchGnssCert(await readFile(srcPath))
        case 'etc/gnss/gps.xml':
          return patchGpsXml(await readFile(srcPath))
        case 'etc/gnss/gps.cfg':
          return patchGpsCfg(await readFile(srcPath))
      }
      if (relPath.startsWith('etc/fstab')) {
        return patchFstab(await readFile(srcPath))
      }
      break
    }
    case Partition.Recovery: {
      switch (relPath) {
        case 'system/etc/recovery.fstab':
          return patchFstab(await readFile(srcPath))
      }
      break
    }
    case Partition.VendorRamdisk:
      if (relPath.startsWith('system/etc/fstab')) {
        return patchFstab(await readFile(srcPath))
      }
      break
  }
  return undefined
}

function patchGnssCert(orig: string) {
  return (
    orig +
    // Let's Encrypt roots for GrapheneOS SUPL proxy
    '-----BEGIN CERTIFICATE-----\n' +
    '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\n' +
    '-----END CERTIFICATE-----\n' +
    '-----BEGIN CERTIFICATE-----\n' +
    'MIICGzCCAaGgAwIBAgIQQdKd0XLq7qeAwSxs6S+HUjAKBggqhkjOPQQDAzBPMQsw\n' +
    'CQYDVQQGEwJVUzEpMCcGA1UEChMgSW50ZXJuZXQgU2VjdXJpdHkgUmVzZWFyY2gg\n' +
    'R3JvdXAxFTATBgNVBAMTDElTUkcgUm9vdCBYMjAeFw0yMDA5MDQwMDAwMDBaFw00\n' +
    'MDA5MTcxNjAwMDBaME8xCzAJBgNVBAYTAlVTMSkwJwYDVQQKEyBJbnRlcm5ldCBT\n' +
    'ZWN1cml0eSBSZXNlYXJjaCBHcm91cDEVMBMGA1UEAxMMSVNSRyBSb290IFgyMHYw\n' +
    'EAYHKoZIzj0CAQYFK4EEACIDYgAEzZvVn4CDCuwJSvMWSj5cz3es3mcFDR0HttwW\n' +
    '+1qLFNvicWDEukWVEYmO6gbf9yoWHKS5xcUy4APgHoIYOIvXRdgKam7mAHf7AlF9\n' +
    'ItgKbppbd9/w+kHsOdx1ymgHDB/qo0IwQDAOBgNVHQ8BAf8EBAMCAQYwDwYDVR0T\n' +
    'AQH/BAUwAwEB/zAdBgNVHQ4EFgQUfEKWrt5LSDv6kviejM9ti6lyN5UwCgYIKoZI\n' +
    'zj0EAwMDaAAwZQIwe3lORlCEwkSHRhtFcP9Ymd70/aTSVaYgLXTWNLxBo1BfASdW\n' +
    'tL4ndQavEi51mI38AjEAi/V3bNTIZargCyzuFJ0nN6T5U6VR5CmD1/iQMVtCnwr1\n' +
    '/q4AaOeMSQ+2b1tbFfLn\n' +
    '-----END CERTIFICATE-----\n'
  )
}

function patchFstab(orig: string) {
  let replacements = new Map<string, string>([
    // enable regular AVB for dlkm images
    ['avb_keys=no_such_key,', ''],
  ])
  return replaceLines(orig, line => {
    for (let e of replacements) {
      line = line.replace(e[0], e[1])
    }
    let avbPrefix = ',avb='
    let avbPrefixIdx = line.indexOf(avbPrefix)
    if (avbPrefixIdx > 0) {
      let end = line.indexOf(',', avbPrefixIdx + avbPrefix.length)
      assert(end > avbPrefixIdx)
      // disable chained vbmeta
      line = line.replace(line.substring(avbPrefixIdx, end), ',avb=vbmeta')
    }
    return line
  })
}

function patchGpsXml(orig: string) {
  return replaceLines(orig, line => {
    if (line.startsWith('       SuplSslMethod="')) {
      return '       SuplSslMethod="TLSv1_2"'
    } else {
      return line
    }
  })
}

function patchGpsCfg(orig: string) {
  let extraLines = ['UseNtpForAiding=0']
  return (
    extraLines.join('\n') +
    '\n\n' +
    replaceLines(orig, line => {
      if (line.startsWith('SUPL_SSL_METHOD=')) {
        return 'SUPL_SSL_METHOD=TLSv1_3'
      } else {
        return line
      }
    })
  )
}

function replaceLines(multiLine: string, callbackFn: (value: string) => string) {
  return multiLine
    .split('\n')
    .map(line => callbackFn(line))
    .join('\n')
}
