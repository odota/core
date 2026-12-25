/**
 * Minimal zero-dependency protobuf binary wire encoder/decoder that reads
 * protobufjs JSON descriptors (Root.toJSON() format).
 */

export type ProtoFieldDef = {
  id: number;
  type: string;
  rule?: string;
  options?: Record<string, any>;
};

export type ProtoJsonNode = {
  fields?: Record<string, ProtoFieldDef>;
  values?: Record<string, number>;
  nested?: Record<string, ProtoJsonNode>;
};

const SCALAR_TYPES = new Set([
  "double",
  "float",
  "int32",
  "int64",
  "uint32",
  "uint64",
  "sint32",
  "sint64",
  "fixed32",
  "fixed64",
  "sfixed32",
  "sfixed64",
  "bool",
  "string",
  "bytes",
]);

function wireTypeFor(type: string, resolved: ProtoType | ProtoEnum | null): number {
  if (resolved instanceof ProtoEnum) {
    return 0;
  }
  if (resolved instanceof ProtoType) {
    return 2;
  }
  switch (type) {
    case "int32":
    case "int64":
    case "uint32":
    case "uint64":
    case "sint32":
    case "sint64":
    case "bool":
      return 0;
    case "fixed64":
    case "sfixed64":
    case "double":
      return 1;
    case "string":
    case "bytes":
      return 2;
    case "fixed32":
    case "sfixed32":
    case "float":
      return 5;
    default:
      throw new Error(`Unknown protobuf type: ${type}`);
  }
}

function isPackable(type: string, resolved: ProtoType | ProtoEnum | null): boolean {
  if (resolved instanceof ProtoEnum) {
    return true;
  }
  if (resolved instanceof ProtoType) {
    return false;
  }
  return type !== "string" && type !== "bytes";
}

class Writer {
  private chunks: Uint8Array[] = [];
  private totalLen = 0;

  private push(chunk: Uint8Array) {
    this.chunks.push(chunk);
    this.totalLen += chunk.length;
  }

  varint32(val: number) {
    let v = val >>> 0;
    const out: number[] = [];
    while (v > 0x7f) {
      out.push((v & 0x7f) | 0x80);
      v >>>= 7;
    }
    out.push(v);
    this.push(Uint8Array.from(out));
  }

  varint64(val: bigint) {
    let v = BigInt.asUintN(64, val);
    const out: number[] = [];
    while (v > 0x7fn) {
      out.push(Number(v & 0x7fn) | 0x80);
      v >>= 7n;
    }
    out.push(Number(v));
    this.push(Uint8Array.from(out));
  }

  tag(fieldId: number, wireType: number) {
    this.varint32((fieldId << 3) | wireType);
  }

  fixed32(val: number) {
    const b = Buffer.allocUnsafe(4);
    b.writeUInt32LE(val >>> 0, 0);
    this.push(b);
  }

  sfixed32(val: number) {
    const b = Buffer.allocUnsafe(4);
    b.writeInt32LE(val | 0, 0);
    this.push(b);
  }

  float(val: number) {
    const b = Buffer.allocUnsafe(4);
    b.writeFloatLE(val, 0);
    this.push(b);
  }

  fixed64(val: bigint) {
    const b = Buffer.allocUnsafe(8);
    b.writeBigUInt64LE(BigInt.asUintN(64, val), 0);
    this.push(b);
  }

  sfixed64(val: bigint) {
    const b = Buffer.allocUnsafe(8);
    b.writeBigInt64LE(BigInt.asIntN(64, val), 0);
    this.push(b);
  }

  double(val: number) {
    const b = Buffer.allocUnsafe(8);
    b.writeDoubleLE(val, 0);
    this.push(b);
  }

  bytes(buf: Uint8Array) {
    this.varint32(buf.length);
    if (buf.length > 0) {
      this.push(buf);
    }
  }

  finish(): Buffer {
    const out = Buffer.allocUnsafe(this.totalLen);
    let offset = 0;
    for (const chunk of this.chunks) {
      out.set(chunk, offset);
      offset += chunk.length;
    }
    return out;
  }
}

class Reader {
  buf: Buffer;
  pos: number;
  end: number;

