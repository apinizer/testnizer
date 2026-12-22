import * as grpc from '@grpc/grpc-js'
import * as protoLoader from '@grpc/proto-loader'
import { randomUUID, createHash } from 'crypto'
import { performance } from 'perf_hooks'
import { createSecureContext, type SecureContextOptions } from 'tls'
import { app, BrowserWindow } from 'electron'
import { join as joinPath, resolve as resolvePath, sep as pathSep } from 'path'
import { lstat, mkdir, rename, rm, stat, writeFile } from 'fs/promises'
import axios from 'axios'
import { InputDocumentError } from '../../shared/bounded-document'
import { assertProtoImportsSafe } from '../import/proto-refs'
import { describeGrpcStatus } from '../lib/error-classifier'
import { fetchReflection } from './grpc-reflection'

// ─── Types ───────────────────────────────────────────────────

export interface GrpcServiceDescription {
  protoPath: string
  packageName: string
  services: GrpcServiceInfo[]
  /** The download failed and this is the copy saved by an earlier one. */
  fromCache?: boolean
}

export interface GrpcServiceInfo {
  name: string
  fullName: string
  methods: GrpcMethodInfo[]
}

export interface GrpcMethodInfo {
  name: string
  requestType: string
  responseType: string
  requestStream: boolean
  responseStream: boolean
  /**
   * JSON-stringified skeleton for the request message (zero-valued per field).
   * Optional: only present when the proto definition for the request type was resolved.
   */
  requestSkeleton?: string
}

export interface GrpcExecuteOptions {
  serverAddress: string
  protoPath: string
  serviceName: string
  methodName: string
  requestBody: string
  metadata?: Record<string, string>
  timeout?: number
  useTls?: boolean
  /** The project's certificates for the server's host. */
  certificates?: SecureContextOptions
  sslVerification?: boolean
  /**
   * Optional abort signal — when fired, the in-flight unary call is
   * `.cancel()`ed and the engine resolves with a CANCELLED gRPC status.
   */
  signal?: AbortSignal
}

export interface GrpcResponse {
  requestId: string
  protocol: 'grpc'
  body?: string
  bodySize?: number
  timing: { total: number }
  error?: string
  grpcStatus?: number
  grpcStatusMessage?: string
  responseMetadata?: Record<string, string>
  actualRequest?: {
    method: string
    url: string
    headers: Record<string, string>
    body?: string
  }
}

export interface GrpcStreamEvent {
  streamId: string
  type: 'data' | 'end' | 'error' | 'status'
  data?: string
  error?: string
  grpcStatus?: number
  grpcStatusMessage?: string
  timestamp: number
}

// ─── Proto cache ────────────────────────────────────────────

interface LoadedProto {
  packageDefinition: protoLoader.PackageDefinition
  grpcObject: grpc.GrpcObject
  protoPath: string
}

const protoCache = new Map<string, LoadedProto>()

// ─── Stream manager ─────────────────────────────────────────

interface ManagedStream {
  streamId: string
  call:
    | grpc.ClientReadableStream<unknown>
    | grpc.ClientDuplexStream<unknown, unknown>
    | grpc.ClientWritableStream<unknown>
  windowId: number
}

const activeStreams = new Map<string, ManagedStream>()

function sendStreamEvent(windowId: number, event: GrpcStreamEvent): void {
  const win = BrowserWindow.fromId(windowId)
  if (win && !win.isDestroyed()) {
    win.webContents.send('grpc:streamEvent', event)
  }
}

// ─── Helper: load or get cached proto ───────────────────────

/** A .proto is text a person wrote; past this it is not one. Downloads and local files. */
export const MAX_PROTO_BYTES = 5 * 1024 * 1024
const PROTO_TOO_LARGE = 'The proto file is larger than 5 MB'

/**
 * A load failure as the user may see it. `protoPath` and a proto's `import` lines can
 * name any file, and protobufjs quotes what it choked on ("illegal token 'ghp_abc' (…)"
 * is all of a one-line secret; JSON.parse quotes too), so only messages known not to
 * carry file content pass: a read failure, a syntax error reduced to file + line, and a
 * name a file that did parse as a proto refers to.
 */
function safeProtoError(err: unknown, protoPath: string): Error {
  const failure = err as NodeJS.ErrnoException
  const message = String(failure?.message ?? err)
  if (typeof failure?.code === 'string') {
    return new Error(
      `Cannot read proto file "${failure.path ?? protoPath}" (${failure.code}). ` +
        'If it moved or was cleared, load it again.',
    )
  }
  const line = /\bline (\d+)\)\s*$/.exec(message)
  if (line && message.startsWith('illegal ')) {
    const quoteEnd = message.lastIndexOf("' (")
    const named = quoteEnd >= 0 ? message.slice(quoteEnd + 3, line.index).replace(/,\s*$/, '') : ''
    return new Error(`Not a valid .proto file: ${named || protoPath}, line ${line[1]}`)
  }
  if (/^(no such |duplicate name )/.test(message)) return new Error(message)
  return new Error(`Not a valid .proto file: ${protoPath}`)
}

