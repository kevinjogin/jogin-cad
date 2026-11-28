// pyjson writes what Python's json.dumps writes (test/pyjson-cases.txt was made by Python itself).
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PyFloat, compact, dumps, floatRepr, parse } from '../src/pyjson';

const [floatLine, objectLine] = readFileSync(new URL('./pyjson-cases.txt', import.meta.url), 'utf8').trim().split('\n');

describe('pyjson', () => {
  it('writes every float as Python does', () => {
    for (const [repr, dumped] of JSON.parse(floatLine) as [string, string][]) {
      expect(floatRepr(Number(repr))).toBe(dumped);
    }
  });

  it('writes an object as json.dumps does: separators, escapes, ints and floats', () => {
    const v = { a: 'café ✓ "q" \\ \n\t\u0001', n: [1, new PyFloat(2), -3, new PyFloat(4.5e-7)], b: true, z: null };
    expect(dumps(v)).toBe(objectLine);
  });

  it('reads JSON keeping floats floats, so the add-in answer is written back the same', () => {
    const text = '{"volume": 12.0, "count": 3, "box": [0.0, 1.5e-05, -2], "big": 12345678901234567890, "s": "\\u00e9"}';
    const v = parse(text);
    expect(dumps(v)).toBe('{"volume": 12.0, "count": 3, "box": [0.0, 1.5e-05, -2], "big": 12345678901234567890, "s": "\\u00e9"}');
    expect(compact(v)).toBe('{"volume":12.0,"count":3,"box":[0.0,1.5e-05,-2],"big":12345678901234567890,"s":"é"}');
  });

  it('refuses broken JSON', () => {
    for (const bad of ['{', '[1,]', '{"a" 1}', '"x', '1 2', 'tru']) expect(() => parse(bad)).toThrow(SyntaxError);
  });
});