  constructor(buf: Uint8Array, start = 0, end = buf.length) {
    this.buf = Buffer.isBuffer(buf)
      ? buf
      : Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
    this.pos = start;
    this.end = end;
  }

  varint64(): bigint {
    let result = 0n;
    let shift = 0n;
    while (this.pos < this.end) {
      const byte = this.buf[this.pos++];
      result |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) {
        return result;
      }
      shift += 7n;
    }
    throw new Error("Truncated varint in protobuf");
  }

  varint32(): number {
    return Number(BigInt.asUintN(32, this.varint64()));
  }

  fixed32(): number {
    const v = this.buf.readUInt32LE(this.pos);
    this.pos += 4;
    return v;
  }

  sfixed32(): number {
    const v = this.buf.readInt32LE(this.pos);
    this.pos += 4;
    return v;
  }

  float(): number {
    const v = this.buf.readFloatLE(this.pos);
    this.pos += 4;
    return v;
  }

  fixed64(): bigint {
    const v = this.buf.readBigUInt64LE(this.pos);
    this.pos += 8;
    return v;
  }

  sfixed64(): bigint {
    const v = this.buf.readBigInt64LE(this.pos);
    this.pos += 8;
    return v;
  }

  double(): number {
    const v = this.buf.readDoubleLE(this.pos);
    this.pos += 8;
    return v;
  }

  bytes(): Buffer {
    const len = this.varint32();
    const slice = this.buf.subarray(this.pos, this.pos + len);
    this.pos += len;
    return Buffer.from(slice);
  }

  string(): string {
    const len = this.varint32();
    const str = this.buf.toString("utf8", this.pos, this.pos + len);
    this.pos += len;
    return str;
  }

  skip(wireType: number) {
    switch (wireType) {
      case 0:
        this.varint64();
        break;
      case 1:
        this.pos += 8;
        break;
      case 2: {
        const len = this.varint32();
        this.pos += len;
        break;
      }
      case 5:
        this.pos += 4;
        break;
      default:
        throw new Error(`Unsupported protobuf wire type: ${wireType}`);
    }
  }
}

function toBigInt(val: any): bigint {
  if (typeof val === "bigint") {
    return val;
  }
  if (typeof val === "number") {
    return BigInt(Math.trunc(val));
  }
  if (typeof val === "string") {
    return BigInt(val);
  }
  if (val && typeof val === "object" && "low" in val && "high" in val) {
    // Support protobufjs Long-shaped objects if ever passed
    const low = BigInt(val.low >>> 0);
    const high = BigInt(val.unsigned ? val.high >>> 0 : val.high | 0);
    return (high << 32n) | low;
  }
  return 0n;
}

export class ProtoEnum {
  name: string;
  values: Record<string, number>;
  valuesById: Record<number, string> = {};

  constructor(name: string, values: Record<string, number>) {
    this.name = name;
    this.values = values;
    for (const [k, v] of Object.entries(values)) {
      if (!(v in this.valuesById)) {
        this.valuesById[v] = k;
      }
    }
  }
}

type ResolvedField = {
  name: string;
  id: number;
  type: string;
  repeated: boolean;
  resolved: ProtoType | ProtoEnum | null;
  wireType: number;
  packable: boolean;
};

export class ProtoType {
  name: string;
  private fullName: string;
  private rawFields: Record<string, ProtoFieldDef>;
  private fieldsById = new Map<number, ResolvedField>();
  private fieldsList: ResolvedField[] = [];
  private resolved = false;
  private root: ProtoRoot;

  constructor(
    name: string,
    fullName: string,
    fields: Record<string, ProtoFieldDef>,
    root: ProtoRoot,
  ) {
    this.name = name;
    this.fullName = fullName;
    this.rawFields = fields;
    this.root = root;
  }

  resolve() {
    if (this.resolved) {
      return;
    }
    this.resolved = true;
    for (const [name, def] of Object.entries(this.rawFields)) {
      const resolved = SCALAR_TYPES.has(def.type)
        ? null
        : this.root.resolveRef(this.fullName, def.type);
      const field: ResolvedField = {
        name,
        id: def.id,
        type: def.type,
        repeated: def.rule === "repeated",
        resolved,
        wireType: wireTypeFor(def.type, resolved),
        packable: isPackable(def.type, resolved),
      };
      this.fieldsById.set(def.id, field);
      this.fieldsList.push(field);
    }
  }

