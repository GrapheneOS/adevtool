import { promises as fs } from 'fs'
import path from 'path'
import { serializeBlueprint } from '../build/soong'
import { DEVICE_CONFIG_GLOBAL_SCOPE, DeviceConfig } from '../config/device'
import { DEVICECONFIG_FLAGS_DIR } from '../config/paths'
import { isFile } from '../util/fs'

export async function generateDeviceConfigFlags(config: DeviceConfig, vendorDir: string) {
  let { vendor, name } = config.device
  let sourceDir = path.join(DEVICECONFIG_FLAGS_DIR, vendor, name)
  let outputDir = path.join(vendorDir, 'deviceconfig-flags')
  // Remove the output of an earlier run, including snapshots that the config no longer lists.
  await fs.rm(outputDir, { recursive: true, force: true })

  let modules = []
  for (let namespace of Object.keys(config.deviceconfig).sort()) {
    for (let scope of Object.keys(config.deviceconfig[namespace].flags).sort()) {
      let snapshot = path.join(scope, namespace + '.json')
      let source = path.join(sourceDir, snapshot)
      // A device that has no snapshot for this entry gets no module for it.
      if (!(await isFile(source))) continue

      // Older snapshots contain an empty object when none of the selected flags were returned.
      let contents = await fs.readFile(source, 'utf8')
      let flags = JSON.parse(contents)
      if (Object.keys(flags).length === 0) continue

      let output = path.join(outputDir, snapshot)
      await fs.mkdir(path.dirname(output), { recursive: true })
      await fs.writeFile(output, contents)

      modules.push({
        _type: 'prebuilt_etc',
        name: `adevtool_deviceconfig_${scope}_${namespace}`,
        srcs: [snapshot],
        // GlobalDeviceConfig and LocalDeviceConfig in packages/modules/ConfigInfrastructure read
        // these directories under system_ext/etc.
        sub_dir: scope === DEVICE_CONFIG_GLOBAL_SCOPE ? 'global-deviceconfig' : 'local-deviceconfig/' + scope,
        system_ext_specific: true,
      })
    }
  }

  if (modules.length === 0) return { packageNames: [] }
  await fs.writeFile(path.join(outputDir, 'Android.bp'), serializeBlueprint({ modules }))
  return { packageNames: modules.map(module => module.name) }
}
