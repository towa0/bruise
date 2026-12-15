import ts from 'typescript';
import type { Arg, Domain, JsonValue, Refusal, RefusalReason } from './types.js';

const MAX_DEPTH = 6;

type Built = { readonly domain: Domain } | Refusal;

function refuse(refused: RefusalReason, detail: string | null = null): Refusal {
  return { refused, detail };
}

function isRefusal(built: Built): built is Refusal {
  return 'refused' in built;
}

function isInstanceType(type: ts.Type, checker: ts.TypeChecker): boolean {
  const name = type.symbol?.getName() ?? '';
  if (['Map', 'Set', 'WeakMap', 'WeakSet', 'Date', 'RegExp', 'Promise', 'Error'].includes(name)) return true;
  const declarations = type.symbol?.getDeclarations() ?? [];
  if (declarations.some((declaration) => ts.isClassDeclaration(declaration) || ts.isClassExpression(declaration))) return true;
  return checker.getSignaturesOfType(type, ts.SignatureKind.Construct).length > 0;
}

function build(type: ts.Type, checker: ts.TypeChecker, seen: readonly ts.Type[], depth: number): Built {
  const { flags } = type;
  if (flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return refuse('parameter-any');
  if (flags & ts.TypeFlags.TypeParameter) return refuse('parameter-generic', checker.typeToString(type));
  if (flags & ts.TypeFlags.Null) return { domain: { kind: 'null' } };
  if (flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Void)) return { domain: { kind: 'undefined' } };
  if (flags & ts.TypeFlags.BooleanLiteral) return { domain: { kind: 'literals', values: [checker.typeToString(type) === 'true'] } };
  if (flags & ts.TypeFlags.Boolean) return { domain: { kind: 'boolean' } };
  if (flags & ts.TypeFlags.StringLiteral) return { domain: { kind: 'literals', values: [(type as ts.StringLiteralType).value] } };
  if (flags & ts.TypeFlags.NumberLiteral) return { domain: { kind: 'literals', values: [(type as ts.NumberLiteralType).value] } };
  if (flags & ts.TypeFlags.String) return { domain: { kind: 'string' } };
  if (flags & ts.TypeFlags.Number) return { domain: { kind: 'number' } };
  if (flags & (ts.TypeFlags.BigInt | ts.TypeFlags.BigIntLiteral | ts.TypeFlags.ESSymbol | ts.TypeFlags.UniqueESSymbol | ts.TypeFlags.NonPrimitive)) {
    return refuse('parameter-instance', checker.typeToString(type));
  }
  if (flags & ts.TypeFlags.EnumLiteral && flags & ts.TypeFlags.Union) return enumDomain(type as ts.UnionType, checker);
  if (flags & ts.TypeFlags.Union) return unionDomain(type as ts.UnionType, checker, seen, depth);
  if (depth > MAX_DEPTH || seen.includes(type)) return refuse('parameter-recursive', checker.typeToString(type));
  if (flags & ts.TypeFlags.Object) return objectDomain(type, checker, [...seen, type], depth);
  return refuse('parameter-instance', checker.typeToString(type));
}

function enumDomain(type: ts.UnionType, checker: ts.TypeChecker): Built {
  const members = type.types.flatMap((member) => {
    const value = (member as ts.LiteralType).value;
    return typeof value === 'string' || typeof value === 'number' ? [{ name: checker.typeToString(member), value }] : [];
  });
  return { domain: { kind: 'enum', name: type.symbol?.getName() ?? '', members } };
}

function unionDomain(type: ts.UnionType, checker: ts.TypeChecker, seen: readonly ts.Type[], depth: number): Built {
  const members: Domain[] = [];
  const literals: (string | number | boolean)[] = [];
  let sawBoolean = false;
  for (const member of type.types) {
    const built = build(member, checker, seen, depth + 1);
    if (isRefusal(built)) return built;
    const { domain } = built;
    if (domain.kind === 'literals') literals.push(...domain.values);
    else if (domain.kind === 'boolean') sawBoolean = true;
    else members.push(domain);
  }
  if (sawBoolean) members.push({ kind: 'boolean' });
  if (literals.length > 0) members.unshift({ kind: 'literals', values: literals });
  const [only] = members;
  return members.length === 1 && only !== undefined ? { domain: only } : { domain: { kind: 'union', members } };
}

