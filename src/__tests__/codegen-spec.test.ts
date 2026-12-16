/**
 * Pins the RNAdapty codegen spec: every app's codegen generates the native
 * interfaces from it, so a drifted signature breaks native builds downstream.
 */
import fs from 'fs';
import path from 'path';
import { MODULE_NAME } from '@/bridge';

interface TypeAnnotation {
  type: string;
  elementType?: TypeAnnotation;
}

interface MethodSchema {
  name: string;
  typeAnnotation: {
    params: { typeAnnotation: TypeAnnotation }[];
    returnTypeAnnotation: TypeAnnotation;
  };
}

interface ConstantsAnnotation extends TypeAnnotation {
  properties?: {
    name: string;
    optional: boolean;
    typeAnnotation: TypeAnnotation & { typeAnnotation?: TypeAnnotation };
  }[];
}

interface ModuleSchema {
  moduleName: string;
  spec: { methods: MethodSchema[] };
}

interface CodegenSchema {
  modules: Record<string, ModuleSchema>;
}

// The codegen parser ships without typings
const { TypeScriptParser } =
  require('@react-native/codegen/lib/parsers/typescript/parser') as {
    TypeScriptParser: new () => { parseFile(file: string): CodegenSchema };
  };

const SPEC_PATH = path.join(__dirname, '..', 'specs', 'NativeRNAdapty.ts');
const OLDARCH_SHIM_PATH = path.join(
  __dirname,
  '..',
  '..',
  'android/src/oldarch/com/adapty/react/AdaptyReactModuleSpec.kt',
);

function parseSpec(): ModuleSchema {
  const schema = new TypeScriptParser().parseFile(SPEC_PATH);
  expect(Object.keys(schema.modules)).toEqual(['NativeRNAdapty']);
  const module = schema.modules['NativeRNAdapty'];
  if (!module) throw new Error('NativeRNAdapty module is missing');
  return module;
}

describe('RNAdapty codegen spec', () => {
  it('parses into the RNAdapty module schema', () => {
    const module = parseSpec();
    expect(module.moduleName).toBe('RNAdapty');

    const methods = module.spec.methods.map(m => [
      m.name,
      m.typeAnnotation.params.map(p => p.typeAnnotation.type),
      m.typeAnnotation.returnTypeAnnotation.type,
    ]);
    expect(methods).toEqual([
      [
        'handle',
        ['StringTypeAnnotation', 'GenericObjectTypeAnnotation'],
        'PromiseTypeAnnotation',
      ],
      ['addListener', ['StringTypeAnnotation'], 'VoidTypeAnnotation'],
      ['removeListeners', ['NumberTypeAnnotation'], 'VoidTypeAnnotation'],
      ['getConstants', [], 'ObjectTypeAnnotation'],
    ]);

    const handle = module.spec.methods.find(m => m.name === 'handle');
    expect(handle?.typeAnnotation.returnTypeAnnotation.elementType?.type).toBe(
      'StringTypeAnnotation',
    );
  });

  it('declares the custom elements protocol as an optional nullable number constant', () => {
    const getConstants = parseSpec().spec.methods.find(
      m => m.name === 'getConstants',
    );
    const returned = getConstants?.typeAnnotation.returnTypeAnnotation as
      | ConstantsAnnotation
      | undefined;
    expect(
      returned?.properties?.map(p => [
        p.name,
        p.optional,
        p.typeAnnotation.type,
        p.typeAnnotation.typeAnnotation?.type,
      ]),
    ).toEqual([
      [
        'customElementsProtocol',
        true,
        'NullableTypeAnnotation',
        'NumberTypeAnnotation',
      ],
    ]);
  });

  it('is wired by package.json codegenConfig', () => {
    const { codegenConfig } = require('../../package.json') as {
      codegenConfig: unknown;
    };
    expect(codegenConfig).toEqual({
      name: 'RNAdaptySpec',
      type: 'all',
      jsSrcsDir: 'src/specs',
      android: { javaPackageName: 'com.adapty.react' },
      ios: {
        componentProvider: {
          AdaptyFlowView: 'AdaptyFlowComponentView',
          AdaptyOnboardingView: 'AdaptyOnboardingComponentView',
        },
        components: {
          AdaptyFlowView: { className: 'AdaptyFlowComponentView' },
          AdaptyOnboardingView: { className: 'AdaptyOnboardingComponentView' },
        },
      },
    });
  });

  it('keeps the JS module name in sync with the spec', () => {
    expect(MODULE_NAME).toBe(parseSpec().moduleName);
  });

  it('keeps the oldarch shim in sync with the spec', () => {
    const source = fs.readFileSync(OLDARCH_SHIM_PATH, 'utf8');
    const shim = [...source.matchAll(/abstract fun (\w+)\(([^)]*)\)/g)].map(
      ([, name, params]) => [
        name,
        params?.trim() ? params.split(',').filter(p => p.trim()).length : 0,
      ],
    );

    // Promise methods take the promise as a trailing native parameter;
    // constants come from the generated spec's typed getter
    const expected = parseSpec().spec.methods.map(m => [
      m.name === 'getConstants' ? 'getTypedExportedConstants' : m.name,
      m.typeAnnotation.params.length +
        (m.typeAnnotation.returnTypeAnnotation.type === 'PromiseTypeAnnotation'
          ? 1
          : 0),
    ]);
    expect(shim).toEqual(expected);
    expect(expected).toEqual([
      ['handle', 3],
      ['addListener', 1],
      ['removeListeners', 1],
      ['getTypedExportedConstants', 0],
    ]);
  });
});