/** The loader reads imports on main's thread: a FIFO or device there would freeze the app. */
const protoCacheDir = (): string => joinPath(app.getPath('userData'), 'grpc-protos')

function assertImportsSafe(protoPath: string): void {
  // Outside the try: the mask below would report a failure here as a bad .proto.
  const confined = resolvePath(protoPath).startsWith(protoCacheDir() + pathSep)
  try {
    assertProtoImportsSafe(protoPath, { confined })
  } catch (err) {
    if (err instanceof InputDocumentError) throw err
    throw safeProtoError(err, protoPath)
  }
}

async function loadOrGetProto(protoPath: string): Promise<LoadedProto> {
  const cached = protoCache.get(protoPath)
  if (cached) return cached

  const file = await stat(protoPath).catch((err: unknown) => {
    throw safeProtoError(err, protoPath)
  })
  if (!file.isFile()) throw new Error(`"${protoPath}" is not a regular file`)
  if (file.size > MAX_PROTO_BYTES) throw new Error(PROTO_TOO_LARGE)
  assertImportsSafe(protoPath)

  let packageDefinition: protoLoader.PackageDefinition
  try {
    // Sync on purpose. The async `load` throws an unknown-type error inside a file-read
    // callback: uncaught in main, and its promise never settles.
    packageDefinition = protoLoader.loadSync(protoPath, {
      keepCase: true,
      longs: String,
      enums: String,
      defaults: true,
      oneofs: true,
    })
  } catch (err) {
    throw safeProtoError(err, protoPath)
  }

  const grpcObject = grpc.loadPackageDefinition(packageDefinition)

  const loaded: LoadedProto = {
    packageDefinition,
    grpcObject,
    protoPath,
  }

  protoCache.set(protoPath, loaded)
  return loaded
}

// ─── Helper: find service client ────────────────────────────

function findServiceClient(
  grpcObject: grpc.GrpcObject,
  serviceName: string,
): grpc.ServiceClientConstructor | null {
  // serviceName can be "package.ServiceName" or just "ServiceName"
  const parts = serviceName.split('.')
  let current: grpc.GrpcObject | grpc.ServiceClientConstructor | grpc.ProtobufTypeDefinition =
    grpcObject

  for (const part of parts) {
    if (current && typeof current === 'object' && part in current) {
      current = (current as grpc.GrpcObject)[part] as
        | grpc.GrpcObject
        | grpc.ServiceClientConstructor
    } else {
      return null
    }
  }

  // Check if it's a service client constructor
  if (typeof current === 'function' && 'service' in current) {
    return current as unknown as grpc.ServiceClientConstructor
  }

  return null
}

// ─── Helper: create credentials ─────────────────────────────

function createCredentials(
  useTls?: boolean,
  certificates?: SecureContextOptions,
): grpc.ChannelCredentials {
  if (!useTls) return grpc.credentials.createInsecure()
  if (!certificates || Object.keys(certificates).length === 0) return grpc.credentials.createSsl()
  // `createSsl` takes no PFX and no key passphrase.
  return grpc.credentials.createFromSecureContext(createSecureContext(certificates))
}

// ─── Helper: create metadata ────────────────────────────────

function createMetadata(meta?: Record<string, string>): grpc.Metadata {
  const metadata = new grpc.Metadata()
  if (meta) {
    for (const [key, value] of Object.entries(meta)) {
      metadata.add(key, value)
    }
  }
  return metadata
}

// ─── Helper: extract response metadata ──────────────────────

function extractMetadata(meta: grpc.Metadata): Record<string, string> {
  const result: Record<string, string> = {}
  const map = meta.getMap()
  for (const [key, value] of Object.entries(map)) {
    result[key] = typeof value === 'string' ? value : Buffer.from(value).toString('base64')
  }
  return result
}

// ─── Helper: build JSON skeleton from a proto message definition ───

interface ProtoFieldDescriptor {
  name?: string
  type?: string
  typeName?: string
  label?: string
}

interface ProtoMessageType {
  name?: string
  field?: ProtoFieldDescriptor[]
}

interface ProtoEnumType {
  value?: Array<{ name?: string; number?: number }>
}

/**
 * Lookup function for resolving cross-message references (TYPE_MESSAGE / TYPE_ENUM).
 * Receives a `typeName` (e.g. "Sub" or "google.protobuf.Any") plus the current
 * package context to attempt scoped + fully-qualified resolution.
 */
export type ProtoTypeLookup = (
  typeName: string,
) => protoLoader.MessageTypeDefinition | protoLoader.EnumTypeDefinition | undefined

/**
 * Default zero-value for a proto3 scalar type.
 * See https://protobuf.dev/programming-guides/proto3/#default
 */
function zeroValueForScalar(type: string): unknown {
  switch (type) {
    case 'TYPE_STRING':
      return ''
    case 'TYPE_BYTES':
      return ''
    case 'TYPE_BOOL':
      return false
    case 'TYPE_DOUBLE':
    case 'TYPE_FLOAT':
      return 0
    case 'TYPE_INT32':
    case 'TYPE_UINT32':
    case 'TYPE_SINT32':
    case 'TYPE_FIXED32':
    case 'TYPE_SFIXED32':
      return 0
    case 'TYPE_INT64':
    case 'TYPE_UINT64':
    case 'TYPE_SINT64':
    case 'TYPE_FIXED64':
    case 'TYPE_SFIXED64':
      // longs option = String → emit "0" string for symmetry with engine
      return '0'
    default:
      return null
  }
}