function objectDomain(type: ts.Type, checker: ts.TypeChecker, seen: readonly ts.Type[], depth: number): Built {
  if (checker.getSignaturesOfType(type, ts.SignatureKind.Call).length > 0) return refuse('parameter-function');
  if (checker.isArrayType(type)) {
    const [elementType] = checker.getTypeArguments(type as ts.TypeReference);
    if (elementType === undefined) return refuse('parameter-any');
    const element = build(elementType, checker, seen, depth + 1);
    return isRefusal(element) ? element : { domain: { kind: 'array', element: element.domain } };
  }
  if (checker.isTupleType(type)) return refuse('parameter-instance', 'tuple');
  if (isInstanceType(type, checker)) return refuse('parameter-instance', checker.typeToString(type));
  if (checker.getIndexInfosOfType(type).length > 0) return refuse('parameter-instance', 'index signature');
  const properties: { name: string; optional: boolean; domain: Domain }[] = [];
  for (const property of checker.getPropertiesOfType(type)) {
    const declaration = property.valueDeclaration ?? property.declarations?.[0];
    if (declaration === undefined) return refuse('parameter-instance', property.getName());
    const propertyType = checker.getTypeOfSymbolAtLocation(property, declaration);
    const optional = (property.flags & ts.SymbolFlags.Optional) !== 0;
    const built = build(optional ? checker.getNonNullableType(propertyType) : propertyType, checker, seen, depth + 1);
    if (isRefusal(built)) return built;
    properties.push({ name: property.getName(), optional, domain: built.domain });
  }
  return { domain: { kind: 'object', properties } };
}

/** The values a parameter of this type can be given, or why it cannot be constructed. */
export function domainOf(type: ts.Type, checker: ts.TypeChecker): Built {
  return build(type, checker, [], 0);
}

export { isRefusal };

/** A few values of the domain, in a fixed order; the first is the plainest. */
export function sampleValues(domain: Domain): readonly Arg[] {
  switch (domain.kind) {
    case 'number':
      return [0, 1, -1];
    case 'string':
      return ['', 'a'];
    case 'boolean':
      return [true, false];
    case 'null':
      return [null];
    case 'undefined':
      return [undefined];
    case 'literals':
      return domain.values;
    case 'enum':
      return domain.members.map((member) => member.value);
    case 'array': {
      const [first] = sampleValues(domain.element);
      return [[], ...(first === undefined ? [] : [[first]])];
    }
    case 'object': {
      const base: Record<string, JsonValue> = {};
      for (const property of domain.properties) {
        const [first] = sampleValues(property.domain);
        if (first !== undefined) base[property.name] = first;
        else if (!property.optional) return [];
      }
      return [base];
    }
    case 'union':
      return domain.members.flatMap(sampleValues);
  }
}

export function allowsNegative(domain: Domain): boolean {
  if (domain.kind === 'number') return true;
  if (domain.kind === 'union') return domain.members.some(allowsNegative);
  return false;
}

export function numericDomain(domain: Domain): boolean {
  if (domain.kind === 'number') return true;
  if (domain.kind === 'union') return domain.members.some(numericDomain);
  return false;
}

/** Whether a value belongs to the domain, so that a candidate from elsewhere is never passed where it would not type-check. */
export function fits(domain: Domain, value: Arg): boolean {
  switch (domain.kind) {
    case 'number':
      return typeof value === 'number';
    case 'string':
      return typeof value === 'string';
    case 'boolean':
      return typeof value === 'boolean';
    case 'null':
      return value === null;
    case 'undefined':
      return value === undefined;
    case 'literals':
      return value !== undefined && value !== null && typeof value !== 'object' && domain.values.includes(value);
    case 'enum':
      return domain.members.some((member) => member.value === value);
    case 'array':
      return Array.isArray(value) && (value as readonly Arg[]).every((entry) => fits(domain.element, entry));
    case 'object': {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
      const record = value as { readonly [key: string]: JsonValue };
      return (
        domain.properties.every((property) => (property.name in record ? fits(property.domain, record[property.name]) : property.optional)) &&
        Object.keys(record).every((key) => domain.properties.some((property) => property.name === key))
      );
    }
    case 'union':
      return domain.members.some((member) => fits(member, value));
  }
}