  encode(message: Record<string, any>): Buffer {
    this.resolve();
    const w = new Writer();
    for (const field of this.fieldsList) {
      const val = message[field.name];
      if (val === undefined || val === null) {
        continue;
      }
      if (field.repeated) {
        if (!Array.isArray(val) || val.length === 0) {
          continue;
        }
        for (const item of val) {
          if (item !== undefined && item !== null) {
            this.encodeSingle(w, field, item);
          }
        }
      } else {
        this.encodeSingle(w, field, val);
      }
    }
    return w.finish();
  }

  private encodeSingle(w: Writer, field: ResolvedField, val: any) {
    if (field.resolved instanceof ProtoEnum) {
      const num =
        typeof val === "string" ? (field.resolved.values[val] ?? Number(val)) : val;
      w.tag(field.id, 0);
      w.varint64(BigInt(num | 0));
      return;
    }
    if (field.resolved instanceof ProtoType) {
      const encoded = field.resolved.encode(val);
      w.tag(field.id, 2);
      w.bytes(encoded);
      return;
    }
    w.tag(field.id, field.wireType);
    switch (field.type) {
      case "uint32":
        w.varint32(Number(val));
        break;
      case "int32":
        w.varint64(BigInt(Number(val) | 0));
        break;
      case "sint32": {
        const n = Number(val) | 0;
        w.varint32(((n << 1) ^ (n >> 31)) >>> 0);
        break;
      }
      case "uint64":
      case "int64":
        w.varint64(toBigInt(val));
        break;
      case "sint64": {
        const b = toBigInt(val);
        w.varint64((b << 1n) ^ (b >> 63n));
        break;
      }
      case "bool":
        w.varint32(val ? 1 : 0);
        break;
      case "fixed32":
        w.fixed32(Number(val));
        break;
      case "sfixed32":
        w.sfixed32(Number(val));
        break;
      case "float":
        w.float(Number(val));
        break;
      case "fixed64":
        w.fixed64(toBigInt(val));
        break;
      case "sfixed64":
        w.sfixed64(toBigInt(val));
        break;
      case "double":
        w.double(Number(val));
        break;
      case "string":
        w.bytes(Buffer.from(String(val), "utf8"));
        break;
      case "bytes": {
        const buf =
          typeof val === "string"
            ? Buffer.from(val, "base64")
            : val instanceof Uint8Array
              ? val
              : Buffer.from(val);
        w.bytes(buf);
        break;
      }
    }
  }

  decode(buf: Uint8Array, start = 0, end = buf.length): Record<string, any> {
    this.resolve();
    const r = new Reader(buf, start, end);
    const out: Record<string, any> = {};

    while (r.pos < r.end) {
      const tag = r.varint32();
      const fieldId = tag >>> 3;
      const wireType = tag & 7;
      const field = this.fieldsById.get(fieldId);
      if (!field) {
        r.skip(wireType);
        continue;
      }

      if (field.repeated) {
        let arr = out[field.name];
        if (!arr) {
          arr = [];
          out[field.name] = arr;
        }
        if (wireType === 2 && field.packable) {
          const packedLen = r.varint32();
          const packedEnd = r.pos + packedLen;
          while (r.pos < packedEnd) {
            arr.push(this.decodeSingle(r, field));
          }
        } else {
          arr.push(this.decodeSingle(r, field));
        }
      } else {
        out[field.name] = this.decodeSingle(r, field);
      }
    }

    const type = this;
    Object.defineProperty(out, "toJSON", {
      enumerable: false,
      configurable: true,
      value() {
        return type.toJSONObject(out);
      },
    });
    return out;
  }

