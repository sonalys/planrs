#!/usr/bin/env node
/**
 * Writes the WebSocket wire codecs (FR-WS, DR-0052) from the protocol
 * definition `src/controller/websocket.protocol`:
 *
 *   src/controller/ws_messages.rs  message types; reads browser messages,
 *                                  writes server messages (the other
 *                                  direction under `cfg(test)`)
 *   web/src/lib/api/wire.ts        message types; reads server messages,
 *                                  writes browser messages
 *   web/src/test/wireCodec.ts      the other direction, for tests
 *
 * The primitives they call are hand-written: `src/controller/ws_codec.rs`
 * and `web/src/lib/api/wireRuntime.ts`.
 *
 *   node scripts/wire-codegen.mjs          write the files
 *   node scripts/wire-codegen.mjs --check  fail when a file is out of date
 *
 * No dependencies of its own: the output is formatted with `rustfmt` and
 * the web app's Biome (`bun install` in `web/` first).
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const SCHEMA = 'src/controller/websocket.protocol'
const RUST_OUT = 'src/controller/ws_messages.rs'
const TS_OUT = 'web/src/lib/api/wire.ts'
const TS_TEST_OUT = 'web/src/test/wireCodec.ts'

// ---------------------------------------------------------------------------
// Parsing

class SchemaError extends Error {
  constructor(message, token) {
    super(token ? `${SCHEMA}:${token.line}: ${message}` : `${SCHEMA}: ${message}`)
  }
}

/** Words (`a::b` paths included), numbers, strings, and single punctuation. */
function tokenize(source) {
  const tokens = []
  let comments = []
  let commentEnd = -1
  let line = 1
  let at = 0
  while (at < source.length) {
    const char = source[at]
    if (char === '\n') {
      line += 1
      at += 1
      continue
    }
    if (/\s/.test(char)) {
      at += 1
      continue
    }
    if (char === '#') {
      const end = source.indexOf('\n', at)
      const text = source.slice(at + 1, end === -1 ? source.length : end).replace(/^ /, '')
      if (commentEnd !== line - 1) comments = []
      comments.push(text)
      commentEnd = line
      at = end === -1 ? source.length : end
      continue
    }
    const start = at
    let kind
    if (/[A-Za-z_]/.test(char)) {
      kind = 'word'
      while (
        at < source.length &&
        (/[A-Za-z0-9_]/.test(source[at]) || source.startsWith('::', at))
      ) {
        at += source.startsWith('::', at) ? 2 : 1
      }
    } else if (/[0-9]/.test(char)) {
      kind = 'number'
      while (at < source.length && /[0-9]/.test(source[at])) at += 1
    } else if (char === '"') {
      kind = 'string'
      at = source.indexOf('"', at + 1) + 1
      if (at === 0) throw new SchemaError('unterminated string', { line })
    } else if ('{}()<>,:='.includes(char)) {
      kind = 'punct'
      at += 1
    } else {
      throw new SchemaError(`unexpected ${JSON.stringify(char)}`, { line })
    }
    const doc = commentEnd === line - 1 ? comments : []
    comments = []
    commentEnd = -1
    tokens.push({ kind, text: source.slice(start, at), start, end: at, line, doc })
  }
  return tokens
}

const PRIMITIVES = new Set(['u8', 'bool', 'u32', 'i64', 'str', 'bytes', 'json'])
const WRAPPERS = new Set(['opt', 'nullable', 'list'])
/** Types that may name the Rust type they map to: `id<T>`, `str<T>`, `json<T>`. */
const MAPPED = new Set(['id', 'str', 'json'])

