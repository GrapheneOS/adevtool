import { promises as fs } from 'fs'
import path from 'path'
import { ADEVTOOL_DIR, DEVICECONFIG_FLAGS_DIR, getHostBinPath } from '../config/paths'
import { Namespace, NamespaceList } from '../proto-ts/vendor/adevtool/assets/platform_configurator'
import { spawnAsync2 } from '../util/process'

// Phenotype flag of the Play services config package com.google.android.gms.platformconfigurator.
export const NAMESPACE_LIST_FLAG = 'ModuleConfig__namespace_list'
export const NAMESPACE_LIST_PATH = path.join(DEVICECONFIG_FLAGS_DIR, 'namespace_list.textproto')

const PROTO_PATH = path.join(ADEVTOOL_DIR, 'assets', 'platform_configurator.proto')

// aprotoc decodes a binary message into text and encodes text into a binary message.
async function aprotoc(mode: 'decode' | 'encode', input: Buffer) {
  return spawnAsync2({
    command: await getHostBinPath('aprotoc'),
    args: [`--proto_path=${path.dirname(PROTO_PATH)}`, `--${mode}=platform_configurator.NamespaceList`, PROTO_PATH],
    stdinData: input,
  })
}

/** Decodes the namespace list and rejects unrelated protobuf messages. */
export function parseNamespaceList(binary: Buffer) {
  try {
    let namespaces = NamespaceList.decode(binary).namespace
    if (namespaces.length > 0 && namespaces.every(entry => entry.name)) return namespaces
  } catch {
    // Other messages may fail to decode or yield entries without names.
  }
  throw new Error(`The input is not a ${NAMESPACE_LIST_FLAG} value`)
}

export async function writeNamespaceList(binary: Buffer) {
  let textproto = await aprotoc('decode', binary)
  let header = `# Value of the Play services Phenotype flag ${NAMESPACE_LIST_FLAG}.\n`

  await fs.mkdir(path.dirname(NAMESPACE_LIST_PATH), { recursive: true })
  await fs.writeFile(NAMESPACE_LIST_PATH, header + textproto)
}

async function loadNamespaceList() {
  let textproto = await fs.readFile(NAMESPACE_LIST_PATH)
  return parseNamespaceList(await aprotoc('encode', textproto))
}

// Every device uses the same list, so the file is read once per run.
let loadedNamespaceList: Promise<Namespace[]> | undefined

export function readNamespaceList() {
  if (loadedNamespaceList === undefined) {
    loadedNamespaceList = loadNamespaceList()
  }
  return loadedNamespaceList
}
