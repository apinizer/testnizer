/**
 * Issue #339 — a WSDL imported from the local file system: a file, a folder
 * or a .zip, with its `wsdl:import` / `xsd:import` / `xsd:include`
 * references resolved INSIDE the picked source.
 *
 * Before: a file's content travelled to the renderer and back, main stripped
 * every import element (`wsdl-refs.ts`) and parsed what was left — types
 * from sibling XSDs were missing from the example envelopes; folders and
 * zips could not be picked at all, and the SOAP editor kept no link to the
 * file. These cases go through the new channels (`import:wsdl:pick`,
 * `import:wsdl:inspect`, `import:wsdl` with a handle, `wsdl:parseFile`,
 * `wsdl:parseLink`): none of them existed before.
 *
 * Real handlers, the real node-soap parse, real files on disk; only the
 * native dialog and electron-store are stubbed. The "remote reference" case
 * points at a local HTTP server and asserts it was never called.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as soap from 'soap'
import { rawZip, unixMode, type RawZipEntry } from '../../fixtures/raw-zip'
import {
  createTestDb,
  makeElectronMock,
  seedProject,
  seedWorkspace,
  setupHandlerHarness,
} from './helpers'

const harness = setupHandlerHarness()
const dialogState = vi.hoisted(() => ({ pick: null as string | null, calls: [] as unknown[] }))
vi.mock('electron', () => ({
  ...makeElectronMock(),
  dialog: {
    showOpenDialog: async (options: unknown) => {
      dialogState.calls.push(options)
      return dialogState.pick
        ? { canceled: false, filePaths: [dialogState.pick] }
        : { canceled: true, filePaths: [] }
    },
    showSaveDialog: async () => ({ canceled: true, filePath: undefined }),
    showMessageBox: async () => ({ response: 0 }),
  },
}))

let testDb: ReturnType<typeof createTestDb>
vi.mock('../../../src/main/db/database', () => ({ getDb: () => testDb }))

const storeState = vi.hoisted(() => ({ values: {} as Record<string, unknown> }))
class FakeStore {
  get(key: string): unknown {
    return storeState.values[key]
  }
  set(key: string, value: unknown): void {
    storeState.values[key] = value
  }
}
vi.mock('electron-store', () => ({ default: FakeStore }))

const { registerImportExportHandlers } = await import('../../../src/main/ipc/import-export.handler')
const { registerSoapHandlers } = await import('../../../src/main/ipc/soap.handler')
const { readPickedWsdl, WsdlSourceError } = await import('../../../src/main/import/wsdl')
const { SOURCE_LIMITS } = await import('../../../src/main/import/archive/limits')
const { protocolMetadataOf } = await import('../../../src/shared/protocol-metadata')

const FIX = path.join(__dirname, '../../fixtures/wsdl-local')
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'testnizer-wsdl339-')))
let dirSeq = 0
const freshDir = (label: string): string => {
  const d = path.join(tmp, `${label}-${++dirSeq}`)
  fs.mkdirSync(d, { recursive: true })
  return d
}
const copyFixture = (name: string, into: string): string => {
  const dest = path.join(into, name)
  fs.cpSync(path.join(FIX, name), dest, { recursive: true })
  return dest
}

/** Every file under `dir` as zip entries (POSIX names, `prefix` in front). */
function zipEntriesOf(dir: string, prefix = ''): RawZipEntry[] {
  const out: RawZipEntry[] = []
  const walk = (abs: string, rel: string): void => {
    for (const d of fs.readdirSync(abs, { withFileTypes: true })) {
      const childRel = rel ? `${rel}/${d.name}` : d.name
      if (d.isDirectory()) walk(path.join(abs, d.name), childRel)
      else out.push({ name: prefix + childRel, data: fs.readFileSync(path.join(abs, d.name)) })
    }
  }
  walk(dir, '')
  return out
}
function writeZip(entries: RawZipEntry[], name = 'source.zip'): string {
  const file = path.join(freshDir('zip'), name)
  fs.writeFileSync(file, rawZip(entries))
  return file
}

// ─── IPC shapes ──────────────────────────────────────────────────────

interface Issue {
  code: string
  params: Record<string, string>
  text: string
}
interface Result<T> {
  success: boolean
  data?: T
  error?: string
  errorCode?: string
  errorParams?: Record<string, string>
}
interface Pick {
  handle: string
  source: 'file' | 'folder' | 'zip'
  name: string
  roots: Array<{ id: string; path: string; services: number; operations: number; error?: Issue }>
  warnings: Issue[]
}
interface Detail {
  rootId: string
  path: string
  services: Array<{ name: string; ports: Array<{ name: string; operations: string[] }> }>
  referencedFiles: number
  warnings: Issue[]
  link: string | null
  linkNote?: string
}
interface Imported {
  success: boolean
  error?: string
  errorCode?: string
  endpointCount?: number
  warnings?: string[]
  wsdlLink?: string | null
  wsdlLinkNote?: string
  wsdlIssues?: Issue[]
}
interface EditorParse {
  services: Array<{
    name: string
    ports: Array<{ name: string; operations: Array<{ name: string; exampleRequest: string }> }>
  }>
  path: string
  link: string | null
  linkNote?: string
  referencedFiles: number
  issues: Issue[]
}

