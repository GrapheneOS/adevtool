import { promises as fs } from 'fs'

import assert from 'assert'
import path from 'path'
import type { DeviceConfig, PixelModemCarrierInfoOverride } from '../config/device'
import { getHostBinPath } from '../config/paths'
import { readFile } from '../util/fs'
import { Partition, PathResolver } from '../util/partitions'
import { spawnAsync, spawnAsyncNoOut } from '../util/process'
import { fixXmlVersion } from '../util/xml'
import { BlobEntry } from './entry'
import { filterImportedProps } from './props'

export async function copyBlobs(
  entries: Iterable<BlobEntry>,
  pathResolver: PathResolver,
  destDir: string,
  device: string,
  pixelModemCarrierInfoOverrides: PixelModemCarrierInfoOverride[],
  syspropExclusions: Set<string>,
  imports?: DeviceConfig['sysprop_imports'],
) {
  let patchedTextFiles = new Set<string>()
  let promises = Array.from(entries).map(async entry => {
    let srcPath = entry.partPath.resolve(pathResolver)

    // Symlinks are created at build time, not copied
    let stat = await fs.lstat(srcPath)
    if (stat.isSymbolicLink()) {
      return
    }

    let patched: string | undefined

    // Some files need patching
    let directory = path.dirname(entry.partPath.asPseudoPath())
    if (imports?.directories.includes(directory) && entry.partPath.relPath.endsWith('.prop')) {
      patched = filterImportedProps(await readFile(srcPath), directory, imports, syspropExclusions)
    } else if (entry.partPath.relPath.endsWith('.xml')) {
      let xml = await readFile(srcPath)
      if (
        device === 'wukong' &&
        entry.partPath.asPseudoPath() === 'vendor/etc/aidl/hfp/hfp_codec_capabilities_qti.xml'
      ) {
        // The stock APTX path is missing its closing slash.
        xml = xml.replace(/(<pathConfiguration name="APTX_SWB_Q0_IO" [^<>]*")>/, '$1 />')
        patched = xml
      }
      // Fix Qualcomm XMLs
      patched = fixXmlVersion(xml) ?? patched
      if (xml.startsWith('/*')) {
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
      patchedTextFiles.add(outPath)
      if (outPath.endsWith('.rc')) {
        patched = patched.trimEnd() + '\n'
      }
      await fs.writeFile(outPath, patched)
    } else {
      await fs.copyFile(srcPath, outPath, fs.constants.COPYFILE_FICLONE)
    }

    if (entry.partPath.partition === Partition.Vendor && entry.partPath.relPath === 'firmware/carrierconfig/cfg.db') {
      await patchPixelModemCarrierInfo(outPath, device, pixelModemCarrierInfoOverrides)
    }
  })
  await Promise.all(promises)
  return patchedTextFiles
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
    case Partition.Product:
      if (device === 'wukong' && relPath === 'etc/init/init.mmi.product.rc') {
        // MTE is mandatory. Don't advertise Motorola's Settings toggle.
        return (await readFile(srcPath)).replace(
          /^(?:[ \t]*# Mark MTE as supported in AAPM menu\n)?[ \t]*setprop ro\.arm64\.memtag\.bootctl_settings_toggle true\n/m,
          '',
        )
      }
      break
    case Partition.System:
      if (device === 'wukong' && relPath === 'etc/init/mmi.carrier.2026.rc') {
        let script = path.resolve(path.dirname(srcPath), '../../bin/init.mmi.carrier_2026_nongms.sh')
        return filterCarrierInit(await readFile(srcPath), await readFile(script))
      }
      if (device === 'wukong' && relPath === 'etc/init/init.system.mmi.rc') {
        // Keep the platform provisioning policy on every build variant.
        let rc = (await readFile(srcPath)).replace(
          /^on boot && [^\n]+\n(?:[ \t]+setprop remote_provisioning\.(?:tee|strongbox)\.rkp_only 0\n)+/gm,
          '',
        )
        // setup_shutdown.sh is excluded.
        return rc
          .replace(
            /^(?:service setup_shutdown |on property:persist\.sys\.setup\.shutdown=).*\n(?:[ \t]+.*\n)*\n*/gm,
            '',
          )
          .replace(/^[ \t]+# Store setup_shutdown\.sh disabled flag\n[ \t]+mkdir \/data\/misc\/setupcheck .*\n\n?/m, '')
      }
      break
    case Partition.Vendor: {
      switch (relPath) {
        case 'etc/init/hw/init.mmi.tcmd.rc':
        case 'etc/init/hw/init.mmi.usb.rc':
        case 'etc/init/qfp-daemon.rc':
        case 'etc/init/android.hardware.security.keymint-service.strongbox-thales.rc':
          if (device === 'wukong') return removeTcmd(await readFile(srcPath))
          break
        case 'etc/init/hw/init.mmi.rc':
          if (device === 'wukong') {
            // These actions only start and stop the excluded boot log services.
            return (await readFile(srcPath)).replace(
              /^on .*property:ro\.boot\.mmi\.bootlog=true.*\n(?:[ \t]+(?:start|stop) mmi-bootlog.*\n)+\n*/gm,
              '',
            )
          }
          break
        case 'etc/init/hw/init.mmi.overlay.rc':
          if (device === 'wukong') {
            // ro.carrier defaults to "unknown". Use the bootloader channel directly
            // to select the audio calibration set.
            return (await readFile(srcPath)).replace(/^(on\s.*?property:)ro\.carrier=/gm, '$1ro.boot.carrier=')
          }
          break
        case 'etc/init/feature_enabler_client.rc':
          if (device === 'wukong') {
            // Keep the persist directory setup. The service binary is absent.
            return (await readFile(srcPath)).replace(/^service feature_enabler_client .*(?:\n[ \t].*)*/m, '')
          }
          break
        case 'etc/init/vendor.qti.camera.provider-service_64.rc':
          if (device === 'wukong') {
            // The HAL takes heap addresses above 2^47 for non-pointers and crashes on camera open.
            // The option also gives the service the 39-bit address space of the stock kernel.
            return (await readFile(srcPath)).replace(
              /^service vendor\.camera-provider .*\n/m,
              '$&    disable_hardened_malloc\n',
            )
          }
          break
        case 'etc/gnss/ca.pem':
          return patchGnssCert(await readFile(srcPath))
        case 'etc/gnss/gps.xml':
          return patchGpsXml(await readFile(srcPath))
        case 'etc/gnss/gps.cfg':
          return patchGpsCfg(await readFile(srcPath))
      }
      if (relPath.startsWith('etc/fstab')) {
        return patchFstab(await readFile(srcPath), device)
      }
      break
    }
    case Partition.Recovery: {
      switch (relPath) {
        case 'system/etc/recovery.fstab':
          return patchFstab(await readFile(srcPath), device)
      }
      break
    }
    case Partition.VendorRamdisk:
      if (relPath.startsWith('system/etc/fstab') || relPath.startsWith('fstab.')) {
        return patchFstab(await readFile(srcPath), device)
      }
      break
  }
  return undefined
}

function filterCarrierInit(rc: string, script: string) {
  // Drop services backed by the excluded provisioning scripts and the Google
  // attribution properties. The language service shares their early-fs action.
  let excluded = new Set(
    Array.from(rc.matchAll(/^service\s+(\S+)\s+\/system\/bin\/init\.mmi\.carrier_2026\S*/gm), m => m[1]),
  )
  let sections: string[] = []
  for (let section of rc.split(/(?=^(?:on|service|import)\s)/m)) {
    let [header, ...body] = section.trimEnd().split('\n')
    if (header.startsWith('service ') && excluded.has(header.split(/\s+/)[1])) continue
    if (header.startsWith('on ')) {
      body = body.filter(line => {
        let [command, arg] = line.trim().split(/\s+/)
        if (command === 'setprop') return !/^ro\.(?:com\.google|mot\.gms|opa)\./.test(arg)
        return !excluded.has(arg)
      })
      if (!body.some(line => line.trim() && !line.trimStart().startsWith('#'))) continue
    }
    sections.push([header, ...body].join('\n'))
  }

  return [...sections, ...carrierHardwareActions(script)].join('\n\n') + '\n'
}

// Extract literal settings from the stock carrier cases without running the
// provisioning scripts. ro.carrier can be "unknown" even on a branded device.
function carrierHardwareActions(script: string) {
  let triggers = new Map([
    ['cdma.operator.numeric', 'early-fs'],
    ['ro.cdma.home.operator.numeric', 'early-fs'],
    ['ro.cdma.home.operator.alpha', 'early-fs'],
    ['ro.sys.force_max_chrg_temp', 'post-fs-data'],
  ])
  let actions = new Map<string, string[]>()
  for (let block of script.matchAll(/^\s*case\s+"?\$carrier"?\s+in\b([\s\S]*?)^\s*esac\b/gm)) {
    for (let arm of block[1].split(';;')) {
      let [selector, ...lines] = arm.trim().split('\n')
      for (let line of lines) {
        let [cmd, prop] = line.trim().split(/\s+/)
        let event = triggers.get(prop)
        if (cmd !== 'setprop' || !event) continue
        let match = selector.match(/^([\w-]+(?:\s*\|\s*[\w-]+)*)\s*\)$/)
        assert(match, 'Unexpected Motorola carrier selector: ' + selector)
        for (let channel of match[1].split(/\s*\|\s*/)) {
          let header = `on ${event} && property:ro.boot.carrier=${channel}`
          if (!actions.has(header)) actions.set(header, [header])
          actions.get(header)!.push('    ' + line.trim())
        }
      }
    }
  }
  return Array.from(actions.values(), lines => lines.join('\n'))
}

function removeTcmd(rc: string) {
  // These files also initialize hardware on normal boots. Keep those actions
  // and the vendor_tcmd group used for device node ownership.
  return rc
    .split(/(?=^(?:on|service|import)\s)/m)
    .filter(section => !/^service\s+(?:vendor\.tcmd(?:help)?|tcmd_system|mot_rkp_csr_tcmd)\s/.test(section))
    .filter(section => !/^on\s+.*property:vendor\.tcmd(?:\.|_system\.)/.test(section))
    .join('')
    .replace(/^[ \t]+start[ \t]+vendor\.tcmd[ \t]*\r?\n/gm, '')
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

function patchFstab(orig: string, device: string) {
  if (device === 'wukong') {
    // Only the excluded boot log services use this partition.
    orig = orig.replace(/^\S+[ \t]+\/mnt\/product\/logks[ \t].*\n/m, '')
  }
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
    if (device === 'wukong' && /^\s*system\s+\/system\s/.test(line)) {
      // First-stage init tries standalone GSI keys before the system hashtree in vbmeta.
      line = line.replace(/,avb_keys=([^,\s]+)/, (_, paths: string) => {
        let keys = paths.split(':').filter(key => !/^\/avb\/[a-z]-gsi\.avbpubkey$/.test(key))
        if (keys.length) return ',avb_keys=' + keys.join(':')
        assert(line.includes(',avb=vbmeta,'), line)
        return ''
      })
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
  let extraLines = [
    'UseNtpForAiding=0',
    // This controls prefetching DNS for the SUPL server on each network connection, including when
    // we have SUPL disabled, in addition to caching it for supl.google.com.
    'GlueLayer_IsSlpIpCachingEnable=0',
  ]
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