function parse(source) {
  const tokens = tokenize(source)
  let index = 0
  const peek = () => tokens[index]
  const next = () => {
    const token = tokens[index]
    if (!token) throw new SchemaError('unexpected end of file')
    index += 1
    return token
  }
  const expect = (text) => {
    const token = next()
    if (token.text !== text) throw new SchemaError(`expected ${text}, found ${token.text}`, token)
    return token
  }
  const word = () => {
    const token = next()
    if (token.kind !== 'word') throw new SchemaError(`expected a name, found ${token.text}`, token)
    return token
  }
  const number = () => {
    const token = next()
    if (token.kind !== 'number') throw new SchemaError(`expected a number, found ${token.text}`, token)
    return Number(token.text)
  }

  function type() {
    const name = word()
    if (WRAPPERS.has(name.text)) {
      expect('<')
      const inner = type()
      expect('>')
      return { kind: name.text, inner }
    }
    if (MAPPED.has(name.text) && peek()?.text === '<') {
      const open = next()
      let depth = 1
      let close
      while (depth > 0) {
        close = next()
        if (close.text === '<') depth += 1
        if (close.text === '>') depth -= 1
      }
      return { kind: name.text, rust: source.slice(open.end, close.start).trim() }
    }
    if (name.text === 'id') throw new SchemaError('id needs its Rust type: id<T>', name)
    if (PRIMITIVES.has(name.text)) return { kind: name.text }
    return { kind: 'named', name: name.text, token: name }
  }

  function fields() {
    const list = []
    if (peek()?.text !== '(') return list
    expect('(')
    while (peek()?.text !== ')') {
      const name = word()
      expect(':')
      list.push({ name: name.text, doc: name.doc, type: type() })
      if (peek()?.text === ',') next()
      else if (peek()?.text !== ')') throw new SchemaError('expected , or )', peek())
    }
    expect(')')
    return list
  }

  /** `{ tag name (fields)? ... }` */
  function variants(withFields) {
    const list = []
    expect('{')
    while (peek()?.text !== '}') {
      const tagToken = peek()
      const tag = number()
      if (tag < 1 && withFields === 'message') {
        throw new SchemaError('message tags start at 1; 0 is reserved', tagToken)
      }
      if (tag > 255) throw new SchemaError('a tag is one byte', tagToken)
      const name = word()
      const variant = { tag, name: name.text, doc: tagToken.doc, fields: [] }
      if (withFields) variant.fields = fields()
      if (list.some((other) => other.tag === tag || other.name === variant.name)) {
        throw new SchemaError(`${variant.name}: tag or name used twice`, name)
      }
      list.push(variant)
    }
    expect('}')
    return list
  }

  const schema = { version: null, imports: { rust: [], ts: [] }, constants: [], types: new Map(), blocks: {} }
  while (index < tokens.length) {
    const token = next()
    switch (token.text) {
      case 'version':
        schema.version = number()
        break
      case 'const': {
        const name = word()
        expect(':')
        const rust = word().text
        if (!['u8', 'u16', 'u32'].includes(rust)) throw new SchemaError('a constant is u8, u16, or u32', name)
        expect('=')
        schema.constants.push({ name: name.text, doc: token.doc, rust, value: number() })
        break
      }
      case 'import': {
        const language = word().text
        const text = next()
        if (text.kind !== 'string' || !(language in schema.imports)) {
          throw new SchemaError('expected import rust|ts "…"', token)
        }
        schema.imports[language].push(text.text.slice(1, -1))
        break
      }
      case 'enum': {
        const name = word()
        schema.types.set(name.text, { kind: 'enum', name: name.text, doc: token.doc, variants: variants(false) })
        break
      }
      case 'union': {
        const name = word()
        expect('tag')
        const tag = word().text
        schema.types.set(name.text, { kind: 'union', name: name.text, tag, doc: token.doc, variants: variants(true) })
        break
      }
      case 'struct': {
        const name = word()
        const struct = { kind: 'struct', name: name.text, doc: token.doc, rust: null, ts: null }
        while (peek()?.text === 'rust' || peek()?.text === 'ts') {
          struct[next().text] = word().text
        }
        struct.fields = fields()
        schema.types.set(name.text, struct)
        break
      }
      case 'client':
      case 'server': {
        const name = word()
        schema.blocks[token.text] = { name: name.text, doc: token.doc, messages: variants('message') }
        break
      }
      default:
        throw new SchemaError(`unexpected ${token.text}`, token)
    }
  }
  if (!Number.isInteger(schema.version)) throw new SchemaError('missing version')
  if (!schema.blocks.client || !schema.blocks.server) throw new SchemaError('missing client or server block')
  validate(schema)
  return schema
}

function eachType(fields, visit) {
  const walk = (type) => {
    visit(type)
    if (type.inner) walk(type.inner)
  }
  for (const field of fields) walk(field.type)
}

/**
 * Names a field may not take: Rust keywords, and the names the generated
 * code gives its own parameters and locals (`r`, `w`, `v`, `valueN`,
 * `itemN`). `type` is also the discriminator of every message object.
 */
const RESERVED = new Set([
  'as', 'async', 'await', 'break', 'const', 'continue', 'crate', 'dyn', 'else',
  'enum', 'extern', 'false', 'fn', 'for', 'if', 'impl', 'in', 'let', 'loop',
  'match', 'mod', 'move', 'mut', 'pub', 'ref', 'return', 'self', 'Self',
  'static', 'struct', 'super', 'trait', 'true', 'type', 'unsafe', 'use',
  'where', 'while', 'abstract', 'become', 'box', 'do', 'final', 'gen',
  'macro', 'override', 'priv', 'try', 'typeof', 'unsized', 'virtual',
  'yield', 'r', 'w', 'v',
])
const CONSTANT_LIMITS = { u8: 0xff, u16: 0xffff, u32: 0xffffffff }

function checkName(name, pattern, what) {
  if (!pattern.test(name)) throw new SchemaError(`${what} ${name} must match ${pattern}`)
  if (RESERVED.has(name) || /^(value|item)\d+$/.test(name)) {
    throw new SchemaError(`${what} ${name} is reserved by the generated code`)
  }
}

const FIELD_NAME = /^[a-z][a-z0-9_]*$/
const TYPE_NAME = /^[A-Z][A-Za-z0-9]*$/
const CONSTANT_NAME = /^[A-Z][A-Z0-9_]*$/

function validateNames(schema) {
  const checkFields = (fields, also = new Set()) => {
    const seen = new Set()
    for (const field of fields) {
      checkName(field.name, FIELD_NAME, 'field')
      if (seen.has(field.name)) throw new SchemaError(`field ${field.name} appears twice`)
      if (also.has(field.name)) throw new SchemaError(`field ${field.name} is also the tag of its union`)
      seen.add(field.name)
    }
  }
  for (const constant of schema.constants) {
    checkName(constant.name, CONSTANT_NAME, 'constant')
    if (!Number.isInteger(constant.value) || constant.value > CONSTANT_LIMITS[constant.rust]) {
      throw new SchemaError(`constant ${constant.name} does not fit ${constant.rust}`)
    }
  }
  for (const definition of schema.types.values()) {
    checkName(definition.name, TYPE_NAME, 'type')
    if (definition.kind === 'struct') checkFields(definition.fields)
    if (definition.kind === 'union') checkName(definition.tag, FIELD_NAME, 'union tag')
    for (const variant of definition.variants ?? []) {
      checkName(variant.name, FIELD_NAME, 'variant')
      checkFields(variant.fields, new Set([definition.tag]))
    }
  }
  for (const block of Object.values(schema.blocks)) {
    checkName(block.name, TYPE_NAME, 'message type')
    for (const message of block.messages) {
      checkName(message.name, FIELD_NAME, 'message')
      checkFields(message.fields)
    }
  }
}