/**
 * Builds a JSON skeleton (object literal) from a proto MessageTypeDefinition
 * by walking its field list and emitting each field's zero value.
 *
 * - Scalars use their proto3 default (string→"", int→0, bool→false, long→"0")
 * - Repeated fields → `[]` regardless of element type
 * - Nested messages → recursively built skeleton (or `{}` if unresolved)
 * - Enums → first declared value name (or `""` if unresolved)
 *
 * `lookup` is consulted with the field's `typeName` to resolve nested
 * messages / enums. If lookup returns undefined the function falls back to
 * a graceful default (empty object / empty string).
 *
 * `seen` guards against cyclic message references.
 */
export function buildJsonSkeletonFromProtoMessage(
  message: protoLoader.MessageTypeDefinition,
  lookup?: ProtoTypeLookup,
  seen: Set<string> = new Set(),
): Record<string, unknown> {
  const skeleton: Record<string, unknown> = {}
  const messageType = message.type as ProtoMessageType | undefined
  const fields = messageType?.field ?? []
  const messageName = messageType?.name ?? ''

  // Cycle guard: if we re-enter the same message, return {} so callers can
  // continue walking siblings without recursing forever.
  if (messageName && seen.has(messageName)) {
    return skeleton
  }
  const nextSeen = messageName ? new Set(seen).add(messageName) : seen

  for (const field of fields) {
    const fieldName = field.name
    if (!fieldName) continue

    // Repeated → empty array placeholder regardless of element type.
    if (field.label === 'LABEL_REPEATED') {
      skeleton[fieldName] = []
      continue
    }

    const t = field.type ?? ''

    if (t === 'TYPE_MESSAGE') {
      const refName = field.typeName ?? ''
      const resolved = lookup?.(refName)
      if (
        resolved &&
        (resolved as protoLoader.MessageTypeDefinition).format ===
          'Protocol Buffer 3 DescriptorProto'
      ) {
        skeleton[fieldName] = buildJsonSkeletonFromProtoMessage(
          resolved as protoLoader.MessageTypeDefinition,
          lookup,
          nextSeen,
        )
      } else {
        // Unresolved / well-known type (Any, Empty, ...) → graceful empty object
        skeleton[fieldName] = {}
      }
      continue
    }

    if (t === 'TYPE_ENUM') {
      const refName = field.typeName ?? ''
      const resolved = lookup?.(refName)
      if (
        resolved &&
        (resolved as protoLoader.EnumTypeDefinition).format ===
          'Protocol Buffer 3 EnumDescriptorProto'
      ) {
        const enumType = (resolved as protoLoader.EnumTypeDefinition).type as
          | ProtoEnumType
          | undefined
        const firstValue = enumType?.value?.[0]?.name
        skeleton[fieldName] = firstValue ?? ''
      } else {
        skeleton[fieldName] = ''
      }
      continue
    }

    skeleton[fieldName] = zeroValueForScalar(t)
  }

  return skeleton
}

/**
 * Builds a `ProtoTypeLookup` over a loaded `PackageDefinition`. Resolves the
 * passed name against:
 *   1. Fully-qualified key (e.g. "google.protobuf.Any")
 *   2. `<currentPackage>.<name>` (e.g. "Sub" inside package "test" → "test.Sub")
 *   3. Suffix-match against any package-qualified key (best-effort).
 */
export function makeProtoTypeLookup(
  packageDefinition: protoLoader.PackageDefinition,
  currentPackage: string,
): ProtoTypeLookup {
  return (typeName: string) => {
    if (!typeName) return undefined

    // 1) Fully qualified
    const direct = packageDefinition[typeName]
    if (direct) return direct as protoLoader.MessageTypeDefinition | protoLoader.EnumTypeDefinition

    // 2) Scoped to current package
    if (currentPackage) {
      const scoped = packageDefinition[`${currentPackage}.${typeName}`]
      if (scoped)
        return scoped as protoLoader.MessageTypeDefinition | protoLoader.EnumTypeDefinition
    }

    // 3) Best-effort suffix match (e.g. nested type lookups)
    const suffix = `.${typeName}`
    for (const key of Object.keys(packageDefinition)) {
      if (key === typeName || key.endsWith(suffix)) {
        return packageDefinition[key] as
          | protoLoader.MessageTypeDefinition
          | protoLoader.EnumTypeDefinition
      }
    }
    return undefined
  }
}

// ─── Helper: extract services from package definition ───────