async function pick(
  p: string | null,
  kind: 'file' | 'folder' = 'file',
): Promise<Result<Pick | null>> {
  dialogState.pick = p
  return (await harness.invoke('import:wsdl:pick', { kind })) as Result<Pick | null>
}
async function picked(p: string, kind: 'file' | 'folder' = 'file'): Promise<Pick> {
  const r = await pick(p, kind)
  expect(r.error, r.error).toBeUndefined()
  expect(r.success).toBe(true)
  return r.data as Pick
}
const inspect = async (handle: string, rootId: string, pid?: string): Promise<Result<Detail>> =>
  (await harness.invoke('import:wsdl:inspect', {
    handle,
    rootId,
    projectId: pid,
  })) as Result<Detail>
async function importPick(handle: string, rootId?: string, pid = projectId): Promise<Imported> {
  const r = (await harness.invoke('import:wsdl', {
    projectId: pid,
    handle,
    rootId,
  })) as Result<Imported>
  expect(r.success).toBe(true)
  return r.data as Imported
}

// ─── DB ──────────────────────────────────────────────────────────────

let workspaceId = ''
let projectId = ''

interface EndpointRow {
  id: string
  name: string
  path: string
  request_schema: string
}
const rowsOf = (pid = projectId): EndpointRow[] =>
  testDb
    .prepare('SELECT * FROM endpoints WHERE project_id = ? ORDER BY sort_order, name')
    .all(pid) as EndpointRow[]
const soapOf = (row: EndpointRow): Record<string, unknown> =>
  (JSON.parse(row.request_schema).metadata as { soap: Record<string, unknown> }).soap
const bodyOf = (row: EndpointRow): string =>
  (JSON.parse(row.request_schema).body as { content: string }).content
const setWorkingDirectory = (dir: string | undefined, pid = projectId): void => {
  storeState.values[`project.${pid}.settings`] = dir === undefined ? {} : { workingDirectory: dir }
}

/** The endpoints and folders an import wrote, without the per-source link fields. */
function importedShape(pid: string): unknown {
  const folders = (
    testDb
      .prepare('SELECT name FROM folders WHERE project_id = ? ORDER BY name')
      .all(pid) as Array<{
      name: string
    }>
  ).map((f) => f.name)
  const endpoints = rowsOf(pid).map((r) => {
    const soapMeta = { ...soapOf(r) }
    delete soapMeta.wsdlFile
    delete soapMeta.wsdlFileNote
    return { name: r.name, path: r.path, body: bodyOf(r), soap: soapMeta }
  })
  return { folders, endpoints }
}

const XSD_ELEMENTS = ['firstOperand', 'secondOperand', 'amount', 'currency']