function validate(schema) {
  validateNames(schema)
  const all = [
    ...[...schema.types.values()].flatMap((type) => [
      ...(type.fields ?? []),
      ...(type.variants ?? []).flatMap((variant) => variant.fields),
    ]),
    ...Object.values(schema.blocks).flatMap((block) => block.messages.flatMap((message) => message.fields)),
  ]
  eachType(all, (type) => {
    if (type.kind === 'named' && !schema.types.has(type.name)) {
      throw new SchemaError(`unknown type ${type.name}`, type.token)
    }
    if (WRAPPERS.has(type.kind) && type.inner.kind === 'bytes' && type.kind !== 'opt') {
      throw new SchemaError(`${type.kind}<bytes> is not supported`)
    }
    if (type.kind === 'opt' && type.inner.kind === 'bytes') {
      throw new SchemaError('opt<bytes> is not supported')
    }
  })
}

/** The named types reachable from `fields`, including through other types. */
function reachable(schema, fields) {
  const found = new Set()
  const visitFields = (list) =>
    eachType(list, (type) => {
      if (type.kind !== 'named' || found.has(type.name)) return
      found.add(type.name)
      const named = schema.types.get(type.name)
      visitFields(named.fields ?? [])
      for (const variant of named.variants ?? []) visitFields(variant.fields)
    })
  visitFields(fields)
  return found
}

// ---------------------------------------------------------------------------
// Naming

const pascal = (name) => name.replace(/(^|_)([a-z0-9])/g, (_, __, char) => char.toUpperCase())
const snake = (name) => name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()

// ---------------------------------------------------------------------------
// Rust

const HEADER = 'Generated by `scripts/wire-codegen.mjs` from `src/controller/websocket.protocol`. Do not edit; change the protocol and run `make wire`.'

function rustDoc(doc, indent = '') {
  return doc.map((line) => `${indent}///${line ? ` ${line}` : ''}\n`).join('')
}