function extractServices(packageDefinition: protoLoader.PackageDefinition): {
  packageName: string
  services: GrpcServiceInfo[]
} {
  const services: GrpcServiceInfo[] = []
  let packageName = ''

  // First pass: determine package name from any service entry so the lookup
  // can scope unqualified typeNames correctly.
  for (const fullName of Object.keys(packageDefinition)) {
    const def = packageDefinition[fullName] as protoLoader.AnyDefinition
    if ('format' in def) continue
    // Heuristic: a service entry has at least one MethodDefinition-shaped value.
    const sd = def as Record<string, unknown>
    const looksLikeService = Object.values(sd).some(
      (v) =>
        v &&
        typeof v === 'object' &&
        'requestType' in (v as object) &&
        'responseType' in (v as object),
    )
    if (looksLikeService && fullName.includes('.')) {
      packageName = fullName.slice(0, fullName.lastIndexOf('.'))
      break
    }
  }

  const lookup = makeProtoTypeLookup(packageDefinition, packageName)

  for (const [fullName, def] of Object.entries(packageDefinition)) {
    // A service definition has methods with requestType/responseType
    const typedDef = def as protoLoader.MessageTypeDefinition | protoLoader.ServiceDefinition
    if ('format' in typedDef) {
      // This is a message type, skip
      continue
    }

    // Check if it looks like a service (has method definitions)
    const serviceDef = typedDef as Record<string, unknown>
    const methods: GrpcMethodInfo[] = []
    let isService = false

    for (const [methodName, methodDef] of Object.entries(serviceDef)) {
      const method = methodDef as
        | {
            requestType?: protoLoader.MessageTypeDefinition
            responseType?: protoLoader.MessageTypeDefinition
            requestStream?: boolean
            responseStream?: boolean
          }
        | undefined

      if (method?.requestType && method?.responseType) {
        isService = true
        const reqTypeName =
          (method.requestType.type as { name?: string } | undefined)?.name ?? 'unknown'
        const resTypeName =
          (method.responseType.type as { name?: string } | undefined)?.name ?? 'unknown'

        let requestSkeleton: string | undefined
        try {
          const skeletonObj = buildJsonSkeletonFromProtoMessage(method.requestType, lookup)
          requestSkeleton = JSON.stringify(skeletonObj, null, 2)
        } catch {
          requestSkeleton = undefined
        }

        methods.push({
          name: methodName,
          requestType: reqTypeName,
          responseType: resTypeName,
          requestStream: method.requestStream ?? false,
          responseStream: method.responseStream ?? false,
          requestSkeleton,
        })
      }
    }

    if (isService && methods.length > 0) {
      const nameParts = fullName.split('.')
      const serviceName = nameParts[nameParts.length - 1]
      if (nameParts.length > 1) {
        packageName = nameParts.slice(0, -1).join('.')
      }

      services.push({
        name: serviceName,
        fullName,
        methods,
      })
    }
  }

  return { packageName, services }
}

// ─── Public API ─────────────────────────────────────────────

export async function loadProto(protoPath: string): Promise<GrpcServiceDescription> {
  const loaded = await loadOrGetProto(protoPath)
  const { packageName, services } = extractServices(loaded.packageDefinition)

  return {
    protoPath,
    packageName,
    services,
  }
}

/**
 * Download a .proto file from a URL into a private, stable cache directory and load
 * it. The URL is hashed so identical URLs reuse the same on-disk file (and therefore
 * the same protoCache entry), and userData is not cleared by the OS the way the temp
 * directory is. A reopened saved request gets its proto back from `protoUrl`, on Load or Send.
 */
/** Fails with a message that holds only when no saved copy exists: see the one caller. */
async function downloadProto(url: string): Promise<string> {
  let body: string
  try {
    const response = await axios.get<string>(url, {
      timeout: 15000,
      responseType: 'text',
      maxContentLength: MAX_PROTO_BYTES,
      transformResponse: [(data) => data], // disable JSON parsing
      validateStatus: (status) => status >= 200 && status < 400,
    })
    body = response.data
  } catch (err) {
    if (/maxContentLength/.test((err as Error).message)) throw new Error(PROTO_TOO_LARGE)
    throw new Error(
      `Could not download the proto file from ${new URL(url).host} (${(err as Error).message}), ` +
        'and this computer has no saved copy of it.',
    )
  }

  if (typeof body !== 'string' || body.length === 0) {
    throw new Error('Downloaded proto file is empty')
  }
  if (!/(^|\n)\s*(syntax|service|message|package|import)\s/.test(body)) {
    throw new Error('URL did not return a valid .proto file (no syntax/service/message keywords)')
  }
  return body
}

export async function loadProtoFromUrl(url: string): Promise<GrpcServiceDescription> {
  const trimmed = url.trim()
  if (!/^https?:\/\//i.test(trimmed)) {
    throw new Error('URL must start with http:// or https://')
  }

  const cacheDir = protoCacheDir()
  await mkdir(cacheDir, { recursive: true, mode: 0o700 })
  const dir = await lstat(cacheDir)
  if (dir.isSymbolicLink() || !dir.isDirectory()) {
    throw new Error(`Refusing to use "${cacheDir}": not a real directory`)
  }

  const hash = createHash('sha256').update(trimmed).digest('hex').slice(0, 32)
  const filePath = joinPath(cacheDir, `${hash}.proto`)

  let body: string
  try {
    body = await downloadProto(trimmed)
  } catch (err) {
    const saved = await lstat(filePath).catch(() => null)
    if (saved?.isFile()) return { ...(await loadProto(filePath)), fromCache: true }
    throw err
  }

  // A fresh name that must not exist, then rename: a symlink at either name is
  // neither followed nor written through.
  const partial = `${filePath}.${randomUUID()}.partial`
  try {
    await writeFile(partial, body, { encoding: 'utf-8', flag: 'wx', mode: 0o600 })
    await rename(partial, filePath)
  } catch (err) {
    await rm(partial, { force: true })
    throw err
  }

  // Invalidate any cached entry for this path so the new content is parsed.
  protoCache.delete(filePath)

  return loadProto(filePath)
}