let server: Server
let remoteUrl = ''
let remoteHits = 0
beforeAll(async () => {
  server = createServer((_req, res) => {
    remoteHits++
    res.writeHead(200, { 'Content-Type': 'text/xml' })
    res.end(
      '<xsd:schema xmlns:xsd="http://www.w3.org/2001/XMLSchema"><xsd:element name="remoteLeak" type="xsd:string"/></xsd:schema>',
    )
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  remoteUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/remote.xsd`
})
afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  fs.rmSync(tmp, { recursive: true, force: true })
})

beforeEach(() => {
  harness.reset()
  storeState.values = {}
  dialogState.pick = null
  dialogState.calls = []
  remoteHits = 0
  testDb = createTestDb()
  workspaceId = seedWorkspace(testDb)
  projectId = seedProject(testDb, workspaceId)
  registerImportExportHandlers()
  registerSoapHandlers()
})
afterEach(() => {
  testDb.close()
  vi.restoreAllMocks()
})

// ─── Types from other files ──────────────────────────────────────────

describe('a WSDL whose types live in sibling and nested XSDs', () => {
  it('imported from its file: every reference is read and the envelope holds the XSD types', async () => {
    const calc = copyFixture('calc', freshDir('file'))
    const p = await picked(path.join(calc, 'service.wsdl'))
    expect(p.source).toBe('file')
    expect(p.roots).toEqual([{ id: 'r0', path: 'service.wsdl', services: 1, operations: 1 }])

    const detail = await inspect(p.handle, 'r0')
    expect(detail.data?.referencedFiles).toBe(4) // interface WSDL + 3 XSDs
    expect(detail.data?.warnings).toEqual([])
    expect(detail.data?.services).toEqual([
      {
        name: 'CalculatorService',
        ports: [
          {
            name: 'CalculatorPort',
            endpointUrl: 'http://calc.example.test/soap',
            operations: ['Add'],
          },
        ],
      },
    ])

    const res = await importPick(p.handle, 'r0')
    expect(res.error).toBeUndefined()
    expect(res.endpointCount).toBe(1)
    const [add] = rowsOf()
    expect(add.name).toBe('Add')
    for (const el of XSD_ELEMENTS) expect(bodyOf(add)).toContain(`:${el}>`)
    // What the SOAP editor opens: WSDL mode, the operation selected, its action.
    const meta = soapOf(add)
    expect(meta).toMatchObject({
      mode: 'wsdl',
      wsdlUrl: '',
      selectedService: 'CalculatorService',
      selectedPort: 'CalculatorPort',
      selectedOperation: 'Add',
      soapAction: 'http://example.test/calc/Add',
    })
  })

  it('the same files picked as a folder and as a .zip import the same endpoints', async () => {
    const calc = copyFixture('calc', freshDir('same'))
    const projects = {
      file: projectId,
      folder: seedProject(testDb, workspaceId, 'folder'),
      zip: seedProject(testDb, workspaceId, 'zip'),
    }
    const fromFile = await picked(path.join(calc, 'service.wsdl'))
    await importPick(fromFile.handle, 'r0', projects.file)

    const fromFolder = await picked(calc, 'folder')
    expect(fromFolder.source).toBe('folder')
    // The interface WSDL is imported by service.wsdl: not a root.
    expect(fromFolder.roots.map((r) => r.path)).toEqual(['service.wsdl'])
    await importPick(fromFolder.handle, fromFolder.roots[0].id, projects.folder)

    // A zipped folder (one top folder, as a zip tool writes it).
    const fromZip = await picked(writeZip(zipEntriesOf(calc, 'calc/')))
    expect(fromZip.source).toBe('zip')
    expect(fromZip.roots.map((r) => r.path)).toEqual(['service.wsdl'])
    await importPick(fromZip.handle, fromZip.roots[0].id, projects.zip)

    const shape = importedShape(projects.file)
    expect(importedShape(projects.folder)).toEqual(shape)
    expect(importedShape(projects.zip)).toEqual(shape)
    for (const el of XSD_ELEMENTS) expect(JSON.stringify(shape)).toContain(`:${el}>`)
  })
})

// ─── Root WSDLs ──────────────────────────────────────────────────────

describe('a folder or .zip with several root WSDLs', () => {
  for (const kind of ['folder', 'zip'] as const) {
    it(`${kind}: both roots are offered and each imports`, async () => {
      const dir = copyFixture('two-roots', freshDir('roots'))
      const source = kind === 'folder' ? dir : writeZip(zipEntriesOf(dir))
      const p = await picked(source, kind === 'folder' ? 'folder' : 'file')
      expect(p.roots.length).toBe(2)
      // orders-interface.wsdl is imported by orders.wsdl.
      expect(p.roots.map((r) => [r.path, r.services, r.operations])).toEqual([
        ['billing.wsdl', 1, 1],
        ['orders.wsdl', 1, 1],
      ])

      // No root named → "choose one", and the handle is still there.
      const unnamed = (await harness.invoke('import:wsdl', {
        projectId,
        handle: p.handle,
      })) as Result<Imported>
      expect(unnamed.data?.success).toBe(false)
      expect(unnamed.data?.errorCode).toBe('WSDL_ROOT_REQUIRED')

      const billing = p.roots.find((r) => r.path === 'billing.wsdl')!
      expect((await inspect(p.handle, billing.id)).data?.services[0].name).toBe('BillingService')
      await importPick(p.handle, billing.id)
      expect(rowsOf().map((r) => r.name)).toEqual(['GetInvoice'])

      // The other root, through a pick of its own (a handle imports once).
      const again = await picked(source, kind === 'folder' ? 'folder' : 'file')
      const orders = again.roots.find((r) => r.path === 'orders.wsdl')!
      const other = seedProject(testDb, workspaceId, 'orders')
      await importPick(again.handle, orders.id, other)
      expect(rowsOf(other).map((r) => r.name)).toEqual(['PlaceOrder'])
    })
  }
})

// ─── Typed by content ────────────────────────────────────────────────

describe('a file is a WSDL by its content, not its extension', () => {
  it('a WSDL saved as .txt imports when picked as a file', async () => {
    const p = await picked(copyFixture('plain', freshDir('txt')) + '/hello.txt')
    expect(p.roots).toEqual([{ id: 'r0', path: 'hello.txt', services: 1, operations: 1 }])
    await importPick(p.handle)
    expect(rowsOf().map((r) => r.name)).toEqual(['SayHello'])
  })

  it('a .txt WSDL inside a folder or a .zip is found as a root', async () => {
    const dir = copyFixture('plain', freshDir('txt-folder'))
    fs.copyFileSync(path.join(FIX, 'not-wsdl/pom.xml'), path.join(dir, 'pom.xml'))
    expect((await picked(dir, 'folder')).roots.map((r) => r.path)).toEqual(['hello.txt'])
    expect((await picked(writeZip(zipEntriesOf(dir)))).roots.map((r) => r.path)).toEqual([
      'hello.txt',
    ])
  })

  it('an XML file that is not a WSDL is refused, naming its root element', async () => {
    const r = await pick(path.join(FIX, 'not-wsdl/pom.xml'))
    expect(r.success).toBe(false)
    expect(r.errorCode).toBe('WSDL_ROOT_ELEMENT')
    expect(r.errorParams).toMatchObject({ name: 'pom.xml', root: 'project' })
    expect(r.error).toContain('<project>')

    // The right local name in another namespace (BPMN) is not a WSDL either.
    const bpmn = await pick(path.join(FIX, 'not-wsdl/process.bpmn.xml'))
    expect(bpmn.errorCode).toBe('WSDL_ROOT_NAMESPACE')
    expect(bpmn.errorParams).toMatchObject({
      root: 'bpmn:definitions',
      namespace: 'http://www.omg.org/spec/BPMN/20100524/MODEL',
    })
  })

  it('a non-XML file, a WSDL 2.0 document and a folder without a WSDL are refused', async () => {
    const dir = freshDir('bad')
    fs.writeFileSync(path.join(dir, 'spec.json'), '{"openapi":"3.0.0"}')
    expect((await pick(path.join(dir, 'spec.json'))).errorCode).toBe('WSDL_NOT_XML')

    fs.writeFileSync(
      path.join(dir, 'v2.wsdl'),
      '<?xml version="1.0"?><description xmlns="http://www.w3.org/ns/wsdl"/>',
    )
    const v2 = await pick(path.join(dir, 'v2.wsdl'))
    expect(v2.errorCode).toBe('WSDL_20_UNSUPPORTED')
    expect(v2.errorParams?.root).toBe('description')

    const none = copyFixture('not-wsdl', freshDir('none'))
    const r = await pick(none, 'folder')
    expect(r.errorCode).toBe('WSDL_NONE_FOUND')
  })

  it('a folder picked where a file was expected gets the folder message', async () => {
    const r = await pick(copyFixture('calc', freshDir('as-file')), 'file')
    expect(r.errorCode).toBe('WSDL_PICKED_FOLDER')
  })
})

// ─── Security matrix ─────────────────────────────────────────────────

const CANARY = 'canaryLeak'

/** A root WSDL whose inline schema refers to every kind of reference this import refuses. */
function securityFixture(): { root: string; folder: string; outside: string } {
  const base = freshDir('sec')
  const folder = path.join(base, 'service')
  fs.mkdirSync(path.join(folder, 'sub'), { recursive: true })
  const outsideDir = path.join(base, 'outside')
  fs.mkdirSync(outsideDir)
  const outside = path.join(base, 'outside.xsd')
  const canarySchema = `<?xml version="1.0"?><xsd:schema xmlns:xsd="http://www.w3.org/2001/XMLSchema" targetNamespace="urn:svc"><xsd:element name="${CANARY}" type="xsd:string"/></xsd:schema>`
  fs.writeFileSync(outside, canarySchema)
  fs.writeFileSync(path.join(outsideDir, 'x.xsd'), canarySchema)
  fs.symlinkSync(outside, path.join(folder, 'linked.xsd'))
  fs.symlinkSync(outsideDir, path.join(folder, 'sub', 'linkdir'))
  fs.writeFileSync(
    path.join(folder, 'big.xsd'),
    Buffer.alloc(SOURCE_LIMITS.maxFileBytes + 10, 0x20),
  )
  fs.writeFileSync(
    path.join(folder, 'types.xsd'),
    `<?xml version="1.0"?>
<xsd:schema xmlns:xsd="http://www.w3.org/2001/XMLSchema" targetNamespace="urn:svc" elementFormDefault="qualified">
  <xsd:element name="Ping"><xsd:complexType><xsd:sequence><xsd:element name="token" type="xsd:string"/></xsd:sequence></xsd:complexType></xsd:element>
  <xsd:element name="PingResponse"><xsd:complexType><xsd:sequence><xsd:element name="ok" type="xsd:boolean"/></xsd:sequence></xsd:complexType></xsd:element>
</xsd:schema>`,
  )
  const refs = [
    `<xsd:include schemaLocation="types.xsd"/>`,
    `<xsd:include schemaLocation="../outside.xsd"/>`,
    `<xsd:include schemaLocation="linked.xsd"/>`,
    `<xsd:include schemaLocation="sub/linkdir/x.xsd"/>`,
    `<xsd:include schemaLocation="${outside}"/>`,
    `<xsd:include schemaLocation="file://${outside}"/>`,
    `<xsd:import namespace="urn:remote" schemaLocation="${remoteUrl}"/>`,
    `<xsd:include schemaLocation="nowhere.xsd"/>`,
    `<xsd:include schemaLocation="big.xsd"/>`,
    `<xsd:redefine schemaLocation="types.xsd"/>`,
  ]
  fs.writeFileSync(
    path.join(folder, 'svc.wsdl'),
    `<?xml version="1.0"?>
<wsdl:definitions xmlns:wsdl="http://schemas.xmlsoap.org/wsdl/" xmlns:soap="http://schemas.xmlsoap.org/wsdl/soap/"
  xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:tns="urn:svc" targetNamespace="urn:svc">
  <wsdl:types><xsd:schema targetNamespace="urn:svc" elementFormDefault="qualified">
    ${refs.join('\n    ')}
  </xsd:schema></wsdl:types>
  <wsdl:message name="PingIn"><wsdl:part name="parameters" element="tns:Ping"/></wsdl:message>
  <wsdl:message name="PingOut"><wsdl:part name="parameters" element="tns:PingResponse"/></wsdl:message>
  <wsdl:portType name="PingPT"><wsdl:operation name="Ping"><wsdl:input message="tns:PingIn"/><wsdl:output message="tns:PingOut"/></wsdl:operation></wsdl:portType>
  <wsdl:binding name="PingB" type="tns:PingPT"><soap:binding style="document" transport="http://schemas.xmlsoap.org/soap/http"/>
    <wsdl:operation name="Ping"><soap:operation soapAction="urn:svc/Ping"/><wsdl:input><soap:body use="literal"/></wsdl:input><wsdl:output><soap:body use="literal"/></wsdl:output></wsdl:operation></wsdl:binding>
  <wsdl:service name="PingService"><wsdl:port name="PingPort" binding="tns:PingB"><soap:address location="http://ping.example.test/"/></wsdl:port></wsdl:service>
</wsdl:definitions>`,
  )
  return { root: path.join(folder, 'svc.wsdl'), folder, outside }
}

const codesOf = (issues: Issue[] | undefined): Array<[string, string]> =>
  (issues ?? []).map((i) => [i.code, i.params.ref ?? i.params.path ?? ''])

describe('security matrix: every unsafe reference is refused, listed, and never read or fetched', () => {
  for (const kind of ['file', 'folder'] as const) {
    it(`picked as a ${kind}`, async () => {
      const fx = securityFixture()
      const p = await picked(kind === 'file' ? fx.root : fx.folder, kind)
      const detail = (await inspect(p.handle, p.roots[0].id)).data!
      const got = codesOf(detail.warnings)
      expect(got).toEqual(
        expect.arrayContaining([
          ['WSDL_REF_ESCAPES', '../outside.xsd'],
          ['WSDL_REF_SYMLINK', 'linked.xsd'],
          ['WSDL_REF_SYMLINK', 'sub/linkdir/x.xsd'],
          ['WSDL_REF_ABSOLUTE', fx.outside],
          ['WSDL_REF_ABSOLUTE', `file://${fx.outside}`],
          ['WSDL_REF_REMOTE', remoteUrl],
          ['WSDL_REF_MISSING', 'nowhere.xsd'],
          ['WSDL_REF_TOO_LARGE', 'big.xsd'],
          ['WSDL_REF_REDEFINE', 'types.xsd'],
        ]),
      )
      if (kind === 'folder') {
        // The scan names the links it did not follow.
        expect(codesOf(p.warnings)).toEqual(
          expect.arrayContaining([
            ['WSDL_SYMLINK_SKIPPED', 'linked.xsd'],
            ['WSDL_SYMLINK_SKIPPED', 'sub/linkdir'],
          ]),
        )
      }
      expect(detail.referencedFiles).toBe(1) // types.xsd only

      const res = await importPick(p.handle, p.roots[0].id)
      expect(res.endpointCount).toBe(1)
      expect(codesOf(res.wsdlIssues)).toEqual(expect.arrayContaining(got))
      expect(res.warnings?.length).toBe(res.wsdlIssues?.length)
      const [ping] = rowsOf()
      expect(bodyOf(ping)).toContain(':token>')
      // Nothing outside the source, and nothing remote, reached the parse.
      expect(JSON.stringify(rowsOf())).not.toContain(CANARY)
      expect(JSON.stringify(rowsOf())).not.toContain('remoteLeak')
      expect(remoteHits).toBe(0)
    })
  }

  it.each([
    [
      'an absolute',
      'https://alice:CRED-CANARY-pw@remote.test/types.xsd?api_key=CRED-CANARY-key&v=1',
    ],
    // No scheme: the URL-in-text rule needs one (third review of issue #339).
    [
      'a scheme-relative',
      '//alice:CRED-CANARY-pw@remote.test/types.xsd?api_key=CRED-CANARY-key&v=1',
    ],
  ])(
    '%s refused reference URL keeps no credential in a warning (pick, inspect, import, editor parse)',
    async (_shape, secretRef) => {
      const dir = freshDir(`cred-ref-${_shape.length}`)
      fs.writeFileSync(
        path.join(dir, 'svc.wsdl'),
        fs
          .readFileSync(path.join(FIX, 'plain/hello.txt'), 'utf8')
          .replace(
            '<xsd:element name="SayHello">',
            `<xsd:import namespace="urn:r" schemaLocation="${secretRef.replace('&', '&amp;')}"/><xsd:element name="SayHello">`,
          ),
      )
      const p = await picked(path.join(dir, 'svc.wsdl'))
      const detail = await inspect(p.handle, p.roots[0].id)
      const imported = await importPick(p.handle, p.roots[0].id)
      const again = await picked(path.join(dir, 'svc.wsdl'))
      const parsed = (await harness.invoke('wsdl:parseFile', {
        projectId,
        handle: again.handle,
        rootId: again.roots[0].id,
      })) as Result<EditorParse>
      expect(parsed.error).toBeUndefined()

      // The warning is still there, naming the host it refused.
      const remote = detail.data!.warnings.find((w) => w.params.ref?.includes('remote.test'))
      expect(remote?.params.ref).toContain('remote.test/types.xsd')
      expect(remote?.text).toContain('remote.test/types.xsd')
      expect(parsed.data!.issues.some((i) => i.code === remote?.code)).toBe(true)
      for (const issue of [...detail.data!.warnings, ...parsed.data!.issues]) {
        expect(issue.text).not.toContain('CRED-CANARY')
      }
      // `rawWsdl` is the picked file's own text, which the editor keeps in
      // memory only (the tab snapshot drops it — review of issue #330).
      const parseOut = { ...parsed, data: { ...parsed.data, rawWsdl: '' } }
      for (const [what, out] of Object.entries({ pick: p, detail, imported, parseOut })) {
        expect(JSON.stringify(out), what).not.toContain('CRED-CANARY')
      }
      expect(remoteHits).toBe(0)
    },
  )

  it('a .zip entry that climbs out with ".." is refused', async () => {
    const r = await pick(
      writeZip([
        { name: 'svc.wsdl', data: fs.readFileSync(path.join(FIX, 'plain/hello.txt')) },
        { name: '../evil.xsd', data: '<xsd:schema xmlns:xsd="http://www.w3.org/2001/XMLSchema"/>' },
      ]),
    )
    expect(r.success).toBe(false)
    // One code per refusal, the entry as a param: the UI words it (review of issue #339).
    expect(r.errorCode).toBe('WSDL_ZIP_ENTRY_ESCAPES')
    expect(r.errorParams).toEqual({ entry: '../evil.xsd' })
    expect(r.error).toMatch(/\.\./)
  })

  it('a .zip that under-reports an entry size is refused', async () => {
    const wsdl = fs.readFileSync(path.join(FIX, 'plain/hello.txt'))
    const r = await pick(writeZip([{ name: 'hello.wsdl', data: wsdl, declaredSize: 10 }]))
    expect(r.success).toBe(false)
    expect(r.errorCode).toBe('WSDL_ZIP_SIZE_MISMATCH')
    expect(r.error).toMatch(/size|inflates/)
  })

  it('a .zip with a symbolic-link entry is refused', async () => {
    const r = await pick(
      writeZip([
        { name: 'hello.wsdl', data: fs.readFileSync(path.join(FIX, 'plain/hello.txt')) },
        { name: 'types.xsd', data: '/etc/passwd', externalAttr: unixMode(0o120777) },
      ]),
    )
    expect(r.errorCode).toBe('WSDL_ZIP_ENTRY_SYMLINK')
    expect(r.errorParams).toEqual({ entry: 'types.xsd' })
    expect(r.error).toMatch(/symbolic link/)
  })

  it('a .zip reference that climbs out of the archive is refused like a folder one', async () => {
    const hello = fs
      .readFileSync(path.join(FIX, 'plain/hello.txt'), 'utf8')
      .replace(
        '<xsd:element name="SayHello">',
        '<xsd:include schemaLocation="../../outside.xsd"/><xsd:element name="SayHello">',
      )
    const p = await picked(writeZip([{ name: 'hello.wsdl', data: hello }]))
    const detail = (await inspect(p.handle, 'r0')).data!
    expect(codesOf(detail.warnings)).toEqual([['WSDL_REF_ESCAPES', '../../outside.xsd']])
  })

  it('a standard schema host is the only remote one followed; offline, the import goes on', async () => {
    const spy = vi
      .spyOn(soap.HttpClient.prototype, 'request')
      .mockImplementation((_url, _data, callback) => {
        callback(new Error('getaddrinfo ENOTFOUND schemas.xmlsoap.org'))
        return Promise.resolve({}) as never
      })
    const dir = freshDir('std')
    const encodingUrl = 'http://schemas.xmlsoap.org/soap/encoding/'
    fs.writeFileSync(
      path.join(dir, 'svc.wsdl'),
      fs
        .readFileSync(path.join(FIX, 'plain/hello.txt'), 'utf8')
        .replace(
          '<xsd:element name="SayHello">',
          `<xsd:import namespace="${encodingUrl}" schemaLocation="${encodingUrl}"/><xsd:import namespace="urn:r" schemaLocation="${remoteUrl}"/><xsd:element name="SayHello">`,
        ),
    )
    const p = await picked(path.join(dir, 'svc.wsdl'))
    const detail = (await inspect(p.handle, 'r0')).data!
    expect(codesOf(detail.warnings)).toEqual(
      expect.arrayContaining([
        ['WSDL_REF_REMOTE', remoteUrl],
        ['WSDL_STANDARD_SCHEMA_UNREACHABLE', encodingUrl],
      ]),
    )
    expect(spy.mock.calls.map((c) => c[0])).toEqual([encodingUrl])
    expect(remoteHits).toBe(0)
    expect((await importPick(p.handle)).endpointCount).toBe(1)
  })
})

