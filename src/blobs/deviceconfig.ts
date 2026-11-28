import { promises as fs } from 'fs'
import path from 'path'
import { DeviceConfig, DeviceConfigNamespace } from '../config/device'
import { getHostBinPath } from '../config/paths'
import { AppRegistration } from '../proto-ts/vendor/adevtool/assets/heterodyne'
import { Namespace } from '../proto-ts/vendor/adevtool/assets/platform_configurator'
import { getBriefPackageInfo } from '../util/aapt2'
import { log } from '../util/log'
import { PathResolver } from '../util/partitions'
import { iterImageApkPaths } from './checkin'
import { NAMESPACE_LIST_PATH, readNamespaceList } from './deviceconfig-namespace-list'
import { extractPhenotypeRegistration } from './phenotype-apk'
import { BUILD_VERSION_SDK_PROP, getProp, PartitionProps } from './props'

// Play services registers a DeviceConfig namespace with Phenotype as the config package
// com.google.android.platform.<namespace>.
export const DEVICE_CONFIG_PACKAGE_PREFIX = 'com.google.android.platform.'

// Google issued this cookie for a request without an account, Android ID or prior cookie.
// Reuse its experiment assignments for DeviceConfig fetches across devices.
export const DEVICE_CONFIG_PSEUDONYMOUS_COOKIE =
  'CuoBCAESnAEBM9Agl7HwPkgI0FabFYJUNOBFeLwHVhzYX2aA3KiNuF3jUNCnP6gFCeyXWuLmJNmbiSNPD_AH9Zk6DC2HLFB8isOL2hu0xxbbT3Oc2VrHcoqZ8IoyRRvSMQMMou7DrizBASv-Bw7S2gh4z9BA4ooYU-Gjq0tnjF1NWAfrn5PE_CpnmluhQS23x1GmlARrrpx9LdgrdmiVOPPIZHgoATJFAXBKQs88ksYGoycBEw4zeweHeqnPQrHOg1Buq2z23QdlJGjXc5o20EuYR4O9M2AgRMRs99RkxKu0ytt6vwoKMon8OU8N'

// Path patterns in an unpacked factory image.
const PARTITIONS = '{system/system,system_ext,product,vendor}'
const PLAY_SERVICES_PATTERNS = [
  'product/priv-app/PrebuiltGmsCore*/PrebuiltGmsCore*.apk',
  'unpacked_apexes/product/apex/*/priv-app/PrebuiltGmsCore*/PrebuiltGmsCore*.apk',
]

/** Returns the first APK or APEX in the list that has the given package name. */
async function findPackage(filePaths: string[], packageName: string, sdk: string) {
  let aapt2 = await getHostBinPath('aapt2')
  for (let filePath of filePaths) {
    let info = await getBriefPackageInfo(aapt2, sdk, filePath)
    if (info.packageName === packageName) return { path: filePath, versionCode: info.versionCode }
  }
}

async function findPackageByPattern(imageDir: string, patterns: string[], packageName: string, sdk: string) {
  let relPaths = await Array.fromAsync(fs.glob(patterns, { cwd: imageDir }))
  let filePaths = relPaths.map(relPath => path.join(imageDir, relPath))
  return findPackage(filePaths, packageName, sdk)
}

/**
 * Returns the package whose version code Play services sends for the namespace, or undefined to
 * request the namespace by name alone.
 */
function getVersionPackage(namespace: string, config: DeviceConfigNamespace, namespaceList: Namespace[]) {
  if (config.version_apk === null) return undefined
  if (config.version_package !== undefined) return config.version_package

  let entry = namespaceList.find(entry => entry.name === namespace)
  if (!entry) throw new Error(`${NAMESPACE_LIST_PATH} has no entry for ${namespace}`)
  // Without a version package, Play services sends the version of one of its own modules, which
  // adevtool does not know.
  return entry.versionPackage || undefined
}

/** Finds the APK or APEX of a version package. `pattern` is the version_apk setting, if any. */
async function findVersionPackage(imageDir: string, pattern: string | undefined, packageName: string, sdk: string) {
  // An APEX file is named after its package, so it needs no search.
  let patterns = [`${PARTITIONS}/apex/${packageName}.{apex,capex}`]
  if (pattern !== undefined) patterns.push(pattern)
  let found = await findPackageByPattern(imageDir, patterns, packageName, sdk)
  if (found !== undefined) return found

  // Without a matching path, search APK manifests for the package name.
  let apkPaths = await iterImageApkPaths(new PathResolver(imageDir))
  found = await findPackage(apkPaths, packageName, sdk)
  if (found !== undefined) {
    let relPath = path.relative(imageDir, found.path)
    log(`Found ${packageName} at ${relPath}. Set version_apk to this path to skip the search`)
  }
  return found
}

/**
 * Builds the Phenotype registration of each namespace the way Play services does. `debug` logs the
 * file that supplied each version.
 */
export async function getDeviceConfigRegistrations(
  device: DeviceConfig,
  imageDir: string,
  props: PartitionProps,
  namespaces: string[],
  debug = false,
) {
  let codename = device.device.name
  let sdk = getProp(props, BUILD_VERSION_SDK_PROP)
  if (!sdk) throw new Error(`${codename}: missing SDK version`)

  // Play services registers these namespaces under its own identity, so each registration is read
  // from the Play services APK.
  let playServices = await findPackageByPattern(imageDir, PLAY_SERVICES_PATTERNS, 'com.google.android.gms', sdk)
  if (playServices === undefined) throw new Error(`${codename}: Play services is not in the factory image`)

  let namespaceList = await readNamespaceList()
  let registrations: AppRegistration[] = []
  for (let namespace of namespaces) {
    let config = device.deviceconfig[namespace]
    if (!config) throw new Error(`${codename}: no DeviceConfig registration configured for ${namespace}`)
    let configPackageName = DEVICE_CONFIG_PACKAGE_PREFIX + namespace

    let versionPackage = getVersionPackage(namespace, config, namespaceList)
    if (versionPackage === undefined) {
      registrations.push(AppRegistration.fromPartial({ configPackage: { name: configPackageName } }))
      continue
    }

    let versionSource = await findVersionPackage(imageDir, config.version_apk ?? undefined, versionPackage, sdk)
    if (versionSource === undefined) {
      throw new Error(
        `${codename}: ${versionPackage} is not in the factory image. ` +
          `Set version_apk of ${namespace} to null to request it by name alone`,
      )
    }
    if (debug) {
      log(`${codename}: ${namespace} uses the version of ${versionPackage} from ${versionSource.path}`)
    }

    // The version package only replaces the version in that registration.
    let { configPackage } = await extractPhenotypeRegistration(playServices.path, configPackageName)
    if (!configPackage || !Number.isSafeInteger(versionSource.versionCode) || versionSource.versionCode <= 0) {
      throw new Error(`${codename}: invalid registration for ${configPackageName}`)
    }
    configPackage.version = String(versionSource.versionCode)
    registrations.push(AppRegistration.fromPartial({ configPackage }))
  }

  return registrations
}

/** Describe the requested DeviceConfig namespaces and the flags selected for each device snapshot. */
export function deviceConfigExperimentNamespaces(device: DeviceConfig, namespaces: string[]) {
  return namespaces.map(name => ({
    packageName: DEVICE_CONFIG_PACKAGE_PREFIX + name,
    label: name,
    configuredFlags: Object.values(device.deviceconfig[name].flags).flat(),
  }))
}