  private decodeSingle(r: Reader, field: ResolvedField): any {
    if (field.resolved instanceof ProtoEnum) {
      return Number(BigInt.asIntN(32, r.varint64()));
    }
    if (field.resolved instanceof ProtoType) {
      const len = r.varint32();
      const subEnd = r.pos + len;
      const msg = field.resolved.decode(r.buf, r.pos, subEnd);
      r.pos = subEnd;
      return msg;
    }
    switch (field.type) {
      case "uint32":
        return r.varint32();
      case "int32":
        return Number(BigInt.asIntN(32, r.varint64()));
      case "sint32": {
        const u = r.varint32();
        return (u >>> 1) ^ -(u & 1);
      }
      case "uint64":
        return BigInt.asUintN(64, r.varint64()).toString();
      case "int64":
        return BigInt.asIntN(64, r.varint64()).toString();
      case "sint64": {
        const v = BigInt.asUintN(64, r.varint64());
        return ((v >> 1n) ^ -(v & 1n)).toString();
      }
      case "bool":
        return r.varint64() !== 0n;
      case "fixed32":
        return r.fixed32();
      case "sfixed32":
        return r.sfixed32();
      case "float":
        return r.float();
      case "fixed64":
        return r.fixed64().toString();
      case "sfixed64":
        return r.sfixed64().toString();
      case "double":
        return r.double();
      case "string":
        return r.string();
      case "bytes":
        return r.bytes();
      default:
        throw new Error(`Unsupported protobuf field type: ${field.type}`);
    }
  }

  private toJSONObject(msg: Record<string, any>): Record<string, any> {
    const out: Record<string, any> = {};
    for (const field of this.fieldsList) {
      if (!(field.name in msg)) {
        continue;
      }
      const val = msg[field.name];
      if (val === undefined) {
        continue;
      }
      if (field.repeated && Array.isArray(val)) {
        out[field.name] = val.map((item) => this.valueToJSON(field, item));
      } else {
        out[field.name] = this.valueToJSON(field, val);
      }
    }
    return out;
  }

  private valueToJSON(field: ResolvedField, val: any): any {
    if (field.resolved instanceof ProtoEnum) {
      return field.resolved.valuesById[val] ?? val;
    }
    if (field.resolved instanceof ProtoType) {
      return val && typeof val.toJSON === "function" ? val.toJSON() : val;
    }
    if (field.type === "bytes" && val instanceof Uint8Array) {
      return Buffer.from(val).toString("base64");
    }
    return val;
  }
}

export class ProtoRoot {
  private types = new Map<string, ProtoType>();
  private enums = new Map<string, ProtoEnum>();

  static fromJSON(json: ProtoJsonNode): ProtoRoot {
    const root = new ProtoRoot();
    root.registerNode(json, "");
    root.resolveAll();
    return root;
  }

  private registerNode(node: ProtoJsonNode, prefix: string) {
    if (!node.nested) {
      return;
    }
    for (const [name, child] of Object.entries(node.nested)) {
      const fullName = `${prefix}.${name}`;
      if (child.values) {
        this.enums.set(fullName, new ProtoEnum(name, child.values));
      } else if (child.fields) {
        this.types.set(fullName, new ProtoType(name, fullName, child.fields, this));
      }
      if (child.nested) {
        this.registerNode(child, fullName);
      }
    }
  }

  resolveAll(): this {
    for (const t of this.types.values()) {
      t.resolve();
    }
    return this;
  }

  resolveRef(scope: string, ref: string): ProtoType | ProtoEnum {
    if (ref.startsWith(".")) {
      const found = this.types.get(ref) ?? this.enums.get(ref);
      if (found) {
        return found;
      }
      throw new Error(`Unresolved protobuf reference: ${ref}`);
    }
    let current = scope;
    while (true) {
      const candidate = `${current}.${ref}`;
      const found = this.types.get(candidate) ?? this.enums.get(candidate);
      if (found) {
        return found;
      }
      if (!current) {
        break;
      }
      const lastDot = current.lastIndexOf(".");
      current = lastDot > 0 ? current.slice(0, lastDot) : "";
    }
    throw new Error(`Unresolved protobuf reference: ${ref} (from ${scope})`);
  }

  lookupType(name: string): ProtoType {
    const key = name.startsWith(".") ? name : `.${name}`;
    const found = this.types.get(key);
    if (!found) {
      throw new Error(`Protobuf type not found: ${name}`);
    }
    return found;
  }

  lookupEnum(name: string): ProtoEnum {
    const key = name.startsWith(".") ? name : `.${name}`;
    const found = this.enums.get(key);
    if (!found) {
      throw new Error(`Protobuf enum not found: ${name}`);
    }
    return found;
  }
}