describe('limits (SOURCE_LIMITS, shared with the Postman v3 reader)', () => {
  const tiny = (over: Partial<typeof SOURCE_LIMITS>): typeof SOURCE_LIMITS => ({
    ...SOURCE_LIMITS,
    ...over,
  })
  const codeOf = async (p: Promise<unknown>): Promise<string | undefined> => {
    try {
      await p
      return undefined
    } catch (e) {
      expect(e).toBeInstanceOf(WsdlSourceError)
      return (e as InstanceType<typeof WsdlSourceError>).code
    }
  }

  it('entry count, folder depth, files read and total bytes', async () => {
    const calc = copyFixture('calc', freshDir('limits'))
    expect(await codeOf(readPickedWsdl(calc, 'folder', tiny({ maxEntries: 3 })))).toBe(
      'WSDL_TOO_MANY_ENTRIES',
    )
    expect(await codeOf(readPickedWsdl(calc, 'folder', tiny({ maxDirDepth: 1 })))).toBe(
      'WSDL_TOO_DEEP',
    )
    expect(await codeOf(readPickedWsdl(calc, 'folder', tiny({ maxFiles: 2 })))).toBe(
      'WSDL_TOO_MANY_FILES',
    )
    expect(
      await codeOf(
        readPickedWsdl(path.join(calc, 'service.wsdl'), 'file', tiny({ maxTotalBytes: 2000 })),
      ),
    ).toBe('WSDL_TOO_MANY_BYTES')
    expect(
      await codeOf(
        readPickedWsdl(path.join(calc, 'service.wsdl'), 'file', tiny({ maxFileBytes: 100 })),
      ),
    ).toBe('WSDL_FILE_TOO_LARGE')
    // Within the limits, the same folder reads.
    expect((await readPickedWsdl(calc, 'folder')).roots.length).toBe(1)
  })
})