function rustGenerator(schema) {
  const named = (type) => schema.types.get(type.name)
  const rustName = (type) => {
    const definition = named(type)
    return definition.kind === 'struct' && definition.rust ? definition.rust : definition.name
  }

  function owned(type) {
    switch (type.kind) {
      case 'u8':
      case 'bool':
      case 'u32':
      case 'i64':
        return type.kind
      case 'str':
        return type.rust ?? 'String'
      case 'bytes':
        return 'Bytes'
      case 'json':
        return type.rust ?? 'serde_json::Value'
      case 'id':
        return type.rust
      case 'opt':
      case 'nullable':
        return `Option<${owned(type.inner)}>`
      case 'list':
        return `Vec<${owned(type.inner)}>`
      case 'named':
        return rustName(type)
    }
  }

  const copied = (type) =>
    ['u8', 'bool', 'u32', 'i64'].includes(type.kind) ||
    (type.kind === 'named' && named(type).kind === 'enum')

  /** The borrowed parameter a writer takes for a field. */
  function param(type) {
    if (copied(type)) return owned(type)
    switch (type.kind) {
      case 'str':
        return type.rust ? `&${type.rust}` : '&str'
      case 'bytes':
        return '&[u8]'
      case 'opt':
      case 'nullable':
        return `Option<${param(type.inner)}>`
      case 'list':
        return `&[${owned(type.inner)}]`
      default:
        return `&${owned(type)}`
    }
  }

  /** `binding` (a reference to the owned field) as the writer's parameter. */
  function argument(type, binding) {
    if (copied(type)) return `*${binding}`
    if (type.kind === 'opt' || type.kind === 'nullable') {
      if (copied(type.inner)) return `*${binding}`
      const inner = type.inner
      const deref =
        (inner.kind === 'str' && !inner.rust) || inner.kind === 'bytes' || inner.kind === 'list'
      return `${binding}.${deref ? 'as_deref' : 'as_ref'}()`
    }
    return binding
  }

  /** The owned field at `place` (not a reference) as the writer's parameter. */
  function fieldArgument(type, place) {
    if (copied(type)) return place
    if (type.kind === 'opt' || type.kind === 'nullable') {
      if (copied(type.inner)) return place
      const inner = type.inner
      const deref =
        (inner.kind === 'str' && !inner.rust) || inner.kind === 'bytes' || inner.kind === 'list'
      return `${place}.${deref ? 'as_deref' : 'as_ref'}()`
    }
    return `&${place}`
  }

  const fallible = (type) => {
    switch (type.kind) {
      case 'str':
      case 'bytes':
      case 'json':
      case 'list':
        return true
      case 'opt':
      case 'nullable':
        return fallible(type.inner)
      case 'named':
        return typeFallible(named(type))
      default:
        return false
    }
  }
  const fieldsFallible = (fields) => fields.some((field) => fallible(field.type))
  function typeFallible(definition) {
    if (definition.kind === 'enum') return false
    if (definition.kind === 'struct') return fieldsFallible(definition.fields)
    return definition.variants.some((variant) => fieldsFallible(variant.fields))
  }
  const q = (type) => (fallible(type) ? '?' : '')

  let depth = 0
  /** Statements writing `value`, which has the parameter type of `type`. */
  function write(type, value) {
    switch (type.kind) {
      case 'u8':
      case 'bool':
      case 'u32':
      case 'i64':
        return `w.${type.kind}(${value});`
      case 'str':
        return type.rust ? `w.str(AsRef::<str>::as_ref(${value}))?;` : `w.str(${value})?;`
      case 'bytes':
        return `w.bytes(${value})?;`
      case 'json':
        return `w.json(${value})?;`
      case 'id':
        return `w.uuid(AsRef::<Uuid>::as_ref(${value}));`
      case 'opt':
      case 'nullable': {
        depth += 1
        const inner = `value${depth}`
        const body = write(type.inner, inner)
        depth -= 1
        return `match ${value} { Some(${inner}) => { w.u8(1); ${body} } None => w.u8(0), }`
      }
      case 'list': {
        depth += 1
        const item = `item${depth}`
        const body = write(type.inner, argument(type.inner, item))
        depth -= 1
        return `w.count(${value}.len())?; for ${item} in ${value} { ${body} }`
      }
      case 'named':
        return `write_${snake(type.name)}(w, ${value})${q(type)};`
    }
  }

  /** An expression reading `type`. */
  function read(type) {
    switch (type.kind) {
      case 'u8':
      case 'bool':
      case 'u32':
      case 'i64':
        return `r.${type.kind}()?`
      case 'str':
        return type.rust ? 'r.str()?.parse().map_err(|error| ToString::to_string(&error))?' : 'r.string()?'
      case 'bytes':
        return 'r.bytes()?'
      case 'json':
        return 'r.json()?'
      case 'id':
        return `${type.rust}::from(r.uuid()?)`
      case 'opt':
      case 'nullable':
        return `if r.present()? { Some(${read(type.inner)}) } else { None }`
      case 'list':
        return `{ let count = r.count()?; let mut items = Vec::new(); for _ in 0..count { items.push(${read(type.inner)}); } items }`
      case 'named':
        return `read_${snake(type.name)}(r)?`
    }
  }

  function serdeAttributes(type) {
    if (type.kind === 'bytes') return '#[serde(with = "super::ws_codec::base64_bytes")]'
    if (type.kind === 'opt') return '#[serde(default, skip_serializing_if = "Option::is_none")]'
    if (type.kind === 'nullable') return '#[serde(default)]'
    return ''
  }

  const structFields = (fields, visibility) =>
    fields
      .map((field) => `${rustDoc(field.doc ?? [])}${serdeAttributes(field.type)} ${visibility}${field.name}: ${owned(field.type)},`)
      .join('\n')

  const hashable = (fields) => {
    let ok = true
    eachType(fields, (type) => {
      if (type.kind === 'json') ok = false
      if (type.kind === 'named') {
        const definition = named(type)
        if (definition.kind === 'struct' && definition.rust) ok = false
        if (definition.kind !== 'enum' && !hashable([...(definition.fields ?? []), ...(definition.variants ?? []).flatMap((variant) => variant.fields)])) ok = false
      }
    })
    return ok
  }

  const constructor = (path, fields) =>
    fields.length === 0
      ? path
      : `${path} { ${fields.map((field) => `${field.name}: ${read(field.type)}`).join(', ')} }`

  const pattern = (path, fields) =>
    fields.length === 0 ? path : `${path} { ${fields.map((field) => field.name).join(', ')} }`

  // Which per-type readers and writers each build needs.
  const client = schema.blocks.client
  const server = schema.blocks.server
  const clientFields = client.messages.flatMap((message) => message.fields)
  const serverFields = server.messages.flatMap((message) => message.fields)
  const readInProduction = reachable(schema, clientFields)
  const writeInProduction = reachable(schema, serverFields)
  const readInTests = reachable(schema, serverFields)
  const writeInTests = reachable(schema, clientFields)
  const gate = (production, tests, name) =>
    production.has(name) ? '' : tests.has(name) ? '#[cfg(test)]\n' : null

  const out = []
  out.push(`//! ${HEADER}\n\n`)
  out.push('use super::ws_codec::{Reader, Writer};\nuse bytes::Bytes;\nuse uuid::Uuid;\n')
  for (const path of schema.imports.rust) out.push(`#[allow(unused_imports)]\nuse ${path};\n`)
  out.push(`\n/// The layout both sides speak (FR-WS-001).\npub(super) const WIRE_VERSION: u32 = ${schema.version};\n\n`)
  for (const constant of schema.constants) {
    out.push(`${rustDoc(constant.doc)}pub(super) const ${constant.name}: ${constant.rust} = ${constant.value};\n\n`)
  }

  for (const definition of schema.types.values()) {
    const name = definition.kind === 'struct' && definition.rust ? null : definition.name
    const fn = snake(definition.name)
    const self = definition.kind === 'struct' && definition.rust ? definition.rust : definition.name
    if (definition.kind === 'enum') {
      out.push(`${rustDoc(definition.doc)}#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, serde::Serialize, serde::Deserialize)]\n#[serde(rename_all = "snake_case")]\npub(super) enum ${name} {\n`)
      for (const variant of definition.variants) out.push(`${rustDoc(variant.doc)}${pascal(variant.name)},\n`)
      out.push('}\n\n')
    } else if (definition.kind === 'union') {
      const fields = definition.variants.flatMap((variant) => variant.fields)
      const derives = `Clone, Debug, PartialEq, Eq${hashable(fields) ? ', Hash' : ''}`
      out.push(`${rustDoc(definition.doc)}#[derive(${derives}, serde::Serialize, serde::Deserialize)]\n#[serde(tag = "${definition.tag}", rename_all = "snake_case")]\npub(super) enum ${name} {\n`)
      for (const variant of definition.variants) {
        out.push(`${rustDoc(variant.doc)}${pascal(variant.name)}${variant.fields.length ? ` {\n${structFields(variant.fields, '')}\n}` : ''},\n`)
      }
      out.push('}\n\n')
    } else if (!definition.rust) {
      const derives = `Clone, Debug, PartialEq, Eq${hashable(definition.fields) ? ', Hash' : ''}`
      out.push(`${rustDoc(definition.doc)}#[derive(${derives}, serde::Serialize, serde::Deserialize)]\npub(super) struct ${name} {\n${structFields(definition.fields, 'pub(super) ')}\n}\n\n`)
    }

    const readGate = gate(readInProduction, readInTests, definition.name)
    if (readGate !== null) {
      let body
      if (definition.kind === 'enum') {
        body = `match r.u8()? { ${definition.variants.map((variant) => `${variant.tag} => Ok(${self}::${pascal(variant.name)}),`).join(' ')} tag => Err(format!("unknown ${definition.name} {tag}")), }`
      } else if (definition.kind === 'union') {
        body = `match r.u8()? { ${definition.variants.map((variant) => `${variant.tag} => Ok(${constructor(`${self}::${pascal(variant.name)}`, variant.fields)}),`).join(' ')} tag => Err(format!("unknown ${definition.name} {tag}")), }`
      } else {
        body = `Ok(${constructor(self, definition.fields)})`
      }
      out.push(`${readGate}fn read_${fn}(r: &mut Reader<'_>) -> Result<${self}, String> { ${body} }\n\n`)
    }
    const writeGate = gate(writeInProduction, writeInTests, definition.name)
    if (writeGate !== null) {
      const isFallible = typeFallible(definition)
      const parameter = definition.kind === 'enum' ? self : `&${self}`
      let body
      if (definition.kind === 'enum') {
        body = `w.u8(match v { ${definition.variants.map((variant) => `${self}::${pascal(variant.name)} => ${variant.tag},`).join(' ')} });`
      } else if (definition.kind === 'union') {
        body = `match v { ${definition.variants
          .map((variant) => `${pattern(`${self}::${pascal(variant.name)}`, variant.fields)} => { w.u8(${variant.tag}); ${variant.fields.map((field) => write(field.type, argument(field.type, field.name))).join(' ')} }`)
          .join(' ')} }`
      } else {
        body = definition.fields.map((field) => write(field.type, fieldArgument(field.type, `v.${field.name}`))).join(' ')
      }
      const result = isFallible ? ' -> Result<(), String>' : ''
      out.push(`${writeGate}fn write_${fn}(w: &mut Writer, v: ${parameter})${result} { ${body}${isFallible ? ' Ok(())' : ''} }\n\n`)
    }
  }

  for (const [side, block] of [['client', client], ['server', server]]) {
    const enumName = block.name
    const readGate = side === 'client' ? '' : '#[cfg(test)]\n'
    const writeGate = side === 'server' ? '' : '#[cfg(test)]\n'
    const prefix = side === 'client' ? 'write_client_' : 'write_'
    out.push(`${rustDoc(block.doc)}#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]\n#[serde(tag = "type", rename_all = "snake_case")]\npub(super) enum ${enumName} {\n`)
    for (const message of block.messages) {
      out.push(`${rustDoc(message.doc)}${pascal(message.name)}${message.fields.length ? ` {\n${structFields(message.fields, '')}\n}` : ''},\n`)
    }
    out.push('}\n\n')
    out.push(`impl ${enumName} {\n`)
    out.push(`/// Reads one message.\n${readGate}pub(super) fn read(r: &mut Reader<'_>) -> Result<Self, String> { match r.u8()? { ${block.messages.map((message) => `${message.tag} => Ok(${constructor(`Self::${pascal(message.name)}`, message.fields)}),`).join(' ')} tag => Err(format!("unknown message tag {tag}")), } }\n\n`)
    out.push(`/// Writes the message.\n${writeGate}pub(super) fn write(&self, w: &mut Writer) -> Result<(), String> { match self { ${block.messages
      .map((message) => {
        const call = `${prefix}${message.name}(w${message.fields.map((field) => `, ${argument(field.type, field.name)}`).join('')})`
        return `${pattern(`Self::${pascal(message.name)}`, message.fields)} => { ${call}${fieldsFallible(message.fields) ? '?' : ''}; }`
      })
      .join(' ')} } Ok(()) }\n`)
    out.push('}\n\n')
    for (const message of block.messages) {
      const isFallible = fieldsFallible(message.fields)
      const params = message.fields.map((field) => `, ${field.name}: ${param(field.type)}`).join('')
      const body = message.fields.map((field) => write(field.type, field.name)).join(' ')
      out.push(`${rustDoc([`Writes \`${message.name}\` from borrowed fields.`])}${writeGate}${message.fields.length > 6 ? '#[allow(clippy::too_many_arguments)]\n' : ''}pub(super) fn ${prefix}${message.name}(w: &mut Writer${params})${isFallible ? ' -> Result<(), String>' : ''} { w.u8(${message.tag}); ${body}${isFallible ? ' Ok(())' : ''} }\n\n`)
    }
  }
  return out.join('')
}

/** Formatted with the web app's Biome settings, like the code around it. */
function formatTs(code, path) {
  return execFileSync(
    join(root, 'web/node_modules/.bin/biome'),
    ['format', `--stdin-file-path=${join(root, path)}`],
    { cwd: join(root, 'web'), input: code, encoding: 'utf8' },
  )
}

function formatRust(code) {
  return execFileSync('rustfmt', ['--edition', '2024', '--emit', 'stdout'], {
    cwd: root,
    input: code,
    encoding: 'utf8',
  })
}

// ---------------------------------------------------------------------------
// TypeScript

function tsDoc(doc, indent = '') {
  if (doc.length === 0) return ''
  if (doc.length === 1) return `${indent}/** ${doc[0]} */\n`
  return `${indent}/**\n${doc.map((line) => `${indent} *${line ? ` ${line}` : ''}`).join('\n')}\n${indent} */\n`
}

function tsGenerator(schema) {
  const named = (type) => schema.types.get(type.name)
  const tsName = (type) => {
    const definition = named(type)
    return definition.kind === 'struct' && definition.ts ? definition.ts : definition.name
  }

  function tsType(type) {
    switch (type.kind) {
      case 'u8':
      case 'u32':
      case 'i64':
        return 'number'
      case 'bool':
        return 'boolean'
      case 'str':
      case 'id':
        return 'string'
      case 'bytes':
        return 'Uint8Array'
      case 'json':
        return 'unknown'
      case 'opt':
        return tsType(type.inner)
      case 'nullable':
        return `${tsType(type.inner)} | null`
      case 'list':
        return `Array<${tsType(type.inner)}>`
      case 'named':
        return tsName(type)
    }
  }

  const fieldLines = (fields, indent) =>
    fields
      .map((field) => `${tsDoc(field.doc ?? [], indent)}${indent}${field.name}${field.type.kind === 'opt' ? '?' : ''}: ${tsType(field.type)}`)
      .join('\n')

  function read(type) {
    switch (type.kind) {
      case 'u8':
      case 'bool':
      case 'u32':
      case 'i64':
      case 'str':
      case 'json':
      case 'id':
        return `r.${type.kind}()`
      case 'bytes':
        return 'r.bytes()'
      case 'opt':
        return `r.present() ? ${read(type.inner)} : undefined`
      case 'nullable':
        return `r.present() ? ${read(type.inner)} : null`
      case 'list':
        return `r.list(() => ${read(type.inner)})`
      case 'named':
        return `read${type.name}(r)`
    }
  }

  let depth = 0
  function write(type, value) {
    switch (type.kind) {
      case 'u8':
      case 'bool':
      case 'u32':
      case 'i64':
      case 'str':
      case 'json':
      case 'id':
      case 'bytes':
        return `w.${type.kind}(${value})`
      case 'opt':
      case 'nullable': {
        depth += 1
        const name = `value${depth}`
        const body = write(type.inner, name)
        depth -= 1
        const absent = type.kind === 'opt' ? 'undefined' : 'null'
        return `{ const ${name} = ${value}; if (${name} === ${absent}) { w.u8(0) } else { w.u8(1); ${body} } }`
      }
      case 'list': {
        depth += 1
        const item = `item${depth}`
        const body = write(type.inner, item)
        depth -= 1
        return `w.u32(${value}.length); for (const ${item} of ${value}) { ${body} }`
      }
      case 'named':
        return `write${type.name}(w, ${value})`
    }
  }

  const objectLiteral = (head, fields) =>
    `{ ${[head, ...fields.map((field) => `${field.name}: ${read(field.type)}`)].filter(Boolean).join(', ')} }`

  /** Room for the bytes and text a message carries at its top level. */
  const capacity = (fields, value) =>
    ['64', ...fields.filter((field) => field.type.kind === 'bytes').map((field) => `${value}.${field.name}.length`), ...fields.filter((field) => field.type.kind === 'str').map((field) => `${value}.${field.name}.length * 3`)].join(' + ')

  const client = schema.blocks.client
  const server = schema.blocks.server
  const clientFields = client.messages.flatMap((message) => message.fields)
  const serverFields = server.messages.flatMap((message) => message.fields)
  // The browser reads server types and writes client types; tests the rest.
  const sides = {
    production: { read: reachable(schema, serverFields), write: reachable(schema, clientFields) },
    tests: { read: reachable(schema, clientFields), write: reachable(schema, serverFields) },
  }

  function typeFunctions(definition, kinds) {
    const out = []
    const name = definition.name
    const self = definition.kind === 'struct' && definition.ts ? definition.ts : name
    if (kinds.read) {
      let body
      if (definition.kind === 'enum') {
        body = `const tag = r.u8(); switch (tag) { ${definition.variants.map((variant) => `case ${variant.tag}: return '${variant.name}'`).join('; ')}; default: throw new Error(\`Unknown ${name} \${tag}\`) }`
      } else if (definition.kind === 'union') {
        body = `const tag = r.u8(); switch (tag) { ${definition.variants.map((variant) => `case ${variant.tag}: return ${objectLiteral(`${definition.tag}: '${variant.name}'`, variant.fields)}`).join('; ')}; default: throw new Error(\`Unknown ${name} \${tag}\`) }`
      } else {
        body = `return ${objectLiteral('', definition.fields)}${definition.ts ? ` as ${definition.ts}` : ''}`
      }
      out.push(`function read${name}(r: FrameReader): ${self} { ${body} }\n`)
    }
    if (kinds.write) {
      let body
      if (definition.kind === 'enum') {
        body = `switch (v) { ${definition.variants.map((variant) => `case '${variant.name}': w.u8(${variant.tag}); break`).join('; ')} }`
      } else if (definition.kind === 'union') {
        body = `switch (v.${definition.tag}) { ${definition.variants.map((variant) => `case '${variant.name}': { ${[`w.u8(${variant.tag})`, ...variant.fields.map((field) => write(field.type, `v.${field.name}`)), 'break'].join('; ')} }`).join(' ')} }`
      } else {
        body = definition.fields.map((field) => write(field.type, `v.${field.name}`)).join('; ')
      }
      out.push(`function write${name}(w: FrameWriter, v: ${self}): void { ${body} }\n`)
    }
    return out.join('\n')
  }

  // ---- production file
  const main = []
  main.push(`/**\n * ${HEADER}\n *\n * The browser's side of the WebSocket wire format (FR-WS, DR-0052): it\n * reads server messages and writes its own. The tests' side is\n * \`src/test/wireCodec.ts\`.\n */\n`)
  main.push(`import { FrameReader, type FrameSink, FrameWriter } from './wireRuntime'\n`)
  for (const line of schema.imports.ts) main.push(`import ${line}\n`)
  main.push('\n')
  main.push(`/** The layout this build speaks; the server's \`WIRE_VERSION\` is the same. */\nexport const WIRE_VERSION = ${schema.version}\n\n`)
  for (const constant of schema.constants) {
    main.push(`${tsDoc(constant.doc)}export const ${constant.name} = ${constant.value}\n\n`)
  }
  for (const definition of schema.types.values()) {
    if (definition.kind === 'enum') {
      main.push(`${tsDoc([...definition.doc, '@public'])}export type ${definition.name} = ${definition.variants.map((variant) => `'${variant.name}'`).join(' | ')}\n\n`)
    } else if (definition.kind === 'union') {
      main.push(`${tsDoc([...definition.doc, '@public'])}export type ${definition.name} =\n${definition.variants.map((variant) => `  | { ${[`${definition.tag}: '${variant.name}'`, ...variant.fields.map((field) => `${field.name}${field.type.kind === 'opt' ? '?' : ''}: ${tsType(field.type)}`)].join('; ')} }`).join('\n')}\n\n`)
    } else if (!definition.ts) {
      main.push(`${tsDoc([...definition.doc, '@public'])}export interface ${definition.name} {\n${fieldLines(definition.fields, '  ')}\n}\n\n`)
    }
  }
  for (const message of server.messages) {
    main.push(`${tsDoc([...message.doc, '@public'])}export interface ${pascal(message.name)}Message {\n  type: '${message.name}'\n${fieldLines(message.fields, '  ')}\n}\n\n`)
  }
  main.push(`${tsDoc([...server.doc, '@public'])}export type ${server.name} =\n${server.messages.map((message) => `  | ${pascal(message.name)}Message`).join('\n')}\n\n`)
  main.push(`${tsDoc([...client.doc, '@public'])}export type ${client.name} =\n${client.messages.map((message) => `  | { ${[`type: '${message.name}'`, ...message.fields.map((field) => `${field.name}${field.type.kind === 'opt' ? '?' : ''}: ${tsType(field.type)}`)].join('; ')} }`).join('\n')}\n\n`)
  for (const definition of schema.types.values()) {
    const kinds = { read: sides.production.read.has(definition.name), write: sides.production.write.has(definition.name) }
    if (kinds.read || kinds.write) main.push(`${typeFunctions(definition, kinds)}\n`)
  }
  main.push(`function read${server.name}(r: FrameReader): ${server.name} {\n  const tag = r.u8()\n  switch (tag) {\n${server.messages.map((message) => `    case ${message.tag}:\n      return ${objectLiteral(`type: '${message.name}'`, message.fields)}`).join('\n')}\n    default:\n      throw new Error(\`The server sent an unknown message \${tag}\`)\n  }\n}\n\n`)
  main.push(`/**\n * Every message of a frame from the server, in order (FR-WS-004). Bytes are\n * views of \`frame\`, not copies. Throws when the frame cannot be read.\n */\nexport function decodeServerFrame(frame: Uint8Array): ${server.name}[] {\n  const r = new FrameReader(frame)\n  const messages: ${server.name}[] = []\n  while (!r.done) messages.push(read${server.name}(r))\n  return messages\n}\n\n`)
  const sized = client.messages.filter((message) => capacity(message.fields, 'message') !== '64')
  main.push(`/** Room for the bytes and text a message carries at its top level. */\nfunction capacityOf(message: ${client.name}): number {\n  switch (message.type) {\n${sized.map((message) => `    case '${message.name}':\n      return ${capacity(message.fields, 'message')}`).join('\n')}\n    default:\n      return 64\n  }\n}\n\n`)
  main.push(`function write${client.name}(w: FrameWriter, message: ${client.name}): void {\n  switch (message.type) {\n${client.messages.map((message) => `    case '${message.name}':\n      w.u8(${message.tag})\n${message.fields.map((field) => `      ${write(field.type, `message.${field.name}`)}\n`).join('')}      break`).join('\n')}\n  }\n}\n\n`)
  main.push(`/** One message in a frame of its own, as bytes of its own (FR-WS-004). */\nexport function encode${client.name}(message: ${client.name}): Uint8Array<ArrayBuffer> {\n  const w = new FrameWriter(capacityOf(message))\n  try {\n    write${client.name}(w, message)\n  } catch (error) {\n    w.discard()\n    throw error\n  }\n  return w.finish()\n}\n\n`)
  main.push(`/**\n * Sends one message in a frame of its own (FR-WS-004). \`socket.send\` gets a\n * view of the writer's buffer and must copy it before returning, as\n * \`WebSocket.send\` does: no bytes are made for the frame.\n */\nexport function send${client.name}(\n  socket: FrameSink,\n  message: ${client.name},\n): void {\n  const w = new FrameWriter(capacityOf(message))\n  try {\n    write${client.name}(w, message)\n  } catch (error) {\n    w.discard()\n    throw error\n  }\n  w.sendTo(socket)\n}\n\n`)
  main.push(`/**\n * Sends \`messages\` in order, in as few frames of at most \`limit\` bytes as\n * hold them (FR-WS-013); a message over \`limit\` goes in a frame of its own.\n * \`socket.send\` gets views of the writer's buffer, as in \`send${client.name}\`.\n */\nexport function send${client.name}s(\n  socket: FrameSink,\n  messages: readonly ${client.name}[],\n  limit: number,\n): void {\n  if (messages.length === 0) return\n  const w = new FrameWriter(Math.min(limit, 64 * messages.length))\n  try {\n    for (const message of messages) {\n      const start = w.length\n      write${client.name}(w, message)\n      if (start > 0 && w.length > limit) w.sendPrefixTo(socket, start)\n    }\n  } catch (error) {\n    // The shared buffer goes back for the next frame.\n    w.discard()\n    throw error\n  }\n  w.sendTo(socket)\n}\n`)

  // ---- tests' file
  const test = []
  test.push(`/**\n * ${HEADER}\n *\n * The tests' side of the WebSocket wire format (FR-WS): it writes server\n * messages and reads the browser's, the direction \`@/lib/api/wire\` does not.\n */\n`)
  test.push(`import { FrameReader, FrameWriter } from '@/lib/api/wireRuntime'\n`)
  const testImports = new Set([client.name, server.name])
  for (const definition of schema.types.values()) {
    if ((sides.tests.read.has(definition.name) || sides.tests.write.has(definition.name)) && !(definition.kind === 'struct' && definition.ts)) testImports.add(definition.name)
  }
  test.push(`import type { ${[...testImports].sort().join(', ')} } from '@/lib/api/wire'\n`)
  for (const line of schema.imports.ts) test.push(`import ${line}\n`)
  test.push('\n')
  for (const definition of schema.types.values()) {
    const kinds = { read: sides.tests.read.has(definition.name), write: sides.tests.write.has(definition.name) }
    if (kinds.read || kinds.write) test.push(`${typeFunctions(definition, kinds)}\n`)
  }
  test.push(`function write${server.name}(w: FrameWriter, message: ${server.name}): void {\n  switch (message.type) {\n${server.messages.map((message) => `    case '${message.name}':\n      w.u8(${message.tag})\n${message.fields.map((field) => `      ${write(field.type, `message.${field.name}`)}\n`).join('')}      break`).join('\n')}\n  }\n}\n\n`)
  test.push(`/** A frame holding \`messages\`, as the server writes it. */\nexport function encodeServerFrame(messages: readonly ${server.name}[]): Uint8Array<ArrayBuffer> {\n  const w = new FrameWriter(256)\n  for (const message of messages) write${server.name}(w, message)\n  return w.finish()\n}\n\n`)
  test.push(`function read${client.name}(r: FrameReader): ${client.name} {\n  const tag = r.u8()\n  switch (tag) {\n${client.messages.map((message) => `    case ${message.tag}:\n      return ${objectLiteral(`type: '${message.name}'`, message.fields)}`).join('\n')}\n    default:\n      throw new Error(\`The browser sent an unknown message \${tag}\`)\n  }\n}\n\n`)
  test.push(`/** Every message of a frame the browser sent, in order. */\nexport function decodeClientFrame(frame: Uint8Array): ${client.name}[] {\n  const r = new FrameReader(frame)\n  const messages: ${client.name}[] = []\n  while (!r.done) messages.push(read${client.name}(r))\n  return messages\n}\n`)
  return { main: main.join(''), test: test.join('') }
}

// ---------------------------------------------------------------------------

let schema
try {
  schema = parse(readFileSync(join(root, SCHEMA), 'utf8'))
} catch (error) {
  if (!(error instanceof SchemaError)) throw error
  console.error(error.message)
  process.exit(1)
}
const ts = tsGenerator(schema)
const outputs = [
  [RUST_OUT, formatRust(rustGenerator(schema))],
  [TS_OUT, formatTs(ts.main, TS_OUT)],
  [TS_TEST_OUT, formatTs(ts.test, TS_TEST_OUT)],
]
const check = process.argv.includes('--check')
const stale = []
for (const [path, content] of outputs) {
  const file = join(root, path)
  let current = null
  try {
    current = readFileSync(file, 'utf8')
  } catch {
    // Not written yet.
  }
  if (current === content) continue
  if (check) stale.push(relative(root, file))
  else writeFileSync(file, content)
}
if (stale.length > 0) {
  console.error(`Out of date with ${SCHEMA}: ${stale.join(', ')}. Run \`make wire\`.`)
  process.exit(1)
}
console.log(check ? 'Wire codecs are up to date.' : `Wrote ${outputs.map(([path]) => path).join(', ')}.`)