export async function executeUnary(options: GrpcExecuteOptions): Promise<GrpcResponse> {
  const requestId = randomUUID()
  const startTime = performance.now()

  try {
    const loaded = await loadOrGetProto(options.protoPath)
    const ServiceClient = findServiceClient(loaded.grpcObject, options.serviceName)

    if (!ServiceClient) {
      return {
        requestId,
        protocol: 'grpc',
        timing: { total: Math.round(performance.now() - startTime) },
        error: `Service not found: ${options.serviceName}`,
      }
    }

    const credentials = createCredentials(options.useTls, options.certificates)
    const client = new ServiceClient(options.serverAddress, credentials)

    const metadata = createMetadata(options.metadata)

    let requestMessage: Record<string, unknown>
    try {
      requestMessage = JSON.parse(options.requestBody) as Record<string, unknown>
    } catch {
      return {
        requestId,
        protocol: 'grpc',
        timing: { total: Math.round(performance.now() - startTime) },
        error: 'Invalid JSON in request body',
      }
    }

    const deadline = options.timeout
      ? new Date(Date.now() + options.timeout)
      : new Date(Date.now() + 30000)

    return await new Promise<GrpcResponse>((resolve) => {
      const methodFn = (client as Record<string, unknown>)[options.methodName] as
        | ((
            request: Record<string, unknown>,
            metadata: grpc.Metadata,
            options: { deadline: Date },
            callback: (err: grpc.ServiceError | null, response: unknown) => void,
          ) => grpc.ClientUnaryCall)
        | undefined

      if (!methodFn || typeof methodFn !== 'function') {
        resolve({
          requestId,
          protocol: 'grpc',
          timing: { total: Math.round(performance.now() - startTime) },
          error: `Method not found: ${options.methodName}`,
        })
        return
      }

      // Captured before the promise resolves (the 'metadata' / 'status' events
      // can fire before *or* after the unary callback depending on grpc-js
      // internals); we merge whatever we have at resolve time.
      let initialHeaders: Record<string, string> = {}
      let trailers: Record<string, string> = {}

      const call = methodFn.call(
        client,
        requestMessage,
        metadata,
        { deadline },
        (err: grpc.ServiceError | null, response: unknown) => {
          const endTime = performance.now()
          const responseMetadata = { ...initialHeaders, ...trailers }

          if (err) {
            resolve({
              requestId,
              protocol: 'grpc',
              timing: { total: Math.round(endTime - startTime) },
              error: describeGrpcStatus(err.code, err.details ?? err.message).message,
              grpcStatus: err.code,
              grpcStatusMessage: err.details,
              responseMetadata:
                Object.keys(responseMetadata).length > 0 ? responseMetadata : undefined,
              actualRequest: {
                method: options.methodName,
                url: `${options.serverAddress}/${options.serviceName}/${options.methodName}`,
                headers: options.metadata ?? {},
                body: options.requestBody,
              },
            })
            return
          }

          const responseBody = JSON.stringify(response, null, 2)
          const bodySize = Buffer.byteLength(responseBody, 'utf-8')

          resolve({
            requestId,
            protocol: 'grpc',
            body: responseBody,
            bodySize,
            timing: { total: Math.round(endTime - startTime) },
            grpcStatus: grpc.status.OK,
            grpcStatusMessage: 'OK',
            responseMetadata:
              Object.keys(responseMetadata).length > 0 ? responseMetadata : undefined,
            actualRequest: {
              method: options.methodName,
              url: `${options.serverAddress}/${options.serviceName}/${options.methodName}`,
              headers: options.metadata ?? {},
              body: options.requestBody,
            },
          })
        },
      )

      // Initial metadata (server's first response headers, e.g. content-type,
      // grpc-encoding) and trailing status metadata.
      call.on('metadata', (meta: grpc.Metadata) => {
        initialHeaders = extractMetadata(meta)
      })
      call.on('status', (s: grpc.StatusObject) => {
        if (s.metadata) trailers = extractMetadata(s.metadata)
      })

      // Wire user cancellation: `call.cancel()` aborts the request and the
      // callback above receives a CANCELLED error, which resolves the
      // promise — no extra `resolve` here so the rejection path stays in
      // one place.
      if (options.signal) {
        if (options.signal.aborted) {
          call.cancel()
        } else {
          options.signal.addEventListener('abort', () => call.cancel(), { once: true })
        }
      }
    })
  } catch (err) {
    return {
      requestId,
      protocol: 'grpc',
      timing: { total: Math.round(performance.now() - startTime) },
      error: (err as Error).message,
    }
  }
}