// ─── The Working-directory link ──────────────────────────────────────

describe('the SOAP editor link: relative to the Working directory', () => {
  it('a WSDL inside the Working directory stores a relative link that re-parses later', async () => {
    const wd = freshDir('wd')
    const calc = copyFixture('calc', path.join(wd, 'contracts'))
    setWorkingDirectory(wd)
    const p = await picked(path.join(calc, 'service.wsdl'))
    expect((await inspect(p.handle, 'r0', projectId)).data).toMatchObject({
      link: 'contracts/calc/service.wsdl',
    })
    const res = await importPick(p.handle, 'r0')
    expect(res.wsdlLink).toBe('contracts/calc/service.wsdl')
    expect(res.wsdlLinkNote).toBeUndefined()
    const [add] = rowsOf()
    const meta = soapOf(add)
    expect(meta.wsdlFile).toBe('contracts/calc/service.wsdl')
    expect(meta.wsdlFileNote).toBeUndefined()
    // The one reader every opener uses hands it on.
    const opened = protocolMetadataOf(JSON.parse(add.request_schema)) as {
      soap: { wsdlFile?: string }
    }
    expect(opened.soap.wsdlFile).toBe('contracts/calc/service.wsdl')

    // Reopened later: the stored link, resolved in the current Working directory.
    const again = (await harness.invoke('wsdl:parseLink', {
      projectId,
      link: meta.wsdlFile,
    })) as Result<EditorParse>
    expect(again.error).toBeUndefined()
    expect(again.data?.link).toBe('contracts/calc/service.wsdl')
    expect(again.data?.referencedFiles).toBe(4)
    const op = again.data!.services[0].ports[0].operations[0]
    for (const el of XSD_ELEMENTS) expect(op.exampleRequest).toContain(`:${el}>`)

    // A teammate's checkout: the same layout under another folder.
    const elsewhere = freshDir('teammate')
    copyFixture('calc', path.join(elsewhere, 'contracts'))
    setWorkingDirectory(elsewhere)
    const moved = (await harness.invoke('wsdl:parseLink', {
      projectId,
      link: meta.wsdlFile,
    })) as Result<EditorParse>
    expect(moved.data?.services[0].name).toBe('CalculatorService')
  })

  it('a folder pick inside the Working directory links its root WSDL', async () => {
    const wd = freshDir('wd-folder')
    const dir = copyFixture('two-roots', wd)
    setWorkingDirectory(wd)
    const p = await picked(dir, 'folder')
    const billing = p.roots.find((r) => r.path === 'billing.wsdl')!
    expect((await importPick(p.handle, billing.id)).wsdlLink).toBe('two-roots/billing.wsdl')
  })

  it('no link, with the reason: no Working directory, outside it, a relative one, a .zip', async () => {
    const calc = copyFixture('calc', freshDir('nolink'))
    const importOnce = async (
      source: string,
    ): Promise<{ res: Imported; meta: Record<string, unknown> }> => {
      testDb.prepare('DELETE FROM endpoints').run()
      const p = await picked(source)
      const res = await importPick(p.handle)
      return { res, meta: soapOf(rowsOf()[0]) }
    }

    setWorkingDirectory(undefined)
    let r = await importOnce(path.join(calc, 'service.wsdl'))
    expect(r.res.wsdlLink).toBeNull()
    expect(r.res.wsdlLinkNote).toBe('noWorkingDirectory')
    expect(r.meta.wsdlFile).toBeUndefined()
    expect(r.meta.wsdlFileNote).toBe('noWorkingDirectory')

    setWorkingDirectory(freshDir('other-wd'))
    r = await importOnce(path.join(calc, 'service.wsdl'))
    expect(r.meta.wsdlFileNote).toBe('outsideWorkingDirectory')

    setWorkingDirectory('relative/dir')
    r = await importOnce(path.join(calc, 'service.wsdl'))
    expect(r.meta.wsdlFileNote).toBe('invalidWorkingDirectory')

    setWorkingDirectory(path.dirname(calc))
    r = await importOnce(writeZip(zipEntriesOf(calc)))
    expect(r.meta.wsdlFile).toBeUndefined()
    expect(r.meta.wsdlFileNote).toBe('zipSource')
  })

  it('a link that cannot be resolved later gets a clear, coded error', async () => {
    const wd = freshDir('broken')
    const calc = copyFixture('calc', wd)
    const parseLink = async (link: string): Promise<Result<EditorParse>> =>
      (await harness.invoke('wsdl:parseLink', { projectId, link })) as Result<EditorParse>

    setWorkingDirectory(undefined)
    expect((await parseLink('calc/service.wsdl')).errorCode).toBe('WSDL_LINK_NO_WORKING_DIRECTORY')

    setWorkingDirectory('relative/dir')
    expect((await parseLink('calc/service.wsdl')).errorCode).toBe(
      'WSDL_LINK_INVALID_WORKING_DIRECTORY',
    )

    setWorkingDirectory(wd)
    expect((await parseLink('../calc/service.wsdl')).errorCode).toBe('WSDL_LINK_INVALID')
    expect((await parseLink(path.join(calc, 'service.wsdl'))).errorCode).toBe('WSDL_LINK_INVALID')

    fs.symlinkSync(path.join(FIX, 'calc'), path.join(wd, 'escape'))
    expect((await parseLink('escape/service.wsdl')).errorCode).toBe('WSDL_LINK_OUTSIDE')

    fs.rmSync(path.join(calc, 'service.wsdl'))
    const gone = await parseLink('calc/service.wsdl')
    expect(gone.success).toBe(false)
    expect(gone.errorCode).toBe('WSDL_LINK_MISSING')
    expect(gone.error).toContain('calc/service.wsdl')
  })

  it('the SOAP editor loads a pick through the same resolver and gets its link', async () => {
    const wd = freshDir('editor')
    const calc = copyFixture('calc', wd)
    setWorkingDirectory(wd)
    const p = await picked(path.join(calc, 'service.wsdl'))
    const r = (await harness.invoke('wsdl:parseFile', {
      projectId,
      handle: p.handle,
      rootId: 'r0',
    })) as Result<EditorParse>
    expect(r.error).toBeUndefined()
    expect(r.data?.link).toBe('calc/service.wsdl')
    expect(r.data?.path).toBe('service.wsdl')
    for (const el of XSD_ELEMENTS) {
      expect(r.data!.services[0].ports[0].operations[0].exampleRequest).toContain(`:${el}>`)
    }
    // The editor's parse consumed the handle.
    const again = (await harness.invoke('wsdl:parseFile', {
      projectId,
      handle: p.handle,
      rootId: 'r0',
    })) as Result<EditorParse>
    expect(again.errorCode).toBe('WSDL_PICK_EXPIRED')
  })
})

