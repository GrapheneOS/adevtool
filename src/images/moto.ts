import assert from 'assert'
import { createHash } from 'crypto'
import { XMLParser } from 'fast-xml-parser'
import { readFile } from 'fs/promises'
import path from 'path'
import { mapGet } from '../util/data'
import type { FirmwareImages } from './firmware'

const HEADER_SIZE = 256
const BLOCK_SIZE = 4096
const LOOSE_PARTITIONS = new Set(['bluetooth', 'dsp', 'logo'])

// Each record has a NUL-padded name, a little-endian byte count and a payload
// padded to a multiple of 4 KiB. The headers themselves aren't block aligned.
export function unpackMotoContainer(pack: Buffer) {
  let files = new Map<string, Buffer>()
  let offset = 0
  function readHeader() {
    assert(offset + HEADER_SIZE <= pack.length, 'Truncated Motorola container header')
    let header = pack.subarray(offset, offset + HEADER_SIZE)
    offset += HEADER_SIZE
    let nameField = header.subarray(0, HEADER_SIZE - 8)
    let end = nameField.indexOf(0)
    assert(end > 0 && !nameField.subarray(end).some(Boolean), 'Invalid Motorola container name')
    let name = nameField.toString('utf8', 0, end)
    assert(/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(name), 'Invalid Motorola container name: ' + name)
    let size = Number(header.readBigUInt64LE(HEADER_SIZE - 8))
    return { name, size }
  }

  let start = readHeader()
  assert(start.name === 'SINGLE_N_LONELY' && start.size === 0, 'Invalid Motorola container magic')
  for (;;) {
    let { name, size } = readHeader()
    if (name === 'LONELY_N_SINGLE') {
      assert(size === 0 && offset === pack.length, 'Invalid Motorola container trailer')
      return files
    }
    assert(!files.has(name), 'Duplicate Motorola container entry: ' + name)
    let next = offset + Math.ceil(size / BLOCK_SIZE) * BLOCK_SIZE
    assert(size > 0 && next <= pack.length, 'Invalid Motorola container size for ' + name)
    assert(!pack.subarray(offset + size, next).some(Boolean), 'Invalid Motorola container padding for ' + name)
    files.set(name, pack.subarray(offset, offset + size))
    offset = next
  }
}

const xml = new XMLParser({
  ignoreAttributes: false,
  processEntities: false,
  isArray: name => name === 'flash' || name === 'step',
})

// Follow the single package and recipe in wukong factory images. File names
// in the container (e.g. abl.elf) need not match partition names (android_esp).
function readRecipe(pack: Buffer, requested: Set<string>) {
  let files = unpackMotoContainer(pack)
  function manifest(name: string) {
    assert(typeof name === 'string' && name.endsWith('.xml'), 'Expected a single Motorola manifest')
    return xml.parse(mapGet(files, name), true)
  }
  let pkg = manifest('index.xml').index.package
  let recipe = manifest(pkg['@_filename']).package.recipe
  let steps = manifest(recipe['@_filename']).recipe.flash
  assert(Array.isArray(steps) && steps.length > 0, 'Missing Motorola flash recipe')
  return steps
    .filter(step => requested.has(step['@_partition']))
    .map(step => {
      let filename = step['@_filename']
      assert(typeof filename === 'string' && !filename.endsWith('.xml'))
      return { partition: step['@_partition'], data: mapGet(files, filename) }
    })
}

export async function extractMotoFirmware(dir: string, partitions: string[]): Promise<FirmwareImages> {
  let requested = new Set(partitions)
  assert(requested.size === partitions.length, 'Duplicate A/B partition')
  assert(!requested.has('bootloader') && !requested.has('radio'), 'Motorola containers are not A/B partitions')
  let images: FirmwareImages = new Map()
  function add(partition: string, data: Buffer) {
    assert(!images.has(partition + '.img'), 'Duplicate Motorola firmware partition: ' + partition)
    assert(/^[a-z0-9_]+$/.test(partition) && data.length > 0)
    // update_engine needs whole blocks. Restore the zero padding excluded
    // from the declared size of signed bootloader components.
    let length = Math.ceil(data.length / BLOCK_SIZE) * BLOCK_SIZE
    images.set(partition + '.img', length === data.length ? data : Buffer.concat([data], length))
  }

  if (requested.size === 0) return images
  let needContainers = partitions.some(p => !LOOSE_PARTITIONS.has(p))
  let manifest = xml.parse(await readFile(path.join(dir, 'flashfile.xml')), true)
  for (let step of manifest.flashing.steps.step) {
    if (step['@_operation'] !== 'flash') continue
    let partition = step['@_partition']
    let container = partition === 'bootloader' || partition === 'radio'
    if (container) {
      if (!needContainers) continue
    } else if (!requested.has(partition) || !LOOSE_PARTITIONS.has(partition)) {
      continue
    }
    let file = step['@_filename']
    assert(typeof file === 'string' && (container ? file === partition + '.img' : /^[\w-]+\.bin$/.test(file)))
    let data = await readFile(path.join(dir, file))
    assert(createHash('md5').update(data).digest('hex') === step['@_MD5'], 'Motorola checksum mismatch: ' + file)
    if (container) {
      let entries = readRecipe(data, requested)
      if (entries.length === 0) continue
      // Factory installers need the original container in RADIO/. Only its OTA components get block padding.
      assert(!images.has(file), 'Duplicate Motorola container: ' + file)
      images.set(file, data)
      for (let entry of entries) add(entry.partition, entry.data)
    } else {
      add(partition, data)
    }
  }
  let missing = partitions.filter(p => !images.has(p + '.img'))
  assert(missing.length === 0, 'Missing Motorola firmware: ' + missing.join(', '))
  return images
}