export async function executeServerStream(
  options: GrpcExecuteOptions,
  windowId: number,
): Promise<string> {
  const streamId = randomUUID()

  try {
    const loaded = await loadOrGetProto(options.protoPath)
    const ServiceClient = findServiceClient(loaded.grpcObject, options.serviceName)

    if (!ServiceClient) {
      throw new Error(`Service not found: ${options.serviceName}`)
    }

    const credentials = createCredentials(options.useTls, options.certificates)
    const client = new ServiceClient(options.serverAddress, credentials)
    const metadata = createMetadata(options.metadata)

    let requestMessage: Record<string, unknown>
    try {
      requestMessage = JSON.parse(options.requestBody) as Record<string, unknown>
    } catch {
      throw new Error('Invalid JSON in request body')
    }

    const deadline = options.timeout
      ? new Date(Date.now() + options.timeout)
      : new Date(Date.now() + 30000)

    const methodFn = (client as Record<string, unknown>)[options.methodName] as
      | ((
          request: Record<string, unknown>,
          metadata: grpc.Metadata,
          options: { deadline: Date },
        ) => grpc.ClientReadableStream<unknown>)
      | undefined

    if (!methodFn || typeof methodFn !== 'function') {
      throw new Error(`Method not found: ${options.methodName}`)
    }

    const call = methodFn.call(client, requestMessage, metadata, { deadline })

    activeStreams.set(streamId, { streamId, call, windowId })

    call.on('data', (chunk: unknown) => {
      sendStreamEvent(windowId, {
        streamId,
        type: 'data',
        data: JSON.stringify(chunk, null, 2),
        timestamp: Date.now(),
      })
    })

    call.on('end', () => {
      activeStreams.delete(streamId)
      sendStreamEvent(windowId, {
        streamId,
        type: 'end',
        timestamp: Date.now(),
      })
    })

    call.on('error', (err: grpc.ServiceError) => {
      activeStreams.delete(streamId)
      sendStreamEvent(windowId, {
        streamId,
        type: 'error',
        error: describeGrpcStatus(err.code, err.details ?? err.message).message,
        grpcStatus: err.code,
        grpcStatusMessage: err.details,
        timestamp: Date.now(),
      })
    })

    call.on('status', (status: grpc.StatusObject) => {
      sendStreamEvent(windowId, {
        streamId,
        type: 'status',
        grpcStatus: status.code,
        grpcStatusMessage: status.details,
        timestamp: Date.now(),
      })
    })

    return streamId
  } catch (err) {
    sendStreamEvent(windowId, {
      streamId,
      type: 'error',
      error: (err as Error).message,
      timestamp: Date.now(),
    })
    return streamId
  }
}

export function cancelStream(streamId: string): boolean {
  const managed = activeStreams.get(streamId)
  if (!managed) {
    return false
  }

  managed.call.cancel()
  activeStreams.delete(streamId)
  return true
}

export function cancelAllStreams(): void {
  for (const [id] of activeStreams) {
    cancelStream(id)
  }
}

export function clearProtoCache(): void {
  protoCache.clear()
}

// ─── Server Reflection ──────────────────────────────────────

/**
 * Loads a fully populated `GrpcServiceDescription` (services + methods +
 * request/response types) from a server that exposes the standard gRPC
 * reflection service.
 *
 * Tries `grpc.reflection.v1.ServerReflection` first and falls back to the
 * older `v1alpha` package for legacy servers.
 *
 * The returned descriptor is also cached under `reflection://<address>` so
 * subsequent `executeUnary` / streaming calls can reuse the parsed
 * `PackageDefinition` without re-fetching descriptors over the wire.
 */
export async function loadFromReflection(
  address: string,
  useTls?: boolean,
  certificates?: SecureContextOptions,
): Promise<GrpcServiceDescription> {
  const credentials = createCredentials(useTls, certificates)
  const reflectionServiceNames = [
    'grpc.reflection.v1.ServerReflection',
    'grpc.reflection.v1alpha.ServerReflection',
  ]

  let lastError: Error | null = null
  for (const svc of reflectionServiceNames) {
    try {
      const reflection = await fetchReflection(address, credentials, svc)
      const packageDefinition = protoLoader.loadFileDescriptorSetFromBuffer(
        reflection.fileDescriptorSetBuffer,
        {
          keepCase: true,
          longs: String,
          enums: String,
          defaults: true,
          oneofs: true,
        },
      )
      const grpcObject = grpc.loadPackageDefinition(packageDefinition)
      const protoPath = `reflection://${address}`
      protoCache.set(protoPath, { packageDefinition, grpcObject, protoPath })

      const { packageName, services } = extractServices(packageDefinition)
      // If the descriptor parse produced no services but the server listed
      // some, fall back to bare service names with empty methods so the UI
      // still surfaces something useful.
      if (services.length === 0 && reflection.serviceNames.length > 0) {
        return {
          protoPath,
          packageName: reflection.serviceNames[0].split('.').slice(0, -1).join('.'),
          services: reflection.serviceNames.map((name) => ({
            name: name.split('.').pop() || name,
            fullName: name,
            methods: [],
          })),
        }
      }
      return { protoPath, packageName, services }
    } catch (err) {
      lastError = err as Error
    }
  }

  throw new Error(
    `Server does not support gRPC reflection (tried v1 and v1alpha): ${lastError?.message ?? 'unknown error'}`,
  )
}