// ─── The dialog and the handle ───────────────────────────────────────

describe('the pick: dialog, handle', () => {
  it('the file dialog offers WSDL files first and All Files second; the folder dialog picks folders', async () => {
    expect(await pick(null)).toEqual({ success: true, data: null })
    const fileDialog = dialogState.calls[0] as { properties: string[]; filters: unknown }
    expect(fileDialog.properties).toContain('openFile')
    expect(fileDialog.filters).toEqual([
      { name: 'WSDL files', extensions: ['wsdl', 'xml', 'txt', 'zip'] },
      { name: 'All Files', extensions: ['*'] },
    ])
    expect(await pick(null, 'folder')).toEqual({ success: true, data: null })
    expect((dialogState.calls[1] as { properties: string[] }).properties).toEqual(['openDirectory'])
  })

  it('the folder dialog is titled in the UI language (`ui.locale`, as the native prompts are)', async () => {
    await pick(null, 'folder')
    expect((dialogState.calls[0] as { title: string }).title).toBe('Import WSDL folder')
    storeState.values['ui.locale'] = 'tr'
    await pick(null, 'folder')
    expect((dialogState.calls[1] as { title: string }).title).toBe('WSDL klasörünü içe aktar')
  })

  it('a handle is single-use: inspect leaves it, the import takes it', async () => {
    const p = await picked(path.join(copyFixture('plain', freshDir('once')), 'hello.txt'))
    expect((await inspect(p.handle, 'r0')).success).toBe(true)
    expect((await inspect(p.handle, 'r0')).success).toBe(true)
    expect((await importPick(p.handle)).endpointCount).toBe(1)
    const second = await importPick(p.handle)
    expect(second.success).toBe(false)
    expect(second.errorCode).toBe('WSDL_PICK_EXPIRED')
    expect((await inspect(p.handle, 'r0')).errorCode).toBe('WSDL_PICK_EXPIRED')
    expect((await inspect('not-a-handle', 'r0')).errorCode).toBe('WSDL_PICK_EXPIRED')
  })

  it('a handle expires after 30 minutes', async () => {
    const p = await picked(path.join(copyFixture('plain', freshDir('ttl')), 'hello.txt'))
    const now = Date.now()
    vi.spyOn(Date, 'now').mockReturnValue(now + 31 * 60 * 1000)
    expect((await inspect(p.handle, 'r0')).errorCode).toBe('WSDL_PICK_EXPIRED')
    expect((await importPick(p.handle)).errorCode).toBe('WSDL_PICK_EXPIRED')
  })

  it('an unknown root id is refused without spending the handle', async () => {
    const p = await picked(path.join(copyFixture('plain', freshDir('rootid')), 'hello.txt'))
    expect((await importPick(p.handle, 'r9')).errorCode).toBe('WSDL_UNKNOWN_ROOT')
    expect((await importPick(p.handle, 'r0')).endpointCount).toBe(1)
  })
})