// ─── Client Streaming ───────────────────────────────────────

export interface GrpcClientStreamOptions {
  serverAddress: string
  protoPath: string
  serviceName: string
  methodName: string
  messages: string[] // Array of JSON message strings
  metadata?: Record<string, string>
  timeout?: number
  useTls?: boolean
  /** The project's certificates for the server's host. */
  certificates?: SecureContextOptions
}

export async function executeClientStream(options: GrpcClientStreamOptions): Promise<GrpcResponse> {
  const requestId = randomUUID()
  const startTime = performance.now()

  try {
    const loaded = await loadOrGetProto(options.protoPath)
    const ServiceClient = findServiceClient(loaded.grpcObject, options.serviceName)

    if (!ServiceClient) {
      return {
        requestId,
        protocol: 'grpc',
        timing: { total: Math.round(performance.now() - startTime) },
        error: `Service not found: ${options.serviceName}`,
      }
    }

    const credentials = createCredentials(options.useTls, options.certificates)
    const client = new ServiceClient(options.serverAddress, credentials)
    const metadata = createMetadata(options.metadata)

    const deadline = options.timeout
      ? new Date(Date.now() + options.timeout)
      : new Date(Date.now() + 30000)

    return await new Promise<GrpcResponse>((resolve) => {
      const methodFn = (client as Record<string, unknown>)[options.methodName] as
        | ((
            metadata: grpc.Metadata,
            options: { deadline: Date },
            callback: (err: grpc.ServiceError | null, response: unknown) => void,
          ) => grpc.ClientWritableStream<unknown>)
        | undefined

      if (!methodFn || typeof methodFn !== 'function') {
        resolve({
          requestId,
          protocol: 'grpc',
          timing: { total: Math.round(performance.now() - startTime) },
          error: `Method not found: ${options.methodName}`,
        })
        return
      }

      const call = methodFn.call(
        client,
        metadata,
        { deadline },
        (err: grpc.ServiceError | null, response: unknown) => {
          const endTime = performance.now()

          if (err) {
            resolve({
              requestId,
              protocol: 'grpc',
              timing: { total: Math.round(endTime - startTime) },
              error: describeGrpcStatus(err.code, err.details ?? err.message).message,
              grpcStatus: err.code,
              grpcStatusMessage: err.details,
              actualRequest: {
                method: options.methodName,
                url: `${options.serverAddress}/${options.serviceName}/${options.methodName}`,
                headers: options.metadata ?? {},
                body: JSON.stringify(options.messages),
              },
            })
            return
          }

          const responseBody = JSON.stringify(response, null, 2)
          const bodySize = Buffer.byteLength(responseBody, 'utf-8')

          resolve({
            requestId,
            protocol: 'grpc',
            body: responseBody,
            bodySize,
            timing: { total: Math.round(endTime - startTime) },
            grpcStatus: grpc.status.OK,
            grpcStatusMessage: 'OK',
            actualRequest: {
              method: options.methodName,
              url: `${options.serverAddress}/${options.serviceName}/${options.methodName}`,
              headers: options.metadata ?? {},
              body: JSON.stringify(options.messages),
            },
          })
        },
      )

      // Write all messages then end the stream
      for (const msgStr of options.messages) {
        try {
          const msg = JSON.parse(msgStr) as Record<string, unknown>
          call.write(msg)
        } catch {
          // Skip invalid JSON messages
        }
      }
      call.end()
    })
  } catch (err) {
    return {
      requestId,
      protocol: 'grpc',
      timing: { total: Math.round(performance.now() - startTime) },
      error: (err as Error).message,
    }
  }
}

// ─── Bidi Streaming ─────────────────────────────────────────

export interface GrpcBidiStreamOptions {
  serverAddress: string
  protoPath: string
  serviceName: string
  methodName: string
  metadata?: Record<string, string>
  timeout?: number
  useTls?: boolean
  /** The project's certificates for the server's host. */
  certificates?: SecureContextOptions
  /**
   * Whether the server returns a stream (`true` — true bidi) or a single
   * response (`false` — client_streaming). When false, grpc-js's stub is
   * `(metadata, options, callback) → ClientWritableStream`; the unary
   * response is delivered to the callback, never as a 'data' event. We
   * synthesize a 'data' + 'end' pair from the callback so downstream
   * listeners see the same shape regardless of method type.
   *
   * Defaults to true to preserve the original bidi behaviour.
   */
  responseStream?: boolean
}

type BidiStreamStub = (
  metadata: grpc.Metadata,
  opts: { deadline: Date },
) => grpc.ClientDuplexStream<unknown, unknown>

type ClientStreamStub = (
  metadata: grpc.Metadata,
  opts: { deadline: Date },
  callback: (err: grpc.ServiceError | null, response: unknown) => void,
) => grpc.ClientWritableStream<unknown>

/**
 * Wires lifecycle events ('end', 'error', 'status') common to both bidi-duplex
 * and client-stream calls. 'data' is wired separately because the duplex
 * variant emits it natively while the client_streaming variant synthesizes it
 * from the unary callback.
 */
function attachStreamLifecycleEvents(
  call: grpc.ClientDuplexStream<unknown, unknown> | grpc.ClientWritableStream<unknown>,
  streamId: string,
  windowId: number,
): void {
  call.on('end', () => {
    activeStreams.delete(streamId)
    sendStreamEvent(windowId, { streamId, type: 'end', timestamp: Date.now() })
  })

  call.on('error', (err: grpc.ServiceError) => {
    activeStreams.delete(streamId)
    sendStreamEvent(windowId, {
      streamId,
      type: 'error',
      error: describeGrpcStatus(err.code, err.details ?? err.message).message,
      grpcStatus: err.code,
      grpcStatusMessage: err.details,
      timestamp: Date.now(),
    })
  })

  call.on('status', (status: grpc.StatusObject) => {
    sendStreamEvent(windowId, {
      streamId,
      type: 'status',
      grpcStatus: status.code,
      grpcStatusMessage: status.details,
      timestamp: Date.now(),
    })
  })
}

export async function startBidiStream(
  options: GrpcBidiStreamOptions,
  windowId: number,
): Promise<string> {
  const streamId = randomUUID()

  try {
    const loaded = await loadOrGetProto(options.protoPath)
    const ServiceClient = findServiceClient(loaded.grpcObject, options.serviceName)

    if (!ServiceClient) {
      throw new Error(`Service not found: ${options.serviceName}`)
    }

    const credentials = createCredentials(options.useTls, options.certificates)
    const client = new ServiceClient(options.serverAddress, credentials)
    const metadata = createMetadata(options.metadata)

    const deadline = options.timeout
      ? new Date(Date.now() + options.timeout)
      : new Date(Date.now() + 300000) // 5 min default for bidi

    const rawMethodFn = (client as Record<string, unknown>)[options.methodName]
    if (!rawMethodFn || typeof rawMethodFn !== 'function') {
      throw new Error(`Method not found: ${options.methodName}`)
    }

    // Default true keeps the historical bidi behaviour for callers that
    // don't supply the flag (renderer pre-fix, tests, etc.).
    const isResponseStream = options.responseStream !== false

    if (isResponseStream) {
      const methodFn = rawMethodFn as BidiStreamStub
      const call = methodFn.call(client, metadata, { deadline })
      activeStreams.set(streamId, { streamId, call, windowId })

      call.on('data', (chunk: unknown) => {
        sendStreamEvent(windowId, {
          streamId,
          type: 'data',
          data: JSON.stringify(chunk, null, 2),
          timestamp: Date.now(),
        })
      })

      attachStreamLifecycleEvents(call, streamId, windowId)
    } else {
      // client_streaming: writable stream + unary callback. We surface the
      // unary response as a synthetic 'data' event so the renderer's
      // streamEvents pipeline sees the same shape as bidi.
      const methodFn = rawMethodFn as ClientStreamStub
      const call = methodFn.call(client, metadata, { deadline }, (err, response) => {
        if (err) {
          activeStreams.delete(streamId)
          sendStreamEvent(windowId, {
            streamId,
            type: 'error',
            error: describeGrpcStatus(err.code, err.details ?? err.message).message,
            grpcStatus: err.code,
            grpcStatusMessage: err.details,
            timestamp: Date.now(),
          })
          return
        }
        sendStreamEvent(windowId, {
          streamId,
          type: 'data',
          data: JSON.stringify(response, null, 2),
          timestamp: Date.now(),
        })
        sendStreamEvent(windowId, { streamId, type: 'end', timestamp: Date.now() })
        activeStreams.delete(streamId)
      })
      activeStreams.set(streamId, { streamId, call, windowId })

      // Status / transport-level error events still fire on the writable
      // stream itself; wire those (no native 'data'/'end' — those come from
      // the callback above).
      attachStreamLifecycleEvents(call, streamId, windowId)
    }

    return streamId
  } catch (err) {
    sendStreamEvent(windowId, {
      streamId,
      type: 'error',
      error: (err as Error).message,
      timestamp: Date.now(),
    })
    return streamId
  }
}

export function sendStreamMessage(streamId: string, message: string): boolean {
  const managed = activeStreams.get(streamId)
  if (!managed) {
    return false
  }

  const duplexCall = managed.call as grpc.ClientDuplexStream<unknown, unknown>
  if (typeof duplexCall.write !== 'function') {
    return false
  }

  try {
    const parsed = JSON.parse(message) as Record<string, unknown>
    duplexCall.write(parsed)
    return true
  } catch {
    return false
  }
}

export function endStream(streamId: string): boolean {
  const managed = activeStreams.get(streamId)
  if (!managed) {
    return false
  }

  const duplexCall = managed.call as grpc.ClientDuplexStream<unknown, unknown>
  if (typeof duplexCall.end === 'function') {
    duplexCall.end()
  }
  return true
}
